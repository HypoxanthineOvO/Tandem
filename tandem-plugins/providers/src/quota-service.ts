import { relayQueryPaths } from './relay-usage.js';
import { createHash } from 'node:crypto';
import { failure as queryFailure, isQuotaDenial } from './quota-parsers/common.js';
import type { ParserContext, ProviderAccessModel, QuotaBinding, QuotaConnector, QuotaParser, QuotaReadResult, QueryFailure, QuerySpec, QuotaSnapshot } from './quota-types.js';

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const SECRET = /(?:auth|cookie|key|token|secret|password|credential)/i;
const FAILURE = new Set<QueryFailure>(['not-configured', 'unsupported', 'auth-required', 'forbidden', 'rate-limited', 'network', 'timeout', 'schema-mismatch', 'account-unmatched', 'not-reported']);
const DETERMINISTIC_FAILURE = new Set<QueryFailure>(['not-configured', 'unsupported', 'account-unmatched', 'auth-required', 'forbidden']);
const TRANSIENT_FAILURE = new Set<QueryFailure>(['network', 'timeout', 'rate-limited']);
const RETAINABLE_FAILURE = new Set<QueryFailure>([...TRANSIENT_FAILURE, 'schema-mismatch']);
const BACKOFF_MS = [30_000, 60_000, 300_000] as const;
class QueryError extends Error {
  constructor(readonly reason: QueryFailure, readonly retryAfter = 0) { super(reason); }
}
export interface QuotaServiceOptions {
  model(): ProviderAccessModel;
  parser(id: string, version: number): QuotaParser | undefined;
  fetch: typeof fetch;
  queryFetch?(connector: QuotaConnector, query: QuerySpec, url: URL): typeof fetch;
  /** Existing official/legacy credential owners may select their already-authorized per-account proxy. */
  admitOwner?(connector: QuotaConnector, binding: QuotaBinding): void;
  ownerFetch?(connector: QuotaConnector, binding: QuotaBinding, signal: AbortSignal): Promise<typeof fetch>;
  resolveCredential(ref: string): Promise<string | undefined>;
  readCodexPoolSnapshot?(signal: AbortSignal): Promise<unknown>;
  /** Monotonically changes on owner credential events, never a secret value. */
  generation?(connector: QuotaConnector, bindings: readonly QuotaBinding[]): string | number;
  access?(connector: QuotaConnector, binding: QuotaBinding, signal: AbortSignal): ReturnType<NonNullable<ParserContext['access']>>;
  legacyBinding?(binding: QuotaBinding): Record<string, unknown> | undefined;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  maxResponseBytes?: number;
  onRevision?(revision: number): void;
}
interface Entry { key: string; connector: QuotaConnector; result?: QuotaReadResult; inflight?: Promise<QuotaReadResult>; controller?: AbortController; lastManual?: number; nextAttempt?: number; failures?: number }
const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  signal.addEventListener('abort', abort, { once: true });
});
const unavailable = (reason: QueryFailure, now: number): QuotaReadResult => ({ state: 'unavailable', snapshots: [], checkedAt: now, failures: [{ reason }] });
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const str = (value: unknown): value is string => typeof value === 'string' && value.length <= 512;
/** Parser output is untrusted. Copy standard fields only; never cache its raw response/error. */
export function sanitizeQuotaResult(result: QuotaReadResult, connector: QuotaConnector, bindings: readonly QuotaBinding[], now: number): QuotaReadResult {
  const ids = new Set(bindings.map(binding => binding.id));
  const snapshots: QuotaSnapshot[] = [];
  for (const raw of Array.isArray(result?.snapshots) ? result.snapshots.slice(0, 256) : []) {
    if (!raw || !ids.has(raw.bindingId) || raw.connectorId !== connector.id || !str(raw.id) || !str(raw.metricId) || !finite(raw.fetchedAt) || raw.updatedAt !== null && !finite(raw.updatedAt) || !['reported', 'estimated'].includes(raw.provenance) || !['upstream-subscription', 'gateway-budget', 'spend'].includes(raw.sourceKind)) continue;
    const binding = bindings.find(binding => binding.id === raw.bindingId)!;
    const base = { id: raw.id, connectorId: connector.id, bindingId: binding.id, metricId: raw.metricId, scope: structuredClone(binding.scope), sourceKind: raw.sourceKind,
      updatedAt: raw.updatedAt !== null && raw.updatedAt > now ? now : raw.updatedAt, fetchedAt: Math.min(raw.fetchedAt, now), stale: raw.stale === true || raw.updatedAt === null, provenance: raw.provenance,
      ...(['age', 'refresh-failed', 'upstream-cached', 'window-ended'].includes(raw.staleReason ?? '') ? { staleReason: raw.staleReason } : {}),
      ...(['official', 'gateway', 'relay'].includes(raw.budgetOwner ?? '') ? { budgetOwner: raw.budgetOwner } : {}),
      ...(finite(raw.resetAt) ? { resetAt: raw.resetAt } : {}),
      ...(raw.window && str(raw.window.id) && str(raw.window.label) ? { window: { id: raw.window.id, label: raw.window.label, ...(finite(raw.window.startAt) ? { startAt: raw.window.startAt } : {}), ...(finite(raw.window.endAt) ? { endAt: raw.window.endAt } : {}) } } : {}),
      ...(Array.isArray(raw.modelIds) && raw.modelIds.every(str) ? { modelIds: raw.modelIds.slice(0, 256) } : {}),
    };
    if (raw.kind === 'ratio' && raw.denomination?.unit === 'percent' && finite(raw.remainingPercent) && raw.remainingPercent >= 0 && raw.remainingPercent <= 100 && (raw.usedPercent === undefined || finite(raw.usedPercent) && raw.usedPercent >= 0 && raw.usedPercent <= 100)) {
      snapshots.push({ ...base, kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: raw.remainingPercent, ...(raw.usedPercent === undefined ? {} : { usedPercent: raw.usedPercent }) });
    } else if ((raw.kind === 'balance' || raw.kind === 'usage') && raw.denomination && ['money', 'points', 'tokens', 'requests'].includes(raw.denomination.unit)) {
      const unit = raw.denomination;
      if (unit.unit === 'money' && !str(unit.currency) || unit.unit === 'points' && !str(unit.label)) continue;
      const denomination = unit.unit === 'money' ? { unit: 'money' as const, currency: unit.currency } : unit.unit === 'points' ? { unit: 'points' as const, label: unit.label } : { unit: unit.unit, ...(str(unit.label) ? { label: unit.label } : {}) };
      if (raw.kind === 'usage' && finite(raw.used) && ['upstream-total', 'gateway-only', 'local-only'].includes(raw.coverage)) snapshots.push({ ...base, kind: 'usage', denomination, used: raw.used, coverage: raw.coverage });
      if (raw.kind === 'balance' && finite(raw.remaining)) snapshots.push({ ...base, kind: 'balance', denomination, remaining: raw.remaining,
        ...(finite(raw.limit) ? { limit: raw.limit } : {}), ...(finite(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
        ...(raw.group && str(raw.group.id) ? { group: { id: raw.group.id, ...(str(raw.group.name) ? { name: raw.group.name } : {}) } } : {}),
        ...(raw.multiplier && finite(raw.multiplier.value) && raw.multiplier.value > 0 && ['group', 'model', 'token'].includes(raw.multiplier.appliesTo) && str(raw.multiplier.basis) && ['reported', 'configured'].includes(raw.multiplier.origin) ? { multiplier: { value: raw.multiplier.value, appliesTo: raw.multiplier.appliesTo, basis: raw.multiplier.basis, origin: raw.multiplier.origin, ...(str(raw.multiplier.modelId) ? { modelId: raw.multiplier.modelId } : {}) } } : {}),
        ...(raw.equivalent && finite(raw.equivalent.value) && str(raw.equivalent.basis) ? { equivalent: { value: raw.equivalent.value, basis: raw.equivalent.basis } } : {}),
      });
    }
  }
  const failures = (Array.isArray(result?.failures) ? result.failures.slice(0, 256) : []).filter(f => f && FAILURE.has(f.reason) && (f.bindingId === undefined || ids.has(f.bindingId))).map(f => ({ reason: f.reason, ...(f.bindingId === undefined ? {} : { bindingId: f.bindingId }), ...(str(f.metricId) ? { metricId: f.metricId } : {}) }));
  if (snapshots.length !== (result?.snapshots?.length ?? 0)) failures.push({ reason: 'schema-mismatch' });
  const unbounded = (Array.isArray(result?.unbounded) ? result.unbounded.slice(0, 256) : []).filter(u => u && ids.has(u.bindingId) && str(u.metricId) && (u.updatedAt === null || finite(u.updatedAt))).map(u => ({ bindingId: u.bindingId, metricId: u.metricId, scope: structuredClone(bindings.find(b => b.id === u.bindingId)!.scope), updatedAt: u.updatedAt !== null && u.updatedAt > now ? now : u.updatedAt, stale: u.stale === true || u.updatedAt === null, ...(finite(u.expiresAt) ? { expiresAt: u.expiresAt } : {}) }));
  const has = snapshots.length > 0 || unbounded.length > 0;
  return { state: has ? failures.length || result.state !== 'ready' ? 'partial' : 'ready' : 'unavailable', snapshots, checkedAt: now, failures, ...(unbounded.length ? { unbounded } : {}) };
}

/** Exact explicit origin and read-only parser operations; no general management proxy. */
export function validateQuotaQuery(connector: QuotaConnector, query: QuerySpec, queryId: number): URL {
  let url: URL;
  try { url = new URL(query.url); } catch { throw new QueryError('not-configured'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || [...url.searchParams.keys()].some(k => SECRET.test(k)) || !query.allowedOrigins.some(origin => { try { return new URL(origin).origin === origin && origin === url.origin; } catch { return false; } })) throw new QueryError('forbidden');
  // Remote plaintext is not an implicitly approved credential transport; local services remain supported.
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new QueryError('forbidden');
  if (connector.parser.id === 'newapi-balance') {
    let path: string | undefined;
    try { path = relayQueryPaths(connector.parser.apiProfile === 'account' ? 'account' : 'token', connector.parserOptions)[queryId]; }
    catch { throw new QueryError('not-configured'); }
    if (!path || query.method !== 'GET' || !url.pathname.endsWith(path)) throw new QueryError('forbidden');
  } else if (connector.parser.id === 'cpa') {
    const v8 = connector.parser.apiProfile === 'v8', prefix = v8 ? '/v8/management/' : '/v0/management/';
    if (!['v8', 'v0-compat'].includes(connector.parser.apiProfile ?? '') || queryId > 1 || query.method !== (queryId === 0 ? 'GET' : 'POST') || !url.pathname.endsWith(prefix + (queryId === 0 ? v8 ? 'credentials' : 'auth-files' : v8 ? 'requests/api-call' : 'api-call'))) throw new QueryError('forbidden');
  } else throw new QueryError('unsupported');
  return url;
}
const OFFICIAL = new Map<string, string[]>([
  ['official-openai-codex', ['https://chatgpt.com/backend-api/wham/usage']],
  ['official-anthropic', ['https://api.anthropic.com/api/oauth/usage']], ['legacy-cpa-file', ['https://api.anthropic.com/api/oauth/usage']],
  ['official-deepseek', ['https://api.deepseek.com/user/balance']],
  ['official-kimi', ['https://api.kimi.ai/coding/v1/usages', 'https://api.kimi.com/coding/v1/usages']],
  ['official-glm', ['https://api.z.ai/api/monitor/usage/quota/limit', 'https://open.bigmodel.cn/api/monitor/usage/quota/limit']],
  ['official-minimax', ['https://api.minimax.io/v1/token_plan/remains', 'https://api.minimax.cn/v1/token_plan/remains']],
  ['official-devin', ['https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus']],
  ['official-google-antigravity', ['https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels']],
]);

/** Read-only owner sampling at the shared read boundary. Only digests survive the probe. */
export function createQuotaGenerationProbe(options: Pick<QuotaServiceOptions, 'resolveCredential' | 'access' | 'queryFetch' | 'admitOwner'>) {
  const fingerprints = new Map<string, string>(), inflight = new Map<string, Promise<void>>(), controllers = new Set<AbortController>();
  const epochs = new Map<string, number>(), latestProbe = new Map<string, string>();
  let disposed = false, globalEpoch = 0;
  return {
    generation(connector: QuotaConnector): string { return fingerprints.get(connector.id) ?? 'unknown'; },
    async sample(model: ProviderAccessModel, filter?: string | ReadonlySet<string>): Promise<void> {
      if (disposed) return;
      const matchesFilter = (c: QuotaConnector) => !filter ? true : typeof filter === 'string' ? c.bindingIds.includes(filter) : filter.has(c.id) || c.bindingIds.some(id => filter.has(id));
      await Promise.all(model.connectors.filter(c => c.enabled && c.parser.id !== 'codex-pool-snapshot' && model.sources.some(s => s.id === c.sourceId && s.enabled) && matchesFilter(c)).map(connector => {
        const bindings = model.bindings.filter(b => b.connectorId === connector.id);
        const connections = model.sources.find(s => s.id === connector.sourceId)?.inference.filter(c => bindings.some(b => b.connectionIds.includes(c.connectionId))) ?? [];
        const epoch = epochs.get(connector.id) ?? 0, atGlobalEpoch = globalEpoch;
        const key = hash([connector, bindings, connections, epoch, atGlobalEpoch]);
        latestProbe.set(connector.id, key);
        const pending = inflight.get(key); if (pending) return pending;
        const probe = (async () => {
          const controller = new AbortController(); controllers.add(controller);
          const timer = setTimeout(() => controller.abort(new QueryError('timeout')), Math.max(1, connector.refresh.timeoutMs));
          try {
            const owners = async () => {
              for (const binding of bindings) options.admitOwner?.(connector, binding);
              connector.query.forEach((query, id) => options.queryFetch?.(connector, query, validateQuotaQuery(connector, query, id)));
              const refs = [...new Set([connector.managementCredentialRef, ...connections.map(c => c.credentialRef), ...connector.query.flatMap(q => Object.values(q.headers).flatMap(h => 'credentialRef' in h ? [h.credentialRef] : []))].filter((r): r is string => !!r))].sort();
              const values = await Promise.all(refs.map(async ref => [ref, await options.resolveCredential(ref) ?? null]));
              controller.signal.throwIfAborted();
              const samplesAccess = OFFICIAL.has(connector.parser.id) && bindings.length === 1 && options.access !== undefined;
              const access = samplesAccess ? await options.access!(connector, bindings[0]!, controller.signal) : undefined;
              if (samplesAccess && !access) throw new QueryError('auth-required');
              return hash([values, access?.token ?? null, access?.projectId ?? null]);
            };
            const fingerprint = await Promise.race([owners(), new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))]);
            if (!disposed && latestProbe.get(connector.id) === key) fingerprints.set(connector.id, fingerprint);
          } catch (error) {
            const reason = queryFailure(error);
            // A verified denial invalidates the old owner even if the actual fetch is in backoff.
            if (!disposed && latestProbe.get(connector.id) === key && isQuotaDenial(reason)) fingerprints.set(connector.id, `denied:${reason}`);
          }
          finally { clearTimeout(timer); controllers.delete(controller); }
        })().finally(() => { if (inflight.get(key) === probe) inflight.delete(key); });
        inflight.set(key, probe); return probe;
      }));
    },
    invalidate(connectorIds?: Iterable<string>): void {
      if (!connectorIds) { fingerprints.clear(); latestProbe.clear(); epochs.clear(); globalEpoch++; return; }
      for (const id of connectorIds) {
        fingerprints.delete(id);
        latestProbe.delete(id);
        epochs.set(id, (epochs.get(id) ?? 0) + 1);
      }
    },
    dispose(): void { disposed = true; for (const controller of controllers) controller.abort(); fingerprints.clear(); inflight.clear(); latestProbe.clear(); epochs.clear(); },
  };
}

export function createQuotaService(options: QuotaServiceOptions) {
  const now = options.now ?? Date.now, sleep = options.sleep ?? pause;
  const entries = new Map<string, Entry>();
  let revision = 0, disposed = false;
  const changed = () => { revision++; options.onRevision?.(revision); };
  function entry(connector: QuotaConnector, bindings: readonly QuotaBinding[], source: ProviderAccessModel['sources'][number] | undefined): Entry {
    const connectionIds = new Set(bindings.flatMap(binding => binding.connectionIds));
    const identity = source?.inference.filter(connection => connectionIds.has(connection.connectionId));
    const key = hash([connector, bindings, identity, options.generation?.(connector, bindings) ?? 0]);
    let value = entries.get(connector.id);
    if (!value || value.key !== key) {
      value?.controller?.abort();
      value = { key, connector: structuredClone(connector) }; entries.set(connector.id, value); changed();
    }
    return value;
  }
  function aged(result: QuotaReadResult, connector: QuotaConnector): QuotaReadResult {
    const at = now();
    const snapshots = result.snapshots.filter(s => at - (s.updatedAt ?? s.fetchedAt) < connector.refresh.maxStaleMs && (s.resetAt === undefined || s.resetAt > at) && (s.window?.endAt === undefined || s.window.endAt > at) && (s.kind !== 'balance' || s.expiresAt === undefined || s.expiresAt > at)).map(s => {
      const stale = s.stale || s.updatedAt === null || at - s.updatedAt >= connector.refresh.freshForMs;
      return stale && !s.stale ? { ...s, stale: true, staleReason: 'age' as const } : s;
    });
    const unbounded = result.unbounded?.filter(u => at - (u.updatedAt ?? result.checkedAt) < connector.refresh.maxStaleMs && (u.expiresAt === undefined || u.expiresAt > at)).map(u => ({ ...u, stale: u.stale || u.updatedAt === null || at - u.updatedAt >= connector.refresh.freshForMs }));
    const has = snapshots.length > 0 || !!unbounded?.length;
    return { ...result, snapshots, ...(unbounded ? { unbounded } : {}), state: has ? snapshots.some(s => s.stale) || unbounded?.some(u => u.stale) ? 'partial' : result.state : 'unavailable' };
  }
  function isFresh(value: Entry, previous: QuotaReadResult, at: number): boolean {
    if (!value.result || at - previous.checkedAt >= value.connector.refresh.intervalMs) return false;
    if (previous.failures.some(f => TRANSIENT_FAILURE.has(f.reason))) return false;
    if (previous.state === 'ready') return previous.snapshots.every(s => !s.stale) && (!previous.unbounded || previous.unbounded.every(u => !u.stale));
    if (previous.state === 'partial') return previous.snapshots.some(s => !s.stale) || (previous.unbounded?.some(u => !u.stale) ?? false);
    if (previous.failures.length > 0 && previous.failures.every(f => DETERMINISTIC_FAILURE.has(f.reason))) return true;
    return at - previous.checkedAt < Math.min(value.connector.refresh.intervalMs, 60_000);
  }
  function view(value: Entry, source?: ProviderAccessModel['sources'][number]): QuotaReadResult {
    if (!value.connector.enabled || (source !== undefined && !source.enabled)) return unavailable('not-configured', value.result?.checkedAt ?? 0);
    if (value.connector.parser.id === 'newapi-balance' && value.connector.query.length === 0) return unavailable('not-configured', value.result?.checkedAt ?? 0);
    if (!value.result) return { state: 'unavailable', snapshots: [], checkedAt: 0, failures: [] };
    const result = aged(value.result, value.connector);
    if (JSON.stringify(result) !== JSON.stringify(value.result)) { value.result = result; changed(); }
    return structuredClone(result);
  }
  async function boundedResponse(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    const max = options.maxResponseBytes ?? 262_144;
    const length = Number(response.headers.get('content-length'));
    if (length > max) { await response.body?.cancel(); throw new QueryError('schema-mismatch'); }
    const reader = response.body?.getReader(); if (!reader) return new Uint8Array();
    const chunks: Uint8Array[] = []; let bytes = 0;
    try { while (true) { signal.throwIfAborted(); const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > max) throw new QueryError('schema-mismatch'); chunks.push(chunk.value); } }
    finally { await reader.cancel().catch(() => {}); }
    return Buffer.concat(chunks);
  }
  async function execute(value: Entry, bindings: readonly QuotaBinding[], parser: QuotaParser): Promise<{ result: QuotaReadResult; retryAfter: number }> {
    const connector = value.connector, controller = new AbortController(); value.controller = controller;
    const timer = setTimeout(() => controller.abort(new QueryError('timeout')), Math.max(1, connector.refresh.timeoutMs));
    const signal = controller.signal;
    type Failure = QuotaReadResult['failures'][number];
    let lastResult: QuotaReadResult | undefined, retryAfter = 0, denied: QueryFailure | undefined;
    const denials = new Map<string, Failure>();
    const failureKey = (f: Failure) => JSON.stringify([f.bindingId, f.metricId, f.reason]);
    const matches = (f: Failure, sample: { bindingId: string; metricId: string }) => (!f.bindingId || f.bindingId === sample.bindingId) && (!f.metricId || f.metricId === sample.metricId);
    function withoutDenied(result: QuotaReadResult, hard: readonly Failure[]): QuotaReadResult {
      const snapshots = result.snapshots.filter(sample => !hard.some(f => matches(f, sample)));
      const unbounded = result.unbounded?.filter(sample => !hard.some(f => matches(f, sample)));
      return { ...result, snapshots, unbounded, state: snapshots.length || unbounded?.length ? 'partial' : 'unavailable' };
    }
    function rememberDenial(failure: Failure) {
      if (!isQuotaDenial(failure.reason) || signal.aborted) return;
      const key = failureKey(failure);
      if (denials.has(key)) return;
      denials.set(key, failure);
      if (disposed || entries.get(connector.id) !== value || !value.result) return;
      // Make the denial visible even if a sibling keeps the refresh in flight.
      const previous = withoutDenied(value.result, [failure]);
      value.result = { ...previous, failures: [failure, ...previous.failures.filter(f => failureKey(f) !== key)] };
      changed();
    }
    const http = async (url: string, init: RequestInit, fetcher = options.fetch): Promise<Response> => {
      const response = await fetcher(url, { ...init, redirect: 'error', signal });
      if (response.status === 401 || response.status === 403) {
        denied = response.status === 401 ? 'auth-required' : 'forbidden';
        rememberDenial({ reason: denied });
      }
      if (response.status === 429) {
        const header = response.headers.get('retry-after'), numeric = Number(header);
        retryAfter = Math.max(retryAfter, header ? Number.isFinite(numeric) ? numeric * 1000 : Math.max(0, Date.parse(header) - now()) || 0 : 0);
        value.nextAttempt = now() + Math.max(retryAfter, connector.refresh.minManualIntervalMs);
      }
      const body = await boundedResponse(response, signal);
      return new Response(body.length ? body as BodyInit : null, { status: response.status, statusText: '', headers: { 'content-type': 'application/json' } });
    };
    const ctx: ParserContext = {
      connector, bindings, now: now(), signal,
      reportDenial(bindingId, reason) {
        if (bindings.some(binding => binding.id === bindingId)) rememberDenial({ bindingId, reason });
      },
      ...(connector.parser.id === 'codex-pool-snapshot' && options.readCodexPoolSnapshot
        ? { codexPoolSnapshot: () => options.readCodexPoolSnapshot!(signal) } : {}),
      request: async (id, params, body) => {
        const query = connector.query[id]; if (!query) throw new QueryError('not-configured');
        const url = validateQuotaQuery(connector, query, id);
        if (query.networkProfileRef && !options.queryFetch) throw new QueryError('unsupported');
        const fetcher = options.queryFetch?.(connector, query, url) ?? options.fetch;
        // Substitution is data-only, never a host/path override. CPA uses auth_index in the body.
        if (params) for (const [key, item] of Object.entries(params)) { if (key !== 'auth_index' || !bindings.some(b => b.externalAccountRef === item)) throw new QueryError('account-unmatched'); }
        const headers: Record<string, string> = { accept: 'application/json' };
        for (const [name, header] of Object.entries(query.headers)) {
          if (/^(?:host|cookie|set-cookie|origin|referer|connection|content-length|proxy-authorization|sec-)/i.test(name) || SECRET.test(name) && 'literal' in header) throw new QueryError('forbidden');
          if ('literal' in header) headers[name] = header.literal;
          else { const secret = await options.resolveCredential(header.credentialRef); if (!secret) throw new QueryError('auth-required'); headers[name] = (header.prefix ?? '') + secret; }
        }
        const payload = body ?? query.body;
        if (connector.parser.id === 'cpa' && id === 1) {
          const data = payload as Record<string, unknown> | undefined;
          if (!data || data.method !== 'GET' || !['https://api.anthropic.com/api/oauth/usage', 'https://chatgpt.com/backend-api/wham/usage'].includes(String(data.url)) || !bindings.some(b => b.externalAccountRef === data.auth_index)) throw new QueryError('forbidden');
        }
        if (payload !== undefined) headers['content-type'] = 'application/json';
        const response = await http(url.href, { method: query.method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }, fetcher);
        if (response.status === 401 || response.status === 403) throw new QueryError(denied!);
        if (response.status === 429) throw new QueryError('rate-limited', retryAfter);
        if (response.status >= 500) throw new QueryError('network');
        let result: unknown; try { result = await response.json(); } catch { throw new QueryError('schema-mismatch'); }
        return { status: response.status, body: result, receivedAt: now() };
      },
      access: OFFICIAL.has(connector.parser.id) && bindings.length === 1 && options.access ? () => {
        options.admitOwner?.(connector, bindings[0]!);
        return options.access!(connector, bindings[0]!, signal);
      } : undefined,
      fetch: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const expected = ['official-devin', 'official-google-antigravity'].includes(connector.parser.id) ? 'POST' : 'GET';
        if (!OFFICIAL.get(connector.parser.id)?.includes(url) || method !== expected) throw new QueryError('forbidden');
        for (const binding of bindings) options.admitOwner?.(connector, binding);
        const fetcher = bindings.length === 1 && options.ownerFetch ? await options.ownerFetch(connector, bindings[0]!, signal) : options.fetch;
        return http(url, init ?? {}, fetcher);
      },
      ...(OFFICIAL.has(connector.parser.id) || connector.parser.id === 'official-xiaomi' ? { legacy: { binding: bindings.length === 1 ? options.legacyBinding?.(bindings[0]!) : undefined, resolveCredential: options.resolveCredential } } : {}),
    };
    try {
      for (let attempt = 0; attempt < Math.min(10, Math.max(1, connector.refresh.retry.attempts)); attempt++) {
        try {
          const result = sanitizeQuotaResult(await Promise.race([parser.read({ ...ctx, now: now() }), new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); })]), connector, bindings, now());
          for (const item of result.failures) rememberDenial(item);
          if (denied) return { result: retain(unavailable(denied, now())), retryAfter };
          if (!result.failures.some(f => TRANSIENT_FAILURE.has(f.reason)) || result.state !== 'unavailable') return { result: retain(result), retryAfter };
          lastResult = result;
        } catch (error) {
          if (denied) return { result: retain(unavailable(denied, now())), retryAfter };
          const reason = signal.aborted ? 'timeout' : queryFailure(error);
          lastResult = unavailable(reason, now());
          if (signal.aborted) break;
          if (!TRANSIENT_FAILURE.has(reason)) return { result: retain(lastResult), retryAfter };
        }
        if (attempt + 1 < Math.min(10, connector.refresh.retry.attempts)) {
          const delay = Math.max(retryAfter, connector.refresh.retry.baseDelayMs * 2 ** attempt) + Math.floor((options.random ?? Math.random)() * 250);
          await sleep(delay, signal);
        }
      }
      return { result: retain(lastResult ?? unavailable(signal.aborted ? 'timeout' : 'network', now())), retryAfter };
    } catch (error) { return { result: retain(unavailable(signal.aborted ? 'timeout' : queryFailure(error), now())), retryAfter }; }
    finally { clearTimeout(timer); }
    function retain(result: QuotaReadResult): QuotaReadResult {
      const all = [...new Map([...denials.values(), ...result.failures].map(f => [failureKey(f), f])).values()];
      const hard = all.filter(f => isQuotaDenial(f.reason));
      const soft = all.filter(f => RETAINABLE_FAILURE.has(f.reason));
      const checked = hard.length ? withoutDenied(result, hard) : result;
      const clean = { ...checked, failures: all };
      if (!soft.length || !value.result) return clean;
      const failed = (sample: { bindingId: string; metricId: string }) => soft.some(f => matches(f, sample)) && !hard.some(f => matches(f, sample));
      const previous = aged(value.result, connector);
      const currentIds = new Set(clean.snapshots.map(sample => sample.id));
      const metricKey = (sample: { bindingId: string; metricId: string }) => JSON.stringify([sample.bindingId, sample.metricId]);
      const currentBounded = new Set(clean.snapshots.map(metricKey));
      const currentUnbounded = new Set(clean.unbounded?.map(metricKey));
      const old = previous.snapshots.filter(s => !currentIds.has(s.id) && !currentUnbounded.has(metricKey(s)) && failed(s)).map(s => ({ ...s, stale: true, staleReason: 'refresh-failed' as const }));
      const oldUnbounded = (previous.unbounded ?? []).filter(u => u.updatedAt !== null && !currentBounded.has(metricKey(u)) && !currentUnbounded.has(metricKey(u)) && failed(u)).map(u => ({ ...u, stale: true }));
      if (!old.length && !oldUnbounded.length) return clean;
      return { ...clean, snapshots: [...clean.snapshots, ...old], ...(oldUnbounded.length ? { unbounded: [...(clean.unbounded ?? []), ...oldUnbounded] } : {}), state: 'partial' };
    }
  }
  function sync(model = options.model()) {
    const live = new Set(model.connectors.map(c => c.id));
    const sources = new Map(model.sources.map(s => [s.id, s]));
    const byConnector = new Map<string, QuotaBinding[]>();
    for (const binding of model.bindings) {
      const group = byConnector.get(binding.connectorId);
      if (group) group.push(binding);
      else byConnector.set(binding.connectorId, [binding]);
    }
    for (const [id, value] of entries) if (!live.has(id)) { value.controller?.abort(); entries.delete(id); changed(); }
    return model.connectors.map(connector => {
      const bindings = byConnector.get(connector.id) ?? [];
      const source = sources.get(connector.sourceId);
      return { connector, bindings, source, value: entry(connector, bindings, source) };
    });
  }
  return {
    get revision() { return revision; },
    peek(model?: ProviderAccessModel): Map<string, QuotaReadResult> { return new Map(sync(model).map(({ connector, source, value }) => [connector.id, view(value, source)])); },
    staleConnectorIds(bindingIds?: ReadonlySet<string>, model?: ProviderAccessModel): string[] {
      if (disposed) return [];
      const at = now();
      return sync(model)
        .filter(({ connector, bindings, source, value }) =>
          connector.enabled && Boolean(source?.enabled) &&
          !(connector.parser.id === 'newapi-balance' && connector.query.length === 0) &&
          (!bindingIds || bindings.some(b => bindingIds.has(b.id))) &&
          !value.inflight && at >= (value.nextAttempt ?? 0) &&
          !isFresh(value, view(value, source), at))
        .map(({ connector }) => connector.id);
    },
    isRefreshing(bindingIds?: ReadonlySet<string>): boolean {
      if (disposed) return false;
      for (const value of entries.values()) {
        if (!value.inflight) continue;
        if (!bindingIds || value.connector.bindingIds.some(id => bindingIds.has(id))) return true;
      }
      return false;
    },
    async read(input: { manual?: boolean; bindingId?: string; bindingIds?: ReadonlySet<string> } = {}): Promise<Map<string, QuotaReadResult>> {
      if (disposed) return new Map();
      const selected = sync().filter(item =>
        (!input.bindingId || item.bindings.some(b => b.id === input.bindingId)) &&
        (!input.bindingIds || item.bindings.some(b => input.bindingIds!.has(b.id))));
      return new Map(await Promise.all(selected.map(async ({ connector, bindings, source, value }): Promise<[string, QuotaReadResult]> => {
        const missing = (reason: QueryFailure): [string, QuotaReadResult] => {
          const at = now();
          if (value.result && value.result.state === 'unavailable' && value.result.failures.length === 1 && value.result.failures[0]?.reason === reason && at - value.result.checkedAt < connector.refresh.intervalMs) {
            return [connector.id, structuredClone(value.result)];
          }
          const result = unavailable(reason, at);
          value.result = result; changed();
          return [connector.id, structuredClone(result)];
        };
        if (!connector.enabled || !source?.enabled) return missing('not-configured');
        if (connector.parser.id === 'newapi-balance' && connector.query.length === 0) return missing('not-configured');
        const parser = options.parser(connector.parser.id, connector.parser.version);
        if (!parser) return missing('unsupported');
        if (parser.validate(connector).errors.length) return missing('not-configured');
        if (value.inflight) return [connector.id, await value.inflight];
        const previous = view(value, source), at = now();
        if (at < (value.nextAttempt ?? 0) || input.manual && value.lastManual !== undefined && at - value.lastManual < connector.refresh.minManualIntervalMs || !input.manual && isFresh(value, previous, at)) return [connector.id, previous];
        if (input.manual) value.lastManual = at;
        let outcome: QuotaReadResult | undefined, lastRetryAfter = 0;
        const promise = execute(value, bindings, parser).then(({ result, retryAfter }) => {
          lastRetryAfter = retryAfter;
          outcome = result;
          if (entries.get(connector.id) !== value || disposed) return unavailable('not-reported', now());
          if (JSON.stringify(result) !== JSON.stringify(value.result)) { value.result = result; changed(); }
          return view(value, source);
        }).finally(() => {
          if (entries.get(connector.id) === value && !disposed) {
            const finishedAt = now();
            const transient = outcome ? outcome.failures.some(f => TRANSIENT_FAILURE.has(f.reason)) : true;
            if (transient) {
              const count = (value.failures ?? 0) + 1;
              value.failures = count;
              const backoff = BACKOFF_MS[Math.min(count - 1, BACKOFF_MS.length - 1)]!;
              value.nextAttempt = finishedAt + Math.max(backoff, lastRetryAfter, 1000, connector.refresh.minManualIntervalMs);
            } else {
              value.failures = 0;
              value.nextAttempt = finishedAt + Math.max(lastRetryAfter, 1000, connector.refresh.minManualIntervalMs);
            }
          }
          if (value.inflight === promise) value.inflight = undefined;
        });
        value.inflight = promise;
        return [connector.id, await promise];
      })));
    },
    invalidate(connectorIds?: Iterable<string>): void {
      if (!connectorIds) {
        for (const value of entries.values()) value.controller?.abort();
        entries.clear(); changed();
        return;
      }
      let removed = false;
      for (const id of connectorIds) {
        const value = entries.get(id);
        if (value) { value.controller?.abort(); entries.delete(id); removed = true; }
      }
      if (removed) changed();
    },
    dispose(): void { disposed = true; for (const value of entries.values()) value.controller?.abort(); entries.clear(); },
  };
}
