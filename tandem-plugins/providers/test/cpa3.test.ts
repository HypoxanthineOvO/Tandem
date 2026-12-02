import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createCpaModelScheduler, type CpaCapacityPlan } from '../src/cpa-scheduler.js';
import { installCpaCatalogAliases, type CpaAliasRuntime } from '../src/cpa-aliases.js';
import { routeTarget, parseRouteEvent } from '../src/route-events-contract.js';
import { buildCanonicalGroups } from '../src/client/model-catalog.js';
import { routeLabel } from '../src/client/route-visibility-data.js';
import { planProviderPolicy } from '../src/provider-policy.js';
const execute = promisify(execFile);
const MODEL = 'claude-opus-5-5';
const NOW = Date.parse('2026-10-29T08:00:00Z');
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan: CpaCapacityPlan = { checked_at: new Date(NOW).toISOString(), accounts: ['cpa1', 'cpa2', 'cpa3'].map(prefix => ({ prefix: prefix as CpaCapacityPlan['accounts'][number]['prefix'], eligible: true, weight: 100 })) };
  const options = { statePath: join(root, 'routing.json'), readPlan: async () => plan, readConfiguredPrefixes: async () => plan.accounts.map(account => account.prefix), now: () => NOW };
  return { root, plan, options, select: createCpaModelScheduler(options) };
}
test('CPA3 joins weighted selection while version-one CPA1/CPA2 pins retain their accounts', async t => {
  const f = await fixture(t);
  const hash = (id: string) => createHash('sha256').update(id).digest('hex');
  await writeFile(f.options.statePath, JSON.stringify({ version: 1, sessions: { [hash('old-one')]: 'cpa1', [hash('old-two')]: 'cpa2' } }), { mode: 0o600 });
  assert.equal(await f.select(MODEL, 'old-one'), `cpa1/${MODEL}`);
  assert.equal(await f.select(MODEL, 'old-two'), `cpa2/${MODEL}`);
  assert.equal(await f.select(`cpa3/${MODEL}`, 'new-third'), `cpa3/${MODEL}`);
  assert.equal(await createCpaModelScheduler(f.options)(MODEL, 'new-third'), `cpa3/${MODEL}`);
  const prefixes = new Set<string>();
  for (let index = 0; index < 48; index++) prefixes.add((await f.select(MODEL, `cold-${index}`))!.split('/')[0]!);
  assert.deepEqual([...prefixes].sort(), ['cpa1', 'cpa2', 'cpa3']);
  assert.equal(JSON.parse(await readFile(f.options.statePath, 'utf8')).version, 1);
});
test('a pinned account continues through expired and stale-or-failed usage snapshots', async t => {
  const f = await fixture(t);
  assert.equal(await f.select(`cpa3/${MODEL}`, 'fixed'), `cpa3/${MODEL}`);
  const reasons: unknown[] = [];
  assert.equal(await f.select(MODEL, 'fixed', { onUnknownSelection: failure => reasons.push(failure) }), `cpa3/${MODEL}`);
  assert.equal(reasons.length, 0);
  f.plan.checked_at = new Date(NOW - 3600_000).toISOString();
  assert.equal(await f.select(MODEL, 'fixed', { onUnknownSelection: failure => reasons.push(failure) }), `cpa3/${MODEL}`);
  assert.equal(reasons.length, 1);
  f.plan.checked_at = new Date(NOW).toISOString();
  f.plan.accounts[2]!.eligible = false;
  f.plan.accounts[2]!.weight = 0;
  f.plan.accounts[2]!.reason = 'stale-or-failed-usage';
  assert.equal(await f.select(MODEL, 'fixed', { onUnknownSelection: failure => reasons.push(failure) }), `cpa3/${MODEL}`);
  assert.equal(reasons.length, 2);
});
test('capacity query failure does not stop an existing pinned account', async t => {
  const f = await fixture(t);
  assert.equal(await f.select(`cpa3/${MODEL}`, 'query-failure'), `cpa3/${MODEL}`);
  f.options.readPlan = async () => { throw new Error('usage query temporarily failed'); };
  assert.equal(await f.select(MODEL, 'query-failure'), `cpa3/${MODEL}`);
});
test('a new session still selects and records a card when all usage snapshots are stale', async t => {
  const f = await fixture(t);
  f.plan.accounts = ['cpa1', 'cpa2', 'cpa3', 'cpa4', 'cpa5'].map(prefix => ({
    prefix: prefix as CpaCapacityPlan['accounts'][number]['prefix'], eligible: false, weight: 0, reason: 'stale-or-failed-usage',
  }));
  const reasons: unknown[] = [];
  const selected = await f.select(MODEL, 'all-stale', { onUnknownSelection: failure => reasons.push(failure) });
  assert.match(selected ?? '', /^cpa[1-5]\/claude-opus-5-5$/);
  assert.match(JSON.stringify(reasons), /stale or failed/);
  const state = JSON.parse(await readFile(f.options.statePath, 'utf8')) as { sessions: Record<string, string> };
  assert.equal(Object.values(state.sessions).includes(selected!.split('/')[0]!), true);
});
test('a fresh exhausted card is excluded from stale fallback candidates', async t => {
  const f = await fixture(t);
  f.plan.accounts = [
    { prefix: 'cpa1', eligible: false, weight: 0, reason: 'quota-exhausted' },
    { prefix: 'cpa2', eligible: false, weight: 0, reason: 'stale-or-failed-usage' },
    { prefix: 'cpa3', eligible: false, weight: 0, reason: 'stale-or-failed-usage' },
  ];
  const selected = await f.select(MODEL, 'mixed-stale');
  assert.match(selected ?? '', /^cpa[2-3]\/claude-opus-5-5$/);
});

