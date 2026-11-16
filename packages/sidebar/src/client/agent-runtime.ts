/** Optional read-only AgentTeams runtime, with the first-release VSP alias fallback. */
export interface AgentRoute {
  provider: string; model: string; reasoningEffort?: string; account?: string
  providerName?: string; modelName?: string
  logical?: { provider: string; model: string }
}
export interface AgentRouteEvent { kind?: string; sessionId: string; previous: AgentRoute; actual: AgentRoute; reasonCode: string; at: number }
/** View projection. Both RPC and collaboration snapshots enter through normalizeRuntime. */
export interface AgentRuntime {
  sessionId: string
  status?: string
  assigned?: AgentRoute
  actual?: AgentRoute
  configured?: AgentRoute
  actualState?: 'observed' | 'not-requested' | 'unavailable'
  history: AgentRouteEvent[]
  historyCount?: number
  historyTruncated?: boolean
  role?: { id: string; label: string; source: string }
  lastTool?: { name: string; status: string }
  lastUpdate?: string
  requestCount?: number
  tokenUsage?: { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
  unavailable?: true
}
export interface RuntimeRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown }> }
type ObjectRow = Record<string, unknown>
function object(value: unknown): ObjectRow | undefined {
  return value !== null && typeof value === 'object' ? value as ObjectRow : undefined
}
function route(value: unknown, display?: unknown): AgentRoute | undefined {
  const row = object(value)
  if (typeof row?.provider !== 'string' || typeof row.model !== 'string') return undefined
  const metadata = object(display) ?? row
  const effort = row.effort ?? row.reasoningEffort
  const logical = object(row.logical)
  return { provider: row.provider, model: row.model,
    ...(typeof logical?.provider === 'string' && typeof logical.model === 'string' ? { logical: { provider: logical.provider, model: logical.model } } : {}),
    ...(typeof effort === 'string' ? { reasoningEffort: effort } : {}),
    ...(typeof metadata?.providerName === 'string' ? { providerName: metadata.providerName } : {}),
    ...(typeof metadata?.modelName === 'string' ? { modelName: metadata.modelName } : {}),
    ...(typeof metadata?.accountLabel === 'string' ? { account: metadata.accountLabel }
      : typeof row.account === 'string' ? { account: row.account } : {}),
  }
}
/** Keep wire semantics at the boundary: configured is never substituted for actual; quota is not consumed. */
export function normalizeRuntime(value: unknown): AgentRuntime | undefined {
  const row = object(value)
  if (typeof row?.sessionId !== 'string' || !Array.isArray(row.history)) return undefined
  const wireActual = object(row.actual)
  const unified = wireActual?.dispatch !== undefined
  const actualState = row.actualState as AgentRuntime['actualState']
  const actual = row.unavailable === true || (actualState !== undefined && actualState !== 'observed') ? undefined
    : unified ? route(wireActual?.dispatch, wireActual?.display) : route(row.actual)
  const logical = route(wireActual?.logical)
  if (actual && unified && logical) actual.logical = { provider: logical.provider, model: logical.model }
  const history: AgentRouteEvent[] = []
  for (const item of row.history) {
    const event = object(item)
    if (!event || event.sessionId !== row.sessionId || typeof event.at !== 'number') continue
    const previousRow = object(event.previous)
    const previous = route(previousRow?.logical ?? event.previous)
    const current = route(event.logical ?? event.actual)
    // A prepared/admitted route is not actual. Account switches are not model fallbacks.
    if (!previous || !current || (event.phase !== undefined && event.phase !== 'dispatched')) continue
    history.push({ sessionId: row.sessionId, previous, actual: current, at: event.at,
      ...(typeof event.kind === 'string' ? { kind: event.kind } : {}),
      reasonCode: typeof event.reasonCode === 'string' ? event.reasonCode : String(object(event.failure)?.code ?? event.kind ?? ''),
    })
  }
  return { sessionId: row.sessionId, history,
    ...(route(row.assigned) ? { assigned: route(row.assigned)! } : {}),
    ...(route(row.configured) ? { configured: route(row.configured)! } : {}),
    ...(actual ? { actual } : {}),
    ...(actualState ? { actualState } : {}),
    ...(row.unavailable === true || actualState === 'unavailable' ? { unavailable: true as const } : {}),
    ...(typeof row.status === 'string' ? { status: row.status } : {}),
    ...(object(row.role) ? { role: row.role as AgentRuntime['role'] } : {}),
    ...(object(row.lastTool) ? { lastTool: row.lastTool as AgentRuntime['lastTool'] } : {}),
    ...(typeof row.lastUpdate === 'string' ? { lastUpdate: row.lastUpdate } : {}),
    ...(typeof row.requestCount === 'number' ? { requestCount: row.requestCount } : {}),
    ...(object(row.tokenUsage) ? { tokenUsage: row.tokenUsage as AgentRuntime['tokenUsage'] } : {}),
    ...(typeof row.historyCount === 'number' ? { historyCount: row.historyCount } : {}),
    ...(typeof row.historyTruncated === 'boolean' ? { historyTruncated: row.historyTruncated } : {}),
  }
}
export function latestFallback(runtime: AgentRuntime | undefined): AgentRouteEvent | undefined {
  return runtime?.history?.findLast(event => event.sessionId === runtime.sessionId
    && event.kind !== 'account-switch'
    && !['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(event.reasonCode)
    && !sameRuntimeRoute(event.previous, event.actual))
}
/** Use safe receipt metadata when supplied, otherwise preserve exact ids. */
export function runtimeModel(route: AgentRoute): string { return route.modelName || route.model }
export function sameRuntimeRoute(a: AgentRoute, b: AgentRoute): boolean {
  const left = a.logical ?? a, right = b.logical ?? b
  return left.provider === right.provider && left.model === right.model
}
export function runtimeProvider(route: AgentRoute): string {
  return [route.providerName || route.provider, route.account, route.reasoningEffort].filter(Boolean).join(' · ')
}
/** Fresh output on each read; missing services/rows never retain old actual values. */
export async function readAgentRuntime(rpc: RuntimeRpc | undefined, ids: readonly string[]): Promise<Record<string, AgentRuntime>> {
  const selected = [...new Set(ids)]
  const rows: Record<string, AgentRuntime> = Object.fromEntries(selected.map(sessionId => [sessionId, { sessionId, history: [], unavailable: true }]))
  if (!rpc) return rows
  for (let index = 0; index < selected.length; index += 64) {
    const batch = selected.slice(index, index + 64)
    try {
      let answer: { ok: boolean; value?: unknown }
      try { answer = await rpc.call('/api', 'agentTeams.runtime.read', { sessionIds: batch, limit: 64 }) }
      catch { answer = { ok: false } }
      let value = object(answer.value)
      if (!answer.ok || value?.version !== 1 || !Array.isArray(value.sessions)) {
        answer = await rpc.call('/api', 'vsp-providers.routeVisibility', { sessionIds: batch })
        value = object(answer.value)
      }
      if (!answer.ok || !Array.isArray(value?.sessions)) continue
      for (const item of value.sessions) {
        const row = normalizeRuntime(item)
        if (row && batch.includes(row.sessionId)) rows[row.sessionId] = row
      }
    } catch { /* Disconnected transport: unavailable, not a stale receipt. */ }
  }
  return rows
}
