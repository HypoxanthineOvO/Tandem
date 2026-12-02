import { consoleFallbacks } from '../src/client/console-policy.js';
import { roleRoutePolicy } from '../src/delegation.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session, SessionId, appendPluginRecord } from '@deepseek-ai/dsh-session';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { createProviderPolicyController, planProviderPolicy, type PolicyRuntime, type PolicyTarget, type ProviderPolicyOptions } from '../src/provider-policy.js';
import { DEFAULT_FALLBACK_POLICY, modelFallbacks, retryPolicy, type FallbackPolicy, type PolicyIdentity } from '../src/fallback-policy.js';
import { POLICY_SETTINGS_EVENT, prepareExpertIdentity, resolvePolicyIdentity, sessionSettings } from '../src/policy-session.js';
import { ROUTE_EVENT_TYPE, sanitizeFailure, type PolicyRouteEvent } from '../src/route-events-contract.js';
import { createCpaScheduler } from '../src/cpa-scheduler.js';
import { summarizeRouteVisibility } from '../src/route-visibility.js';
import { changedRoute, routeStatusKey } from '../src/client/route-visibility-data.js';
const sol = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
const terra = { provider: 'openai-codex', model: 'gpt-6.1-terra' };
const opus = { provider: 'anthropic', model: 'claude-opus-5-5' };
const gemini = { provider: 'devin', model: 'gemini-4-argon' };
const kimi = { provider: 'kimi-coding', model: 'k3.1-pro' };
const coding = { provider: 'kimi-coding', model: 'kimi-for-coding' };
const glm = { provider: 'zai-coding-cn', model: 'glm-5.3' };
const flash = { provider: 'deepseek-official', model: 'deepseek-flash' };
const groups = [
  { id: 'openai-codex', name: 'Codex', models: [sol, terra, { model: 'gpt-6-astra' }].map(m => ({ id: m.model, name: m.model })) },
  { id: 'anthropic', name: 'CPA', models: ['cpa1/claude-opus-5-5', 'cpa2/claude-opus-5-5'].map(id => ({ id, name: 'Claude Opus 5.5' })) },
  { id: 'devin', name: 'Devin', models: [{ id: gemini.model, name: 'Gemini 4 Argon' }] },
  { id: 'kimi-coding', name: 'Kimi', models: [kimi, coding].map(m => ({ id: m.model, name: m.model })) },
  { id: 'zai-coding-cn', name: 'GLM', models: [{ id: glm.model, name: 'GLM 5.3' }] },
  { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: flash.model, name: 'DeepSeek V4.1 Flash 1017' }] },
  { id: 'example-alt-relay', name: 'example-alt-relay', models: [sol, opus, gemini, kimi, coding, glm, flash].map(m => ({ id: m.model, name: m.model })) },
];
/** These legacy route/sticky scenarios explicitly configure the old recommended chains in the mock profile. */
function configuredPolicy(override: FallbackPolicy = {}): FallbackPolicy { return { ...override, gpt: { ...DEFAULT_FALLBACK_POLICY.gpt, ...override.gpt }, roles: { ...DEFAULT_FALLBACK_POLICY.roles, ...override.roles } }; }
function identity(role: PolicyIdentity['role']): PolicyIdentity { return { role, source: 'delegation' }; }
test('explicit profile recommended chains retain role exceptions and honor configuration overrides', () => {
  assert.deepEqual(modelFallbacks(opus), []);
  assert.deepEqual(modelFallbacks(gemini), []);
  assert.deepEqual(modelFallbacks(gemini, DEFAULT_FALLBACK_POLICY, identity('writing')), [flash]);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('frontend')), [flash]);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('media')), []);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('media'), { allowFallback: true }), [flash]);
  assert.deepEqual(modelFallbacks(sol, DEFAULT_FALLBACK_POLICY, identity('consultant')), []);
  assert.deepEqual(modelFallbacks(sol, configuredPolicy({ roles: { consultant: { stop: false } } }), identity('consultant')), [kimi, glm]);
  assert.deepEqual(modelFallbacks(sol, DEFAULT_FALLBACK_POLICY, identity('reviewer')), [kimi]);
  assert.deepEqual(modelFallbacks(sol, configuredPolicy({ roles: { reviewer: { gptMaxHops: 2 } } }), identity('reviewer')), [kimi, glm]);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('frontend'), { allowFallback: false }), []);
});

