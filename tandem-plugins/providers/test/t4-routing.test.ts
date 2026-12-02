import assert from 'node:assert/strict';
import test from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { DEFAULT_EXPERT_ROUTING, EXPERT_ROLES, allowedExpertModels, expertRoutingGuide, parseExpertRouting } from '../src/delegation.js';
import { modelFallbacks, roleRoutePolicy, type FallbackPolicy, type SessionPolicy } from '../src/fallback-policy.js';
import { consoleFallbacks } from '../src/client/console-policy.js';
import { sameRouteModel, routeTransition, selectRoleFallback } from '../src/route-model-identity.js';
import { createProviderPolicyController, planProviderPolicy, type PolicyRuntime } from '../src/provider-policy.js';
import { validatePolicyRoutes } from '../src/policy-inheritance.js';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { productionRoutingV1 } from './production-routing-fixture.js';
const astra = { provider: 'openai-codex', model: 'gpt-6-astra' };
const luna = { provider: 'openai-codex', model: 'gpt-6-luna' };
const sol = { provider: 'example-relay-gpt', model: 'gpt-6.1-sol' };
const relay = { ...astra, provider: 'example-relay-gpt' };
const glm = { provider: 'zai-coding-cn', model: 'glm-5.3' };
const catalogs = (...routes: { provider: string; model: string }[]) => [...new Set(routes.map(r => r.provider))].map(provider => ({ id: provider, name: provider, models: routes.filter(r => r.provider === provider).map(r => ({ id: r.model, name: 'Identical display name' })) }));
function runtimeFor(groups: ReturnType<typeof catalogs>): PolicyRuntime {
  return { listProviders: () => groups, listModels: async provider => groups.find(g => g.id === provider)?.models ?? [], resolveModelInfo: async () => ({}), stream: () => { throw new Error('no network'); } };
}

test('P1-01 changing only an inherited fallback target fully activates its exact v2 policy', async () => {
  const inherited = { ...astra, effort: 'high', fallback: { ...glm, effort: null } };
  const dormant = structuredClone(inherited);
  assert.notDeepEqual(consoleFallbacks(inherited, 'mentor'), [glm]);
  const selected = selectRoleFallback(inherited, relay);
  assert.equal(selected.onUnavailable, 'fallback'); assert.equal(selected.fallback!.effort, null);
  assert.deepEqual(inherited, dormant);
  assert.deepEqual(consoleFallbacks(selected, 'mentor'), [relay]);
  const readback = parseExpertRouting({ ...DEFAULT_EXPERT_ROUTING, roles: { ...DEFAULT_EXPERT_ROUTING.roles, mentor: selected } });
  assert.deepEqual(readback.roles.mentor, selected);
  const settings = roleRoutePolicy(readback.roles.mentor);
  const groups = catalogs(astra, relay, glm); const receipts: { kind?: string; actual: unknown }[] = [];
  const controller = createProviderPolicyController(runtimeFor(groups), { sessionPolicy: () => settings, sleep: async () => {}, onRoute: event => { receipts.push(event); } });
  const event = { agent: { session: { id: 'activation' } }, turn: 1, step: 1, signal: new AbortController().signal };
  assert.deepEqual(await controller.request(event, async () => astra), astra);
  async function* failure(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'expired' } } }; }
  for await (const _ of controller.stream({ ...astra, messages: [], sessionId: SessionId('activation') }, failure)) {}
  assert.deepEqual(await controller.requestError({ ...event, provider: astra.provider, failure: { code: 'AUTH' } }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await controller.request(event, async () => astra), relay);
  assert.equal(receipts.at(-1)?.kind, 'channel-fallback');
  assert.equal(selectRoleFallback(selected, null).onUnavailable, 'stop');
});

