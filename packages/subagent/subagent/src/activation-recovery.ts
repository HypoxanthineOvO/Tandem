/** Durable ownership and output for one native child activation. */
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionLogOffset, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { SubagentDescriptorData } from './descriptor.ts'
import type { SubagentResult } from './types.ts'

/** Native creation identity, recorded in both own Session logs before execution. */
export interface NativeActivationIdentity {
  readonly version: 1
  readonly activationId: string
  readonly rootId: SessionId
  readonly parentId: SessionId
  readonly childId: SessionId
}

/** Versioned native activation records; the parent reservation alone never permits restoration. */
export type NativeActivationRecord = NativeActivationIdentity & (
  | { readonly phase: 'reserved' }
  | {
    readonly phase: 'accepted'
    readonly composition: {
      readonly descriptor: SubagentDescriptorData
      readonly cwd: string
      readonly inheritedEventCount: number
      readonly depth: number
      readonly preset?: string
      readonly permissions?: {
        readonly role: 'worker' | 'manager'
        readonly sandbox: 'none' | 'read-only' | 'workspace-write' | 'danger-full-access'
        readonly executable: boolean
        readonly access: 'read' | 'write'
        readonly allowed: readonly string[]
        readonly denied: readonly string[]
        readonly presetDigest: string
      }
    }
    readonly execution: {
      readonly openingMessageId: MessageId
      readonly outputStart: SessionLogOffset
    }
    readonly output: {
      readonly delivery: 'parent'
      readonly schema?: ObjectJsonSchema
    }
  }
)

import type { FrozenResultWorkload } from './result-workload.ts'

/** Terminal child output, including the exact signed message for idempotent parent delivery. */
export interface NativeActivationSettlement extends NativeActivationIdentity {
  readonly result: SubagentResult
  readonly message?: UserMessage
  readonly batchWorkload?: FrozenResultWorkload
  readonly suppressSettlement?: boolean
  readonly finalTurnStart?: SessionSeq
  readonly finalParentOffset?: SessionLogOffset
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Records the parent reservation or the matching accepted native activation. */
    'subagent/activation': NativeActivationRecord
    /** Records terminal native output and the exact signed parent message, when delivered. */
    'subagent/activation-settlement': NativeActivationSettlement
    /** Records the parent receipt for the exact native activation and optional inbox message. */
    'subagent/activation-received': NativeActivationIdentity & { readonly messageId?: MessageId }
  }
}
