/** Optional read-only runtime receipts supplied by the VSP Providers plugin. */
import { accountIdentity, isCpaRoute } from './account-identity.ts'
import { isZh } from './locales.ts'
import { DEFAULT_EFFORT_LABEL, RouteNames, effortLabel, modelAfterProvider, type RouteParts } from './route-names.ts'

/** Catalog display names shared by every Tasks surface of this plugin instance; filled by the client entry. */
export const routeNames = new RouteNames()
export interface AgentRoute { provider: string; model: string; reasoningEffort?: string; account?: string }
export interface AgentRouteEvent { kind?: string; sessionId: string; previous: AgentRoute; actual: AgentRoute; reasonCode: string; at: number }
export interface ObservedModel { route: AgentRoute; evidence: 'actual' | 'dispatched'; dispatched?: AgentRoute }
export interface AgentRuntime {
  sessionId: string
  observedModel?: ObservedModel
  nextModel?: AgentRoute
  status?: string
  /** Original child assignment, supplied independently of the mutable configured selection. */
  assigned?: AgentRoute
  actual?: AgentRoute
  dispatched?: AgentRoute
  prepared?: AgentRoute
  configured?: AgentRoute
  history: AgentRouteEvent[]
  role?: { id: string; label: string; source: string }
  lastTool?: { name: string; status: string }
  lastUpdate?: string
  requestCount?: number
  tokenUsage?: { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
  /** Latest `plugin:vsp/request-execution` receipt of this Session (VSP R5+). */
  execution?: AgentExecution
  unavailable?: true
}
/** One request-execution receipt; `actual` exists only for a dispatched attempt. */
export interface AgentExecution {
  attemptId?: string
  phase: 'planned' | 'queued' | 'admitted' | 'dispatch' | 'firstOutput' | 'terminal'
  route?: AgentRoute
  dispatched?: boolean
  actual?: AgentRoute
  outcome?: 'success' | 'error' | 'cancelled' | 'unknown'
}
/**
 * The route to show for a node (R5 display rule 1, stage-1 review P1-9).
 * `current` needs evidence of a real dispatch: an execution receipt in the
 * dispatch / first-output phase that says `dispatched`, or a `dispatched`
 * route from the Host (COL-009). A request header alone — `prepared`, or an
 * old Host's `actual` without any dispatch evidence — is only "preparing".
 * planned / admitted / queued read as preparing / waiting; a terminal receipt
 * is history (`last`) and only when that attempt was really dispatched.
 * @param runtime - the node's route receipts.
 * @returns the classified route, or undefined when nothing was observed.
 */
export function runtimeSource(runtime: AgentRuntime | undefined):
  | { kind: 'current' | 'last'; route: AgentRoute }
  | { kind: 'preparing' | 'waiting'; route?: AgentRoute }
  | undefined {
  if (runtime === undefined || runtime.unavailable === true) return undefined
  const execution = runtime.execution
  if (execution === undefined) {
    // No receipt: only an explicit dispatched route proves an outbound request.
    if (runtime.dispatched) return { kind: 'current', route: runtime.actual ?? runtime.dispatched }
    const planned = runtime.prepared ?? runtime.actual
    return planned ? { kind: 'preparing', route: planned } : undefined
  }
  const dispatchedRoute = execution.dispatched === true
    ? execution.actual ?? runtime.actual ?? runtime.dispatched ?? execution.route
    : undefined
  switch (execution.phase) {
    case 'planned':
    case 'admitted': {
      const route = execution.route ?? runtime.prepared
      return { kind: 'preparing', ...(route ? { route } : {}) }
    }
    case 'queued': {
      const route = execution.route ?? runtime.prepared
      return { kind: 'waiting', ...(route ? { route } : {}) }
    }
    case 'dispatch':
    case 'firstOutput':
      return dispatchedRoute ? { kind: 'current', route: dispatchedRoute } : undefined
    case 'terminal':
      return dispatchedRoute ? { kind: 'last', route: dispatchedRoute } : undefined
  }
}
/**
 * Whether a fallback route has taken over (COMMON display rule 2): only from
 * the same dispatched attempt's first semantic output (or its successful end)
 * on a route other than the assignment. Without an execution receipt there is
 * no such evidence; a queued or cancelled fallback never counts.
 * @param runtime - the node's route receipts.
 */
export function fallbackTookOver(runtime: AgentRuntime | undefined): boolean {
  const execution = runtime?.execution
  if (runtime === undefined || runtime.unavailable === true || runtime.assigned === undefined || execution === undefined) return false
  const produced = execution.phase === 'firstOutput' || (execution.phase === 'terminal' && execution.outcome === 'success')
  const actual = execution.actual ?? runtime.actual
  return produced && execution.dispatched === true && actual !== undefined && !sameRuntimeRoute(actual, runtime.assigned)
}
/**
 * The single supported model line for a scoped task row: the latest attempt's model once it left the Host,
 * in flight or after any outcome. An attempt still before dispatch has no model line (the row says
 * "preparing"), so a previous round's model is never shown for it.
 * @param runtime - the node's route receipts.
 * @returns the observed route and its evidence, or undefined.
 */
export function observedModel(runtime: AgentRuntime | undefined): ObservedModel | undefined {
  if (!runtime || runtime.unavailable) return undefined
  const execution = runtime.execution
  const actual = execution?.dispatched ? execution.actual ?? runtime.actual : runtime.dispatched ? runtime.actual : undefined
  if (actual) return { route: actual, evidence: 'actual', dispatched: execution?.route ?? runtime.dispatched }
  if (execution?.dispatched) {
    const route = execution.route ?? runtime.dispatched
    if (route) return { route, evidence: 'dispatched' }
  }
  if (execution && !execution.dispatched && execution.phase !== 'terminal') return undefined
  return runtime.observedModel
}
export interface RuntimeRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown }> }
export function latestFallback(runtime: AgentRuntime | undefined): AgentRouteEvent | undefined {
  return runtime?.history?.findLast(event => event.sessionId === runtime.sessionId
    && !['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(event.reasonCode)
    && (event.previous.provider !== event.actual.provider || event.previous.model !== event.actual.model
      || event.previous.reasoningEffort !== event.actual.reasoningEffort))
}
// Keep display normalization aligned with VSP src/client/model-catalog.ts displayIdentity.
// Local rules keep the client bundle independent of the VSP plugin.
const models: Record<string, string> = {
  'gpt-6-astra': 'GPT 6 Astra', 'gpt-6-2-astra': 'GPT 6.2 Astra', 'gpt-6-1-sol': 'GPT 6.1 Sol', 'gpt-6-2-sol': 'GPT 6.2 Sol', 'gpt-6-1-terra': 'GPT 6.1 Terra',
  'gpt-6-luna': 'GPT 6 Luna', 'claude-opus-5-5': 'Claude Opus 5.5', 'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'gemini-4-argon': 'Gemini 4 Argon', 'deepseek-v4-1-flash': 'DeepSeek V4.1 Flash',
  'glm-5-3': 'GLM 5.3', 'kimi-k3-1-pro': 'Kimi K3.1 Pro',
}
const providers: Record<string, string> = {
  // Retired built-in and legacy providers may be absent from the live catalog; keep their formal names (VSP PROVIDER_DISPLAY_NAMES).
  'openai-codex': 'ChatGPT · Codex', 'cpa-codex': 'CPA · Codex',
  anthropic: 'CPA · Claude', 'claude-cpa': 'CPA · Claude', 'cpa-claude': 'CPA · Claude',
  'cpa-claude-max': 'CPA · Claude Max', 'cpa-max': 'CPA · Claude Max',
  devin: 'Devin', 'kimi-coding': 'Moonshot · Kimi Coding',
  antigravity: 'AGY',
}
const officialProviders: Record<string, string> = {
  'deepseek-official': 'DeepSeek', deepseek: 'DeepSeek',
  'zai-coding-cn': 'GLM', 'minimax-cn': 'MiniMax', 'xiaomi-token-plan-cn': 'MiMo',
}
function parseCpaRoute(route: AgentRoute, observedAccounts?: readonly string[]): { model: string; account?: string } {
  return accountIdentity.parseRoute(route, observedAccounts)
}
function fallbackProviderName(id: string): string | undefined {
  if (Object.hasOwn(providers, id)) return providers[id]
  if (Object.hasOwn(officialProviders, id)) {
    const brand = officialProviders[id]!
    return isZh() ? `${brand} 官方` : `${brand} Official`
  }
  return undefined
}
function providerDisplayName(id: string): string {
  const acp = /^([a-z0-9]{2,5})-acp$/i.exec(id)?.[1]
  return routeNames.provider(id) ?? fallbackProviderName(id)
    ?? (acp ? acp.toUpperCase() : id.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase()))
}
/** Display identity only; never use grouped names to infer a routing change. */
function runtimeIdentity(route: AgentRoute): string {
  const raw = parseCpaRoute(route).model.toLowerCase()
    .replace(/^(?:devin|claude|anthropic|openai|moonshotai|moonshot|google|deepseek|zhipu|z-ai|minimax|xiaomi|cognition|alibaba|qwen|x-ai|xai|tencent|nvidia)\//, '')
  let key = raw.replace(/^cpa\d*\//, '').replace(/[\s_.]+/g, '-').replace(/-+/g, '-').replace(/^k(\d)/, 'kimi-k$1')
  if (/^gemini-4-argon-(low|medium|high)$/.test(key)) key = 'gemini-4-argon'
  if (key.startsWith('claude-')) key = key.replace(/-\d{8}$/, '')
  return key
}
const BRANDS: Record<string, string> = { gpt: 'GPT', glm: 'GLM', deepseek: 'DeepSeek', minimax: 'MiniMax', mimo: 'MiMo', kimi: 'Kimi', qwen: 'Qwen', gemini: 'Gemini', claude: 'Claude' }
/** @param id - a model id no catalog names, e.g. "gemini-4-hydrogen". @returns its words capitalised ("Gemini 4 Hydrogen"). */
function readableModel(id: string): string {
  const [first = '', ...rest] = id.split('-').filter(Boolean)
  const head = BRANDS[first.toLowerCase()] ?? first.charAt(0).toUpperCase() + first.slice(1)
  return [head, ...rest.map(word => /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1))].join(' ')
}
export function runtimeModel(route: AgentRoute): string {
  const key = runtimeIdentity(route)
  const raw = parseCpaRoute(route).model.replace(/^cpa\d*\//i, '').replace(/^[a-z-]+\//i, '')
  return routeNames.model(route.provider, route.model) ?? models[key] ?? readableModel(raw)
}
/**
 * Provider, model and effort as display strings; the CPA account stays separate for detail views.
 * @param route - the route to show.
 */
export function routeParts(route: AgentRoute): RouteParts {
  const account = parseCpaRoute(route).account ?? routeNames.account(route.provider, route.model) ?? (isCpaRoute(route) ? /^(cpa\d+)\//i.exec(route.model)?.[1] : undefined)
  const provider = providerDisplayName(route.provider)
  const effort = route.reasoningEffort ? effortLabel(route.reasoningEffort) : implicitEffortLabel(route)
  return { provider, model: modelAfterProvider(provider, runtimeModel(route)), ...(effort ? { effort } : {}),
    ...(account ? { account } : {}) }
}
/** A receipt without an effort ran at the catalog default; name it when the catalog says the model has efforts. */
function implicitEffortLabel(route: AgentRoute): string | undefined {
  const implicit = routeNames.implicitEffort(route.provider, route.model)
  return implicit === undefined ? undefined : implicit === null ? DEFAULT_EFFORT_LABEL : effortLabel(implicit)
}
/** @param route - the route to show. @returns "Provider · Model · Effort", e.g. "CPA · Codex · GPT 6.2 Sol · High". */
export function routeLabel(route: AgentRoute): string {
  const parts = routeParts(route)
  return [parts.provider, parts.model, parts.effort].filter(Boolean).join(' · ')
}
/** CPA account allocation is equivalent to its pool alias, not a model fallback. */
export function sameRuntimeRoute(a: AgentRoute, b: AgentRoute): boolean {
  const model = (route: AgentRoute) => isCpaRoute(route) ? parseCpaRoute(route).model : route.model
  return a.provider === b.provider && model(a) === model(b)
}
export function runtimeProvider(route: AgentRoute): string {
  const { account } = parseCpaRoute(route)
  return [providerDisplayName(route.provider), account?.toUpperCase(), route.reasoningEffort].filter(Boolean).join(' · ')
}
/** Do not keep old actual models when any requested row disappears or fails. */
export async function readAgentRuntime(rpc: RuntimeRpc | undefined, ids: readonly string[]): Promise<Record<string, AgentRuntime>> {
  const selected = [...new Set(ids)]
  const rows: Record<string, AgentRuntime> = Object.fromEntries(selected.map(sessionId => [sessionId, { sessionId, history: [], unavailable: true }]))
  if (!rpc) return rows
  for (let index = 0; index < selected.length; index += 64) {
    const batch = selected.slice(index, index + 64)
    try {
      const answer = await rpc.call('/api', 'vsp-providers.routeVisibility', { sessionIds: batch })
      const value = answer.value as { sessions?: AgentRuntime[] } | undefined
      if (!answer.ok || !Array.isArray(value?.sessions)) continue
      for (const row of value.sessions) {
        if (row && batch.includes(row.sessionId) && Array.isArray(row.history)) rows[row.sessionId] = { ...row }
      }
    } catch { /* Optional provider plugin unavailable: keep explicit unavailable rows. */ }
  }
  return normalizeAgentRuntime(Object.values(rows))
}

/** Normalize account labels without mutating a shared Host state snapshot. */
export function normalizeAgentRuntime(input: readonly AgentRuntime[]): Record<string, AgentRuntime> {
  const rows = Object.fromEntries(input.map(row => [row.sessionId, { ...row }]))
  const routes = Object.values(rows).flatMap(row => [row.assigned, row.actual, row.dispatched, row.configured,
    ...row.history.filter(event => event.sessionId === row.sessionId).flatMap(event => [event.previous, event.actual])])
  const accounts = [...new Set(routes.flatMap(route => route && isCpaRoute(route) && route.account ? [route.account] : []))]
  const withAccount = (route: AgentRoute): AgentRoute => {
    const { account } = parseCpaRoute(route, accounts)
    return route.account === undefined && account !== undefined ? { ...route, account } : route
  }
  for (const row of Object.values(rows)) {
    if (row.assigned) row.assigned = withAccount(row.assigned)
    if (row.actual) row.actual = withAccount(row.actual)
    if (row.dispatched) row.dispatched = withAccount(row.dispatched)
    if (row.configured) row.configured = withAccount(row.configured)
    row.history = row.history.map(event => event.sessionId !== row.sessionId ? event : {
      ...event, previous: withAccount(event.previous), actual: withAccount(event.actual),
    })
  }
  return rows
}
