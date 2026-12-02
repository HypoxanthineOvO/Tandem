import type { PolicyRouteEvent, RouteTarget } from './route-events-contract.js';

export interface RouteTokenUsage { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
export interface RouteVisibility {
  sessionId: string;
  /** An explicitly selected child composition, not an inherited parent preset or guessed task category. */
  role?: { id: string; label: string; tier?: string; source: 'agent-preset/selected' | 'preset' | 'teams' | 'delegation' };
  /** Initial delegation recorded by the first own subagent descriptor, independent of later selection or fallback. */
  assigned?: RouteTarget;
  configured?: RouteTarget;
  /** Most recent prepared header; it is not outbound evidence. */
  prepared?: RouteTarget;
  /** Most recent attempt phase; a terminal phase can be undispatched. */
  execution?: import('./dispatch-receipts.js').DispatchReceipt;
  dispatched?: RouteTarget;
  actual?: RouteTarget;
  external?: { permissionDenied?: import('./external-runtime.js').ExternalPermissionDenied; pendingReconciliation?: boolean; detail?: string; lastActivityAt?: number; updateCounts?: Readonly<Record<string, number>>; execution: 'acp'; actualVerified: boolean; sandbox: 'not-guaranteed'; readonly?: 'instruction-only'; cleanup?: { status: 'failed'; quiescence: 'unverified' }; modelReceipt?: import('./external-runtime.js').ExternalModelReceipt };
  history: PolicyRouteEvent[];
  /** This read retains a bounded suffix of valid route receipts before any caller filtering. */
  historyWindow?: { retained: number; omitted: boolean };
  requestCount?: number;
  lastTool?: { name: string; status: string; at?: number };
  step?: number;
  task?: string;
  lastUpdate?: string;
  tokenUsage?: RouteTokenUsage;
  unavailable?: true;
  status?: 'running' | 'completed' | 'error' | 'cancelled' | 'blocked' | 'interrupted' | 'max-tokens';
}
export interface RouteVisibilityReply { sessions: RouteVisibility[] }
