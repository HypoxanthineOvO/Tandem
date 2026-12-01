/**
 * Owns subagent startup, message admission, cold resume, and execution lifetimes.
 * One child lock orders input acceptance and closure; one activation map owns
 * capacity, parent relationships, and resource release across all providers.
 *
 * @module @deepseek-ai/dsh-subagent/manager
 */

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions, CreateAgentOptions, InboxTarget, MaintenanceWaitPlan, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ReasoningEffortId, contentHasImage, createUserMessage, errorChain, freezeMessage } from '@deepseek-ai/dsh-llm'
import { attributedInput, humanInput, systemInput } from './input-attribution.ts'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionId, SessionEvent, SessionHeader, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionObservation, SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import {
  appendDelegatedPolicyOverrides, applyChildComposition, captureDelegatedPolicyOverrides,
  childSessionMeta, resolveChildAgentOptions, resolveChildDepth,
} from './child-agent.ts'
import type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
import { createAgentMessage, withContinuableReturnGuidance, createSettlementMessage, settlementModelNotice } from './continuation-messages.ts'
import { assertSubagentMaxDepth } from './depth.ts'
import { foldSubagentDescriptor, snapshotSubagentDescriptor } from './descriptor.ts'
import type { SubagentDescriptorData } from './descriptor.ts'
import { catalogNames, establishCatalogChild, establishExternalCatalogChild } from './catalog.ts'
import { AssistantOutputFold } from './assistant-output.ts'
import { requireInitialModel, restorationOptions } from './model-selection.ts'
import { SubagentError } from './error.ts'
import { isAdjacentAgentSendMessageTool } from './internal.ts'
import type { ActivationObserver } from './lifecycle.ts'
import type {
  ContinuableCreateRequest, ContinuableCreateSpec, SubagentInterruptAuthority,
  ManagedSubagentActivationSpec as SubagentActivationSpec, SubagentActivation, SubagentLiveAcquisition, SubagentStartRequest, SubagentRun,
  SubagentSendMessageOptions, SubagentResult, ResolvedSubagentStartRequest,
} from './types.ts'
import { attachStructuredRuntime } from './structured.ts'
import type { StructuredAttachment } from './structured.ts'
import { delegationMessage, treeRelation } from './message-attribution.ts'
import { effectMessageId, isLegacySummaryReminder, lastAdmittedBrowserInput } from './human-summary-permit.ts'
import { deliverTaskHandoff } from './task-handoff.ts'
import { listChildren, listDescendants } from './list-children.ts'
import { externalDescriptor, externalTurnHeads, externalReadonlyTask, legacyReadonlyInstructions, recordExternalTurn, externalActivityRecorder, type ExternalDescriptor, type ExternalTurnRecord, type ExternalTurnSettlement } from './external-continuation.ts'
import { ROOT_AGENT_NAME, SiblingNameReservations, agentAddress, joinAgentPath } from './names.ts'
import type { SubagentCatalogEntry } from './projection-types.ts'
import type { SubagentCapacity, SubagentMemberNames } from './types.ts'
import { treePath, type TreeNode } from './tree-routing.ts'
import type { SubagentInterruptReceipt, SubagentDelivery } from './control-types.ts'
import type { SubagentAdmissionRequest, SubagentQuotaGroup } from './admission.ts'
import { ActivationPool, ChildLock, activationAgent, captureLocalResult, foldLocalResult, observeLocalFailure, requireLocalActivation } from './activation.ts'
import type { Activation, ActivationResource, LocalActivation } from './activation.ts'
import { lastDirectHumanInput, type ContinuityIntegration } from './continuity/controller.ts'
import { withResultWorkload } from './result-workload.ts'
import type { NativeActivationIdentity, NativeActivationRecord, NativeActivationSettlement } from './activation-recovery.ts'
import { BatchQueue, batchTaskPrompt, boundedBatchOutput, classifyBatchReport } from './batch-queue.ts'
import { reportedOutcome, type BatchAttempt, type BatchResult } from './batch-records.ts'

/** Inputs shared by model steering and human prompt delivery. */
type AcceptedNativeActivation = Extract<NativeActivationRecord, { phase: 'accepted' }>
type NativePermissions = NonNullable<AcceptedNativeActivation['composition']['permissions']>

type ChildDeliveryOptions = {
  readonly sender?: Agent
  readonly input?: UserMessage
  readonly finalizeInput?: (message: UserMessage) => UserMessage
  readonly assertPermit?: () => void
} & (
  | {
    readonly delivery: 'steer'
    /**
     * A provided host source is preserved on the user message; omission attributes
     * an adjacent-Agent message to the parent.
     */
    readonly source?: MessageSource
    readonly signal: AbortSignal
  }
  | { readonly delivery: 'queue'; readonly source: MessageSource; readonly signal: AbortSignal }
  | { readonly delivery: 'managed-effect'; readonly source: MessageSource; readonly signal: AbortSignal; readonly effectId: string; readonly steer?: boolean }
)

/** Package-private hooks supplied by the owning service. */
interface SubagentHost {
  catalogOf(session: Session): readonly SubagentCatalogEntry[]
  startExternal(name: string, request: ResolvedSubagentStartRequest): Promise<SubagentRun>
  externalActivityIntervalMs(): number
  externalContinuable(name: string): boolean
  /** Resolve one provider's detached continuable-creation contribution. */
  prepareContinuable(name: string, request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>
  /** Build the lifecycle observer for one Activation residency epoch. */
  observeActivation(provider: string, childId: SessionId, parent: Agent): ActivationObserver
  /** Optional continuity return-flow integration owned by the runtime service. */
  readonly continuity?: ContinuityIntegration
}

/** Inputs shared by fresh and resumed Activation materialization. */
interface MaterializeBase {
  childId: SessionId
  provider: string
  parent: Agent
  signal: AbortSignal
  delivery?: 'parent' | 'caller' | undefined
  name?: string | undefined
  batch?: BatchAttempt
  admission: SubagentAdmissionRequest
}

/** Creation inputs for a local residency or one external backend execution. */
type MaterializeInputs = MaterializeBase & (
  | {
    kind: 'local'
    /**
     * Creation inputs; absent for a cold resume, which loads the persisted
     * session — including the delegation policy events a fresh creation seeded,
     * so a resume never re-captures the parent's policy.
     */
    create?: {
      /** Absolute initial directory captured before provider preparation. */
      cwd: string
      seed: readonly SessionEvent[] | undefined
      meta: NonNullable<CreateAgentOptions['meta']>
      /** Exact parent-log prefix length inside {@link seed}. */
      inheritedEventCount: SessionLogOffset
      /** Policy captured at delegation: the parent's sandbox override plus the approval pin. */
      delegatedPolicies: DelegatedPolicyOverrides
      readonly initialModel: ModelSelection
      /** Child-owned composition record appended after the inherited marker. */
      descriptor: SubagentDescriptorData
    }
    agentOptions: AgentOptions
    composition: ChildComposition
    outputSchema?: ObjectJsonSchema | undefined
    outputStart?: SessionLogOffset
    recoveryRecord?: AcceptedNativeActivation
  }
  | { kind: 'external'; start: (signal: AbortSignal) => Promise<SubagentRun> }
)

/**
 * One admitted materialization and the exact live ancestry observed at its
 * synchronous admission point. Retaining identities lets a scoped teardown
 * keep waiting even if an intermediate Agent leaves the registry meanwhile.
 */
interface Materialization {
  readonly lineage: readonly Agent[]
  readonly settled: Promise<void>
  readonly controller: AbortController
}

/** Residency state observed by the natural-settlement watcher. */
type SettlementState = 'closed' | 'retry' | 'wait' | 'ready'

/** Result of the final child-lock settlement decision. */
type SettlementAttempt =
  | Exclude<SettlementState, 'ready'>
  | { readonly done: Promise<void> }

type ExternalSettlementCheckpoint = SessionEvent<'subagent/external-turn'>

interface ExternalSettlementBlocker {
  readonly rootId: SessionId
  readonly pending: Map<SessionSeq, ExternalTurnSettlement | undefined>
  cleanupUnverified: boolean
}

/** Identity of an accepted message, with its batch id when delivery is deferred. */
export type SubagentMessageReceipt = { readonly messageId: MessageId; readonly batchId?: string }

function inboxReceipts(agent: Agent, from: SessionLogOffset) {
  const session = agent.session
  const receipts: { message: UserMessage; time: number; seq: SessionSeq }[] = []
  for (let i = Number(from); i < session.seq; i++) {
    const event = session.eventAt(SessionSeq(i))
    if (event?.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) receipts.push({ message, time: event.time, seq: event.seq })
    }
  }
  return receipts
}

function terminalReport(source: MessageSource, childId: SessionId, parentId: SessionId) {
  if (source.kind !== 'agent-message' || source.senderSessionId !== childId || source.message?.target !== parentId) return
  if (source.message.kind === 'result') return reportedOutcome(source.message.resultStatus)
  if (source.message.kind === 'report' && source.message.reportKind === 'completed') return 'completed'
}

function hasDeliveredCompletion(parent: Agent, childId: SessionId, start: SessionLogOffset, through = Infinity): boolean {
  return inboxReceipts(parent, start).some(({ message, time }) => time <= through
    && terminalReport(message.source, childId, parent.id) === 'completed')
}

function finalTurn(events: readonly SessionEvent[], start: SessionLogOffset) {
  return events.findLast(event => event.type === 'turn/start' && event.seq >= start)
}

/** Verify an opening input even when it was claimed just before the checkpoint. */
function hasNativeOpening(events: readonly SessionEvent[], from: number, id: MessageId, settled: boolean): boolean {
  let pending: { target: InboxTarget; index: number } | undefined
  for (let index = from; index < events.length; index++) {
    const event = events[index]
    if (event?.type === 'user/message' && event.data.id === id) return true
    if (event?.type !== 'agent/inbox/spliced') continue
    const { target, start, inserted, outcome, removedCount = 0 } = event.data
    const offset = inserted.findIndex(message => message.id === id)
    if (offset >= 0) {
      if (settled) return true
      pending = { target, index: start + offset }
    } else if (pending?.target === target && start <= pending.index) {
      if (pending.index >= start + removedCount) pending.index += inserted.length - removedCount
      else if (outcome !== 'canceled') return true
      else pending = undefined
    }
  }
  return pending !== undefined
}

function matchesNativeIdentity(left: NativeActivationIdentity, right: NativeActivationIdentity): boolean {
  return left.activationId === right.activationId && left.childId === right.childId
    && left.parentId === right.parentId && left.rootId === right.rootId
}

function hasNativeTerminal(events: readonly SessionEvent[], record: AcceptedNativeActivation): boolean {
  return events.some(row => row.type === 'subagent/activation-settlement' && matchesNativeIdentity(row.data, record))
}

/** The newest child-owned limits apply even if its parent receipt could not be committed. */
function newestBoundNative(events: readonly SessionEvent[], childId: SessionId, parentId: SessionId): AcceptedNativeActivation | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'subagent/activation' && event.data.phase === 'accepted' && event.data.composition.permissions !== undefined
      && event.data.childId === childId && event.data.parentId === parentId) return event.data
  }
}

function parentOffsetForTurn(parent: Agent, start: SessionLogOffset, turn: SessionEvent | undefined): SessionLogOffset {
  if (turn === undefined) return start
  const first = inboxReceipts(parent, start).find(receipt => receipt.time >= turn.time)
  return first === undefined ? parent.session.seq : SessionLogOffset(first.seq)
}

function delegateArguments(raw: string): object | undefined {
  try {
    const value: unknown = raw ? JSON.parse(raw) : {}
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value
  } catch (_error: unknown) {
    // The tool pipeline reports invalid JSON as the call's own error.
  }
}

function batchResult(result: SubagentResult): BatchResult {
  const outcome = result.cleanup?.quiescence === 'unverified' ? 'unconfirmed'
    : result.modelReceipt?.permissionDenied !== undefined ? 'failed'
      : result.stopReason === 'completed' ? 'completed' : result.stopReason === 'aborted' ? 'cancelled' : 'failed'
  return { outcome, ...boundedBatchOutput(result.output) }
}

/** Render only the safe outer message from execution or teardown failures. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown teardown failure'
}

/**
 * Find the durable child message already admitted for one managed effect.
 * @param events - child-owned session events.
 * @param effectId - stable managed-effect identity.
 * @returns the previously admitted message id, or undefined.
 */
export function admittedEffectMessageId(events: readonly SessionEvent[], effectId: string): MessageId | undefined {
  return effectMessageId(events, effectId)
}

/** Own subagent requests and the resources of every live activation. */
export class SubagentManager {
  private readonly processStartedAt = Date.now() - process.uptime() * 1000

  /** Child session id → its live Activation. Process-local, never durable. */
  private readonly resident = new Map<SessionId, Activation>()
  /** Root identities retain their pool across child settlement without retaining dead roots. */
  private readonly rootPools = new WeakMap<Agent, ActivationPool>()
  /** Materializations admitted before drain, tracked through publication or rollback. */
  private readonly materializations = new Set<Materialization>()
  /** Per-child serializer shared by delivery, release, and disposal. */
  private readonly locks = new ChildLock()
  private readonly names = new SiblingNameReservations()
  /** Structural Cordis owner of every Activation handle. */
  private readonly ownerCtx: Context
  private readonly maintenance: Context['hostMaintenance'] | undefined
  /**
   * Exact roots whose host teardown has begun, with the live lineage members
   * observed under each root. Entries remain until that exact root leaves the
   * Agent registry, closing admission throughout its host's teardown without
   * poisoning a later same-id replacement.
   */
  private readonly closingScopes = new Map<Agent, Set<Agent>>()
  private readonly liveHolds = new Map<Activation, Set<symbol>>()
  private readonly humanReports = new Map<SessionId, Promise<void>>()
  private readonly unresolvedExternal = new Map<SessionId, ExternalSettlementBlocker>()
  private readonly externalRetries = new Map<string, { parent: Agent; abort: AbortController; done: Promise<void> }>()
  private readonly nativeRecords = new WeakMap<LocalActivation, AcceptedNativeActivation>()
  /** Previously settled records attest idle residency without owning a new settlement. */
  private readonly idleNativeRecords = new WeakMap<LocalActivation, AcceptedNativeActivation>()
  private readonly restoredWithoutInput = new WeakSet<LocalActivation>()
  private readonly unresolvedNative = new Map<SessionId, SessionId>()
  private readonly parkedJoins = new WeakSet<Agent>()
  private readonly parentOffsets = new WeakMap<Activation, SessionLogOffset>()
  private readonly batches: BatchQueue
  private readonly ownerReadyChecks = new WeakSet<Agent>()
  private readonly idleBatchChecks = new WeakSet<Agent>()
  private readonly unresolvedCrashEffects = new WeakSet<Agent>()
  private draining = false

