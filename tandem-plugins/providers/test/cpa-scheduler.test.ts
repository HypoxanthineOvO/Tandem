import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createCpaModelScheduler, type CpaCapacityPlan } from '../src/cpa-scheduler.js';
const model = 'claude-opus-5-5';
const FIXTURE_CLOCK = Date.parse('2026-11-15T00:00:00Z');
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa-routing-')); t.after(() => rm(root, { recursive: true, force: true }));
  let now = FIXTURE_CLOCK - 3600_000;
  let plan: CpaCapacityPlan = { checked_at: new Date(now).toISOString(), accounts: [
    { prefix: 'cpa1', eligible: true, weight: 1 }, { prefix: 'cpa2', eligible: true, weight: 400 },
  ] };
  const statePath = join(root, 'state.json');
  let configured = plan.accounts.map(account => account.prefix);
  const options = { statePath, readPlan: async () => plan, now: () => now, readConfiguredPrefixes: async () => configured };
  return { statePath, options, scheduler: createCpaModelScheduler(options), plan: () => plan, setPlan: (value: CpaCapacityPlan) => { plan = value; if (value.accounts.length) configured = value.accounts.map(account => account.prefix); }, setNow: (value: number) => { now = value; plan.checked_at = new Date(now).toISOString(); } };
}
test('new conversations honor configured weights without a numbered-account override', async t => {
  const f = await fixture(t); f.plan().accounts[0]!.weight = 100000;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => f.scheduler(model, `video-${i}`)));
  assert.ok(results.filter(result => result === `${f.plan().accounts[0]!.prefix}/${model}`).length >= 19);
});
test('exhausting one account admits a remaining configured account', async t => {
  const f = await fixture(t); f.plan().accounts[1]!.eligible = false; f.plan().accounts[1]!.weight = 0; f.plan().accounts[1]!.reason = 'quota-exhausted';
  assert.equal(await f.scheduler(model, 'video'), `${f.plan().accounts[0]!.prefix}/${model}`);
});
test('same conversation stays pinned through reset, weight changes and scheduler reload', async t => {
  const f = await fixture(t); assert.equal(await f.scheduler(model, 'video'), `cpa2/${model}`);
  f.setNow(FIXTURE_CLOCK + 1); f.plan().accounts[0]!.weight = 100000;
  const reload = createCpaModelScheduler(f.options);
  assert.equal(await reload('claude-sonnet-5-5', 'video'), 'cpa2/claude-sonnet-5-5');
});
test('fresh exhausted bound account fails over and retains the replacement pin', async t => {
  const f = await fixture(t); assert.equal(await f.scheduler(model, 'video'), `cpa2/${model}`);
  f.plan().accounts[1]!.eligible = false; f.plan().accounts[1]!.weight = 0; f.plan().accounts[1]!.reason = 'quota-exhausted';
  assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
  f.setNow(FIXTURE_CLOCK + 1);
  assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
  f.plan().accounts[1]!.eligible = true; f.plan().accounts[1]!.weight = 400; delete f.plan().accounts[1]!.reason;
  assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
});
test('post-reset cold conversations are softly weighted, with both accounts used', async t => {
  const f = await fixture(t); f.setNow(FIXTURE_CLOCK); f.plan().accounts[0]!.weight = 100;
  const counts = { cpa1: 0, cpa2: 0 };
  for (let i = 0; i < 200; i++) {
    const result = await f.scheduler(model, `cold-${i}`); assert.ok(result);
    counts[result.split('/')[0] as keyof typeof counts]++;
  }
  assert.ok(counts.cpa1 > 15 && counts.cpa1 < 80, JSON.stringify(counts)); assert.ok(counts.cpa2 > counts.cpa1);
});
test('stale, malformed and failed plans still admit a new session when availability is unknown', async t => {
  const f = await fixture(t);
  f.plan().checked_at = new Date(FIXTURE_CLOCK - 7200_000).toISOString();
  assert.match(await f.scheduler(model, 'stale') ?? '', /^cpa[1-2]\/claude-opus-5-5$/);
  f.setPlan({ checked_at: 'invalid', accounts: [] }); assert.match(await f.scheduler(model, 'invalid') ?? '', /^cpa[1-7]\/claude-opus-5-5$/);
  const broken = createCpaModelScheduler({ ...f.options, readPlan: async () => { throw new Error('unavailable'); } });
  assert.match(await broken(model, 'failed') ?? '', /^cpa[1-7]\/claude-opus-5-5$/);
});
test('parallel calls preserve every pin and private mode without retaining raw session IDs', async t => {
  const f = await fixture(t); const other = createCpaModelScheduler(f.options);
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? other : f.scheduler)(model, `secret-session-${i}`)));
  const text = await readFile(f.statePath, 'utf8'); assert.ok(!text.includes('secret-session'));
  assert.equal(Object.keys(JSON.parse(text).sessions).length, 20); assert.equal((await stat(f.statePath)).mode & 0o777, 0o600);
});
test('corrupted persisted state is never overwritten with a new account', async t => {
  const f = await fixture(t); await writeFile(f.statePath, '{invalid');
  assert.equal(await f.scheduler(model, 'video'), undefined); assert.equal(await readFile(f.statePath, 'utf8'), '{invalid');
});
test('explicit CPA1 selection overrides the temporary CPA2 preference for new conversations', async t => {
  const f = await fixture(t);
  assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), `cpa1/${model}`);
  assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
});
test('manual account switch replaces the automatic pin and survives reload without a prefix', async t => {
  const f = await fixture(t);
  assert.equal(await f.scheduler(model, 'video'), `cpa2/${model}`);
  f.plan().accounts[1]!.eligible = false;
  assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), `cpa1/${model}`);
  const reload = createCpaModelScheduler(f.options);
  assert.equal(await reload('claude-sonnet-5-5', 'video'), 'cpa1/claude-sonnet-5-5');
  f.plan().accounts[1]!.eligible = true;
  assert.equal(await reload(`cpa2/${model}`, 'video'), `cpa2/${model}`);
  assert.equal(await f.scheduler(model, 'video'), `cpa2/${model}`);
});
test('selecting the same account is stable and does not rewrite the pin', async t => {
  const f = await fixture(t);
  assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), `cpa1/${model}`);
  const before = await stat(f.statePath);
  assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), `cpa1/${model}`);
  const after = await stat(f.statePath);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
});
test('an explicit choice with unknown availability is retained rather than replaced', async t => {
  const f = await fixture(t);
  await f.scheduler(model, 'video');
  f.plan().accounts[0]!.eligible = false;
  assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), `cpa1/${model}`);
  assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
  f.plan().accounts[0]!.eligible = true;
  const reload = createCpaModelScheduler(f.options);
  assert.equal(await reload(model, 'video'), `cpa1/${model}`);
});
test('failed and stale quota discovery preserve an explicit replacement for continued use', async t => {
  for (const failure of ['stale', 'throw'] as const) {
    const f = await fixture(t);
    await f.scheduler(model, 'video');
    const unavailable = createCpaModelScheduler({ ...f.options, readPlan: async () => {
      if (failure === 'throw') throw new Error('unavailable');
      return { ...f.plan(), checked_at: new Date(FIXTURE_CLOCK - 7200_000).toISOString() };
    } });
    assert.equal(await unavailable(`cpa1/${model}`, 'video'), `cpa1/${model}`);
    assert.equal(await f.scheduler(model, 'video'), `cpa1/${model}`);
  }
});
test('failed explicit pin persistence prevents dispatch and retains the previous durable account', async t => {
  if (process.getuid?.() === 0) { t.skip('root bypasses directory write permissions'); return; }
  const f = await fixture(t);
  await f.scheduler(model, 'video');
  const before = await readFile(f.statePath, 'utf8');
  await chmod(dirname(f.statePath), 0o500);
  try {
    assert.equal(await f.scheduler(`cpa1/${model}`, 'video'), undefined);
    assert.equal(await readFile(f.statePath, 'utf8'), before);
  } finally { await chmod(dirname(f.statePath), 0o700); }
  assert.equal(await f.scheduler(model, 'video'), `cpa2/${model}`);
});
test('missing session and malformed model cannot create a pin', async t => {
  const f = await fixture(t);
  assert.equal(await f.scheduler(model, ''), undefined); assert.equal(await f.scheduler('gpt-6.1-sol', 'video'), undefined);
  assert.equal(await f.scheduler('cpa0/claude-opus-5-5', 'video'), undefined);
  assert.equal(await f.scheduler('cpa1/gpt-6.1-sol', 'video'), undefined);
  await assert.rejects(readFile(f.statePath), { code: 'ENOENT' });
});

