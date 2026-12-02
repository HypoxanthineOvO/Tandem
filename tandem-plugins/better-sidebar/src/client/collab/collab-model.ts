/**
 * Snapshot → tree, as pure functions (no React, no locale): unit-testable and
 * shared by the panel, the drawer and the badge.
 *
 * - Strict parent/child order; within one level active nodes first
 *   (等你 → 问上级 → 运行中 → 等子任务 → 排队 → 空闲 → 失败 → 完成 → 已取消),
 *   ties keep the snapshot's stable order (start time, then id).
 * - `done` / `cancelled` leaves fold into one row per parent
 *   (`fold:<parentId>`); never the current session, never a node with active
 *   descendants (a parent with live work is never hidden as a whole branch).
 *   `idle` and `error` never fold.
 * - Dependencies are text: unmet deps that are exactly the siblings right
 *   above → "等上面 N 个", otherwise their names.
 * - A worker reported as `waiting-user` is shown as `asking-parent`.
 */
import { displayTaskLabel } from '../display-label.ts'
import {
  canAskUser,
  type CollabHealth,
  type CollabNode,
  type CollabNodeState,
  type CollabQuestion,
  type CollabSnapshot,
} from './collab-snapshot.ts'

/** Unmet dependency description, localized by the view. */
export type CollabDependency =
  | { kind: 'above'; count: number }
  | { kind: 'names'; names: string[] }

export interface CollabAgentItem {
  kind: 'agent'
  node: CollabNode
  depth: number
  children: CollabItem[]
  dependency?: CollabDependency
  /** Running nodes in the subtree (self excluded). */
  runningDescendants: number
  /** Active (non-settled, non-idle) nodes in the subtree (self excluded). */
  activeDescendants: number
  /** Direct children currently asking this node. */
  askingChildren: number
}

export interface CollabFoldItem {
  kind: 'fold'
  /** `fold:<parentId>`; expansion is keyed by it. */
  id: string
  parentId: string
  depth: number
  expanded: boolean
  doneCount: number
  cancelledCount: number
  memberIds: string[]
  previews: string[]
}

export type CollabItem = CollabAgentItem | CollabFoldItem

const RANK: Record<CollabNodeState, number> = {
  'waiting-user': 0, 'asking-parent': 1, running: 2, 'waiting-children': 3, queued: 4, unknown: 5, idle: 5, error: 6, done: 7, cancelled: 8,
}

export const ACTIVE_STATES: ReadonlySet<CollabNodeState> = new Set(['running', 'waiting-children', 'waiting-user', 'asking-parent', 'queued'])
export const SETTLED_STATES: ReadonlySet<CollabNodeState> = new Set(['done', 'error', 'cancelled'])

/** Question rule fallback: a non-Main/Manager `waiting-user` reads as `asking-parent`. */
export function normalizeNode(node: CollabNode): CollabNode {
  return { ...node, label: displayTaskLabel(node.label),
    ...(node.state === 'waiting-user' && !canAskUser(node) ? { state: 'asking-parent' as const } : {}),
    ...(node.health?.state === 'recovering' ? { health: undefined } : {}) }
}

export function foldId(parentId: string): string { return `fold:${parentId}` }

/** Children by parent id, in a STABLE base order (start time, then id). */
export function childrenIndex(snapshot: CollabSnapshot): Map<string, CollabNode[]> {
  const map = new Map<string, CollabNode[]>()
  for (const node of Object.values(snapshot.nodes)) {
    if (node.parentId === undefined || node.id === snapshot.rootId) continue
    const list = map.get(node.parentId)
    if (list) list.push(node)
    else map.set(node.parentId, [node])
  }
  for (const list of map.values()) list.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return map
}

function dependencyOf(node: CollabNode, ordered: readonly CollabNode[], nodes: CollabSnapshot['nodes']): CollabDependency | undefined {
  const pending = (node.dependsOn ?? []).filter((id) => {
    const dep = nodes[id]
    return dep !== undefined && dep.state !== 'done'
  })
  if (pending.length === 0) return undefined
  const index = ordered.indexOf(node)
  const above = ordered.slice(Math.max(0, index - pending.length), index).map(item => item.id)
  if (above.length === pending.length && pending.every(id => above.includes(id))) return { kind: 'above', count: pending.length }
  return { kind: 'names', names: pending.map(id => nodes[id]?.label ?? id) }
}