  /**
   * Build one manager inside the service's Agent-injected context.
   * @param ctx - context providing Agents, Sessions, and teardown ownership.
   * @param host - provider dispatch and lifecycle observation owned by the service.
   * @param maxActiveSubagents - the current configured child capacity.
   * @param configuredQuota - preset group lookup; absence applies no preset quota.
   * @param batchDeadlineMs - deadline sampled once when a new static delegation batch opens.
   */
  constructor(
    private readonly ctx: Context,
    private readonly host: SubagentHost,
    private readonly maxActiveSubagents: () => number,
    private readonly configuredQuota: (preset: string | undefined) => SubagentQuotaGroup | undefined = () => undefined,
    batchDeadlineMs: () => number = () => 3_600_000,
  ) {
    // Ordinary Cordis owner effects unwind in reverse registration order, which
    // cannot express the dynamic child graph. Register the private scope's
    // structural disposer FIRST and the drain SECOND, so reverse unwind invokes
    // the drain before releasing the scope; a cleanup effect on the same scope
    // as the Agent handles would let structural handle disposal bypass
    // child-first ordering.
    const handoffs = new ChildLock()
    ctx.on('subagent/task-handoff-deliver', async (recipient, input) => {
      const release = this.maintenanceTicket(recipient, 'task-handoff')
      try {
        return await handoffs.run(recipient.id, async () => {
          this.assertMessageSender(recipient)
          this.assertAdmitting(recipient)
          if (this.ctx.agents.rootOf(recipient).id !== input.rootId) throw new SubagentError('handoff recipient is outside the owner tree', 'UNAUTHORIZED')
          return deliverTaskHandoff(recipient, input, {
            flush: () => recipient.ctx.sessions.flush(recipient.session),
            send: message => this.sendWaking(recipient, message, recipient.status === 'idle' ? 'queue' : 'steer'),
          })
        })
      } finally { release() }
    }, { global: true })
    const scope = ctx.plugin(function activationOwner() {})
    this.ownerCtx = scope.ctx
    // The Host outlives application disposal; its Cordis registration does not.
    const maintenance = this.maintenance = ctx.get('hostMaintenance')
    this.batches = new BatchQueue({
      flush: session => ctx.sessions.flush(session),
      parent: id => ctx.agents.get(id),
      canSend: (parent, rootId) => {
        if (this.draining || this.closingTeardownFor(parent) !== undefined || ctx.agents.rootOf(parent).id !== rootId
          || maintenance?.protects(rootId) === true) return false
        if (parent.status === 'idle' && parent.maintenanceActive !== true) return true
        this.watchBatchIdle(parent)
        return false
      },
      send: (parent, message) => this.sendWaking(parent, message, 'queue'),
      deadlineMs: batchDeadlineMs,
      warn: (message, error) => ctx.logger.warn(`${message}: ${errorChain(error)}`),
      delivered: (session, batchId) => {
        for (const [childId, blocker] of this.unresolvedExternal) {
          for (const [seq, settlement] of blocker.pending) {
            const attempt = settlement?.batch?.attempt
            if (attempt?.parentId === session.id && attempt.batchId === batchId && this.batches.deliveryConfirmed(session, attempt)) {
              this.clearExternalSettlement(childId, seq)
            }
          }
        }
      },
      drained: (session) => {
        const activation = this.resident.get(session.id)
        if (activation !== undefined && activationAgent(activation)?.session === session) this.wake(activation)
      },
    })
    ctx.on('tools/pre-execute', async (exec, next) => {
      const { agent, toolStep } = exec
      if (agent !== undefined && toolStep !== undefined && exec.parent === undefined
        && exec.name === 'delegate' && ctx.get('sessionPersistence') !== undefined
        && ctx.agents.get(agent.id) === agent) {
        const assistant = agent.session.ownEvents().findLast(event => event.type === 'assistant/message')
        const definition = toolStep.declarations.find(candidate => candidate.name === 'delegate')
        if (assistant?.type === 'assistant/message' && definition?.isConcurrencySafe !== undefined
          && assistant.data.message.content.some(call => call.type === 'tool-call' && call.id === exec.callId)) {
          const slots = assistant.data.message.content.flatMap(call => {
            if (call.type !== 'tool-call' || call.name !== 'delegate') return []
            const args = delegateArguments(call.arguments)
            return args !== undefined && (!('role' in args) || args.role !== 'manager')
              && definition.isConcurrencySafe?.(args) ? [call.id] : []
          })
          await this.batches.open(agent.session, ctx.agents.rootOf(agent).id, assistant.seq, slots)
        }
      }
      return next()
    })
    ctx.on('agent/created', ({ agent, source }) => {
      if (source === 'resume') this.observeSettlementOwner(agent)
      return undefined
    }, { global: true })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.ownerReadyChecks.has(agent)) this.batches.background(agent.session)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'step/end' || !session.isOwnSeq(event.seq)) return
      const owner = ctx.agents.get(session.id)
      if (owner === undefined || !this.ownerReadyChecks.has(owner)) this.batches.background(session)
    })
    if (maintenance !== undefined) ctx.effect(() => maintenance.registerProbe('subagent-manager', (rootId) => {
      const matches = (parent: Agent): boolean => rootId === undefined || ctx.agents.rootOf(parent).id === rootId
      return [
        ...[...this.resident.values()].filter(item => matches(item.parent) && (item.kind === 'external' || !maintenance.owns(item.childId)))
          .map(item => ({ sessionId: item.childId, code: item.kind === 'external' ? 'maintenance/external-prompt' : 'maintenance/child-owner-unavailable' })),
        ...[...this.resident.values()].flatMap((item) => {
          if (!matches(item.parent) || item.kind !== 'local' || this.canReopenNative(item)) return []
          return [{ sessionId: item.childId, code: item.delivery === 'caller' ? 'maintenance/native-caller-wait-unavailable'
            : 'maintenance/native-child-unverifiable-permissions' }]
        }),
        ...[...this.unresolvedNative].filter(([, root]) => rootId === undefined || rootId === root)
          .map(([sessionId]) => ({ sessionId, code: 'maintenance/native-settlement-unverified' })),
        ...[...this.unresolvedExternal].filter(([, blocker]) => rootId === undefined || rootId === blocker.rootId)
          .map(([sessionId]) => ({ sessionId, code: 'maintenance/external-settlement-unverified' })),
      ]
    }))
    if (maintenance !== undefined) ctx.effect(function* (this: SubagentManager) {
      if (maintenance.registerNativeChildProof !== undefined) yield maintenance.registerNativeChildProof((id) => {
        const local = this.resident.get(id)
        return local?.kind === 'local' && this.canReopenNative(local)
      })
      yield ctx.on('agent/maintenance-reopen', async (checkpoint, next) => {
        if (checkpoint.parentId === undefined) return next()
        if (maintenance.reopening?.(checkpoint.sessionId) !== true) return
        return await this.reopenNative(checkpoint.sessionId, checkpoint.parentId)
      }, { global: true })
      yield ctx.on('agent/maintenance-wait-ref', (agent, position, next) => {
        if (!this.parkedJoins.has(agent)) return next()
        const children = [...this.resident.values()].filter(activation => activation.parent === agent
          && (activation.kind !== 'local' || !this.idleNativeRecords.has(activation) || activation.ownedChildren.size > 0))
        if (children.length === 0) return next()
        const records = children.map(item => item.kind === 'local' ? this.nativeRecords.get(item) ?? this.idleNativeRecords.get(item) : undefined)
        if (records.some(record => record === undefined)) {
          throw new Error('A child wait has no durable native activation')
        }
        const seqs = records.map(record => agent.session.ownEvents().findLast(event => event.type === 'subagent/activation'
          && event.data.phase === 'accepted' && event.data.activationId === record?.activationId)?.seq)
        if (seqs.some(seq => seq === undefined)) throw new Error('A parked dependency has no parent receipt')
        const receipt = agent.session.ownEvents().findLast(event => event.type === 'subagent/activation-received')?.seq ?? 0
        const ref = `subagents:${position.turn}:${position.step}:${receipt}:${seqs.join(',')}`
        if (ref.length > 256) throw new Error('Native child wait exceeds the checkpoint limit')
        return ref
      }, { global: true })
      yield ctx.on('agent/native-crash-unverified', (agent) => { this.unresolvedCrashEffects.add(agent) }, { global: true })
      yield ctx.on('agent/native-crash-wait', (agent, turn, ids, next) => {
        const events = agent.session.ownEvents()
        const step = events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
        if (step?.type !== 'step/end' || step.data.turn !== turn || ids.length === 0) return next()
        const seqs = ids.map(id => events.findLast(event => event.type === 'subagent/activation' && event.data.phase === 'accepted'
          && event.data.parentId === agent.id && event.data.activationId === id)?.seq)
        if (seqs.some(seq => seq === undefined)) return next()
        const receipt = events.findLast(event => event.type === 'subagent/activation-received')?.seq ?? 0
        return `subagents:${turn}:${step.data.step + 1}:${receipt}:${seqs.join(',')}`
      }, { global: true })
      yield ctx.on('agent/maintenance-wait-plan', (agent, waitRef, next) => this.nativeWaitPlan(agent, waitRef) ?? next(), { global: true })
      yield maintenance.onThaw(() => {
        this.batches.thaw()
        for (const activation of this.resident.values()) {
          if (activation.kind !== 'local') continue
          if (this.nativeProofRecord(activation) !== undefined && !activation.announced) this.announce(activation)
          this.wake(activation)
        }
      })
    }.bind(this), 'native maintenance child recovery')
    ctx.on('agent/disposed', ({ agent }) => {
      this.closingScopes.delete(agent)
      this.batches.detach(agent.session)
      for (const retry of this.externalRetries.values()) if (retry.parent === agent) retry.abort.abort()
    }, { global: true })
    ctx.effect(function* (this: SubagentManager) {
      yield scope.dispose
      yield () => this.batches.dispose()
      yield () => this.drain()
    }.bind(this), 'subagents.manager()')
  }

  private watchBatchIdle(agent: Agent): void {
    if (this.idleBatchChecks.has(agent)) return
    this.idleBatchChecks.add(agent)
    void agent.whenIdle().then(() => {
      this.idleBatchChecks.delete(agent)
      if (!this.draining && this.ctx.fiber.uid !== null && this.ctx.agents.get(agent.id) === agent && agent.maintenanceActive !== true) {
        this.batches.background(agent.session)
      }
    }, (error: unknown) => {
      this.idleBatchChecks.delete(agent)
      this.ctx.logger.warn(`Batch idle wait failed for ${agent.id}: ${errorChain(error)}`)
    })
  }

  private observeSettlementOwner(agent: Agent): void {
    if (this.ownerReadyChecks.has(agent)) return
    this.ownerReadyChecks.add(agent)
    const owns = () => !this.draining && this.ctx.fiber.uid !== null && this.ctx.agents.get(agent.id) === agent
    void agent.whenIdle().then(async () => {
      if (owns()) await this.restoreSettlements(agent)
    }).finally(() => {
      this.ownerReadyChecks.delete(agent)
      if (owns()) this.batches.background(agent.session)
    }).catch((error: unknown) => {
      if (!this.draining && this.ctx.fiber.uid !== null) {
        this.ctx.logger.warn(`Batch parent readiness could not be established: ${errorChain(error)}`)
      }
    })
  }

  /**
   * Interrupt one live continuable child's current turn under the supplied authority.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - the human parent address or exact live direct-parent Agent.
   * @returns Cancellation acknowledgement, or not-running for an inactive direct child.
   */
  interrupt(
    targetSessionId: SessionId,
    authority: SubagentInterruptAuthority,
  ): SubagentInterruptReceipt {
    if (authority.kind !== 'user') {
      const caller = authority.agent
      if (this.ctx.agents.get(caller.id) !== caller) {
        throw new SubagentError(
          `interrupting "${targetSessionId}" requires the exact live ancestor agent`,
          'UNAUTHORIZED',
        )
      }
      if (caller.id === targetSessionId) {
        throw new SubagentError(
          `agent "${caller.id}" cannot interrupt itself`,
          'UNAUTHORIZED',
        )
      }
    }
    const activation = this.resident.get(targetSessionId)
    if (activation === undefined) {
      const parentId = authority.kind === 'user' ? authority.parentSessionId : authority.agent.id
      if (parentId === undefined || authority.kind === 'ancestor') return { accepted: false, reason: 'not-running' }
      const parent = authority.kind !== 'user' ? authority.agent.session : this.ctx.get('sessions')?.get(parentId)
      const direct = parent !== undefined && this.host.catalogOf(parent).some(row => row.id === targetSessionId)
      if (!direct) throw new SubagentError(
        `subagent "${targetSessionId}" is not a direct child of agent "${parentId}"`, 'UNAUTHORIZED')
      return { accepted: false, reason: 'not-running' }
    }
    if (authority.kind === 'user') {
      if (authority.parentSessionId !== undefined && activation.parent.id !== authority.parentSessionId) {
        throw new SubagentError(
          `subagent "${targetSessionId}" belongs to another parent session`,
          'UNAUTHORIZED',
        )
      }
    } else if (authority.kind === 'parent' ? activation.parent !== authority.agent : !activation.ancestry.has(authority.agent)) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not a direct child of agent "${authority.agent.id}"`,
        'UNAUTHORIZED',
      )
    }
    // Disposal already stopped the target with a whole-Activation teardown;
    // a second cancel would be a redundant signal on a closing handle.
    if (activation.closing !== undefined || (activation.kind === 'local' && activation.handle.agent.status !== 'running')) return { accepted: false, reason: 'not-running' }
    const kind = authority.kind === 'user' ? 'user' : 'parent'
    if (activation.kind === 'local') {
      activation.handle.agent.cancel({ kind }, { keepInbox: true })
    } else {
      activation.controller.abort({ kind })
      // The settlement observer reports teardown failures.
      void this.dispose(activation).catch(() => undefined)
    }
    return { accepted: true }
  }

  /**
   * Close admission, await every already-admitted materialization through
   * publication or rollback, then dispose the stable live Activation graph
   * child-first.
   */
  async drain(): Promise<void> {
    this.draining = true
    const externalRetries = [...this.externalRetries.values()]
    for (const retry of externalRetries) retry.abort.abort()
    await Promise.all(externalRetries.map(retry => retry.done))
    for (const pending of this.materializations) pending.controller.abort()
    await Promise.all([...this.materializations].map(materialization => materialization.settled))
    const owned = new Set<SessionId>()
    for (const activation of this.resident.values()) {
      for (const child of activation.ownedChildren) owned.add(child)
    }
    const roots = [...this.resident.values()].filter(activation => !owned.has(activation.childId))
    await this.disposeRoots(roots, 'activation(s)')
  }

  /**
   * Join progressing child work, leaving idle parked inboxes resident.
   * @param parent - exact live parent whose descendants are observed.
   * @returns whether work was joined and the host must recheck parent completion.
   */
  async waitForChildren(parent: Agent): Promise<boolean> {
    const host = this.ctx.get('hostMaintenance')
    const rootId = this.ctx.agents.rootOf(parent).id
    if (host?.protects(rootId) === true) {
      this.parkedJoins.add(parent)
      return true
    }
    const parked = Promise.withResolvers<true>()
    const unregister = host?.onPark((scope) => {
      if (scope !== undefined && scope !== rootId) return
      this.parkedJoins.add(parent)
      parked.resolve(true)
    })
    try { return await Promise.race([this.joinChildren(parent, () => host?.protects(rootId) === true), parked.promise]) }
    finally { unregister?.() }
  }

  private nativeWaitPlan(parent: Agent, waitRef: string): MaintenanceWaitPlan | undefined {
    const match = /^subagents:(\d+):(\d+):(\d+):(\d+(?:,\d+)*)$/.exec(waitRef)
    if (match === null) return
    const turn = Number(match[1])
    const step = Number(match[2])
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 1 || step < 2) return
    const events = parent.session.ownEvents()
    const lastTurn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    const lastStep = events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
    if (lastTurn?.type !== 'turn/start' || lastTurn.data.turn !== turn || lastStep?.type !== 'step/end'
      || lastStep.data.turn !== turn || lastStep.data.step + 1 !== step) return
    const cursor = Number(match[3])
    if (!Number.isSafeInteger(cursor) || cursor > lastStep.seq) return
    const seqs = match[4]?.split(',').map(Number) ?? []
    if (seqs.length === 0 || new Set(seqs).size !== seqs.length || !seqs.every(Number.isSafeInteger)) return
    const records: Extract<NativeActivationRecord, { phase: 'accepted' }>[] = []
    for (const seq of seqs) {
      const event = events.find(row => row.seq === seq)
      if (event?.type !== 'subagent/activation' || event.data.phase !== 'accepted' || event.data.parentId !== parent.id) return
      records.push(event.data)
    }
    return { resume: { kind: 'next-step', turn, step }, arm: (resume) => {
      const waits: Promise<unknown>[] = []
      for (const record of records) {
        const received = parent.session.ownEvents().some(event => event.type === 'subagent/activation-received'
          && event.data.activationId === record.activationId && event.data.childId === record.childId)
        const child = this.resident.get(record.childId)
        if (received) {
          if (child?.kind === 'local' && child.parent === parent && child.ownedChildren.size > 0
            && this.idleNativeRecords.get(child)?.activationId === record.activationId) waits.push(child.result.promise)
          continue
        }
        if (child?.kind !== 'local' || child.parent !== parent || this.nativeRecords.get(child)?.activationId !== record.activationId) return false
        waits.push(child.result.promise)
      }
      void Promise.all(waits).then(() => {
        if (records.every(record => parent.session.ownEvents().some(event => event.type === 'subagent/activation-received'
          && event.data.activationId === record.activationId && event.data.childId === record.childId))) resume()
      }, error => this.ctx.logger.warn(error))
      return true
    } }
  }

  private async joinChildren(parent: Agent, parked: () => boolean): Promise<boolean> {
    let observed = false
    while (true) {
      if (parked()) return observed
      const pending = [...this.materializations].filter(item => item.lineage.includes(parent))
      const children = [...this.resident.values()].filter(item => activationAgent(item) !== parent && item.ancestry.has(parent))
      observed ||= children.some(item => item.kind === 'local' && item.handle.agent.status !== 'idle')
      await Promise.all(children.flatMap(item => item.kind === 'local' ? [item.handle.agent.whenIdle()] : []))
      const waits: Promise<unknown>[] = pending.map(item => item.settled)
      for (const item of children) {
        if (item.kind === 'external' || item.closing !== undefined) {
          waits.push(item.result.promise.catch(() => undefined))
          continue
        }
        if (item.handle.agent.status !== 'idle') {
          waits.push(item.handle.agent.whenIdle())
          continue
        }
        if (item.ownedChildren.size > 0) {
          // Published descendants are observed separately; preparation holds
          // keep the owner pending until publication or rollback wakes it.
          if ([...item.ownedChildren].some(id => !this.resident.has(id))) waits.push(item.poke.promise)
          continue
        }
        if (this.idleNativeRecords.has(item) && this.isIdleRestoration(item)) continue
        const inbox = item.handle.agent.inbox
        if (item.failureAt === undefined && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) continue
        waits.push(Promise.race([item.result.promise.catch(() => undefined), item.poke.promise]))
      }
      if (waits.length > 0) {
        observed = true
        await Promise.all(waits)
        continue
      }
      // A descendant can be published while whenIdle follows another child.
      if ([...this.materializations].some(item => item.lineage.includes(parent) && !pending.includes(item))
        || [...this.resident.values()].some(item => activationAgent(item) !== parent
          && item.ancestry.has(parent) && !children.includes(item))) continue
      return observed
    }
  }

  /**
   * Stop the managed descendants of exact live host-owned parents.
   * @param parents - exact live roots whose managed descendants must stop.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(parent => this.ctx.agents.get(parent.id) === parent))
    if (roots.size === 0) return

    for (const root of roots) {
      this.closingMembers(root).add(root)
    }

    const targets: Activation[] = []
    for (const activation of this.resident.values()) {
      const child = activationAgent(activation)
      const lineage = this.liveLineage(child ?? activation.parent)
      const owners = [...roots].filter(root => child !== root
        && activation.ancestry.has(root))
      if (owners.length === 0) continue
      targets.push(activation)
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        if (child !== undefined) members.add(child)
        for (const agent of lineage) members.add(agent)
      }
    }
    const materializations = [...this.materializations].filter((materialization) => {
      const owners = [...roots].filter(root => materialization.lineage.includes(root))
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        for (const agent of materialization.lineage) members.add(agent)
      }
      if (owners.length > 0) materialization.controller.abort()
      return owners.length > 0
    })

    const ownedTargets = new Set<SessionId>()
    for (const activation of targets) {
      for (const child of activation.ownedChildren) ownedTargets.add(child)
    }
    const targetRoots = targets.filter(activation => !ownedTargets.has(activation.childId))

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }

    await Promise.all(materializations.map(materialization => materialization.settled))
    await this.disposeRoots(targetRoots, 'scoped activation(s)')
  }

  /**
   * Release selected resident direct children of one exact live parent.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError('selected child teardown requires the exact live parent agent', 'UNAUTHORIZED')
    }
    const targets: Activation[] = []
    for (const childId of new Set(childIds)) {
      const activation = this.resident.get(childId)
      if (activation === undefined) continue
      if (activation.parent.id !== parent.id || !activation.ancestry.has(parent)) {
        throw new SubagentError(
          `subagent "${childId}" is not a direct child of agent "${parent.id}"`,
          'UNAUTHORIZED',
        )
      }
      targets.push(activation)
    }

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }
    await this.disposeRoots(targets, 'selected activation(s)')
  }

  /**
   * Start one continuable background child and resolve at initial inbox acceptance.
   * Every earlier failure disposes any created handle and rolls back Activation
   * and parent ownership without returning either id.
   * @param spec - provider, delegation request, and caller cancellation.
   * @returns the durable child id and accepted initial prompt message id.
   */
  async startLocal(spec: SubagentActivationSpec): Promise<SubagentActivation & { messageId: MessageId }> {
    const request = spec.request
    const parent = request.parent
    const naming = this.names.reserve(parent, catalogNames(this.host.catalogOf(parent.session)), spec.name)
    let releaseMaintenance: (() => void) | undefined
    try {
      releaseMaintenance = this.maintenanceTicket(parent, 'subagent-start')
      this.assertAdmitting(parent)
      const persistence = spec.delivery === 'caller' ? this.ctx.get('sessionPersistence') : this.requirePersistence()
      assertSubagentMaxDepth(request.maxDepth)
      const childId = spec.childId ?? brandString<SessionId>(randomUUID())
      this.assertChildIdAvailable(childId)
      const childDepth = resolveChildDepth(parent, request.maxDepth)
      const admission: SubagentAdmissionRequest = {
        parent, childId, preset: request.agentPreset, label: spec.label, depth: childDepth,
        source: spec.source ?? 'service', resuming: false,
      }
      this.checkAdmission(admission)
      // Snapshot before any await: invalid descriptor JSON rejects the call
      // before a child exists, and the detached value is what reaches the log.
      const agentOptions = resolveChildAgentOptions(parent, request.agentOptions, childDepth)
      const initialModel = requireInitialModel(agentOptions)
      const agentProvider = agentOptions.provider
      const agentModel = agentOptions.model
      const agentReasoningEffort = agentOptions.reasoningEffort
      const descriptor = snapshotSubagentDescriptor({
        mode: 'continuable',
        provider: spec.provider,
        label: spec.label,
        ...agentProvider !== undefined ? { agentProvider } : {},
        ...agentModel !== undefined ? { agentModel } : {},
        ...agentReasoningEffort !== undefined ? { agentReasoningEffort } : {},
      })
      // Capture before the first await: a later parent switch belongs to the
      // parent's future, not to this child.
      const delegatedPolicies = captureDelegatedPolicyOverrides(parent)
      const batch = spec.delivery === 'parent' && spec.batchCallId !== undefined && request.agentPreset !== 'manager'
        ? await this.batches.start(parent.session, spec.batchCallId, childId) : undefined

      // An idle continuation-managed parent must not settle while a caller is
      // still creating its child. A turn-scoped delegation does not need this,
      // but the service is also callable outside a turn.
      const releaseHold = this.holdOwnership(parent, childId)
      try {
        const cwd = await this.resolveDirectory(request, spec.signal)
        await spec.validateAdmission?.(spec.signal)
        if (request.agentOptions?.provider !== undefined || request.agentOptions?.model !== undefined
          || request.agentOptions?.reasoningEffort !== undefined) {
          const llm = parent.ctx.get('llm')
          if (llm === undefined) throw new SubagentError('child LLM validation requires the LLM service', 'MODEL_UNAVAILABLE')
          await llm.resolveCallConfig(initialModel, spec.signal)
          await spec.validateAdmission?.(spec.signal)
        }
        const prepared = await this.host.prepareContinuable(spec.provider, {
          sessionId: childId,
          cwd,
          parent,
          signal: spec.signal,
        })
        spec.signal.throwIfAborted()
        this.assertAdmitting(parent)

        const inheritedEventCount = SessionLogOffset(prepared.seed?.length ?? 0)
        const seed = prepared.seed
        const recoverable = spec.delivery !== 'caller' && persistence !== undefined && this.ctx.get('hostMaintenance') !== undefined
        const identity: NativeActivationIdentity | undefined = recoverable || spec.delivery === 'parent' && spec.batchCallId !== undefined ? {
          version: 1, activationId: batch?.activationId ?? randomUUID(), childId, parentId: parent.id,
          rootId: this.ctx.agents.rootOf(parent).id,
        } : undefined
        let established!: Activation
        const messageId = await this.locks.run(childId, async () => {
          spec.signal.throwIfAborted()
          this.assertAdmitting(parent)
          this.assertChildIdAvailable(childId)
          if (spec.childId !== undefined) {
            const persisted = await persistence?.stat(childId, { signal: spec.signal })
            spec.signal.throwIfAborted()
            this.assertAdmitting(parent)
            this.assertChildIdAvailable(childId)
            if (persisted !== undefined) {
              throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
            }
          }
          if (spec.validateAdmission !== undefined) await spec.validateAdmission(spec.signal)
          if (identity !== undefined) {
            await this.ctx.get('hostMaintenance')?.trackCrashNative?.(identity, true)
            parent.session.append('subagent/activation', { ...identity, phase: 'reserved' })
            if (!await parent.ctx.sessions.flush(parent.session)) throw new Error('Native child reservation did not flush')
          }
          const activation = await this.materialize({
            kind: 'local',
            admission,
            childId,
            provider: spec.provider,
            name: naming.name,
            parent,
            create: {
              cwd,
              seed,
              meta: childSessionMeta(parent, childDepth, prepared.seed !== undefined, request.agentPreset),
              inheritedEventCount,
              delegatedPolicies,
              descriptor,
              initialModel,
            },
            agentOptions,
            composition: { agentPreset: request.agentPreset },
            signal: spec.signal,
            delivery: spec.delivery,
            ...(batch === undefined ? {} : { batch }),
            outputSchema: spec.request.outputSchema,
          })
          established = activation
          const child = requireLocalActivation(activation).handle.agent
          const childHeader = child.session.header
          const guard = this.ctx.get('conversationRouteGuard')
          if (guard !== undefined) {
            try { await guard.pinInheritedTarget(child.id, spec.signal) }
            catch (error: unknown) {
              try { await this.dispose(activation) }
              catch (cleanup: unknown) { throw new AggregateError([error, cleanup], 'failed to checkpoint the child route and dispose the unaccepted activation') }
              throw error
            }
          }
          const body = batch !== undefined ? batchTaskPrompt(request.prompt) : spec.delivery !== 'caller' && isAdjacentAgentSendMessageTool(this.ctx.get('tools')?.get('send_message', child))
            ? withContinuableReturnGuidance(parent.id, request.prompt) : request.prompt
          const input = delegationMessage(parent, childId, body)
          if (identity !== undefined) {
            const local = requireLocalActivation(activation)
            const permissions = this.nativePermissions(child, admission)
            const record: Extract<NativeActivationRecord, { phase: 'accepted' }> = {
              ...identity, phase: 'accepted', composition: { descriptor, cwd, inheritedEventCount, depth: childDepth,
                ...(permissions === undefined ? {} : { permissions }),
                ...(request.agentPreset === undefined ? {} : { preset: request.agentPreset }) },
              execution: { openingMessageId: input.id, outputStart: local.outputStart },
              output: { delivery: 'parent', ...(request.outputSchema === undefined ? {} : { schema: structuredClone(request.outputSchema) }) },
            }
            try {
              return await child.runMaintenance(async () => {
                child.session.append('subagent/activation', record)
                try {
                  const messageId = this.submitAdmitted(activation, body, { input, source: input.source, signal: spec.signal, delivery: 'queue' }, parent)
                  if (!await child.ctx.sessions.flush(child.session)) throw new Error('Native child input did not flush')
                  establishCatalogChild(parent.session, childHeader, descriptor, naming.name)
                  parent.session.append('subagent/activation', record)
                  if (batch !== undefined) await this.batches.started(parent.session, batch)
                  if (!await parent.ctx.sessions.flush(parent.session)) throw new Error('Native child receipt did not flush')
                  this.nativeRecords.set(local, record)
                  this.announce(activation)
                  return messageId
                } catch (error) {
                  child.inbox.remove(input.id)
                  throw error
                }
              })
            } catch (error) {
              await this.dispose(activation)
              throw error
            }
          }
          return await this.submitMaterialized(
            activation, body, { input, source: input.source, signal: spec.signal, delivery: 'queue' },
            parent,
            () => {
              establishCatalogChild(parent.session, childHeader, descriptor, naming.name)
            },
          )
        })
        return { ...this.receipt(established), childId, messageId }
      } catch (error: unknown) {
        releaseHold()
        if (batch !== undefined) await this.accountStartFailure(parent, batch, error)
        throw error
      }
    } finally { releaseMaintenance?.(); naming.release() }
  }

  /**
   * Start an external backend under activation ownership.
   * @param spec - task, provider, cancellation, and delivery policy.
   * @returns the accepted activation and its result/disposal capabilities.
   */
  async startExternal(spec: SubagentActivationSpec): Promise<SubagentActivation> {
    const parent = spec.request.parent
    const naming = this.names.reserve(parent, catalogNames(this.host.catalogOf(parent.session)), spec.name)
    let releaseMaintenance: (() => void) | undefined
    try {
      releaseMaintenance = this.maintenanceTicket(parent, 'subagent-start')
      this.assertAdmitting(parent)
      const pendingId = brandString<SessionId>(randomUUID())
      const opening = delegationMessage(parent, pendingId, spec.request.prompt)
      const admission: SubagentAdmissionRequest = {
        parent, childId: pendingId, preset: spec.request.agentPreset, label: spec.label,
        depth: resolveChildDepth(parent, spec.request.maxDepth), source: spec.source ?? 'service', resuming: false,
      }
      this.checkAdmission(admission)
      const batch = spec.delivery === 'parent' && spec.batchCallId !== undefined
        ? await this.batches.start(parent.session, spec.batchCallId, pendingId) : undefined
      const releaseHold = this.holdOwnership(parent, pendingId)
      let activation: Activation | undefined
      let descriptor: ExternalDescriptor | undefined
      try {
        const cwd = await this.resolveDirectory(spec.request, spec.signal)
        descriptor = { childId: pendingId, provider: spec.provider, cwd, ...(spec.label === undefined ? {} : { label: spec.label }), ...(spec.request.externalModel === undefined ? {} : { selection: spec.request.externalModel }), ...(spec.request.continuationInstructions === undefined ? {} : { instructions: spec.request.continuationInstructions }), ...(spec.request.externalReadonlyTask === undefined ? {} : { readonlyTask: spec.request.externalReadonlyTask }) }
        activation = await this.materialize({
          kind: 'external',
          admission,
          childId: pendingId,
          provider: spec.provider,
          name: naming.name,
          parent,
          signal: spec.signal,
          delivery: spec.delivery,
          ...(batch === undefined ? {} : { batch }),
          start: async (signal) => {
            await spec.validateAdmission?.(signal)
            return this.host.startExternal(spec.provider, {
              ...spec.request, cwd, label: spec.label, signal, hostChildId: pendingId, prompt: spec.delivery === 'caller' ? spec.request.prompt : [...opening.content],
            })
          },
        })
        this.assertAdmitting(parent)
        this.assertLiveParent(parent, activation.childId)
        spec.signal.throwIfAborted()
        if (spec.delivery === 'parent') {
          establishExternalCatalogChild(parent.session, activation.childId, spec.label, naming.name)
        }
        if (activation.kind === 'external') {
          activation.descriptor = { ...descriptor, childId: activation.childId }
          recordExternalTurn(parent.session, { descriptor: activation.descriptor, at: Date.now(), status: 'running', input: opening.content, source: opening.source,
            attributionV1: { ...opening.attributionV1, recipientSessionId: activation.childId } })
        }
        if (activation.batch !== undefined) await this.batches.started(parent.session, activation.batch)
        this.announce(activation)
        return this.receipt(activation)
      } catch (error: unknown) {
        const cleanup: SubagentResult['cleanup'] = error instanceof SubagentError && error.code === 'ACTIVATION_TEARDOWN_FAILED' ? { status: 'failed', quiescence: 'unverified' } : undefined
        if (activation !== undefined) {
          try {
            await this.dispose(activation)
          } catch (cleanupError: unknown) {
            this.ctx.logger.warn(`subagent "${activation.childId}" admission rollback failed: ${failureMessage(cleanupError)}`)
          }
        }
        if (activation === undefined && cleanup !== undefined && descriptor !== undefined) {
          const childId = pendingId
          if (spec.delivery === 'parent') establishExternalCatalogChild(parent.session, childId, spec.label, naming.name)
          recordExternalTurn(parent.session, { descriptor: { ...descriptor, childId }, at: Date.now(), status: 'error', input: opening.content, source: opening.source, attributionV1: opening.attributionV1, result: { output: [], stopReason: 'error', cleanup, diagnostic: 'External subagent startup cleanup failed; quiescence is unverified.' } })
          await parent.ctx.sessions.flush(parent.session)
        }
        if (batch !== undefined) await this.accountStartFailure(parent, batch, error)
        throw error
      } finally {
        releaseHold()
      }
    } finally { releaseMaintenance?.(); naming.release() }
  }

  private async accountStartFailure(parent: Agent, attempt: BatchAttempt, error: unknown): Promise<void> {
    // Only errors that reject before a provider can start definitively failed to start.
    if (!(error instanceof SubagentError) || !['ACTIVATION_LIMIT_REACHED', 'ACTIVATION_GROUP_LIMIT_REACHED', 'DUPLICATE_CHILD'].includes(error.code)) return
    try {
      await this.batches.startFailed(parent.session, attempt)
    } catch (checkpointError: unknown) {
      this.ctx.logger.warn(`Delegation startup is unconfirmed for ${attempt.batchId}/${attempt.slot}: ${errorChain(checkpointError)}`)
    }
  }

  /** Reattach one external leaf. Human sources are supplied only by the trusted Host entry. */
  private async sendExternal(sender: Agent, childId: SessionId, parentId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions, humanSource?: MessageSource): Promise<MessageId> {
    const releaseMaintenance = this.maintenanceTicket(sender, 'subagent-external-prompt')
    try {
      if (humanSource === undefined) {
        const preset = sender.session.header.agentPreset
        if (preset === 'subagent-readonly') throw new SubagentError('只读子代理不能续聊外部节点；请联系直接父级', 'UNAUTHORIZED')
        if (preset === 'subagent' || sender.session.header.origin === 'subagent' && preset !== 'manager') throw new SubagentError('worker 不能续聊外部节点；请联系直接父级', 'UNAUTHORIZED')
        if (sender.id !== parentId) throw new SubagentError('仅外部节点的直接父级可以发起模型续聊；兄弟或跨级节点无权执行', 'UNAUTHORIZED')
      }
      const restored: Activation[] = []
      try {
        const path = await treePath(this.ctx, parentId, options.signal)
        const senderPath = await treePath(this.ctx, sender.id, options.signal)
        if (path[0]!.id !== senderPath[0]!.id) throw new SubagentError('external target is outside your tree', 'UNAUTHORIZED')
        const parent = await this.restorePath(path, options.signal, restored)
        return await this.locks.run(childId, async () => {
          options.signal.throwIfAborted()
          this.assertMessageSender(sender)
          if (this.resident.has(childId)) throw new SubagentError('外部子代理正在运行，请等待本轮结算后续聊', 'NOT_CONTINUABLE')
          const saved = externalDescriptor(parent.session.snapshotEvents().slice(parent.session.inheritedEventCount), childId)
          if (saved?.remoteSessionId === undefined || saved.continuation === undefined || !this.host.externalContinuable(saved.provider)) throw new SubagentError('该后端不支持续聊', 'NOT_CONTINUABLE')
          const admission: SubagentAdmissionRequest = { parent: humanSource === undefined ? sender : parent, childId, preset: undefined, label: saved.label ?? childId, depth: resolveChildDepth(parent, undefined), source: humanSource === undefined ? 'service' : 'remote', resuming: true }
          this.checkAdmission(admission)
          const { instructions: priorInstructions, ...state } = saved
          const events = parent.session.snapshotEvents(parent.session.inheritedEventCount)
          const readonlyTask = externalReadonlyTask(events, childId)
          const reminder = '本轮仍只做阅读和分析，请勿改动文件或环境。'
          // Old host headers/manuals and a stale readonly reminder do not belong in writing follow-ups.
          const retainedInstructions = priorInstructions?.startsWith('[外部 ACP：') || readonlyTask === false && priorInstructions === reminder ? undefined : priorInstructions
          const instructions = retainedInstructions ?? (readonlyTask === false ? undefined : readonlyTask === true
            ? reminder : legacyReadonlyInstructions(events, childId))
          const body = [...(instructions === undefined ? [] : [{ type: 'text' as const, text: instructions }]), ...content]
          const message = humanSource === undefined ? createAgentMessage(sender, body, childId, 'superior', options)
            : createUserMessage({ ...attributedInput(body, humanInput(childId)), source: humanSource })
          const input = [...message.content]
          const descriptor: ExternalDescriptor = { ...state, ...(readonlyTask === undefined ? {} : { readonlyTask }), ...(instructions === undefined ? {} : { instructions }) }
          const release = this.holdOwnership(parent, childId)
          let activation: Activation | undefined, started = false
          const progress = externalActivityRecorder(this.host.externalActivityIntervalMs(), (activity) => {
            try { recordExternalTurn(parent.session, { descriptor, at: Date.now(), status: 'running', activity }) }
            catch (error: unknown) { this.ctx.logger.warn(`external activity receipt failed: ${failureMessage(error)}`) }
          })
          try {
            // materialize reserves capacity and checks cancellation before invoking start.
            activation = await this.materialize({ kind: 'external', admission, childId, provider: saved.provider, parent, signal: options.signal, delivery: humanSource === undefined ? 'parent' : 'caller',
              start: async (signal) => {
                signal.throwIfAborted()
                const guard = this.ctx.get('conversationRouteGuard')
                if (guard !== undefined) {
                  const route = saved.selection === undefined ? undefined : { provider: saved.provider, model: saved.selection.model }
                  await guard.validateExternal(parentId, childId, route, signal)
                }
                started = true
                recordExternalTurn(parent.session, { descriptor, at: Date.now(), status: 'running', input, source: message.source, attributionV1: message.attributionV1 })
                await parent.ctx.sessions.flush(parent.session)
                return this.host.startExternal(saved.provider, {
                  parent, prompt: input, signal, cwd: saved.cwd, ...(saved.label === undefined ? {} : { label: saved.label }),
                  ...(saved.selection === undefined ? {} : { externalModel: saved.selection }),
                  continuation: { childId, remoteSessionId: saved.remoteSessionId!, ...saved.continuation },
                  onActivity: activity => progress.update(activity),
                })
              },
            })
            if (activation.kind !== 'external' || activation.childId !== childId) throw new SubagentError('外部后端续聊返回了不同的节点标识', 'NOT_CONTINUABLE')
            activation.descriptor = descriptor
            activation.finishActivity = () => progress.finish()
            this.assertMessageSender(sender)
            options.signal.throwIfAborted()
            this.announce(activation)
            for (const item of restored) this.announce(item)
            return message.id
          } catch (error: unknown) {
            progress.finish()
            let cleanup: SubagentResult['cleanup'] = error instanceof SubagentError && error.code === 'ACTIVATION_TEARDOWN_FAILED' ? { status: 'failed', quiescence: 'unverified' } : undefined
            if (activation !== undefined) {
              try { await this.dispose(activation) }
              catch (cleanupError: unknown) {
                cleanup = { status: 'failed', quiescence: 'unverified' }
                this.ctx.logger.warn(`external continuation rollback failed: ${failureMessage(cleanupError)}`)
              }
            }
            if (started) {
              const cancelled = options.signal.aborted
              const { continuation: _continuation, ...withoutContinuation } = descriptor
              recordExternalTurn(parent.session, { descriptor: cleanup === undefined ? descriptor : withoutContinuation, at: Date.now(), status: cleanup ? 'error' : cancelled ? 'cancelled' : 'error', result: { output: [], stopReason: cleanup ? 'error' : cancelled ? 'aborted' : 'error', diagnostic: cleanup ? 'External subagent startup cleanup failed; quiescence is unverified.' : cancelled ? '外部续聊已取消；保留远端续聊状态' : '外部续聊启动失败；未新建替代会话', ...(cleanup === undefined ? {} : { cleanup }) } })
              await parent.ctx.sessions.flush(parent.session)
            }
            throw error
          } finally { release() }
        })
      } catch (error: unknown) {
        await this.rollbackRestorations(restored)
        throw error
      }
    } finally { releaseMaintenance() }
  }

  /** Trusted human external input retains user attribution and suppresses automatic parent settlement. */
  async sendHumanExternal(viewer: Agent, childId: SessionId, parentId: SessionId, content: ContentBlock[], source: MessageSource, signal: AbortSignal): Promise<MessageId> {
    if (source.kind !== 'user') throw new SubagentError('human external input requires user source', 'UNAUTHORIZED')
    return this.sendExternal(viewer, childId, parentId, content, { signal }, source)
  }

  /** Recover saved deliveries and reconcile pre-process running receipts under the child admission lock. */
  async reconcileExternal(parent: Agent): Promise<void> {
    // oxlint-disable-next-line typescript/no-deprecated -- Reuse the external reconciliation's existing history read for terminal records.
    const events = parent.session.snapshotEvents(parent.session.inheritedEventCount)
    await this.restoreExternalSettlements(parent, events)
    const ids = new Set(externalTurnHeads(events).map(turn => turn.descriptor.childId))
    for (const id of ids) await this.locks.run(brandString<SessionId>(id), async () => {
      const latest = externalTurnHeads(parent.session.snapshotEvents(parent.session.inheritedEventCount)).findLast(turn => turn.descriptor.childId === id)
      if (latest?.status !== 'running' || latest.at >= this.processStartedAt || this.resident.has(brandString<SessionId>(id))) return
      const descriptor = externalDescriptor(parent.session.snapshotEvents(parent.session.inheritedEventCount), id)!
      recordExternalTurn(parent.session, { descriptor, at: Date.now(), status: 'cancelled', result: { output: [], stopReason: 'aborted', diagnostic: 'interrupted: prior host process ended; no active execution in this process' } })
      await parent.ctx.sessions.flush(parent.session)
    })
  }

  /** Capture the explicit or inherited directory while the parent still owns startup. */
  private async resolveDirectory(request: Pick<SubagentStartRequest, 'parent' | 'cwd'>, signal: AbortSignal): Promise<string> {
    const cwd = request.cwd !== undefined && isAbsolute(request.cwd)
      ? request.cwd
      : resolve(await this.ctx.workingDirectory.ensure(request.parent, signal), request.cwd ?? '.')
    signal.throwIfAborted()
    return cwd
  }

  /**
   * Deliver one model-authored message inside the sender's real root tree.
   * A cold target restores through its actual parent chain.
   * @param sender - exact live Agent authorizing and originating the message.
   * @param targetId - durable root or continuable node in the same tree.
   * @param content - model-authored content to deliver.
   * @param options - caller cancellation before acceptance.
   * @returns the message identity and any batch awaiting delivery.
   */
  async sendMessage(
    sender: Agent,
    targetId: SessionId,
    content: ContentBlock[],
    options: SubagentSendMessageOptions,
  ): Promise<SubagentMessageReceipt> {
    const releaseMaintenance = this.maintenanceTicket(sender, 'subagent-send')
    try {
      if (this.ctx.agents.get(sender.id) !== sender) {
        throw new SubagentError(
          'message delivery requires the exact live sender agent',
          'UNAUTHORIZED',
        )
      }
      this.assertAdmitting(sender)
      options.signal.throwIfAborted()
      if (options.reportKind === 'human-summary') {
        throw new SubagentError('Human-summary reminders are retired; update your own task card.', 'INPUT_CLOSED')
      }
      const activeExternal = this.resident.get(targetId)
      if (activeExternal?.kind === 'external') return { messageId: await this.sendExternal(sender, targetId, activeExternal.parent.id, content, options) }
      const senderActivation = this.resident.get(sender.id)
      if (sender.session.header.origin === 'subagent' && sender.session.header.parentSession !== undefined
        && senderActivation === undefined
        && foldSubagentDescriptor(sender.session.snapshotEvents().slice(sender.session.inheritedEventCount))?.mode !== 'continuable') {
        throw new SubagentError(`agent "${sender.id}" is not a resident continuable child and cannot send to parent "${targetId}"`, 'UNAUTHORIZED')
      }
      if (senderActivation?.parent.id === targetId && this.ctx.agents.get(targetId) !== senderActivation.parent) {
        throw new SubagentError('direct parent is not live; the message was not delivered', 'PARENT_UNAVAILABLE')
      }
      const senderPath = await treePath(this.ctx, sender.id, options.signal)
      let targetPath: TreeNode[]
      try { targetPath = await treePath(this.ctx, targetId, options.signal) }
      catch (error: unknown) {
        options.signal.throwIfAborted()
        if (!(error instanceof SubagentError) || error.code !== 'NOT_RESUMABLE') throw error
        const directExternal = (await listChildren(this.ctx, sender.id, options.signal)).find(row => row.id === targetId && row.mode === 'external')
        if (directExternal !== undefined) return { messageId: await this.sendExternal(sender, targetId, sender.id, content, options) }
        const external = (await listDescendants(this.ctx, senderPath[0]!.id, options.signal)).find(row => row.kind === 'child' && row.id === targetId && row.mode === 'external')
        if (external?.kind === 'child') return { messageId: await this.sendExternal(sender, targetId, external.parentId, content, options) }
        throw error
      }
      const targetNode = targetPath.at(-1)!
      if (targetNode.parentId !== undefined && targetNode.descriptor === undefined) {
        throw new SubagentError(`agent "${targetId}" does not accept follow-up input`, 'NOT_CONTINUABLE')
      }
      if (senderPath[0]!.id !== targetPath[0]!.id) {
        throw new SubagentError(`agent "${targetId}" is outside your tree`, 'UNAUTHORIZED')
      }
      const ownEvents = sender.session.ownEvents()
      if (senderPath.slice(0, -1).some(node => node.id === targetId)
        && (lastAdmittedBrowserInput(ownEvents) !== undefined || this.host.continuity?.interceptHumanSend(ownEvents) === true)) {
        throw new SubagentError(
          'human branch turns update their own task card; free-text parent delivery is disabled',
          'INPUT_CLOSED',
        )
      }
      const message = options.systemNotice === undefined
        ? createAgentMessage(sender, content, targetId, treeRelation(senderPath, targetPath), options)
        : createUserMessage({ ...attributedInput(content, systemInput(targetId, options.systemNotice)),
          source: { kind: 'subagent-system-notice', ...(options.effectId === undefined ? {} : { effectId: options.effectId }) } })
      const source = message.source
      const effectId = 'effectId' in source && typeof source.effectId === 'string' ? source.effectId : undefined
      if (senderActivation?.batch !== undefined && targetId === senderActivation.parent.id) {
        const captured = await this.captureBatchMessage(senderActivation, message, options, effectId)
        if (captured !== undefined) {
          this.wake(senderActivation)
          return captured
        }
      }
      const freeze = message.source.kind === 'agent-message' && sender.session.header.parentSession === targetId
        && (options.kind === 'result' || options.kind === 'report')
        ? (input: UserMessage) => withResultWorkload(input, this.ctx.bail('subagent/result-workload', { session: sender.session }))
        : undefined
      const resumed: Activation[] = []
      try {
        const parentPath = targetPath.slice(0, -1)
        const parent = parentPath.length === 0 ? undefined : await this.restorePath(parentPath, options.signal, resumed)
        let messageId: MessageId
        if (parent === undefined) {
          const target = this.ctx.agents.get(targetId)
          if (target === undefined) throw new SubagentError('tree root is not live', 'PARENT_UNAVAILABLE')
          messageId = await this.locks.run(targetId, () => {
            options.signal.throwIfAborted()
            this.assertMessageSender(sender)
            const duplicate = effectId === undefined ? undefined : effectMessageId(target.session.ownEvents(), effectId)
            if (duplicate !== undefined) return Promise.resolve(duplicate)
            try { this.sendWaking(target, freeze?.(message) ?? message, 'steer') } catch (error: unknown) {
              throw new SubagentError('message target is not live; the message was not delivered', 'PARENT_UNAVAILABLE', { cause: error })
            }
            return Promise.resolve(message.id)
          })
        } else {
          messageId = await this.deliverToChild(parent, targetId, [...message.content], {
            input: message, source, sender, signal: options.signal,
            ...(freeze === undefined ? {} : { finalizeInput: freeze }),
            ...(effectId === undefined ? { delivery: 'steer' as const }
              : { delivery: 'managed-effect' as const, effectId, steer: true }),
          })
        }
        for (const activation of resumed) this.announce(activation)
        if (senderActivation !== undefined && terminalReport(source, sender.id, targetId) !== undefined) this.wake(senderActivation)
        return { messageId }
      } catch (error: unknown) {
        await this.rollbackRestorations(resumed)
        throw error
      }
    } finally { releaseMaintenance() }
  }

  /**
   * Retain a same-tree Agent for a trusted Host operation without admitting input.
   * @param requester - exact live same-tree requester, or undefined for the Host.
   * @param sessionId - target Session to retain or restore.
   * @param signal - cancellation until acquisition returns.
   * @returns the live Agent with an idempotent residency release.
   */
  async acquireLive(requester: Agent | undefined, sessionId: SessionId, signal: AbortSignal): Promise<SubagentLiveAcquisition> {
    const assertRequester = (): void => {
      signal.throwIfAborted()
      if (requester === undefined) return
      if (this.ctx.agents.get(requester.id) !== requester) throw new SubagentError('live acquisition requires the exact live requester', 'UNAUTHORIZED')
      this.assertAdmitting(requester)
    }
    assertRequester()
    const path = await treePath(this.ctx, sessionId, signal)
    if (requester !== undefined) {
      const callerPath = await treePath(this.ctx, requester.id, signal)
      if (callerPath[0]!.id !== path[0]!.id) throw new SubagentError(`agent "${sessionId}" is outside your tree`, 'UNAUTHORIZED')
    }
    const resumed: Activation[] = []
    const releases: (() => void)[] = []
    const rootId = path[0]?.id
    const root = rootId === undefined ? undefined : this.ctx.agents.get(rootId)
    if (root === undefined) throw new SubagentError(`root "${rootId ?? sessionId}" is not live; open the main conversation first`, 'ROOT_NOT_LIVE')
    const releaseMaintenance = this.maintenanceTicket(root, 'subagent-acquire')
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      for (const unhold of releases.reverse()) unhold()
    }
    try {
      const agent = await this.restorePath(path, signal, resumed, (activation) => {
        const token = Symbol()
        let holds = this.liveHolds.get(activation)
        if (holds === undefined) this.liveHolds.set(activation, holds = new Set())
        holds.add(token)
        this.wake(activation)
        releases.push(() => {
          const activeHolds = this.liveHolds.get(activation)
          if (activeHolds === undefined || !activeHolds.delete(token)) return
          if (activeHolds.size === 0) this.liveHolds.delete(activation)
          this.wake(activation)
        })
      }, 'caller')
      assertRequester()
      for (const activation of resumed) this.announce(activation)
      if (this.ctx.agents.get(sessionId) !== agent || this.resident.get(sessionId)?.closing !== undefined) {
        throw new SubagentError(`agent "${sessionId}" is being disposed`, 'ACTIVATION_CLOSING')
      }
      return { agent, release }
    } catch (error: unknown) {
      release()
      await this.rollbackRestorations(resumed)
      throw error
    } finally { releaseMaintenance() }
  }

  /** Admit a trusted prompt through the actual live direct parent. */
  async deliverPrompt(childId: SessionId, content: ContentBlock[], options: {
    source: MessageSource
    delivery: SubagentDelivery
    signal: AbortSignal
    parentId?: SessionId
  }): Promise<MessageId> {
    const { source, delivery, signal } = options
    const parentId = (await treePath(this.ctx, childId, signal)).at(-1)?.parentId
    if (parentId === undefined) throw new SubagentError('subagent parent is unavailable', 'NOT_RESUMABLE')
    if (options.parentId !== undefined && options.parentId !== parentId) {
      throw new SubagentError('subagent does not belong to the addressed parent', 'UNAUTHORIZED')
    }
    const acquired = await this.acquireLive(undefined, parentId, signal)
    try {
      return delivery === 'steer'
        ? await this.steerPrompt(acquired.agent, childId, content, source, signal)
        : await this.queuePrompt(acquired.agent, childId, content, source, signal)
    } finally {
      acquired.release()
    }
  }

  /**
   * Queue one human-authored prompt as a distinct direct-child turn.
   * @param parent - exact live direct parent authorizing delivery.
   * @param childId - durable direct-child session id.
   * @param content - model-visible prompt blocks.
   * @param source - durable attribution for the human prompt.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted durable message id.
   */
  async queuePrompt(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    source: MessageSource,
    signal: AbortSignal,
  ): Promise<MessageId> {
    return this.deliverToChild(parent, childId, content, { source, signal, delivery: 'queue' })
  }

  /**
   * Queue one idempotent managed-effect prompt. A child log that already carries
   * the effectId returns its original message id without waking another turn.
   * @param parent - exact live direct parent authorizing delivery.
   * @param childId - durable direct-child session id.
   * @param content - model-visible prompt blocks.
   * @param source - durable attribution carrying the same effectId.
   * @param effectId - stable managed-effect identity.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted or previously persisted durable message id.
   */
  async queueManagedEffect(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    source: MessageSource,
    effectId: string,
    signal: AbortSignal,
  ): Promise<MessageId> {
    return this.deliverToChild(parent, childId, content, { source, signal, delivery: 'managed-effect', effectId })
  }

  /**
   * Steer one host-authored prompt to a direct continuable child.
   * @param parent - exact live direct parent authorizing delivery.
   * @param childId - durable direct-child session id.
   * @param content - model-visible prompt blocks.
   * @param source - durable attribution for the host prompt.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted durable message id.
   */
  async steerPrompt(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    source: MessageSource,
    signal: AbortSignal,
  ): Promise<MessageId> {
    return this.deliverToChild(parent, childId, content, { source, signal, delivery: 'steer' })
  }

  /** Admit local input synchronously before any teardown can begin. */
  private deliver(activation: Activation, message: UserMessage, delivery: SubagentDelivery): void {
    if (activation.closing !== undefined) {
      throw new SubagentError(
        'subagent activation is being disposed; the message was not accepted',
        'ACTIVATION_CLOSING',
      )
    }
    const local = requireLocalActivation(activation)
    if (local.structured?.acceptsInput() === false) {
      throw new SubagentError('subagent is submitting or has submitted its structured result; the message was not accepted', 'INPUT_CLOSED')
    }
    if (delivery === 'steer') local.handle.agent.steer(message)
    else local.handle.agent.followup(message)
  }

  /**
   * Reject one child identity already owned by a live Agent or Session.
   * @param childId - proposed durable child session id.
   */
  private assertChildIdAvailable(childId: SessionId): void {
    if (this.resident.has(childId) || this.ctx.agents.get(childId) !== undefined || this.ctx.get('sessions')?.get(childId) !== undefined) {
      throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
    }
  }

  /**
   * Pre-register `childId` in a continuation-managed parent's owned set so the
   * parent cannot settle while a caller is still establishing or resuming that
   * child. Returns a releaser for the failure path; it removes only a hold
   * this call added, and leaves ownership in place once a live Activation for
   * the child exists.
   * @param parent - the live direct parent the operation is admitted under.
   * @param childId - the durable child the operation addresses.
   * @returns the failure-path releaser; a no-op when nothing was added.
   */
  private holdOwnership(parent: Agent, childId: SessionId): () => void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined || activationAgent(parentActivation) !== parent) return () => {}
    if (parentActivation.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    if (parentActivation.ownedChildren.has(childId)) return () => {}
    parentActivation.ownedChildren.add(childId)
    return () => {
      const live = this.resident.get(childId)
      /* v8 ignore next 4 -- reaching this arm needs another delivery to establish the child
       * between this operation's failure and its releaser running, which no test can schedule
       * deterministically: the ownership edge then belongs to that live Activation, so the
       * conservative keep leaves it for finishDisposal's releaseOwnership. */
      if (live !== undefined && live.closing === undefined) return
      if (parentActivation.ownedChildren.delete(childId)) this.wake(parentActivation)
    }
  }

  /**
   * Apply activation admission to a resident parent before delivering input.
   * @param parent - exact live Agent receiving the message.
   * @param message - durable user message to deliver.
   * @param delivery - receiving inbox destination.
   */
  private sendWaking(parent: Agent, message: UserMessage, delivery: SubagentDelivery): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && activationAgent(parentActivation) === parent) {
      try {
        this.deliver(parentActivation, message, delivery)
      } finally {
        this.wake(parentActivation)
      }
      return
    }
    if (delivery === 'steer') parent.steer(message)
    else parent.followup(message)
  }

  /**
   * Reject new admission once the manager or this exact parent tree began draining.
   * @param agent - exact live Agent whose lineage determines admission.
   */
  private maintenanceTicket(agent: Agent, kind: string): () => void {
    const maintenance = this.ctx.get('hostMaintenance')
    if (maintenance === undefined) return () => {}
    const release = maintenance.begin(this.ctx.agents.rootOf(agent).id, kind)
    if (release !== undefined) return release
    throw new SubagentError('Host maintenance is not admitting subagent work', 'DRAINING')
  }

  private assertAdmitting(agent: Agent): void {
    const closing = this.closingTeardownFor(agent)
    if (closing === undefined) return
    throw new SubagentError(
      closing === 'manager'
        ? 'subagents are draining; the operation was not admitted'
        : `subagents below parent "${closing.id}" are draining; the operation was not admitted`,
      'DRAINING',
    )
  }

  /**
   * Authorize one operation against the durable direct-parent lineage.
   * @param parent - exact live Agent claiming direct-parent authority.
   * @param childId - durable child session id addressed by the operation.
   * @param parentSession - durable direct-parent id recorded by the child.
   */
  private authorizeLineage(
    parent: Agent,
    childId: SessionId,
    parentSession: SessionId | undefined,
  ): void {
    this.assertLiveParent(parent, childId)
    if (parentSession !== parent.id) {
      throw new SubagentError(`subagent "${childId}" belongs to another parent session`, 'UNAUTHORIZED')
    }
  }

  /** Reject parent authority after the live registry entry changes. */
  private assertLiveParent(parent: Agent, childId: SessionId): void {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError(
        `subagent "${childId}" delivery requires the exact live parent agent`,
        'UNAUTHORIZED',
      )
    }
  }

  /** Revalidate the originating identity after asynchronous routing and restoration. */
  private assertMessageSender(sender: Agent): void {
    if (this.ctx.agents.get(sender.id) !== sender) throw new SubagentError('message delivery requires the exact live sender agent', 'UNAUTHORIZED')
    this.assertAdmitting(sender)
  }

  /** Check the optional pure policy before synchronously reserving any capacity. */
  private checkAdmission(request: SubagentAdmissionRequest): SubagentQuotaGroup | undefined {
    const decision = this.ctx.get('subagentAdmissionPolicy')?.check(request)
    if (decision?.allow === false) throw new SubagentError(decision.reason, 'ADMISSION_DENIED')
    return decision?.quotaGroup ?? this.configuredQuota(request.preset)
  }

  /**
   * Create or resume one child Agent and publish its Activation.
   * @param inputs - reconstruction and admission inputs for the residency epoch.
   * @returns the published process-local Activation.
   */
  private materialize(inputs: MaterializeInputs): Promise<Activation> {
    this.assertAdmitting(inputs.parent)
    inputs.signal.throwIfAborted()
    const lineage = this.liveLineage(inputs.parent)
    const pool = this.resident.get(inputs.parent.id)?.pool ?? this.rootPool(inputs.parent)
    const group = this.checkAdmission(inputs.admission)
    const releaseSlot = pool.reserve(this.maxActiveSubagents(), group)
    const settled = Promise.withResolvers<void>()
    const controller = new AbortController()
    const materialization: Materialization = {
      lineage,
      settled: settled.promise,
      controller,
    }
    this.materializations.add(materialization)
    return this.materializeTracked(
      { ...inputs, signal: AbortSignal.any([inputs.signal, controller.signal]) }, lineage, pool, releaseSlot,
    ).catch((error: unknown) => {
      releaseSlot()
      if (error instanceof Error && error.name === 'AbortError') this.assertAdmitting(inputs.parent)
      throw error
    }).finally(() => {
      this.materializations.delete(materialization)
      settled.resolve()
    })
  }

  /**
   * Stop and release one Activation through its memoized close transaction.
   * @param activation - exact residency epoch to close.
   * @returns the shared close transaction.
   */
  private dispose(activation: Activation): Promise<void> {
    return this.close(activation, () => this.finishDisposal(activation, true))
  }

  /** Close admission synchronously and share one release, including startup rollback. */
  private close(activation: Activation, release: () => Promise<void>): Promise<void> {
    if (activation.closing !== undefined) return activation.closing
    const completion = Promise.withResolvers<void>()
    activation.closing = completion.promise
    void release().then(completion.resolve, completion.reject)
    return completion.promise
  }

  /** Dispose independent roots and report every branch failure after all settle. */
  private async disposeRoots(
    roots: readonly Activation[],
    failureSubject: 'activation(s)' | 'scoped activation(s)' | 'selected activation(s)',
  ): Promise<void> {
    const failures = await Promise.all(roots.map(async (activation) => {
      try {
        await this.dispose(activation)
        return undefined
      } catch (error: unknown) {
        return error
      }
    }))
    const reasons = failures.filter(failure => failure !== undefined)
    if (reasons.length > 0) {
      throw new SubagentError(
        `subagent teardown failed for ${reasons.length} ${failureSubject}: `
        + reasons.map(reason => failureMessage(reason)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
      )
    }
  }

  /** Return the retained member set for one exact scoped-teardown root. */
  private closingMembers(root: Agent): Set<Agent> {
    const existing = this.closingScopes.get(root)
    if (existing !== undefined) return existing
    const members = new Set<Agent>()
    this.closingScopes.set(root, members)
    return members
  }

  /** Return the exact currently resolvable ancestry from `agent` upward. */
  private liveLineage(agent: Agent): Agent[] {
    const lineage = [agent]
    const seen = new Set<SessionId>([agent.id])
    let parentSession = agent.session.header.parentSession
    while (parentSession !== undefined) {
      const parent = this.ctx.agents.get(parentSession)
      if (parent === undefined || seen.has(parent.id)) break
      lineage.push(parent)
      seen.add(parent.id)
      parentSession = parent.session.header.parentSession
    }
    return lineage
  }

  /** Return the teardown that closed continuable admission for this agent's lineage. */
  private closingTeardownFor(agent: Agent): Agent | 'manager' | undefined {
    if (this.draining) return 'manager'
    const lineage = this.liveLineage(agent)
    for (const [root, members] of this.closingScopes) {
      if (members.has(agent) || lineage.includes(root)) return root
    }
    return undefined
  }

  /** Resolve a root's pool once; descendants inherit their resident parent's pool directly. */
  rootOf(agent: Agent): Agent {
    if (this.ctx.agents.get(agent.id) !== agent) throw new SubagentError('tree access requires the exact live caller', 'UNAUTHORIZED')
    const root = this.ctx.agents.rootOf(agent)
    if (agent.session.header.origin === 'subagent' && root === agent) {
      throw new SubagentError('agent has no active runtime owner', 'UNAUTHORIZED')
    }
    return root
  }

  ancestorsOf(agent: Agent): readonly SessionId[] | undefined {
    const resident = this.resident.get(agent.id)
    if (resident === undefined || activationAgent(resident) !== agent) return
    return this.liveLineage(resident.parent).map(owner => owner.id)
  }

  capacityOf(agent: Agent): SubagentCapacity {
    return { running: this.rootPool(this.rootOf(agent)).size, limit: this.maxActiveSubagents() }
  }

  namesOf(agent: Agent): SubagentMemberNames {
    const root = this.rootOf(agent)
    const activation = this.resident.get(agent.id)
    if (root === agent || activation === undefined) return { self: ROOT_AGENT_NAME }
    const parent = activation.parent
    const parentPath = parent === root ? '' : this.resident.get(parent.id)?.path
    return { self: agentAddress(activation.path, agent.id), parent: agentAddress(parentPath, parent.id) }
  }

  async selectModel(childId: SessionId, selection: ModelSelection, authority: SubagentInterruptAuthority, signal: AbortSignal): Promise<ModelSelection> {
    const acquired = await this.acquireLive(authority.kind !== 'user' ? authority.agent : undefined, childId, signal)
    try {
      return await this.locks.run(childId, async () => {
        const child = acquired.agent
        if (child.session.header.origin !== 'subagent' || (authority.kind !== 'user'
          && !(this.ancestorsOf(child)?.includes(authority.agent.id)))) {
          throw new SubagentError('model selection requires a continuable descendant', 'UNAUTHORIZED')
        }
        const llm = child.ctx.get('llm')
        if (llm === undefined) throw new SubagentError('subagent model validation requires the LLM service', 'MODEL_UNAVAILABLE')
        this.requirePersistence()
        await llm.resolveCallConfig(selection, signal)
        signal.throwIfAborted()
        this.assertAdmitting(child)
        child.model.select(selection)
        try {
          if (!await child.ctx.sessions.flush(child.session)) throw new Error('no Session durability listener participated')
          await using stored = await this.requirePersistence().open(child.id, 'read')
          const { events } = await stored.read()
          const recorded = events.findLast(event => event.type === 'model/selection')
          if (!isDeepStrictEqual(stored.header, child.session.header)
            || recorded?.type !== 'model/selection' || !isDeepStrictEqual(recorded.data, selection)) {
            throw new Error('the recorded selection is not present in the durable child log')
          }
        } catch (cause) {
          throw new SubagentError('subagent model selection may have changed but persistence could not be confirmed', 'PERSISTENCE_UNCONFIRMED', { cause })
        }
        return selection
      })
    } finally { acquired.release() }
  }

  private rootPool(parent: Agent): ActivationPool {
    let pool = this.rootPools.get(parent)
    if (pool === undefined) {
      pool = new ActivationPool()
      this.rootPools.set(parent, pool)
    }
    return pool
  }

  /** Perform one tracked materialization through publication or rollback. */
  private async materializeTracked(
    inputs: MaterializeInputs,
    parentLineage: readonly Agent[],
    pool: ActivationPool,
    releaseSlot: () => void,
  ): Promise<Activation> {
    const { provider, parent } = inputs
    let childId = inputs.childId
    inputs.signal.throwIfAborted()
    let resource: ActivationResource
    if (inputs.kind === 'external') {
      const controller = new AbortController()
      const cancelStartup = (): void => { controller.abort(inputs.signal.reason) }
      inputs.signal.addEventListener('abort', cancelStartup, { once: true })
      try {
        const run = await inputs.start(controller.signal)
        resource = { kind: 'external', run, controller }
        void run.result.catch(() => undefined)
        childId = run.id
        try { this.assertChildIdAvailable(childId) } catch (error: unknown) {
          await run.dispose()
          throw error
        }
      } finally {
        inputs.signal.removeEventListener('abort', cancelStartup)
      }
    } else {
      const { create } = inputs
      let structured: StructuredAttachment | undefined
      const setup = async (childCtx: Context, child: Agent): Promise<void> => {
        // Only fresh creation appends the descriptor and delegated policy after
        // the inherited marker; a cold resume replays those persisted events.
        if (inputs.composition.agentPreset !== undefined) {
          await applyChildComposition(childCtx, parent, inputs.composition)
        }
        if (create !== undefined) {
          if (inputs.composition.agentPreset !== undefined) {
            child.session.append('agent-preset/selected', { agentPreset: inputs.composition.agentPreset })
          }
          child.session.append('subagent/descriptor', create.descriptor)
          child.session.append('model/selection', create.initialModel)
          appendDelegatedPolicyOverrides(child.session, create.delegatedPolicies)
          const workingDirectory = childCtx.get('workingDirectory')
          if (workingDirectory === undefined) throw new SubagentError('local subagents require the working-directory service', 'WORKING_DIRECTORY_UNAVAILABLE')
          await workingDirectory.set(child, create.cwd, inputs.signal)
        }
        if (inputs.composition.agentPreset === undefined) await applyChildComposition(childCtx, parent, inputs.composition)
        const recovery = inputs.recoveryRecord ?? (create === undefined
          ? newestBoundNative(child.session.ownEvents(), childId, parent.id) : undefined)
        if (recovery !== undefined) {
          const tools = childCtx.get('tools')
          const filter = this.nativeRecoveryFilter(recovery, child)
          const bound = recovery.composition.permissions
          if (tools === undefined || filter === undefined || bound === undefined) throw new Error('Native child tool authority is unavailable')
          const current = this.ctx.get('subagentAdmissionPolicy')?.nativeCapability?.(inputs.admission)
          if (current !== undefined && (current.role !== bound.role || current.access !== bound.access)) {
            throw new SubagentError('Native child role or access differs from its recorded authority', 'ADMISSION_DENIED')
          }
          const denied = new Set(filter.deny)
          const allowed = new Set(filter.allow)
          tools.restrictDynamic(name => allowed.has(name) && !denied.has(name))
          const policy = childCtx.get('sandboxPolicy')
          if (bound.sandbox !== 'none') {
            if (policy === undefined) throw new Error('Native child sandbox authority is unavailable')
            const current = policy.resolve({ session: child.session }).mode
            const rank = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 } as const
            const limit = bound.access === 'read' ? 'read-only' : bound.sandbox
            if (rank[current] > rank[limit]) child.session.append('sandbox/mode', { mode: limit, source: 'delegation' })
          }
        }
        if (inputs.outputSchema !== undefined) {
          structured = attachStructuredRuntime(childCtx, inputs.outputSchema, () =>
            child.inbox.nextStep.length === 0
            && child.inbox.nextTurn.length === 0,
          )
        }
      }
      const handle = await this.ownerCtx.agents.withInitiator(parent, () => create === undefined
        ? this.ownerCtx.agents.resume({
          resumeSessionId: childId,
          agentOptions: inputs.agentOptions,
          signal: inputs.signal,
          setup,
        })
        : this.ownerCtx.agents.create({
          sessionId: childId,
          meta: create.meta,
          ...(create.seed === undefined ? {} : { seed: create.seed }),
          inheritedEventCount: create.inheritedEventCount,
          ...(create.seed === undefined ? {} : { parentSource: { sessionId: parent.id, endSeq: create.inheritedEventCount } }),
          agentOptions: inputs.agentOptions,
          signal: inputs.signal,
          setup,
        }))

      if (!this.ctx.agents.isOwnedBy(childId, parent)) {
        await handle.dispose()
        throw new SubagentError('the exact originating Agent no longer owns the child', 'UNAUTHORIZED')
      }
      resource = {
        kind: 'local', handle, outputStart: inputs.outputStart ?? handle.agent.session.seq,
        output: new AssistantOutputFold(), work: undefined, outputFailure: undefined, workFailure: undefined,
        structured, failureAt: undefined, poke: Promise.withResolvers<void>(),
      }
    }
    const observer = this.host.observeActivation(provider, childId, parent)

    const cataloged = this.host.catalogOf(parent.session).find(entry => entry.id === childId)
    const name = inputs.name ?? (cataloged !== undefined && 'name' in cataloged ? cataloged.name : undefined)
    const parentPath = this.ctx.agents.rootOf(parent) === parent ? '' : this.resident.get(parent.id)?.path
    const activation: Activation = {
      path: joinAgentPath(parentPath, name),
      pool,
      releaseSlot,
      childId,
      ...resource,
      parent,
      delivery: inputs.delivery ?? 'parent',
      ...(inputs.batch === undefined ? {} : { batch: { ...inputs.batch, childId } }),
      result: Promise.withResolvers<SubagentResult>(),
      closing: undefined,
      ancestry: new WeakSet(resource.kind === 'external' ? parentLineage : [resource.handle.agent, ...parentLineage]),
      ownedChildren: new Set(),
      observer,
      announced: false,
    }
    void activation.result.promise.catch(() => undefined)
    const recovered = inputs.kind === 'local' ? inputs.recoveryRecord : undefined
    const recoveredAt = recovered === undefined ? undefined : this.acceptedParentOffset(parent, recovered.activationId)
    this.parentOffsets.set(activation, recoveredAt ?? parent.session.seq)
    this.resident.set(childId, activation)
    try {
      this.assertAdmitting(parent)
      inputs.signal.throwIfAborted()
      if (this.ctx.agents.get(parent.id) !== parent) throw new SubagentError('subagent parent is no longer live', 'UNAUTHORIZED')
      this.acquireOwnership(parent, childId)
      const wakeSettlement = (): void => { this.wake(activation) }
      if (activation.kind === 'local') {
        const child = activation.handle.agent
        for (const event of child.session.snapshotEvents(activation.outputStart)) foldLocalResult(activation, event)
        child.ctx.on('session/event', (session, event) => {
          if (session === child.session) foldLocalResult(activation, event)
        })
        observeLocalFailure(activation, wakeSettlement)
        activation.handle.agent.ctx.on('session/event', (session, event) => {
          if (session === activation.handle.agent.session && event.type === 'turn/start') {
            activation.finalTurn = { seq: event.seq, parentOffset: parent.session.seq }
          }
        })
        this.observeHumanTurns(activation)
        activation.handle.agent.ctx.on('agent/inbox/inserted', wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/claimed', wakeSettlement)
        activation.handle.agent.ctx.on('agent/inbox/discarded', wakeSettlement)
      }
      observer.start(activationAgent(activation))
    } catch (error: unknown) {
      /* v8 ignore next -- rollback failure must not mask the admission failure
       * that prevented this operation from returning an accepted message id. */
      if (activation.kind === 'external') {
        try { await this.rollbackUnpublished(activation, error) }
        catch (cleanupError: unknown) { throw new SubagentError('external admission rollback failed; quiescence unverified', 'ACTIVATION_TEARDOWN_FAILED', { cause: new AggregateError([error, cleanupError]) }) }
      } else await this.rollbackUnpublished(activation, error).catch(() => undefined)
      throw error
    }
    return activation
  }

  /**
   * Begin settlement observation after initial acceptance is recorded.
   * @param activation - accepted activation to observe.
   */
  private announce(activation: Activation): void {
    if (activation.announced) return
    activation.announced = true
    if (activation.kind === 'local') {
      this.watchLocalSettlement(activation)
    } else {
      const maintenance = this.ctx.get('hostMaintenance')
      const root = this.ctx.agents.rootOf(activation.parent).id
      const release = maintenance?.track(root, 'maintenance/external-prompt')
      const finish = (): Promise<void> => this.close(activation, () => this.finishDisposal(activation, false))
      void activation.run.result.then(finish, finish).catch((error: unknown) => {
        if (maintenance !== undefined && !this.unresolvedExternal.has(activation.childId)) {
          this.unresolvedExternal.set(activation.childId, { rootId: root, pending: new Map(), cleanupUnverified: true })
        }
        this.reportTeardownFailure(activation, error)
      }).finally(() => release?.())
    }
  }

  /** Release an Activation whose start edge was not published. */
  private rollbackUnpublished(activation: Activation, error: unknown): Promise<void> {
    return this.close(activation, async () => {
      try {
        await (activation.kind === 'local' ? activation.handle.dispose() : activation.run.dispose())
      } finally {
        this.resident.delete(activation.childId)
        activation.releaseSlot()
        this.releaseOwnership(activation.childId)
        activation.result.reject(error)
      }
    })
  }

  /** Register the child in a continuation-managed parent's owned set. */
  private acquireOwnership(parent: Agent, childId: SessionId): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined) return
    if (parentActivation.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    parentActivation.ownedChildren.add(childId)
    this.wake(parentActivation)
  }

  /** Remove one child from its live owner's set and let that owner re-check settlement. */
  private releaseOwnership(childId: SessionId): void {
    for (const candidate of this.resident.values()) {
      if (candidate.ownedChildren.delete(childId)) this.wake(candidate)
    }
  }

  /** Let a settlement watcher re-check residency after relevant state changes. */
  private wake(activation: Activation): void {
    if (activation.kind === 'external') return
    activation.poke.resolve()
    activation.poke = Promise.withResolvers<void>()
  }

  /** Follow one Activation to natural settlement. */
  private watchLocalSettlement(activation: LocalActivation): void {
    void (async () => {
      while (true) {
        const idleObservation = activation.poke
        await activation.handle.agent.whenIdle()
        if (activation.closing !== undefined) return
        const readiness = await this.locks.run(activation.childId, () => Promise.resolve(
          this.settlementState(activation, idleObservation),
        ))
        if (readiness === 'closed') return
        if (readiness === 'retry') continue
        if (readiness === 'wait') {
          await idleObservation.promise
          continue
        }

        const child = activation.handle.agent
        if (this.ctx.agents.get(child.id) !== child) {
          if (child.inbox.nextStep.length > 0 || child.inbox.nextTurn.length > 0) activation.failureAt = child.session.seq
          try { await this.close(activation, () => this.finishDisposal(activation, false)) }
          catch (error: unknown) { this.reportTeardownFailure(activation, error) }
          return
        }
        const finalSeq = child.session.seq
        await this.flushFinalState(activation)
        const attempt = await this.locks.run<SettlementAttempt>(activation.childId, () => {
          const state = this.settlementState(activation, idleObservation)
          if (state !== 'ready') return Promise.resolve(state)
          if (activation.handle.agent.session.seq !== finalSeq) {
            return Promise.resolve('retry')
          }
          let done!: Promise<void>
          try {
            void activation.handle.agent.runMaintenance(() => {
              done = this.close(activation, () => this.finishDisposal(activation, false))
              return Promise.resolve()
            })
          } catch (_error: unknown) {
            // Another activity already owns the Agent's idle phase.
            return Promise.resolve('retry')
          }
          return Promise.resolve({ done })
        })

        if (typeof attempt === 'string') {
          if (attempt === 'closed') return
          continue
        }
        try {
          await attempt.done
        } catch (error: unknown) {
          this.reportTeardownFailure(activation, error)
        }
        return
      }
    })()
  }

  /** Report disposal failure once after the natural settlement observer finishes. */
  private reportTeardownFailure(activation: Activation, error: unknown): void {
    this.ctx.logger.warn(`subagent "${activation.childId}" activation teardown failed: ${failureMessage(error)}`)
  }

  /** Check pending input and owned children before closing admission. */
  private settlementState(
    activation: LocalActivation,
    observation: PromiseWithResolvers<void>,
  ): SettlementState {
    if (activation.closing !== undefined) return 'closed'
    if (activation.poke !== observation) return 'retry'
    const child = activation.handle.agent
    if (this.ctx.agents.get(child.id) !== child) return 'ready'
    const inbox = child.inbox
    if (this.unresolvedCrashEffects.has(activation.handle.agent)) return 'wait'
    const native = this.nativeProofRecord(activation)
    if (native !== undefined && this.maintenance?.protects(native.rootId) === true) return 'wait'
    const callerCaptured = activation.delivery === 'caller' && activation.structured?.captured() !== undefined
    if ((!callerCaptured && activation.ownedChildren.size > 0) || this.humanReports.has(activation.childId)
      || this.liveHolds.has(activation)) return 'wait'
    const failed = activation.failureAt !== undefined || activation.work?.end?.data.reason.kind === 'error'
    if (!failed && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) return 'wait'
    if (activation.failureAt === undefined && (this.batches.hasPending(activation.handle.agent.session)
      || this.hasUnansweredQuestion(activation))) return 'wait'
    return 'ready'
  }

  private acceptedParentOffset(parent: Agent, activationId: string): SessionLogOffset | undefined {
    const session = parent.session
    for (let i = Number(session.seq) - 1; i >= session.inheritedEventCount; i--) {
      const event = session.eventAt(SessionSeq(i))
      if (event?.type === 'subagent/activation' && event.data.phase === 'accepted' && event.data.parentId === parent.id
        && event.data.activationId === activationId) return SessionLogOffset(i + 1)
    }
  }

  private parentOffset(activation: Activation): SessionLogOffset {
    return this.parentOffsets.get(activation) ?? activation.parent.session.seq
  }

  private hasUnansweredQuestion(activation: LocalActivation): boolean {
    const { parent, childId } = activation
    const questions = new Map<MessageId, number>()
    const candidateSeq = activation.batch === undefined ? undefined : this.batches.lastTerminalReport(parent.session, activation.batch)
    for (const { message, time, seq } of inboxReceipts(parent, this.parentOffset(activation))) {
      if (candidateSeq !== undefined && seq < candidateSeq) continue
      const { source } = message
      if (terminalReport(source, childId, parent.id) !== undefined) questions.clear()
      if (source.kind === 'agent-message' && source.senderSessionId === childId && source.message?.kind === 'question') {
        questions.set(message.id, time)
      }
    }
    if (questions.size === 0) return false
    for (const { message: { source }, time } of inboxReceipts(activation.handle.agent, activation.outputStart)) {
      if (source.kind !== 'agent-message' || source.senderSessionId !== parent.id || source.message?.kind !== 'answer') continue
      const reply = source.message.replyTo ?? [...questions].findLast(([, sentAt]) => sentAt <= time)?.[0]
      if (reply !== undefined) questions.delete(reply)
    }
    if (questions.size === 0) return false
    const child = activation.handle.agent.session
    for (let i = Number(child.seq) - 1; i >= activation.outputStart; i--) {
      const event = child.eventAt(SessionSeq(i))
      if (event?.type === 'turn/end') return event.data.reason.kind === 'completed'
    }
    return false
  }

  /** Propagate stop synchronously and await descendant startup rollback before release. */
  private async finishDisposal(activation: Activation, stop: boolean): Promise<void> {
    this.wake(activation)
    const { childId } = activation
    if (activation.kind === 'local' && this.nativeProofRecord(activation) !== undefined && this.maintenance?.retiring?.(childId) === true) {
      try { await activation.handle.dispose() }
      finally {
        this.resident.delete(childId)
        this.liveHolds.delete(activation)
        activation.releaseSlot()
        this.releaseOwnership(childId)
      }
      return
    }
    const failures: SubagentError[] = []
    let result: SubagentResult = { output: [], stopReason: 'error' }
    let resultFailure: { error: unknown } | undefined
    let localEvents: readonly SessionEvent[] = []
    let durableNative: { data: NativeActivationSettlement; at: number; explicit?: boolean } | undefined
    let externalCheckpoint: ExternalSettlementCheckpoint | undefined
    let externalFlushed = false
    let externalDisposal: Promise<void> | undefined
    const child = activationAgent(activation)
    const detail = (error: unknown): string => child === undefined
      ? failureMessage(error)
      : errorChain(error)
    try {
      if (activation.kind === 'external') {
        if (stop) {
          activation.controller.abort({ kind: 'parent' })
          // Some backends settle their result only when disposal begins.
          externalDisposal = Promise.resolve().then(() => activation.run.dispose())
          void externalDisposal.catch(() => undefined)
        }
        result = await activation.run.result
      } else {
        if (stop) {
          activation.handle.agent.cancel({ kind: 'parent' })
          const idle = activation.handle.agent.whenIdle()
          const children = [...activation.ownedChildren]
            .map(child => this.resident.get(child))
            .filter((child): child is Activation => child !== undefined)
          const pending = [...this.materializations].filter(item => item.lineage.includes(activation.handle.agent))
          const childDisposals = children.map(child => this.dispose(child))
          for (const item of pending) item.controller.abort()
          childDisposals.push(...pending.map(item => item.settled))
          const childFailures = await Promise.all(childDisposals.map(async (disposal) => {
            try {
              await disposal
              return undefined
            } catch (error: unknown) {
              return error
            }
          }))
          const reasons = childFailures.filter(reason => reason !== undefined)
          if (reasons.length > 0) {
            failures.push(new SubagentError(
              `subagent "${childId}" child teardown failed: ${reasons.map(reason => failureMessage(reason)).join('; ')}`,
              'ACTIVATION_TEARDOWN_FAILED',
            ))
          }
          await idle
          await this.flushFinalState(activation)
        }
        const captured = { result: captureLocalResult(activation), events: activation.handle.agent.session.snapshotEvents(activation.outputStart) }
        result = captured.result
        localEvents = captured.events
        if (activation.batch !== undefined && stop && result.stopReason === 'completed') result = { ...result, stopReason: 'aborted' }
        const record = this.nativeRecords.get(activation)
        if (record !== undefined) {
          const saved = localEvents.findLast(event => event.type === 'subagent/activation-settlement'
            && event.data.activationId === record.activationId && event.data.parentId === record.parentId
            && event.data.childId === record.childId)
          if (saved?.type === 'subagent/activation-settlement') {
            durableNative = { data: this.nativeSettlementAt(activation.parent, record, localEvents, saved), at: saved.time }
            result = saved.data.result
          } else {
            const batch = activation.batch ?? this.batches.restore(activation.parent.session, childId, record.activationId)
            const suppressSettlement = this.suppressSettlement(localEvents)
            const turn = finalTurn(localEvents, activation.outputStart)
            const finalParentOffset = this.finalParentOffset(activation, turn)
            const candidate = suppressSettlement || batch === undefined ? undefined
              : this.batches.candidate(activation.parent.session, batch, turn?.seq)
            const message = suppressSettlement ? undefined : this.settlementMessage(activation, result, candidate?.content.text)
            const batchWorkload = suppressSettlement || batch === undefined || candidate?.content.workloadText !== undefined ? undefined
              : this.ctx.bail('subagent/result-workload', { session: activation.handle.agent.session })
            const data: NativeActivationSettlement = { version: 1, activationId: record.activationId, childId, parentId: record.parentId,
              rootId: record.rootId, result: suppressSettlement ? { output: [], stopReason: result.stopReason } : result,
              suppressSettlement, finalParentOffset,
              ...(turn === undefined ? {} : { finalTurnStart: turn.seq }), ...(message === undefined ? {} : { message }),
              ...(batchWorkload === undefined ? {} : { batchWorkload }) }
            const explicit = result.stopReason === 'completed' && hasDeliveredCompletion(activation.parent, childId, finalParentOffset)
            const saved = activation.handle.agent.session.append('subagent/activation-settlement', data)
            durableNative = { data: saved.data, at: saved.time, explicit }
          }
          if (!await activation.handle.agent.ctx.sessions.flush(activation.handle.agent.session)) {
            throw new Error('Native child settlement did not flush')
          }
        }
      }
    } catch (error: unknown) {
      resultFailure = { error }
      failures.push(new SubagentError(
        `subagent "${childId}" activation teardown failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }
    try {
      const report = this.humanReports.get(childId)
      if (report !== undefined) await report
      if (activation.kind === 'local') await activation.handle.dispose()
      else await (externalDisposal ?? activation.run.dispose())
    } catch (error: unknown) {
      failures.push(new SubagentError(
        `subagent "${childId}" activation handle disposal failed: ${detail(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }

    if (activation.kind === 'external' && failures.length > 0) result = { ...result, stopReason: 'error', cleanup: { status: 'failed', quiescence: 'unverified' } }

    if (activation.kind === 'external' && activation.announced && activation.descriptor !== undefined) {
      const receipt = result.modelReceipt
      const activity = activation.finishActivity?.()
      const { remoteSessionId: previousRemote, continuation: _continuation, ...base } = activation.descriptor
      const remoteSessionId = receipt?.remoteSessionId ?? previousRemote
      const descriptor = { ...base, ...(remoteSessionId === undefined ? {} : { remoteSessionId }), ...(failures.length === 0 && receipt?.continuation !== undefined ? { continuation: receipt.continuation } : {}) }
      try {
        const at = Date.now()
        const edge: ExternalTurnRecord = {
          descriptor, at, status: result.modelReceipt?.permissionDenied !== undefined ? 'error'
            : result.stopReason === 'completed' ? 'completed' : result.stopReason === 'aborted' ? 'cancelled' : 'error',
          result, ...(activity === undefined ? {} : { activity }),
        }
        const attempt = activation.batch
        const workload = attempt === undefined ? undefined
          : this.ctx.bail('subagent/result-workload', { parent: activation.parent.session, childId, terminal: edge })
        const settlement = activation.delivery === 'caller' ? undefined : { message: this.settlementMessage(activation, result),
          ...(attempt === undefined ? {} : { batch: { attempt, result: { ...batchResult(result), ...workload } } }) }
        externalCheckpoint = recordExternalTurn(activation.parent.session, { ...edge, ...(settlement === undefined ? {} : { settlement }) })
        await this.flushExternalParent(activation.parent)
        externalFlushed = true
      } catch (error: unknown) { failures.push(new SubagentError('external continuation receipt could not be persisted', 'ACTIVATION_TEARDOWN_FAILED', { cause: error })) }
    }
    let failure: SubagentError | undefined
    if (failures.length === 1) {
      failure = failures[0]
    } else if (failures.length > 1) {
      failure = new SubagentError(
        `subagent "${childId}" activation teardown failed at ${failures.length} boundaries: `
        + failures.map(item => detail(item)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: new AggregateError(failures) },
      )
    }
    this.resident.delete(childId)
    this.liveHolds.delete(activation)
    activation.releaseSlot()
    if (activation.kind === 'external' && failure !== undefined && resultFailure === undefined) {
      result = { ...result, stopReason: 'error', cleanup: { status: 'failed', quiescence: 'unverified' } }
    }
    const terminal: SubagentResult = failure === undefined || activation.kind === 'external' ? result : { output: [], stopReason: 'error' }
    const record = activation.kind === 'local' ? this.nativeRecords.get(activation) : undefined
    let notified = false
    if (record === undefined) {
      try {
        if (externalCheckpoint !== undefined) {
          if (externalFlushed) {
            const { settlement, at } = externalCheckpoint.data
            if (settlement !== undefined) await this.applyExternalSettlement(activation.parent, settlement, at)
            notified = true
          }
        } else if (activation.kind === 'local' || activation.descriptor === undefined || activation.delivery === 'caller') {
          const suppressOutput = this.suppressSettlement(localEvents)
          const turn = activation.kind === 'local' ? finalTurn(localEvents, activation.outputStart) : undefined
          const coalesced = activation.announced && activation.batch !== undefined && await this.batches.settle(
            activation.parent.session, activation.batch, batchResult(suppressOutput ? { ...result, output: [] } : result),
            { finalTurnStart: turn?.seq, suppressOutput },
          )
          notified = coalesced || suppressOutput || this.notifySettlement(activation, result, turn)
        }
      } catch (error: unknown) {
        failure ??= new SubagentError('Child settlement is unconfirmed', 'ACTIVATION_TEARDOWN_FAILED', { cause: error })
        this.reportTeardownFailure(activation, error)
      }
    } else {
      try {
        if (durableNative === undefined || resultFailure !== undefined) throw new Error('Native settlement is unavailable')
        await this.applyNativeSettlement(activation.parent, durableNative, failure === undefined ? undefined : { outcome: 'unconfirmed' })
        await this.ctx.get('hostMaintenance')?.trackCrashNative?.(record, false)
        this.unresolvedNative.delete(childId)
        notified = true
      } catch (error) {
        this.unresolvedNative.set(childId, record.rootId)
        if (activation.batch !== undefined && (durableNative === undefined || resultFailure !== undefined)) {
          try { await this.batches.settle(activation.parent.session, activation.batch, { outcome: 'unconfirmed' }) }
          catch (checkpointError: unknown) { this.ctx.logger.warn(`Batch settlement is unconfirmed for ${childId}: ${errorChain(checkpointError)}`) }
        }
        failure ??= new SubagentError('Native child settlement is unconfirmed', 'ACTIVATION_TEARDOWN_FAILED', { cause: error })
      }
    }
    if (activation.kind === 'external' && activation.announced && this.ctx.get('hostMaintenance') !== undefined) {
      try {
        if (!notified) throw new Error('Parent inbox did not acknowledge settlement')
        await this.flushExternalParent(activation.parent)
      } catch (error) {
        this.blockExternalSettlement(activation.parent, childId, externalCheckpoint)
        notified = false
        failure ??= new SubagentError('External Prompt settlement is unconfirmed', 'ACTIVATION_TEARDOWN_FAILED', { cause: error })
      }
      if (result.cleanup?.quiescence === 'unverified' && (notified || externalCheckpoint === undefined)) {
        this.blockExternalSettlement(activation.parent, childId)
        failure ??= new SubagentError('External cleanup is not confirmed', 'ACTIVATION_TEARDOWN_FAILED')
      }
    }
    if (!notified && externalCheckpoint !== undefined) this.retryExternalSettlement(activation.parent, childId, externalCheckpoint)
    this.releaseOwnership(childId)
    activation.observer.settle(terminal)
    if (resultFailure === undefined) activation.result.resolve(result)
    else activation.result.reject(resultFailure.error)
    if (failure !== undefined) throw failure
  }

  private async captureBatchMessage(
    activation: Activation, message: UserMessage, options: SubagentSendMessageOptions, effectId: string | undefined,
  ): Promise<SubagentMessageReceipt | undefined> {
    const { batch, parent } = activation
    if (batch === undefined || !this.batches.isOpen(parent.session, batch)) return
    options.signal.throwIfAborted()
    const kind = classifyBatchReport(options)
    if (kind === 'question') await this.batches.withdraw(parent.session, batch)
    if (kind !== 'candidate') return
    const sender = activationAgent(activation)
    if (sender === undefined) throw new SubagentError('A batch report needs a resident local sender', 'UNAUTHORIZED')
    const messageId = await this.batches.report(parent.session, batch, message, effectId, sender.session.seq,
      () => this.ctx.bail('subagent/result-workload', { session: sender.session }))
    if (messageId !== undefined) return { messageId, batchId: batch.batchId }
  }

  private suppressSettlement(events: readonly SessionEvent[]): boolean {
    return this.host.continuity?.suppressSettlement(events) ?? lastDirectHumanInput(events) !== undefined
  }

  private finalParentOffset(activation: Activation, turn: SessionEvent | undefined): SessionLogOffset {
    const live = activation.kind === 'local' ? activation.finalTurn : undefined
    return live !== undefined && live.seq === turn?.seq ? live.parentOffset
      : parentOffsetForTurn(activation.parent, this.parentOffset(activation), turn)
  }

  /** Deliver the captured execution result to the durable direct parent after cleanup. */
  private notifySettlement(activation: Activation, terminal: SubagentResult, turn?: SessionEvent): boolean {
    if (!activation.announced || activation.delivery === 'caller') return true
    if (activation.kind === 'local' && turn === undefined && this.restoredWithoutInput.has(activation)) return true
    const parent = this.ctx.agents.get(activation.parent.id)
    if (parent !== activation.parent) return false
    if (terminal.stopReason === 'completed' && terminal.modelReceipt?.permissionDenied === undefined
      && hasDeliveredCompletion(parent, activation.childId, this.finalParentOffset(activation, turn))) return true
    try {
      this.deliverSettlement(parent, this.settlementMessage(activation, terminal), this.ctx.agents.rootOf(parent).id)
      return true
    } catch (error: unknown) {
      this.ctx.logger.warn(`subagent "${activation.childId}" settlement notice was not delivered to its parent: ${errorChain(error)}`)
      return false
    }
  }

  private deliverSettlement(parent: Agent, message: UserMessage, rootId: SessionId): void {
    if (this.resident.get(parent.id)?.closing !== undefined || this.closingTeardownFor(parent) !== undefined
      || this.ctx.get('hostMaintenance')?.protects(rootId) === true) parent.inject(message)
    else this.sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')
  }

  private async flushExternalParent(parent: Agent): Promise<void> {
    if (!await parent.ctx.sessions.flush(parent.session)
      && (this.ctx.get('sessionPersistence') !== undefined || this.maintenance !== undefined)) {
      throw new Error('External parent Session did not flush')
    }
  }

  private async applyExternalSettlement(parent: Agent, settlement: ExternalTurnSettlement, at: number): Promise<boolean> {
    if (this.ctx.agents.get(parent.id) !== parent) throw new Error('External settlement parent is unavailable')
    const { batch, message } = settlement
    if (batch !== undefined && await this.batches.settle(parent.session, batch.attempt, batch.result, { settledAt: at })) return true
    if (!inboxReceipts(parent, parent.session.inheritedEventCount).some(receipt => receipt.message.id === message.id)) {
      this.deliverSettlement(parent, message, this.ctx.agents.rootOf(parent).id)
    }
    await this.flushExternalParent(parent)
    return false
  }

  private blockExternalSettlement(parent: Agent, childId: SessionId, checkpoint?: ExternalSettlementCheckpoint): void {
    if (this.maintenance === undefined) return
    let blocker = this.unresolvedExternal.get(childId)
    if (blocker === undefined) {
      blocker = { rootId: this.ctx.agents.rootOf(parent).id, pending: new Map(), cleanupUnverified: false }
      this.unresolvedExternal.set(childId, blocker)
    }
    if (checkpoint !== undefined && checkpoint.data.result?.cleanup?.quiescence !== 'unverified') {
      blocker.pending.set(checkpoint.seq, checkpoint.data.settlement)
    } else {
      blocker.cleanupUnverified = true
    }
  }

  private clearExternalSettlement(childId: SessionId, seq: SessionSeq): void {
    const blocker = this.unresolvedExternal.get(childId)
    if (blocker === undefined) return
    blocker.pending.delete(seq)
    if (!blocker.cleanupUnverified && blocker.pending.size === 0) this.unresolvedExternal.delete(childId)
  }

  private async recoverExternalSettlement(parent: Agent, childId: SessionId, checkpoint: ExternalSettlementCheckpoint): Promise<void> {
    await this.flushExternalParent(parent)
    const { settlement, at } = checkpoint.data
    const coalesced = settlement !== undefined && await this.applyExternalSettlement(parent, settlement, at)
    if (!coalesced || settlement?.batch !== undefined && this.batches.deliveryConfirmed(parent.session, settlement.batch.attempt)) {
      this.clearExternalSettlement(childId, checkpoint.seq)
    }
  }

  private retryExternalSettlement(parent: Agent, childId: SessionId, checkpoint: ExternalSettlementCheckpoint): void {
    const id = JSON.stringify([parent.id, checkpoint.seq])
    if (this.draining || this.externalRetries.has(id)) return
    const abort = new AbortController()
    const done = (async () => {
      for (const ms of [500, 1000, 2000]) {
        await delay(ms, undefined, { signal: abort.signal, ref: false })
        const recovered = await this.locks.run(childId, async () => {
          if (abort.signal.aborted || this.ctx.agents.get(parent.id) !== parent) return true
          try {
            await this.recoverExternalSettlement(parent, childId, checkpoint)
            return true
          } catch (error: unknown) {
            this.ctx.logger.warn(`Cannot retry external settlement for ${childId}: ${errorChain(error)}`)
            return false
          }
        })
        if (recovered) return
      }
    })().catch((error: unknown) => {
      if (!abort.signal.aborted) this.ctx.logger.warn(`External settlement retry failed for ${childId}: ${errorChain(error)}`)
    }).finally(() => this.externalRetries.delete(id))
    this.externalRetries.set(id, { parent, abort, done })
  }

  private nativeSettlementAt(parent: Agent, record: AcceptedNativeActivation, events: readonly SessionEvent[],
    terminal: Extract<SessionEvent, { type: 'subagent/activation-settlement' }>,
  ): NativeActivationSettlement {
    const execution = events.filter(event => event.seq >= record.execution.outputStart && event.seq <= terminal.seq)
    const turn = finalTurn(execution, record.execution.outputStart)
    const finalTurnStart = terminal.data.finalTurnStart ?? turn?.seq
    return { ...terminal.data,
      suppressSettlement: terminal.data.suppressSettlement ?? this.suppressSettlement(execution),
      ...(finalTurnStart === undefined ? {} : { finalTurnStart }),
      finalParentOffset: terminal.data.finalParentOffset
        ?? parentOffsetForTurn(parent, this.acceptedParentOffset(parent, record.activationId) ?? parent.session.seq, turn),
    }
  }

  private async restoreExternalSettlements(parent: Agent, events: readonly SessionEvent[]): Promise<void> {
    const admitted = new Set(events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted.map(input => input.id)
      : event.type === 'user/message' ? [event.data.id] : []))
    const terminal = new Set(events.flatMap(event => event.type === 'subagent/batch-result' && event.data.state === 'terminal'
      ? [event.data.activationId] : []))
    for (const event of events) {
      if (event.type !== 'subagent/external-turn' || event.data.status === 'running') continue
      const { settlement, descriptor } = event.data
      const childId = brandString<SessionId>(descriptor.childId)
      const matchingBlocker = this.unresolvedExternal.get(childId)?.pending.has(event.seq)
      if (!matchingBlocker && (settlement === undefined || admitted.has(settlement.message.id)
        || settlement.batch !== undefined && terminal.has(settlement.batch.attempt.activationId))) continue
      try {
        await this.locks.run(childId, async () => {
          if (this.ctx.agents.get(parent.id) !== parent || this.resident.has(childId) || this.draining) return
          await this.recoverExternalSettlement(parent, childId, event)
        })
      } catch (error: unknown) {
        this.blockExternalSettlement(parent, childId, event)
        this.retryExternalSettlement(parent, childId, event)
        this.ctx.logger.warn(`Cannot deliver saved external settlement for ${childId}: ${errorChain(error)}`)
      }
    }
  }

  private settlementMessage(activation: Activation, result: SubagentResult, candidate?: string): UserMessage {
    const child = activationAgent(activation)
    const resumable = activation.kind === 'external'
      ? Boolean(result.modelReceipt?.continuation && activation.descriptor !== undefined
        && this.host.externalContinuable(activation.descriptor.provider))
      : child !== undefined
    const body = createSettlementMessage(activation.childId, this.withCandidate(result, candidate), resumable,
      settlementModelNotice(child, this.ctx.get('subagentRouteEquivalence')))
    return freezeMessage({ ...body, ...attributedInput(body.content, systemInput(activation.parent.id, '子代理', 'settlement')) })
  }

  private withCandidate(result: SubagentResult, candidate?: string): SubagentResult {
    return candidate === undefined ? result
      : { ...result, output: [{ type: 'text', text: candidate }, ...result.output] }
  }

  /** Replay saved external deliveries and verified native terminal records. */
  private async restoreSettlements(parent: Agent): Promise<void> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return
    const rootId = this.ctx.agents.rootOf(parent).id
    const events = parent.session.ownEvents()
    await this.restoreExternalSettlements(parent, events)
    const received = new Set(events.flatMap(event => event.type === 'subagent/activation-received' ? [event.data.activationId] : []))
    const records = events.flatMap(event => event.type === 'subagent/activation' && event.data.phase === 'accepted'
      && event.data.parentId === parent.id && event.data.rootId === rootId && !received.has(event.data.activationId) ? [event.data] : [])
    for (const record of records) {
      if (this.ctx.agents.get(parent.id) !== parent || this.draining) return
      if (this.ctx.agents.get(record.childId) !== undefined) continue
      try {
        const reader = await persistence.open(record.childId, 'read')
        try {
          if (reader.header.parentSession !== parent.id) continue
          const { events } = await reader.read()
          const child = events.slice(reader.inheritedEventCount)
          if (!child.some(event => event.type === 'subagent/activation' && isDeepStrictEqual(event.data, record))) continue
          const terminal = child.findLast(event => event.type === 'subagent/activation-settlement'
            && event.data.activationId === record.activationId && event.data.parentId === parent.id
            && event.data.childId === record.childId && event.data.rootId === rootId)
          if (terminal?.type === 'subagent/activation-settlement' && this.ctx.agents.get(record.childId) === undefined) {
            await this.applyNativeSettlement(parent, { data: this.nativeSettlementAt(parent, record, child, terminal), at: terminal.time })
            await this.maintenance?.trackCrashNative?.(record, false)
          }
        } finally { await reader.close() }
      } catch (error: unknown) {
        this.ctx.logger.warn(`Cannot deliver saved settlement for ${record.childId}: ${errorChain(error)}`)
      }
    }
  }

  private async applyNativeSettlement(parent: Agent, checkpoint: { data: NativeActivationSettlement; at: number; explicit?: boolean }, disposition?: BatchResult): Promise<void> {
    const { data: record } = checkpoint
    if (this.ctx.agents.get(parent.id) !== parent || parent.id !== record.parentId
      || this.ctx.agents.rootOf(parent).id !== record.rootId) throw new Error('Native settlement parent is unavailable')
    const batch = this.batches.restore(parent.session, record.childId, record.activationId)
    const received = () => parent.session.ownEvents().some(event => event.type === 'subagent/activation-received'
      && event.data.activationId === record.activationId && event.data.childId === record.childId)
    if (received()) return
    const suppressOutput = record.suppressSettlement === true
    const result = disposition === undefined ? record.result : { ...record.result, stopReason: 'error' as const }
    const explicit = result.stopReason === 'completed' && (checkpoint.explicit ?? hasDeliveredCompletion(parent, record.childId,
      record.finalParentOffset ?? this.acceptedParentOffset(parent, record.activationId) ?? parent.session.seq, checkpoint.at))
    let handedOff = false
    let handoffFailure: { error: unknown } | undefined
    if (disposition === undefined) {
      try {
        handedOff = await this.ctx.serial('subagent/task-handoff-completed',
          { childId: record.childId, activationId: record.activationId, outcome: result.stopReason }) === true
      } catch (error: unknown) {
        handoffFailure = { error }
      }
    }
    const coalesced = batch !== undefined && await this.batches.settle(parent.session, batch,
      { ...(disposition ?? batchResult(suppressOutput ? { ...result, output: [] } : result)), ...(suppressOutput ? undefined : record.batchWorkload) },
      { finalTurnStart: record.finalTurnStart, suppressOutput })
    if (handoffFailure !== undefined) throw handoffFailure.error
    const buffered = suppressOutput || batch === undefined ? undefined
      : this.batches.candidate(parent.session, batch, record.finalTurnStart)?.content.text
    let message = coalesced || explicit || suppressOutput ? undefined : record.message
    if (!coalesced && !explicit && !suppressOutput && (disposition !== undefined
      || message === undefined && (batch !== undefined || result.stopReason !== 'completed'))) {
      const body = createSettlementMessage(record.childId, this.withCandidate(result, buffered))
      message = freezeMessage({ ...body, id: brandString<MessageId>(record.activationId),
        ...attributedInput(body.content, systemInput(parent.id, '子代理', 'settlement')) })
    }
    const admitted = (input: UserMessage) => inboxReceipts(parent, parent.session.inheritedEventCount)
      .some(receipt => receipt.message.id === input.id)
    if (handedOff && buffered === undefined && message !== undefined && !admitted(message)) message = undefined
    if (received()) return
    if (message !== undefined && !admitted(message)) {
      try { this.deliverSettlement(parent, message, record.rootId) }
      catch (error: unknown) {
        this.ctx.logger.warn(`subagent "${record.childId}" settlement notice was not delivered to its parent: ${errorChain(error)}`)
        throw error
      }
    }
    parent.session.append('subagent/activation-received', { version: 1, activationId: record.activationId,
      childId: record.childId, parentId: record.parentId, rootId: record.rootId,
      ...(message === undefined ? {} : { messageId: message.id }) })
    if (!await parent.ctx.sessions.flush(parent.session)) throw new Error('Native parent inbox did not flush')
  }

  /** Request a best-effort final session flush before closing natural-settlement admission. */
  private async flushFinalState(activation: LocalActivation): Promise<void> {
    try {
      await activation.handle.agent.ctx.sessions.flush(activation.handle.agent.session)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" best-effort final session flush failed; `
        + `the persisted state may be unavailable or stale on resume: ${errorChain(error)}`,
      )
    }
  }

  /** Return capabilities bound to an exact activation instead of a future same-id instance. */
  private receipt(activation: Activation): SubagentActivation {
    return {
      childId: activation.childId,
      name: agentAddress(activation.path, activation.childId),
      result: activation.result.promise,
      dispose: () => this.dispose(activation),
    }
  }

  /** Route one parent-originated delivery through residency and cold resume. */
  private async deliverToChild(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
  ): Promise<MessageId> {
    const releaseMaintenance = this.maintenanceTicket(parent, 'subagent-delivery')
    try {
      this.assertAdmitting(parent)
      const releaseHold = this.holdOwnership(parent, childId)
      try {
        return await this.deliverFollowup(parent, childId, content, options)
      } catch (error: unknown) {
        releaseHold()
        throw error
      }
    } finally { releaseMaintenance() }
  }

  /** The delivery loop behind {@link deliverToChild}, run under the parent hold. */
  private async deliverFollowup(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
  ): Promise<MessageId> {
    while (true) {
      const live = await this.locks.run(childId, async () => {
        const resident = this.resident.get(childId)
        if (resident === undefined) return this.coldResume(parent, childId, content, options)
        const activation = requireLocalActivation(resident)
        const disposal = activation.closing
        /* v8 ignore next 3 -- the send-versus-dispose cutoff needs a delivery to
         * observe the transaction inside the same critical section that opened it. */
        if (disposal !== undefined) {
          return disposal.then(() => undefined, () => undefined)
        }
        if (contentHasImage(content)) {
          await this.assertImageCapable(activation.handle.agent, options.signal)
          if (activation.closing !== undefined) {
            await Promise.allSettled([activation.closing])
            return undefined
          }
        }
        this.authorizeLineage(parent, childId, activation.parent.id)
        const idle = this.idleNativeRecords.get(activation)
        const messageId = idle !== undefined && this.isIdleRestoration(activation)
          ? await this.submitNativeFollowup(activation, content, options, idle)
          : this.submitAdmitted(activation, content, options, parent)
        this.announce(activation)
        return messageId
      })
      /* v8 ignore start -- only a delivery that lost the disposal cutoff retries. */
      if (live !== undefined) return live
      this.assertAdmitting(parent)
      options.signal.throwIfAborted()
      /* v8 ignore stop */
    }
  }

  /**
   * Cold-resume a persisted child and submit the waiting turn. The descriptor
   * supplies every reconstruction input; no subagent provider is dispatched.
   */
  private async coldResume(
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
  ): Promise<MessageId> {
    const query = this.requireSessionQuery()
    let observation: SessionObservation
    try {
      observation = await query.observeSession(childId, {
        signal: options.signal,
      })
    } catch (error: unknown) {
      options.signal.throwIfAborted()
      throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
    }
    using source = observation
    this.assertAdmitting(parent)
    this.authorizeLineage(parent, childId, source.header.parentSession)
    const ownEvents = source.events.slice(source.inheritedEventCount)
    const descriptor = foldSubagentDescriptor(ownEvents)
    if (descriptor === undefined || descriptor.mode !== 'continuable') {
      throw new SubagentError(
        `subagent "${childId}" has no supported continuation state and cannot be resumed; choose a different target`,
        'NOT_RESUMABLE',
      )
    }
    const prior = this.maintenance === undefined ? undefined
      : this.nativeActivationFor(source.header, source.inheritedEventCount, ownEvents, parent)
    let activation: LocalActivation
    let preset: string | undefined
    try {
      const independentlySelected = hasIndependentPresetSelection(ownEvents)
      const agentPreset = independentlySelected ? source.projections?.values.agentPreset : undefined
      if (independentlySelected && typeof agentPreset !== 'string') {
        throw new SubagentError(`subagent "${childId}" has no agent preset projection for restoration`, 'NOT_RESUMABLE')
      }
      preset = agentPreset ?? source.header.agentPreset
      activation = requireLocalActivation(await this.materialize({
        kind: 'local',
        admission: {
          parent, childId, preset, label: descriptor.label,
          depth: source.header.delegationDepth ?? 0, source: 'remote', resuming: true,
        },
        childId,
        provider: descriptor.provider,
        parent,
        agentOptions: {
          ...restorationOptions(descriptor, source.projections?.values.modelSelection?.next),
          ...descriptor.agentProvider !== undefined ? { provider: descriptor.agentProvider } : {},
          ...descriptor.agentModel !== undefined ? { model: descriptor.agentModel } : {},
          ...descriptor.agentReasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortId(descriptor.agentReasoningEffort) }
            : {},
        },
        composition: { agentPreset: preset, persona: descriptor.persona, toolFilter: descriptor.toolFilter },
        signal: options.signal,
      }))
    } catch (error: unknown) {
      options.signal.throwIfAborted()
      if (error instanceof SubagentError) throw error
      throw new SubagentError(`subagent "${childId}" is unavailable`, 'NOT_RESUMABLE', { cause: error })
    }
    return await this.submitMaterialized(activation, content, options, parent, undefined,
      prior?.settled === true && prior.record.composition.preset === preset ? prior.record : undefined)
  }

  /** Admit a materialized child, commit its creation fact, and release it on failure. */
  private async submitMaterialized(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
    commit?: () => void,
    prior?: AcceptedNativeActivation,
  ): Promise<MessageId> {
    try {
      if (contentHasImage(content)) {
        await this.assertImageCapable(requireLocalActivation(activation).handle.agent, options.signal)
        if (activation.closing !== undefined) {
          throw new SubagentError(`subagent "${activation.childId}" is closing`, 'ACTIVATION_CLOSING')
        }
      }
      const messageId = prior === undefined
        ? this.submitAdmitted(activation, content, options, parent)
        : await this.submitNativeFollowup(requireLocalActivation(activation), content, options, prior)
      commit?.()
      this.announce(activation)
      return messageId
    } catch (error: unknown) {
      try {
        await this.dispose(activation)
      } catch (cleanupError: unknown) {
        this.ctx.logger.warn(
          `subagent continuation: disposal after admission or catalog append failure also failed: ${String(cleanupError)}`,
        )
      }
      throw error
    }
  }

  /** Build and submit one message across the final synchronous admission cutoff. */
  private submitAdmitted(
    activation: Activation,
    content: ContentBlock[],
    options: ChildDeliveryOptions,
    parent: Agent,
    beforeDelivery?: (message: UserMessage) => void,
  ): MessageId {
    options.assertPermit?.()
    const admitted = this.admittedEffect(activation, options)
    if (admitted !== undefined) return admitted
    const target = activation.childId
    const input = options.input ?? (options.source === undefined
      ? createAgentMessage(parent, content, target, 'superior')
      : createUserMessage({ ...options.source.kind === 'user' && 'rpcId' in options.source
        ? attributedInput(content, humanInput(target)) : { content }, source: options.source }))
    options.signal.throwIfAborted()
    if (options.sender !== undefined) this.assertMessageSender(options.sender)
    this.assertAdmitting(parent)
    this.authorizeLineage(parent, activation.childId, activation.parent.id)
    const message = options.finalizeInput?.(input) ?? input
    this.acquireOwnership(parent, activation.childId)
    try {
      beforeDelivery?.(message)
      this.deliver(activation, message, options.delivery === 'managed-effect' ? options.steer === true ? 'steer' : 'queue' : options.delivery)
      const child = activationAgent(activation)
      if (beforeDelivery === undefined && child !== undefined && message.source.kind === 'user' && 'rpcId' in message.source) {
        this.host.continuity?.acceptedHumanPrompt?.(parent, child)
      }
    } finally {
      this.wake(activation)
    }
    return message.id
  }

  /** Replays acknowledge committed input, including cancellation after admission. */
  private admittedEffect(activation: Activation, options: ChildDeliveryOptions): MessageId | undefined {
    if (activation.kind !== 'local' || options.delivery !== 'managed-effect') return
    const history = activation.handle.agent.session.snapshotEvents()
    const summaryReplay = options.assertPermit === undefined ? undefined : options.input
    return effectMessageId(history, options.effectId, summaryReplay, (id) => {
      if (this.nativeRecords.get(activation)?.execution.openingMessageId === id) return true
      const index = history.findLastIndex(event => event.type === 'subagent/activation' && event.data.phase === 'accepted'
        && event.data.childId === activation.childId && event.data.execution.openingMessageId === id)
      const event = history[index]
      if (event?.type !== 'subagent/activation' || event.data.phase !== 'accepted') return true
      return hasNativeOpening(history, index + 1, id, hasNativeTerminal(history, event.data))
    })
  }

  /** Checkpoint both logs and the crash edge before releasing the staged wake. */
  private async submitNativeFollowup(
    local: LocalActivation, content: ContentBlock[], options: ChildDeliveryOptions, prior: AcceptedNativeActivation,
  ): Promise<MessageId> {
    const maintenance = this.ctx.get('hostMaintenance')
    const { parent, childId } = local
    const child = local.handle.agent
    const admission = this.nativeRecoveryAdmission(prior, parent)
    const permissions = admission === undefined ? undefined : this.nativePermissions(child, admission)
    if (maintenance === undefined || local.delivery === 'caller' || !this.isIdleRestoration(local) || permissions === undefined) {
      return this.submitAdmitted(local, content, options, parent)
    }
    options.assertPermit?.()
    const admitted = this.admittedEffect(local, options)
    if (admitted !== undefined) {
      this.restoredWithoutInput.add(local)
      return admitted
    }
    const identity: NativeActivationIdentity = { version: 1, activationId: randomUUID(), childId, parentId: parent.id, rootId: prior.rootId }
    return await child.runMaintenance(async (signal) => {
      let record: AcceptedNativeActivation | undefined
      let input: UserMessage | undefined
      let parentOffset: SessionLogOffset
      let messageId: MessageId
      try {
        await maintenance.trackCrashNative?.(identity, true)
        signal.throwIfAborted()
        messageId = this.submitAdmitted(local, content, options, parent, (message) => {
          input = message
          record = { ...identity, phase: 'accepted', composition: { ...prior.composition, permissions },
            execution: { openingMessageId: message.id, outputStart: local.outputStart }, output: { delivery: 'parent' } }
          child.session.append('subagent/activation', record)
        })
        if (record === undefined) {
          await maintenance.trackCrashNative?.(identity, false)
          this.restoredWithoutInput.add(local)
          return messageId
        }
        if (!await child.ctx.sessions.flush(child.session)) throw new Error('Native child input did not flush')
        signal.throwIfAborted()
        options.signal.throwIfAborted()
        this.assertAdmitting(parent)
        this.assertLiveParent(parent, childId)
        if (local.closing !== undefined) throw new SubagentError(`subagent "${childId}" is closing`, 'ACTIVATION_CLOSING')
        parent.session.append('subagent/activation', record)
        parentOffset = parent.session.seq
        if (!await parent.ctx.sessions.flush(parent.session)) throw new Error('Native child receipt did not flush')
      } catch (error: unknown) {
        try {
          if (input !== undefined) {
            child.inbox.remove(input.id)
            if (!await child.ctx.sessions.flush(child.session)) throw new Error('Native child input rollback did not flush')
          }
        } catch (cleanup: unknown) {
          this.unresolvedNative.set(childId, identity.rootId)
          throw new AggregateError([error, cleanup], 'Native child input rollback is unconfirmed')
        }
        try { await maintenance.trackCrashNative?.(identity, false) }
        catch (cleanup: unknown) {
          this.unresolvedNative.set(childId, identity.rootId)
          throw new AggregateError([error, cleanup], 'Native child crash index rollback is unconfirmed')
        }
        throw error
      }
      this.idleNativeRecords.delete(local)
      this.nativeRecords.set(local, record)
      this.parentOffsets.set(local, parentOffset)
      if (input?.source.kind === 'user' && 'rpcId' in input.source) {
        try { this.host.continuity?.acceptedHumanPrompt?.(parent, child) }
        catch (error: unknown) { this.ctx.logger.warn(`Cannot bind accepted human follow-up for ${childId}: ${errorChain(error)}`) }
      }
      return messageId
    })
  }

  private nativePermissions(child: Agent, admission: SubagentAdmissionRequest): NativePermissions | undefined {
    const tools = child.ctx.get('tools')
    if (tools === undefined) throw new Error('Native child tool authority is unavailable')
    const definitions = tools.getAll(child)
    const names = definitions.map(tool => tool.name)
    const authority = this.ctx.get('subagentAdmissionPolicy')?.nativeCapability?.(admission)
    if (authority === undefined || names.includes('run_code')) return
    const allowed = names.filter(name => name !== 'structured_output').sort()
    const executable = allowed.some(name => ['bash', 'terminal_open', 'run_code'].includes(name))
    const sandbox = executable ? child.ctx.get('sandboxPolicy')?.resolve({ session: child.session }).mode : 'none'
    if (sandbox === undefined) return
    const presetDigest = createHash('sha256').update(JSON.stringify({ preset: admission.preset, schemas: definitions.map(definition => projectToolSchema(definition, false)) })).digest('hex')
    return { allowed, denied: [], ...authority, sandbox, executable, presetDigest }
  }

  private nativeRecoveryFilter(record: AcceptedNativeActivation, child: Agent): { allow: string[]; deny: string[] } | undefined {
    const bound = record.composition.permissions
    const tools = child.ctx.get('tools')
    if (bound === undefined || tools === undefined || tools.getAll(child).some(tool => tool.name === 'run_code')) return
    if (bound.allowed.includes('run_code') || bound.denied.includes('run_code') || bound.denied.includes('structured_output')) return
    return { allow: bound.allowed.filter(name => name !== 'structured_output'), deny: [...bound.denied] }
  }

  private nativeProofRecord(local: LocalActivation): AcceptedNativeActivation | undefined {
    return this.nativeRecords.get(local) ?? this.idleNativeRecords.get(local)
  }

  private isIdleRestoration(local: LocalActivation): boolean {
    const child = local.handle.agent
    return local.finalTurn === undefined && child.status === 'idle' && !child.maintenanceActive
      && child.inbox.nextStep.length === 0 && child.inbox.nextTurn.length === 0
  }

  private canReopenNative(local: LocalActivation): boolean {
    const record = this.nativeRecords.get(local) ?? (this.isIdleRestoration(local) ? this.idleNativeRecords.get(local) : undefined)
    if (record === undefined || this.nativeRecoveryFilter(record, local.handle.agent) === undefined) return false
    return this.nativeRecoveryAdmission(record, local.parent) !== undefined
  }

  private nativeRecoveryAdmission(record: AcceptedNativeActivation, parent: Agent): SubagentAdmissionRequest | undefined {
    const { permissions, descriptor, preset, depth } = record.composition
    if (descriptor.mode !== 'continuable' || permissions === undefined) return
    const admission: SubagentAdmissionRequest = { parent, childId: record.childId, preset, label: descriptor.label, depth, source: 'remote', resuming: true }
    const current = this.ctx.get('subagentAdmissionPolicy')?.nativeCapability?.(admission)
    if (current?.role === permissions.role && current.access === permissions.access) return admission
  }

  /** Match a child-owned activation with its parent receipt and exact opening input. */
  private nativeActivationFor(header: SessionHeader, inherited: number, own: readonly SessionEvent[], parent: Agent):
  { record: AcceptedNativeActivation; settled: boolean } | undefined {
    const { id: childId, parentSession, delegationDepth } = header
    if (parentSession !== parent.id) return
    const rootId = this.ctx.agents.rootOf(parent).id
    const events = parent.session.ownEvents()
    const descriptor = foldSubagentDescriptor(own)
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'subagent/activation' || event.data.phase !== 'accepted' || event.data.childId !== childId) continue
      const record = event.data
      if (record.parentId !== parent.id || record.rootId !== rootId || record.composition.depth !== delegationDepth
        || record.composition.inheritedEventCount !== inherited || !isDeepStrictEqual(descriptor, record.composition.descriptor)) return
      const childIndex = own.findLastIndex(row => row.type === 'subagent/activation' && row.data.activationId === record.activationId)
      const childRecord = own[childIndex]
      if (childRecord?.type !== 'subagent/activation' || !isDeepStrictEqual(childRecord.data, record)) return
      const terminal = hasNativeTerminal(own, record)
      const received = events.some(row => row.type === 'subagent/activation-received' && matchesNativeIdentity(row.data, record))
      if (received && !terminal) return
      // Failed admission can leave an accepted append in either log. Its removed input cannot be reopened.
      if (!hasNativeOpening(own, childIndex + 1, record.execution.openingMessageId, terminal)) continue
      // An unpaired opening may still be queued after a crash during admission.
      if (own.some((row, i) => i > childIndex && row.type === 'subagent/activation' && row.data.phase === 'accepted'
        && row.data.childId === childId && hasNativeOpening(own, i + 1, row.data.execution.openingMessageId, false))) return
      return { record, settled: received }
    }
  }

  private async reopenNative(childId: SessionId, parentId: SessionId): Promise<Agent | undefined> {
    const parent = this.ctx.agents.get(parentId)
    if (parent === undefined) return
    return await this.locks.run(childId, async () => {
      const already = this.resident.get(childId)
      if (already !== undefined) return already.parent === parent ? activationAgent(already) : undefined
      const reader = await this.requirePersistence().open(childId, 'read')
      let verified: ReturnType<SubagentManager['nativeActivationFor']>
      try {
        const { events } = await reader.read()
        verified = this.nativeActivationFor(reader.header, reader.inheritedEventCount, events.slice(reader.inheritedEventCount), parent)
      } finally { await reader.close() }
      if (verified === undefined) return
      const { record, settled } = verified
      const { descriptor, preset } = record.composition
      const admission = this.nativeRecoveryAdmission(record, parent)
      if (descriptor.mode !== 'continuable' || admission === undefined) return
      const batch = settled ? undefined : this.batches.restore(parent.session, childId, record.activationId)
      const signal = new AbortController().signal
      const activation = requireLocalActivation(await this.materialize({
        kind: 'local', childId, provider: descriptor.provider, parent, signal, delivery: 'parent',
        admission,
        composition: { agentPreset: preset, persona: descriptor.persona },
        agentOptions: {
          ...(descriptor.agentProvider === undefined ? {} : { provider: descriptor.agentProvider }),
          ...(descriptor.agentModel === undefined ? {} : { model: descriptor.agentModel }),
          ...(descriptor.agentReasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(descriptor.agentReasoningEffort) }),
        },
        ...(settled ? {} : { outputSchema: record.output.schema, outputStart: record.execution.outputStart }),
        recoveryRecord: record,
        ...(batch !== undefined && this.batches.isOpen(parent.session, batch) ? { batch } : {}),
      }))
      if (settled) {
        this.restoredWithoutInput.add(activation)
        this.idleNativeRecords.set(activation, record)
      } else this.nativeRecords.set(activation, record)
      return activation.handle.agent
    })
  }

  /** Restore and optionally retain a real parent chain under each node's admission lock. */
  private async restorePath(
    path: readonly TreeNode[], signal: AbortSignal, resumed: Activation[],
    retain?: (activation: Activation) => void, delivery: 'parent' | 'caller' = 'parent',
  ): Promise<Agent> {
    let parent: Agent | undefined
    for (const node of path) {
      while (true) {
        const owner = parent
        const outcome = await this.locks.run(node.id, async () => {
          signal.throwIfAborted()
          const current = this.resident.get(node.id)
          if (current?.closing !== undefined) return { kind: 'closing' as const, done: current.closing }
          let live = this.ctx.agents.get(node.id)
          let activation = current
          if (live === undefined) {
            if (owner === undefined) throw new SubagentError(`root "${node.id}" is not live; open the main conversation first`, 'ROOT_NOT_LIVE')
            const descriptor = node.descriptor
            if (descriptor === undefined) throw new SubagentError(`ancestor "${node.id}" is not continuable`, 'NOT_RESUMABLE')
            const releaseHold = this.holdOwnership(owner, node.id)
            try {
              const local = requireLocalActivation(await this.materialize({
                kind: 'local', childId: node.id, provider: descriptor.provider, parent: owner, signal, delivery,
                admission: { parent: owner, childId: node.id, preset: node.preset, label: node.label,
                  depth: node.depth, source: 'remote', resuming: true },
                composition: { agentPreset: node.preset, persona: descriptor.persona, toolFilter: descriptor.toolFilter },
                agentOptions: {
                  ...(descriptor.agentProvider === undefined ? {} : { provider: descriptor.agentProvider }),
                  ...(descriptor.agentModel === undefined ? {} : { model: descriptor.agentModel }),
                  ...(descriptor.agentReasoningEffort === undefined ? {} : { reasoningEffort: descriptor.agentReasoningEffort }),
                },
              }))
              activation = local
              resumed.push(activation)
              live = local.handle.agent
              this.restoredWithoutInput.add(local)
              if (this.maintenance !== undefined) {
                const prior = this.nativeActivationFor(live.session.header, live.session.inheritedEventCount, live.session.ownEvents(), owner)
                if (prior?.settled === true && prior.record.composition.permissions !== undefined
                  && prior.record.composition.preset === node.preset) this.idleNativeRecords.set(local, prior.record)
              }
            } catch (error: unknown) { releaseHold(); throw error }
          }
          this.assertAdmitting(live)
          if ((live.session.header.origin === 'subagent' ? live.session.header.parentSession : undefined) !== node.parentId) {
            throw new SubagentError('subagent lineage changed during restoration', 'UNAUTHORIZED')
          }
          if (activation !== undefined) retain?.(activation)
          return { kind: 'live' as const, agent: live }
        })
        if (outcome.kind === 'closing') {
          await outcome.done.catch(() => { /* Closing failure does not change the durable parent chain. */ })
          continue
        }
        parent = outcome.agent
        break
      }
    }
    if (parent === undefined) throw new SubagentError('tree root is unavailable', 'ROOT_NOT_LIVE')
    return parent
  }

  /** Roll back only unshared restoration work; retained or accepted work keeps its own lifetime. */
  private async rollbackRestorations(resumed: readonly Activation[]): Promise<void> {
    await Promise.allSettled([...resumed].reverse().map((activation) => {
      const child = activationAgent(activation)
      if (this.liveHolds.has(activation) || activation.ownedChildren.size > 0 || child?.status === 'running'
        || (child !== undefined && (child.inbox.nextStep.length > 0 || child.inbox.nextTurn.length > 0))) {
        this.announce(activation)
        return Promise.resolve()
      }
      return this.dispose(activation)
    }))
  }

  /** Discard queued reminders carried over from a Host that could still mint them. */
  private observeHumanTurns(activation: LocalActivation): void {
    const child = activation.handle.agent
    child.ctx.on('agent/pre-step', async ({ agent }, next) => {
      const decision = await next()
      if (agent !== child || decision.kind !== 'enter' || !decision.messages.some(isLegacySummaryReminder)) return decision
      return { ...decision, messages: decision.messages.filter(message => !isLegacySummaryReminder(message)) }
    })
  }

  /** Refuse image content for a child whose fixed model accepts text only. */
  private async assertImageCapable(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<void> {
    const selected = agent.model.current()
    if (selected === undefined) return
    const { provider, model } = selected
    const llm = this.ctx.get('llm')
    /* v8 ignore next -- without an LLM registry, delivery defers to projection. */
    if (llm === undefined) return
    const info = await llm.resolveModelInfo(provider, model, signal)
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      throw new SubagentError(
        `Model "${model}" does not support image input.`,
        'MODEL_DOES_NOT_SUPPORT_IMAGES',
      )
    }
  }

  /** Resolve the persistence service continuable children require, or fail loud. */
  private requirePersistence(): SessionPersistence {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new SubagentError(
        'continuable subagents require session persistence (load a dsh-session-persistence backend)',
        'PERSISTENCE_UNAVAILABLE',
      )
    }
    return persistence
  }

  /** Resolve the Session query service used for cold child observations. */
  private requireSessionQuery(): SessionQueryEngine {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) {
      throw new SubagentError(
        'continuable subagents require session query (load @deepseek-ai/dsh-session-query)',
        'CONTINUATION_UNAVAILABLE',
      )
    }
    return query
  }
}

export default SubagentManager

/** Only the child's own selections change its saved preset. */
function hasIndependentPresetSelection(events: readonly SessionEvent[]): boolean {
  return events.some(event => event.type === 'agent-preset/selected')
}
