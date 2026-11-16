/** Unified runtime types, contract section 4.1. */
import type { OperationId, SessionId } from './ids.ts';
import type { FailureEvidence, RoutingRecord } from './provider.ts';
import type { RoleId, Route } from './routing.ts';

export interface RuntimeRoute {
  logical: Route;
  dispatch: Route;
  display?: { providerName?: string; modelName?: string; accountLabel?: string };
}
export interface RuntimeRow {
  sessionId: SessionId;
  assigned?: Route;
  configured?: Route;
  actual?: RuntimeRoute;
  actualState: 'observed' | 'not-requested' | 'unavailable';
  evidence?: {
    eventType: 'request/header' | 'request/context' | 'account-dispatch';
    seq: number;
    at: number;
    operationId?: OperationId;
  };
  role?: { id: RoleId | 'manager'; label: string; source: string };
  status?: string;
  lastTool?: { name: string; status: string; at?: number };
  lastUpdate?: string;
  requestCount?: number;
  tokenUsage?: {
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  };
  recentFailure?: { at: number; logical: Route; failure: FailureEvidence };
  /** Absent without Provider; failure is not a balance/health claim. */
  quota?: {
    source: 'provider';
    observedAt: number;
    validUntil: number;
    remainingPercent?: number;
    resetAt?: number;
  };
  history: readonly RoutingRecord[];
  historyCount: number;
  historyTruncated: boolean;
}
export interface RuntimeQuery {
  viewerSessionId: SessionId;
  /** At most 64; own true tree only. */
  sessionIds?: readonly SessionId[];
  offset?: number;
  /** 1..64; default 16. */
  limit?: number;
}
export interface RuntimePage {
  version: 1;
  sessions: readonly RuntimeRow[];
  offset: number;
  nextOffset?: number;
  /** Session pagination, not history truncation. */
  truncated: boolean;
  revision: string;
}
export interface AgentTeamsRuntimeV1 {
  apiVersion: 1;
  read(query: RuntimeQuery, signal: AbortSignal): Promise<RuntimePage>;
}
export interface RuntimeSource {
  /** Stable reference until change. */
  getSnapshot(): RuntimePage | undefined;
  refresh(signal: AbortSignal): Promise<RuntimePage>;
  subscribe(listener: () => void): () => void;
}
export interface AgentTeamsRuntimeClientV1 {
  apiVersion: 1;
  source(query: RuntimeQuery): RuntimeSource;
}
