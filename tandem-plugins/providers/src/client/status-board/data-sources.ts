/**
 * Every Host read and write the status board performs. Panels never call RPC directly,
 * so backend transitions (TODO markers below) change only this module.
 */
import { createInFlightDedupe } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConsoleV3View } from '../../console-v3-contract.js';
import type { QuotaAccountReadings } from '../../quota-types.js';
import type { SourceHealthAttempt } from '../../source-health-attempts.js';
import { clearViewCache, readViewCache, writeViewCache } from '../view-cache.js';

/** The authenticated connection RPC the plugin receives. */
export interface StatusRpc { call(channel: string, method: string, payload: unknown, signal?: AbortSignal): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> }

/** A business result: Host-reported failures keep their stable code for the details row. */
export type Result<T> = { ok: true; value: T } | { ok: false; code: string };

export const STATUS_REUSE_MS = 30_000;
const STATUS_DISPLAY_MS = 10 * 60_000;
const CONSOLE_VIEW_KEY = 'status-console';
const ACCOUNTS_VIEW_KEY = 'status-accounts';

interface SwrEntry<T> { value: T; fetchedAt: number }
const rpcDedupes = new WeakMap<StatusRpc, ReturnType<typeof createInFlightDedupe>>();
const consoleMemCache = new WeakMap<StatusRpc, SwrEntry<ConsoleV3View>>();
const accountsMemCache = new WeakMap<StatusRpc, Map<string, SwrEntry<SourceAccountsView>>>();
const healthMemCache = new WeakMap<StatusRpc, Map<string, SwrEntry<SourceHealthView>>>();
const lifecycleMemCache = new WeakMap<StatusRpc, SwrEntry<LifecycleStatus>>();
const defaultDedupe = createInFlightDedupe();

