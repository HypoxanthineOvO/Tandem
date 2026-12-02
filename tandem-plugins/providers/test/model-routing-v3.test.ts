import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXPERT_ROUTING, parseExpertRouting, type ExpertRouting } from '../src/delegation.js';
import { DEFAULT_MODEL_ROUTING, addCatalogModels, expandModelPool, identifyModel, migrateModelRouting, modelSources, parseExpertRoutingV3, parseModelRouting, planModelSources, sourceAllows } from '../src/model-routing.js';
import { migrateRoutingDocument } from '../src/routing-migration.js';
import { projectExpertRouting } from '../src/model-routing.js';
import { delegationPreset } from '../src/delegate-tool.js';
import { assertExternalTask } from '../src/external-routes.js';
import { normalizeExpertRole } from '../src/role-identity.js';
import type { FallbackPolicy } from '../src/fallback-policy.js';
import { productionRoutingV1 } from './production-routing-fixture.js';

export function productionV2(): ExpertRouting {
  const value = structuredClone(DEFAULT_EXPERT_ROUTING);
  for (const role of ['executor-light', 'executor', 'mentor', 'reviewer', 'computer']) {
    const model = ['mentor', 'reviewer'].includes(role) ? 'gpt-6-astra' : 'gpt-6.1-sol';
    value.roles[role] = { provider: 'example-codex-gateway', model, effort: role === 'computer' ? 'low' : role === 'executor-light' ? 'medium' : 'high', fallback: { provider: 'openai-codex', model, effort: null }, onUnavailable: 'fallback' };
  }
  value.roles.writer = { provider: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'medium', fallback: null, onUnavailable: 'stop' };
  value.roles.consultant!.onUnavailable = 'stop';
  return value;
}
export const productionPolicy: FallbackPolicy = { primaryRecheckMs: 600000, gpt: { other: [{ provider: 'example-relay-gpt', model: 'gpt-6.1-sol' }, { provider: 'example-alt-relay', model: 'k3.1-pro' }, { provider: 'zai-coding-cn', model: 'glm-5.3' }], terra: [{ provider: 'example-alt-relay', model: 'kimi-for-coding' }, { provider: 'zai-coding-cn', model: 'glm-5.3' }] } };

