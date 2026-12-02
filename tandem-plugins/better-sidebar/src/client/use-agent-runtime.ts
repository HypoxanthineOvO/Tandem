import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { CollabNode, CollabSnapshot } from './collab/collab-snapshot.ts'
import type { Context } from '../context-types.ts'
import { normalizeAgentRuntime, readAgentRuntime, type AgentRuntime, type RuntimeRpc } from './agent-runtime.ts'

interface RuntimeSnapshot {
  state: 'loading' | 'ready' | 'stale' | 'error' | 'forbidden'
  value?: { sessions: AgentRuntime[] }
}
interface RuntimeStore {
  observe(key: { kind: string; scope: string }): { getSnapshot(): RuntimeSnapshot; subscribe(listener: () => void): () => void }
}
const loading: RuntimeSnapshot = { state: 'loading' }
const idle = { getSnapshot: () => loading, subscribe: () => () => {} }
const empty = Object.freeze({}) as Readonly<Record<string, AgentRuntime>>

/** A visible viewer owns one Host state key, regardless of descendant count. */
export function useAgentRuntime(ctx: Context, viewer: string, active: boolean) {
  const store = (ctx.get as (name: string) => unknown)('hostStateStore') as RuntimeStore | undefined
  return useRuntimeRows(store, viewer, active)
}

export function useRuntimeRows(store: RuntimeStore | undefined, viewer: string, active: boolean) {
  const observer = useMemo(() => active && store ? store.observe({ kind: 'vsp.routeVisibility', scope: viewer }) : idle, [active, store, viewer])
  const snapshot = useSyncExternalStore(observer.subscribe, observer.getSnapshot, idle.getSnapshot)
  return useMemo(() => ({
    state: snapshot.state,
    rows: snapshot.state === 'ready' && snapshot.value ? normalizeAgentRuntime(snapshot.value.sessions) : empty,
  }), [snapshot])
}

/** Only the node detail requests the historical row; ignore replies after navigation or revocation. */
export function useAgentRuntimeDetail(rpc: RuntimeRpc | undefined, sessionId: string, active: boolean): AgentRuntime | undefined {
  const [result, setResult] = useState<AgentRuntime>()
  useEffect(() => {
    setResult(undefined)
    if (!rpc || !active) return
    let current = true
    void readAgentRuntime(rpc, [sessionId]).then(rows => { if (current) setResult(rows[sessionId]) })
    return () => { current = false }
  }, [rpc, sessionId, active])
  return active && result?.sessionId === sessionId ? result : undefined
}

/** Apply active native receipts to already-visible collaboration nodes only. */
export function withLiveRoutes(snapshot: CollabSnapshot | undefined, rows: Readonly<Record<string, AgentRuntime>>): CollabSnapshot | undefined {
  if (!snapshot) return undefined
  let nodes: Record<string, CollabNode> | undefined
  if (snapshot.source === 'host') for (const node of Object.values(snapshot.nodes)) {
    const runtime = node.runtime
    if (node.backend.kind !== 'native' || !runtime?.actual || runtime.execution !== undefined) continue
    // Older collaboration Hosts reported the request header as actual.
    const { actual, ...rest } = runtime
    nodes ??= { ...snapshot.nodes }
    nodes[node.id] = { ...node, runtime: { ...rest, prepared: rest.prepared ?? actual } }
  }
  for (const row of Object.values(rows)) {
    const node = snapshot.nodes[row.sessionId]
    if (node?.backend.kind !== 'native') continue
    nodes ??= { ...snapshot.nodes }
    nodes[row.sessionId] = { ...node, runtime: row }
  }
  return nodes ? { ...snapshot, nodes } : snapshot
}