test('P1-04 channel identity uses wire ids/controlled aliases, never identical display names', () => {
  assert.equal(sameRouteModel(astra, relay), true);
  assert.equal(sameRouteModel(astra, sol), false);
  assert.equal(routeTransition(astra, sol), 'model-substitution');
  assert.equal(routeTransition(astra, relay), 'same-model-channel');
  assert.equal(sameRouteModel({ provider: 'devin', model: 'gpt-6-1-sol' }, sol), true);
  assert.equal(sameRouteModel({ provider: 'unrelated', model: 'cpa1/gpt-6-astra' }, astra), false);
  const groups = catalogs(astra, sol);
  assert.deepEqual(planProviderPolicy(astra, groups, undefined, { session: { routes: [sol], allowChannelFallback: false } }), [astra, sol]);
  assert.deepEqual(planProviderPolicy(astra, groups, undefined, { session: { routes: [sol], allowFallback: false } }), [astra]);
});

test('P1-04 Astra/Luna exact same-model targets never fall through to an available Sol', () => {
  for (const primary of [astra, luna]) {
    const exact = { ...primary, provider: 'example-relay-gpt' };
    const policy = { gpt: { other: [exact] } };
    assert.deepEqual(planProviderPolicy(primary, catalogs(primary, exact, sol), undefined, { config: policy }), [primary, exact]);
    assert.deepEqual(planProviderPolicy(primary, catalogs(primary, sol), undefined, { config: policy }), [primary]);
    assert.deepEqual(planProviderPolicy(primary, catalogs(primary, exact, sol), undefined, { config: policy, session: { allowFallback: false } }), [primary, exact]);
    assert.deepEqual(planProviderPolicy(primary, catalogs(primary, exact, sol), undefined, { config: policy, session: { allowChannelFallback: false } }), [primary]);
  }
});

