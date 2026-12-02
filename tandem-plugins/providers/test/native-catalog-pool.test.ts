import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeCatalogSnapshot } from '../src/native-catalog-snapshot.js';
import { currentHostModelPool } from '../src/host-model-pool.js';
import { DEFAULT_EXPERT_ROUTING, type DelegationCatalog } from '../src/delegation.js';
import { addCatalogModels, migrateModelRouting, parseModelRouting, planModelSources, resolveModelRouting, routeEnabled, storeModelRouting } from '../src/model-routing.js';
import { assertAllowedModelSelection } from '../../../packages/subagent/subagent-delegation/src/model-selection.ts';

const terra = { provider: 'example-codex-gateway', model: 'gpt-6.1-terra' };
const catalog: DelegationCatalog = { models: [{ ...terra, name: 'Terra', efforts: ['medium'] }], unavailableProviders: [] };
function template() {
  const resolution = migrateModelRouting(structuredClone(DEFAULT_EXPERT_ROUTING));
  resolution.modelRouting.subagentPool.models.push('gpt-6.1-terra');
  resolution.modelRouting.subagentPool.models = [...new Set(resolution.modelRouting.subagentPool.models)];
  resolution.modelRouting.sources[terra.provider] = { id: terra.provider, name: 'Example Codex Gateway', kind: 'relay', enabled: true, accounts: [] };
  return resolution;
}
test('native catalog adds missing canonical implementations before child admission, and removes unregistered providers', async () => {
  const snapshot = createNativeCatalogSnapshot(async () => catalog);
  const providers = new Set(['openai-codex', 'example-codex-gateway']);
  const current = () => { const resolution = template(); return { resolution, routes: currentHostModelPool(resolution, providers, [], snapshot.read(providers)) }; };
  assert.ok(!current().routes.some(route => route.provider === terra.provider && route.model === terra.model));
  await snapshot.refresh();
  const loaded = current();
  assert.ok(loaded.routes.some(route => route.provider === terra.provider && route.model === terra.model));
  assert.doesNotThrow(() => assertAllowedModelSelection({ routes: loaded.routes }, {}, terra, terra));
  assert.equal(planModelSources(loaded.resolution, terra, { explicitProvider: true })[0]?.provider, terra.provider);
  providers.delete(terra.provider);
  assert.ok(!current().routes.some(route => route.provider === terra.provider));
  snapshot.dispose();
  assert.equal(snapshot.read(new Set([terra.provider])).length, 0);
});

