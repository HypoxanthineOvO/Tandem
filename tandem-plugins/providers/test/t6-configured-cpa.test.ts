import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuredCpaAccounts, cpaBaseModel, cpaModelAccount, isCpaAccount, type CpaAccount } from '../src/cpa-account.js';
import { compileProviderAccess, projectLegacy, validateProviderAccess } from '../src/provider-access.js';
import { displayAccounts } from '../src/accounts.js';
import { createCpaModelScheduler, type CpaCapacityPlan } from '../src/cpa-scheduler.js';
import { readCpaAccess } from '../src/cpa-auth.js';
import { sameRouteModel } from '../src/route-model-identity.js';
import { isSameRoute } from '../src/route-equivalence.js';
import { routeTarget } from '../src/route-events-contract.js';
import { isGptModel } from '../src/fallback-policy.js';
const model = 'claude-test-model';
const prefixFor = (index: number): CpaAccount => `cpa${index * 11 + 1}`;
const records = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `account-${index}`, provider: 'claude-cpa', routeAccount: prefixFor(index),
  credentialFile: `/fixture-only/account-${index}.json`, pool_priority: 0 - index * 100, proxy_url: `http://127.0.0.1:${19000 + index}` }));

for (const count of [1, 5, 9]) test(`configured inventory of arbitrary ${count} accounts preserves pairing, priority and proxy references`, () => {
  const accounts = records(count);
  assert.equal(displayAccounts(accounts).length, count);
  assert.deepEqual(configuredCpaAccounts(accounts), accounts.map(row => row.routeAccount));
  const migrated = compileProviderAccess({ accounts, relayDirectoryAccounts: [], quotaCards: {}, providerIds: ['anthropic'] });
  assert.deepEqual(validateProviderAccess(migrated), []);
  assert.deepEqual(migrated.bindings.map(row => row.routeAccount), accounts.map(row => row.routeAccount));
  assert.deepEqual(projectLegacy(JSON.parse(JSON.stringify(migrated))).accounts, accounts);
  assert.deepEqual(configuredCpaAccounts([], migrated), accounts.map(row => row.routeAccount));
  assert.deepEqual(configuredCpaAccounts(accounts, { version: 1, bindings: [] }), accounts.map(row => row.routeAccount));
  for (const row of accounts) {
    const prefixed = `${row.routeAccount}/${model}`;
    assert.ok(isCpaAccount(row.routeAccount)); assert.equal(cpaModelAccount(prefixed), row.routeAccount); assert.equal(cpaBaseModel(prefixed), model);
    assert.ok(sameRouteModel({ provider: 'anthropic', model: prefixed }, { provider: 'anthropic', model }));
    assert.ok(isSameRoute({ provider: 'anthropic', model: prefixed }, { provider: 'anthropic', model }));
    assert.equal(routeTarget({ provider: 'anthropic', model: prefixed }).account, row.routeAccount);
    assert.ok(isGptModel(`${row.routeAccount}/gpt-fixture`));
  }
});

for (const count of [1, 5, 9]) test(`scheduler uses configured ${count}-account priorities and records same-model account switches`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-t6-inventory-')); // isolated diagnostic fixture, never real auth
  const now = Date.parse('2026-11-15T00:00:00Z');
  const accounts = records(count);
  const plan: CpaCapacityPlan = { checked_at: new Date(now).toISOString(), accounts: accounts.map((row, index) => ({ prefix: row.routeAccount, eligible: true, weight: 1000000, pool_priority: row.pool_priority,
    weekly_resets_at: new Date(now + index * 3600_000).toISOString(), five_hour_remaining_percent: 100 })) };
  const switches: string[] = [];
  const scheduler = createCpaModelScheduler({ statePath: join(root, 'state.json'), now: () => now, readPlan: async () => structuredClone(plan), readConfiguredPrefixes: async () => configuredCpaAccounts(accounts) });
  let previous = await scheduler(model, 'fixture-session');
  assert.equal(cpaModelAccount(previous!), accounts[0]!.routeAccount);
  for (let index = 1; index < count; index++) {
    plan.accounts[index - 1]!.eligible = false; plan.accounts[index - 1]!.reason = 'quota-exhausted';
    const next = await scheduler(model, 'fixture-session', { failover: 'unavailable', failedModel: previous, failure: { code: 'QUOTA_EXHAUSTED' }, onSwitch: prior => { switches.push(prior); } });
    assert.equal(cpaModelAccount(next!), accounts[index]!.routeAccount);
    assert.ok(sameRouteModel({ provider: 'anthropic', model: previous! }, { provider: 'anthropic', model: next! }));
    previous = next;
  }
  assert.equal(switches.length, count - 1);
  // Per-account proxy follows the explicitly bound synthetic auth fixture, not list position.
  for (const row of accounts) {
    const path = join(root, `${row.id}.json`);
    await writeFile(path, JSON.stringify({ type: 'claude', access_token: 'synthetic-fixture-value', proxy_url: row.proxy_url }));
    assert.equal((await readCpaAccess(path)).proxyUrl, row.proxy_url);
  }
});

test('missing configuration is explicit pending/not-configured and never scans credential directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-t6-unconfigured-'));
  let readPlan = 0; let failure: { code: string; message?: string } | undefined;
  const scheduler = createCpaModelScheduler({ statePath: join(root, 'state.json'), readConfiguredPrefixes: async () => [], readPlan: async () => { readPlan++; throw new Error('must not query'); } });
  assert.equal(await scheduler(model, 'unconfigured', { onUnavailable: value => { failure = value; } }), undefined);
  assert.equal(failure?.code, 'CPA_NOT_CONFIGURED'); assert.match(failure?.message ?? '', /pairing is pending/); assert.equal(readPlan, 0);
});
