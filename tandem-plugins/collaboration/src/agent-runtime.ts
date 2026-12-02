/** Structurally identical to Better Sidebar's runtime receipt face. */
export interface AgentRoute { provider: string; model: string; reasoningEffort?: string; account?: string }
export interface AgentRouteEvent { kind?: string; sessionId: string; previous: AgentRoute; actual: AgentRoute; reasonCode: string; at: number }
/** Latest own VSP execution receipt, correlated by attempt identity. */
export interface AgentExecution {
  attemptId: string
  phase: 'planned' | 'queued' | 'admitted' | 'dispatch' | 'firstOutput' | 'terminal'
  route: AgentRoute
  dispatched: boolean
  actual?: AgentRoute
  outcome?: 'success' | 'error' | 'cancelled' | 'unknown'
}
/** Route of the latest attempt that left the Host (any outcome); absent while a newer attempt is before dispatch. */
export interface ObservedModel { route: AgentRoute; evidence: 'actual' | 'dispatched'; dispatched?: AgentRoute }
export interface AgentRuntime {
  sessionId: string
  observedModel?: ObservedModel
  /** Committed next-request choice not yet adopted by a request header. */
  nextModel?: AgentRoute
  assigned?: AgentRoute
  prepared?: AgentRoute
  dispatched?: AgentRoute
  actual?: AgentRoute
  execution?: AgentExecution
  configured?: AgentRoute
  history: AgentRouteEvent[]
  role?: { id: string; label: string; source: string }
  lastTool?: { name: string; status: string }
  lastUpdate?: string
  requestCount?: number
  tokenUsage?: { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
  unavailable?: true
}
