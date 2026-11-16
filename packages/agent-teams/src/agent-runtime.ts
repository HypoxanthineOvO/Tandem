/** Unified RuntimeRow face shared with Sidebar (contract section 4.1). */
export interface AgentRoute { provider: string; model: string; effort?: string; reasoningEffort?: string }
export interface AgentRouteEvent { kind?: string; sessionId: string; previous: AgentRoute; actual: AgentRoute; reasonCode: string; at: number }
export interface AgentRuntime {
  sessionId: string
  assigned?: AgentRoute
  actual?: { logical: AgentRoute; dispatch: AgentRoute }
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
