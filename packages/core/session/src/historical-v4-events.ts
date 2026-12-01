/** V4 conversation constraint payloads retained for historical decoding. */
import type { SessionId } from './types.ts'

/** Local conversation route locks and the required provider-lock choice. */
export interface ConversationConstraintPolicy {
  readonly lockProvider: boolean
  readonly allowModelChangeWithinProvider?: boolean
  readonly lockModel: boolean
  readonly allowDifferentSummaryModel: boolean
}

/** Frozen route identity for one affected Session. */
export interface ConversationConstraintAnchor {
  readonly sessionId: SessionId
  readonly selectionRevision: number
  readonly sourceId: string
  readonly modelId: string
  /** Model pinned by the provider axis when the user disallows changing it. */
  readonly impliedModelId?: string
}

/** Required-on-read state from one successful lock edit. */
export interface ConversationConstraintRecord {
  readonly local: ConversationConstraintPolicy
  readonly anchorsByAxis: readonly ConversationConstraintAnchor[]
  /** A new native child's own immutable anchors for extant ancestor lock records. */
  readonly inheritedAnchors?: readonly (ConversationConstraintAnchor & { readonly ownerId: SessionId; readonly ownerLockSeq: number })[]
  readonly updatedAt: number
  readonly requestId: string
  readonly intentDigest: string
}
