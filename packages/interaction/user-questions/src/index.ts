/**
 * Service Definition for the user-questions capability seam (`ctx.userQuestions`): a UI-backed service for
 * pausing an agent tool call until the human answers a question. The model-
 * facing tool lives in `@deepseek-ai/dsh-tool-ask-user`; UI packages compose
 * answerers on the Agent-scoped Cordis waterfall.
 *
 * @module @deepseek-ai/dsh-user-questions
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { attributedInput, createToolResultMessage, createUserMessage, HarnessError, humanInput, type MessageId, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import z from '@deepseek-ai/schemastery'
import { isTimedAskUserQuestionSchema, userQuestionProjectionDefinition, type UserQuestionProjectionState } from './projection.ts'
import { TimedQuestionWait } from './timed-wait.ts'
export { HumanInteractionPolicy } from './policy.ts'
export type { HumanInteractionAdmission, HumanInteractionDecision } from './policy.ts'
import type {} from './policy.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    userQuestions: UserQuestionService
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'maintenance/paused': Record<string, never>
  }
}

import type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionRequestEvent, PendingUserQuestion,
  UserQuestionBatch, UserQuestionEntry, SubmitUserQuestionBatch, UserQuestionSubmission,
} from './types.ts'

export type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionIntent, AskUserQuestionItem,
  AskUserQuestionOption, PendingUserQuestion, SettledUserQuestion, UserQuestionProjectionView,
  UserQuestionState, UserQuestionBatch, UserQuestionEntry, UserQuestionBatchStatus, SubmitUserQuestionBatch, UserQuestionSubmission,
} from './types.ts'
export { isTimedAskUserQuestionSchema, TIMED_WAIT_PARAMETER } from './projection.ts'

/** Text included in the existing timed question pending result. */
export const pendingQuestionNotice = 'No answer batch arrived before the timeout. This is pending, not a skipped answer. '
  + 'Continue useful independent work. The user can still answer; their reply will be a user message '
  + 'identified as answer_to_pending_question with this callId and the original questions. '
  + 'Do not treat this as permission.'

/** Request for a human answer. */
export interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {}

/** Timed ask result returned when the foreground answer window closes. */
export type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true; callId: ToolCallId }

/** Stable error taxonomy for user-questions failures. */
export class UserQuestionError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'UserQuestionError'
  }
}