test('fresh membership excludes a removed historical card while the remaining card has unknown usage', async t => {
  const f = await fixture(t);
  f.plan.accounts = [{ prefix: 'cpa1', eligible: true, weight: 100 }];
  assert.equal(await f.select(MODEL, 'history'), `cpa1/${MODEL}`);
  f.plan.accounts = [{ prefix: 'cpa2', eligible: false, weight: 0, reason: 'stale-or-failed-usage' }];
  assert.equal(await f.select(MODEL, 'new-after-removal'), `cpa2/${MODEL}`);
  const state = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.deepEqual(state.lastKnownAccounts, []);
  assert.deepEqual(state.removedAccounts, ['cpa1']);
  const failed = createCpaModelScheduler({ ...f.options, readPlan: async () => { throw new Error('usage query failed'); } });
  assert.notEqual(await failed(MODEL, 'new-during-query-failure'), `cpa1/${MODEL}`);
});
test('a bound card absent from fresh membership stops when failover is never and stays excluded after query failure', async t => {
  const f = await fixture(t);
  await f.select(`cpa1/${MODEL}`, 'removed-pin');
  f.plan.accounts = [{ prefix: 'cpa2', eligible: false, weight: 0, reason: 'stale-or-failed-usage' }];
  const reasons: unknown[] = [];
  assert.equal(await f.select(MODEL, 'removed-pin', { failover: 'never', onUnavailable: failure => reasons.push(failure) }), undefined);
  assert.match(JSON.stringify(reasons), /AUTH_UNAVAILABLE.*account-removed-or-disabled/);
  const failed = createCpaModelScheduler({ ...f.options, readPlan: async () => { throw new Error('usage query failed'); } });
  assert.equal(await failed(MODEL, 'removed-pin', { failover: 'never' }), undefined);
  const replacement = await failed(MODEL, 'removed-pin', { failover: 'unavailable' });
  assert.ok(replacement);
  assert.notEqual(replacement, `cpa1/${MODEL}`);
});
test('an unavailable bound card can fail over only to a present account even when its usage is unknown', async t => {
  const f = await fixture(t);
  await f.select(`cpa1/${MODEL}`, 'removed-pin-switch');
  f.plan.accounts = [{ prefix: 'cpa2', eligible: false, weight: 0, reason: 'stale-or-failed-usage' }];
  assert.equal(await f.select(MODEL, 'removed-pin-switch', { failover: 'unavailable' }), `cpa2/${MODEL}`);
});
test('fresh empty membership does not resurrect historical cards', async t => {
  const f = await fixture(t);
  await f.select(`cpa1/${MODEL}`, 'removed-all');
  f.plan.accounts = [];
  assert.equal(await f.select(MODEL, 'removed-all'), undefined);
  assert.equal(await f.select(MODEL, 'new-empty'), undefined);
});

