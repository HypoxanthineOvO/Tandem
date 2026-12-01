/**
 * Client-safe recursive catalog rows and browser continuation requests,
 * receipts, and failures.
 *
 * @module @deepseek-ai/dsh-subagent/control-types
 */

import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import type { PromptContentPart } from '@deepseek-ai/dsh-attachment/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { KnownSubagentCatalogFields } from './projection-types.ts'
// Type-only: the Workspace registry's archive-admission family map this runtime merges `subagent` into.
import type {} from '@deepseek-ai/dsh-workspace/types'

/**
 * Client-minted identity of one browser prompt, persisted on the exact accepted
 * message. It carries the Session Controller's `session-request-id` brand so a
 * subagent prompt and an ordinary Session prompt share one identity
 * vocabulary; that package depends on this one, so the brand is spelled here
 * rather than imported.
 */
export type SubagentPromptRequestId = Branded<'session-request-id'>

/** Shared child fields for recursive catalog listing. */
export type SubagentCatalogRow =
  & {
    /** The durable child session id, stable across Activations. */
    readonly id: SessionId
    /**
     * Whether recursive catalog listing observed a resident Session. This
     * does not encode a durable outcome or guarantee continuation delivery.
     */
    readonly activity: 'running' | 'inactive'
  }
  & KnownSubagentCatalogFields

/**
 * One recursive catalog row. Traversal may also return diagnostics for
 * unknown catalog modes or unreadable child catalogs.
 */
export type SubagentListEntry =
  | SubagentCatalogRow & {
    readonly kind: 'child'
    /** Whether the child catalog contains a direct child. */
    readonly hasChildren: boolean
  }
  | {
    readonly kind: 'diagnostic'
    /** The candidate's session id. */
    readonly id: SessionId
    /**
     * `corrupt` means the child catalog read found invalid or conflicting
     * Session data; `unavailable` means it could not be read. Either failure
     * stops that branch. `unsupported` means the parent catalog records an
     * unknown child mode; its readable catalog is still traversed.
     */
    readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
  }

/** Durable parent/child browsing address; unknown mode is resolved when child history is read. */
export type SubagentAddress =
  & {
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
  }
  & (
    | { readonly mode: 'one-shot' }
    | { readonly mode: 'continuable' }
    | { readonly mode: 'unknown' }
  )

/** Optional correlation on a model-authored tree message; old messages omit it. */
export interface SubagentMessageMetadata {
  readonly kind?: 'message' | 'question' | 'answer' | 'report' | 'result'
  readonly replyTo?: MessageId
  readonly reportKind?: string
  readonly resultStatus?: string
  /** Stable caller effect; tools use the persisted tool-call identity. */
  readonly effectId?: string
}

/** An unambiguous target or explicit name-resolution failure. */
export type SubagentTargetResolution =
  | { readonly kind: 'resolved'; readonly id: SessionId }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly { readonly id: SessionId; readonly path: readonly string[] }[] }
  | { readonly kind: 'not-found' | 'outside-tree' | 'not-continuable'; readonly target: string }

/** One Agent inbox destination, as the prompt request selects it. */
export type SubagentDelivery = 'queue' | 'steer'

/** One human message addressed to a continuable subagent. */
export interface SubagentPromptRequest {
  /** Identity persisted on the accepted message, minted before the call. */
  readonly requestId: SubagentPromptRequestId
  readonly childSessionId: SessionId
  readonly parentSessionId?: SessionId
  /** Whether this message queues a later turn or targets the nearest step. */
  readonly delivery: SubagentDelivery
  /**
   * Browser prompt parts delivered as the child's user message. The Host
   * admits and persists image parts before delivery, so the wire never
   * carries a durable attachment reference the caller could fabricate.
   */
  readonly content: readonly PromptContentPart[]
  /** Optional browser zone sampled for this exact human prompt. */
  readonly clientTimeZone?: string
}

/** Inbox identity returned once the continuation accepts one human message. */
export interface SubagentPromptReceipt {
  readonly messageId: MessageId
}

/** Cancellation acknowledgement, or an inactive direct-child result. */
export type SubagentInterruptReceipt =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: 'not-running' }

/** Complete human-selected model choice for a continuable child. */
export interface SubagentSelectModelRequest {
  readonly childSessionId: SessionId
  readonly provider: string
  readonly model: string
  /** Omission clears an explicit effort and uses the selected model's default. */
  readonly reasoningEffort?: string
}

/** Choice returned after the child's persistence barrier confirms it. */
export interface SubagentSelectModelReceipt {
  readonly selected: ModelSelection
}

/**
 * Subagent activity reported to Workspace archive admission.
 */
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    /** A subagent session delegated from this session (at any depth) is inside a turn. */
    subagent: true
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A browser-supplied zone is neither UTC nor a canonical IANA name. */
    'subagent/invalid-time-zone': { readonly value: string }
    /** The addressed child cannot take a continuation. */
    'subagent/not-resumable': { readonly childSessionId: SessionId }
    /** The supplied address or live subagent-tree identity could not be verified. */
    'subagent/unauthorized': { readonly childSessionId: SessionId }
    /** Proposal resolution needs an interactive owner of its ledger. */
    'subagent/continuity-interaction-required': Record<never, never>
    /** Image admission or model image-capability refusal. */
    'subagent/attachment-invalid': { readonly reason: string }
    /** The child exists but its inbox cannot admit the message now. */
    'subagent/delivery-unavailable': { readonly childSessionId: SessionId }
    /** The requested route or effort is unavailable; the previous choice is unchanged. */
    'subagent/model-unavailable': { readonly childSessionId: SessionId }
    /** The child cannot accept a model selection now. */
    'subagent/model-selection-unavailable': { readonly childSessionId: SessionId }
    /** Selection may have changed; reload child state before deciding whether to retry. */
    'subagent/model-selection-unconfirmed': { readonly childSessionId: SessionId }
  }
}
