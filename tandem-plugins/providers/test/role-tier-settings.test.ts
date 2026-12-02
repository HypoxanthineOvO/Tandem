import assert from 'node:assert/strict';
import test from 'node:test';
import { ConsoleV3Controller } from '../src/console-v3.js';
import { ROLE_TIERS, type ExpertRoutingV3 } from '../src/console-v3-contract.js';
import { DEFAULT_EXPERT_ROUTING, type DelegationHost, type DelegationSnapshot } from '../src/delegation.js';
import { migrateModelRouting, planModelSources, resolveModelRouting, resolveRoleTier } from '../src/model-routing.js';

function fixture() {
  const legacy = migrateModelRouting(DEFAULT_EXPERT_ROUTING);
  const experts: ExpertRoutingV3 = { version: 3, removedRoles: Object.keys(legacy.expertRouting.roles).filter(role => role !== 'executor'), roles: {
    executor: { label: 'Execute', description: 'Work', access: 'write', model: 'deepseek-flash', effort: 'low', onAllSourcesDown: { mode: 'fallback', models: ['gpt-6.1-sol'], returnAfterMinutes: 5 } },
    custom: { label: 'Test', description: 'Read logs', access: 'read', model: 'deepseek-flash', effort: null, onAllSourcesDown: { mode: 'stop' } },
  } };
  const { modelRouting: routing } = legacy;
  routing.subagentPool.models = ['deepseek-flash', 'gpt-6.1-sol'];
  const state: DelegationSnapshot = {
    source: { ns: 'vsp', revision: 0, user: {}, value: { modelRouting: routing, expertRouting: experts } },
    pool: { ns: 'pool', revision: 0, user: {}, value: {} },
  };
  let writes = 0;
  const host: DelegationHost = {
    read: async () => structuredClone(state),
    catalog: async () => ({ models: Object.values(routing.models).flatMap(model => Object.values(model.implementations).map(impl => ({
      ...impl, execution: impl.execution === 'external' ? 'external' : undefined, name: model.name, efforts: ['low', 'high'],
    }))) }),
    mutate: async (_ns, ops) => {
      for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value);
      state.source.user = structuredClone(state.source.value);
      state.source.revision++;
      writes++;
    },
  };
  return { state, host, experts, writes: () => writes };
}

test('v3 reads never write; the first save persists three separate tiers and a Manager default', async () => {
  const f = fixture(), controller = new ConsoleV3Controller(f.host);
  const original = structuredClone(f.state.source.value);
  const before = await controller.read();
  assert.ok(before.ok);
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.state.source.value, original);
  const experts = before.value.config.expertRouting;
  assert.deepEqual(experts.positionDefaults.manager, { mode: 'inheritParent' });
  const executor = experts.roles.executor!;
  assert.equal(executor.defaultTier, 'standard');
  for (const tier of ROLE_TIERS) assert.deepEqual(executor.tiers[tier], { model: 'deepseek-flash', effort: 'low' });
  executor.tiers.hard.effort = 'high';
  executor.defaultTier = 'fast';
  experts.positionDefaults.manager = { mode: 'tiers', defaultTier: 'hard', tiers: {
    fast: { model: 'deepseek-flash', effort: 'low' }, standard: { model: 'deepseek-flash', effort: null }, hard: { model: 'gpt-6.1-sol', effort: 'high' },
  } };
  const saved = await controller.save({ revision: before.value.revision, expertRouting: experts });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal(f.writes(), 1);
  const reopened = await new ConsoleV3Controller(f.host).read();
  assert.ok(reopened.ok);
  assert.deepEqual(reopened.value.config.expertRouting, experts);
  assert.equal(reopened.value.roles.find(row => row.id === 'executor')?.tierViews.hard.effort, 'high');
  assert.equal(reopened.value.roles.find(row => row.id === 'custom')?.access, 'read');
  assert.equal(reopened.value.roles.some(row => row.id === 'reviewer-doc' || row.id === 'manager'), false);
  assert.equal(reopened.value.managerViews?.hard.recommendedModelId, 'gpt-6.1-sol');
  const resolution = resolveModelRouting(f.state.source.value.expertRouting, f.state.source.value.modelRouting, {}, () => assert.fail('v4 must not read legacy'));
  assert.equal(resolveRoleTier(resolution, 'executor')?.tier, 'fast');
  assert.equal(planModelSources(resolution, { provider: '', model: '' }, { role: 'manager' })[0]?.canonicalModel, 'gpt-6.1-sol');
  assert.deepEqual(await controller.save({ revision: reopened.value.revision, expertRouting: f.experts }), { ok: false, code: 'consoleConflict', issues: ['expertRouting.version: refresh Settings'] });
  assert.equal(f.writes(), 1);
});

test('Settings refuses to save unsupported effort or a dangling tier before touching profile', async () => {
  const f = fixture(), controller = new ConsoleV3Controller(f.host), before = await controller.read();
  assert.ok(before.ok);
  const experts = before.value.config.expertRouting;
  experts.roles.executor!.tiers.hard.effort = 'unsupported';
  const bad = await controller.save({ revision: before.value.revision, expertRouting: experts });
  assert.deepEqual(bad, { ok: false, code: 'consoleEffortUnsupported', issues: ['executor.hard'] });
  experts.roles.executor!.tiers.hard = { model: 'gpt-6.1-sol', effort: 'high' };
  experts.roles.executor!.onAllSourcesDown = { mode: 'stop' };
  const routing = before.value.config.modelRouting;
  routing.subagentPool.models = ['deepseek-flash'];
  const pool = await controller.save({ revision: before.value.revision, expertRouting: experts, modelRouting: routing });
  assert.deepEqual(pool, { ok: false, code: 'consolePoolMissing', issues: ['executor.hard: gpt-6.1-sol'] });
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.state.source.value.expertRouting, f.experts);
});
