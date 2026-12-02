/** Automatic account selection stays pinned per conversation; explicit choices replace that pin. CPA alone owns OAuth refresh. */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs, { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { routeFailureReason, sanitizeFailure, type PolicyFailure } from './route-events-contract.js';
import type { CpaFailover } from './fallback-policy.js';
import { isCpaAccount, cpaModelAccount, cpaBaseModel, type CpaAccount } from './cpa-account.js';
/** Selects from configured accounts that can serve the requested model and effort. */
export interface CpaSelectionOptions { failover?: CpaFailover; failedModel?: string; excluded?: string[]; compatibleAccounts?: ReadonlySet<CpaAccount>; rebalance?: boolean; preferResetOrder?: boolean; failure?: PolicyFailure; explicit?: boolean; onSwitch?(previous: string, failure: PolicyFailure): void; onUnavailable?(failure: PolicyFailure): void; onUnknownSelection?(failure: PolicyFailure): void }

const execute = promisify(execFile);
export interface CpaCapacityAccount {
  prefix: CpaAccount; eligible: boolean; weight: number;
  reason?: string; weekly_resets_at?: string; five_hour_remaining_percent?: number; pool_priority?: number;
}
export interface CpaCapacityPlan { checked_at: string; accounts: CpaCapacityAccount[] }
export interface CpaCapacitySource { snapshotPath?: string; inventoryPath?: string; usageStatePath?: string; pythonExecutable?: string }
export interface CpaSchedulerOptions {
  statePath?: string;
  capacitySource?: CpaCapacitySource;
  /** Trusted local read-only estimator; never consumes model quota. */
  readPlan?: () => Promise<CpaCapacityPlan>;
  /** Actual configured inventory when usage discovery fails; never invent account numbers. */
  readInventory?: () => readonly { routeAccount: CpaAccount; poolPriority?: number }[];
  readConfiguredPrefixes?: () => Promise<readonly CpaAccount[]>;
  now?: () => number;
  maxPlanAgeMs?: number;
}
interface PinState { version: 1; sessions: Record<string, CpaAccount>; lastKnownAccounts?: { prefix: CpaAccount; weight: number; pool_priority?: number }[]; removedAccounts?: CpaCapacityAccount['prefix'][] }
/** Consume available accounts in weekly-reset order; five-hour headroom only breaks ties. */
function preferred(accounts: CpaCapacityAccount[]): CpaCapacityAccount | undefined {
  const available = accounts.filter(account => typeof account.five_hour_remaining_percent === 'number' && Number.isFinite(Date.parse(account.weekly_resets_at ?? '')));
  if (!available.length) return undefined;
  return [...available].sort((a, b) => (b.pool_priority ?? 0) - (a.pool_priority ?? 0) || Date.parse(a.weekly_resets_at!) - Date.parse(b.weekly_resets_at!) || b.five_hour_remaining_percent! - a.five_hour_remaining_percent! || a.prefix.localeCompare(b.prefix))[0];
}
// Hot reload/parallel callers in one server share serialization for each private state file.
const queues = new Map<string, Promise<unknown>>();
async function serialized<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  queues.set(path, current);
  try { return await current; }
  finally { if (queues.get(path) === current) queues.delete(path); }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isCapacityAccount(value: unknown): value is CpaCapacityAccount {
  if (!isRecord(value)) return false;
  const { prefix, eligible, weight, reason, weekly_resets_at, five_hour_remaining_percent, pool_priority } = value;
  return isCpaAccount(prefix) && typeof eligible === 'boolean'
    && typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 && weight <= 1_000_000 && (!eligible || weight > 0)
    && (reason === undefined || typeof reason === 'string')
    && (weekly_resets_at === undefined || typeof weekly_resets_at === 'string' && Number.isFinite(Date.parse(weekly_resets_at)))
    && (five_hour_remaining_percent === undefined || typeof five_hour_remaining_percent === 'number' && five_hour_remaining_percent >= 0 && five_hour_remaining_percent <= 100)
    && (pool_priority === undefined || typeof pool_priority === 'number' && Number.isFinite(pool_priority));
}
function capacityUnavailable(): Error {
  return Object.assign(new Error('CPA capacity snapshot is unavailable or invalid.'), { code: 'CPA_CAPACITY_UNAVAILABLE' });
}
function validateCapacityPlan(value: unknown): CpaCapacityPlan {
  if (!isRecord(value) || typeof value.checked_at !== 'string' || !Number.isFinite(Date.parse(value.checked_at))
    || !Array.isArray(value.accounts) || !value.accounts.every(isCapacityAccount)
    || new Set(value.accounts.map(account => account.prefix)).size !== value.accounts.length) throw capacityUnavailable();
  return { checked_at: value.checked_at, accounts: value.accounts };
}

interface CachedCapacityPlan {
  fingerprint: string;
  result: Promise<CpaCapacityPlan>;
  retryAt: number;
}

const CAPACITY_RETRY_MS = 5_000;
const CAPACITY_CACHE_LIMIT = 16;
// The console and scheduler share file-derived results. The cap bounds retention across configuration changes.
const capacityPlans = new Map<string, CachedCapacityPlan>();

function cachedCapacityPlan(key: string, fingerprint: string, load: () => Promise<CpaCapacityPlan>, refreshAfterMs = Infinity): Promise<CpaCapacityPlan> {
  const cached = capacityPlans.get(key);
  if (cached?.fingerprint === fingerprint && performance.now() < cached.retryAt) return cached.result;

  const result = load();
  const entry = { fingerprint, result, retryAt: Infinity };
  result.then(
    () => { entry.retryAt = performance.now() + refreshAfterMs; },
    () => { entry.retryAt = performance.now() + CAPACITY_RETRY_MS; },
  );
  capacityPlans.delete(key);
  capacityPlans.set(key, entry);
  if (capacityPlans.size > CAPACITY_CACHE_LIMIT) {
    const oldest = capacityPlans.keys().next();
    if (!oldest.done) capacityPlans.delete(oldest.value);
  }
  return result;
}

async function estimateCapacityPlan(python: string, inventoryPath?: string, usageStatePath?: string): Promise<CpaCapacityPlan> {
  if (!inventoryPath || !usageStatePath) throw Object.assign(new Error('CPA capacity estimator needs explicit sanitized inventory and usage snapshot paths.'), { code: 'CPA_CAPACITY_NOT_CONFIGURED' });
  const script = fileURLToPath(new URL('./cpa-capacity.py', import.meta.url));
  try {
    const { stdout } = await execute(python, [script, '--inventory', inventoryPath, '--state', usageStatePath], { timeout: 10_000, maxBuffer: 256 * 1024, windowsHide: true });
    return validateCapacityPlan(JSON.parse(stdout));
  } catch { throw Object.assign(new Error('CPA capacity inventory or usage snapshot is unavailable or invalid.'), { code: 'CPA_CAPACITY_UNAVAILABLE' }); }
}

/** Reuse a validated snapshot while its modification time and size match. Missing snapshots use the configured estimator at most once per retry window.
 * @param source - snapshot and optional estimator inputs.
 * @returns the shared plan. Callers must treat it as read-only. The scheduler applies its freshness window at selection time.
 */
export async function readLocalCpaCapacityPlan(source: CpaCapacitySource = {}): Promise<CpaCapacityPlan> {
  const path = source.snapshotPath ? resolvePath(source.snapshotPath) : undefined;
  if (path) {
    try {
      const { mtimeMs, size } = await fs.stat(path);
      return await cachedCapacityPlan(path, `${mtimeMs}:${size}`, async () => validateCapacityPlan(JSON.parse(await fs.readFile(path, 'utf8'))));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw capacityUnavailable();
      capacityPlans.delete(path);
    }
  }
  const { pythonExecutable = 'python3', inventoryPath, usageStatePath } = source;
  const key = JSON.stringify([path, pythonExecutable, inventoryPath, usageStatePath]);
  return cachedCapacityPlan(key, '', () => estimateCapacityPlan(pythonExecutable, inventoryPath, usageStatePath), CAPACITY_RETRY_MS);
}
function parseState(text: string): PinState {
  const state = JSON.parse(text) as PinState;
  if (state.version !== 1 || !state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) throw new Error('Invalid CPA routing state');
  if (Object.entries(state.sessions).some(([key, prefix]) => !/^[a-f0-9]{64}$/.test(key) || !isCpaAccount(prefix))) throw new Error('Invalid CPA routing pin');
  if (state.lastKnownAccounts !== undefined && (!Array.isArray(state.lastKnownAccounts) || state.lastKnownAccounts.some(account => !isCpaAccount(account.prefix) || !Number.isFinite(account.weight) || account.weight <= 0 || account.weight > 1_000_000 || account.pool_priority !== undefined && !Number.isFinite(account.pool_priority)))) throw new Error('Invalid CPA capacity history');
  if (state.removedAccounts !== undefined && (!Array.isArray(state.removedAccounts) || state.removedAccounts.some(prefix => !isCpaAccount(prefix)))) throw new Error('Invalid CPA removed account history');
  return state;
}
async function readState(path: string): Promise<PinState> {
  try { return parseState(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, sessions: {} }; throw error; }
}
async function persist(path: string, state: PinState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => undefined); }
}
function weightedPrefix(accounts: { prefix: CpaCapacityAccount['prefix']; weight: number }[], hash: string): CpaCapacityAccount['prefix'] | undefined {
  const sorted = [...accounts].sort((left, right) => left.prefix.localeCompare(right.prefix));
  const total = sorted.reduce((sum, account) => sum + account.weight, 0);
  if (!total) return undefined;
  const sample = Number.parseInt(hash.slice(0, 13), 16) / 0x10000000000000;
  let point = sample * total;
  return sorted.find(account => { point -= account.weight; return point < 0; })?.prefix ?? sorted.at(-1)?.prefix;
}
/** Returns an exact prefixed model before provider preparation, or undefined to stop/use a permitted role fallback.
 * Automatic failover can replace a pin for quota, auth, or exact model/effort unavailability.
 * Compatible explicit selections are saved before discovering capacity.
 * @param options - capacity and pin storage inputs.
 * @returns the selector used before provider preparation.
 */