test('fresh quota evidence still uses configured CPA failover rules', async t => {
  const f = await fixture(t);
  await f.select(`cpa1/${MODEL}`, 'fresh-exhaustion');
  f.plan.accounts[0]!.eligible = false;
  f.plan.accounts[0]!.weight = 0;
  f.plan.accounts[0]!.reason = 'quota-exhausted';
  assert.match(await f.select(MODEL, 'fresh-exhaustion', {
    failover: 'unavailable', failedModel: `cpa1/${MODEL}`, failure: { code: 'QUOTA_EXHAUSTED' },
  }) ?? '', /^cpa[2-3]\/claude-opus-5-5$/);
});
test('automatic failover can choose CPA3 when the earlier accounts are unavailable', async t => {
  const f = await fixture(t);
  await f.select(`cpa1/${MODEL}`, 'recover');
  f.plan.accounts[0]!.eligible = false; f.plan.accounts[0]!.reason = 'quota-exhausted';
  f.plan.accounts[1]!.eligible = false; f.plan.accounts[1]!.reason = 'quota-exhausted';
  assert.equal(await f.select(MODEL, 'recover', { failover: 'unavailable', failedModel: `cpa1/${MODEL}`, failure: { code: 'QUOTA_EXHAUSTED' } }), `cpa3/${MODEL}`);
});
test('pool consumes the nearest reset until unavailable rather than balancing five-hour headroom', async t => {
  const f = await fixture(t);
  f.plan.accounts = ['cpa1', 'cpa2', 'cpa3', 'cpa4', 'cpa5'].map((prefix, i) => ({
    prefix: prefix as CpaCapacityPlan['accounts'][number]['prefix'], eligible: true, weight: 1,
    weekly_resets_at: new Date(NOW + (i + 1) * 86_400_000).toISOString(), five_hour_remaining_percent: 90,
  }));
  assert.equal(await f.select(MODEL, 'pool', { rebalance: true }), `cpa1/${MODEL}`);
  f.plan.accounts[0]!.five_hour_remaining_percent = 70;
  assert.equal(await f.select(MODEL, 'pool', { rebalance: true }), `cpa1/${MODEL}`);
  f.plan.accounts[0]!.five_hour_remaining_percent = 1;
  assert.equal(await f.select(MODEL, 'pool', { rebalance: true }), `cpa1/${MODEL}`);
  Object.assign(f.plan.accounts[0]!, { eligible: false, weight: 0, reason: 'quota-exhausted', five_hour_remaining_percent: 0 });
  assert.equal(await f.select(MODEL, 'pool', { rebalance: true }), `cpa2/${MODEL}`);
  Object.assign(f.plan.accounts[0]!, { eligible: true, weight: 1 });
  f.plan.accounts[0]!.five_hour_remaining_percent = 90;
  assert.equal(await f.select(MODEL, 'pool', { rebalance: true }), `cpa1/${MODEL}`);
  assert.equal(await f.select(MODEL, 'five', { rebalance: true, excluded: ['cpa1','cpa2','cpa3','cpa4'] }), `cpa5/${MODEL}`);
});
test('the same scheduler sees newly authorized cards on subsequent requests without restarting', async t => {
  const f = await fixture(t);
  f.plan.accounts = [{ prefix: 'cpa1', eligible: true, weight: 1,
    weekly_resets_at: new Date(NOW + 3 * 86_400_000).toISOString(), five_hour_remaining_percent: 90 }];
  assert.equal(await f.select(MODEL, 'hot-pool', { rebalance: true }), `cpa1/${MODEL}`);
  f.plan.accounts.push({ prefix: 'cpa4', eligible: false, weight: 0, reason: 'stale-or-failed-usage' });
  assert.equal(await f.select(MODEL, 'hot-pool', { rebalance: true }), `cpa1/${MODEL}`);
  Object.assign(f.plan.accounts[1]!, { eligible: true, weight: 1,
    weekly_resets_at: new Date(NOW + 86_400_000).toISOString(), five_hour_remaining_percent: 90 });
  assert.equal(await f.select(MODEL, 'hot-pool', { rebalance: true }), `cpa4/${MODEL}`);
  f.plan.accounts.push({ prefix: 'cpa5', eligible: true, weight: 1,
    weekly_resets_at: new Date(NOW + 3600_000).toISOString(), five_hour_remaining_percent: 90 });
  assert.equal(await f.select(MODEL, 'hot-pool', { rebalance: true }), `cpa5/${MODEL}`);
});
test('CPA3 is admitted in model routes, canonical catalogs and automatic alias metadata', async () => {
  const route = routeTarget({ provider: 'anthropic', model: `cpa3/${MODEL}` });
  assert.equal(route.account, 'cpa3');
  const receipt = { version: 1, sessionId: 'fixture', requested: route, previous: route, actual: route, reasonCode: 'CPA_ACCOUNT_SELECTED', at: NOW, turn: 1, step: 1, attempt: 0 };
  assert.equal(parseRouteEvent(receipt)?.actual.account, 'cpa3');
  assert.equal(parseRouteEvent({ ...receipt, actual: { ...route, account: 'cpa6' } })?.actual.account, 'cpa3', 'the recorded model determines the normalized account');
  assert.match(routeLabel(route), /CPA3/);
  const catalogs = [{ id: 'anthropic', name: 'CPA', models: [...['cpa1', 'cpa2', 'cpa3', 'cpa4', 'cpa5'].map(prefix => ({ id: `${prefix}/${MODEL}`, name: `Claude Opus 5.5 · ${prefix.toUpperCase()}` })), { id: MODEL, name: 'Claude Opus 5.5' }] }];
  const groups = buildCanonicalGroups(catalogs);
  assert.equal(groups.length, 1); assert.equal(groups[0]!.sources.length, 1);
  assert.equal(groups[0]!.sources[0]!.providerName, 'CPA');
  assert.equal(planProviderPolicy(route, catalogs)[0]?.model, `cpa3/${MODEL}`);
  const runtime: CpaAliasRuntime = {
    listModels: async provider => [{ provider, id: `cpa3/${MODEL}`, name: 'Claude Opus 5.5 · CPA3', inputModalities: ['text', 'image'] }],
    resolveModelInfo: async (provider, id) => ({ provider, id, name: 'Claude Opus 5.5 · CPA3', inputModalities: ['text', 'image'] }),
  };
  const dispose = installCpaCatalogAliases(runtime);
  try {
    const aliases = await runtime.listModels('anthropic');
    assert.equal(aliases.find(model => model.id === MODEL)?.name, 'Claude Opus 5.5 · CPA 自动分配');
    assert.deepEqual((await runtime.resolveModelInfo('anthropic', MODEL)).inputModalities, ['text', 'image']);
  } finally { dispose(); }
});
test('the read-only capacity script consumes explicit inventory without discovering auth files', async t => {
  const f = await fixture(t);
  const inventory = join(f.root, 'inventory.json');
  await writeFile(inventory, JSON.stringify({ version: 1, accounts: Array.from({ length: 4 }, (_, index) => ({ id: `opaque-${index}`, routeAccount: `cpa${index + 1}`, disabled: index === 1 })) }));
  const state = join(f.root, 'usage.json'); await writeFile(state, JSON.stringify({ accounts: {} }));
  const { stdout } = await execute('/usr/bin/python3', ['-B', fileURLToPath(new URL('../src/cpa-capacity.py', import.meta.url)), '--inventory', inventory, '--state', state]);
  const plan = JSON.parse(stdout) as { accounts: { prefix: string; eligible: boolean; reason: string }[] };
  assert.deepEqual(plan.accounts.map(account => account.prefix), ['cpa1', 'cpa3', 'cpa4']);
  assert.ok(plan.accounts.every(account => !account.eligible && account.reason === 'invalid-usage-or-settings'));
});