test('P1-04 legacy fixed Sol chain keeps exact substitution behavior and guide classification', async () => {
  const policy: FallbackPolicy = { gpt: { other: [sol, glm] } };
  const config = structuredClone(DEFAULT_EXPERT_ROUTING);
  assert.deepEqual(modelFallbacks(astra, policy), [sol, glm]);
  assert.deepEqual(planProviderPolicy(astra, catalogs(astra, sol, glm), undefined, { config: policy }), [astra, sol, glm]);
  assert.match(expertRoutingGuide(config, policy), /mentor .*工程/);
  assert.doesNotMatch(expertRoutingGuide(config, policy), /example-relay-gpt|gpt-6\.1-sol/);
  const receipts: { kind?: string }[] = [];
  const controller = createProviderPolicyController(runtimeFor(catalogs(astra, sol, glm)), { config: policy, sleep: async () => {}, onRoute: event => { receipts.push(event); } });
  const event = { agent: { session: { id: 'legacy-chain' } }, turn: 1, step: 1, signal: new AbortController().signal };
  await controller.request(event, async () => astra);
  async function* failure(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', message: 'exhausted' } } }; }
  for await (const _ of controller.stream({ ...astra, messages: [], sessionId: SessionId('legacy-chain') }, failure)) {}
  await controller.requestError({ ...event, provider: astra.provider }, async () => undefined);
  assert.deepEqual(await controller.request(event, async () => astra), sol);
  assert.equal(receipts.at(-1)?.kind, 'model-fallback');
});

for (const chain of ['default', 'role', 'task'] as const) for (const allowed of [false, true]) test(`P1-02 ${chain} chain shares native parent admission (${allowed ? 'allow' : 'deny'})`, async () => {
  const groups = catalogs(astra, glm); const runtime = runtimeFor(groups);
  const parent = Session.create(SessionId(`parent-${chain}-${allowed}`));
  (parent as unknown as { append(type: string, data: unknown): void }).append('subagent/model-selection-policy', { allowedModels: allowed ? [astra, glm] : [astra] });
  const child = Session.create(SessionId(`child-${chain}-${allowed}`), [], { version: 4, id: SessionId(`child-${chain}-${allowed}`), createdAt: 0, origin: 'subagent', parentSession: parent.id, isSeeded: false });
  const config: FallbackPolicy = chain === 'role' ? { roles: { writer: { gemini: [glm] } } } : { gpt: { other: [glm] } };
  const primary = chain === 'role' ? { provider: astra.provider, model: 'gemini-4-argon-medium' } : astra;
  if (chain === 'role') groups[0]!.models.push({ id: primary.model, name: primary.model });
  const session: SessionPolicy = chain === 'task' ? { routes: [glm] } : {};
  let validations = 0;
  const controller = createProviderPolicyController(runtime, { config, identity: () => ({ role: 'writer', source: 'delegation' }), sessionPolicy: () => session,
    validateRoutes: async (agent, targets) => { validations++; await validatePolicyRoutes(agent.session, targets, async () => parent, runtime, () => allowed ? [astra, glm] : [astra]); } });
  const event = { agent: { session: child }, turn: 1, step: 1, signal: new AbortController().signal };
  if (allowed) assert.deepEqual(await controller.request(event, async () => primary), primary);
  else await assert.rejects(controller.request(event, async () => primary), /outside the parent model pool/);
  assert.ok(validations > 0);
});

test('v1 archive roundtrip retains every tier/effort/activation field and preserves selected effective plans', () => {
  const old = structuredClone(productionRoutingV1) as any;
  old.roles.coder.default = { ...old.roles.coder.default, fallback: { ...glm, effort: null }, onUnavailable: 'stop' };
  old.roles.coder.hard = { ...old.roles.coder.hard, fallback: { ...relay, effort: null }, onUnavailable: 'fallback' };
  old.roles.frontend.high = { ...old.roles.frontend.high, fallback: { ...sol, effort: 'medium' }, onUnavailable: 'stop' };
  old.extraModels.push({ ...old.extraModels[0] }); // original archive retains even duplicates
  const migrated = parseExpertRouting(old);
  const roundtrip = parseExpertRouting(JSON.parse(JSON.stringify(migrated)));
  assert.deepEqual(roundtrip, migrated); assert.deepEqual(roundtrip.legacyV1, old);
  assert.deepEqual(parseExpertRouting(roundtrip.legacyV1), migrated);
  const selected: Record<string, any> = { 'executor-light': old.roles.explore.default, executor: old.roles.coder.default, mentor: old.roles.coder.hard,
    reviewer: old.roles.reviewer.default, consultant: old.roles.consultant.default, writer: old.roles.writing.default, frontend: old.roles.frontend.default,
    media: old.roles.media.default, computer: old.roles.computer.default };
  const policy: FallbackPolicy = { gpt: { other: [sol, glm] } };
  for (const role of EXPERT_ROLES) {
    const before = selected[role], after = roundtrip.roles[role];
    assert.deepEqual(modelFallbacks(before, policy, { role, source: 'delegation' }, roleRoutePolicy(before)), modelFallbacks(after, policy, { role, source: 'delegation' }, roleRoutePolicy(after)));
  }
  assert.ok(allowedExpertModels(migrated, policy).some(r => r.provider === sol.provider && r.model === sol.model));
  const unsafe = structuredClone(migrated) as any; unsafe.legacyV1.roles.coder.default.credentials = 'not-allowed';
  assert.throws(() => parseExpertRouting(unsafe));
});

test('v2 roundtrip keeps absent/stop/fallback activation distinct, including dormant target plans', () => {
  for (const onUnavailable of [undefined, 'stop', 'fallback'] as const) {
    const config = structuredClone(DEFAULT_EXPERT_ROUTING);
    config.roles.mentor = { ...astra, effort: 'high', fallback: { ...glm, effort: null }, ...(onUnavailable ? { onUnavailable } : {}) };
    const readback = parseExpertRouting(JSON.parse(JSON.stringify(config)));
    assert.deepEqual(readback, config);
    assert.equal(Object.hasOwn(readback.roles.mentor, 'onUnavailable'), onUnavailable !== undefined);
    const policy = { gpt: { other: [sol] } };
    const before = modelFallbacks(config.roles.mentor, policy, { role: 'mentor', source: 'delegation' }, roleRoutePolicy(config.roles.mentor));
    const after = consoleFallbacks(readback.roles.mentor, 'mentor', policy);
    assert.deepEqual(before, after);
    assert.deepEqual(after, onUnavailable === 'fallback' ? [glm] : onUnavailable === 'stop' ? [] : [sol]);
  }
});
