export const ROUTE_FAILURE_MESSAGE = 'The operation failed. Check the host diagnostics before retrying.';
import { isCpaClaudePool } from './cpa-account.js';
import { cpaModelAccount, isCpaAccount } from './cpa-account.js';
/** Public, credential-free routing receipt shared by the host and conversation UI. */
export const ROUTE_EVENT_TYPE = 'plugin:vsp/model-route' as const;
export const ROUTE_REASON_CODES = ['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED', 'CPA_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'PROVIDER_FAILURE', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE', 'NETWORK_UNAVAILABLE', 'STICKY_FALLBACK'] as const;
export type RouteReasonCode = typeof ROUTE_REASON_CODES[number];
export type RouteKind = 'retry' | 'model-fallback' | 'channel-fallback' | 'account-switch' | 'sticky' | 'stop';
/** Fixed failure causes recognised in provider error text; the text itself is never shared. */
export const FAILURE_CAUSES = ['tls-handshake', 'connect-timeout', 'content-timeout', 'rate-limit', 'quota', 'subscription', 'auth', 'connection', 'empty', 'invalid-request', 'server'] as const;
export type FailureCause = typeof FAILURE_CAUSES[number];
export interface PolicyFailure { code: string; message?: string; status?: number; providerRetryAfterMs?: number; cause?: FailureCause }
/**
 * @param text - provider error text, already redacted. @param status - known HTTP status.
 * @returns the recognised cause, or undefined when the text names none.
 */
