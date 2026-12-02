import { createServer } from 'node:http';
import { once } from 'node:events';
import { compileStrategy } from '../src/routing-strategy.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {} from '@deepseek-ai/dsh-agent-default-model';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import { Context } from '@deepseek-ai/cordis';
import { ConversationModels } from '@deepseek-ai/dsh-api-session-controller/src/conversation-models.ts';
import { DEFAULT_EXPERT_ROUTING, type DelegationCatalog, type DelegationHost, type DelegationSnapshot } from '../src/delegation.js';
import { DEFAULT_MODEL_ROUTING, addCatalogModels, identifyModel, migrateModelRouting, modelSources, parseModelRouting, planModelSources, resolveModelRouting, storeModelRouting, type RoutingResolution } from '../src/model-routing.js';
import { sessionSettings, POLICY_SETTINGS_EVENT } from '../src/policy-session.js';
import type { QuotaCardView } from '../src/quota-types.js';
import { selectModelIntent } from '../src/model-intent.js';
import { ConsoleV3Controller, buildConsoleV3View } from '../src/console-v3.js';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';

const direct = { provider: 'deepseek-official', model: 'deepseek-flash' };
const relay = { provider: 'example-alt-relay', model: 'deepseek-flash' };
function resolution(): RoutingResolution {
  const modelRouting = structuredClone(DEFAULT_MODEL_ROUTING);
  modelRouting.sources[relay.provider] = { id: relay.provider, name: 'Example Relay', enabled: true, kind: 'relay', accounts: [] };
  modelRouting.models[direct.model]!.implementations[relay.provider] = { ...relay };
  modelRouting.families.deepseek!.policy.steps = [{ source: direct.provider, when: [] }];
  modelRouting.subagentPool.models = ['deepseek-flash'];
  return { modelRouting, migration: [], expertRouting: { version: 3, removedRoles: ['executor-light', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer', 'reviewer-doc'], roles: { executor: { label: 'Executor', access: 'write', description: '', model: 'deepseek-flash', effort: null, onAllSourcesDown: { mode: 'stop' } } } } };
}
const allTriggers = ['auth', 'quota', 'failures', 'unavailable'] as const;

test('an unregistered first source is skipped before admission', () => {
  const r = resolution();
  r.modelRouting.families.deepseek!.policy.steps.push({ source: relay.provider, when: [...allTriggers] });
  assert.deepEqual(planModelSources(r, direct, { available: [relay] }).map(({ provider, model }) => ({ provider, model })), [relay]);
});
test('all policy sources can be absent while another exact same-model implementation works', () => {
  const r = resolution();
  assert.equal(modelSources(r.modelRouting, direct.model, { available: [relay] })[0]?.provider, relay.provider);
  assert.equal(planModelSources(r, direct, { available: [relay] })[0]?.canonicalModel, direct.model);
});
test('explicit policy-external pairs and aliases stay exact even when automatic channels are disabled', () => {
  const r = resolution();
  r.modelRouting.models[direct.model]!.implementations['example-alt-relay']!.aliases = ['deepseek-exact-alias'];
  for (const route of [relay, { ...relay, model: 'deepseek-exact-alias' }]) {
    const plan = planModelSources(r, route, { explicitProvider: true, available: [direct, route], session: { allowChannelFallback: false } });
    assert.deepEqual(plan.map(({ provider, model }) => ({ provider, model })), [route]);
  }
});
test('migration retains same-model sources from both extraModels and allowedModels after role priorities', () => {
  const legacy = structuredClone(DEFAULT_EXPERT_ROUTING);
  legacy.roles.executor = { ...direct, effort: null, fallback: null };
  legacy.extraModels = [relay];
  const r = migrateModelRouting(legacy, {}, undefined, [{ provider: 'dashscope-token-plan', model: direct.model }]);
  const order = r.modelRouting.families.deepseek!.policy.steps.map(s => s.source);
  assert.equal(order[0], direct.provider);
  assert.ok(order.includes(relay.provider));
  assert.ok(order.includes('dashscope-token-plan'));
});
test('source views retain disabled and unprioritized implementations separately from effective order', () => {
  const r = resolution();
  r.modelRouting.sources['deepseek-official']!.enabled = false;
  const view = buildConsoleV3View(snapshot(r), { models: [{ ...direct, name: 'D', efforts: [] }, { ...relay, name: 'D', efforts: [] }] });
  const model = view.models.find(m => m.id === direct.model)!;
  assert.deepEqual(model.sources.find(s => s.id === direct.provider), { id: direct.provider, enabled: false, inPolicy: true, available: true });
  assert.deepEqual(model.sources.find(s => s.id === relay.provider), { id: relay.provider, enabled: true, inPolicy: false, available: true });
  assert.deepEqual(model.effectiveSources, [relay.provider]);
});
function snapshot(r: RoutingResolution): DelegationSnapshot {
  return { source: { ns: 'vsp', revision: 0, value: { modelRouting: r.modelRouting, expertRouting: r.expertRouting }, user: {} }, pool: { ns: 'pool', revision: 0, value: {}, user: {} } };
}
test('console saves stay sparse across catalog growth, read/save cycles and selected isolated models', async () => {
  const r = resolution(), state = snapshot(r);
  const catalog: DelegationCatalog = { models: Array.from({ length: 240 }, (_, i) => ({ provider: 'discovered', model: 'model-' + i, name: 'Model ' + i, efforts: ['low'] })) };
  catalog.models.push({ ...relay, name: 'D', efforts: ['low'] });
  const host: DelegationHost = {
    read: async () => structuredClone(state), catalog: async () => catalog,
    mutate: async (_ns, ops, revision) => {
      assert.equal(revision, state.source.revision);
      for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value); else delete state.source.value[op.path[0]!];
      state.source.user = structuredClone(state.source.value); state.source.revision++;
    },
  };
  const console = new ConsoleV3Controller(host);
  const before = await console.read(); assert.ok(before.ok);
  const config = before.value.config.modelRouting;
  const selected = 'local/discovered/model-7';
  config.subagentPool.models.push(selected);
  config.overrides[selected] = { steps: [{ source: 'discovered', when: [] }], returnAfterMinutes: 17 };
  config.display.hiddenCards.push('discovered');
  const saved = await console.save({ revision: before.value.revision, modelRouting: config }); assert.ok(saved.ok, JSON.stringify(saved));
  const stored = state.source.value.modelRouting as ReturnType<typeof storeModelRouting>;
  assert.equal(stored.inheritDefaults, true);
  assert.deepEqual(Object.keys(stored.models), [direct.model]);
  assert.deepEqual(stored.models[direct.model]?.implementations[relay.provider], relay);
  assert.equal(Object.keys(stored.families).length, 1);
  assert.ok(JSON.stringify(stored).length < 2000);
  const byId = (models: typeof saved.value.models) => Object.fromEntries(models.map(model => [model.id, model]));
  assert.deepEqual(byId(saved.value.models), byId(buildConsoleV3View(snapshot({ ...r, modelRouting: config }), catalog).models));
  assert.ok(saved.value.pool.models.includes(selected));
  const again = await console.save({ revision: saved.value.revision, modelRouting: saved.value.config.modelRouting }); assert.ok(again.ok);
  assert.deepEqual(state.source.value.modelRouting, stored);
  const restored = resolveModelRouting(r.expertRouting, stored, {}, () => DEFAULT_EXPERT_ROUTING);
  assert.equal(identifyModel(restored.modelRouting, { provider: 'discovered', model: 'model-7' })?.model, selected);
  assert.equal(restored.modelRouting.models['local/discovered/model-8'], undefined);
});
test('sparse serialization preserves explicit mappings, source edits and removals', () => {
  const r = resolution();
  addCatalogModels(r, [{ provider: 'custom', model: 'wire', name: 'Wire', efforts: ['low'] }]);
  r.modelRouting.models['local/custom/wire']!.name = 'User mapping';
  r.modelRouting.sources.custom!.name = 'User source';
  r.modelRouting.sources['example-alt-relay']!.enabled = false;
  const saved = storeModelRouting(r.modelRouting);
  assert.equal(saved.models['local/custom/wire']?.name, 'User mapping');
  assert.equal(parseModelRouting(saved).models['local/custom/wire']?.name, 'User mapping');
  assert.equal(parseModelRouting(saved).sources['example-alt-relay']!.enabled, false);
  const full = structuredClone(DEFAULT_MODEL_ROUTING);
  delete full.models['gpt-5.5'];
  assert.equal(parseModelRouting(storeModelRouting(full)).models['gpt-5.5'], undefined);
});

function runtime(available: Array<{ provider: string; model: string }>): PolicyRuntime {
  return { listProviders: () => [...new Set(available.map(r => r.provider))].map(id => ({ id, name: id })), listModels: async provider => available.filter(r => r.provider === provider).map(r => ({ id: r.model, name: r.model })), resolveModelInfo: async () => ({}), stream: async function* () {} };
}
async function collect(source: AsyncIterable<StreamChunk>) { const out: StreamChunk[] = []; for await (const item of source) out.push(item); return out; }
const success: StreamChunk = { type: 'finish', reason: { kind: 'stop' } };
const unavailable: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_UNAVAILABLE', status: 404, message: 'missing' } } };

test('policy-external selection survives both auxiliary stream and native admission without sticky state', async () => {
  const controller = createProviderPolicyController(runtime([relay]), { modelRouting: resolution });
  const signal = new AbortController().signal;
  const request: GenerateOptions = { ...relay, messages: [], signal };
  assert.deepEqual(await collect(controller.stream(request, async function* () { yield success; })), [success]);
  assert.deepEqual(await controller.request({ agent: { session: { id: 'new' } }, turn: 1, step: 1, signal }, async () => relay), relay);
  controller.clear();
});
test('explicit-route-fidelity keeps the exact configured backup and rejects the disabled primary', async () => {
  const r = resolution(), primary = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
  const backup = { provider: 'example-alt-relay', model: 'k3.1-pro' }, higher = { provider: 'kimi-coding', model: backup.model };
  const controller = createProviderPolicyController(runtime([primary, backup, higher]), { modelRouting: () => r, config: { gpt: { other: [backup] } } });
  const signal = new AbortController().signal, sessionId = SessionId('exact-fidelity'), event = { agent: { session: { id: sessionId } }, turn: 1, step: 1, signal };
  await controller.request(event, async () => primary);
  await collect(controller.stream({ ...primary, sessionId, messages: [], signal }, async function* () { yield unavailable; }));
  assert.deepEqual(await controller.requestError({ ...event, provider: primary.provider }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, async () => primary), backup);
  r.modelRouting.sources[backup.provider]!.enabled = false;
  let sent = 0;
  await collect(controller.stream({ ...backup, sessionId, messages: [], signal }, async function* () { sent++; yield success; }));
  assert.equal(sent, 0);
  await assert.rejects(controller.request({ ...event, agent: { session: { id: 'fresh-exact-fidelity' } }, step: 2 }, async () => backup), /No configured route/);
  controller.clear();
});

test('role-free main sessions retain global GPT fallback while same-model sources come first', async () => {
  const r = resolution(), primary = { provider: 'openai-codex', model: 'gpt-6.1-sol' }, backup = { provider: 'example-alt-relay', model: 'k3.1-pro' };
  const controller = createProviderPolicyController(runtime([primary, backup]), { modelRouting: () => r, config: { gpt: { other: [backup] }, retry: { maxRetries: 1 } } });
  const signal = new AbortController().signal, event = { agent: { session: { id: 'main-global' } }, turn: 1, step: 1, signal };
  assert.deepEqual(await controller.request(event, async () => primary), primary);
  await collect(controller.stream({ ...primary, sessionId: SessionId('main-global'), messages: [], signal }, async function* () { yield unavailable; }));
  assert.deepEqual(await controller.requestError({ ...event, provider: primary.provider }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, async () => primary), backup);
  controller.clear();
});
for (const cross of [false, true]) test(`${cross ? 'cross-model' : 'same-model'} sticky recheck uses its own timer`, async () => {
  const r = resolution(), backup = cross ? { provider: 'example-alt-relay', model: 'k3.1-pro' } : relay;
  r.modelRouting.families.deepseek!.policy = { steps: [{ source: direct.provider, when: [] }, { source: relay.provider, when: [...allTriggers] }], returnAfterMinutes: 1 };
  if (cross) r.modelRouting.models[backup.model]!.implementations[backup.provider] = { ...backup };
  r.expertRouting.roles.executor!.onAllSourcesDown = { mode: 'fallback', models: ['k3.1-pro'], returnAfterMinutes: 3 };
  let now = 0;
  const controller = createProviderPolicyController(runtime([direct, backup]), { modelRouting: () => r, identity: () => ({ role: 'executor', source: 'delegation' }), config: { retry: { maxRetries: 1 } }, now: () => now });
  const signal = new AbortController().signal, event = { agent: { session: { id: 'timer-' + cross } }, turn: 1, step: 1, signal };
  await controller.request(event, async () => direct);
  await collect(controller.stream({ ...direct, messages: [], signal, sessionId: SessionId(event.agent.session.id) }, async function* () { yield unavailable; }));
  assert.deepEqual(await controller.requestError({ ...event, provider: direct.provider }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, async () => direct), backup);
  now = 61_000;
  assert.deepEqual(await controller.request({ ...event, step: 2 }, async () => direct), cross ? backup : direct);
  now = 181_000;
  assert.deepEqual(await controller.request({ ...event, step: 3 }, async () => direct), direct);
  controller.clear();
});

for (const explicitProvider of [false, true]) test(`selector ${explicitProvider ? 'explicit' : 'model-only'} intent reaches the native selector on an available policy-external pair`, async () => {
  const selected: unknown[] = [], stop = new Error('native-selector-reached');
  const ctx = Object.assign({} as Parameters<typeof selectModelIntent>[0], {
    llm: { listProviders: () => [{ id: direct.provider }, { id: relay.provider }], listModels: async (provider: string) => { if (provider === direct.provider) throw new Error('missing credential'); return [{ id: relay.model }]; } },
    get: () => ({ selectModel: async (input: unknown) => { selected.push(input); throw stop; } }),
  });
  await assert.rejects(selectModelIntent(ctx, { sessionId: 'selected', ...relay, explicitProvider }, new AbortController().signal), error => error === stop);
  assert.deepEqual(selected, [{ sessionId: 'selected', ifSelectionRevision: undefined, ifConstraintRevision: undefined, requestId: undefined,
    selection: { ...relay, explicitProvider },
  }]);
});
for (const mode of ['deny', 'explicit', 'terra'] as const) test(`main global fallback respects ${mode}`, async () => {
  const r = resolution();
  const primary = { provider: 'openai-codex', model: mode === 'terra' ? 'gpt-6.1-terra' : 'gpt-6.1-sol' };
  const global = { provider: 'example-alt-relay', model: 'k3.1-pro' }, chosen = { provider: 'zai-coding-cn', model: 'glm-5.3' };
  const controller = createProviderPolicyController(runtime([primary, global, chosen]), {
    modelRouting: () => r, config: { gpt: { other: [global], terra: [chosen] }, retry: { maxRetries: 1 } },
    sessionPolicy: () => mode === 'deny' ? { allowFallback: false } : mode === 'explicit' ? { routes: [chosen] } : {},
  });
  const signal = new AbortController().signal, event = { agent: { session: { id: 'main-' + mode } }, turn: 1, step: 1, signal };
  assert.deepEqual(await controller.request(event, async () => primary), primary);
  await collect(controller.stream({ ...primary, sessionId: SessionId(event.agent.session.id), messages: [], signal }, async function* () { yield unavailable; }));
  const retry = await controller.requestError({ ...event, provider: primary.provider }, async () => undefined);
  if (mode === 'deny') assert.equal(retry, undefined);
  else { assert.deepEqual(retry, { kind: 'retry' }); assert.deepEqual(await controller.request(event, async () => primary), chosen); }
  controller.clear();
});
test('source removal remains absent after sparse save, catalog augmentation and reload', async () => {
  const r = resolution(), state = snapshot(r);
  const catalog = { models: [{ ...relay, name: 'D', efforts: [] }, { provider: 'discovered', model: 'unknown', name: 'U', efforts: [] }] };
  const host: DelegationHost = {
    read: async () => structuredClone(state), catalog: async () => catalog,
    mutate: async (_ns, ops) => { for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value); state.source.revision++; },
  };
  const console = new ConsoleV3Controller(host);
  const before = await console.read(); assert.ok(before.ok);
  const routing = before.value.config.modelRouting;
  for (const source of ['deepseek-official', 'discovered']) {
    delete routing.sources[source];
    for (const model of Object.values(routing.models)) delete model.implementations[source];
    for (const family of Object.values(routing.families)) family.policy.steps = family.policy.steps.filter(step => step.source !== source);
  }
  const saved = await console.save({ revision: before.value.revision, modelRouting: routing }); assert.ok(saved.ok, JSON.stringify(saved));
  for (const source of ['deepseek-official', 'discovered']) assert.equal(saved.value.config.modelRouting.sources[source], undefined);
  assert.deepEqual(saved.value.config.modelRouting.families.deepseek!.policy.steps, []);
  const reread = await console.read(); assert.ok(reread.ok);
  assert.equal(reread.value.config.modelRouting.sources.discovered, undefined);
  const second = await console.save({ revision: reread.value.revision, modelRouting: reread.value.config.modelRouting }); assert.ok(second.ok);
  assert.equal(second.value.config.modelRouting.sources.discovered, undefined);
});

test('a newer native selection clears stale canonical intent but keeps fallback permissions', async () => {
  const r = resolution(), next = { provider: 'fresh-provider', model: 'fresh-model' };
  addCatalogModels(r, [{ ...next, name: 'Fresh', efforts: [] }]);
  const intent = { modelId: direct.model, intentRoute: relay, explicitProvider: true, allowFallback: false };
  const events = [{ type: POLICY_SETTINGS_EVENT, data: intent }, { type: 'model/selection', data: next }];
  const session = { id: 'native-after-intent', ownEvents: () => events };
  assert.deepEqual(sessionSettings(session), { allowFallback: false });
  const controller = createProviderPolicyController(runtime([relay, next]), { modelRouting: () => r });
  assert.deepEqual(await controller.request({ agent: { session }, turn: 1, step: 1, signal: new AbortController().signal }, async () => next), next);
  controller.clear();
  events[1] = { type: 'model/selection', data: relay };
  assert.deepEqual(sessionSettings(session), intent);
});
test('hidden quota windows remain in the console metrics used for tightest-window decisions', () => {
  const r = resolution(); r.modelRouting.display.windows = { card: ['daily'] };
  const card: QuotaCardView = { id: 'card', bindingId: 'binding', provider: 'example-alt-relay', sourceName: 'example-alt-relay', name: 'Card', hidden: false, notificationsEnabled: true, state: 'ready', unbounded: [],
    metrics: ['daily', 'weekly'].map((id, i) => ({ id, connectorId: 'connector', bindingId: 'binding', metricId: id, scope: { kind: 'account' }, sourceKind: 'upstream-subscription', updatedAt: 1, fetchedAt: 1, stale: false, provenance: 'reported', window: { id, label: id === 'daily' ? '每日' : '每周' }, kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: i === 0 ? 80 : 5 })) };
  const view = buildConsoleV3View(snapshot(r), { models: [] }, [card]);
  assert.deepEqual(view.quotaDisplay.windows.card, ['daily']);
  assert.equal(view.sources.find(source => source.id === 'example-alt-relay')!.cards[0]!.metrics.length, 2);
});

test('an explicit nonprimary source may recover to the policy primary without an empty-trigger dead end', async () => {
  const controller = createProviderPolicyController(runtime([direct, relay]), { modelRouting: resolution, config: { retry: { maxRetries: 1 } } });
  const signal = new AbortController().signal, event = { agent: { session: { id: 'explicit-to-primary' } }, turn: 1, step: 1, signal };
  assert.deepEqual(await controller.request(event, async () => relay), relay);
  await collect(controller.stream({ ...relay, sessionId: SessionId(event.agent.session.id), messages: [], signal }, async function* () { yield unavailable; }));
  assert.deepEqual(await controller.requestError({ ...event, provider: relay.provider }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, async () => relay), direct);
  controller.clear();
});

test('console binds CPA pool and aliased sources by configured ownership without exposing scope or mixing unrelated cards', async () => {
  const { compileProviderAccess } = await import('../src/provider-access.js');
  const { mapContract } = await import('../src/client/console-v3/adapter.js');
  const accounts = Array.from({ length: 8 }, (_, i) => ({ id: `acct${i + 1}`, provider: 'claude-cpa', routeAccount: `cpa${i + 1}`, label: `Account ${i + 1}`, credentialFile: '/fixture' }));
  const access = compileProviderAccess({ accounts: [...accounts, { id: 'native', provider: 'anthropic' }, { id: 'deep', provider: 'deepseek' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const cards = access.bindings.map((binding, index) => ({ id: index < 8 ? `acct${index + 1}` : index === 8 ? 'native' : 'deep', bindingId: binding.id,
    provider: index < 8 ? 'claude-cpa' : index === 8 ? 'anthropic' : 'deepseek', sourceName: '', name: '', routeAccount: binding.routeAccount,
    hidden: false, notificationsEnabled: false, state: index === 0 ? 'unavailable' : 'ready', unbounded: [],
    metrics: index === 0 ? [] : [{ id: `m${index}`, connectorId: binding.connectorId, bindingId: binding.id, metricId: 'week', kind: 'ratio', remainingPercent: 10 + index, scope: { kind: 'account' }, window: { id: 'week' }, stale: false }] })) as unknown as QuotaCardView[];
  const r = resolution();
  const plan = { checked_at: new Date().toISOString(), accounts: accounts.map((_, i) => ({ prefix: `cpa${i + 1}` as `cpa${number}`, eligible: true, weight: 1, pool_priority: i === 0 ? 0 : i < 5 ? 100 : -100 })) };
  const view = buildConsoleV3View(snapshot(r), { models: [] }, cards, [], access, plan);
  const cpa = view.sources.find(s => s.id === 'anthropic')!;
  assert.equal(cpa.accounts.length, 8); assert.equal(cpa.cards.length, 9);
  assert.equal(cpa.accounts.find(a => a.id === 'acct2')?.priority, 100);
  assert.ok(!cpa.accounts.some(a => a.id === 'native'));
  assert.ok(cpa.cards.some(c => c.id === 'native'));
  assert.ok(!cpa.cards.some(c => c.id === 'deep'));
  assert.equal(view.config.modelRouting.sources.anthropic!.accounts.length, 0);
  const mapped = mapContract(view).view.sources.find(s => s.id === 'anthropic')!;
  assert.equal(mapped.kind, 'pool'); assert.equal(mapped.accounts.find(a => a.id === 'acct1')?.state, 'unknown');
  assert.equal(mapped.accounts.find(a => a.id === 'acct2')?.pct, 11);
  assert.equal(mapped.accounts.find(a => a.id === 'acct8')?.pct, 17);
  assert.equal(view.sources.find(s => s.id === 'deepseek-official')?.cards[0]?.id, 'deep');
  const nativeOnly = compileProviderAccess({ accounts: [{ id: 'native', provider: 'anthropic' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const ordinary = buildConsoleV3View(snapshot(r), { models: [] }, cards, [], nativeOnly).sources.find(s => s.id === 'anthropic')!;
  assert.deepEqual(ordinary.accounts.map(a => a.id), ['native']);
  assert.deepEqual(ordinary.cards.map(c => c.id), ['native']);
});

test('CPA and DeepSeek bound account renames survive CAS readback without materializing derived routes', async () => {
  const { compileProviderAccess } = await import('../src/provider-access.js');
  const r = resolution(), state = snapshot(r);
  const access = compileProviderAccess({ accounts: [
    { id: 'cpa-owner', provider: 'claude-cpa', routeAccount: 'cpa1', label: 'Old CPA', credentialFile: '/fixture' },
    { id: 'deep-owner', provider: 'deepseek', label: 'Old DeepSeek' },
    { id: 'native-owner', provider: 'anthropic', label: 'Native Anthropic' },
  ], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  state.source.value.providerAccess = structuredClone(access);
  const catalog: DelegationCatalog = { models: Object.values(r.modelRouting.models).flatMap(model => Object.values(model.implementations).map(impl => ({ ...impl, execution: impl.execution === 'external' ? 'external' as const : undefined, name: model.name, efforts: [] }))) };
  const host: DelegationHost = { read: async () => structuredClone(state), catalog: async () => catalog, mutate: async (_ns, ops, revision) => {
    assert.equal(revision, state.source.revision);
    for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value); else delete state.source.value[op.path[0]!];
    state.source.revision++; state.source.user = structuredClone(state.source.value);
  } };
  const controller = new ConsoleV3Controller(host, () => [], { access: () => structuredClone(state.source.value.providerAccess as typeof access) });
  const before = await controller.read(); assert.ok(before.ok);
  const display = structuredClone(before.value.quotaDisplay);
  display.accounts.anthropic!.names['cpa-owner'] = 'Renamed CPA';
  display.accounts['deepseek-official']!.names['deep-owner'] = 'Renamed DeepSeek';
  display.accounts.anthropic!.names['native-owner'] = 'Must not change';
  const saved = await controller.save({ revision: before.value.revision, quotaDisplay: display }); assert.ok(saved.ok, JSON.stringify(saved));
  const stale = await controller.save({ revision: before.value.revision, quotaDisplay: display }); assert.equal(stale.ok, false);
  const after = await controller.read(); assert.ok(after.ok);
  assert.equal(after.value.sources.find(s => s.id === 'anthropic')!.accounts.find(a => a.id === 'cpa-owner')!.label, 'Renamed CPA');
  assert.equal(after.value.sources.find(s => s.id === 'deepseek-official')!.accounts.find(a => a.id === 'deep-owner')!.label, 'Renamed DeepSeek');
  const stored = state.source.value.providerAccess as typeof access;
  assert.equal(stored.sources.flatMap(s => s.accounts).find(a => a.id === 'native-owner')!.name, 'Native Anthropic');
  const storedRouting = state.source.value.modelRouting as ReturnType<typeof storeModelRouting>;
  assert.equal(storedRouting.sources.anthropic?.accounts.length ?? 0, 0);
  assert.equal(storedRouting.sources['deepseek-official']?.accounts.length ?? 0, 0);
});

test('malformed CPA capacity data never prevents console view rendering', async () => {
  const { compileProviderAccess } = await import('../src/provider-access.js');
  const access = compileProviderAccess({ accounts: [{ id: 'cpa', provider: 'claude-cpa', routeAccount: 'cpa1', credentialFile: '/fixture' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  const r = resolution();
  for (const plan of [{}, { accounts: null }, { accounts: [null, 4, {}, { prefix: 'cpa1', pool_priority: -100 }] }]) {
    const view = buildConsoleV3View(snapshot(r), { models: [] }, [], [], access, plan as never);
    assert.equal(view.sources.find(s => s.id === 'anthropic')!.accounts.length, 1);
    assert.equal(view.sources.find(s => s.id === 'anthropic')!.accounts[0]!.priority, Array.isArray(plan.accounts) ? -100 : 0);
  }
});

test('console read shares one authoritative access snapshot across quota cards and source projection', async () => {
  const { compileProviderAccess } = await import('../src/provider-access.js');
  const r = resolution(), state = snapshot(r);
  const access = compileProviderAccess({ accounts: [{ id: 'cpa', provider: 'claude-cpa', routeAccount: 'cpa1', credentialFile: '/fixture' }], relayDirectoryAccounts: [], quotaCards: {}, providerIds: [] });
  let reads = 0, seen: unknown;
  const host: DelegationHost = { read: async () => state, catalog: async () => ({ models: [] }), mutate: async () => {} };
  const controller = new ConsoleV3Controller(host, model => { seen = model; return []; }, { access: () => { reads++; return access; } });
  const result = await controller.read(); assert.ok(result.ok); assert.equal(reads, 1); assert.equal(seen, access);
  assert.equal(result.value.sources.find(source => source.id === 'anthropic')!.accounts[0]!.id, 'cpa');
});

test('console save/read preserves native catalog-derived Terra implementations for a cold Host pool', async () => {
  const { currentHostModelPool } = await import('../src/host-model-pool.js');
  const r = resolution();
  r.modelRouting.subagentPool.models.push('gpt-6.1-terra');
  const explicit = { provider: 'example-codex-gateway', model: 'gpt-6.1-terra', execution: 'native' as const };
  r.modelRouting.sources[explicit.provider] = { id: explicit.provider, name: 'Fixture Codex gateway', enabled: true, kind: 'relay', accounts: [] };
  r.modelRouting.models['gpt-6.1-terra']!.implementations[explicit.provider] = explicit;
  const dynamic = { provider: 'native-runtime', model: 'gpt-6.1-terra', name: 'Terra', efforts: [] };
  const state = snapshot(r);
  const catalog: DelegationCatalog = { models: [{ ...direct, name: 'DeepSeek', efforts: [] }, { ...explicit, name: 'Terra', efforts: [] }, dynamic] };
  const host: DelegationHost = { read: async () => structuredClone(state), catalog: async () => catalog,
    mutate: async (_ns, ops, revision) => { assert.equal(revision, state.source.revision); for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value); else delete state.source.value[op.path[0]!]; state.source.user = structuredClone(state.source.value); state.source.revision++; } };
  const controller = new ConsoleV3Controller(host);
  const view = await controller.read(); assert.ok(view.ok);
  const saved = await controller.save({ revision: view.value.revision, modelRouting: view.value.config.modelRouting }); assert.ok(saved.ok, JSON.stringify(saved));
  const restored = resolveModelRouting(state.source.value.expertRouting, state.source.value.modelRouting, {}, () => DEFAULT_EXPERT_ROUTING);
  const coldPool = currentHostModelPool(restored, new Set([direct.provider, explicit.provider, dynamic.provider]), []);
  for (const provider of [explicit.provider, dynamic.provider]) assert.ok(coldPool.some(route => route.provider === provider && route.model === explicit.model));
  assert.deepEqual(restored.modelRouting.models['gpt-6.1-terra']!.implementations[explicit.provider], explicit);
});

for (const allow of [false, true]) for (const intent of ['automatic', 'manual', 'explicit-backup'] as const) test(`provider lock (${allow}) holds for ${intent}`, async () => {
  const ctx = new Context();
  await ctx.plugin(SessionStore);
  ctx.provide('llm', { canonicalProvider: (provider: string) => provider } as never);
  const r = resolution();
  const same = { provider: direct.provider, model: 'secondary-locked-model' };
  const cross = { provider: relay.provider, model: same.model };
  addCatalogModels(r, [same, cross].map(route => ({ ...route, name: route.model, efforts: [] })));
  const modelAlternative = identifyModel(r.modelRouting, same)!.model;
  r.expertRouting.roles.executor!.onAllSourcesDown = { mode: 'fallback', models: [modelAlternative], returnAfterMinutes: null };
  const sessionId = SessionId(`locked-${allow}-${intent}`), session = ctx.sessions.create(sessionId);
  session.append('model/conversation-constraints', {
    local: { lockProvider: true, allowModelChangeWithinProvider: allow, lockModel: false, allowDifferentSummaryModel: true },
    anchorsByAxis: [{ sessionId, sourceId: direct.provider, modelId: direct.model }],
  } as never);
  const guard = new ConversationModels(ctx);
  const strategy = { kind: 'expression', languageVersion: 1, text: 'when phase == "start" -> primary\nwhen failure == "unavailable" and hasNext == "true" -> choose(next)\nelse -> stop' } as const;
  const config = { strategy, retry: { maxRetries: 1 } };
  assert.equal(compileStrategy(config.strategy)!.decide({ phase: 'attemptFailed', failure: 'unavailable', canRetry: true, hasNext: true }).action, 'choose(next)');
  assert.equal(config.retry.maxRetries, 1);
  let endpoint = '';
  const posts: string[] = [];
  const server = createServer((req, res) => { assert.equal(req.method, 'POST'); posts.push(req.url!); res.end(); });
  if (intent === 'explicit-backup') {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    endpoint = `http://127.0.0.1:${address.port}`;
  }
  const controller = createProviderPolicyController(runtime([direct, same, relay, cross]), {
    modelRouting: () => r, config,
    ...(intent === 'automatic' ? { identity: () => ({ role: 'executor' as const, source: 'delegation' as const }) } : {}),
    sessionPolicy: () => intent === 'explicit-backup' ? { routes: [relay, cross, same] } : {},
    validateCandidate: (_agent, route, signal) => guard.validate(sessionId, route, 'inference', signal),
    sleep: async () => {},
  });
  const signal = new AbortController().signal, event = { agent: { session }, turn: 1, step: 1, signal };
  try {
    const effective = await guard.readConstraints(sessionId, signal);
    assert.equal(effective.canChangeProvider, false);
    assert.equal(effective.canChangeModel, allow);
    if (intent === 'manual') {
      await assert.rejects(controller.request(event, async () => relay), { code: 'session/route-locked' });
      if (allow) assert.deepEqual(await controller.request(event, async () => same), same);
      else await assert.rejects(controller.request(event, async () => same), { code: 'session/route-locked' });
    } else {
      assert.deepEqual(await controller.request(event, async () => direct), direct);
      await collect(controller.stream({ ...direct, sessionId, messages: [], signal }, async function* () { yield unavailable; }));
      const result = await controller.requestError({ ...event, provider: direct.provider }, async () => undefined);
      if (allow) {
        assert.deepEqual(result, { kind: 'retry' });
        const next = await controller.request(event, async () => direct);
        if (intent === 'explicit-backup') {
          await collect(controller.stream({ ...next, sessionId, messages: [], signal }, async function* () {
            const response = await fetch(`${endpoint}/${next.provider}/${next.model}`, { method: 'POST', signal });
            assert.ok(response.ok); await response.text(); yield success;
          }));
        }
        assert.deepEqual(next, same);
      } else assert.equal(result, undefined);
      if (intent === 'explicit-backup') {
        assert.deepEqual(posts, allow ? [`/${same.provider}/${same.model}`] : []);
        console.log('B-2 loopback', JSON.stringify({ allow, foreignPosts: posts.filter(path => path.startsWith(`/${cross.provider}/`)).length, samePosts: posts.filter(path => path === `/${same.provider}/${same.model}`).length, maxRetries: config.retry.maxRetries, strategy: 'choose(next)', locks: effective.locks }));
      }
    }
    await guard.validate(sessionId, same, 'compaction', signal);
    await assert.rejects(guard.validate(sessionId, cross, 'compaction', signal), { code: 'session/route-locked' });
  } finally {
    controller.clear(); await ctx.fiber.dispose();
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
});

test('a provider lock keeps its anchored source when llm has no canonicalProvider', async () => {
  const ctx = new Context();
  await ctx.plugin(SessionStore);
  ctx.provide('llm', {} as never);
  const sessionId = SessionId('locked-without-canonical'), session = ctx.sessions.create(sessionId);
  session.append('model/conversation-constraints', {
    local: { lockProvider: true, allowModelChangeWithinProvider: true, lockModel: false, allowDifferentSummaryModel: true },
    anchorsByAxis: [{ sessionId, sourceId: direct.provider, modelId: direct.model }],
  } as never);
  const guard = new ConversationModels(ctx);
  try {
    const effective = await guard.readConstraints(sessionId, new AbortController().signal);
    assert.deepEqual(effective.locks.filter(lock => lock.axis === 'provider').map(lock => 'fixedSourceId' in lock ? lock.fixedSourceId : undefined), [direct.provider]);
  } finally { await ctx.fiber.dispose(); }
});

test('strategy CAS rejects bad programs, previews synthetic input, and preserves other permissions', async () => {
  const state = snapshot(resolution());
  state.source.value.fallbackPolicy = { retry: { maxRetries: 2 }, other: [relay] };
  let writes = 0;
  const host: DelegationHost = {
    read: async () => structuredClone(state), catalog: async () => assert.fail('Preview cannot query the catalog'),
    mutate: async (_ns, ops, revision) => {
      assert.equal(revision, state.source.revision);
      for (const op of ops) if (op.op === 'set') state.source.value[op.path[0]!] = structuredClone(op.value);
      state.source.revision++; writes++;
    },
  };
  const console = new ConsoleV3Controller(host);
  const before = await console.strategy('read', {});
  assert.ok(before.ok && 'revision' in before);
  const strategy = { kind: 'expression', languageVersion: 1, text: 'when phase == "start" -> primary\nelse -> stop' };
  const preview = await console.strategy('preview', { strategy, input: { phase: 'attemptFailed', failure: 'transient', canRetry: true, hasNext: true } });
  assert.deepEqual(preview, { ok: true, decision: { action: 'stop', ruleId: 2 }, validation: [] });
  assert.equal((await console.strategy('save', { expectedRevision: before.revision, strategy: { ...strategy, text: 'else -> choose(foreign)' } })).ok, false);
  assert.equal(writes, 0);
  assert.equal((await console.strategy('save', { expectedRevision: before.revision, strategy })).ok, true);
  assert.equal((await console.strategy('save', { expectedRevision: before.revision, strategy: null })).ok, false);
  assert.equal(writes, 1);
  assert.deepEqual(state.source.value.fallbackPolicy, { retry: { maxRetries: 2 }, other: [relay], strategy });
});