// Shared fallback accounts must not consume quota while a primary account is usable.
test('sparse configured inventory supports new numbers and excludes removed accounts', async t => {
  const f = await fixture(t);
  f.setNow(FIXTURE_CLOCK + 1);
  f.setPlan({ checked_at: new Date(FIXTURE_CLOCK + 1).toISOString(), accounts: [
    { prefix: 'cpa12', eligible: true, weight: 100 },
  ] });
  assert.equal(await f.scheduler(model, 'new-number'), `cpa12/${model}`);
  assert.equal(await f.scheduler(`cpa42/${model}`, 'not-configured'), undefined);
  const reload = createCpaModelScheduler(f.options);
  assert.equal(await reload(model, 'new-number'), `cpa12/${model}`);
  f.setPlan({ checked_at: new Date(FIXTURE_CLOCK + 1).toISOString(), accounts: [
    { prefix: 'cpa42', eligible: true, weight: 100 },
  ] });
  assert.equal(await reload(model, 'new-number'), `cpa42/${model}`);
});

for (const failure of ['unavailable', 'stale'] as const) test(`last-known weights retain priority tiers after reload when capacity is ${failure}`, async t => {
  const f = await fixture(t);
  f.setPlan({ checked_at: new Date(FIXTURE_CLOCK - 3600_000).toISOString(), accounts: [
    { prefix: 'cpa1', eligible: true, weight: 1, pool_priority: 0 },
    { prefix: 'cpa2', eligible: true, weight: 900000, pool_priority: -100 },
    { prefix: 'cpa3', eligible: true, weight: 900000, pool_priority: -1000 },
  ] });
  assert.equal(await f.scheduler(model, 'fresh-priority'), `cpa1/${model}`);
  const stored = JSON.parse(await readFile(f.statePath, 'utf8'));
  assert.deepEqual(stored.lastKnownAccounts.map((row: { pool_priority: number }) => row.pool_priority), [0, -100, -1000]);
  const reload = createCpaModelScheduler({ ...f.options, readPlan: async () => {
    if (failure === 'unavailable') throw new Error('unavailable');
    return { ...f.plan(), checked_at: new Date(FIXTURE_CLOCK - 7200_000).toISOString() };
  } });
  for (let index = 0; index < 12; index++) assert.equal(await reload(model, `cold-priority-${index}`), `cpa1/${model}`);
  // Excluding the primary admits the next tier, never the lower-priority large-weight account.
  assert.equal(await reload(model, 'primary-excluded', { excluded: ['cpa1'] }), `cpa2/${model}`);
});
test('usage failure selects only actual configured inventory, without inventing numbered cards', async t => {
  const f = await fixture(t);
  const scheduler = createCpaModelScheduler({ ...f.options,
    readPlan: async () => { throw new Error('usage unavailable'); },
    readConfiguredPrefixes: async () => ['cpa42'],
  });
  assert.equal(await scheduler(model, 'unknown-usage'), `cpa42/${model}`);
  const empty = createCpaModelScheduler({ ...f.options,
    readPlan: async () => { throw new Error('usage unavailable'); },
    readConfiguredPrefixes: async () => [],
  });
  assert.equal(await empty(model, 'empty-inventory'), undefined);
});

test('named CPA accounts use configured priority even when capacity is unavailable', async t => {
  const { statePath } = await fixture(t);
  const select = createCpaModelScheduler({
    statePath,
    readInventory: () => [{ routeAccount: 'cpa-acct-1' }, { routeAccount: 'cpa-acct-2', poolPriority: 4 }],
    readPlan: async () => { throw new Error('offline fixture'); },
  });
  assert.equal(await select(model, 'named-priority'), `cpa-acct-2/${model}`);
  assert.equal(await select(model, 'named-explicit', { excluded: ['cpa-acct-2'] }), `cpa-acct-1/${model}`);
});
