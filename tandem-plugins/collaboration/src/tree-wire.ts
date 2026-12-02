/** Scoped, versioned collaboration reads. Summary and detail carry the same optional Host workload sample and labels. */
import type { CollabNode, CollabQuestion, CollabSnapshot } from './collab-snapshot.ts'

export type TreeReadState = 'ready' | 'indexing' | 'stale'
export interface TreeVersion { epoch: string; revision: number }
export interface TreeCounts { total: number; running: number; pendingDecisions: number }
export interface CollabParent {
  parentId: string
  parentRevision: number
  knownChildCount: number
  childCount?: number
  hasChildren: boolean | 'unknown'
  hasMore: boolean
  nextCursor?: string
}
export interface CollabFirst extends TreeVersion {
  at: number
  rootId: string
  currentSessionId: string
  nodes: Readonly<Record<string, CollabNode>>
  source: 'index' | 'live'
  partial: boolean
  state: TreeReadState
  /** Applicable only to a stale, authorized first layer. */
  refreshState?: 'refreshing' | 'failed'
  counts: TreeCounts
  questionRevision: number
  children: readonly CollabParent[]
  inspection?: CollabSnapshot['inspection']
}
export interface CollabTarget { viewerSessionId: string; rootId: string }
export interface CollabChildrenInput extends CollabTarget {
  parentId: string
  epoch: string
  parentRevision?: number
  cursor?: string
  limit?: number
  /** Required for a followed root cursor, which binds both first and parent revisions. Omitted for ordinary parent reads. */
  firstRevision?: number
}
export interface CollabChildren extends TreeVersion, CollabParent {
  rootId: string
  nodes: Readonly<Record<string, CollabNode>>
  children: readonly CollabParent[]
  partial: boolean
  state: TreeReadState
}
export interface CollabDetailInput extends CollabTarget { nodeId: string }
export interface CollabDetail extends TreeVersion { rootId: string; detailRevision: number; node: CollabNode }
export interface CollabTreeBadge extends TreeVersion { total: number; running: number; decisions: number; partial: boolean; state: TreeReadState; /** Descendants whose last known state is failed. */ failed?: number }
export interface CollabQuestions extends TreeVersion { rootId: string; questions: readonly CollabQuestion[]; partial: boolean }

export type TreeReadCode = 'collab-invalid-request' | 'collab-not-found' | 'collab-forbidden' | 'stale-epoch' | 'stale-parent' | 'collab-read-failed' | 'collab-cancelled' | 'collab-timeout'
const publicErrors: Record<TreeReadCode, [message: string, retryable: boolean]> = {
  'collab-invalid-request': ['The collaboration request is invalid.', false],
  'collab-not-found': ['The collaboration session could not be found.', false],
  'collab-forbidden': ['This collaboration resource is outside the authorized tree.', false],
  'stale-epoch': ['The collaboration index changed. Reload the first layer.', true],
  'stale-parent': ['This child page changed. Reload its first page.', true],
  'collab-read-failed': ['The collaboration resource could not be read.', true],
  'collab-cancelled': ['The collaboration read was cancelled.', true],
  'collab-timeout': ['The collaboration read exceeded its Host deadline.', true],
}

/** Public read error; causes remain on the Host. */
export class CollabReadError extends Error {
  readonly retryable: boolean
  constructor(readonly code: TreeReadCode, options?: ErrorOptions) {
    super(publicErrors[code][0], options)
    this.retryable = publicErrors[code][1]
  }
}