test('bundled sources and implementations use only official provider registrations', () => {
  const routing = parseModelRouting(DEFAULT_MODEL_ROUTING);
  assert.ok(Object.values(routing.sources).every(source => source.kind === 'official'));
  assert.equal(routing.models['deepseek-flash']!.implementations['deepseek-official']?.model, 'deepseek-flash');
  assert.ok(Object.values(routing.models).every(model => Object.keys(model.implementations).every(source => routing.sources[source])));
});
test('production v2 explicit same-model fallbacks migrate without global cross-model grants', () => {
  const r = migrateModelRouting(productionV2(), productionPolicy, undefined, [], ['agy-acp']);
  parseModelRouting(r.modelRouting); parseExpertRoutingV3(r.expertRouting, r.modelRouting);
  assert.equal(r.expertRouting.version, 3);
  assert.equal(r.expertRouting.roles.executor!.model, 'gpt-6.1-sol');
  assert.equal(r.expertRouting.roles.mentor!.model, 'gpt-6-astra');
  assert.deepEqual(r.modelRouting.families.gpt!.policy.steps.map(s => s.source), ['example-codex-gateway', 'openai-codex']);
  assert.deepEqual(r.expertRouting.roles.mentor!.onAllSourcesDown, { mode: 'stop' });
  assert.equal(r.expertRouting.roles['reviewer-doc']!.model, identifyModel(r.modelRouting, { provider: 'agy-acp', model: 'gemini-4-hydrogen' })?.model);
  assert.equal(r.expertRouting.roles['reviewer-doc']!.access, 'read');
  assert.ok(r.modelRouting.subagentPool.models.every(m => typeof m === 'string'));
  assert.equal(JSON.stringify(r.expertRouting).includes('provider'), false);
});
test('a new source with the same wire identity joins the model without conflating Sol and Astra', () => {
  const old = productionV2(); old.roles.mentor = { provider: 'unknown', model: 'gpt-6-astra', effort: null, fallback: null };
  const r = migrateModelRouting(old);
  assert.equal(r.expertRouting.roles.mentor!.model, 'gpt-6-astra');
  assert.deepEqual(r.modelRouting.models['gpt-6-astra']!.implementations.unknown, { provider: 'unknown', model: 'gpt-6-astra' });
  assert.equal(identifyModel(r.modelRouting, { provider: 'unknown', model: 'gpt-6.1-sol' }), undefined);
});
test('source failover and model fallback have independent switches; explicit sources stay first', () => {
  const r = migrateModelRouting(productionV2(), productionPolicy, undefined, [], ['agy-acp']), request = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
  r.expertRouting.roles.executor!.onAllSourcesDown = { mode: 'fallback', models: ['k3.1-pro', 'glm-5.3'], returnAfterMinutes: 10 };
  const automatic = planModelSources(r, request, { role: 'executor', session: { allowFallback: false } });
  assert.deepEqual(automatic.map(a => a.provider), ['example-codex-gateway', 'openai-codex']);
  const pinned = planModelSources(r, request, { role: 'executor', explicitProvider: true, session: { allowFallback: false } });
  assert.equal(pinned[0]!.provider, 'openai-codex');
  assert.equal(pinned[1]!.provider, 'example-codex-gateway');
  const single = planModelSources(r, request, { role: 'executor', explicitProvider: true, session: { allowFallback: false, allowChannelFallback: false } });
  assert.equal(single.length, 1);
  const fallbackOnly = planModelSources(r, request, { role: 'executor', session: { allowChannelFallback: false } });
  assert.equal(fallbackOnly[0]!.canonicalModel, 'gpt-6.1-sol');
  assert.equal(fallbackOnly[1]!.canonicalModel, 'k3.1-pro');
});
test('conditions distinguish auth, quota, model availability and the Nth failure', () => {
  const s = { source: 'relay', when: ['auth', 'quota', 'failures'] as const, failures: 3 };
  assert.equal(sourceAllows({ ...s, when: [...s.when] }, 'auth', 0), true);
  assert.equal(sourceAllows({ ...s, when: [...s.when] }, 'quota', 0), true);
  assert.equal(sourceAllows({ ...s, when: [...s.when] }, 'unavailable', 9), false);
  assert.equal(sourceAllows({ ...s, when: [...s.when] }, 'failures', 2), false);
  assert.equal(sourceAllows({ ...s, when: [...s.when] }, 'failures', 3), true);
});
test('external read-only admission requires catalog trust-instructions and never enters native pool', () => {
  const r = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  const id = r.expertRouting.roles['reviewer-doc']!.model;
  assert.equal(modelSources(r.modelRouting, id, { readonly: true }).length, 0);
  addCatalogModels(r, [{ provider: 'agy-acp', model: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['medium'], execution: 'external', readonlyRoles: 'trust-instructions', catalogSource: 'configured' }]);
  assert.equal(modelSources(r.modelRouting, id, { readonly: true }).length, 1);
  assert.equal(expandModelPool(r.modelRouting).some(m => m.provider === 'agy-acp'), false);
});
test('live model pool expands current implementations without historic session route snapshots', () => {
  const r = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  r.modelRouting.sources.fresh = { id: 'fresh', name: 'New source', kind: 'custom', enabled: true, accounts: [] };
  r.modelRouting.models['gpt-6.1-sol']!.implementations.fresh = { provider: 'new-provider', model: 'precise-wire-sol' };
  r.modelRouting.families.gpt!.policy.steps.push({ source: 'fresh', when: ['unavailable'] });
  assert.ok(expandModelPool(r.modelRouting).some(m => m.provider === 'new-provider' && m.model === 'precise-wire-sol'));
  r.modelRouting.sources.fresh.enabled = false;
  assert.equal(expandModelPool(r.modelRouting).some(m => m.provider === 'new-provider'), false);
});
test('production v1 web-profile shape migrates through the deployment document path', () => {
  // The exact input deploy/029/cutover-0.2.9.py feeds migrate-routing.mjs: a stopped
  // profile overlay holding v1 expertRouting plus the runtime fallback policy.
  const document = migrateRoutingDocument({ expertRouting: productionRoutingV1, fallbackPolicy: productionPolicy });
  assert.equal(document.expertRouting.version, 3);
  parseExpertRoutingV3(document.expertRouting, parseModelRouting(document.modelRouting));
  // GPT sources stay same-model; the Kimi/GLM chain becomes per-role cross-model fallback.
  assert.deepEqual(document.modelRouting.families.gpt!.policy.steps.map(s => s.source), ['openai-codex', 'example-relay-gpt']);
  assert.deepEqual(document.expertRouting.roles.executor!.onAllSourcesDown, { mode: 'fallback', models: ['k3.1-pro', 'glm-5.3'], returnAfterMinutes: 10 });
  assert.equal(document.expertRouting.roles.executor!.model, 'gpt-6.1-sol');
  assert.equal(document.expertRouting.roles['executor-light']!.model, 'gpt-6.1-terra');
  assert.deepEqual(document.expertRouting.roles['executor-light']!.onAllSourcesDown, { mode: 'fallback', models: ['kimi-for-coding', 'glm-5.3'], returnAfterMinutes: 10 });
  // The v1 extraModels pool survives as model ids, and the document reviewer ships read-only.
  for (const model of ['glm-5.3', 'k3.1-pro', 'MiniMax-M3']) assert.ok(document.modelRouting.subagentPool.models.includes(model));
  assert.equal(document.expertRouting.roles['reviewer-doc']!.access, 'read');
  assert.equal(document.expertRouting.roles['reviewer-doc']!.model, 'deepseek-flash');
  assert.equal(JSON.stringify(document.expertRouting).includes('"provider"'), false);
});
test('reviewer-doc resolves a dispatchable read-only external route after migration', () => {
  const r = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  const catalog = [{ provider: 'agy-acp', model: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['medium'], execution: 'external' as const, readonlyRoles: 'trust-instructions' as const, catalogSource: 'configured' as const }];
  addCatalogModels(r, catalog);
  const projected = projectExpertRouting(r);
  assert.deepEqual(projected.roles['reviewer-doc'], { provider: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'medium', fallback: null });
  assert.equal(normalizeExpertRole('reviewer-doc'), 'reviewer-doc');
  assert.equal(delegationPreset('reviewer-doc'), 'subagent-readonly');
  assert.doesNotThrow(() => assertExternalTask('reviewer-doc', {}, projected.roles['reviewer-doc']!, catalog));
  // The external pair serves document review but never enters the native subagent pool.
  assert.equal(expandModelPool(r.modelRouting).some(route => route.provider === 'agy-acp'), false);
});
test('schema rejects dangling model refs, duplicate pair identity and unsupported readonly capabilities', () => {
  const r = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  const roles = structuredClone(r.expertRouting); roles.roles.executor!.model = 'not-registered';
  assert.throws(() => parseExpertRoutingV3(roles, r.modelRouting));
  const models = structuredClone(r.modelRouting); models.models.duplicate = { ...models.models['gpt-6.1-sol']!, id: 'duplicate' };
  assert.throws(() => parseModelRouting(models), /duplicate implementation/);
  const invalid = structuredClone(r.modelRouting); (invalid.models['gpt-6.1-sol']!.implementations['openai-codex'] as any).readonlyRoles = 'allow-all';
  assert.throws(() => parseModelRouting(invalid));
});

