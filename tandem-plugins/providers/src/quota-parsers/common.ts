import { CpaAccessError } from '../cpa-auth.js';
import type { ParserContext, QuotaBinding, QuotaBase, QuotaReadResult, QueryFailure, QuotaConnector, QuotaDenial } from '../quota-types.js';

export const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Explicit decimal encoding only: never coerce null, whitespace, booleans or hex to zero. */
export function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return undefined;
  const n = Number(value); return Number.isFinite(n) ? n : undefined;
}
export function percent(value: unknown): number | undefined { const n = numeric(value); return n !== undefined && n >= 0 && n <= 100 ? n : undefined; }
export function instant(value: unknown, encoding: 's' | 'ms' | 'auto' = 'auto'): number | undefined {
  const n = numeric(value);
  const t = n === undefined ? typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN : n * (encoding === 's' || encoding === 'auto' && n < 1e12 ? 1000 : 1);
  return Number.isFinite(t) && t >= 0 && t <= 8.64e15 ? t : undefined;
}
export class ParserError extends Error { constructor(readonly reason: QueryFailure) { super(reason); } }
export function statusFailure(status: number): QueryFailure { return status === 401 ? 'auth-required' : status === 403 ? 'forbidden' : status === 429 ? 'rate-limited' : status === 404 || status === 405 || status === 501 ? 'unsupported' : status >= 500 ? 'network' : 'schema-mismatch'; }
export function checkStatus(status: number): void { if (!Number.isInteger(status) || status < 200 || status >= 300) throw new ParserError(statusFailure(status)); }
const QUERY_FAILURES: readonly QueryFailure[] = ['not-configured', 'unsupported', 'auth-required', 'forbidden', 'rate-limited', 'network', 'timeout', 'schema-mismatch', 'account-unmatched', 'not-reported'];
export function cpaQuotaDenial(error: unknown): 'forbidden' | 'auth-required' | undefined {
  if (!(error instanceof CpaAccessError)) return undefined;
  if (error.code === 'cpaDisabled') return 'forbidden';
  if (error.code === 'cpaExpired') return 'auth-required';
  return undefined;
}
export function failure(error: unknown): QueryFailure {
  const cpa = cpaQuotaDenial(error);
  if (cpa) return cpa;
  // Preserve Host-injected transport/policy errors without exposing raw upstream messages.
  if (error instanceof Error && 'reason' in error && typeof error.reason === 'string' && QUERY_FAILURES.includes(error.reason as QueryFailure)) return error.reason as QueryFailure;
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : error instanceof SyntaxError ? 'schema-mismatch' : 'network';
}
export function validateIdentity(c: QuotaConnector, id: string, profiles: string[], optionalProfile = false): string[] {
  const errors: string[] = [];
  if (c.parser.id !== id || c.parser.version !== 1) errors.push('Unsupported parser identity/version');
  if (!(optionalProfile && c.parser.apiProfile === undefined) && !profiles.includes(c.parser.apiProfile ?? '')) errors.push('Explicit supported apiProfile required');
  return errors;
}
export function bindings(ctx: ParserContext): readonly QuotaBinding[] {
  return ctx.bindings.filter(b => b.connectorId === ctx.connector.id && b.sourceId === ctx.connector.sourceId && ctx.connector.bindingIds.includes(b.id));
}
export function result(ctx: ParserContext): QuotaReadResult { return { state: 'unavailable', snapshots: [], checkedAt: ctx.now, failures: [] }; }
export function finish(r: QuotaReadResult): QuotaReadResult { r.state = r.snapshots.length || r.unbounded?.length ? r.failures.length ? 'partial' : 'ready' : 'unavailable'; if (!r.snapshots.length && !r.unbounded?.length && !r.failures.length) r.failures.push({ reason: 'not-reported' }); return r; }
export function isQuotaDenial(reason: QueryFailure): reason is QuotaDenial {
  return reason === 'auth-required' || reason === 'forbidden' || reason === 'account-unmatched';
}
export function fail(r: QuotaReadResult, reason: QueryFailure, b?: QuotaBinding, metricId?: string): void { r.failures.push({ ...(b ? { bindingId: b.id } : {}), ...(metricId ? { metricId } : {}), reason }); }
export function failBinding(ctx: ParserContext, r: QuotaReadResult, reason: QueryFailure, binding: QuotaBinding): void {
  if (isQuotaDenial(reason)) ctx.reportDenial?.(binding.id, reason);
  fail(r, reason, binding);
}
export function base(ctx: ParserContext, b: QuotaBinding, metricId: string, fetchedAt: number, window?: QuotaBase['window'], cached = false, updated?: number): QuotaBase {
  const ended = window?.endAt !== undefined && window.endAt <= ctx.now;
  return { id: JSON.stringify([ctx.connector.id, b.id, metricId, window?.id ?? '']), connectorId: ctx.connector.id, bindingId: b.id, metricId, scope: b.scope,
    sourceKind: 'upstream-subscription', updatedAt: cached ? updated ?? null : updated ?? fetchedAt, fetchedAt, stale: ended || cached && updated === undefined,
    ...(ended ? { staleReason: 'window-ended' as const } : cached && updated === undefined ? { staleReason: 'upstream-cached' as const } : {}),
    ...(window ? { window, ...(window.endAt === undefined ? {} : { resetAt: window.endAt }) } : {}), ...(b.modelIds ? { modelIds: [...b.modelIds] } : {}), provenance: 'reported' };
}
export function ratio(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, metric: string, label: string, used: unknown, reset: unknown, fetchedAt: number, modelIds?: string[], start?: unknown): void {
  const n = percent(used);
  if (n === undefined) { fail(r, used === undefined ? 'not-reported' : 'schema-mismatch', b, metric); return; }
  const endAt = instant(reset), startAt = instant(start);
  if (reset !== undefined && reset !== null && endAt === undefined || start !== undefined && start !== null && startAt === undefined || startAt !== undefined && endAt !== undefined && startAt >= endAt) { fail(r, 'schema-mismatch', b, metric); return; }
  const common = base(ctx, b, metric, fetchedAt, { id: metric, label, ...(startAt === undefined ? {} : { startAt }), ...(endAt === undefined ? {} : { endAt }) });
  r.snapshots.push({ ...common, ...(modelIds ? { modelIds } : {}), kind: 'ratio', denomination: { unit: 'percent' }, usedPercent: n, remainingPercent: 100 - n });
}
export function unbounded(ctx: ParserContext, r: QuotaReadResult, b: QuotaBinding, metricId: string, at: number, expiresAt?: number): void { (r.unbounded ??= []).push({ bindingId: b.id, metricId, scope: b.scope, updatedAt: at, stale: false, ...(expiresAt === undefined ? {} : { expiresAt }) }); }
export async function requested(ctx: ParserContext, id: number, params?: Record<string, string>, body?: unknown) {
  ctx.signal.throwIfAborted(); const response = await ctx.request(id, params, body); checkStatus(response.status); return response;
}
export function configuredQuery(c: QuotaConnector, index: number, path: string, method: 'GET' | 'POST'): boolean {
  const q = c.query[index]; if (!q || q.method !== method) return false;
  try { return new URL(q.url).pathname.replace(/\/$/, '') .endsWith(path.replace(/\/$/, '')); } catch { return false; }
}
