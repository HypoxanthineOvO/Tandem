import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { exportCpaInventory, cpaModelAccount, type CpaAccount } from '../src/cpa-account.js';
import { createCpaModelScheduler, readLocalCpaCapacityPlan } from '../src/cpa-scheduler.js';
import { installCpaCatalogAliases } from '../src/cpa-aliases.js';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import { ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm';
const model = 'claude-fixture';
const account = (index: number): CpaAccount => `cpa${index * 19 + 2}`;
const token = 'fixture-sensitive-not-for-output';
for (const provider of ['cpa-claude', 'anthropic']) test(`${provider} quota failover keeps Opus medium and skips a higher-priority card that lacks it`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-effort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.parse('2026-11-15T00:00:00Z');
  const model = 'claude-opus-5-5';
  const inventory: CpaAccount[] = ['cpa3', 'cpa4', 'cpa5'];
  const scheduler = createCpaModelScheduler({
    statePath: join(root, 'pins.json'), now: () => now,
    readConfiguredPrefixes: async () => inventory,
    readPlan: async () => ({
      checked_at: new Date(now).toISOString(),
      accounts: inventory.map((prefix, index) => ({ prefix, eligible: true, weight: 1, pool_priority: 3 - index })),
    }),
  });
  const models = [model, ...inventory.map(prefix => `${prefix}/${model}`)].map(id => ({ id, name: id }));
  const runtime: PolicyRuntime = {
    listProviders: () => [{ id: provider, name: 'CPA' }],
    listModels: async id => id === provider ? models : [],
    resolveModelInfo: async (id, modelId) => {
      assert.equal(id, provider);
      return { reasoning: { efforts: [{ id: modelId.startsWith('cpa4/') ? 'low' : 'medium' }] } };
    },
    stream: () => { throw new Error('unexpected network request'); },
  };
  const controller = createProviderPolicyController(runtime, { cpaModel: scheduler, sleep: async () => {} });
  const event = { agent: { session: { id: 'effort-failover' } }, turn: 1, step: 1, signal: new AbortController().signal };
  const request = async () => ({ provider, model, reasoningEffort: ReasoningEffortId('medium') });
  const actual = await controller.request(event, request);
  assert.deepEqual(actual, { provider, model: `cpa3/${model}`, reasoningEffort: 'medium' });
  const failure = { code: 'QUOTA_EXHAUSTED', message: 'CPA3 fixture exhausted' };
  async function* exhausted(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure } }; }
  for await (const _ of controller.stream({ ...actual, messages: [], sessionId: event.agent.session.id as never }, exhausted)) {}
  assert.deepEqual(await controller.requestError({ ...event, provider, failure }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, request), { provider, model: `cpa5/${model}`, reasoningEffort: 'medium' });
  assert.equal(await scheduler(model, event.agent.session.id), `cpa5/${model}`);
  assert.equal(await scheduler(`cpa4/${model}`, event.agent.session.id, { compatibleAccounts: new Set(['cpa3', 'cpa5']) }), undefined);
  assert.equal(await scheduler(model, event.agent.session.id), `cpa5/${model}`);
});
for (const scenario of ['cooldown', 'wrapped-cooldown', 'plain-429', 'other-account', 'wrapped-other-account', 'invalid-envelope'] as const) test(`stale capacity: ${scenario} ${scenario === 'cooldown' || scenario === 'wrapped-cooldown' ? 'switches accounts' : 'retries the same account'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-cooldown-'));
  const now = Date.parse('2026-11-15T00:00:00Z');
  const model = 'claude-opus-5-5';
  const inventory: CpaAccount[] = ['cpa4', 'cpa5'];
  const scheduler = createCpaModelScheduler({ statePath: join(root, 'pins.json'), now: () => now, readConfiguredPrefixes: async () => inventory,
    readPlan: async () => ({ checked_at: new Date(now - 86_400_000).toISOString(), accounts: inventory.map(prefix => ({ prefix, eligible: true, weight: 1, pool_priority: prefix === 'cpa4' ? 1 : 0 })) }) });
  const runtime: PolicyRuntime = { listProviders: () => [{ id: 'anthropic', name: 'CPA' }], listModels: async () => [{ id: model, name: model }, ...inventory.map(prefix => ({ id: `${prefix}/${model}`, name: model }))], resolveModelInfo: async () => ({}), stream: () => { throw new Error('no network'); } };
  const controller = createProviderPolicyController(runtime, { sessionPolicy: () => ({ allowFallback: false, cpaFailover: 'unavailable' }), config: { retry: { maxRetries: 1, fallbackOnTransient: false } }, cpaModel: scheduler, sleep: async () => {} });
  const event = { agent: { session: { id: `cooldown-${scenario}` } }, turn: 1, step: 1, signal: new AbortController().signal };
  const actual = await controller.request(event, async () => ({ provider: 'anthropic', model }));
  const mentioned = scenario === 'other-account' || scenario === 'wrapped-other-account' ? `${actual.model.startsWith('cpa4/') ? 'cpa5' : 'cpa4'}/${model}` : actual.model;
  const inner = `All credentials for model ${mentioned} are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.)`;
  const message = scenario === 'plain-429' ? 'rate limited' : scenario.startsWith('wrapped-') || scenario === 'invalid-envelope' ? `429 ${JSON.stringify({ type: 'error', error: { type: scenario === 'invalid-envelope' ? 'other_error' : 'rate_limit_error', message: inner } })}` : inner;
  if (scenario === 'wrapped-cooldown') assert.equal(message, `429 {"type":"error","error":{"type":"rate_limit_error","message":"All credentials for model cpa4/claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.)"}}`);
  const failure = { code: 'RATE_LIMIT', status: 429, message };
  async function* failed(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure } }; }
  for await (const _ of controller.stream({ ...actual, messages: [], sessionId: event.agent.session.id as never }, failed)) {}
  assert.deepEqual(await controller.requestError({ ...event, provider: 'anthropic', failure }, async () => undefined), { kind: 'retry' });
  const next = await controller.request(event, async () => ({ provider: 'anthropic', model }));
  if (scenario === 'cooldown' || scenario === 'wrapped-cooldown') assert.notEqual(next.model, actual.model);
  else assert.equal(next.model, actual.model);
});
for (const count of [1, 5, 9]) test(`Python uses exported ${count}-account inventory, opaque ids and configured priorities without auth discovery`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-p0-'));
  const now = Date.parse('2026-11-15T00:00:00Z');
  const rows = Array.from({ length: count }, (_, index) => ({ id: `opaque-${index}`, provider: 'claude-cpa', routeAccount: account(index), poolPriority: index ? 0 - index * 1000 : 0, credentialFile: `/not-opened/${token}`, token }));
  const inventory = exportCpaInventory(rows);
  assert.equal(JSON.stringify(inventory).includes(token), false);
  const inventoryPath = join(root, 'inventory.json'), statePath = join(root, 'usage.json');
  await writeFile(inventoryPath, JSON.stringify(inventory));
  await writeFile(statePath, JSON.stringify({ accounts: Object.fromEntries(rows.map(row => [row.id, { five_hour_used: 12, seven_day_used: 24, checked_at: new Date(now).toISOString(), seven_day_resets_at: new Date(now + 3600_000).toISOString(), http_status: 200, email: token, auth_index: token }])) }));
  const script = fileURLToPath(new URL('../src/cpa-capacity.py', import.meta.url));
  const result = spawnSync('/usr/bin/python3', [script, '--inventory', inventoryPath, '--state', statePath, '--now', new Date(now).toISOString()], { encoding: 'utf8' });
  assert.equal(result.status, 0); assert.equal(result.stderr, ''); assert.equal(result.stdout.includes(token), false);
  assert.equal(result.stdout.includes('auth_index'), false); assert.equal(result.stdout.includes('email'), false);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.accounts.map((row: { prefix: string }) => row.prefix).sort(), rows.map(row => row.routeAccount).sort());
  for (const row of rows) assert.equal(plan.accounts.find((item: { account: string }) => item.account === row.id).pool_priority, row.poolPriority);
  await writeFile(join(root, 'plan.json'), result.stdout);
  assert.equal((await readLocalCpaCapacityPlan({ snapshotPath: join(root, 'plan.json') })).accounts.length, count);
  const missing = spawnSync('/usr/bin/python3', [script], { encoding: 'utf8' });
  assert.equal(missing.status, 2); assert.equal(JSON.parse(missing.stdout).state, 'not-configured');
});
test('capacity subprocess fallback requires explicit inventory and usage paths, not private Auth paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-source-'));
  await assert.rejects(readLocalCpaCapacityPlan({ snapshotPath: join(root, 'not-created.json') }), { code: 'CPA_CAPACITY_NOT_CONFIGURED' });
});
for (const count of [1, 5, 9]) test(`controller exhausts configured ${count}-account set without a five-card cap or model substitution`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-switches-'));
  const now = Date.parse('2026-11-15T00:00:00Z');
  const inventory = Array.from({ length: count }, (_, index) => account(index));
  const scheduler = createCpaModelScheduler({ statePath: join(root, 'pins.json'), now: () => now, readConfiguredPrefixes: async () => inventory,
    readPlan: async () => ({ checked_at: new Date(now).toISOString(), accounts: inventory.map((prefix, index) => ({ prefix, eligible: true, weight: 1, pool_priority: 0 - index })) }) });
  const models = [{ id: model, name: model }, ...inventory.map(prefix => ({ id: `${prefix}/${model}`, name: model }))];
  const runtime: PolicyRuntime = { listProviders: () => [{ id: 'anthropic', name: 'CPA' }], listModels: async () => models, resolveModelInfo: async () => ({}), stream: () => { throw new Error('no network'); } };
  const kinds: string[] = [];
  const controller = createProviderPolicyController(runtime, { sessionPolicy: () => ({ allowFallback: false, cpaFailover: 'unavailable' }), cpaModel: scheduler, sleep: async () => {}, onRoute: event => { if (event.kind) kinds.push(event.kind); } });
  const event = { agent: { session: { id: `switch-${count}` } }, turn: 1, step: 1, signal: new AbortController().signal };
  const seen = new Set<string>();
  for (let index = 0; index < count; index++) {
    const actual = await controller.request(event, async () => ({ provider: 'anthropic', model }));
    assert.equal(actual.provider, 'anthropic'); assert.ok(actual.model.endsWith(`/${model}`)); seen.add(cpaModelAccount(actual.model)!);
    async function* failure(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', message: 'fixture exhausted' } } }; }
    for await (const _ of controller.stream({ ...actual, messages: [], sessionId: event.agent.session.id as never }, failure)) {}
    const recovery = await controller.requestError({ ...event, provider: 'anthropic', failure: { code: 'QUOTA_EXHAUSTED', message: 'fixture exhausted' } }, async () => undefined);
    assert.deepEqual(recovery, index + 1 < count ? { kind: 'retry' } : undefined);
  }
  assert.equal(seen.size, count); assert.equal(kinds.filter(kind => kind === 'account-switch').length, count - 1); assert.equal(kinds.includes('model-fallback'), false);
  assert.ok((await readFile(join(root, 'pins.json'), 'utf8')).length > 0);
});
test('generated pool alias labels do not borrow an arbitrary physical account display suffix', async () => {
  const catalog = { listModels: async (_provider: string) => [{ provider: 'anthropic', id: `${account(25)}/${model}`, name: `Private account ${token} · CPA 999` }],
    resolveModelInfo: async (_provider: string, _model: string) => ({ provider: 'anthropic', id: `${account(25)}/${model}`, name: `Private account ${token}` }) };
  const dispose = installCpaCatalogAliases(catalog);
  const alias = (await catalog.listModels('anthropic')).find(row => row.id === model);
  assert.ok(alias); assert.equal(alias.name.includes(token), false); assert.equal(alias.name.includes('999'), false);
  dispose();
});


for (const count of [1, 5, 9]) for (const snapshot of ['failed', 'stale'] as const) for (const failover of ['never', 'unavailable'] as const) test(`removed configured pin cannot survive ${snapshot} capacity with ${count} remaining accounts (${failover})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-removed-pin-'));
  const now = Date.parse('2026-11-15T00:00:00Z');
  const removed = account(100 + count), remaining = Array.from({ length: count }, (_, index) => account(index));
  let configured = [removed], outdated = false;
  const statePath = join(root, 'pins.json');
  const options = { statePath, now: () => now, readConfiguredPrefixes: async () => configured,
    readPlan: async () => {
      if (outdated && snapshot === 'failed') throw new Error('synthetic capacity failure');
      return { checked_at: new Date(now - (outdated ? 3600_000 : 0)).toISOString(), accounts: [{ prefix: removed, eligible: true, weight: 1 }] };
    } };
  assert.equal(await createCpaModelScheduler(options)(model, 'persistent-conversation'), `${removed}/${model}`);
  const before = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(before.removedAccounts?.includes(removed) ?? false, false);
  configured = remaining; outdated = true;
  const result = await createCpaModelScheduler(options)(model, 'persistent-conversation', { failover });
  if (failover === 'never') assert.equal(result, undefined);
  else { assert.ok(result); assert.ok(remaining.includes(cpaModelAccount(result)!)); }
  assert.notEqual(result, `${removed}/${model}`);
});
