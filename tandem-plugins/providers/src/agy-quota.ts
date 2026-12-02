/** Read-only Antigravity CLI quota projection. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { boundedQuotaRead } from './quota-refresh-loop.js';
import type { QueryFailure, QuotaCardView, QuotaMetricView, QuotaWindowView } from './quota-types.js';

const execFileAsync = promisify(execFile);
const sourceName = 'Google · Antigravity';
const agyArgs = ['-p', '/usage', '--output-format', 'json'];
export interface CliQuotaProbe {
  provider: string;
  command: string;
  args?: string[] | null;
  label?: string;
  timeoutMs?: number;
  groups?: { name: string; id: string; label?: string }[] | null;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
type WindowId = 'fiveHour' | 'weekly';
const windowIdOf = (raw: unknown): WindowId | undefined => raw === '5h' ? 'fiveHour' : raw === 'weekly' ? 'weekly' : undefined;
const windowIds: readonly WindowId[] = ['fiveHour', 'weekly'];
type Reading = { metric: QuotaMetricView; window: QuotaWindowView };
type Pool = { card: QuotaCardView; readings: Map<WindowId, Reading>; failures: Map<WindowId, QueryFailure> };
const poolDefinitions = [['Gemini Models', 'gemini', 'Gemini'], ['Claude and GPT models', 'claude', 'Claude / GPT']] as const;

function inspectUsage(stdout: string, now: number, probe?: CliQuotaProbe): Pool[] {
  const provider = probe?.provider ?? 'agy-acp';
  const source = probe?.label ?? (provider === 'agy-acp' ? sourceName : provider);
  const data: unknown = JSON.parse(stdout);
  if (!object(data) || data.status !== 'SUCCESS' || !object(data.command) || data.command.name !== 'usage' || !object(data.command.data) || !Array.isArray(data.command.data.groups)) throw new Error('Invalid CLI usage response');
  const pools: Pool[] = [];
  const groups = probe?.groups?.map(group => [group.name, group.id, group.label ?? group.name] as const)
    ?? (provider === 'agy-acp' ? poolDefinitions : data.command.data.groups.flatMap((group, index) => object(group) && typeof group.name === 'string' && group.name ? [[group.name, String(index + 1), group.name] as const] : []));
  for (const [groupName, suffix, label] of groups) {
    const group = data.command.data.groups.find((item: unknown) => object(item) && item.name === groupName);
    if (!object(group)) continue;
    const id = `${provider}:${suffix}`, readings = new Map<WindowId, Reading>(), failures = new Map<WindowId, QueryFailure>();
    const invalid = (window: WindowId) => { readings.delete(window); failures.set(window, 'schema-mismatch'); };
    if (!Array.isArray(group.buckets)) for (const window of windowIds) invalid(window);
    else for (const bucket of group.buckets) {
      if (!object(bucket)) continue;
      const windowId = windowIdOf(bucket.window);
      if (!windowId || failures.has(windowId)) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (readings.has(windowId) || typeof bucket.id !== 'string' || !bucket.id || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1 || bucket.reset_time != null && !Number.isFinite(reset)) {
        invalid(windowId); continue;
      }
      const resetAt = Number.isFinite(reset) ? reset : undefined;
      const remainingPercent = Math.round(bucket.remaining_fraction * 1000) / 10;
      const usedPercent = Math.round((1 - bucket.remaining_fraction) * 1000) / 10;
      const metric: QuotaMetricView = { id: `${id}:${bucket.id}`, connectorId: provider, bindingId: id, metricId: bucket.id, scope: { kind: 'group' }, sourceKind: 'upstream-subscription', updatedAt: now, fetchedAt: now, stale: false, provenance: 'reported', kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent, usedPercent, window: { id: windowId, label: windowId }, ...(resetAt === undefined ? {} : { resetAt }) };
      const window: QuotaWindowView = { id: windowId, label: windowId, percent: usedPercent, durationSeconds: windowId === 'fiveHour' ? 18_000 : 604_800, state: 'ready', unit: { unit: 'percent' }, ...(resetAt === undefined ? {} : { resetAt }) };
      readings.set(windowId, { metric, window });
    }
    const card: QuotaCardView = { id, bindingId: id, sourceId: id, provider, sourceName: source, name: `${source} · ${label}`, configured: true, hidden: false, notificationsEnabled: false, readOnly: true, state: 'unavailable', ...(readings.size ? { checkedAt: now } : {}), metrics: [], unbounded: [] };
    pools.push({ card, readings, failures });
  }
  if (!pools.length) throw new Error('No CLI usage pools');
  return pools;
}

function quotaView(pool: Pool, at: number, freshForMs: number, maxStaleMs: number): QuotaCardView {
  const metrics: QuotaMetricView[] = [], windows: QuotaWindowView[] = [];
  for (const [id, { metric, window }] of pool.readings) {
    const sampleAt = metric.updatedAt ?? metric.fetchedAt;
    const end = metric.resetAt ?? Infinity;
    const staleUntil = Math.min(sampleAt + maxStaleMs, end);
    if (at >= staleUntil) continue;
    const freshUntil = Math.min(sampleAt + freshForMs, end), failed = pool.failures.has(id);
    const stale = failed || at >= freshUntil;
    metrics.push({ ...metric, freshUntil, staleUntil, stale, ...(stale ? { staleReason: failed ? 'refresh-failed' : 'age' } : {}) });
    windows.push({ ...window, state: stale ? 'stale' : window.state });
  }
  const failures = [...pool.failures].map(([windowId, reason]) => ({ metricId: pool.readings.get(windowId)?.metric.metricId ?? windowId, reason }));
  const reason = failures[0]?.reason ?? (metrics.length ? undefined : 'not-reported');
  return { ...pool.card, state: metrics.length ? failures.length || metrics.some(metric => metric.stale) ? 'partial' : 'ready' : 'unavailable', ...(reason ? { failure: reason } : {}), metrics, readings: { scope: 'group', billingKind: 'subscription', windows, balances: [], failures } };
}

/** Parse the CLI response without reusing previous samples. */
export function parseAgyCliUsage(stdout: string, now = Date.now()): QuotaCardView[] {
  const pools = inspectUsage(stdout, now);
  if (!pools.some(pool => pool.readings.size)) throw new Error('No AGY usage buckets');
  return pools.map(pool => quotaView(pool, now, Infinity, Infinity));
}

