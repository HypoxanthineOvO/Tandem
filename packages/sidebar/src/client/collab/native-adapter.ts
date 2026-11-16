/**
 * Native adapter: the unified Tasks model (session list + subagent catalog
 * projection + `subagents.live` + VSP `routeVisibility`, see tasks-model.ts)
 * mapped onto {@link CollabSnapshot}. Used until the Host plugin
 * (`dsh-hypo-collaboration`) provides a data source.
 *
 * What the native feeds cannot say stays undefined — no task cards, no
 * questions, no dependencies, no money, no inspection pass. In particular:
 * - `idle` vs `done` follows tasks-model.ts: only terminal evidence (a
 *   workflow member outcome, a team roster status) settles a node —
 *   completed → done, failed → error, cancelled → cancelled; without it a
 *   stopped child (one-shot or resident) is `idle`;
 * - `runtime.actual` is passed through untouched; a missing one is "未知";
 * - workflow regrouping is ignored: `parentId` is the real lineage.
 */
import { buildTasksModel, type TasksAgentNode, type TasksModelInput, type TasksNode } from '../tasks-model.ts'
import type { AgentRuntime } from '../agent-runtime.ts'
import { totalTokens } from '../session-metrics.ts'
import type {
  CollabActivity, CollabNode, CollabNodeState, CollabRole, CollabSnapshot,
} from './collab-snapshot.ts'

export interface NativeAdapterInput {
  /** An UNFOLDED tasks model (folded: false) with `runtime` merged in. */
  nodes: readonly TasksNode[]
  rootId: string
  currentSessionId: string
  now: number
  /** Whether the actions in use can deliver messages / interrupt children. */
  canSend: boolean
  canInterrupt: boolean
  revision?: number
}

function roleOf(node: TasksAgentNode): CollabRole | undefined {
  const role = node.runtime?.role
  if (role === undefined || role.id === '') return undefined
  return { id: role.id, label: role.label || role.id }
}

function lastActionOf(node: TasksAgentNode, now: number): CollabActivity | undefined {
  const live = node.live
  if (live === undefined) return undefined
  const at = live.lastEventTime ?? now
  const detail = live.summary?.runningDetail
  if (detail !== undefined && detail !== '') return { at, kind: 'tool', text: detail }
  if (live.text !== undefined && live.text.trim() !== '') return { at, kind: 'text', text: live.text.trim().split('\n')[0]! }
  return undefined
}

/** Map one tasks node onto the collab vocabulary (before descendant counts). */
function baseState(node: TasksAgentNode): CollabNodeState {
  if (node.state !== 'running' && node.runtime?.unavailable !== true) {
    if (['settled', 'completed', 'done'].includes(node.runtime?.status ?? '')) return 'done'
    if (['failed', 'error'].includes(node.runtime?.status ?? '')) return 'error'
    if (['cancelled', 'aborted'].includes(node.runtime?.status ?? '')) return 'cancelled'
  }
  if (node.outcome === 'cancelled') return 'cancelled'
  switch (node.state) {
    case 'running': return 'running'
    case 'error': return 'error'
    case 'done': return 'done'
    case 'idle': return 'idle'
  }
}

/** Build a snapshot from the native feeds. Pure. */
export function nativeCollabSnapshot(input: NativeAdapterInput): CollabSnapshot {
  const agents = input.nodes.filter((node): node is TasksAgentNode => node.kind === 'agent')
  const byId = new Map(agents.map(node => [node.id, node]))
  // Running descendants over the REAL lineage.
  const runningBelow = new Map<string, number>()
  for (const node of agents) {
    if (node.state !== 'running') continue
    const seen = new Set([node.id])
    let parent = node.parentId
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent)
      runningBelow.set(parent, (runningBelow.get(parent) ?? 0) + 1)
      parent = byId.get(parent)?.parentId
    }
  }
  const nodes: Record<string, CollabNode> = {}
  agents.forEach((node, order) => {
    const isRoot = node.id === input.rootId
    const role = roleOf(node)
    let state = baseState(node)
    if (state === 'idle' && (runningBelow.get(node.id) ?? 0) > 0) state = 'waiting-children'
    const lastAction = lastActionOf(node, input.now)
    const tokens = node.metrics?.usage === undefined ? undefined : totalTokens(node.metrics.usage)
    const partial: string[] = []
    if (node.runtime?.unavailable === true) partial.push('runtime')
    const real = !node.synthesized || node.childAddress !== undefined
    nodes[node.id] = {
      id: node.id,
      ...(isRoot || node.parentId === undefined ? {} : { parentId: node.parentId }),
      kind: isRoot ? 'main' : role?.id === 'manager' ? 'manager' : 'worker',
      label: node.label,
      ...(role === undefined ? {} : { role }),
      state,
      current: node.current,
      ...(node.runtime === undefined ? {} : { runtime: node.runtime }),
      backend: { kind: 'native' },
      ...(tokens === undefined ? {} : { metrics: { tokens } }),
      ...(lastAction === undefined ? {} : { lastAction }),
      activity: lastAction === undefined ? [] : [lastAction],
      ...(state === 'running'
        ? { health: { state: 'working' as const } }
        : state === 'waiting-children' ? { health: { state: 'waiting' as const } } : {}),
      capabilities: {
        open: isRoot || node.childAddress !== undefined,
        send: input.canSend && real,
        interrupt: input.canInterrupt && real && !isRoot && node.parentId === input.currentSessionId,
      },
      // Catalog creation time; rows without one keep the model's order.
      startedAt: node.createdAt ?? order,
      ...(node.childAddress === undefined ? {} : { childAddress: node.childAddress }),
      ...(partial.length === 0 ? {} : { partial }),
    }
  })
  return {
    revision: input.revision ?? 0,
    at: input.now,
    rootId: input.rootId,
    currentSessionId: input.currentSessionId,
    nodes,
    questions: [],
    source: 'native',
  }
}

/**
 * Convenience over {@link nativeCollabSnapshot}: build the UNFOLDED tasks
 * model from the native mirrors, merge the VSP receipts, and map it.
 */
export function nativeSnapshotFrom(input: Omit<TasksModelInput, 'folded' | 'foldedIds' | 'expandedGroups' | 'currentSessionId'> & {
  currentSessionId: string
  runtime: Readonly<Record<string, AgentRuntime | undefined>>
  now: number
  canSend: boolean
  canInterrupt: boolean
  revision?: number
}): CollabSnapshot {
  const model = buildTasksModel({ ...input, folded: false })
  const nodes = model.map(node => (node.kind === 'agent' && input.runtime[node.id] !== undefined
    ? { ...node, runtime: input.runtime[node.id] }
    : node))
  return nativeCollabSnapshot({
    nodes,
    rootId: input.rootId,
    currentSessionId: input.currentSessionId,
    now: input.now,
    canSend: input.canSend,
    canInterrupt: input.canInterrupt,
    ...(input.revision === undefined ? {} : { revision: input.revision }),
  })
}
