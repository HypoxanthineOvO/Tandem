/** Execution-period records, capacity slots, child serialization, and local output capture.
 * @module @deepseek-ai/dsh-subagent/activation
 */

import { foldConsumedWorkForEvent } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, ConsumedWorkFoldState } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { AssistantOutputFold } from './assistant-output.ts'
import { epochStopReason } from './lifecycle.ts'
import type { ActivationObserver } from './lifecycle.ts'
import { SubagentError } from './error.ts'
import type { StructuredAttachment } from './structured.ts'
import type { SubagentActivity, SubagentResult, SubagentRun } from './types.ts'
import type { ExternalDescriptor } from './external-continuation.ts'
import type { BatchAttempt } from './batch-records.ts'

/** Process-local slots shared through uninterrupted continuable parent links. */
export class ActivationPool {
  private readonly slots = new Map<symbol, string | undefined>()

  get size(): number {
    return this.slots.size
  }

  /**
   * Reserve before reconstruction; release also tolerates unpublished rollback.
   * @param capacity - the maximum simultaneous activations in this pool.
   * @param group - additional group quota; omission checks only total capacity.
   * @returns an idempotent slot release.
   */
  reserve(capacity: number, group?: { readonly id: string; readonly max: number }): () => void {
    if (this.slots.size >= capacity) {
      throw new SubagentError(
        `subagent limit reached (active child limit: ${capacity}); wait for an existing child to finish `
        + 'or complete this work with the current agents',
        'ACTIVATION_LIMIT_REACHED',
      )
    }
    if (group !== undefined && [...this.slots.values()].filter(id => id === group.id).length >= group.max) {
      throw new SubagentError(
        `subagent group "${group.id}" limit reached (active child limit: ${group.max})`,
        'ACTIVATION_GROUP_LIMIT_REACHED',
      )
    }
    const slot = Symbol()
    this.slots.set(slot, group?.id)
    return () => { this.slots.delete(slot) }
  }
}

/**
 * One residency epoch for a local child or an external execution.
 * The manager owns admission, execution handles, and resource release.
 */
interface ActivationBase {
  /** Shared capacity for this Activation and all its managed descendants. */
  readonly pool: ActivationPool
  /** Return this epoch's slot after its handle has finished disposal. */
  readonly releaseSlot: () => void
  /** The durable child this Activation is an epoch of. */
  readonly childId: SessionId
  readonly path: string | undefined
  readonly parent: Agent
  readonly delivery: 'parent' | 'caller'
  /** A fresh static delegate or verified restoration of the same attempt. */
  readonly batch?: BatchAttempt
  readonly result: PromiseWithResolvers<SubagentResult>
  /** Published synchronously before teardown; subsequent callers share this transaction. */
  closing: Promise<void> | undefined
  /**
   * Exact live Agent ancestry observed when this Activation materialized.
   * Weak membership preserves host-scope identity across an intermediate
   * ancestor leaving the registry without retaining that ancestor's runtime.
   */
  readonly ancestry: WeakSet<Agent>
  /**
   * Session ids of the child Activations this one owns. Because one Session has
   * at most one live Activation, the id identifies the live child without
   * another runtime-incarnation reference. Non-empty blocks settlement.
   */
  readonly ownedChildren: Set<SessionId>
  /** The lifecycle observer that emits this epoch's start and terminal edges. */
  readonly observer: ActivationObserver
  /**
   * Whether any delivery to this child was ever accepted. A materialization
   * rolled back before its first acceptance is a child the caller was told does
   * not exist, so its teardown owes the parent no settlement account.
   */
  announced: boolean
}

/** Resources retained only for the selected execution kind. */
export type ActivationResource =
  | {
    readonly kind: 'local'
    readonly handle: AgentHandle
    readonly outputStart: SessionLogOffset
    readonly output: AssistantOutputFold
    work: ConsumedWorkFoldState | undefined
    outputFailure: { error: unknown } | undefined
    workFailure: { error: unknown } | undefined
    finalTurn?: { seq: SessionSeq; parentOffset: SessionLogOffset }
    readonly structured: StructuredAttachment | undefined
    /** Latest live failure not superseded by a later committed turn ending. */
    failureAt: SessionLogOffset | undefined
    /** Renewed when local settlement must recheck input or owned children. */
    poke: PromiseWithResolvers<void>
  }
  | {
    readonly kind: 'external'
    readonly run: SubagentRun
    descriptor?: ExternalDescriptor
    finishActivity?: () => SubagentActivity | undefined
    readonly controller: AbortController
  }

