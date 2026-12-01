/** Required parent-log records for static delegation batches. */
import type { FrozenResultWorkload } from './result-workload.ts'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionLogOffset, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'

/** An assistant step is unique within its parent's own log. */
export interface BatchIdentity {
  readonly version: 1
  readonly batchId: string
  readonly parentId: SessionId
  readonly rootId: SessionId
  readonly assistantSeq: SessionSeq
}

/** A slot can start at most one activation within the original plan. */
export type BatchSlot = BatchIdentity & { readonly slot: ToolCallId }

/** An attempted start, including its proposed local or external child identity. */
export type BatchAttempt = BatchSlot & { readonly activationId: string; readonly childId: SessionId }

/** Slot outcomes distinguish confirmed settlement from startup failures. Timed-out is historical. */
export type BatchOutcome = 'completed' | 'failed' | 'cancelled' | 'start-failed' | 'skipped' | 'timed-out' | 'unconfirmed'

/**
 * Normalize an explicit worker result status.
 * @param status - reported status, with omission indicating completion.
 * @returns the terminal outcome, or undefined for a nonterminal status.
 */
export function reportedOutcome(status: string | undefined): 'completed' | 'failed' | 'cancelled' | undefined {
  if (status === undefined || ['completed', 'done', 'success', 'settled'].includes(status)) return 'completed'
  if (status === 'failed' || status === 'error') return 'failed'
  if (['cancelled', 'canceled', 'aborted', 'stopped', 'interrupted'].includes(status)) return 'cancelled'
}

/** Settlement output is bounded; omission with outputOmitted points to the child's record. */
export interface BatchResult extends Partial<FrozenResultWorkload> {
  readonly outcome: BatchOutcome
  readonly text?: string
  readonly outputOmitted?: true
}

/** States persisted for a fixed slot. Reserved slots carry no attempted identity. */
export type BatchMemberRecord = BatchSlot & (
  | { readonly state: 'reserved' }
  | (Pick<BatchAttempt, 'activationId' | 'childId'> & { readonly state: 'starting' | 'started' })
  | { readonly state: 'skipped' | 'start-failed' | 'unconfirmed'; readonly activationId?: string; readonly childId?: SessionId }
)

/** A candidate carries an explicit report until settlement. Historical records also include late, timed-out, and cardHandedOff. */
export type BatchResultRecord = BatchSlot & (
  | {
    readonly state: 'candidate'
    readonly activationId: string
    readonly messageId: MessageId
    readonly effectId?: string
    readonly reportedAt: SessionLogOffset
    readonly resultStatus?: string
    readonly content: Omit<BatchResult, 'outcome'>
  }
  | { readonly state: 'withdrawn'; readonly activationId: string }
  | { readonly state: 'terminal'; readonly activationId: string; readonly result: BatchResult; readonly cardHandedOff?: true }
  | { readonly state: 'late'; readonly activationId: string; readonly result: BatchResult }
  | { readonly state: 'timed-out' }
)

/** Ready closes the batch and freezes its completion or progress notice. Received acknowledges inbox admission. */
export type BatchDeliveryRecord = BatchIdentity & {
  readonly recipient: SessionId
  readonly messageId: MessageId
  readonly digest: string
} & ({ readonly state: 'ready'; readonly message: UserMessage } | { readonly state: 'received' })

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Fix the entire ordered static plan and its absolute deadline before any dispatch. */
    'subagent/batch-open': BatchIdentity & { readonly slots: readonly ToolCallId[]; readonly openedAt: number; readonly deadlineAt: number }
    /** Record reservation, dispatch ownership or a classified startup failure. */
    'subagent/batch-member': BatchMemberRecord
    /** No further slots may join this batch. */
    'subagent/batch-sealed': BatchIdentity & { readonly slots: readonly ToolCallId[] }
    /** Record an explicit report, terminal settlement, deadline, or late result. */
    'subagent/batch-result': BatchResultRecord
    /** Freeze or acknowledge the one parent input. */
    'subagent/batch-delivery': BatchDeliveryRecord
  }
}