export interface BuildOptions {
  /** Fold groups the reader opened ({@link foldId}). */
  expandedFolds: ReadonlySet<string>
  /** Auto-fold on (default true). */
  folded?: boolean
}

/** Build the tree under `snapshot.rootId` (undefined when the root is missing). */
export function buildCollabTree(snapshot: CollabSnapshot, options: BuildOptions): CollabAgentItem | undefined {
  const index = childrenIndex(snapshot)
  const root = snapshot.nodes[snapshot.rootId]
  if (!root) return undefined
  const folded = options.folded ?? true
  const visiting = new Set<string>()

  const build = (node: CollabNode, depth: number): CollabAgentItem => {
    visiting.add(node.id)
    // Array.prototype.sort is stable: equal ranks keep the base order.
    const ordered = (index.get(node.id) ?? []).filter(child => !visiting.has(child.id)).map(normalizeNode)
      .sort((a, b) => RANK[a.state] - RANK[b.state])
    const children: CollabItem[] = []
    const foldMembers: CollabNode[] = []
    let running = 0
    let active = 0
    const asking = ordered.filter(child => child.state === 'asking-parent').length
    const fid = foldId(node.id)
    const expanded = options.expandedFolds.has(fid)
    for (const child of ordered) {
      const item = build(child, depth + 1)
      running += item.runningDescendants + (child.state === 'running' ? 1 : 0)
      active += item.activeDescendants + (ACTIVE_STATES.has(child.state) ? 1 : 0)
      const dep = dependencyOf(child, ordered, snapshot.nodes)
      if (dep !== undefined) item.dependency = dep
      const foldable = folded
        && (child.state === 'done' || child.state === 'cancelled')
        && child.id !== snapshot.currentSessionId && child.current !== true
        && item.activeDescendants === 0
      if (foldable) {
        foldMembers.push(child)
        if (expanded) children.push(item)
      } else {
        children.push(item)
      }
    }
    if (foldMembers.length > 0) {
      children.push({
        kind: 'fold', id: fid, parentId: node.id, depth: depth + 1, expanded,
        doneCount: foldMembers.filter(member => member.state === 'done').length,
        cancelledCount: foldMembers.filter(member => member.state === 'cancelled').length,
        memberIds: foldMembers.map(member => member.id),
        previews: foldMembers.slice(0, 3).map(member => member.label),
      })
    }
    visiting.delete(node.id)
    return { kind: 'agent', node, depth, children, runningDescendants: running, activeDescendants: active, askingChildren: asking }
  }
  return build(normalizeNode(root), 0)
}

/** Flatten the visible rows (agent rows and fold rows) in display order. */
export function visibleItems(root: CollabAgentItem | undefined): CollabItem[] {
  const out: CollabItem[] = []
  const walk = (item: CollabItem): void => {
    out.push(item)
    if (item.kind === 'agent') for (const child of item.children) walk(child)
  }
  if (root) walk(root)
  return out
}

export function findItem(root: CollabItem | undefined, id: string | undefined): CollabAgentItem | undefined {
  if (!root || id === undefined || root.kind !== 'agent') return undefined
  if (root.node.id === id) return root
  for (const child of root.children) {
    const found = findItem(child, id)
    if (found) return found
  }
  return undefined
}

/** Question statuses that still want the user. */
const PENDING_QUESTION: ReadonlySet<CollabQuestion['status']> = new Set(['open', 'continued', 'partial'])

export function isPendingQuestion(question: CollabQuestion): boolean {
  return PENDING_QUESTION.has(question.status)
}

/** Pending questions, oldest first. */
export function openQuestions(snapshot: CollabSnapshot): CollabQuestion[] {
  return snapshot.questions.filter(isPendingQuestion).sort((a, b) => a.createdAt - b.createdAt)
}

/** One tool call's questions (answered together). */
export interface CollabQuestionBatch {
  /** `${sessionId}:${callId}` */
  key: string
  sessionId: string
  callId: string
  askerId: string
  originId?: string
  createdAt: number
  questions: CollabQuestion[]
  /** Any question still waiting for the user. */
  pending: boolean
}