/** One managed execution period with its provider-specific resources. */
export type Activation = ActivationBase & ActivationResource

/** Local residency with input admission and Session-backed result capture. */
export type LocalActivation = Extract<Activation, { kind: 'local' }>

/**
 * Read the live Agent retained by local execution.
 * @param activation - the managed local or external execution.
 * @returns the local Agent, absent for an external run.
 */
export function activationAgent(activation: Activation): Agent | undefined {
  return activation.kind === 'local' ? activation.handle.agent : undefined
}

/**
 * Require local residency before accepting further input.
 * @param activation - execution targeted by message delivery.
 * @returns the local activation.
 * @throws when the external backend cannot accept another message.
 */
export function requireLocalActivation(activation: Activation): LocalActivation {
  switch (activation.kind) {
    case 'local': return activation
    case 'external':
      throw new SubagentError(`subagent "${activation.childId}" does not accept follow-up input`, 'NOT_CONTINUABLE')
    /* v8 ignore next 2 -- Both execution kinds are handled above. */
    default: return assertNever(activation)
  }
}

/**
 * Retain local failures whose turn ending could not be committed.
 * @param activation - exact local Agent and epoch receiving the scoped observers.
 * @param wake - notify its settlement watcher when failure changes readiness.
 */
export function observeLocalFailure(activation: LocalActivation, wake: () => void): void {
  const child = activation.handle.agent
  child.ctx.on('agent/error', ({ agent }) => {
    if (agent !== child) return
    activation.failureAt = child.session.seq
    wake()
  })
  child.ctx.on('session/event', (session, event) => {
    if (session === child.session && event.type === 'turn/end'
      && activation.failureAt !== undefined && event.seq >= activation.failureAt) {
      activation.failureAt = undefined
    }
  })
}

/**
 * Fold one committed child event into the result its epoch settles with.
 * `session/event` dispatch discards a listener exception, so each fold keeps
 * its first one and stops; {@link captureLocalResult} rethrows it.
 * @param activation - the resident local execution that owns the child.
 * @param event - the child Session event just committed.
 */
export function foldLocalResult(activation: LocalActivation, event: SessionEvent): void {
  if (activation.outputFailure === undefined) {
    try {
      activation.output.push(event)
    } catch (error: unknown) {
      activation.outputFailure = { error }
    }
  }
  if (activation.workFailure === undefined) {
    try {
      activation.work = foldConsumedWorkForEvent(activation.work, event)
    } catch (error: unknown) {
      activation.workFailure = { error }
    }
  }
}

/**
 * Capture local output and retain failures without a later committed turn ending.
 * @param activation - the settled local execution and any structured result.
 * @returns final output, stop reason, and committed structured value.
 * @throws the first error a fold of this epoch's events threw; the stop-reason
 *   fold is not consulted after a retained live failure.
 */
export function captureLocalResult(activation: LocalActivation): SubagentResult {
  if (activation.outputFailure !== undefined) throw activation.outputFailure.error
  if (activation.failureAt === undefined && activation.workFailure !== undefined) throw activation.workFailure.error
  const output = activation.output.collect() ?? []
  const stopReason = activation.failureAt === undefined ? epochStopReason(activation.work ?? { droppedUnrun: false }) : 'error'
  const structured = activation.structured
  if (structured !== undefined) {
    const captured = structured.captured()
    if (captured !== undefined) return { output, stopReason, structured: captured.value }
    if (stopReason === 'completed') return { output, stopReason: 'error' }
  }
  return { output, stopReason }
}

/** Serialize each durable child's delivery, release, and disposal. */
export class ChildLock {
  private tails = new Map<SessionId, Promise<unknown>>()

  /**
   * Run `operation` after every previously queued operation for `childId`.
   * @param childId - the durable child whose operations are linearized.
   * @param operation - the critical section to run in order.
   * @returns the operation's own settlement.
   */
  run<T>(childId: SessionId, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(childId) ?? Promise.resolve()
    const result = previous.then(operation, operation)
    // Absorb rejections in the chaining tail so one failed critical section
    // cannot reject an unrelated later caller.
    const tail = result.then(() => undefined, () => undefined)
    this.tails.set(childId, tail)
    void tail.then(() => {
      if (this.tails.get(childId) === tail) this.tails.delete(childId)
    })
    return result
  }
}