function dedupeFor(rpc?: StatusRpc) {
  if (!rpc) return defaultDedupe;
  let instance = rpcDedupes.get(rpc);
  if (!instance) { instance = createInFlightDedupe(); rpcDedupes.set(rpc, instance); }
  return instance;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function cast<T>(value: Record<string, unknown>): T { return value as T; }

/** Call one endpoint whose value is itself `{ok, ...}` or `{ok, value}`. Transport failures become `TRANSPORT`. */
async function callResult(rpc: StatusRpc, method: string, payload: unknown, signal?: AbortSignal): Promise<Result<Record<string, unknown>>> {
  let response: Awaited<ReturnType<StatusRpc['call']>>;
  try { response = await (signal ? rpc.call('/api', method, payload, signal) : rpc.call('/api', method, payload)); }
  catch (error) { return { ok: false, code: !signal && error instanceof Error && error.message ? error.message : 'TRANSPORT' }; }
  if (!response.ok) return { ok: false, code: response.error?.code ?? 'TRANSPORT' };
  const value = record(response.value);
  if (!value) return { ok: false, code: 'INVALID_RESPONSE' };
  if (value.ok === false) return { ok: false, code: typeof value.code === 'string' ? value.code : 'UNKNOWN' };
  return { ok: true, value };
}

/** Peek the warm in-memory or sessionStorage console cache. */
export function peekConsoleCache(rpc: StatusRpc, now = Date.now()): { value: ConsoleV3View; fetchedAt: number; fresh: boolean } | undefined {
  const mem = consoleMemCache.get(rpc);
  if (mem) return { value: mem.value, fetchedAt: mem.fetchedAt, fresh: now - mem.fetchedAt < STATUS_REUSE_MS };
  const stored = readViewCache<ConsoleV3View>(CONSOLE_VIEW_KEY, STATUS_DISPLAY_MS, now);
  return stored ? { value: stored.value, fetchedAt: stored.savedAt, fresh: false } : undefined;
}

export function invalidateConsoleCache(rpc: StatusRpc): void {
  consoleMemCache.delete(rpc);
  clearViewCache(CONSOLE_VIEW_KEY);
}

/** Read the console projection once per caller burst (entry, manual refresh, return to foreground). */
export function readConsole(rpc: StatusRpc, force = false): Promise<Result<ConsoleV3View>> {
  const mem = !force ? consoleMemCache.get(rpc) : undefined;
  if (mem && Date.now() - mem.fetchedAt < STATUS_REUSE_MS) return Promise.resolve({ ok: true, value: mem.value });
  return dedupeFor(rpc)('consoleV3Read', async (): Promise<Result<ConsoleV3View>> => {
    const result = await callResult(rpc, 'vsp-providers.consoleV3Read', {});
    if (!result.ok) return result;
    const view = record(result.value.value);
    if (!view || !Array.isArray(view.sources) || !Array.isArray(view.models)) return { ok: false, code: 'INVALID_RESPONSE' };
    const typed = cast<ConsoleV3View>(view);
    const fetchedAt = Date.now();
    consoleMemCache.set(rpc, { value: typed, fetchedAt });
    writeViewCache(CONSOLE_VIEW_KEY, typed, fetchedAt);
    return { ok: true, value: typed };
  });
}

/** One account row of `status.sources.accounts.read`. */
export interface SourceAccountView {
  accountId: string; label: string;
  membership: string;
  inventoryState: string;
  quotaBindingIds: string[];
  readings: QuotaAccountReadings[];
}
/** Account inventory of one source, plus the pool-level readings that could not be attributed. */
export interface SourceAccountsView {
  sourceId: string;
  coverage: string;
  pinCapability: string;
  accounts: SourceAccountView[];
  unscopedReadings: QuotaAccountReadings[];
}

/**
 * Read one source's accounts. `membership` is always `unknown` today and `pinCapability` `none`;
 * the board shows neither "in use" nor "pinned" until the Host reports them.
 * TODO(backend-09): gateways do not report the account actually used yet, and the board has no
 * cross-session read of request-execution `selectedAccountId` for single-account sources; until
 * then gateways show "unknown · assigned by the gateway" and direct sources show no account line.
 */
export function peekAccountsCache(rpc: StatusRpc, now = Date.now()): Record<string, { value: SourceAccountsView; fresh: boolean }> {
  const out: Record<string, { value: SourceAccountsView; fresh: boolean }> = {};
  const stored = readViewCache<Record<string, SwrEntry<SourceAccountsView>>>(ACCOUNTS_VIEW_KEY, STATUS_DISPLAY_MS, now)?.value;
  if (stored) {
    for (const [id, entry] of Object.entries(stored)) {
      if (entry?.value) out[id] = { value: entry.value, fresh: false };
    }
  }
  const mem = accountsMemCache.get(rpc);
  if (mem) {
    for (const [id, entry] of mem) {
      out[id] = { value: entry.value, fresh: now - entry.fetchedAt < STATUS_REUSE_MS };
    }
  }
  return out;
}

export function invalidateAccountsCache(rpc: StatusRpc): void {
  accountsMemCache.delete(rpc);
  clearViewCache(ACCOUNTS_VIEW_KEY);
}

export function readSourceAccounts(rpc: StatusRpc, sourceId: string, force = false): Promise<Result<SourceAccountsView>> {
  const memMap = accountsMemCache.get(rpc);
  const mem = !force ? memMap?.get(sourceId) : undefined;
  if (mem && Date.now() - mem.fetchedAt < STATUS_REUSE_MS) return Promise.resolve({ ok: true, value: mem.value });
  return dedupeFor(rpc)(`accounts:${sourceId}`, async (): Promise<Result<SourceAccountsView>> => {
    const result = await callResult(rpc, 'status.sources.accounts.read', { sourceId });
    if (!result.ok) return result;
    const value = result.value;
    const parsed: SourceAccountsView = {
      sourceId,
      coverage: typeof value.coverage === 'string' ? value.coverage : 'unknown',
      pinCapability: typeof value.pinCapability === 'string' ? value.pinCapability : 'none',
      accounts: Array.isArray(value.accounts) ? value.accounts as SourceAccountView[] : [],
      unscopedReadings: Array.isArray(value.unscopedReadings) ? value.unscopedReadings as QuotaAccountReadings[] : [],
    };
    const fetchedAt = Date.now();
    let map = accountsMemCache.get(rpc);
    if (!map) { map = new Map(); accountsMemCache.set(rpc, map); }
    map.set(sourceId, { value: parsed, fetchedAt });
    const prevStored = readViewCache<Record<string, SwrEntry<SourceAccountsView>>>(ACCOUNTS_VIEW_KEY, STATUS_DISPLAY_MS, fetchedAt)?.value ?? {};
    writeViewCache(ACCOUNTS_VIEW_KEY, { ...prevStored, [sourceId]: { value: parsed, fetchedAt } }, fetchedAt);
    return { ok: true, value: parsed };
  });
}

/** Aggregates of one health row or hourly bucket (CONS-102). */
export interface HealthTotals {
  startedCount: number; successCount: number; failureCount: number; cancelledCount: number;
  inFlightCount: number; unknownCount: number; knownOutcomeCount: number;
  successRate?: number; lowSample: boolean; latencySampleCount: number; latencyMsP50?: number;
  bucketStart: number; bucketEnd: number; complete: boolean;
}
/**
 * One row of a window read. 24 h reads from 0.2.12 Hosts add `hourly`: 24 `[started, success, failure]`
 * counts aligned with the response `buckets`; older Hosts omit it.
 */
export interface HealthRow extends HealthTotals { sourceId: string; canonicalModelId?: string; hourly?: Array<[number, number, number]> }
export interface HealthActive {
  sourceId: string; canonicalModelId: string;
  plannedCount: number; queuedCount: number; admittedCount: number; dispatchedCount: number; lastDispatchAt?: number;
}
export interface SourceHealthView {
  asOf: number; windowStart: number; windowEnd: number;
  coverage: { state: 'observed' | 'partial' | 'lagging' | 'not-observable' };
  rows: HealthRow[]; buckets: HealthTotals[]; nextCursor?: string;
  active: HealthActive[]; activeCoverage: 'observed' | 'partial';
}
/** Codes meaning the board itself is off: the ledger is unavailable or the RPC is not registered. */
export function healthDisabled(code: string): boolean {
  return code === 'SOURCE_HEALTH_UNAVAILABLE' || /not[-_ ]?found|unknown[-_ ]?method/i.test(code);
}

export function peekHealthMemCache(rpc: StatusRpc, now = Date.now()): { hour: SourceHealthView; day: SourceHealthView; fresh: boolean } | undefined {
  const map = healthMemCache.get(rpc);
  if (!map) return undefined;
  const hourKey = JSON.stringify({ scope: 'host-outbound', groupBy: 'source-model', window: '1h' });
  const dayKey = JSON.stringify({ scope: 'host-outbound', groupBy: 'source-model', window: '24h' });
  const hour = map.get(hourKey), day = map.get(dayKey);
  if (!hour || !day) return undefined;
  return {
    hour: hour.value,
    day: day.value,
    fresh: now - hour.fetchedAt < STATUS_REUSE_MS && now - day.fetchedAt < STATUS_REUSE_MS,
  };
}

/** Read host-outbound source × model health for one window (CONS-102 `sourceHealth.read`). */
export function readSourceHealth(rpc: StatusRpc, query: { window: '1h' | '24h' | '7d'; sourceId?: string; canonicalModelId?: string; cursor?: string }, force = false): Promise<Result<SourceHealthView>> {
  const payload = { scope: 'host-outbound', groupBy: 'source-model', ...query };
  const cacheKey = JSON.stringify(payload);
  const mem = !force && !query.cursor ? healthMemCache.get(rpc)?.get(cacheKey) : undefined;
  if (mem && Date.now() - mem.fetchedAt < STATUS_REUSE_MS) return Promise.resolve({ ok: true, value: mem.value });
  return dedupeFor(rpc)(`health:${cacheKey}`, async (): Promise<Result<SourceHealthView>> => {
    const result = await callResult(rpc, 'sourceHealth.read', payload);
    if (!result.ok) return result;
    const value = result.value;
    const coverage = record(value.coverage);
    const state = coverage?.state;
    const parsed: SourceHealthView = {
      asOf: Number(value.asOf), windowStart: Number(value.windowStart), windowEnd: Number(value.windowEnd),
      coverage: { state: state === 'observed' || state === 'partial' || state === 'lagging' ? state : 'not-observable' },
      rows: Array.isArray(value.rows) ? value.rows as HealthRow[] : [],
      buckets: Array.isArray(value.buckets) ? value.buckets as HealthTotals[] : [],
      ...(typeof value.nextCursor === 'string' ? { nextCursor: value.nextCursor } : {}),
      active: Array.isArray(value.active) ? value.active as HealthActive[] : [],
      activeCoverage: value.activeCoverage === 'partial' ? 'partial' : 'observed',
    };
    if (!query.cursor) {
      let map = healthMemCache.get(rpc);
      if (!map) { map = new Map(); healthMemCache.set(rpc, map); }
      map.set(cacheKey, { value: parsed, fetchedAt: Date.now() });
    }
    return { ok: true, value: parsed };
  });
}

export interface AttemptQuery { sourceId: string; canonicalModelId: string; window: '1h' | '24h' | '7d' }
export interface AttemptPage {
  rows: SourceHealthAttempt[];
  coverage: 'observed' | 'partial' | 'lagging';
  nextCursor?: string;
}

function isAttempt(input: unknown): input is SourceHealthAttempt {
  const row = record(input);
  if (!row || typeof row.attemptId !== 'string' || typeof row.logicalRequestId !== 'string' || typeof row.sessionId !== 'string'
    || typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at < 0 || row.at > 8.64e15 || !record(row.phases)) return false;
  return (['configured', 'prepared', 'dispatched', 'actual'] as const).every(key => {
    if (row[key] === undefined) return true;
    const route = record(row[key]);
    return !!route && typeof route.provider === 'string' && typeof route.model === 'string'
      && (route.reasoningEffort === undefined || typeof route.reasoningEffort === 'string');
  }) && (row.outcome === undefined || row.outcome === 'success' || row.outcome === 'error' || row.outcome === 'cancelled' || row.outcome === 'unknown')
    && (row.errorCode === undefined || typeof row.errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(row.errorCode));
}

async function readAttemptPage(rpc: StatusRpc, query: AttemptQuery, cursor: string | undefined, signal: AbortSignal): Promise<Result<AttemptPage>> {
  const result = await callResult(rpc, 'sourceHealth.attempts', { ...query, ...(cursor ? { cursor } : {}) }, signal);
  if (!result.ok) return result;
  const { ok, rows, coverage, nextCursor } = result.value;
  if (ok !== true || !Array.isArray(rows) || !rows.every(isAttempt) || (coverage !== 'observed' && coverage !== 'partial' && coverage !== 'lagging')) {
    return { ok: false, code: 'INVALID_RESPONSE' };
  }
  return { ok: true, value: { rows, coverage, ...(typeof nextCursor === 'string' && nextCursor ? { nextCursor } : {}) } };
}

/**
 * Read one page. An expired cursor retries once from the first page and discards the previous cut.
 * @param rpc - Authenticated Host connection.
 * @param query - Exact channel and time window.
 * @param previous - Existing page and its continuation; omit for the first page.
 * @param signal - Aborts the read and prevents retry after dismissal.
 * @returns The accumulated page, replacement first page, or a public error code.
 */
export async function loadAttemptPage(rpc: StatusRpc, query: AttemptQuery, previous: AttemptPage | undefined, signal: AbortSignal): Promise<Result<AttemptPage>> {
  const cursor = previous?.nextCursor;
  const next = await readAttemptPage(rpc, query, cursor, signal);
  if (!next.ok) return cursor && next.code === 'SOURCE_HEALTH_STALE_CURSOR' && !signal.aborted ? readAttemptPage(rpc, query, undefined, signal) : next;
  if (!previous || !cursor) return next;
  const rows = new Map(previous.rows.map(row => [row.attemptId, row]));
  for (const row of next.value.rows) rows.set(row.attemptId, row);
  const coverage = previous.coverage === 'lagging' || next.value.coverage === 'lagging' ? 'lagging'
    : previous.coverage === 'partial' || next.value.coverage === 'partial' ? 'partial' : 'observed';
  return { ok: true, value: { ...next.value, rows: [...rows.values()], coverage } };
}

/** The fields of `GET /api/lifecycle/status` the banner uses (apps/cli/MAINTENANCE.md). */
export interface LifecycleStatus {
  hostEpoch: string; revision: number;
  state: string;
  total: number; safe: number; frozen: boolean;
}

/**
 * Read the maintenance batch once. The board calls it on entry, manual refresh and return to the
 * foreground only; it never polls on a timer.
 * TODO(PERF-006): once CORE-229 is available, attach a `lifecycle/status-changed` listener on
 * `$events` first, then GET once and merge later pushes by `hostEpoch`/`revision`; this function
 * remains that baseline read.
 */
export function peekLifecycleCache(rpc: StatusRpc, now = Date.now()): LifecycleStatus | undefined {
  const mem = lifecycleMemCache.get(rpc);
  return mem && now - mem.fetchedAt < STATUS_REUSE_MS ? mem.value : undefined;
}

export function readLifecycleStatus(fetcher?: typeof fetch, force = false, rpc?: StatusRpc): Promise<Result<LifecycleStatus>> {
  const mem = !fetcher && !force && rpc ? lifecycleMemCache.get(rpc) : undefined;
  if (mem && Date.now() - mem.fetchedAt < STATUS_REUSE_MS) {
    return Promise.resolve({ ok: true, value: mem.value });
  }
  const actualFetch: typeof fetch = fetcher ?? ((input, init) => fetch(input, init));
  return dedupeFor(rpc)('lifecycle', async (): Promise<Result<LifecycleStatus>> => {
    try {
      const response = await actualFetch('api/lifecycle/status', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (!response.ok) return { ok: false, code: `HTTP_${String(response.status)}` };
      const status = normalizeLifecycle(await response.json());
      if (!status) return { ok: false, code: 'INVALID_RESPONSE' };
      if (!fetcher && rpc) lifecycleMemCache.set(rpc, { value: status, fetchedAt: Date.now() });
      return { ok: true, value: status };
    } catch (error) { return { ok: false, code: error instanceof Error ? error.name : 'TRANSPORT' }; }
  });
}

/**
 * Accept a lifecycle status object, or a Host-state snapshot carrying it under `value`.
 * @returns the banner fields, or undefined when no status is present.
 */
export function normalizeLifecycle(input: unknown): LifecycleStatus | undefined {
  const outer = record(input);
  const value = outer && ('hostEpoch' in outer || 'total' in outer) ? outer : record(outer?.value);
  if (!value || typeof value.state !== 'string') return undefined;
  return {
    hostEpoch: String(value.hostEpoch ?? ''), revision: Number(value.revision ?? 0), state: value.state,
    total: Number(value.total ?? 0), safe: Number(value.safe ?? 0), frozen: value.frozen === true,
  };
}

/** Observable seat as provided by Host-state services (`getSnapshot` + `subscribe`). */
export interface ObservableSeat { getSnapshot(): unknown; subscribe(listener: () => void): () => void }
/**
 * The maintenance service fe-settings provides (COMMON item 19): `open()` starts or shows the
 * pause flow; `status` is the full lifecycle snapshot. Read by duck type because the service may
 * be absent. TODO(fe-settings): drop the GET fallback once the service always exists.
 */
export interface MaintenanceService { open?: () => void; status?: ObservableSeat }
function isSeat(value: unknown): value is ObservableSeat {
  const seat = record(value);
  return !!seat && typeof seat.getSnapshot === 'function' && typeof seat.subscribe === 'function';
}
export function maintenanceStatusSeat(service: unknown): ObservableSeat | undefined {
  const status = record(service)?.status;
  return isSeat(status) ? status : undefined;
}
export function maintenanceOpener(service: unknown): (() => void) | undefined {
  const owner = record(service);
  return owner && typeof owner.open === 'function' ? () => { Reflect.apply(owner.open as () => void, owner, []); } : undefined;
}

/** One row of `settings.models.catalog.read`. */
export interface CatalogRow {
  implementationId: string; providerId: string; wireModelId: string; displayName?: string;
  origin: 'configured' | 'upstream' | 'manual'; suppressed: boolean; enabled: boolean;
  canonicalModelId?: string; releaseDate?: string | null;
}
export interface CatalogView {
  revision: string; sourceId: string; discoveryCapability: string;
  rows: CatalogRow[]; suppression: string[];
}
export type CatalogEditChange =
  | { action: 'upsert'; implementationId?: string; wireModelId: string; patch: { displayName?: string } }
  | { action: 'remove'; implementationId: string }
  | { action: 'unsuppress'; implementationId: string };
export type CatalogOp =
  | { kind: 'syncUpstream' } | { kind: 'syncLatest' }
  | { kind: 'clear'; target: 'manualOverrides' | 'all' }
  | { kind: 'edit'; changes: CatalogEditChange[] };
export interface CatalogPreview {
  previewId: string; baseRevision: string; expiresAt: number;
  changes: { add: CatalogRow[]; update: CatalogRow[]; remove: CatalogRow[]; unchangedCount: number };
  recommendationChanges: Array<{ canonicalModelId: string; replacedByModelId?: string }>;
  warnings: string[];
}
export interface CatalogApplied {
  revision: string; catalog: CatalogView; applied: { added: number; updated: number; removed: number }; restorePreviewAvailable?: boolean;
}

/** Read one source's catalog (VSP-031). */
export async function readCatalog(rpc: StatusRpc, sourceId: string): Promise<Result<CatalogView>> {
  const result = await callResult(rpc, 'settings.models.catalog.read', { sourceId });
  return result.ok ? { ok: true, value: cast<CatalogView>(result.value) } : result;
}
/** Ask the Host to compute a preview; nothing is written. */
export async function previewCatalog(rpc: StatusRpc, sourceId: string, expectedRevision: string, op: CatalogOp): Promise<Result<CatalogPreview>> {
  const result = await callResult(rpc, 'settings.models.catalog.preview', { sourceId, expectedRevision, op });
  return result.ok ? { ok: true, value: cast<CatalogPreview>(result.value) } : result;
}
/**
 * Apply one preview token. The caller must not resend after a failure (H-9): it reads the catalog
 * back and lets the user decide.
 */
export async function applyCatalog(rpc: StatusRpc, sourceId: string, expectedRevision: string, previewId: string): Promise<Result<CatalogApplied>> {
  const result = await callResult(rpc, 'settings.models.catalog.apply', { sourceId, expectedRevision, previewId });
  return result.ok ? { ok: true, value: cast<CatalogApplied>(result.value) } : result;
}