/** Group questions by (sessionId, callId); pending batches first (oldest first), then settled (newest first). */
export function questionBatches(questions: readonly CollabQuestion[]): CollabQuestionBatch[] {
  const map = new Map<string, CollabQuestionBatch>()
  for (const question of questions) {
    const key = `${question.sessionId}:${question.callId}`
    let batch = map.get(key)
    if (!batch) {
      batch = {
        key, sessionId: question.sessionId, callId: question.callId, askerId: question.askerId,
        ...(question.originId === undefined ? {} : { originId: question.originId }),
        createdAt: question.createdAt, questions: [], pending: false,
      }
      map.set(key, batch)
    }
    batch.questions.push(question)
    batch.createdAt = Math.min(batch.createdAt, question.createdAt)
    if (isPendingQuestion(question)) batch.pending = true
  }
  const batches = [...map.values()]
  for (const batch of batches) batch.questions.sort((a, b) => a.createdAt - b.createdAt)
  const settledAt = (batch: CollabQuestionBatch): number => Math.max(...batch.questions.map(question => question.answer?.at ?? question.createdAt))
  return [
    ...batches.filter(batch => batch.pending).sort((a, b) => a.createdAt - b.createdAt),
    ...batches.filter(batch => !batch.pending).sort((a, b) => settledAt(b) - settledAt(a)),
  ]
}

/** Badge counts. `running` counts running nodes below the root. */
export function collabCounts(snapshot: CollabSnapshot): { running: number; total: number; decisions: number } {
  let running = 0
  let total = 0
  for (const node of Object.values(snapshot.nodes)) {
    if (node.id === snapshot.rootId) continue
    total += 1
    if (node.state === 'running') running += 1
  }
  return { running, total, decisions: openQuestions(snapshot).length }
}

/** The inspection one-liner's tallies (设计稿 6.2). Settled and idle nodes are not inspected. */
export interface HealthSummary {
  working: number
  waiting: number
  retrying: number
  network: number
  abnormal: number
  recovering: number
  /** Nodes currently executing (`state === 'running'`), independent of inspection coverage. */
  running: number
  /** Nodes waiting on children, parent, user or queue, independent of inspection coverage. */
  waitingActive: number
  /** Nodes in an active business state, independent of inspection coverage. */
  active: number
  /** Last inspection pass (absent = no inspection source). */
  at?: number
}

export function healthSummary(snapshot: CollabSnapshot): HealthSummary {
  const out: HealthSummary = { working: 0, waiting: 0, retrying: 0, network: 0, abnormal: 0, recovering: 0, running: 0, waitingActive: 0, active: 0 }
  for (const node of Object.values(snapshot.nodes)) {
    if (ACTIVE_STATES.has(node.state)) {
      out.active += 1
      if (node.state === 'running') out.running += 1
      else out.waitingActive += 1
    }
    const state: CollabHealth['state'] | undefined = node.health?.state
    if (state === undefined || state === 'recovering' || SETTLED_STATES.has(node.state) && !node.external?.cleanup) continue
    // An idle node is not inspected — unless the inspection itself flags it
    // (stalled with open responsibility, or restored and awaiting review).
    if (node.state === 'idle' && state !== 'abnormal') continue
    out[state] += 1
  }
  if (snapshot.inspection) out.at = snapshot.inspection.at
  return out
}

/** A snapshot older than this reads as possibly stale; covers poll failures and a stuck source alike. */
export const COLLAB_STALE_MS = 15_000

/** The snapshot's assembly time when it is too old, else undefined. */
export function snapshotStale(snapshot: CollabSnapshot | undefined, now: number): number | undefined {
  if (snapshot === undefined) return undefined
  return now - snapshot.at >= COLLAB_STALE_MS ? snapshot.at : undefined
}

/**
 * Whether the stop control is enabled: the capability (current session is
 * the DIRECT parent) AND the node still has something to stop.
 */
export function canStop(node: CollabNode): boolean {
  return node.capabilities.interrupt && node.parentId !== undefined
    && !SETTLED_STATES.has(node.state) && node.state !== 'idle'
}

/**
 * Terminal evidence the Host snapshot carries, in the classic Tasks model's
 * vocabulary (done → completed, error → failed, cancelled → cancelled).
 */
export function hostOutcomes(snapshot: CollabSnapshot | undefined): Readonly<Record<string, 'completed' | 'failed' | 'cancelled'>> | undefined {
  if (snapshot === undefined) return undefined
  const out: Record<string, 'completed' | 'failed' | 'cancelled'> = {}
  for (const node of Object.values(snapshot.nodes)) {
    if (node.state === 'done') out[node.id] = 'completed'
    else if (node.state === 'error') out[node.id] = 'failed'
    else if (node.state === 'cancelled') out[node.id] = 'cancelled'
  }
  return out
}
