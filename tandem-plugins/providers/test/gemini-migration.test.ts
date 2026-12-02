import assert from 'node:assert/strict';
import test from 'node:test';
import { migratedRoute, nativeMigrationDispatch } from '../src/gemini-migration.js';
import { planProviderPolicy } from '../src/provider-policy.js';
import { validatePolicyRoutes } from '../src/policy-inheritance.js';

const old = { provider: 'antigravity', model: 'gemini-4-argon' };
const RELAY_ROUTE = { provider: 'example-relay', model: 'gemini-4-argon-medium' };
const migrations = [{ from: old, to: RELAY_ROUTE }];
const groups = [{ id: 'antigravity', name: 'AGY', models: [{ id: old.model, name: 'Gemini 4 Argon' }] }, { id: 'example-relay', name: 'example-relay', models: [{ id: RELAY_ROUTE.model, name: 'Gemini 4 Argon Medium' }] }];
test('explicit migration serves old AGY requests with fixed Argon Medium and drops unsupported effort', () => {
  const request = { ...old, reasoningEffort: 'high' };
  assert.deepEqual(migratedRoute(request, migrations), RELAY_ROUTE);
  assert.equal(migratedRoute(request), request);
  assert.deepEqual(planProviderPolicy(request, groups, undefined, { config: { routeMigrations: migrations } }), [RELAY_ROUTE]);
  assert.deepEqual(planProviderPolicy(request, groups), [request]);
  assert.deepEqual(planProviderPolicy({ provider: 'antigravity', model: 'unknown' }, groups, undefined, { config: { routeMigrations: migrations } }), []);
});
test('old native pool admits only the operator-specified Gemini successor without rewriting session policy', () => {
  const allowed = [old]; const before = structuredClone(allowed);
  assert.deepEqual(nativeMigrationDispatch(RELAY_ROUTE, allowed, migrations), old);
  assert.deepEqual(nativeMigrationDispatch(RELAY_ROUTE, allowed), RELAY_ROUTE);
  assert.deepEqual(nativeMigrationDispatch(RELAY_ROUTE, [RELAY_ROUTE], migrations), RELAY_ROUTE);
  assert.deepEqual(allowed, before);
});
test('fallback requires the current native pool even when a historical migration exists', async () => {
  const parent = { id: 'parent', snapshotEvents: () => [{ type: 'subagent/model-selection-policy', data: { allowedModels: [old] } }] };
  const child = { id: 'child', header: { origin: 'subagent', parentSession: 'parent' } };
  const catalog = { listModels: async () => [{ id: RELAY_ROUTE.model }] };
  await validatePolicyRoutes(child, [RELAY_ROUTE], async () => parent, catalog, () => [RELAY_ROUTE]);
  await assert.rejects(validatePolicyRoutes(child, [RELAY_ROUTE], async () => parent, catalog, () => [old]), /outside the parent model pool/);
  await assert.rejects(validatePolicyRoutes(child, [RELAY_ROUTE], async () => parent, catalog, () => [{ provider: 'agy-acp', model: RELAY_ROUTE.model }]), /outside the parent model pool/);
  await assert.rejects(validatePolicyRoutes(child, [RELAY_ROUTE], async () => parent, { listModels: async () => [] }, () => [RELAY_ROUTE]), /not registered/);
});


test('saved fallback chains also retire AGY, including when its old catalog is gone', () => {
  const kimi = { provider: 'kimi-coding', model: 'k3.1-pro' };
  const catalogs = [...groups.filter(group => group.id !== 'antigravity'), { id: kimi.provider, name: 'Kimi', models: [{ id: kimi.model, name: 'Kimi K3.1 Pro' }] }];
  assert.deepEqual(planProviderPolicy(kimi, catalogs, undefined, { config: { routeMigrations: migrations }, session: { routes: [old] } }), [kimi, RELAY_ROUTE]);
});
