import { displayIdentity } from './model-catalog.js';
import bundledLabels from '../../defaults/source-labels.json' with { type: 'json' };
import type { PolicyRouteEvent, RouteTarget } from '../route-events-contract.js';
import type { RouteVisibility } from '../route-visibility-contract.js';
export type { RouteVisibility } from '../route-visibility-contract.js';
export interface VisibilityRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown }> }
/** Deployment-owned compact badge labels; unmapped sources display their verbatim id. */
const BADGE_SOURCE_NAMES: Readonly<Record<string, string>> = bundledLabels;
/** @param provider - source id. @returns its bundled compact label, or the id. */
export function sourceLabel(provider: string): string { return BADGE_SOURCE_NAMES[provider.toLowerCase()] ?? provider; }
export function routeLabel(route: RouteTarget): string {
  const identity = displayIdentity(route.provider, route.model);
  const account = route.account?.toUpperCase() ?? identity.account;
  return [identity.name, account ?? BADGE_SOURCE_NAMES[route.provider.toLowerCase()] ?? route.provider, route.reasoningEffort].filter(Boolean).join(' · ');
}
export function changedRoute(event: PolicyRouteEvent): boolean {
  if (event.kind === 'retry' || event.kind === 'sticky') return false;
  return event.kind !== undefined || event.previous.provider !== event.actual.provider || event.previous.model !== event.actual.model || event.previous.reasoningEffort !== event.actual.reasoningEffort;
}
/**
 * Timeline notices cover fallbacks, card switches, sticky continuation, stops,
 * and policy redirects. Routine automatic CPA card assignment (same model, bare alias → cpaN) and the primary route
 * stay in the records and model badges but do not produce a chat notice. Automatic retry records stay in the session log.
 */
export function timelineRoute(event: PolicyRouteEvent): boolean {
  if (!changedRoute(event)) return false;
  if (event.kind !== undefined) return true;
  if (event.reasonCode === 'POLICY_PRIMARY') return false;
  if (event.reasonCode === 'CPA_ACCOUNT_SELECTED') return false;
  return true;
}
export function routeStatusKey(event: PolicyRouteEvent): string {
  return event.kind === 'retry' ? 'sameRouteRetry' : event.kind === 'account-switch' ? event.reasonCode === 'POLICY_REDIRECT' ? 'accountAllocation' : 'accountSwitch' : event.kind === 'channel-fallback' ? 'channelFallback' : event.kind === 'sticky' ? 'sticky' : event.kind === 'stop' ? 'routeStopped' : routeFailure(event) ? 'fallback' : 'redirected';
}
export function routeFailure(event: PolicyRouteEvent): boolean { return !['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(event.reasonCode); }
export function durationLabel(ms: number): string { const seconds = Math.max(0, Math.floor(ms / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`; }
export interface VisibilitySnapshot {
  state: 'loading' | 'ready' | 'stale' | 'error' | 'forbidden';
  code?: string;
  value?: { sessions: RouteVisibility[]; count: number; truncated: boolean };
}
export interface VisibilityStore {
  observe(key: { kind: string; scope: string }): { getSnapshot(): VisibilitySnapshot; subscribe(listener: () => void): () => void };
  retry(key: { kind: string; scope: string }): void;
}
/** Read an exact session once for compatibility or user-opened details. */
export async function readVisibility(rpc: VisibilityRpc | undefined, sessionId: string): Promise<RouteVisibility> {
  try {
    const result = await rpc?.call('/api', 'vsp-providers.routeVisibility', { sessionIds: [sessionId] });
    const reply = result?.value as { sessions?: RouteVisibility[] } | undefined;
    const row = result?.ok && Array.isArray(reply?.sessions) && reply.sessions.find(value => value?.sessionId === sessionId && Array.isArray(value.history));
    if (row) return row;
  } catch (_error) { /* A failed compatibility read has no trusted route. */ }
  return { sessionId, history: [], unavailable: true };
}
