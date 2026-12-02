import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadRoutingDefaults, loadPolicyDefaults, BUNDLED_ROUTING, BUNDLED_POLICIES } from '../src/default-data.js';
import { modelFallbacks, roleRoutePolicy } from '../src/fallback-policy.js';
import { allowedExpertModels, DelegationController, planDelegationUpdate, parseExpertRouting, validateRouting, type DelegationSnapshot, type DelegationCatalog } from '../src/delegation.js';
import { validatePolicyRoutes } from '../src/policy-inheritance.js';
const rawRouting = () => JSON.parse(readFileSync(new URL('../defaults/routing.json', import.meta.url), 'utf8'));
const rawPolicy = () => JSON.parse(readFileSync(new URL('../defaults/policies.json', import.meta.url), 'utf8'));
const primary = { provider: 'test-primary', model: 'gpt-test' }, alternate = { provider: 'test-backup', model: 'backup-exact' };
function snapshot(): DelegationSnapshot { return { source: { ns: 'vsp', revision: 0, value: {}, user: {} }, pool: { ns: 'pool', revision: 0, value: { enabled: true, allowedModels: [] }, user: {} } }; }
const catalog = (): DelegationCatalog => ({ models: Object.values(BUNDLED_ROUTING.roles).map(r => ({ provider: r.provider, model: r.model, name: r.model, efforts: ['low', 'high'] })) });

test('bundled recommendations come from versioned JSON and are immutable, not active fallback permission', () => {
  assert.deepEqual(loadRoutingDefaults(rawRouting()), BUNDLED_ROUTING); assert.deepEqual(loadPolicyDefaults(rawPolicy()), BUNDLED_POLICIES);
  assert.ok(Object.isFrozen(BUNDLED_ROUTING.roles)); assert.ok(Object.isFrozen(BUNDLED_POLICIES.gpt.other));
  assert.deepEqual(modelFallbacks(primary), []);
  assert.deepEqual(modelFallbacks({ provider: 'test', model: 'gemini-test' }, {}, { role: 'writer', source: 'delegation' }), []);
  assert.ok(!allowedExpertModels(BUNDLED_ROUTING, {}).some(r => r.provider === BUNDLED_POLICIES.gpt.other[0]!.provider && r.model === BUNDLED_POLICIES.gpt.other[0]!.model));
});
test('pure data overrides alter recommendations while explicit profile route/effort wins exactly', () => {
  const raw = rawRouting(); raw.roles.executor.primary = { ...primary, effort: 'low' };
  const defaults = loadRoutingDefaults(raw); assert.deepEqual(defaults.roles.executor, { ...primary, effort: 'low', fallback: null });
  const explicit = structuredClone(defaults); explicit.roles.executor = { ...alternate, effort: null, fallback: null, onUnavailable: 'stop' };
  assert.deepEqual(parseExpertRouting(explicit).roles.executor, explicit.roles.executor);
  const policy = rawPolicy(); policy.modelChains.gpt.other = [alternate];
  assert.deepEqual(loadPolicyDefaults(policy).gpt.other, [alternate]);
});
test('schema rejects unknown keys/roles/versions and duplicate chain references without falling back', () => {
  for (const change of [(d: any) => { d.version = 99; }, (d: any) => { d.roles.admin = d.roles.executor; }, (d: any) => { d.roles.executor.primary.secret = 'forbidden'; }]) { const raw = rawRouting(); change(raw); assert.throws(() => loadRoutingDefaults(raw)); }
  const p = rawPolicy(); p.modelChains.gpt.other.push(p.modelChains.gpt.other[0]); assert.throws(() => loadPolicyDefaults(p));
});
test('empty profile displays pending recommendation with diagnostic and cannot grow the pool', async () => {
  const state = snapshot(), before = structuredClone(state); let writes = 0;
  const controller = new DelegationController({ read: async () => structuredClone(state), catalog: async () => catalog(), mutate: async () => { writes++; } });
  const view = await controller.get(); assert.equal(view.sync.state, 'needs-save'); assert.ok(view.sync.codes.includes('delegationSourceMissing'));
  assert.throws(() => planDelegationUpdate(state, view.config), /delegationSourceMissing/);
  await assert.rejects(controller.save({ revision: view.revision, config: view.config }), /delegationSourceMissing/);
  assert.equal(writes, 0); assert.deepEqual(state, before);
});
test('unknown/removed default references are visibly missing and cannot be saved even unchanged', async () => {
  const state = snapshot(); state.pool.value.allowedModels = Object.values(BUNDLED_ROUTING.roles).map(({ provider, model }) => ({ provider, model }));
  const controller = new DelegationController({ read: async () => state, catalog: async () => ({ models: [] }), mutate: async () => { assert.fail('unknown default cannot write'); } });
  const view = await controller.get(); assert.ok(view.issues.some(i => i.code === 'delegationModelMissing'));
  await assert.rejects(controller.save({ revision: view.revision, config: view.config }), /delegationModelMissing/);
  const raw = rawRouting(); raw.roles.executor.primary.provider = 'unknown-default-provider';
  assert.ok(validateRouting(loadRoutingDefaults(raw), catalog().models).some(i => i.role === 'executor' && i.code === 'delegationModelMissing'));
});
test('missing legacy v1 optional specialties remain pending instead of adding recommended models to the pool', () => {
  const legacy = { version: 1, roles: Object.fromEntries(['explore', 'coder', 'frontend', 'plan', 'reviewer', 'consultant'].map(role => [role, { default: { ...primary, effort: null, fallback: null } }])) };
  const state = snapshot(); state.source.value.expertRouting = legacy; state.pool.value.allowedModels = [primary];
  const migrated = parseExpertRouting(legacy);
  assert.throws(() => planDelegationUpdate(state, migrated), /delegationSourceMissing/);
  assert.deepEqual(state.pool.value.allowedModels, [primary]);
});
test('explicit global profile chains are still inherited by roles with absent activation fields', () => {
  const config = { gpt: { other: [alternate] } }, route = { ...primary, effort: null, fallback: null };
  assert.deepEqual(modelFallbacks(primary, config, { role: 'executor', source: 'delegation' }, roleRoutePolicy(route)), [alternate]);
  assert.deepEqual(modelFallbacks(primary, { gpt: { other: [] } }, { role: 'executor', source: 'delegation' }), []);
  assert.deepEqual(modelFallbacks(primary, config, undefined, { allowFallback: false, allowChannelFallback: false }), []);
});
test('explicitly selected recommended chains still cannot bypass parent pool or registered directory', async () => {
  const target = BUNDLED_POLICIES.gpt.other[0]!, role = { role: 'executor' as const, source: 'delegation' as const };
  assert.deepEqual(modelFallbacks(primary, BUNDLED_POLICIES, role), BUNDLED_POLICIES.gpt.other);
  const child = { id: 'child', header: { origin: 'subagent', parentSession: 'parent' }, ownEvents: () => [] };
  const parent = { id: 'parent', ownEvents: () => [{ type: 'subagent/model-selection-policy', data: { allowedModels: [primary] } }] };
  const registry = { listProviders: () => [{ id: target.provider }], listModels: async () => [{ id: target.model }] };
  await assert.rejects(validatePolicyRoutes(child as any, [target], async () => parent as any, registry as any, () => [primary]), /outside the parent model pool/);
  assert.ok(validateRouting({ ...structuredClone(BUNDLED_ROUTING), roles: { ...BUNDLED_ROUTING.roles, executor: { ...target, effort: null, fallback: null } } }, []).length > 0);
});