export function failureCause(text: string, status?: number): FailureCause | undefined {
  if (/TLS handshake|handshake upstream|SSL_ERROR|certificate/i.test(text)) return 'tls-handshake';
  if (/UND_ERR_CONNECT_TIMEOUT|connect(?:ion)? timeout|ETIMEDOUT/i.test(text)) return 'connect-timeout';
  if (/subscription.*(?:access|plan)|订阅.*(?:失效|过期)/i.test(text)) return 'subscription';
  if (/quota|usage.limit|insufficient.(?:credit|balance)|额度|余额/i.test(text)) return 'quota';
  if (/rate.limit|concurrency.limit|too many requests|cooldown/i.test(text) || status === 429) return 'rate-limit';
  if (/idle timeout|timed? ?out|TIMEOUT/i.test(text)) return 'content-timeout';
  if (/unauthori[sz]ed|forbidden|invalid.api.key|authenticat/i.test(text) || status === 401 || status === 403) return 'auth';
  if (/ECONNRESET|ECONNREFUSED|UND_ERR_SOCKET|socket hang up|terminated|unexpected EOF|other side closed|\bEOF\b/i.test(text)) return 'connection';
  if (/empty.response|EMPTY_RESPONSE/i.test(text)) return 'empty';
  if (/INVALID_REQUEST|invalid_request_error/i.test(text) || status === 400 || status === 422) return 'invalid-request';
  if (status !== undefined && status >= 500) return 'server';
  return undefined;
}
/** @param text - provider error text. @returns the HTTP status it names ("API error (500)" or a leading "500 "), if any. */
export function failureStatus(text: string): number | undefined {
  const match = /\berror \((\d{3})\)|^(\d{3})\s/i.exec(text)
  const status = match ? Number(match[1] ?? match[2]) : NaN
  return status >= 100 && status <= 599 ? status : undefined
}
export function redactRouteText(text: string, limit = 280): string {
  // Quoted JSON/object keys and quoted values must be handled together, before bare assignments.
  const keys = '(?:api[_-]?key|x-api-key|(?:access|refresh|id)[_-]?token|token|(?:client[_-]?)?secret|authorization|proxy-authorization|password|credential(?:s)?)';
  const quoted = new RegExp(String.raw`(["']?${keys}["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`, 'gi');
  const bare = new RegExp(String.raw`(["']?${keys}["']?\s*[:=]\s*)[^\s,"';&}\]]+`, 'gi');
  // Escaped opaque JSON may itself be truncated or contain further escaped quotes. Conservatively redact its sensitive value and remaining tail, rather than leaving a secret suffix.
  const escaped = new RegExp(String.raw`((?:\\+["'])${keys}(?:\\+["'])\s*[:=]\s*)(?:\\+["'])[\s\S]*`, 'gi');
  return text.replace(escaped, '$1[redacted]').replace(quoted, '$1"[redacted]"')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>;,}]+/gi, match => `${match.split(/\s/, 1)[0]} [redacted]`)
    .replace(bare, '$1[redacted]')
    .replace(/\b(?:sk-|eyJ)[A-Za-z0-9_.-]+/g, '[redacted]')
    .replace(/https?:\/\/[^\s]+/gi, url => url.replace(/([?&][^=]+)=([^&#]*)/g, '$1=[redacted]').replace(/\/\/[^/@]+@/, '//[redacted]@'))
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
export function sanitizeFailure(value: unknown): PolicyFailure {
  const outer = value && typeof value === 'object' ? value as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; failure?: unknown; providerRetryAfterMs?: unknown } : {};
  const data = outer.failure && typeof outer.failure === 'object' ? { ...outer, ...outer.failure as typeof outer } : outer;
  const raw = typeof data.code === 'string' ? data.code : typeof data.status === 'number' ? String(data.status) : typeof data.statusCode === 'number' ? String(data.statusCode) : 'UNKNOWN';
  const code = /^[a-zA-Z0-9_.:-]{1,80}$/.test(raw) ? raw : 'UNKNOWN';
  const message = typeof data.message === 'string' ? redactRouteText(data.message) : undefined;
  const status = typeof data.status === 'number' ? data.status : typeof data.statusCode === 'number' ? data.statusCode : undefined;
  const retryAfter = data.providerRetryAfterMs;
  return { code, ...(message ? { message } : {}), ...(Number.isSafeInteger(status) && status! >= 100 && status! <= 599 ? { status } : {}), ...(typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0 ? { providerRetryAfterMs: retryAfter } : {}) };
}
/** Export only a declared category and bounded numeric provider facts; never a provider's error text or opaque code. */
export function projectRouteFailure(value: unknown): PolicyFailure & { message: string } {
  const sanitized = sanitizeFailure(value), { providerRetryAfterMs, code } = sanitized;
  const reason = ROUTE_REASON_CODES.find(category => category === code) ?? safeRouteFailureCode(code);
  const stored = value && typeof value === 'object' ? (value as { cause?: unknown }).cause : undefined;
  const status = sanitized.status ?? failureStatus(sanitized.message ?? '');
  const cause = FAILURE_CAUSES.find(item => item === stored) ?? failureCause(sanitized.message ?? '', status);
  return { code: reason, message: ROUTE_FAILURE_MESSAGE,
    ...(status === undefined ? {} : { status }), ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }), ...(cause ? { cause } : {}) };
}
export interface RouteTarget { provider: string; model: string; reasoningEffort?: string; account?: string }
export interface PolicyRouteEvent {
  version: 1;
  sessionId: string;
  requested: RouteTarget;
  previous: RouteTarget;
  actual: RouteTarget;
  reasonCode: RouteReasonCode;
  at: number;
  turn: number;
  step: number;
  /** Zero-based route index in this step, not an additional model invocation. */
  attempt: number;
  kind?: RouteKind;
  /** Shareable failure category and bounded provider facts. */
  failure?: PolicyFailure;
  hint?: string;
  stickyEpoch?: { selection: number; reset: number };
}
/** Normalized UI category only; the separate sanitized failure field retains original diagnostics. */
export function safeRouteFailureCode(value: unknown): RouteReasonCode {
  if (typeof value !== 'string') return 'PROVIDER_FAILURE';
  if (value === 'POLICY_REDIRECT') return 'POLICY_REDIRECT';
  if (/^EMPTY_RESPONSE$/i.test(value)) return 'EMPTY_RESPONSE';
  if (/^(?:RATE_LIMIT|RATE_LIMITED|rate_limit_exceeded|429)$/i.test(value)) return 'RATE_LIMIT';
  if (/^(?:QUOTA|ACCOUNT_QUOTA|QUOTA_EXHAUSTED|INSUFFICIENT_QUOTA|USAGE_LIMIT|usage_limit_reached|CREDIT_EXHAUSTED|INSUFFICIENT_BALANCE)$/i.test(value)) return 'QUOTA_EXHAUSTED';
  if (/^(?:AUTH|MISSING_CREDENTIAL|INVALID_CREDENTIAL|ACCOUNT_TOKEN_INVALID|ACCOUNT_SIGN_IN_REQUIRED|UNAUTHORIZED|AUTHENTICATION_ERROR|INVALID_API_KEY|401|403)$/i.test(value)) return 'AUTH_UNAVAILABLE';
  if (/^(?:TRANSPORT|STREAM_CLOSED|INCOMPLETE_STREAM|NETWORK_ERROR|CONNECT_TIMEOUT|TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED)$/i.test(value)) return 'NETWORK_UNAVAILABLE';
  return 'PROVIDER_FAILURE';
}
export function routeFailureReason(failure: PolicyFailure): RouteReasonCode {
  const message = failure.message ?? '';
  if (/concurrency limit|too many (?:concurrent|parallel)|并发.*(?:上限|限制)/i.test(message)) return 'RATE_LIMIT';
  const rateLimited = failure.status === 429 || safeRouteFailureCode(failure.code) === 'RATE_LIMIT' || /^\s*429\b/.test(message);
  const glmUsageCode = failure.code === '1308' || /["']code["']\s*:\s*["']?1308["']?(?=[\s,}])/.test(message);
  if (rateLimited && glmUsageCode && /已达到\s*5\s*小时的使用上限/.test(message)) return 'QUOTA_EXHAUSTED';
  if (/quota (?:exhausted|exceeded)|insufficient (?:quota|balance|credit)|usage limit (?:reached|exceeded)/i.test(failure.message ?? '')) return 'QUOTA_EXHAUSTED';
  const reason = safeRouteFailureCode(failure.code);
  return reason !== 'PROVIDER_FAILURE' ? reason : failure.status ? safeRouteFailureCode(String(failure.status)) : reason;
}
export function routeTarget(value: { provider: string; model: string; reasoningEffort?: string }, isCpaPool = isCpaClaudePool): RouteTarget {
  const account = isCpaPool(value.provider) ? cpaModelAccount(value.model) : undefined;
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }), ...(account === undefined ? {} : { account }) };
}
export function parseRouteEvent(value: unknown): PolicyRouteEvent | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const validTarget = (value: unknown): value is RouteTarget => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const target = value as Record<string, unknown>;
    return typeof target.provider === 'string' && target.provider.length > 0 && target.provider.length <= 128
      && typeof target.model === 'string' && target.model.length > 0 && target.model.length <= 256
      && (target.account === undefined || isCpaAccount(target.account))
      && (target.reasoningEffort === undefined || typeof target.reasoningEffort === 'string' && target.reasoningEffort.length <= 64);
  };
  if (record.version !== 1 || typeof record.sessionId !== 'string' || !record.sessionId || record.sessionId.length > 256
    || !validTarget(record.requested) || !validTarget(record.previous) || !validTarget(record.actual)
    || !ROUTE_REASON_CODES.includes(record.reasonCode as RouteReasonCode)
    || !['at', 'turn', 'step', 'attempt'].every(key => typeof record[key] === 'number' && Number.isSafeInteger(record[key]) && (record[key] as number) >= 0)) return undefined;
  const kinds: RouteKind[] = ['retry', 'model-fallback', 'channel-fallback', 'account-switch', 'sticky', 'stop'];
  if (record.kind !== undefined && !kinds.includes(record.kind as RouteKind)) return undefined;
  const readTarget = (target: RouteTarget) => routeTarget(target, provider => target.account !== undefined || isCpaClaudePool(provider));
  return { version: 1, sessionId: record.sessionId, requested: readTarget(record.requested), previous: readTarget(record.previous), actual: readTarget(record.actual), reasonCode: record.reasonCode as RouteReasonCode, at: record.at as number, turn: record.turn as number, step: record.step as number, attempt: record.attempt as number,
    ...(record.kind ? { kind: record.kind as RouteKind } : {}),
    ...(record.failure ? { failure: projectRouteFailure(record.failure) } : {}),
    ...(record.stickyEpoch && typeof record.stickyEpoch === 'object' && ['selection', 'reset'].every(key => Number.isSafeInteger((record.stickyEpoch as Record<string, unknown>)[key]) && ((record.stickyEpoch as Record<string, number>)[key] ?? -1) >= 0) ? { stickyEpoch: record.stickyEpoch as PolicyRouteEvent['stickyEpoch'] } : {}),
  };
}
