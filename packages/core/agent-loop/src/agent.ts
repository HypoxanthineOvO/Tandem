/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import { isDeepStrictEqual } from 'node:util'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  ModelSelection,
  ModelSelectionProjectionState,
  InboxTarget,
  IsolatedModelInput,
  MaintenanceEvidence,
  MaintenanceCursor,
  PreStepDecision,
  RequestErrorAction,
  RetryStepAdmission,
  RetryStepReadiness,
  RetryStepTicket,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, LlmCallConfig, LlmFailure, Message, PreparedLlmCall, ResolvedRetryPolicy, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import {
  HarnessError,
  LlmError,
  createAssistantMessage,
  createDeveloperMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals, ToolCallRecovery, SessionSeq as EventSeq } from '@deepseek-ai/dsh-session'
import { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { projectToolSchema, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { setTimeout as wait } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { inboxProjectionDefinition, ReactLoopInbox, type InboxProjectionState } from './inbox.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AgentPark, MaintenanceRetired } from './maintenance-park.ts'
import { isolatedHistory } from './isolated-history.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import {
  BeforeDispatchFailure, currentRetryCheckpoint, hasUnresolvedWork, middlewareRequestFailure,
  retryClaim, retryPrefixUnchanged, RetryableStepFailure, transientRequestFailure, type RetryCheckpoint,
} from './retry-step.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxProjectionState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type ToolCursor = Extract<MaintenanceCursor, { kind: 'remaining-tools' }>
type RetryCursor = Extract<MaintenanceCursor, { kind: 'retry-model' }>

type SavedToolStep = { cursor: ToolCursor; step: { calls: ToolCallBlock[]; tools: ToolStep } }
type MaintenanceResume =
  | { readonly kind: 'remaining-tools'; readonly cursor: ToolCursor; readonly step: SavedToolStep['step'] }
  | { readonly kind: 'retry-model'; readonly cursor: RetryCursor }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
    isolation?: IsolatedModelInput
    selection: Readonly<ModelSelection>
    /** Entries the step declared; its tool batch and program calls execute only these. */
    toolStep: ToolStep
  }

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private readonly parking = new AgentPark()
  private readonly maintenance
  private pendingRetry: { ticket: RetryStepTicket; receipt: Promise<RetryStepAdmission> } | undefined
  private unconfirmedRetry: SessionSeq | undefined
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.maintenance = loopCtx.get('hostMaintenance')
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (cause.kind === 'disposed') {
      if (this.maintenance?.retiring?.(this.id) === true && this.parking.retire()) return
      this.parking.thaw()
    }
    try {
      if (cause.kind !== 'disposed' && !options.keepInbox) {
        const checkpoint = currentRetryCheckpoint(this.session)
        if (checkpoint !== undefined) this.session.append('retry/revoked', { retryId: checkpoint.data.retryId })
      }
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted || !this.maintenanceAllowsDispatch()) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    this.startDriver(this.phase.lastTurn)
  }

  private startDriver(lastTurn: number, reserveRetry?: () => Promise<RetryCheckpoint | false>, resume?: MaintenanceResume): void {
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick(reserveRetry, resume)).then(driver.resolve, driver.reject)
  }

  get retryStepReadiness(): RetryStepReadiness | undefined {
    if (this.phase.kind !== 'idle' || this.inbox.hasPending || !this.maintenanceAllowsDispatch()) return
    const checkpoint = currentRetryCheckpoint(this.session)
    if (checkpoint === undefined || checkpoint.seq === this.unconfirmedRetry) return
    const { retryId, expectedRevision } = checkpoint.data
    return { retryId, expectedRevision, state: 'ready', waiters: 0 }
  }

  async retryStep(ticket: RetryStepTicket, signal?: AbortSignal): Promise<RetryStepAdmission> {
    signal?.throwIfAborted()
    const pending = this.pendingRetry
    if (pending?.ticket.requestId === ticket.requestId) {
      if (pending.ticket.retryId !== ticket.retryId || pending.ticket.expectedRevision !== ticket.expectedRevision) return { kind: 'conflict' }
      const result = await pending.receipt
      return result.kind === 'accepted' ? { ...result, duplicate: true } : result
    }
    const prior = retryClaim(this.session, ticket)
    if (prior !== undefined) {
      if (prior.data.retryId !== ticket.retryId || prior.data.expectedRevision !== ticket.expectedRevision) return { kind: 'conflict' }
      for (let seq = prior.seq + 1; seq < this.session.seq; seq++) {
        const event = this.session.eventAt(EventSeq(seq))
        if (event?.type !== 'turn/start') continue
        if (event.data.retryOf?.retryId === ticket.retryId) {
          return { kind: 'accepted', turn: prior.data.turn, duplicate: true }
        }
        break
      }
      return { kind: 'unconfirmed' }
    }
    const phase = this.phase
    if (phase.kind !== 'idle' || !this.maintenanceAllowsDispatch()) return { kind: 'busy' }
    const checkpoint = currentRetryCheckpoint(this.session)
    const selection = this.model.current()
    if (checkpoint === undefined || checkpoint.data.retryId !== ticket.retryId
      || checkpoint.data.expectedRevision !== ticket.expectedRevision
      || this.inbox.hasPending || hasUnresolvedWork(this.session)
      || selection?.provider !== checkpoint.data.provider || selection.model !== checkpoint.data.model) return { kind: 'stale' }
    if (checkpoint.seq === this.unconfirmedRetry) return { kind: 'unconfirmed' }
    const receipt = Promise.withResolvers<RetryStepAdmission>()
    this.pendingRetry = { ticket, receipt: receipt.promise }
    this.startDriver(phase.lastTurn, async () => {
      const turn = phase.lastTurn + 1
      const { retryId, expectedRevision, requestId } = ticket
      const continuationOf = { turn: checkpoint.data.originalTurn, step: checkpoint.data.originalStep }
      try {
        signal?.throwIfAborted()
        const claim = this.session.append('retry/claimed', { retryId, expectedRevision, requestId, turn, continuationOf })
        await this.flushRetry()
        if (this.phase.kind !== 'running' || this.phase.abort.signal.aborted || signal?.aborted || !retryPrefixUnchanged(this.session, claim.seq)) {
          receipt.resolve({ kind: 'stale' })
          return false
        }
        this.session.append('turn/start', { turn, retryOf: { retryId, ...continuationOf } })
        receipt.resolve({ kind: 'accepted', turn })
        return checkpoint.data
      } catch (error: unknown) {
        receipt.resolve({ kind: 'unconfirmed' })
        this.throwError(error)
      } finally {
        this.pendingRetry = undefined
      }
    })
    return receipt.promise
  }

  private async flushRetry(): Promise<void> {
    if (!await this.loopCtx.sessions.flush(this.session) && this.loopCtx.get('sessionPersistence') !== undefined) {
      throw new Error('Session persistence did not confirm the retry checkpoint.')
    }
  }

  private maintenanceAllowsDispatch(): boolean {
    const host = this.loopCtx.get('hostMaintenance')
    return !this.parking.pending && (host === undefined || host.allows(this.loopCtx.agents.rootOf(this).id, this.id))
  }

  /** Fence dispatch at the next native safe point. */
  requestMaintenancePark(): void { this.parking.requestPark() }

  /** Persist the cursor once its owner reaches a safe point. */
  async parkForMaintenance(operationId: string): Promise<MaintenanceEvidence> {
    const ready = this.parking.bind(operationId)
    if (this.phase.kind === 'maintenance') await this.activityDone
    if (this.phase.kind === 'idle') {
      void this.reachPark({ kind: 'next-input' }).catch(error => {
        if (!(error instanceof MaintenanceRetired)) this.ctx.logger.warn(error)
      })
    }
    return ready
  }

  private reachPark(cursor: MaintenanceCursor): Promise<void> {
    return this.parking.reach(cursor, async (operationId, exact) => {
      const checkpoint = this.session.append('lifecycle/checkpoint', { operationId, cursor: exact })
      if (!await this.loopCtx.sessions.flush(this.session)) {
        throw new HarnessError('The Session checkpoint could not be durably verified.', 'maintenance/unconfirmed-checkpoint')
      }
      return { logGeneration: this.session.header.version, checkpointSeq: checkpoint.seq, cursor: exact }
    })
  }

  /** Release the dispatch fence and preserve queue order after a withdrawn operation. */
  thawMaintenance(): void {
    const checkpoint = this.parking.evidence
    if (checkpoint !== undefined) this.session.append('lifecycle/revoked', { checkpointSeq: EventSeq(checkpoint.checkpointSeq) })
    this.parking.thaw()
    if (this.inbox.hasPending) this.wakeDriver()
  }

  /** Replay the durable inbox fold strictly before `openStepSeq` to recover uncommitted claimed input. */
  private claimedMessagesBefore(openStepSeq: SessionSeq): UserMessage[] {
    let state = inboxProjectionDefinition.init()
    for (const event of this.session.snapshotEvents()) {
      if (event.seq >= openStepSeq) break
      state = inboxProjectionDefinition.apply(state, event)
    }
    return [...state.claim.pending]
  }

  /** Determine whether the parked `retry-model` step already committed its turn input. */
  private resolveRetryInputCommitted(cursor: RetryCursor, openStepSeq: SessionSeq): boolean {
    if (cursor.inputCommitted !== undefined) return cursor.inputCommitted
    for (let seq = openStepSeq + 1; seq < this.session.seq; seq++) {
      const event = this.session.eventAt(EventSeq(seq))
      if (event?.type === 'user/message' && event.data.source.kind !== 'runtime-context') return true
      if (event?.type === 'request/header' || event?.type === 'assistant/attempt') return true
    }
    return this.claimedMessagesBefore(openStepSeq).length === 0
  }

  /** Persist a pending route if needed, then park the step at a `retry-model` checkpoint. */
  private async parkRetryModel(
    turn: number,
    step: number,
    notBefore: number,
    inputCommitted: boolean,
    selection: Readonly<ModelSelection>,
  ): Promise<void> {
    if (!inputCommitted) this.model.select(selection)
    await this.reachPark({ kind: 'retry-model', turn, step, notBefore, inputCommitted })
  }

  /** Verify that an idle recovered Agent owns the open `retry-model` step before activation. */
  canResumeMaintenanceRetry(cursor: RetryCursor): boolean {
    if (this.phase.kind !== 'idle' || this.phase.lastTurn !== cursor.turn) return false
    if (this.model.current() === undefined) return false
    const boundary = this.loopCtx.agents.turnBoundaryOf(this.session)
    const openStep = boundary.lastStepBoundary?.kind === 'start'
      ? this.session.eventAt(boundary.lastStepBoundary.seq) : undefined
    if (boundary.openTurnStartSeq === null || boundary.lastTurn !== cursor.turn
      || openStep?.type !== 'step/start' || openStep.data.step !== cursor.step) {
      return false
    }
    for (let seq = openStep.seq + 1; seq < this.session.seq; seq++) {
      const event = this.session.eventAt(EventSeq(seq))
      if (event?.type === 'assistant/message') return false
      if (cursor.inputCommitted === false) {
        if (event?.type === 'user/message' && event.data.source.kind !== 'runtime-context') return false
        if (event?.type === 'assistant/attempt') return false
      }
    }
    return true
  }

  /** Continue the exact saved `retry-model` step on the verified replacement Agent. */
  async resumeMaintenanceRetry(cursor: RetryCursor): Promise<void> {
    if (this.phase.kind !== 'idle' || !this.canResumeMaintenanceRetry(cursor)) {
      throw new Error('The recovered Agent does not own the saved retry-model step')
    }
    this.startDriver(this.phase.lastTurn, undefined, { kind: 'retry-model', cursor })
  }

  /** Continue the exact saved tool suffix on the verified replacement Agent. */
  async resumeMaintenanceTools(cursor: ToolCursor): Promise<void> {
    if (this.phase.kind !== 'idle') throw new Error('The recovered Agent does not own an idle cursor')
    const step = this.maintenanceTools(cursor)
    this.startDriver(this.phase.lastTurn, undefined, { kind: 'remaining-tools', cursor, step })
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(reserveRetry?: () => Promise<RetryCheckpoint | false>, resume?: MaintenanceResume): Promise<void> {
    try {
      const retry = reserveRetry === undefined ? undefined : await reserveRetry()
      if (retry === false) return
      let running = this.turn(retry, resume)
      while (await running) running = this.turn()
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (this.parking.pending && this.parking.evidence === undefined) {
          try { await this.reachPark({ kind: 'next-input' }) }
          catch (error: unknown) { if (!(error instanceof MaintenanceRetired)) this.ctx.logger.warn(error) }
        }
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async preStep(
    target: InboxTarget,
    position: { turn: number; step: number },
    retry = false,
    reclaimed?: readonly UserMessage[],
  ): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    const isolation = this.dispatch.waterfall('agent/model-input-isolation', {}, () => undefined)
    const claimed = reclaimed !== undefined ? [...reclaimed] : (retry ? [] : this.inbox.claim(target, position.turn))
    const selection = this.model.current()
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
    }
    const declared = ToolStep.capture(this.loopCtx.tools, this)
    const toolStep = isolation === undefined ? declared : ToolStep.capture({
      getAll: () => declared.declarations.filter(tool => isolation.toolNames.includes(tool.name)),
    }, this)
    if (isolation !== undefined && toolStep.declarations.length !== isolation.toolNames.length) {
      throw new HarnessError('A selected tool is unavailable in this isolated session', 'ISOLATED_TOOL_UNAVAILABLE')
    }
    const assembly: PromptAssembly = isolation === undefined
      ? await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolStep })
      : { sections: [], contexts: [], variables: {}, tools: toolStep.declarations.map(tool => projectToolSchema(tool, true)), systemUpdates: () => [] }
    signal.throwIfAborted()
    const decision = await this.dispatch.waterfall(
      'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
      (): Promise<PreStepDecision> => {
        const sections = renderContextSections(assembly)
        const context = this.runtimeContext.project(sections)
        return Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: context === undefined ? claimed : [...claimed, context],
        })
      },
    )
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    if (isolation === undefined) return { ...decision, assembly, selection, toolStep }
    const messages = claimed.filter(message => isolation.admits(message)).map(message => {
      if (!('attributionV1' in message)) return message
      const { attributionV1: _signature, ...literal } = message
      return { ...literal, content: message.content.slice(1) }
    })
    return { kind: 'enter', messages, assembly, selection, toolStep, isolation }
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(retry?: RetryCheckpoint, resume?: MaintenanceResume): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    if (retry === undefined) signal.throwIfAborted()
    const turn = resume?.cursor.turn ?? phase.turn + 1
    const startSeq = resume?.kind === 'retry-model'
      ? (this.loopCtx.agents.turnBoundaryOf(this.session).openTurnStartSeq ?? this.session.seq)
      : this.session.seq
    try {
      if (retry === undefined && resume === undefined) this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let settleCrashTurn: ((settled: boolean) => void | Promise<void>) | undefined
    let failedStep: RetryableStepFailure | undefined
    const originalInputs = [...retry?.inputMessageIds ?? []]
    let target: InboxTarget = 'next-turn'
    let retired = false
    try {
      const host = this.loopCtx.get('hostMaintenance')
      const persistence = this.loopCtx.get('sessionPersistence')
      if (host?.beginCrashTurn !== undefined && persistence !== undefined) {
        settleCrashTurn = await host.beginCrashTurn(this.id, turn, this.loopCtx.agents.rootOf(this) !== this)
      }
      let pendingRetryResume: RetryCursor | undefined
      if (resume?.kind === 'remaining-tools') {
        const { cursor, step } = resume
        phase.step = cursor.step
        target = 'next-step'
        const recovery = new ToolCallRecovery()
        for (let seq = cursor.assistantSeq; seq < this.session.seq; seq++) {
          const event = this.session.eventAt(EventSeq(seq))
          if (event !== undefined) recovery.observe(event)
        }
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) recovery.observe(event)
        })
        try {
          turnEnds = await this.runTools(step.calls, cursor, step.tools, signal, cursor.concluded === true)
        } catch (error: unknown) {
          if (error instanceof MaintenanceRetired) retired = true
          else this.recordToolRecovery(recovery, error)
          throw error
        } finally {
          stopRecovery()
          if (!retired) this.session.append('step/end', { turn, step: cursor.step })
        }
      } else if (resume?.kind === 'retry-model') {
        pendingRetryResume = resume.cursor
        phase.step = pendingRetryResume.step - 1
        target = pendingRetryResume.step > 1 ? 'next-step' : 'next-turn'
      }
      while (true) {
        const retryResume = pendingRetryResume
        pendingRetryResume = undefined
        const step = retryResume?.step ?? phase.step + 1
        const retryFirstStep = retry !== undefined && step === 1
        const continuing = retryFirstStep || retryResume !== undefined
        const openStepSeq = retryResume !== undefined ? this.loopCtx.agents.turnBoundaryOf(this.session).lastStepBoundary?.seq : undefined
        const retryInputCommitted = retryResume === undefined
          ? false
          : (openStepSeq === undefined ? true : this.resolveRetryInputCommitted(retryResume, openStepSeq))
        const reclaimed = retryResume !== undefined && !retryInputCommitted && openStepSeq !== undefined
          ? this.claimedMessagesBefore(openStepSeq)
          : undefined
        const filterToRuntimeContext = retryFirstStep || (retryResume !== undefined && retryInputCommitted)
        let entered: Extract<PreparedStep, { kind: 'enter' }>
        try {
          signal.throwIfAborted()
          const decision = await this.preStep(target, { turn, step }, continuing, reclaimed)
          if (decision.kind === 'reject') {
            if (retryResume !== undefined) {
              phase.step = step
              this.session.append('step/end', { turn, step })
            }
            turnEnds = { kind: 'blocked' }
            return false
          }
          if (turnEnds && decision.messages.length === 0) break
          // A removed waking message or an enter decision rewritten to empty
          // still owns the initial turn boundary, but it spends no model call.
          if (phase.step === 0 && decision.messages.length === 0 && !continuing) {
            turnEnds = { kind: 'completed' }
            return false
          }
          signal.throwIfAborted()
          if (retryResume === undefined) this.session.append('step/start', { turn, step })
          phase.step = step
          entered = filterToRuntimeContext ? { ...decision, messages: decision.messages.filter(message => message.source.kind === 'runtime-context') } : decision
        } catch (error: unknown) {
          if (error instanceof MaintenanceRetired) { retired = true; throw error }
          if (retryResume !== undefined) {
            phase.step = step
            this.session.append('step/end', { turn, step })
          }
          throw error
        }
        const toolRecovery = new ToolCallRecovery()
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) toolRecovery.observe(event)
        })
        try {
          // max-tokens is sticky: once any step hits the ceiling, later steps
          // that complete normally must not downgrade the turn outcome.
          const stepEnd = await this.step(
            entered,
            retryFirstStep ? retry : undefined,
            retryResume?.notBefore,
            retryResume !== undefined ? retryInputCommitted : retryFirstStep,
          )
          // max-tokens stays sticky: a later completed step must not
          // downgrade the turn outcome.
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
        } catch (error: unknown) {
          if (error instanceof MaintenanceRetired) { retired = true; throw error }
          this.recordToolRecovery(toolRecovery, error)
          throw error
        } finally {
          stopRecovery()
          if (!retired) this.session.append('step/end', { turn, step })
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      if (error instanceof MaintenanceRetired) { retired = true; throw error }
      if (error instanceof RetryableStepFailure) {
        failedStep = error
        if (originalInputs.length === 0) {
          for (let seq = startSeq; seq < this.session.seq; seq++) {
            const event = this.session.eventAt(EventSeq(seq))
            if (event?.type === 'user/message' && event.data.source.kind !== 'runtime-context') originalInputs.push(event.data.id)
          }
        }
      }
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      // Every failure is structured: an `LlmError` keeps its facts, and
      // anything else flattens to `errorChain` text under the `UNKNOWN` code.
      turnEnds = cause === undefined
        ? {
          kind: 'error',
          error: error instanceof LlmError || error instanceof RetryableStepFailure || error instanceof BeforeDispatchFailure
            ? error.failure
            : { message: errorChain(error), code: error instanceof HarnessError && error.code === 'TASK_CHECKPOINT_REQUIRED' ? error.code : 'UNKNOWN' },
        }
        : { kind: 'aborted', reason: cause }
      // Before `turn/end` settles the claim, the inbox returns it unless the queue was cleared.
      try {
        this.inbox.returnClaims()
      } catch (returnError: unknown) {
        // kick() contains only reported failures; the original error is in `turn/end`.
        this.throwError(returnError)
      }
      if (cause !== undefined) throw error
      this.throwError(error instanceof RetryableStepFailure || error instanceof BeforeDispatchFailure ? LlmError.fromFailure(error.failure) : error)
    } finally {
      if (!retired) try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        const end = this.session.append('turn/end', { turn, reason: turnEnds! })
        if (!signal.aborted && failedStep !== undefined && originalInputs.length > 0 && !this.inbox.hasPending) {
          const revision = EventSeq(this.session.seq)
          this.unconfirmedRetry = revision
          this.session.append('retry/checkpoint', {
            ...failedStep.cursor, retryId: revision, expectedRevision: revision,
            originalTurn: retry?.originalTurn ?? turn, originalStep: retry?.originalStep ?? phase.step,
            inputMessageIds: originalInputs, lastCommittedSeq: end.seq,
          })
          await this.flushRetry()
          this.unconfirmedRetry = undefined
        }
        if (settleCrashTurn !== undefined && await this.loopCtx.sessions.flush(this.session)) await settleCrashTurn(true)
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (this.parking.pending) await this.reachPark({ kind: 'next-input' })
    if (!this.inbox.hasPending || !this.maintenanceAllowsDispatch()) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(
    decision: Extract<PreparedStep, { kind: 'enter' }>,
    retry?: RetryCheckpoint,
    retryNotBefore?: number,
    initialInputCommitted = retry !== undefined,
  ): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()
    let inputCommitted = initialInputCommitted
    if (retryNotBefore !== undefined) {
      await this.waitRetryDeadline(turn, step, retryNotBefore, signal, inputCommitted, decision.selection)
    }

    const { assembly } = decision
    let firstAttempt = true
    let attemptCount = retry?.attemptCount ?? 0
    while (true) {
      attemptCount++
      let resolved: Awaited<ReturnType<ReactLoopAgent['prepareRequest']>>
      try {
        resolved = await this.prepareRequest(turn, step, decision.selection, signal, !firstAttempt)
      } catch (error: unknown) {
        if (retry !== undefined || signal.aborted || !(error instanceof BeforeDispatchFailure)
          || hasUnresolvedWork(this.session)) throw error
        if (await this.recoverRequest(turn, step, error.provider, error.failure, undefined, signal, 'before-dispatch', inputCommitted, decision.selection)) continue
        throw error
      }
      const { config, preparedCall, attemptSignal } = resolved
      attemptSignal.throwIfAborted()
      decision.isolation?.validateRoute(config)
      const currentContext = decision.isolation === undefined ? this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal), modelSelection: decision.selection,
      }) : assembly
      const sections = renderContextSections(currentContext)
      const context = decision.isolation === undefined ? this.runtimeContext.project(sections) : undefined
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      const requestContext = decision.isolation === undefined
        ? this.dispatch.waterfall('agent/request-context', { turn, step, tools: assembly.tools }, () => []) : []
      let contextAdmitted = false
      // A retry writes only the rebuild that an intervening compaction requires.
      for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      if (!inputCommitted) {
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' })
              contextAdmitted = true
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' })
          }
        }
        inputCommitted = true
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' })
      }
      for (const message of requestContext) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }
      firstAttempt = false
      const request = this.buildRequest(config, preparedCall, assembly.tools, { turn, step }, startsRequestSeries, attemptSignal, decision.isolation)
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
        // Fragmented output cannot be checked by the synchronous publication policy.
        () => !this.loopCtx.sessions.publication.active,
      )
      let started = false
      let streamFailure: { failure: LlmFailure; seq: SessionSeq; aborted: boolean } | undefined
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          attemptSignal.throwIfAborted()
          live.push(chunk)
        }
        attemptSignal.throwIfAborted()
      } catch (error: unknown) {
        const failure = signal.aborted ? undefined : middlewareRequestFailure(error)
        if (!started && failure === undefined) throw error
        try {
          if (!started) live.start()
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: request.provider,
                    model: request.model,
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            const seq = live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
            if (failure !== undefined) streamFailure = { failure, seq, aborted: false }
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        if (streamFailure === undefined) throw error
      }
      try {
        const finish = live.finish
        if (streamFailure === undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
          const seq = live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          streamFailure = { failure: finish.failure, seq, aborted: finish.kind === 'aborted' }
        }
        if (streamFailure !== undefined) {
          const { failure, seq, aborted } = streamFailure
          if (await this.recoverRequest(turn, step, request.provider, failure, preparedCall?.retryPolicy, signal, 'model-stream', inputCommitted, decision.selection)) continue
          if (!aborted && transientRequestFailure(failure) && !hasUnresolvedWork(this.session)) {
            throw new RetryableStepFailure(failure, {
              failedAttemptSeq: seq, attemptCount, reasonCode: failure.code, resumeCursor: 'before-model',
              policyRev: JSON.stringify(preparedCall?.retryPolicy ?? null), provider: request.provider, model: request.model,
            })
          }
          throw LlmError.fromFailure(failure)
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        const assistant = live.settle(
          'assistant/message',
          () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...live.usage === undefined ? {} : { usage: live.usage },
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq,
        )
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        return await this.runTools(toolCalls, { turn, step, assistantSeq: assistant }, decision.toolStep, signal)
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  private recordToolRecovery(recovery: ToolCallRecovery, failure: unknown): void {
    try {
      for (const event of recovery.results()) {
        const outcome = event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : 'not-started'
        this.session.append('tool/result', { ...event.data, recovery: { cause: 'live', outcome } }, {
          surfaceOp: 'append',
          ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
        })
      }
    } catch (error: unknown) {
      throw new AggregateError([failure, error], 'Step failed and its pending tool results could not be recorded', { cause: failure })
    }
  }

  private async runTools(
    calls: ToolCallBlock[],
    position: Pick<ToolCursor, 'turn' | 'step' | 'assistantSeq'>,
    toolStep: ToolStep,
    signal: AbortSignal,
    previouslyConcluded = false,
  ): Promise<StepEndReason | null> {
    const limit = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
    const host = this.loopCtx.get('hostMaintenance')
    // Parallel batches drain as a unit. A serial batch has a safe boundary after each ordered result.
    const serial = limit === 1 && host?.owns(this.id) === true
    let concluded = previouslyConcluded
    const { turn, step, assistantSeq } = position
    for (let index = 0; index < calls.length; index += serial ? 1 : calls.length) {
      if (serial && this.parking.pending) {
        await this.reachPark({
          kind: 'remaining-tools', turn, step, assistantSeq,
          remainingCallIds: calls.slice(index).map(call => call.id),
          ...concluded ? { concluded: true } : {},
        })
      }
      try {
        const result = await this.loopCtx.tools.execute({
          calls: serial ? calls.slice(index, index + 1) : calls,
          signal, agent: this, log: { turn, step }, maxParallelToolCalls: limit, toolStep,
        })
        for (const context of result.additionalContexts) this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
        concluded ||= result.concluded
      } catch (error: unknown) {
        if (!(error instanceof ToolBatchExecutionError)) throw error
        for (const context of error.partial.additionalContexts) this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
        throw error.cause
      }
    }
    return concluded ? { kind: 'completed' } : null
  }

  private maintenanceTools(cursor: ToolCursor): SavedToolStep['step'] {
    const boundary = this.loopCtx.agents.turnBoundaryOf(this.session)
    const openStep = boundary.lastStepBoundary?.kind === 'start'
      ? this.session.eventAt(boundary.lastStepBoundary.seq) : undefined
    if (boundary.openTurnStartSeq === null || boundary.lastTurn !== cursor.turn
      || openStep?.type !== 'step/start' || openStep.data.step !== cursor.step
      || openStep.seq >= cursor.assistantSeq) {
      throw new Error('The saved tool cursor does not identify the open step')
    }
    const assistant = this.session.eventAt(EventSeq(cursor.assistantSeq))
    if (assistant?.type !== 'assistant/message' || assistant.data.turn !== cursor.turn || assistant.data.step !== cursor.step) {
      throw new Error('The saved assistant tool plan is missing')
    }
    const dispatches = new Set<string>()
    const outcomes = new Set<string>()
    for (let seq = cursor.assistantSeq + 1; seq < this.session.seq; seq++) {
      const entry = this.session.eventAt(EventSeq(seq))
      if (entry?.type === 'tool/call') dispatches.add(entry.data.callId)
      if (entry?.type === 'tool/result') outcomes.add(entry.data.message.toolCallId)
    }
    const remaining = assistant.data.message.content.filter((block): block is ToolCallBlock =>
      block.type === 'tool-call' && !outcomes.has(block.id))
    if (remaining.length !== cursor.remainingCallIds.length
      || remaining.some((call, index) => call.id !== cursor.remainingCallIds[index] || dispatches.has(call.id))) {
      throw new Error('The saved tool cursor does not match undispatched calls')
    }
    const logged = this.session.requestHeader()?.tools ?? []
    const available = ToolStep.capture(this.loopCtx.tools, this)
    const declared = available.declarations.filter(tool => logged.some(schema =>
      schema.name === tool.name && isDeepStrictEqual(schema, projectToolSchema(tool, true))))
    if (remaining.some(call => !declared.some(tool => tool.name === call.name))) {
      throw new Error('The saved tool declarations no longer match the current owner')
    }
    const step = ToolStep.capture({ getAll: () => declared }, this)
    return { calls: remaining, tools: step }
  }

  private async waitRetryDeadline(
    turn: number,
    step: number,
    notBefore: number,
    signal: AbortSignal,
    inputCommitted: boolean,
    selection: Readonly<ModelSelection>,
  ): Promise<void> {
    while (notBefore > Date.now()) {
      signal.throwIfAborted()
      if (this.parking.pending) await this.parkRetryModel(turn, step, notBefore, inputCommitted, selection)
      const sleepSignal = AbortSignal.any([signal, this.parking.signal])
      try {
        await wait(Math.min(notBefore - Date.now(), 2_147_483_647), undefined, { signal: sleepSignal })
      } catch (error: unknown) {
        if (!signal.aborted && this.parking.pending) continue
        throw error
      }
    }
    signal.throwIfAborted()
    if (this.parking.pending) await this.parkRetryModel(turn, step, notBefore, inputCommitted, selection)
    this.dispatch.emit('agent/request-retry-resume', { turn, step })
  }

  private async recoverRequest(
    turn: number, step: number, provider: string, failure: LlmFailure, retryPolicy: ResolvedRetryPolicy | undefined,
    signal: AbortSignal, stage: 'before-dispatch' | 'model-stream',
    inputCommitted: boolean, selection: Readonly<ModelSelection>,
  ): Promise<boolean> {
    signal.throwIfAborted()
    const action = await this.dispatch.waterfall(
      'agent/request-error',
      { turn, step, provider, failure, retryPolicy, signal, stage, maintenanceSignal: this.parking.signal },
      () => Promise.resolve<RequestErrorAction>(undefined),
    )
    signal.throwIfAborted()
    if (action?.kind === 'parked') {
      if (this.parking.pending) await this.parkRetryModel(turn, step, action.notBefore, inputCommitted, selection)
      await this.waitRetryDeadline(turn, step, action.notBefore, signal, inputCommitted, selection)
      return true
    }
    if (action?.kind === 'retry') {
      if (this.parking.pending) await this.parkRetryModel(turn, step, Date.now(), inputCommitted, selection)
      return true
    }
    return false
  }

  /** Resolve request config for the step's selection and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
    usePersistedRoute = false,
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall; attemptSignal: AbortSignal; managed: boolean }> {
    const { session } = this

    // A loop instance seeds output controls from its options until it logs its
    // own header; later steps re-resolve marked defaults.
    const maxTokens = this.options.maxTokens
    const persistedHeader = session.requestHeader()
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
      ? requestProposal(persistedHeader!)
      : maxTokens === undefined ? {} : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    const seedConfig = deepFreeze(structuredClone(
      usePersistedRoute && persistedHeader !== undefined
        ? requestProposal(persistedHeader)
        : { ...controls, ...selection },
    )) as LlmCallConfig
    let managed = false
    let deadline: number | undefined
    let proposedConfig: LlmCallConfig
    try {
      proposedConfig = await this.dispatch.waterfall(
        'agent/request', { turn, step, signal, manageRecovery: (until?: number) => {
          managed = true
          if (until !== undefined) deadline = Math.min(deadline ?? Infinity, until)
        } },
        () => Promise.resolve(seedConfig),
      )
    } catch (error: unknown) {
      const failure = middlewareRequestFailure(error)
      if (failure !== undefined && seedConfig.provider) throw new BeforeDispatchFailure(failure, seedConfig.provider, managed)
      throw error
    }
    signal.throwIfAborted()
    if (!managed) {
      if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) {
        throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
      }
      if (proposedConfig.reasoningEffort !== selection.reasoningEffort) {
        throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
      }
    }
    const remaining = deadline === undefined ? undefined : Math.floor(deadline - Date.now())
    if (remaining !== undefined && remaining <= 0) {
      throw LlmError.fromFailure({ message: 'Model recovery deadline expired before dispatch', code: 'RECOVERY_DEADLINE' })
    }
    const attemptSignal = remaining === undefined ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))])
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, attemptSignal)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (error instanceof LlmError && error.code === 'NO_ADAPTER') config = proposedConfig
      else {
        const failure = middlewareRequestFailure(error)
        if (failure !== undefined) throw new BeforeDispatchFailure(failure, proposedConfig.provider, managed)
        throw error
      }
    }
    signal.throwIfAborted()
    return { config, attemptSignal, managed, ...preparedCall === undefined ? {} : { preparedCall } }
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
    isolation?: IsolatedModelInput,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    if (isolation === undefined && baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools.filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? []).filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [...additions, ...removals] }),
          ...additions.length > 0 ? { headerSeq } : {},
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    const derived = session.deriveMessages()
    const boundaryMessages = isolation === undefined ? derived : isolatedHistory(session, derived, isolation)
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      messages: boundaryMessages,
      ...isolation === undefined ? { toolHistory: session.toolHistory() } : {},
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