function abortedQuestion(cause?: unknown): UserQuestionError {
  return new UserQuestionError(
    'ask_user_question was aborted before the user answered',
    'ASK_ABORTED',
    cause === undefined ? undefined : { cause },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function restoreUserQuestionError(reason: unknown): unknown {
  if (reason instanceof UserQuestionError) return reason
  if (isRecord(reason)
    && reason.name === 'UserQuestionError'
    && typeof reason.message === 'string'
    && typeof reason.code === 'string') {
    return new UserQuestionError(reason.message, reason.code, { cause: reason })
  }
  return reason
}

type QueuedReply = { messageId: MessageId; claimedTurn?: number }
type PendingReceipt = { kind: 'staging' | 'accepting'; previous: UserQuestionBatch }

/** Deployment admission requirements for human interactions. */
export interface Config {
  /** Reject interactions when no humanInteractionPolicy provider exists. Defaults to false. */
  readonly requirePolicy?: boolean
}

/** `ctx.userQuestions`: validation plus the scoped answerer waterfall. */
export class UserQuestionService extends TypertRemoteService {
  private userQuestionProjectionHandle: ProjectionHandle<UserQuestionProjectionState> | undefined
  static Config: z<Config> = z.object({ requirePolicy: z.boolean().default(false) })
  private readonly foreground = new Map<Agent, Map<ToolCallId, (answer: AskUserQuestionAnswer) => boolean>>()
  private readonly transactions = new WeakMap<Session, Promise<unknown>>()
  private readonly waits = new Map<Agent, Map<ToolCallId, TimedQuestionWait>>()
  private readonly maintenanceWaits = new WeakMap<Agent, Set<ToolCallId>>()
  private readonly queuedReplies = new WeakMap<Session, Map<ToolCallId, QueuedReply>>()
  private readonly unsettled = new WeakMap<Session, Map<ToolCallId, PendingReceipt>>()
  private readonly foregroundDelivered = new WeakMap<Agent, Set<ToolCallId>>()
  private readonly checkpointObservers = new Set<(session: Session) => void>()

  constructor(ctx: Context, private readonly config: Config = {}) {
    super(ctx, 'userQuestions')
    ctx.inject(['sessionProjections'], (projectionCtx) => {
      projectionCtx.on('agent/created', async ({ agent }) => {
        if (this.ctx.get('hostMaintenance')?.reopening?.(agent.id) === true) return
        await this.reconcileRecoveredQuestions(agent)
      }, { global: true })
    })
    ctx.effect(() => {
      const host = ctx.get('hostMaintenance')
      if (host === undefined) return () => {}
      return host.onPark((scope) => {
        const agents = ctx.get('agents')
        if (agents === undefined) return
        for (const [agent, calls] of this.waits) {
          const rootId = agents.rootOf(agent).id
          if (scope !== undefined && scope !== rootId) continue
          for (const [callId, wait] of calls) this.parkTimedWait(agent, callId, wait, rootId)
        }
      })
    }, 'userQuestions: maintenance parking')
    ctx.effect(() => () => {
      for (const calls of this.waits.values()) {
        for (const wait of calls.values()) wait.close(abortedQuestion())
      }
      this.waits.clear()
      this.checkpointObservers.clear()
    }, 'userQuestions: foreground waits')
    ctx.on('agent/maintenance-wait-ref', (agent, cursor, next) => {
      const pending = this.maintenanceWaits.get(agent)
      if (pending === undefined || pending.size === 0) return next()
      const events = agent.session.ownEvents()
      const step = events.findLast(event => event.type === 'step/start')
      if (step?.type !== 'step/start' || step.data.turn !== cursor.turn || step.data.step !== cursor.step - 1) return next()
      const seqs = events.flatMap(event => event.type === 'user-question/batch' && event.data.revision === 0
        && event.seq > step.seq && pending.has(event.data.callId) ? [event.seq] : [])
      return seqs.length === 0 ? next() : `questions:${cursor.turn}:${cursor.step}:${seqs.join(',')}`
    }, { global: true })
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const source = message.source
      if (source.kind !== 'user-question-reply') return
      const calls = this.queuedReplies.get(agent.session) ?? new Map<ToolCallId, QueuedReply>()
      const reply = calls.get(source.callId)
      if (reply === undefined) {
        calls.set(source.callId, { messageId: message.id, claimedTurn: turn })
        this.queuedReplies.set(agent.session, calls)
      } else if (reply.messageId === message.id) {
        reply.claimedTurn = turn
      }
    }, { global: true })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const source = message.source
      if (source.kind === 'user-question-reply') this.releaseReply(agent.session, source.callId, message.id)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'tool/result') {
        const owner = this.ctx.get('agents')?.get(session.id)
        if (owner !== undefined) this.foregroundDelivered.get(owner)?.delete(event.data.message.toolCallId)
      } else if (event.type === 'user/message') {
        const source = event.data.source
        if (source.kind === 'user-question-reply') {
          this.releaseReply(session, source.callId, event.data.id)
        }
      } else if (event.type === 'turn/end') {
        const calls = this.queuedReplies.get(session)
        if (calls === undefined) return
        for (const [callId, reply] of calls) {
          if (reply.claimedTurn === event.data.turn) calls.delete(callId)
        }
      }
    }, { global: true })
  }

  /** Whether every active question has a durable receipt and a restorable tool boundary.
   * @param agent - The live owner in the frozen scope.
   * @returns False for an open unsupported call or a legacy card without a receipt.
   */
  canParkQuestions(agent: Agent): boolean {
    const events = agent.session.ownEvents()
    const batches = this.readBatches(agent.session).filter(batch => batch.status !== 'cancelled' && batch.deliveredAt === undefined)
    return batches.every((batch) => {
      const receipt = events.findLast(event => event.type === 'user-question/batch' && event.data.callId === batch.callId)
      if (receipt === undefined) return false
      if (this.maintenanceWaits.get(agent)?.has(batch.callId) === true) {
        const tail = events.at(-1)
        if (tail?.type === 'lifecycle/checkpoint' && tail.data.cursor.kind !== 'wait') return false
      }
      return this.waits.get(agent)?.has(batch.callId) === true || this.maintenanceWaits.get(agent)?.has(batch.callId) === true
        || events.some(event => event.type === 'tool/result' && event.data.message.toolCallId === batch.callId
          && event.data.recovery?.outcome !== 'unknown')
    })
  }

  /** Reconcile question batches after the Host authorizes activation.
   * @param agent - The exact published Agent with its inbox restored.
   */
  async reconcileRecoveredQuestions(agent: Agent, deferWake: boolean = false): Promise<void> {
    for (const batch of this.readBatches(agent.session)) {
      if (batch.acceptedAt === undefined && batch.status !== 'cancelled') {
        await this.markContinued(agent, batch.callId)
      } else if (batch.acceptedAt !== undefined && batch.deliveredAt === undefined) {
        await this.transaction(agent.session, () => this.completeAcceptance(agent, this.batch(agent, batch.callId), deferWake))
      }
    }
  }

  /** Check indexed idle questions without opening or repairing a Session writer.
   * @param events - Canonical Session events.
   * @param id - Session ID from the crash index.
   * @returns Whether the closed Session has any outstanding own question.
   */
  hasIndexedCrashQuestions(events: readonly SessionEvent[], id: SessionId): boolean {
    const lastTurn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (lastTurn?.type === 'turn/start') return false
    const outstanding = new Set<ToolCallId>()
    const accepted = new Set<ToolCallId>()
    for (const event of events) {
      if (event.type === 'user-question/batch' && event.data.sessionId === id) {
        const batch = event.data
        if (batch.status === 'cancelled' || batch.deliveredAt !== undefined) outstanding.delete(batch.callId)
        else outstanding.add(batch.callId)
        if (batch.acceptedAt !== undefined) accepted.add(batch.callId)
      } else if (event.type === 'user/message' && event.data.source.kind === 'user-question-reply') {
        outstanding.delete(event.data.source.callId)
      } else if (event.type === 'tool/result' && accepted.has(event.data.message.toolCallId)) {
        outstanding.delete(event.data.message.toolCallId)
      }
    }
    return outstanding.size > 0
  }

  /** Find an exact question wait and prepare a missing direct timed tool result before generic repair.
   * @param events - Canonical events from the indexed Session.
   * @param id - Session ID recorded by the Host.
   * @param turn - Exact indexed physical turn.
   * @returns An existing durable wait or a complete single-tool wait repair.
   */
  planCrashQuestion(events: readonly SessionEvent[], id: SessionId, turn: number): {
    waitRef: string
    step: number
    repairs: readonly SessionEvent[]
  } | undefined {
    const start = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (start?.type !== 'turn/start' || start.data.turn !== turn || start.data.retryOf !== undefined) return
    const tail = events.filter(event => event.seq > start.seq)
    if (tail.some(event => event.type === 'tool/result' && event.data.recovery?.outcome === 'unknown')) return
    const step = tail.findLast(event => event.type === 'step/start' || event.type === 'step/end')
    const park = tail.findLast(event => event.type === 'lifecycle/checkpoint' || event.type === 'lifecycle/revoked')
    if (park?.type === 'lifecycle/checkpoint') {
      const cursor = park.data.cursor
      if (cursor.kind === 'wait' && cursor.waitRef.startsWith('questions:') && step?.type === 'step/end' && step.seq < park.seq) {
        return { waitRef: cursor.waitRef, step: step.data.step + 1, repairs: [] }
      }
      return
    }
    if (step?.type !== 'step/start') return
    const assistant = tail.findLast(event => event.type === 'assistant/message' && event.seq > step.seq)
    if (assistant?.type !== 'assistant/message' || assistant.data.interrupted) return
    const callBlocks = assistant.data.message.content.filter(block => block.type === 'tool-call')
    const callBlock = callBlocks[0]
    if (callBlocks.length !== 1 || callBlock?.name !== 'ask_user_question') return
    const header = events.findLast(event => event.type === 'request/header' && event.seq < assistant.seq)
    if (header?.type !== 'request/header' || header.data.header.tools?.some(isTimedAskUserQuestionSchema) !== true) return
    const call = tail.find(event => event.type === 'tool/call' && event.seq > assistant.seq && event.data.callId === callBlock.id)
    if (call?.type !== 'tool/call' || call.data.notDispatched || call.data.step !== step.data.step) return
    const batch = tail.find(event => event.type === 'user-question/batch' && event.seq > call.seq
      && event.data.sessionId === id && event.data.callId === callBlock.id && event.data.revision === 0)
    if (batch?.type !== 'user-question/batch') return
    const last = events.at(-1) ?? batch
    const { callId } = call.data
    const next = step.data.step + 1
    const repairs: SessionEvent[] = []
    if (!tail.some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)) {
      const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify({
        pending: true, callId, message: pendingQuestionNotice,
      }) }] })
      repairs.push({ type: 'tool/result', seq: SessionSeq(last.seq + 1), time: last.time,
        data: { turn, step: step.data.step, message }, surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    }
    repairs.push({ type: 'step/end', seq: SessionSeq(last.seq + repairs.length + 1), time: last.time,
      data: step.data })
    const waitRef = `questions:${turn}:${next}:${batch.seq}`
    repairs.push({ type: 'lifecycle/checkpoint', seq: SessionSeq(last.seq + repairs.length + 1), time: last.time,
      data: { operationId: `crash-question:${turn}:${next}`, cursor: { kind: 'wait', waitRef } } })
    return { waitRef, step: next, repairs }
  }

  /** Resolve a parked question wait from the Session's own question and tool receipts.
   * @param session - The Session addressed by the authenticated maintenance batch.
   * @param waitRef - Opaque reference from the verified lifecycle checkpoint.
   * @returns The exact next step and its answer dependencies, or no recoverable wait.
   */
  readMaintenanceWait(session: Session, waitRef: string): {
    resume: { kind: 'next-step'; turn: number; step: number }
    calls: readonly ToolCallId[]
  } | undefined {
    const parsed = /^questions:(\d+):(\d+):(\d+(?:,\d+)*)$/.exec(waitRef)
    if (parsed?.[3] === undefined) return
    const turn = Number(parsed[1])
    const step = Number(parsed[2])
    const seqs = parsed[3].split(',').map(Number)
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 1 || step < 2
      || seqs.some(seq => !Number.isSafeInteger(seq)) || new Set(seqs).size !== seqs.length) return
    const events = session.ownEvents()
    const lastTurn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    const lastStep = events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
    if (lastTurn?.type !== 'turn/start' || lastTurn.data.turn !== turn || lastStep?.type !== 'step/end'
      || lastStep.data.turn !== turn || lastStep.data.step !== step - 1) return
    const calls: ToolCallId[] = []
    for (const seq of seqs) {
      const entry = events.find(event => event.seq === seq)
      if (entry?.type !== 'user-question/batch' || entry.data.sessionId !== session.id || entry.data.revision !== 0
        || entry.seq <= lastTurn.seq || entry.seq >= lastStep.seq) return
      const callId = entry.data.callId
      const batch = this.readBatches(session).find(row => row.callId === callId)
      if (batch === undefined || batch.status === 'cancelled' || !events.some(event => event.type === 'tool/result'
        && event.seq > entry.seq && event.seq < lastStep.seq && event.data.message.toolCallId === callId)) return
      calls.push(callId)
    }
    return { resume: { kind: 'next-step', turn, step }, calls }
  }

  /** Subscribe to durable delivery of every answer in a recovered wait.
   * @param agent - The exact recovered Agent.
   * @param calls - Question calls verified by {@link readMaintenanceWait}.
   * @param resume - Release the Agent's held next step.
   */
  resumeAfterAnswers(agent: Agent, calls: readonly ToolCallId[], resume: () => void): void {
    const session = agent.session
    const ready = () => calls.every(call => this.query(session).some(batch => batch.callId === call && batch.acceptedAt !== undefined
      && (batch.deliveredAt !== undefined || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message =>
        message.source.kind === 'user-question-reply' && message.source.callId === call))))
    const owner = this.ctx
    const check = (changed: Session) => {
      if (changed !== session || !ready()) return
      this.checkpointObservers.delete(check)
      dispose()
      resume()
    }
    const dispose = owner.on('agent/disposed', ({ agent: exact }) => {
      if (exact !== agent) return
      this.checkpointObservers.delete(check)
      dispose()
    }, { global: true })
    this.checkpointObservers.add(check)
    check(session)
  }

  private parkTimedWait(agent: Agent, callId: ToolCallId, wait: TimedQuestionWait, rootId: SessionId): void {
    void this.transaction(agent.session, async () => {
      if (this.ctx.get('hostMaintenance')?.protects(rootId) !== true || this.waits.get(agent)?.get(callId) !== wait) return
      if (this.foregroundDelivered.get(agent)?.has(callId) === true) return
      wait.close(new UserQuestionError('The foreground question wait reached a maintenance stop.', 'ASK_MAINTENANCE'))
    }).catch((error: unknown) => { this.ctx.logger.warn(`Question wait could not park: ${String(error)}`) })
  }

  private releaseReply(session: Session, callId: ToolCallId, messageId: MessageId): void {
    const calls = this.queuedReplies.get(session)
    if (calls?.get(callId)?.messageId !== messageId) return
    calls.delete(callId)
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (ctx) => {
      this.userQuestionProjectionHandle = await ctx.sessionProjections.register(userQuestionProjectionDefinition)
      return () => { this.userQuestionProjectionHandle = undefined }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  private assertAdmission(agent: Agent): void {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) {
      throw new UserQuestionError(
        'human interaction requires the exact live calling agent when an agent is supplied',
        'CALLER_NOT_LIVE')
    }
    const policy = this.ctx.get('humanInteractionPolicy')
    const isSubagent = agent.session.header.origin === 'subagent'
    if (policy === undefined) {
      if (this.config.requirePolicy === true) {
        throw new UserQuestionError('human interaction requires a configured admission provider', 'POLICY_REQUIRED')
      }
      if (isSubagent) {
        throw new UserQuestionError('human interaction is unavailable while the calling agent is owned by another live agent; include the unresolved question or decision in the child agent\'s final result', 'DELEGATED_CALLER')
      }
      return
    }
    const parentChain: Agent[] = []
    let child = agent
    for (;;) {
      const parent = agents.list().find(candidate => agents.isOwnedBy(child.id, candidate))
      if (parent === undefined) break
      parentChain.push(parent)
      child = parent
    }
    const decision = policy.check({ agent, session: agent.session, isSubagent: isSubagent || parentChain.length > 0, parentChain })
    if (!decision.allowed) throw new UserQuestionError(decision.reason, 'INTERACTION_DENIED')
  }

  /** Read this Session's projected question batches, including pre-extension timed calls.
   * @param session - Session to query; no Agent is materialized or woken.
   * @returns Durable revisions plus legacy answerable calls.
   */
  query(session: Session): readonly UserQuestionBatch[] {
    const unsettled = this.unsettled.get(session)
    return this.readBatches(session).map(batch => unsettled?.get(batch.callId)?.previous ?? batch)
  }

  private readBatches(session: Session): readonly UserQuestionBatch[] {
    const state = this.userQuestionProjectionHandle?.readerFor(session)()
    if (state === undefined) throw new UserQuestionError('question projection is unavailable', 'NO_PROJECTION')
    const view = state.questions
    const batches = view.batches ?? []
    return [...batches, ...view.active.filter(row => !batches.some(batch => batch.callId === row.callId)).map(row => ({
      sessionId: session.id, asker: session.id, callId: row.callId, questions: row.questions,
      createdAt: state.callTimes?.[row.callId] ?? session.header.createdAt, revision: 0, status: row.state, answers: [],
    }))]
  }

  /** Aggregate a root tree from caller-supplied Sessions, including detached/cold reads.
   * @param root - Exact root Session identity.
   * @param sessions - Sessions supplied by the tree owner, including the root and complete parent chains.
   * @returns Batches whose durable parent chain reaches the named root; no cold Agent is created.
   */
  queryTree(root: Session['id'], sessions: readonly Session[]): readonly UserQuestionBatch[] {
    const byId = new Map(sessions.map(session => [session.id, session]))
    return sessions.filter((session) => {
      const visited = new Set<Session['id']>()
      let cursor: Session | undefined = session
      while (cursor !== undefined && !visited.has(cursor.id)) {
        if (cursor.id === root) return true
        visited.add(cursor.id)
        cursor = cursor.header.parentSession === undefined ? undefined : byId.get(cursor.header.parentSession)
      }
      return false
    }).flatMap(session => [...this.query(session)])
  }

  /** List individual questions for a Session decision queue.
   * @param session - Session already opened by the tree owner.
   * @returns One row per stable question identity, including staged answers and delivery facts.
   */
  listQuestions(session: Session): readonly UserQuestionEntry[] {
    return this.query(session).flatMap(({ questions, answers, ...batch }) => questions.map((question) => {
      const stagedAnswer = answers.find(answer => answer.id === question.id)
      return { ...batch, questionId: question.id, question: question.question,
        options: question.options ?? [], multiSelect: question.multiSelect === true, allowCustom: question.allowCustom !== false,
        status: batch.deliveredAt !== undefined && stagedAnswer !== undefined
          ? stagedAnswer.selected.length === 0 && !stagedAnswer.custom ? 'skipped' as const : 'answered' as const
          : batch.status,
        ...(stagedAnswer === undefined ? {} : { stagedAnswer }) }
    }))
  }

  /** Observe committed changes; callbacks do not wake models.
   * @param listener - Receives the owning Session and its projection after a relevant event.
   * @returns Idempotent unsubscription; service teardown also removes the listener.
   */
  subscribe(listener: (session: Session, batches: readonly UserQuestionBatch[]) => void): () => void {
    const publish = (session: Session) => listener(session, this.query(session))
    const stop = this.ctx.on('session/event', (session, event) => {
      if (event.type === 'user-question/batch' && this.unsettled.get(session)?.has(event.data.callId)) return
      if (event.type === 'user-question/batch' || event.type === 'tool/result' || event.type === 'user/message') publish(session)
    }, { global: true })
    this.checkpointObservers.add(publish)
    return () => {
      this.checkpointObservers.delete(publish)
      stop()
    }
  }

  private async commit(session: Session, batch: UserQuestionBatch): Promise<void> {
    session.append('user-question/batch', batch)
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined) await sessions.flush(session)
  }

  private async checkpoint(session: Session): Promise<void> {
    try {
      const sessions = this.ctx.get('sessions')
      if (sessions === undefined || await sessions.flush(session)) return
    } catch (cause: unknown) {
      throw new UserQuestionError('Question receipt could not be persisted. Retry the same submission.', 'QUESTION_COMMIT_UNCERTAIN', { cause })
    }
    throw new UserQuestionError('No persistence listener confirmed the question receipt. Retry after persistence is available.', 'QUESTION_COMMIT_UNCERTAIN')
  }

  private appendUnsettled(session: Session, previous: UserQuestionBatch, next: UserQuestionBatch, kind: PendingReceipt['kind']): void {
    const pending = this.unsettled.get(session) ?? new Map<ToolCallId, PendingReceipt>()
    pending.set(next.callId, { kind, previous })
    this.unsettled.set(session, pending)
    try { session.append('user-question/batch', next) }
    catch (error: unknown) {
      pending.delete(next.callId)
      throw error
    }
  }

  private async flushStaging(session: Session, callId: ToolCallId): Promise<void> {
    if (this.unsettled.get(session)?.get(callId)?.kind !== 'staging') return
    await this.checkpoint(session)
    this.publishReceipt(session, callId)
  }

  private publishReceipt(session: Session, callId: ToolCallId): void {
    if (this.unsettled.get(session)?.delete(callId) !== true) return
    for (const publish of this.checkpointObservers) {
      try { publish(session) }
      catch (error: unknown) { this.ctx.logger.warn(`question receipt observer failed: ${String(error)}`) }
    }
  }

  private async answerTransaction<T>(agent: Agent, action: () => Promise<T>): Promise<T> {
    this.assertAdmission(agent)
    const host = this.ctx.get('hostMaintenance')
    const release = host?.begin(this.ctx.get('agents')?.rootOf(agent).id ?? agent.id, 'user-question-submission')
    if (host !== undefined && release === undefined) {
      throw new RemoteError('maintenance/paused', 'Answers can be submitted after maintenance resumes.', {})
    }
    try { return await this.transaction(agent.session, action) }
    finally { release?.() }
  }

  private rejectFrozenSession(sessionId: SessionId): void {
    const host = this.ctx.get('hostMaintenance')
    if (host === undefined) return
    const agents = this.ctx.get('agents')
    const agent = agents?.get(sessionId)
    if (!host.allows(agent === undefined ? sessionId : agents?.rootOf(agent).id)) {
      throw new RemoteError('maintenance/paused', 'Answers can be submitted after maintenance resumes.', {})
    }
  }

  private transaction<T>(session: Session, action: () => Promise<T>): Promise<T> {
    const previous = this.transactions.get(session) ?? Promise.resolve()
    const result = previous.catch(() => { /* A failed transaction does not poison the next one. */ }).then(action)
    this.transactions.set(session, result)
    void result.finally(() => {
      if (this.transactions.get(session) === result) this.transactions.delete(session)
    }).catch(() => { /* The caller owns the original rejection. */ })
    return result
  }

  private batch(agent: Agent, callId: ToolCallId): UserQuestionBatch {
    const batch = this.readBatches(agent.session).find(item => item.callId === callId)
    if (batch === undefined) throw new UserQuestionError('the question call does not exist', 'QUESTION_NOT_FOUND')
    return batch
  }

  private validateAnswers(batch: UserQuestionBatch, answers: readonly AskUserQuestionAnswerItem[], complete: boolean): void {
    const ids = new Set(answers.map(answer => answer.id))
    if (ids.size !== answers.length || (complete && answers.length !== batch.questions.length)) {
      throw new UserQuestionError('the answer batch must name each question exactly once', 'BAD_ANSWER')
    }
    for (const answer of answers) {
      const question = batch.questions.find(item => item.id === answer.id)
      if (question === undefined || (question.multiSelect !== true && answer.selected.length > 1)
        || new Set(answer.selected).size !== answer.selected.length
        || (question.options !== undefined && answer.selected.some(label => !question.options?.some(option => option.label === label)))
        || (question.allowCustom === false && answer.custom !== undefined && answer.custom.length > 0)) {
        throw new UserQuestionError('the answer does not match the offered question', 'BAD_ANSWER')
      }
    }
  }

  private async acquireSessionAgent(sessionId: SessionId, signal: AbortSignal) {
    const held = await this.ctx.get('sessionAgentAcquisition')?.acquire(sessionId, signal)
    if (held !== undefined) return held
    // Preserve the ordinary API resolver's ownership and resume policy.
    const resolved = await this.ctx.get('typert')?.lookups.get('agent')?.resolve(sessionId)
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (agent === undefined || resolved !== agent) {
      throw new UserQuestionError('the question Session has no live Agent resolver', 'CALLER_NOT_LIVE')
    }
    return { agent, release() {} }
  }

  /** Stage an answer by Session identity, retaining specialized owners through commit.
   * @param sessionId - Question owner Session.
   * @param callId - Owning tool call.
   * @param answer - One answer or explicit skip.
   * @param expectedRevision - Optional projected revision comparison.
   * @param signal - Acquisition cancellation.
   * @returns Durable staging receipt, including conflicts.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async stageSessionAnswer(
    sessionId: SessionId,
    callId: ToolCallId,
    answer: AskUserQuestionAnswerItem,
    expectedRevision: number | undefined,
    signal: AbortSignal,
  ): Promise<UserQuestionSubmission> {
    this.rejectFrozenSession(sessionId)
    const held = await this.acquireSessionAgent(sessionId, signal)
    try { return await this.stageAnswer(held.agent, callId, answer, expectedRevision) }
    finally { held.release() }
  }

  /** Submit a complete batch by Session identity through the same admission and CAS checks.
   * @param sessionId - Question owner Session.
   * @param callId - Owning tool call.
   * @param submission - Complete answers and editing revision.
   * @param signal - Acquisition cancellation.
   * @returns Durable acceptance or conflict receipt.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async submitSessionBatch(
    sessionId: SessionId,
    callId: ToolCallId,
    submission: SubmitUserQuestionBatch,
    signal: AbortSignal,
  ): Promise<UserQuestionSubmission> {
    this.rejectFrozenSession(sessionId)
    const held = await this.acquireSessionAgent(sessionId, signal)
    try { return await this.submitBatch(held.agent, callId, submission) }
    finally { held.release() }
  }

  /** Attach a foreground wait by Session identity; stream closure releases residency.
   * @param sessionId - Question owner Session.
   * @param callId - Foreground tool call.
   * @param signal - Stream and acquisition lifetime.
   * @returns Host-computed remaining duration while the wait is live.
   */
  @Remote({ mode: 'stream', resources: { session: sessionId => sessionId } })
  async *attachSessionWait(sessionId: SessionId, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }> {
    const held = await this.acquireSessionAgent(sessionId, signal)
    try { yield* this.attachWait(held.agent, callId, signal) }
    finally { held.release() }
  }

  /** Durably stage one answer without delivering an incomplete batch.
   * @param agent - Exact live question owner.
   * @param callId - Owning call.
   * @param answer - One explicit answer or skip.
   * @param expectedRevision - Optional comparison against the projected revision.
   * @returns New batch, or conflict/already-submitted without side effects.
   */
  @Remote
  async stageAnswer(
    agent: Agent,
    callId: ToolCallId,
    answer: AskUserQuestionAnswerItem,
    expectedRevision?: number,
  ): Promise<UserQuestionSubmission> {
    return this.answerTransaction(agent, async () => {
      await this.flushStaging(agent.session, callId)
      const batch = this.batch(agent, callId)
      if (batch.acceptedAt !== undefined) {
        if (this.unsettled.get(agent.session)?.has(callId)) {
          throw new UserQuestionError('Question submission needs to be retried before editing.', 'QUESTION_COMMIT_UNCERTAIN')
        }
        return { status: 'already-submitted', batch }
      }
      if (batch.status === 'cancelled') return { status: 'closed', batch }
      if (expectedRevision !== undefined && expectedRevision !== batch.revision) return { status: 'conflict', batch }
      this.validateAnswers(batch, [answer], false)
      const next = { ...batch, revision: batch.revision + 1, status: 'partial' as const,
        answers: [...batch.answers.filter(item => item.id !== answer.id), answer] }
      this.appendUnsettled(agent.session, batch, next, 'staging')
      await this.flushStaging(agent.session, callId)
      return { status: 'submitted', batch: next }
    })
  }

  /** Accept one complete batch exactly once, resolving a live wait or queueing a late reply.
   * @param agent - Exact live question owner; RPC resolution must preserve native parent ownership.
   * @param callId - Owning call.
   * @param submission - Complete answers, or previously staged answers, and optional revision comparison.
   * @returns Durable acceptance receipt; repeated submissions never deliver a second reply.
   */
  @Remote
  async submitBatch(agent: Agent, callId: ToolCallId, submission: SubmitUserQuestionBatch): Promise<UserQuestionSubmission> {
    return this.answerTransaction(agent, async () => {
      await this.flushStaging(agent.session, callId)
      const batch = this.batch(agent, callId)
      if (batch.acceptedAt !== undefined) {
        const recovered = await this.completeAcceptance(agent, batch)
        return { status: recovered ? 'submitted' : 'already-submitted', batch: this.batch(agent, callId) }
      }
      if (batch.status === 'cancelled') return { status: 'closed', batch }
      if (submission.expectedRevision !== undefined && submission.expectedRevision !== batch.revision) return { status: 'conflict', batch }
      const answers = submission.answers ?? [...batch.answers]
      this.validateAnswers(batch, answers, true)
      const next: UserQuestionBatch = { ...batch, revision: batch.revision + 1,
        status: 'answer-queued', answers, acceptedAt: Date.now() }
      this.appendUnsettled(agent.session, batch, next, 'accepting')
      await this.completeAcceptance(agent, next)
      return { status: 'submitted', batch: this.batch(agent, callId) }
    })
  }

  private async markContinued(agent: Agent, callId: ToolCallId): Promise<void> {
    await this.transaction(agent.session, async () => {
      const batch = this.readBatches(agent.session).find(row => row.callId === callId)
      if (batch === undefined || batch.acceptedAt !== undefined || batch.status !== 'open'
        || this.continued(agent).some(question => question.callId === callId)) return
      await this.commit(agent.session, { ...batch, revision: batch.revision + 1, status: 'continued' })
    })
  }

  private async completeAcceptance(agent: Agent, batch: UserQuestionBatch, deferWake = false): Promise<boolean> {
    const { session } = agent
    const { callId } = batch
    const pending = this.unsettled.get(session)?.has(callId) === true
    const matches = (message: UserMessage): boolean => message.source.kind === 'user-question-reply' && message.source.callId === callId
    const delivered = batch.deliveredAt !== undefined || this.foregroundDelivered.get(agent)?.has(callId) === true
    const enqueued = this.queuedReplies.get(session)?.has(callId) === true
      || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)
    if (!pending && (delivered || enqueued)) return false

    await this.checkpoint(session)
    if (!delivered && !enqueued) {
      const resolve = this.foreground.get(agent)?.get(callId)
      if (resolve?.({ answers: [...batch.answers] }) === true) {
        const calls = this.foregroundDelivered.get(agent) ?? new Set<ToolCallId>()
        calls.add(callId)
        this.foregroundDelivered.set(agent, calls)
      } else {
        await this.deliver(agent, batch, deferWake)
      }
    }
    this.publishReceipt(session, callId)
    return true
  }

  private async deliver(agent: Agent, batch: UserQuestionBatch, deferWake: boolean): Promise<void> {
    const message = createUserMessage({
      source: { kind: 'user-question-reply', callId: batch.callId, outcome: 'answered' },
      ...attributedInput([{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question',
        callId: batch.callId, questions: batch.questions, answers: batch.answers }) }], humanInput(agent.id, 'user-question-reply')),
    })
    try {
      if (deferWake) agent.send(message, 'next-step', false)
      else agent.steer(message)
    } catch (error: unknown) {
      await this.commit(agent.session, { ...batch, revision: batch.revision + 1,
        error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    await this.checkpoint(agent.session)
  }

  private continued(agent: Agent): readonly PendingUserQuestion[] {
    return this.userQuestionProjectionHandle?.stateOf(agent.session).questions.active.filter(question => question.state === 'continued') ?? []
  }

  /**
   * Answer a continued question. The reply is steered into the agent as a
   * user message whose source names the call; that message is also the
   * record that closes the question in the projection.
   *
   * The only call this method can answer is one the projection lists as
   * `continued` on this Session, and it steers a user message into the running
   * turn, so it speaks for the person the Session runs for. A LiveShare reader
   * reaches it through the Session read role, which is safe only while an
   * approval question cannot become `continued`: the projection tracks only
   * calls made under the timed `ask_user_question` schema, and a call becomes
   * `continued` only by returning the pending result a timed wait produces (or,
   * for PTC, a pending dispatch) or by resume repair recording
   * `TOOL_OUTCOME_UNKNOWN` for a call the process never finished. Plan review
   * (`plan-review`) and the CUA approvals (`approval`) reach `ctx.userQuestions.ask`
   * without a `wait` and without a `timeout`, so their result is a settled
   * answer, an abort, or a failure, never a pending result, and they stay out
   * of the projection. A future approval surface must keep asking without
   * `wait`/`timeout`, or it must gain its own owner-only gate; giving it a timed
   * form makes an approval answerable by a share viewer.
   * @param agent - Live root agent for the owning Session.
   * @param callId - Continued question identity.
   * @param answer - Complete structured answer batch, one item per question of the call.
   * @returns Whether the question is still continued (`false` when this Session
   *   lists no such continued call, or its composition carries no Session
   *   projections); an accepted reply stays queued until the agent admits its
   *   user message.
   * @throws {UserQuestionError} `BAD_ANSWER` when the batch does not name each
   *   question of the call exactly once, or `REPLY_QUEUED` when a reply is
   *   already waiting for admission.
   */
  @Remote
  answer(agent: Agent, callId: ToolCallId, answer: AskUserQuestionAnswer): boolean {
    // The projection is the authorization: its `continued` entries are exactly the
    // timed asks still answerable, and an approval ask never enters it. Reading the
    // fold directly also keeps this method off any answerer a viewer could install.
    if (this.userQuestionProjectionHandle === undefined) return false
    this.assertAdmission(agent)
    this.rejectFrozenSession(agent.id)
    const question = this.continued(agent).find(item => item.callId === callId)
    if (question === undefined) return false
    const queued = this.queuedReplies.get(agent.session)
    const matches = (message: UserMessage): boolean =>
      message.source.kind === 'user-question-reply' && message.source.callId === callId
    if (queued?.has(callId) || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) {
      throw new UserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
    }
    // The gateway validated the batch's shape from the type; the model-facing
    // contract also promises one item per question, which only this owner of
    // the asked questions can check before the batch reaches the model.
    const answered = new Set(answer.answers.map(item => item.id))
    if (answered.size !== answer.answers.length
      || question.questions.length !== answer.answers.length
      || !question.questions.every(item => answered.has(item.id))) {
      throw new UserQuestionError(
        `the answer batch for ${callId} must name each of its ${String(question.questions.length)} questions exactly once`,
        'BAD_ANSWER')
    }
    const message = createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      ...attributedInput([{
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question', tool: 'ask_user_question', callId,
          questions: question.questions, answers: answer.answers,
        }),
      }], humanInput(agent.id, 'user-question-reply')),
    })
    const calls = queued ?? new Map<ToolCallId, QueuedReply>()
    calls.set(callId, { messageId: message.id })
    this.queuedReplies.set(agent.session, calls)
    try {
      agent.steer(message)
    } catch (error: unknown) {
      this.releaseReply(agent.session, callId, message.id)
      throw error
    }
    return true
  }

  /**
   * Let one answer UI hold a live timed wait. Closing the stream releases its claim.
   * @param agent - Admitted live agent owning the question.
   * @param callId - Foreground tool call to attach to.
   * @param signal - Remote stream cancellation, including Client disconnect.
   * @returns One Host-computed remaining duration, or no frames once the wait ended.
   */
  @Remote({ mode: 'stream' })
  async *attachWait(agent: Agent, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }> {
    this.assertAdmission(agent)
    const wait = this.waits.get(agent)?.get(callId)
    if (wait !== undefined) yield* wait.attach(signal)
  }

  /**
   * Foreground wait whose first settlement the Client decides: the Client
   * rejects with `ASK_TIMED_OUT` when its countdown ends, and this method maps
   * that code to the pending result.
   * @param request - Questions, live owner agent, and abort signal.
   * @param callId - Tool call identity the Client card is keyed by.
   * @param timeoutMs - Positive foreground wait in milliseconds.
   * @returns The answer when it arrives inside the window, otherwise a pending
   *   result, also when no connected Client claimed the request by the deadline.
   * @throws {UserQuestionError} `BAD_TIMEOUT` for a non-integer, non-positive,
   *   or oversized wait.
   */
  async askTimed(
    request: AskUserQuestionRequest & { agent: Agent },
    callId: ToolCallId,
    timeoutMs: number,
  ): Promise<TimedUserQuestionResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new UserQuestionError('timeout must fit a positive platform timer', 'BAD_TIMEOUT')
    }
    this.assertAdmission(request.agent)
    const calls = this.waits.get(request.agent) ?? new Map<ToolCallId, TimedQuestionWait>()
    if (calls.has(callId)) throw new UserQuestionError('the question call already has a foreground wait', 'DUPLICATE_WAIT')
    const wait = new TimedQuestionWait(Date.now() + timeoutMs, request.signal,
      new UserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'))
    calls.set(callId, wait)
    this.waits.set(request.agent, calls)
    const rootId = this.ctx.get('agents')?.rootOf(request.agent).id
    if (rootId !== undefined && this.ctx.get('hostMaintenance')?.protects(rootId) === true) {
      this.parkTimedWait(request.agent, callId, wait, rootId)
    }
    try {
      try {
        return await this.ask({ ...request, signal: wait.signal, wait: { callId, timed: true } })
      } catch (error) {
        if (wait.signal.aborted) throw wait.signal.reason
        if (error instanceof UserQuestionError && error.code === 'NO_PROVIDER') {
          await wait.done
          throw wait.signal.reason
        }
        throw error
      }
    } catch (error) {
      if (error instanceof UserQuestionError && (error.code === 'ASK_TIMED_OUT' || error.code === 'ASK_MAINTENANCE')) {
        await this.markContinued(request.agent, callId)
        if (error.code === 'ASK_MAINTENANCE') {
          const parked = this.maintenanceWaits.get(request.agent) ?? new Set<ToolCallId>()
          parked.add(callId)
          this.maintenanceWaits.set(request.agent, parked)
        }
        return { pending: true, callId }
      }
      if (wait.signal.aborted) throw abortedQuestion(error)
      throw error
    } finally {
      wait.close(abortedQuestion())
      calls.delete(callId)
      if (calls.size === 0) this.waits.delete(request.agent)
    }
  }

  /**
   * Ask the scoped answerer waterfall and wait for the user's answer.
   *
   * When a caller supplies an agent, human interaction is valid only for the
   * exact live instance of an ordinary Session. Explicit subagent origin
   * rejects delegated callers; historical ordinary forks may retain parent
   * metadata and still ask normally.
   *
   * @param request Questions, owner agent, and abort signal.
   * @returns The answer chosen or typed by the human.
   * @throws {UserQuestionError} code `ASK_ABORTED` when the supplied signal
   *   is already or becomes aborted, `CALLER_NOT_LIVE` when a supplied agent
   *   is not the registry's exact live instance, `DELEGATED_CALLER` when
   *   that live agent has subagent origin, or `PROVIDER_ERROR`, keeping the
   *   original message, when an answerer fails with a value that is not a
   *   `HarnessError`; a coded `HarnessError` from an answerer keeps its `name`
   *   and `code`.
   */
  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.signal?.aborted) {
      throw abortedQuestion()
    }
    if (request.questions.length === 0) {
      throw new UserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const agent = request.agent
    if (agent !== undefined) this.assertAdmission(agent)
    else if (this.config.requirePolicy === true || this.ctx.get('humanInteractionPolicy') !== undefined) {
      throw new UserQuestionError('human interaction requires an exact live caller', 'CALLER_NOT_LIVE')
    }
    // A presentation intent asserts two things the types cannot: that the
    // named approve label is one of this question's own options, and that a
    // plan-review carries the plan it is a review of. A UI honouring the
    // intent answers with that label, and shows that detail as the plan, so
    // either gap would put a choice the asker never offered — or an approval of
    // something invisible — in front of the user. Caught at the asker, where
    // the mistake is, rather than in each UI.
    for (const question of request.questions) {
      const intent = question.intent
      if (intent === undefined) continue
      const labels = intent.kind === 'approval'
        ? [intent.approve, intent.reject, ...intent.always === undefined ? [] : [intent.always]]
        : [intent.approve]
      const options = question.options ?? []
      const unoffered = labels.find(label => !options.some(option => option.label === label))
      if (unoffered !== undefined) {
        if (intent.kind === 'plan-review') {
          throw new UserQuestionError(
            `question ${question.id} declares intent ${intent.kind} whose approve label `
            + `${JSON.stringify(intent.approve)} names none of its options`,
            'BAD_INTENT')
        }
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} whose action label `
          + `${JSON.stringify(unoffered)} names none of its options`, 'BAD_INTENT')
      }
      if (question.detail === undefined) {
        const detail = intent.kind === 'approval' ? 'scope detail it requires' : 'detail it reviews'
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} without the ${detail}`, 'BAD_INTENT')
      }
      if (intent.kind === 'approval') {
        if (request.questions.length !== 1) {
          throw new UserQuestionError(`approval presentation requires one question; received ${request.questions.length}`, 'BAD_INTENT')
        }
        if (question.multiSelect === true) {
          throw new UserQuestionError(`approval question ${question.id} does not support multiSelect`, 'BAD_INTENT')
        }
        if (request.wait !== undefined) {
          throw new UserQuestionError(`approval question ${question.id} requires a blocking request without wait`, 'BAD_INTENT')
        }
        if (new Set(labels).size !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires distinct action labels; received ${JSON.stringify(labels)}`, 'BAD_INTENT')
        }
        if (options.length !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires ${labels.length} options matching its actions; received ${options.length}`, 'BAD_INTENT')
        }
      }
    }
    const callId = request.wait?.callId
    let completion: ReturnType<typeof Promise.withResolvers<AskUserQuestionAnswer>> | undefined
    if (agent !== undefined && callId !== undefined) {
      this.query(agent.session)
      if (!this.userQuestionProjectionHandle?.readerFor(agent.session)()?.questions.batches?.some(batch => batch.callId === callId)) {
        await this.ctx.get('hostMaintenance')?.trackCrashQuestion?.(agent.id, callId, true)
        await this.commit(agent.session, { sessionId: agent.id, asker: agent.id, callId,
          questions: request.questions, createdAt: Date.now(), revision: 0, status: 'open', answers: [] })
      }
      completion = Promise.withResolvers<AskUserQuestionAnswer>()
      const calls = this.foreground.get(agent) ?? new Map<ToolCallId, (answer: AskUserQuestionAnswer) => boolean>()
      const resolve = completion.resolve
      calls.set(callId, (answer) => {
        if (request.signal?.aborted) return false
        resolve(answer)
        return true
      })
      this.foreground.set(agent, calls)
    }
    const noAnswerer = () => Promise.reject(new UserQuestionError(
      'no user-questions answerer accepted the request',
      'NO_PROVIDER',
    ))
    try {
      const presentation = (agent === undefined
        ? this.ctx.waterfall('user-questions/request', request, noAnswerer)
        : this.ctx.waterfall(
          scopeTarget(agent, agent),
          'user-questions/request',
          { ...request, agent },
          noAnswerer,
        ))
      // A missing presentation must not prevent a queue consumer resolving a live wait.
      const waiting = completion
      let onAbort: (() => void) | undefined
      if (waiting !== undefined) {
        onAbort = () => { waiting.reject(request.signal?.reason ?? abortedQuestion()) }
        request.signal?.addEventListener('abort', onAbort, { once: true })
        if (request.signal?.aborted) onAbort()
      }
      try {
        const answer = waiting === undefined ? await presentation
          : await Promise.race([waiting.promise, presentation.catch((error) => {
            if (restoreUserQuestionError(error) instanceof UserQuestionError
              && (restoreUserQuestionError(error) as UserQuestionError).code === 'NO_PROVIDER'
              && request.wait?.timed === true) return waiting.promise
            throw error
          })])
        if (agent !== undefined && callId !== undefined) {
          if (this.foregroundDelivered.get(agent)?.has(callId) === true) {
            return { answers: [...this.batch(agent, callId).answers] }
          }
          const receipt = await this.submitBatch(agent, callId, { answers: answer.answers })
          return { answers: [...receipt.batch.answers] }
        }
        return answer
      } finally {
        if (onAbort !== undefined) request.signal?.removeEventListener('abort', onAbort)
      }
    } catch (error) {
      const restored = restoreUserQuestionError(error)
      if (restored instanceof UserQuestionError) throw restored
      if (request.signal?.aborted) {
        throw abortedQuestion(error)
      }
      if (restored instanceof HarnessError) throw restored
      const message = error instanceof Error ? error.message : 'the user-questions answerer failed before the user answered'
      throw new UserQuestionError(message, 'PROVIDER_ERROR', { cause: error })
      throw restored
    } finally {
      if (agent !== undefined && callId !== undefined) {
        const calls = this.foreground.get(agent)
        calls?.delete(callId)
        if (calls?.size === 0) this.foreground.delete(agent)
      }
    }
  }
}

export default UserQuestionService