const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async id => groups.find(group => group.id === id)!.models, resolveModelInfo: async () => ({}), stream: () => { throw new Error('nested stream'); } };
async function* emit(...chunks: StreamChunk[]) { yield* chunks; }
function fixture(options: ProviderPolicyOptions = {}, session = Session.create(SessionId('policy-test')), cpaAccounts?: readonly string[]) {
  const receipts: PolicyRouteEvent[] = [], delays: number[] = [];
  const testRuntime = cpaAccounts === undefined ? runtime : { ...runtime,
    listModels: async (id: string) => id === opus.provider ? cpaAccounts.map(prefix => ({ id: prefix + '/' + opus.model, name: 'Claude Opus' })) : runtime.listModels(id),
  };
  const controller = createProviderPolicyController(testRuntime, { sleep: async ms => { delays.push(ms); }, ...options, config: typeof options.config === 'function' ? () => configuredPolicy((options.config as () => FallbackPolicy)()) : configuredPolicy(options.config), onRoute: (event, agent) => { receipts.push(event); appendPluginRecord(session, ROUTE_EVENT_TYPE, event); return options.onRoute?.(event, agent); } });
  const event = { agent: { session }, turn: 1, step: 1, signal: new AbortController().signal };
  async function fail(route: PolicyTarget, code = 'QUOTA_EXHAUSTED', message = 'quota exhausted') {
    for await (const _ of controller.stream({ ...route, messages: [], sessionId: session.id } as GenerateOptions, () => emit({ type: 'finish', reason: { kind: 'error', failure: { code, message } } }))) { /* drain */ }
    return controller.requestError({ ...event, provider: route.provider, failure: { code, message } }, async () => { throw new Error('generic retry must not bypass policy'); });
  }
  return { controller, event, receipts, delays, fail, session };
}
test('rule 1: explicit registered foreign provider routes are preserved', () => {
  for (const route of [sol, opus, gemini]) {
    const planned = planProviderPolicy({ ...route, provider: 'example-alt-relay' }, groups);
    assert.deepEqual(planned[0], { ...route, provider: 'example-alt-relay' });
  }
});
test('rule 2: explicit GLM/DeepSeek example-alt-relay remains manual; automatic hops retain official then same-model example-alt-relay', () => {
  for (const model of [glm, flash]) {
    const selected = { provider: 'example-alt-relay', model: model.model };
    assert.deepEqual(planProviderPolicy(selected, groups), [selected]);
    assert.deepEqual(planProviderPolicy(selected, groups, undefined, { config: { channelFallbackProviders: ['example-alt-relay'] }, session: { automaticDomestic: true } }), [model, selected]);
  }
  assert.deepEqual(planProviderPolicy(sol, groups, undefined, { config: configuredPolicy({ channelFallbackProviders: ['example-alt-relay'] }) }).slice(1), [kimi, { provider: 'example-alt-relay', model: kimi.model }, glm, { provider: 'example-alt-relay', model: glm.model }]);
});
test('role priority: consultant/computer never replace any primary model', () => {
  for (const role of ['consultant', 'computer'] as const) for (const primary of [sol, terra, opus, gemini, flash]) assert.deepEqual(modelFallbacks(primary, DEFAULT_FALLBACK_POLICY, identity(role)), []);
});
test('GPT families: Terra → for-coding → GLM; Sol/Astra/Luna → K3.1 Pro → GLM', () => {
  assert.deepEqual(modelFallbacks(terra, DEFAULT_FALLBACK_POLICY), [coding, glm]);
  for (const model of ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']) assert.deepEqual(modelFallbacks({ provider: 'openai-codex', model }, DEFAULT_FALLBACK_POLICY), [kimi, glm]);
  for (const role of ['plan', 'reviewer'] as const) for (const primary of [sol, terra]) assert.deepEqual(modelFallbacks(primary, DEFAULT_FALLBACK_POLICY, identity(role)), [primary === terra ? coding : kimi]);
});
test('Claude/Gemini stop except writing/frontend; media Opus requires explicit permission and session false wins', () => {
  for (const route of [opus, gemini]) assert.deepEqual(modelFallbacks(route), []);
  assert.deepEqual(modelFallbacks(gemini, DEFAULT_FALLBACK_POLICY, identity('writing')), [flash]);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('frontend')), [flash]);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('media')), []);
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('media'), { allowFallback: true }), [flash]);
  for (const role of ['writing', 'frontend', 'media'] as const) for (const route of [opus, gemini]) assert.deepEqual(modelFallbacks(route, DEFAULT_FALLBACK_POLICY, identity(role), { allowFallback: false }), []);
});
test('rule 3: every model retries temporary empty/network/5xx/timeout/429 through minute-scale backoff without changing models', async () => {
  for (const primary of [sol, opus, gemini, { ...glm, provider: 'example-alt-relay' }]) for (const code of ['EMPTY_RESPONSE', 'NETWORK_ERROR', '503', 'TIMEOUT', '429']) {
    const h = fixture({ config: { sessions: { 'policy-test': { allowFallback: false } } } });
    for (let i = 0; i <= 8; i++) {
      const current = await h.controller.request(h.event, async () => primary);
      assert.deepEqual(current, primary);
      assert.deepEqual(await h.fail(current, code, 'temporary error'), i < 8 ? { kind: 'retry' } : undefined);
    }
    assert.deepEqual(h.delays, [1000, 4000, 16000, 64000, 256000, 300000, 300000, 300000]);
    assert.equal(h.receipts.filter(event => event.kind === 'retry').length, 8); // one visible receipt per scheduled retry
    assert.equal(h.receipts.at(-1)!.kind, 'stop');
  }
});
test('deterministic auth/quota switches; explicitly enabled transient substitution follows its configured retry budget', async () => {
  for (const code of ['AUTH', 'QUOTA_EXHAUSTED', '401', 'INSUFFICIENT_QUOTA']) {
    const h = fixture(); await h.controller.request(h.event, async () => sol);
    await h.fail(sol, code); assert.deepEqual(await h.controller.request(h.event, async () => sol), kimi); assert.deepEqual(h.delays, [0]);
  }
  const h = fixture({ config: { retry: { maxRetries: 3, multiplier: 2, fallbackOnTransient: true } } });
  for (let i = 0; i <= 3; i++) { const current = await h.controller.request(h.event, async () => terra); assert.deepEqual(current, terra); await h.fail(current, 'EMPTY_RESPONSE', 'empty'); }
  assert.deepEqual(await h.controller.request(h.event, async () => terra), terra);
  assert.deepEqual(h.delays, [1000, 2000, 4000]);
});
test('retry settings are configurable but partial output prevents replay', async () => {
  assert.deepEqual(retryPolicy({ retry: { maxRetries: 1, baseDelayMs: 7, maxDelayMs: 9 } }), { maxRetries: 1, baseDelayMs: 7, maxDelayMs: 9, multiplier: 4, maxElapsedMs: 1800000, fallbackOnTransient: false });
  const h = fixture(); await h.controller.request(h.event, async () => sol);
  for await (const _ of h.controller.stream({ ...sol, messages: [], sessionId: h.session.id }, () => emit({ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'material output' }, { type: 'finish', reason: { kind: 'error', failure: { code: '503', message: 'error' } } }))) { /* drain */ }
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: sol.provider }, async () => { throw new Error('transient recovery is owned here'); }), undefined);
  assert.deepEqual(h.delays, []);
});
test('rule 4: sticky survives steps, turns, abort, new agent objects and controller reload; user reselect clears only after stop', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol);
  assert.deepEqual(await h.controller.request(h.event, async () => sol), kimi);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => sol), kimi);
  const reload = fixture({}, h.session);
  assert.deepEqual(await reload.controller.request({ ...reload.event, turn: 2 }, async () => sol), kimi);
  assert.match(reload.receipts.at(-1)!.hint!, /计划沿用备用路线/);
  assert.match(reload.receipts.at(-1)!.hint!, /手动重新选择/);
  (h.session as unknown as { append(type: string, data: unknown): void }).append('model/selection', sol);
  assert.deepEqual(await reload.controller.request({ ...reload.event, turn: 2, step: 2 }, async () => sol), kimi);
  assert.deepEqual(await reload.controller.request({ ...reload.event, turn: 3 }, async () => sol), sol);
});
test('a new compound Session selection clears sticky for the next request in the same turn', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol);
  assert.deepEqual(await h.controller.request(h.event, async () => sol), kimi);
  Reflect.apply(h.session.append, h.session, ['model/selection', { ...sol, intentDigest: 'committed-intent' }]);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => sol), sol);
});
test('rule 5/6: bare Claude auto selects before exact model resolution; network never changes cards; quota does', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-policy-cpa-')); t.after(() => rm(root, { recursive: true, force: true }));
  const scheduler = createCpaScheduler({ statePath: join(root, 'state.json'), now: () => Date.parse('2026-10-27T00:00:00Z'), readPlan: async () => ({ checked_at: '2026-10-27T00:00:00Z', accounts: [{ prefix: 'cpa1', eligible: true, weight: 1 }, { prefix: 'cpa2', eligible: true, weight: 1 }] }) });
  const selected: string[] = [];
  const h = fixture({ cpaModel: (model, id, options) => { selected.push(model); return scheduler.selectModel(model, id, options); } });
  const current = await h.controller.request(h.event, async () => opus);
  assert.equal(selected[0], opus.model); assert.match(current.model, /^cpa[12]\//);
  await h.fail(current, 'NETWORK_ERROR', 'network reset');
  assert.deepEqual(await h.controller.request(h.event, async () => opus), current); assert.equal(selected.length, 1);
  await h.fail(current, 'QUOTA_EXHAUSTED');
  const switched = await h.controller.request(h.event, async () => opus);
  assert.notEqual(switched.model, current.model); assert.equal(switched.model.replace(/^cpa[12]\//, ''), opus.model);
  assert.equal(h.receipts.at(-1)!.kind, 'account-switch');
  const fixed = fixture({ cpaModel: scheduler.selectModel });
  const explicit = await fixed.controller.request(fixed.event, async () => ({ ...opus, model: 'cpa1/claude-opus-5-5' }));
  assert.equal(await fixed.fail(explicit), undefined);
});
test('explicit CPA may fail over only when the session switch permits it', async () => {
  let calls = 0;
  const h = fixture({ config: { sessions: { 'policy-test': { cpaFailover: 'unavailable' } } }, cpaModel: (model, _id, options) => { calls++; return options?.failedModel ? 'cpa2/claude-opus-5-5' : model; } });
  const explicit = { ...opus, model: 'cpa1/claude-opus-5-5' }; await h.controller.request(h.event, async () => explicit); await h.fail(explicit);
  assert.equal((await h.controller.request(h.event, async () => explicit)).model, 'cpa2/claude-opus-5-5'); assert.equal(calls, 2);
});
test('configured CPA failover tries three distinct accounts for an explicitly selected model', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa-rotate-')); t.after(() => rm(root, { recursive: true, force: true }));
  const instant = Date.parse('2026-10-29T08:00:00Z');
  const scheduler = createCpaScheduler({ statePath: join(root, 'state.json'), now: () => instant, readPlan: async () => ({ checked_at: new Date(instant).toISOString(), accounts: ['cpa1', 'cpa2', 'cpa3'].map(prefix => ({ prefix: prefix as 'cpa1' | 'cpa2' | 'cpa3', eligible: true, weight: 1 })) }) });
  const h = fixture({ config: { cpaFailover: 'unavailable' }, cpaModel: scheduler.selectModel }, undefined, ['cpa1', 'cpa2', 'cpa3']);
  const selected = { ...opus, model: 'cpa3/claude-opus-5-5' };
  const first = await h.controller.request(h.event, async () => selected);
  assert.equal(first.model, selected.model); assert.deepEqual(await h.fail(first), { kind: 'retry' });
  const second = await h.controller.request(h.event, async () => selected);
  assert.notEqual(second.model, first.model); assert.deepEqual(await h.fail(second), { kind: 'retry' });
  const third = await h.controller.request(h.event, async () => selected);
  assert.equal(new Set([first.model, second.model, third.model]).size, 3);
  assert.equal(await h.fail(third), undefined);
});
test('configured CPA failover skips a selected exhausted card before dispatch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa-prefail-')); t.after(() => rm(root, { recursive: true, force: true }));
  const instant = Date.parse('2026-10-29T08:00:00Z');
  const scheduler = createCpaScheduler({ statePath: join(root, 'state.json'), now: () => instant, readPlan: async () => ({ checked_at: new Date(instant).toISOString(), accounts: [{ prefix: 'cpa1', eligible: true, weight: 1 }, { prefix: 'cpa2', eligible: false, weight: 0, reason: 'quota-exhausted' }, { prefix: 'cpa3', eligible: false, weight: 0, reason: 'quota-exhausted' }] }) });
  const h = fixture({ config: { cpaFailover: 'unavailable' }, cpaModel: scheduler.selectModel });
  assert.equal((await h.controller.request(h.event, async () => ({ ...opus, model: 'cpa3/claude-opus-5-5' }))).model, 'cpa1/claude-opus-5-5');
  assert.equal(h.receipts.at(-1)!.kind, 'account-switch');
});
test('pool-only mode converts legacy card selections to pool requests and can exhaust five distinct cards', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa-five-')); t.after(() => rm(root, { recursive: true, force: true }));
  const instant = Date.parse('2026-10-29T08:00:00Z');
  const scheduler = createCpaScheduler({ statePath: join(root, 'state.json'), now: () => instant, readPlan: async () => ({ checked_at: new Date(instant).toISOString(), accounts: ['cpa1','cpa2','cpa3','cpa4','cpa5'].map(prefix => ({ prefix: prefix as 'cpa1' | 'cpa2' | 'cpa3' | 'cpa4' | 'cpa5', eligible: true, weight: 1 })) }) });
  const h = fixture({ config: { cpaPoolOnly: true, cpaFailover: 'unavailable' }, cpaModel: scheduler.selectModel }, undefined, ['cpa1', 'cpa2', 'cpa3', 'cpa4', 'cpa5']);
  const oldSelection = { ...opus, model: 'cpa3/claude-opus-5-5' }; const seen = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const route = await h.controller.request(h.event, async () => oldSelection); seen.add(route.model);
    const result = await h.fail(route); assert.deepEqual(result, i < 4 ? { kind: 'retry' } : undefined);
  }
  assert.equal(seen.size, 5);
});
test('a healthy CPA stays pinned within the turn and rebalances at the next turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cpa-rebalance-')); t.after(() => rm(root, { recursive: true, force: true }));
  const instant = Date.parse('2026-10-29T08:00:00Z');
  const accounts = [1,2].map(i => ({ prefix: `cpa${i}` as 'cpa1'|'cpa2', eligible: true, weight: 1, weekly_resets_at: new Date(instant+i*86_400_000).toISOString(), five_hour_remaining_percent: 100 }));
  const scheduler = createCpaScheduler({ statePath: join(root,'state.json'), now: () => instant, readPlan: async () => ({ checked_at: new Date(instant).toISOString(), accounts }) });
  const h = fixture({ config: { cpaPoolOnly: true, cpaFailover: 'unavailable' }, cpaModel: scheduler.selectModel });
  assert.equal((await h.controller.request(h.event, async () => opus)).model, 'cpa1/claude-opus-5-5');
  accounts[0]!.five_hour_remaining_percent = 79;
  assert.equal((await h.controller.request({ ...h.event, step: 2 }, async () => opus)).model, 'cpa1/claude-opus-5-5');
  assert.equal((await h.controller.request({ ...h.event, step: 13 }, async () => opus)).model, 'cpa1/claude-opus-5-5');
  assert.equal((await h.controller.request({ ...h.event, turn: 2, step: 1 }, async () => opus)).model, 'cpa1/claude-opus-5-5');
  accounts[1]!.weekly_resets_at = new Date(instant + 3600_000).toISOString();
  assert.equal((await h.controller.request({ ...h.event, turn: 2, step: 2 }, async () => opus)).model, 'cpa1/claude-opus-5-5');
  assert.equal((await h.controller.request({ ...h.event, turn: 3, step: 1 }, async () => opus)).model, 'cpa2/claude-opus-5-5');
  assert.equal(h.receipts.at(-1)!.reasonCode, 'POLICY_REDIRECT');
});
test('failures retain redacted diagnostics while retries and sticky continuation stay out of the timeline', () => {
  const failure = sanitizeFailure({ code: 'UPSTREAM_503', message: 'request failed token=private api_key=secret Bearer abcdefgh sk-abcdefghijklmnop https://host/path?key=private' });
  assert.equal(failure.code, 'UPSTREAM_503'); assert.match(failure.message!, /request failed/);
  for (const secret of ['private', 'secret', 'abcdefgh', 'sk-abcdefghijklmnop']) assert.ok(!failure.message!.includes(secret));
  const receipt: PolicyRouteEvent = { version: 1, sessionId: 'x', requested: sol, previous: sol, actual: sol, at: 0, turn: 1, step: 1, attempt: 0, reasonCode: 'NETWORK_UNAVAILABLE', failure };
  for (const kind of ['retry', 'sticky'] as const) assert.equal(changedRoute({ ...receipt, kind }), false);
  for (const kind of ['account-switch', 'channel-fallback', 'stop'] as const) { assert.ok(changedRoute({ ...receipt, kind })); assert.notEqual(routeStatusKey({ ...receipt, kind }), 'fallback'); }
});
test('rule 8: explicit delegated identity precedes the first request, persists, and appears with role/tier in runtime cards', async () => {
  const session = Session.create(SessionId('explicit-child'), [], { version: 4, id: SessionId('explicit-child'), createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: SessionId('parent') });
  prepareExpertIdentity(session.id, 'parent', { identity: { role: 'media', tier: 'hard', source: 'delegation' }, allowFallback: true });
  const h = fixture({}, session);
  const actual = await h.controller.request(h.event, async () => opus);
  assert.equal(sessionSettings(session).allowFallback, true);
  assert.deepEqual(await resolvePolicyIdentity(session), { role: 'media', source: 'delegation' });
  const view = summarizeRouteVisibility(session.id, { header: session.header, events: [...session.snapshotEvents(), { type: 'request/header', data: { header: { config: actual } } }] });
  assert.equal(view.role!.id, 'media'); assert.equal(view.role!.tier, undefined); assert.deepEqual(view.prepared, actual); assert.equal(view.actual, undefined);
  await h.fail(actual); assert.deepEqual(await h.controller.request(h.event, async () => opus), flash);
});
test('native expert presets are recognized; inherited presets / main / unannotated models or task titles are not', async () => {
  assert.deepEqual(await resolvePolicyIdentity({ id: 'x', header: { origin: 'subagent' }, ownEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } }, { type: 'subagent/descriptor', data: {} }] }), { role: 'reviewer', source: 'preset' });
  assert.equal(await resolvePolicyIdentity({ id: 'x', header: { origin: 'subagent', agentPreset: 'reviewer' } }), undefined);
  assert.equal(await resolvePolicyIdentity({ id: 'x', header: { agentPreset: 'reviewer' } }), undefined);
  assert.equal(await resolvePolicyIdentity({ id: 'x', header: { origin: 'subagent', isSeeded: true, agentPreset: 'reviewer' } }), undefined);
  assert.equal(await resolvePolicyIdentity({ id: 'x', header: { origin: 'subagent' }, ownEvents: () => [{ type: 'subagent/descriptor', data: { label: 'consultant reviewer task GPT' } }] }), undefined);
});
test('Teams identity uses exact captain/team/member session IDs, then role or reserved expert member name', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-policy-identity-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.agent-teams', 'test-team'), { recursive: true });
  await writeFile(join(root, '.agent-teams', 'test-team', 'team.json'), JSON.stringify({ id: 'test-team', captainSessionId: 'parent', members: [{ id: 'child', name: 'editor', role: 'writing' }] }));
  const session = { id: 'child', header: { origin: 'subagent', parentSession: 'parent', cwd: root }, ownEvents: () => [{ type: 'subagent/descriptor', data: { label: 'agent-teams:test-team:editor' } }] };
  assert.deepEqual(await resolvePolicyIdentity(session), { role: 'writer', source: 'teams' });
  assert.equal(await resolvePolicyIdentity({ ...session, id: 'foreign-child' }), undefined);
  assert.equal(await resolvePolicyIdentity({ ...session, header: { ...session.header, parentSession: 'foreign' } }), undefined);
});
test('rule 9: declarative overrides change fallback routes without universal international → Kimi behavior', () => {
  const config: FallbackPolicy = { gpt: { other: [flash] }, other: [glm], roles: { writing: { gemini: [glm] } } };
  assert.deepEqual(modelFallbacks(sol, config), [flash]);
  assert.deepEqual(modelFallbacks(gemini, config, identity('writing')), [glm]);
  assert.deepEqual(modelFallbacks({ provider: 'other', model: 'other' }, config), [glm]);
  assert.deepEqual(modelFallbacks(opus, config), []);
  assert.deepEqual(modelFallbacks({ provider: 'other', model: 'other' }, config, undefined, { routes: [flash] }), [flash]);
});
test('native subsequent steps seeded from the last actual header retain the original primary, full tail and next-turn sticky hint', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol);
  assert.deepEqual(await h.controller.request(h.event, async () => sol), kimi);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => kimi), kimi);
  const reload = fixture({}, h.session);
  assert.deepEqual(await reload.controller.request({ ...reload.event, turn: 2 }, async () => kimi), kimi);
  assert.deepEqual(reload.receipts.at(-1)!.requested, sol);
  assert.match(reload.receipts.at(-1)!.hint!, /gpt-6.1-sol/);
});
test('empty block framing is retryable, unlike emitted text/reasoning/tools; status-only 5xx is not lost', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol);
  for await (const _ of h.controller.stream({ ...sol, messages: [], sessionId: h.session.id }, () => emit({ type: 'block-start', index: 0, blockType: 'text' }, { type: 'block-end', index: 0, block: { type: 'text', text: '' } }, { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM_ERROR', status: 503, message: 'service busy' } } }))) { /* drain */ }
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: sol.provider, failure: { code: 'UPSTREAM_ERROR', status: 503, message: 'service busy' } }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(h.delays, [1000]); assert.equal(h.receipts.at(-1)!.failure!.status, 503);
});
test('temporary metadata failures retry the same route before fallback, with no unrecorded billable call', async () => {
  let resolutions = 0; const receipts: PolicyRouteEvent[] = [], delays: number[] = [];
  const controller = createProviderPolicyController({ ...runtime, resolveModelInfo: async () => { if (++resolutions <= 3) throw Object.assign(new Error('metadata network timeout'), { code: 'NETWORK_ERROR' }); return {}; } }, { sleep: async ms => { delays.push(ms); }, onRoute: event => { receipts.push(event); } });
  const event = { agent: { session: { id: 'metadata' } }, turn: 1, step: 1, signal: new AbortController().signal };
  assert.deepEqual(await controller.request(event, async () => sol), sol); assert.equal(resolutions, 4); assert.deepEqual(delays, [1000, 4000, 16000]); assert.equal(receipts.filter(event => event.kind === 'retry').length, 3);
});
test('sticky reset record and identical manual reselection remain effective after reload, but never change a running turn', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol); await h.controller.request(h.event, async () => sol);
  (h.session as unknown as { append(type: string, data: unknown): void }).append('model/selection', sol);
  await h.controller.request({ ...h.event, step: 2 }, async () => sol);
  const reload = fixture({}, h.session);
  assert.deepEqual(await reload.controller.request({ ...reload.event, turn: 2 }, async () => kimi), sol);
  const another = fixture(); await another.controller.request(another.event, async () => sol); await another.fail(sol); await another.controller.request(another.event, async () => sol);
  appendPluginRecord(another.session, POLICY_SETTINGS_EVENT, { resetSticky: true });
  const resetReload = fixture({}, another.session);
  assert.deepEqual(await resetReload.controller.request({ ...resetReload.event, turn: 2 }, async () => kimi), sol);
  assert.deepEqual(await resetReload.controller.request({ ...resetReload.event, turn: 2, step: 2 }, async () => sol), sol);
});
test('reset survives a flushed primary receipt aborted before native request/header and reload retries the original primary', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol); await h.controller.request(h.event, async () => sol);
  appendPluginRecord(h.session, POLICY_SETTINGS_EVENT, { resetSticky: true });
  const abort = new AbortController();
  const interrupted = fixture({ onRoute: () => { abort.abort(); } }, h.session);
  await assert.rejects(interrupted.controller.request({ ...interrupted.event, turn: 2, signal: abort.signal }, async () => kimi), { name: 'AbortError' });
  assert.equal(interrupted.receipts.at(-1)!.reasonCode, 'POLICY_PRIMARY');
  const resumed = fixture({}, h.session);
  assert.deepEqual(await resumed.controller.request({ ...resumed.event, turn: 3 }, async () => kimi), sol);
  h.session.append('request/header', { header: { config: sol }, reason: 'initial' } as never);
  const confirmed = fixture({}, h.session);
  assert.deepEqual(await confirmed.controller.request({ ...confirmed.event, turn: 4 }, async () => kimi), kimi); // accepted native header consumed the reset
});
test('a definite unavailable automatic CPA pin changes card from the capacity snapshot with its own distinct reason', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-policy-cpa-snapshot-')); t.after(() => rm(root, { recursive: true, force: true }));
  let exhausted = false;
  const scheduler = createCpaScheduler({ statePath: join(root, 'pins.json'), now: () => Date.parse('2026-10-25T00:00:00Z'), readPlan: async () => ({ checked_at: '2026-10-25T00:00:00Z', accounts: [{ prefix: 'cpa1', eligible: true, weight: 1 }, { prefix: 'cpa2', eligible: !exhausted, weight: exhausted ? 0 : 1, reason: exhausted ? 'quota-exhausted' : undefined }] }) });
  const h = fixture({ cpaModel: scheduler.selectModel });
  assert.equal((await h.controller.request(h.event, async () => opus)).model, 'cpa2/claude-opus-5-5');
  exhausted = true;
  const reloaded = fixture({ cpaModel: scheduler.selectModel }, h.session);
  assert.equal((await reloaded.controller.request({ ...reloaded.event, turn: 2 }, async () => opus)).model, 'cpa1/claude-opus-5-5');
  assert.equal(reloaded.receipts.at(-1)!.kind, 'account-switch'); assert.equal(reloaded.receipts.at(-1)!.failure!.code, 'QUOTA_EXHAUSTED');
});
test('automatic CPA remains automatic when native next-step seed is prefixed; real manual selection becomes fixed', async () => {
  const calls: { model: string; explicit?: boolean; failover?: string }[] = [];
  const h = fixture({ cpaModel: (model, _id, options) => { calls.push({ model, explicit: options?.explicit, failover: options?.failover }); return options?.failedModel ? 'cpa2/claude-opus-5-5' : /^cpa[12]\//.test(model) ? model : 'cpa1/claude-opus-5-5'; } });
  const first = await h.controller.request(h.event, async () => opus);
  const step2 = { ...h.event, step: 2 };
  assert.deepEqual(await h.controller.request(step2, async () => first), first);
  assert.equal(calls[1]!.model, 'claude-opus-5-5'); assert.equal(calls[1]!.explicit, false); assert.equal(calls[1]!.failover, 'unavailable');
  for await (const _ of h.controller.stream({ ...first, messages: [], sessionId: h.session.id }, () => emit({ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } } }))) { /* drain */ }
  assert.deepEqual(await h.controller.requestError({ ...step2, provider: 'anthropic', failure: { code: 'QUOTA', message: 'quota exhausted' } }, async () => undefined), { kind: 'retry' });
  assert.equal((await h.controller.request(step2, async () => first)).model, 'cpa2/claude-opus-5-5');
  (h.session as unknown as { append(type: string, data: unknown): void }).append('model/selection', first);
  assert.equal((await h.controller.request({ ...h.event, turn: 2 }, async () => first)).model, first.model);
  assert.equal(calls.at(-1)!.explicit, true); assert.equal(calls.at(-1)!.failover, 'never');
});
test('native adapter TRANSPORT/STREAM_CLOSED/INCOMPLETE_STREAM/SERVER failures retry with bounded minute-scale backoff before stopping', async () => {
  const failures = [
    { code: 'TRANSPORT', message: 'terminated' },
    { code: 'TRANSPORT', message: 'Premature close' },
    { code: 'TRANSPORT', message: 'stream ended without a final response' },
    { code: 'STREAM_CLOSED', message: 'pi-ai event stream ended without done/error' },
    { code: 'INCOMPLETE_STREAM', message: 'incomplete upstream body' },
    { code: 'SERVER', message: 'internal failure' },
    { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 30000ms' },
    { code: 'RATE_LIMIT', message: 'busy' },
  ];
  for (const primary of [sol, opus, gemini, { ...glm, provider: 'example-alt-relay' }]) for (const failure of failures) {
    const h = fixture({ config: { sessions: { 'policy-test': { allowFallback: false } } } });
    for (let attempt = 0; attempt <= 8; attempt++) {
      const actual = await h.controller.request(h.event, async () => primary); assert.deepEqual(actual, primary);
      assert.deepEqual(await h.fail(actual, failure.code, failure.message), attempt < 8 ? { kind: 'retry' } : undefined);
    }
    assert.deepEqual(h.delays, [1000, 4000, 16000, 64000, 256000, 300000, 300000, 300000]); assert.equal(h.receipts.at(-1)!.failure!.code, failure.code);
  }
  for (const code of ['INVALID_CREDENTIAL', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_QUOTA']) {
    const h = fixture(); await h.controller.request(h.event, async () => sol); await h.fail(sol, code, 'native deterministic failure');
    assert.deepEqual(await h.controller.request(h.event, async () => sol), kimi); assert.deepEqual(h.delays, [0]);
  }
});

test('CPA ambiguous 429 checks fresh quota before retrying; ordinary rate/network and stale snapshots keep their card', async t => {
  for (const scenario of ['exhausted', 'available', 'stale', 'network', 'never', 'all-exhausted'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'cpa-rate-quota-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const instant = Date.parse('2026-11-03T07:55:00Z');
    let exhausted = false;
    const scheduler = createCpaScheduler({ statePath: join(root, 'pins.json'), now: () => instant,
      readPlan: async () => ({ checked_at: new Date(instant - (exhausted && scenario === 'stale' ? 3600_000 : 0)).toISOString(), accounts: [
        { prefix: 'cpa1', eligible: !exhausted, weight: exhausted ? 0 : 1, reason: exhausted ? 'quota-exhausted' : undefined },
        { prefix: 'cpa2', eligible: !(exhausted && scenario === 'all-exhausted'), weight: exhausted && scenario === 'all-exhausted' ? 0 : 1, reason: exhausted && scenario === 'all-exhausted' ? 'quota-exhausted' : undefined },
      ] }) });
    const h = fixture({ config: { cpaFailover: scenario === 'never' ? 'never' : 'unavailable' }, cpaModel: scheduler.selectModel });
    const first = await h.controller.request(h.event, async () => ({ ...opus, model: 'cpa1/claude-opus-5-5' }));
    exhausted = scenario !== 'available';
    const recovery = await h.fail(first, scenario === 'network' ? 'TRANSPORT' : 'RATE_LIMIT', scenario === 'network' ? 'TLS handshake failed' : '429 {"error":{"type":"rate_limit_error","message":"All credentials for model cpa1/claude-opus-5-5 are cooling down (last error: This request would exceed your account\'s rate limit.)"}}');
    if (scenario === 'all-exhausted') {
      assert.equal(recovery, undefined);
      assert.deepEqual(h.delays, []);
      assert.equal(h.receipts.at(-1)?.reasonCode, 'QUOTA_EXHAUSTED');
      continue;
    }
    assert.deepEqual(recovery, { kind: 'retry' });
    const next = await h.controller.request(h.event, async () => opus);
    assert.equal(next.model, scenario === 'exhausted' ? 'cpa2/claude-opus-5-5' : 'cpa1/claude-opus-5-5', scenario);
    assert.deepEqual(h.delays, scenario === 'exhausted' ? [0] : [1000], scenario);
    if (scenario === 'exhausted') {
      assert.equal(h.receipts.at(-1)?.reasonCode, 'QUOTA_EXHAUSTED');
      assert.equal(h.receipts.at(-1)?.kind, 'account-switch');
    }
  }
});

for (const role of ['consultant', 'computer'] as const) test(`legacy console: ${role} fallback does not override role stop`, () => {
  assert.deepEqual(modelFallbacks(sol, DEFAULT_FALLBACK_POLICY, identity(role), roleRoutePolicy({ ...sol, effort: 'high', fallback: { ...glm, effort: null } })), []);
  assert.deepEqual(consoleFallbacks({ ...sol, effort: 'high', fallback: { ...glm, effort: null } }, role), []);
});
test('legacy console: media keeps requireExplicit', () => {
  assert.deepEqual(modelFallbacks(opus, DEFAULT_FALLBACK_POLICY, identity('media'), roleRoutePolicy({ ...opus, effort: null, fallback: { ...flash, effort: null } })), []);
});
test('legacy console: GPT mentor keeps its one-hop limit', () => {
  assert.deepEqual(modelFallbacks(sol, DEFAULT_FALLBACK_POLICY, identity('mentor'), roleRoutePolicy({ ...sol, effort: 'high', fallback: { ...glm, effort: null } })), [kimi]);
});
test('legacy console: explicit user fallback choice enables the selected route', () => {
  assert.deepEqual(modelFallbacks(sol, DEFAULT_FALLBACK_POLICY, identity('consultant'), roleRoutePolicy({ ...sol, effort: 'high', fallback: { ...glm, effort: null }, onUnavailable: 'fallback' })), [glm]);
});