test('catalog discovery retains exact wire identities without manufacturing legacy migration warnings', () => {
  const legacy = productionV2();
  legacy.roles.executor = { provider: 'legacy-private', model: 'unknown-legacy-wire', effort: null, fallback: null };
  const r = migrateModelRouting(legacy);
  const before = structuredClone(r.migration);
  assert.ok(before.some(notice => notice.code === 'isolated-model' && notice.message.includes('unknown-legacy-wire')));
  const catalog = [{ provider: 'catalog-private', model: 'fresh-wire-a', name: 'Fresh', efforts: [] }, { provider: 'catalog-private', model: 'fresh-wire-b', name: 'Fresh B', efforts: [] }];
  addCatalogModels(r, catalog);
  assert.deepEqual(r.migration, before);
  for (const entry of catalog) {
    const ref = identifyModel(r.modelRouting, entry); assert.ok(ref);
    const impl = r.modelRouting.models[ref.model]!.implementations[ref.source]!;
    assert.equal(impl.provider, entry.provider); assert.ok(impl.model === entry.model || impl.aliases?.includes(entry.model));
  }
});

test('Host pool dynamically admits only configured registered external catalog pairs already in the permitted pool', async () => {
  const { currentHostModelPool } = await import('../src/host-model-pool.js');
  const { externalRouteCatalog } = await import('../src/external-routes.js');
  const template = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  const modelId = 'gemini-4-hydrogen';
  const canonicalId = identifyModel(template.modelRouting, { provider: 'agy-acp', model: modelId })?.model;
  assert.ok(canonicalId && template.modelRouting.subagentPool.models.includes(canonicalId));
  let configured = ['agy-acp'], registered = true;
  let modelNames = [modelId];
  const provider = () => registered ? { capabilities: { externalModel: true }, externalReadonlyRoles: 'trust-instructions' as const, externalModels: modelNames.map(id => ({ id, name: id, efforts: ['medium'] })) } : undefined;
  const ctx = { get: (name: string) => name === 'subagents' ? { getProvider: (id: string) => id === 'agy-acp' ? provider() : undefined } : undefined };
  const current = () => currentHostModelPool(structuredClone(template), new Set(['openai-codex']), externalRouteCatalog(ctx as never, configured));
  const oldSession = () => current(), newSession = () => current();
  const contains = (routes: ReturnType<typeof current>) => routes.some(route => route.provider === 'agy-acp' && route.model === modelId);
  assert.equal(contains(oldSession()), true); assert.equal(contains(newSession()), true);
  assert.ok(current().some(route => route.provider === 'openai-codex'));
  modelNames = ['unlisted-model']; assert.equal(contains(oldSession()), false); assert.ok(!current().some(route => route.model === 'unlisted-model'));
  modelNames = [modelId]; registered = false; assert.equal(contains(oldSession()), false); assert.equal(contains(newSession()), false);
  registered = true; configured = []; assert.equal(contains(oldSession()), false);
  configured = ['agy-acp']; template.modelRouting.sources['agy-acp']!.enabled = false; assert.equal(contains(oldSession()), false);
  template.modelRouting.sources['agy-acp']!.enabled = true;
  template.modelRouting.subagentPool.models = template.modelRouting.subagentPool.models.filter(model => model !== canonicalId);
  assert.equal(contains(newSession()), false);
  assert.throws(() => assertExternalTask('manager', {}, { provider: 'agy-acp', model: modelId }, []), /Manager/);
  assert.throws(() => assertExternalTask('reviewer-doc', { inherit_context: true }, { provider: 'agy-acp', model: modelId }, [{ provider: 'agy-acp', model: modelId, name: modelId, efforts: [], execution: 'external', readonlyRoles: 'trust-instructions' }]), /Omit inherit_context/);
});
test('profile ACP catalog opt-in adds and removes an unknown-to-DSH model without a v3 pool edit', async () => {
  const { currentHostModelPool } = await import('../src/host-model-pool.js');
  const { externalRouteCatalog } = await import('../src/external-routes.js');
  const template = migrateModelRouting(productionV2(), {}, undefined, [], ['agy-acp']);
  const model = 'new-model-provided-after-release';
  assert.ok(!template.modelRouting.subagentPool.models.includes(model));
  const external = { provider: 'agy-acp', model, name: 'New', efforts: ['low'], execution: 'external' as const };
  const current = (catalog: typeof external[]) => currentHostModelPool(structuredClone(template), new Set(), catalog, [], true);
  assert.deepEqual(current([external]), [{ provider: external.provider, model }]);
  assert.deepEqual(current([]), []);
  template.modelRouting.sources['agy-acp']!.enabled = false;
  assert.deepEqual(current([external]), []);
  const ctx = { get: () => ({ getProvider: () => undefined }) };
  assert.throws(() => externalRouteCatalog(ctx as never, ['unregistered-acp'], true), /ACP backend "unregistered-acp" is not registered/);
});