/** Source-only fallback when no usage has been read. */
export function agyQuotaUnknown(failure?: QueryFailure, checkedAt?: number): QuotaCardView {
  return { id: 'agy-acp', bindingId: '', sourceId: 'agy-acp', provider: 'agy-acp', sourceName, name: sourceName, configured: true, hidden: false, notificationsEnabled: false, readOnly: true, detail: 'agyQuotaUnknown', state: 'unavailable', ...(failure ? { failure, checkedAt } : {}), metrics: [], unbounded: [] };
}
type Runner = (binary: string, signal: AbortSignal) => Promise<string>;
async function run(binary: string, args: string[], signal: AbortSignal): Promise<string> {
  const env = { ...process.env }; delete env.SSH_CONNECTION; delete env.SSH_CLIENT; delete env.SSH_TTY;
  return (await execFileAsync(binary, args, { env, signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })).stdout;
}
const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_ATTEMPT_INTERVAL_MS = 15_000;

/** Keep refresh separate from reads and retain failed windows independently of successful ones. */
export function createAgyQuotaSnapshot(intervalMs: number, options: { binary?: string; runner?: Runner; now?: () => number; timeoutMs?: number; probe?: CliQuotaProbe } = {}) {
  const cached = new Map<string, Pool>();
  let failure: QueryFailure | undefined, attemptedAt: number | undefined, lastAttempt: number | undefined;
  let inflight: Promise<void> | undefined;
  let revision = 0;
  const probe = options.probe;
  const provider = probe?.provider ?? 'agy-acp';
  const args = probe?.args ?? (provider === 'agy-acp' ? agyArgs : []);
  const now = options.now ?? Date.now, runner = options.runner ?? ((binary, signal) => run(binary, args, signal));
  const timeoutMs = options.timeoutMs ?? probe?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const freshForMs = intervalMs + timeoutMs, maxStaleMs = intervalMs * 3 + timeoutMs;
  const binary = probe?.command || options.binary || 'agy';
  return {
    get revision() { return revision; },
    get refreshing() { return inflight !== undefined; },
    peek(): QuotaCardView[] {
      const at = now();
      if (cached.size) return structuredClone([...cached.values()].map(pool => quotaView(pool, at, freshForMs, maxStaleMs)));
      const card = agyQuotaUnknown(failure, attemptedAt);
      if (provider === 'agy-acp' && !probe?.label) return [card];
      const label = probe?.label ?? provider;
      return [{ ...card, id: provider, sourceId: provider, provider, sourceName: label, name: label, detail: undefined }];
    },
    refresh(owner: AbortSignal): Promise<void> | undefined {
      if (owner.aborted) return;
      if (inflight) return inflight;
      const at = now();
      if (lastAttempt !== undefined && at - lastAttempt < MIN_ATTEMPT_INTERVAL_MS) return;
      lastAttempt = at;
      inflight = (async () => {
        let reason: QueryFailure | undefined;
        try {
          const stdout = await boundedQuotaRead(signal => runner(binary, signal), timeoutMs, owner);
          owner.throwIfAborted();
          let pools: Pool[];
          try { pools = inspectUsage(stdout, now(), probe); }
          catch { reason = 'schema-mismatch'; throw new Error('Invalid CLI quota'); }
          const seen = new Set(pools.map(pool => pool.card.id));
          for (const [id, pool] of cached) if (!seen.has(id)) {
            pool.failures = new Map([...pool.readings.keys()].map(window => [window, 'not-reported']));
          }
          for (const pool of pools) {
            const previous = cached.get(pool.card.id);
            if (previous) for (const [id, reading] of previous.readings) {
              if (pool.readings.has(id)) continue;
              pool.readings.set(id, reading);
              if (!pool.failures.has(id)) pool.failures.set(id, 'not-reported');
            }
            pool.card.checkedAt ??= previous?.card.checkedAt;
            cached.set(pool.card.id, pool);
          }
          failure = undefined;
        } catch (error) {
          if (owner.aborted) return;
          failure = reason ?? (object(error) && error.name === 'TimeoutError' ? 'timeout' : object(error) && error.code === 'ENOENT' ? 'unsupported' : 'network');
          for (const pool of cached.values()) pool.failures = new Map(windowIds.map(window => [window, failure!]));
        }
        attemptedAt = now();
        revision++;
      })().finally(() => { inflight = undefined; });
      return inflight;
    },
  };
}