test('disabled source excludes its provider from the Host pool despite stale settings and an enabled alternate source ID', () => {
  const routing = template().modelRouting;
  const disabled = { provider: 'example-relay', model: 'gemini-4-carbon' };
  const enabled = { provider: 'example-relay-gpt', model: 'gpt-6.1-sol' };
  const acp = { provider: 'agy-acp', model: disabled.model, execution: 'external' as const, name: 'Carbon', efforts: ['medium'] };
  routing.sources['example-relay'] = { id: 'example-relay', name: 'example-relay', enabled: false, kind: 'relay', accounts: [] };
  routing.sources['other-source-id'] = { ...routing.sources['example-relay'], id: 'other-source-id', enabled: true };
  routing.families.gemini = { name: 'Gemini', vendor: 'Google', policy: { steps: [{ source: 'other-source-id', when: [] }], returnAfterMinutes: null } };
  routing.models[disabled.model] = { id: disabled.model, name: 'Gemini Carbon', vendor: 'Google', family: 'gemini',
    implementations: { 'other-source-id': disabled } };
  const legacy = { ...DEFAULT_EXPERT_ROUTING, extraModels: [disabled, enabled] };
  const pool = () => {
    const resolution = resolveModelRouting(legacy, routing, {}, () => legacy, [disabled, enabled]);
    const routes = currentHostModelPool(resolution, new Set([disabled.provider, enabled.provider]), [acp], undefined, true);
    return { routes, resolution };
  };
  const current = pool();
  assert.equal(routeEnabled(current.resolution.modelRouting, disabled), false);
  assert.throws(() => assertAllowedModelSelection({ routes: current.routes }, {}, disabled, disabled), /not allowed/);
  assert.doesNotThrow(() => assertAllowedModelSelection({ routes: current.routes }, {}, enabled, enabled));
  assert.ok(current.routes.some(route => route.provider === acp.provider && route.model === acp.model));
  routing.sources['example-relay'].enabled = true;
  assert.doesNotThrow(() => assertAllowedModelSelection({ routes: pool().routes }, {}, disabled, disabled));
});
test('explicit profile Terra implementation coexists with native discovery without duplicates or external admission', async () => {
  const resolution = template();
  resolution.modelRouting.models['gpt-6.1-terra']!.implementations['example-codex-gateway'] = { ...terra, execution: 'native' };
  const routes = currentHostModelPool(resolution, new Set([terra.provider]), [], catalog.models);
  assert.deepEqual(routes.filter(route => route.model === terra.model), [terra]);
  assert.deepEqual(currentHostModelPool(template(), new Set([terra.provider]), [], [{ ...catalog.models[0]!, execution: 'external' }]).filter(route => route.model === terra.model), []);
});
test('catalog generation barrier rejects late completion and failed refresh retains only prior routes', async () => {
  const pending: Array<(value: DelegationCatalog) => void> = [];
  const snapshot = createNativeCatalogSnapshot(() => new Promise(resolve => pending.push(resolve)));
  const old = snapshot.refresh(), newer = snapshot.refresh();
  pending[1]!({ ...catalog, models: [{ ...catalog.models[0]!, model: 'gpt-6.1-sol' }] }); await newer;
  pending[0]!(catalog); await old;
  assert.equal(snapshot.read(new Set([terra.provider]))[0]?.model, 'gpt-6.1-sol');
  const failed = snapshot.refresh(); pending[2]!({ models: catalog.models, unavailableProviders: [terra.provider] }); await failed;
  assert.equal(snapshot.read(new Set([terra.provider]))[0]?.model, 'gpt-6.1-sol');
  snapshot.dispose();
});

test('console sparse save retains catalog-only native implementations for cold pool reads', () => {
  const resolution = template();
  const dynamic = { provider: 'native-runtime', model: 'gpt-6.1-terra', name: 'Terra', efforts: ['medium'] };
  addCatalogModels(resolution, [dynamic]);
  const saved = storeModelRouting(resolution.modelRouting, [dynamic]);
  const restored = { ...resolution, modelRouting: parseModelRouting(saved) };
  const cold = currentHostModelPool(restored, new Set([dynamic.provider]), []);
  assert.ok(cold.some(route => route.provider === dynamic.provider && route.model === dynamic.model));
  assert.doesNotThrow(() => assertAllowedModelSelection({ routes: cold }, {}, dynamic, dynamic));
});
test('explicit native gateway Terra survives save/read with no preload or registered provider', () => {
  const resolution = template();
  resolution.modelRouting.models['gpt-6.1-terra']!.implementations['example-codex-gateway'] = { ...terra, execution: 'native' };
  const saved = storeModelRouting(resolution.modelRouting, catalog.models);
  const restored = { ...resolution, modelRouting: parseModelRouting(saved) };
  assert.deepEqual(restored.modelRouting.models['gpt-6.1-terra']!.implementations['example-codex-gateway'], { ...terra, execution: 'native' });
  assert.ok(!currentHostModelPool(restored, new Set(), []).some(route => route.provider === terra.provider));
  const second = { ...restored, modelRouting: parseModelRouting(storeModelRouting(restored.modelRouting)) };
  assert.ok(currentHostModelPool(second, new Set([terra.provider]), []).some(route => route.model === terra.model));
});
