/**
 * Lane layout of the Tasks graph: one column per delegation level, children stacked in their
 * level's column starting at their parent's row, and one curved edge per parent → child.
 * Idle leaf siblings (three or more) collapse into one expandable group; finished siblings arrive
 * already folded by `buildCollabTree`. Pure: positions depend only on the tree and the expanded groups.
 */
import type { CollabNodeState } from './collab-snapshot.ts'
import type { CollabAgentItem, CollabFoldItem } from './collab-model.ts'

export const LANE_COL_W = 184
export const LANE_COL_GAP = 28
export const LANE_NODE_H = 44
export const LANE_CHIP_H = 30
export const LANE_ROW_GAP = 8
export const LANE_HEAD_H = 26
/** Idle leaf siblings at or above this count are shown as one group until expanded. */
export const LANE_IDLE_GROUP_MIN = 3

export type LaneEntry =
  | { kind: 'agent'; id: string; item: CollabAgentItem; depth: number; x: number; y: number; h: number }
  | { kind: 'fold'; id: string; item: CollabFoldItem; depth: number; x: number; y: number; h: number }
  | { kind: 'idle-group'; id: string; parentId: string; members: readonly CollabAgentItem[]; depth: number; x: number; y: number; h: number }

export type LaneEdgeTone = 'active' | 'error' | 'ask' | 'neutral'
export interface LaneEdge { from: string; to: string; tone: LaneEdgeTone; path: string }
/** One neutral vertical line per parent, from its row to its last child's row; child elbows branch off it. */
export interface LaneTrunk { from: string; path: string }
export interface LaneLayout { entries: LaneEntry[]; edges: LaneEdge[]; trunks: LaneTrunk[]; columns: number[]; width: number; height: number }

/** @param state - child state. @returns the edge tone the child's state gives its incoming edge. */
export function edgeTone(state: CollabNodeState): LaneEdgeTone {
  switch (state) {
    case 'running': case 'waiting-children': return 'active'
    case 'error': return 'error'
    case 'waiting-user': case 'asking-parent': return 'ask'
    default: return 'neutral'
  }
}

/** @param id - parent node id. @returns the id of that parent's idle group. */
export function idleGroupId(id: string): string { return `idle:${id}` }

/**
 * @param root - the Main item from `buildCollabTree`.
 * @param expandedGroups - idle group ids the reader opened.
 * @param collapsedIds - nodes whose children are hidden.
 * @returns absolute positions, edges and per-level counts of direct entries.
 */
export function layoutLanes(root: CollabAgentItem, expandedGroups: ReadonlySet<string>, collapsedIds: ReadonlySet<string> = new Set()): LaneLayout {
  const entries: LaneEntry[] = [], edges: LaneEdge[] = [], trunks: LaneTrunk[] = []
  const lastChildY = new Map<string, number>()
  const nextY: number[] = [], columns: number[] = []
  const xOf = (depth: number) => depth * (LANE_COL_W + LANE_COL_GAP)
  const place = (depth: number, wantY: number, h: number, agents = 1): number => {
    const y = Math.max(nextY[depth] ?? LANE_HEAD_H, wantY)
    nextY[depth] = y + h + LANE_ROW_GAP
    columns[depth] = (columns[depth] ?? 0) + agents
    return y
  }
  const edge = (from: LaneEntry, to: LaneEntry, tone: LaneEdgeTone) => {
    const y1 = from.y + from.h / 2, x2 = to.x, y2 = to.y + to.h / 2, trunk = x2 - LANE_COL_GAP / 2, r = Math.min(8, y2 - y1)
    // A child on its parent's row continues the stub straight; lower children branch off the trunk with a rounded corner.
    edges.push({ from: from.id, to: to.id, tone, path: r <= 0 ? `M${trunk} ${y2} H${x2}` : `M${trunk} ${y2 - r} Q${trunk} ${y2} ${trunk + r} ${y2} H${x2}` })
    lastChildY.set(from.id, Math.max(lastChildY.get(from.id) ?? y1, y2 - r))
  }
  const visit = (item: CollabAgentItem, depth: number, wantY: number): LaneEntry => {
    const self: LaneEntry = { kind: 'agent', id: item.node.id, item, depth, x: xOf(depth), y: place(depth, wantY, LANE_NODE_H), h: LANE_NODE_H }
    entries.push(self)
    if (collapsedIds.has(item.node.id)) return self
    const kids = item.children
    const idle = kids.filter((kid): kid is CollabAgentItem => kid.kind === 'agent' && kid.node.state === 'idle' && kid.children.length === 0)
    const grouped = idle.length >= LANE_IDLE_GROUP_MIN && !expandedGroups.has(idleGroupId(item.node.id))
    let groupPlaced = false
    for (const kid of kids) {
      const childDepth = depth + 1
      if (grouped && kid.kind === 'agent' && idle.includes(kid)) {
        if (groupPlaced) continue
        groupPlaced = true
        const group: LaneEntry = { kind: 'idle-group', id: idleGroupId(item.node.id), parentId: item.node.id, members: idle, depth: childDepth, x: xOf(childDepth), y: place(childDepth, self.y, LANE_CHIP_H, idle.length), h: LANE_CHIP_H }
        entries.push(group)
        edge(self, group, 'neutral')
        continue
      }
      if (kid.kind === 'fold') {
        const fold: LaneEntry = { kind: 'fold', id: kid.id, item: kid, depth: childDepth, x: xOf(childDepth), y: place(childDepth, self.y, LANE_CHIP_H, kid.expanded ? 0 : kid.memberIds.length), h: LANE_CHIP_H }
        entries.push(fold)
        edge(self, fold, 'neutral')
        continue
      }
      const child = visit(kid, childDepth, self.y)
      edge(self, child, edgeTone(kid.node.state))
      // The next sibling starts below this child's whole subtree, so each parent's trunk spans only its own children.
      const below = Math.max(...nextY.slice(childDepth + 1).map(y => y ?? 0), 0)
      if (below > (nextY[childDepth] ?? 0)) nextY[childDepth] = below
    }
    return self
  }
  visit(root, 0, LANE_HEAD_H)
  for (const entry of entries) {
    const end = lastChildY.get(entry.id)
    if (end === undefined) continue
    const y1 = entry.y + entry.h / 2, trunk = entry.x + LANE_COL_W + LANE_COL_GAP / 2
    trunks.push({ from: entry.id, path: `M${entry.x + LANE_COL_W} ${y1} H${trunk}${end > y1 ? ` V${end}` : ''}` })
  }
  const depthCount = Math.max(1, nextY.length)
  return { entries, edges, trunks, columns, width: xOf(depthCount - 1) + LANE_COL_W, height: Math.max(...nextY.map(y => y ?? 0), LANE_HEAD_H + LANE_NODE_H) }
}