export function createCpaModelScheduler(options: CpaSchedulerOptions = {}): (model: string, sessionId: string, selection?: CpaSelectionOptions) => Promise<string | undefined> {
  const path = options.statePath ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tandem', 'cpa-routing.json');
  const readConfiguredPlan = options.readPlan;
  const readPlan = readConfiguredPlan ? async () => validateCapacityPlan(await readConfiguredPlan()) : () => readLocalCpaCapacityPlan(options.capacitySource);
  const now = options.now ?? Date.now;
  const maxAge = options.maxPlanAgeMs ?? 15 * 60_000;
  return async (model, sessionId, selection = {}) => {
    const explicit = cpaModelAccount(model);
    const base = cpaBaseModel(model);
    if (!/^claude-[a-zA-Z0-9._-]+$/.test(base) || !sessionId || sessionId.length > 4096) return undefined;
    const failover = selection.failover ?? (explicit ? 'never' : 'unavailable');
    const supports = (prefix: CpaAccount) => selection.compatibleAccounts?.has(prefix) ?? true;
    const incompatible: PolicyFailure = { code: 'MODEL_UNAVAILABLE', message: 'No permitted CPA account supports the requested model and reasoning effort.' };
    try {
      return await serialized(path, async () => {
        const inventoryPriorities = options.readInventory && new Map(options.readInventory().map(row => [row.routeAccount, row.poolPriority]));
        const configured = inventoryPriorities ? [...inventoryPriorities.keys()] : options.readConfiguredPrefixes ? [...await options.readConfiguredPrefixes()].filter(isCpaAccount) : undefined;
        if (configured && (!configured.length || explicit && !configured.includes(explicit))) {
          selection.onUnavailable?.({ code: 'CPA_NOT_CONFIGURED', message: 'CPA account pairing is pending or the selected account is not configured; set accounts.routeAccount or providerAccess.bindings.routeAccount before dispatch.' });
          return undefined;
        }
        if (selection.compatibleAccounts?.size === 0 || explicit && !supports(explicit) && failover === 'never') {
          selection.onUnavailable?.(incompatible);
          return undefined;
        }
        const state = await readState(path);
        const hash = createHash('sha256').update(sessionId).digest('hex');
        const writeExplicitPin = async (prefix: CpaAccount) => {
          if (state.sessions[hash] === prefix) return;
          state.sessions[hash] = prefix;
          // Save the user's choice before quota discovery: stale/failed quota
          // reads must not silently restore the previously selected account.
          // A failed write prevents dispatch, just like a new automatic pin.
          await persist(path, state);
        };
        if (configured && explicit !== undefined && supports(explicit)) await writeExplicitPin(explicit);
        let plan: CpaCapacityPlan | undefined;
        let readFailure: PolicyFailure | undefined;
        try { plan = await readPlan(); }
        catch (error) { readFailure = sanitizeFailure(error); }
        const age = now() - Date.parse(plan?.checked_at ?? '');
        const planFresh = age >= -60_000 && age <= maxAge;
        const rows = planFresh && plan ? plan.accounts.filter(account => !configured || configured.includes(account.prefix)).map(account => {
          const priority = inventoryPriorities?.get(account.prefix);
          return priority === undefined ? account : { ...account, pool_priority: priority };
        }) : [];
        const accounts = rows.filter(account => account.eligible);
        const present = new Set(rows.map(account => account.prefix));
        if (!configured && explicit !== undefined && state.sessions[hash] !== explicit) {
          if (!present.has(explicit)) {
            selection.onUnavailable?.({ code: 'CPA_NOT_CONFIGURED', message: 'The selected account is not confirmed by configured inventory or a fresh capacity plan.' });
            return undefined;
          }
          if (supports(explicit)) await writeExplicitPin(explicit);
        }
        if (planFresh) {
          const removed = [...new Set([...(state.removedAccounts ?? []), ...(state.lastKnownAccounts ?? []).map(account => account.prefix), ...Object.values(state.sessions)])].filter(prefix => !present.has(prefix));
          const latest = accounts.length ? accounts.map(({ prefix, weight, pool_priority }) => ({ prefix, weight, ...(pool_priority === undefined ? {} : { pool_priority }) }))
            : (state.lastKnownAccounts ?? []).filter(account => present.has(account.prefix));
          const historyChanged = JSON.stringify(state.lastKnownAccounts) !== JSON.stringify(latest) || JSON.stringify(state.removedAccounts ?? []) !== JSON.stringify(removed);
          if (historyChanged) { state.lastKnownAccounts = latest; state.removedAccounts = removed; await persist(path, state); }
        }
        const bound = explicit ?? state.sessions[hash];
        const failedPrefix = cpaModelAccount(selection.failedModel ?? '');
        let candidates = accounts.filter(account => supports(account.prefix) && !selection.excluded?.includes(account.prefix));
        let rebalanced = false;
        let capacityFailure: PolicyFailure | undefined;
        if (bound) {
          const unsupported = !supports(bound);
          const failure = routeFailureReason(selection.failure ?? { code: 'UNKNOWN' });
          const unavailable = ['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(failure);
          const removed = configured !== undefined && !configured.includes(bound)
            || (planFresh ? !present.has(bound) : state.removedAccounts?.includes(bound) === true);
          const snapshotUnavailable = removed || planFresh && rows.some(account => account.prefix === bound && !account.eligible
            && /quota-exhausted|credential-expired|auth|login|unauthorized/i.test(account.reason ?? ''));
          if (unsupported) capacityFailure = incompatible;
          else if (snapshotUnavailable) {
            const reason = removed ? 'account-removed-or-disabled' : rows.find(account => account.prefix === bound)?.reason;
            capacityFailure = { code: /quota/i.test(reason ?? '') ? 'QUOTA_EXHAUSTED' : 'AUTH_UNAVAILABLE', message: reason };
          }
          const failed = failedPrefix === bound;
          const best = selection.rebalance ? preferred(candidates) : undefined;
          const rebalance = !unsupported && !failed && !!best && best.prefix !== bound && accounts.some(account => account.prefix === bound);
          rebalanced = rebalance;
          const canSwitch = rebalance || failover !== 'never' && (failed && (unavailable || failover === 'always') || snapshotUnavailable || unsupported);
          if (!canSwitch) {
            if (!snapshotUnavailable && !unsupported) {
              const snapshotUnknown = !!readFailure || !planFresh || !accounts.some(account => account.prefix === bound);
              if (snapshotUnknown) selection.onUnknownSelection?.({ code: 'CPA_CAPACITY_UNAVAILABLE', message: `Usage snapshot is unknown${readFailure ? ` (${readFailure.code})` : ''}; continuing with pinned ${bound}.` });
              return `${bound}/${base}`;
            }
            selection.onUnavailable?.(selection.failure ?? capacityFailure!);
            return undefined;
          }
          candidates = candidates.filter(account => account.prefix !== bound);
        }
        // Lower-priority shared accounts are used only after primary accounts are unavailable.
        if (candidates.length) {
          const tier = Math.max(...candidates.map(account => account.pool_priority ?? 0));
          candidates = candidates.filter(account => (account.pool_priority ?? 0) === tier);
        }
        let chosen: CpaCapacityAccount | undefined;
        if (selection.rebalance || selection.preferResetOrder) chosen = preferred(candidates);
        if (!chosen) {
          const prefix = weightedPrefix(candidates, hash);
          chosen = candidates.find(account => account.prefix === prefix);
        }
        const hasUnknownSnapshot = !planFresh || !!readFailure || rows.some(account => /stale-or-failed-usage/i.test(account.reason ?? ''));
        if (!chosen && (!bound || capacityFailure || failedPrefix === bound && ['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(routeFailureReason(selection.failure ?? { code: 'UNKNOWN' }))) && hasUnknownSnapshot) {
          const confirmedUnavailable = new Set(planFresh ? rows.filter(account => !account.eligible
            && /quota-exhausted|credential-expired|auth|login|unauthorized/i.test(account.reason ?? '')).map(account => account.prefix) : []);
          const inventory = rows.length ? rows.map(account => account.prefix).filter(isCpaAccount)
            : configured ?? [];
          const allowed = (prefix: CpaCapacityAccount['prefix']) => supports(prefix) && inventory.includes(prefix) && prefix !== bound && !selection.excluded?.includes(prefix) && !state.removedAccounts?.includes(prefix)
            && (!planFresh || present.has(prefix)) && !confirmedUnavailable.has(prefix);
          const known = state.lastKnownAccounts?.filter(account => allowed(account.prefix))
            ?? rows.filter(account => account.eligible && account.weight > 0 && allowed(account.prefix));
          const uncertain = rows.filter(account => allowed(account.prefix));
          const source: Pick<CpaCapacityAccount, 'prefix' | 'weight' | 'pool_priority'>[] = known.length ? known : uncertain.length ? uncertain.map(account => ({ prefix: account.prefix, weight: account.weight > 0 ? account.weight : 1, pool_priority: account.pool_priority }))
            : rows.length ? [] : inventory.filter(allowed).map(prefix => ({ prefix, weight: 1, pool_priority: inventoryPriorities?.get(prefix) }));
          const priorityFor = (account: typeof source[number]) => inventoryPriorities?.get(account.prefix) ?? account.pool_priority ?? 0;
          const tier = source.length ? Math.max(...source.map(priorityFor)) : 0;
          const prefix = weightedPrefix(source.filter(account => priorityFor(account) === tier), hash);
          if (prefix) {
            chosen = { prefix, eligible: true, weight: 1 };
            selection.onUnknownSelection?.({ code: 'CPA_CAPACITY_UNAVAILABLE', message: `${readFailure ? `Usage snapshot read failed (${readFailure.code})` : 'Usage snapshot is stale or failed'}; selected ${prefix} using ${known.length ? 'last-known eligible capacity weights' : 'stable fallback weights'}.` });
          }
        }
        if (!chosen) { selection.onUnavailable?.(capacityFailure ?? { code: 'CPA_CAPACITY_UNAVAILABLE', message: 'No eligible account in the fresh capacity plan; stale/failed snapshots are not evidence for changing a pinned card.' }); return undefined; }
        state.sessions[hash] = chosen.prefix;
        // Never dispatch before the pin is durably written.
        await persist(path, state);
        if (bound && bound !== chosen.prefix) selection.onSwitch?.(`${bound}/${base}`, rebalanced ? { code: 'POLICY_REDIRECT', message: `New-turn allocation: ${bound} five-hour remaining ${accounts.find(account => account.prefix === bound)?.five_hour_remaining_percent ?? 'unknown'}%; ${chosen.prefix} ${chosen.five_hour_remaining_percent ?? 'unknown'}%; selected weekly reset ${chosen.weekly_resets_at ?? 'unknown'}` } : selection.failure ?? capacityFailure ?? { code: /quota/i.test(rows.find(account => account.prefix === bound)?.reason ?? '') ? 'QUOTA_EXHAUSTED' : 'AUTH_UNAVAILABLE', message: rows.find(account => account.prefix === bound)?.reason ?? 'CPA account unavailable' });
        return `${chosen.prefix}/${base}`;
      });
    } catch (error) { selection.onUnavailable?.(sanitizeFailure(error)); return undefined; }
  };
}

/** Plugin integration wrapper; no resident service or timer needs disposing. */
export function createCpaScheduler(options: CpaSchedulerOptions = {}): {
  selectModel: (model: string, sessionId: string, selection?: CpaSelectionOptions) => Promise<string | undefined>;
} {
  return { selectModel: createCpaModelScheduler(options) };
}
