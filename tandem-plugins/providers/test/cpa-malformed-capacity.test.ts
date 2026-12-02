import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCpaModelScheduler, readLocalCpaCapacityPlan } from '../src/cpa-scheduler.js';

const now = Date.parse('2026-11-15T00:00:00Z');
const checked_at = new Date(now).toISOString();
const card = { prefix: 'cpa1', eligible: true, weight: 1 };
const model = 'claude-fixture';
const corrupt = [
  ['null root', null], ['empty root', {}], ['null accounts', { checked_at, accounts: null }],
  ['null element', { checked_at, accounts: [card, null] }],
  ['invalid weight', { checked_at, accounts: [{ ...card, weight: 'heavy' }] }],
  ['invalid reason', { checked_at, accounts: [{ ...card, reason: [] }] }],
  ['duplicate entry', { checked_at, accounts: [card, card] }],
] as const;

test('capacity snapshot reuses the parsed plan until mtime or size changes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vsp-capacity-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshotPath = join(directory, 'plan.json');
  const source = { snapshotPath };
  const read = t.mock.method(fs, 'readFile');
  const write = async (weight: number, mtime: number) => {
    await writeFile(snapshotPath, JSON.stringify({ checked_at, accounts: [{ ...card, weight }] }));
    await utimes(snapshotPath, mtime, mtime);
    return stat(snapshotPath);
  };

  const mtime = now / 1000;
  const firstStat = await write(1, mtime);
  const [first, cached] = await Promise.all([readLocalCpaCapacityPlan(source), readLocalCpaCapacityPlan(source)]);
  assert.strictEqual(first, cached);
  assert.strictEqual(first, await readLocalCpaCapacityPlan(source));
  assert.equal(read.mock.callCount(), 1);

  const secondStat = await write(2, mtime + 10);
  assert.equal(secondStat.size, firstStat.size);
  assert.notEqual(secondStat.mtimeMs, firstStat.mtimeMs);
  assert.equal((await readLocalCpaCapacityPlan(source)).accounts[0]?.weight, 2);
  assert.equal(read.mock.callCount(), 2);

  const thirdStat = await write(10, mtime + 10);
  assert.equal(thirdStat.mtimeMs, secondStat.mtimeMs);
  assert.notEqual(thirdStat.size, secondStat.size);
  assert.equal((await readLocalCpaCapacityPlan(source)).accounts[0]?.weight, 10);
  assert.equal(read.mock.callCount(), 3);
});

test('a missing snapshot shares estimator failures through the retry window and sees a new snapshot immediately', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vsp-estimator-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inventoryPath = join(directory, 'inventory.json');
  const usageStatePath = join(directory, 'usage.json');
  const snapshotPath = join(directory, 'plan.json');
  const source = { snapshotPath, inventoryPath, usageStatePath };
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);

  const [first, concurrent] = await Promise.allSettled([readLocalCpaCapacityPlan(source), readLocalCpaCapacityPlan(source)]);
  assert.equal(first.status, 'rejected');
  assert.equal(concurrent.status, 'rejected');
  assert.strictEqual(first.reason, concurrent.reason);
  await assert.rejects(readLocalCpaCapacityPlan(source), error => error === first.reason);

  elapsed = 5_000;
  let nextError: unknown;
  await assert.rejects(readLocalCpaCapacityPlan(source), error => {
    nextError = error;
    return error !== first.reason;
  });
  await assert.rejects(readLocalCpaCapacityPlan(source), error => error === nextError);

  await writeFile(snapshotPath, JSON.stringify({ checked_at, accounts: [card] }));
  assert.deepEqual(await readLocalCpaCapacityPlan(source), { checked_at, accounts: [card] });
});

async function fixture(configured = true) {
  const directory = await mkdtemp(join(tmpdir(), 'vsp-malformed-capacity-'));
  const snapshotPath = join(directory, 'plan.json');
  const statePath = join(directory, 'pins.json');
  const set = (plan: unknown) => writeFile(snapshotPath, JSON.stringify(plan));
  const select = createCpaModelScheduler({ statePath, capacitySource: { snapshotPath }, now: () => now,
    ...(configured ? { readConfiguredPrefixes: async () => ['cpa1', 'cpa2'] as const } : {}) });
  return { set, select, statePath, snapshotPath };
}

test('malformed-capacity-is-unknown', async t => {
  for (const [label, snapshot] of corrupt) await t.test(label, async () => {
    const f = await fixture();
    await f.set({ checked_at, accounts: [card, { ...card, prefix: 'cpa2' }] });
    assert.equal(await f.select(`cpa1/${model}`, 'pinned'), `cpa1/${model}`);
    const before = await readFile(f.statePath, 'utf8');
    await f.set(snapshot);
    const warnings: string[] = [];
    assert.equal(await f.select(model, 'pinned', { onUnknownSelection: failure => warnings.push(failure.code) }), `cpa1/${model}`);
    assert.deepEqual(warnings, ['CPA_CAPACITY_UNAVAILABLE']);
    assert.equal(await readFile(f.statePath, 'utf8'), before);
    await assert.rejects(readLocalCpaCapacityPlan({ snapshotPath: f.snapshotPath }), { code: 'CPA_CAPACITY_UNAVAILABLE' });
  });

  await t.test('removed card stays excluded; unknown never authorizes another route', async () => {
    const f = await fixture();
    await f.set({ checked_at, accounts: [card, { ...card, prefix: 'cpa2' }] });
    assert.equal(await f.select(`cpa1/${model}`, 'removed'), `cpa1/${model}`);
    await f.set({ checked_at, accounts: [{ ...card, prefix: 'cpa2' }] });
    assert.equal(await f.select(model, 'removed', { failover: 'never' }), undefined);
    const before = await readFile(f.statePath, 'utf8');
    assert.deepEqual(JSON.parse(before).removedAccounts, ['cpa1']);
    await f.set({ checked_at, accounts: [card, { ...card, prefix: 'cpa99' }, null] });
    assert.equal(await f.select(model, 'removed', { failover: 'never' }), undefined);
    assert.equal(await f.select(`cpa99/${model}`, 'not-configured'), undefined);
    assert.equal(await readFile(f.statePath, 'utf8'), before);
    assert.equal(await f.select(model, 'removed', { failover: 'unavailable' }), `cpa2/${model}`);
    assert.deepEqual(JSON.parse(await readFile(f.statePath, 'utf8')).removedAccounts, ['cpa1']);
  });

  await t.test('stale or future observations cannot authorize an unconfigured prefix', async () => {
    const f = await fixture(false);
    for (const drift of [-3_600_000, 61_000]) {
      await f.set({ checked_at: new Date(now + drift).toISOString(), accounts: [{ ...card, prefix: 'cpa99' }] });
      assert.equal(await f.select(model, 'automatic'), undefined);
      assert.equal(await f.select(`cpa99/${model}`, 'explicit'), undefined);
      await assert.rejects(readFile(f.statePath, 'utf8'), { code: 'ENOENT' });
    }
  });
});
