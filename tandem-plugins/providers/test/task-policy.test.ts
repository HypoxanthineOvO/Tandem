import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot } from '@deepseek-ai/dsh-app-boot';
import { compileStrategy } from '../src/routing-strategy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Session, SessionId, appendPluginRecord } from '@deepseek-ai/dsh-session';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { createProviderPolicyController, planProviderPolicy, type ProviderPolicyOptions, type PolicyRuntime } from '../src/provider-policy.js';
import { modelFallbacks, type SessionPolicy, type FallbackPolicy } from '../src/fallback-policy.js';
import { POLICY_SETTINGS_EVENT, sessionSettings } from '../src/policy-session.js';
import { ensureInheritedPolicy, validatePolicyRoutes } from '../src/policy-inheritance.js';
const gpt = { provider: 'openai-codex', model: 'gpt-6.1-sol' }, relay = { ...gpt, provider: 'example-alt-relay' }, glm = { provider: 'zai-coding-cn', model: 'glm-5.3' };
const groups = [gpt, relay, glm].map(r => ({ id: r.provider, name: r.provider, models: [{ id: r.model, name: r.model }] }));
const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async p => groups.find(g => g.id === p)?.models ?? [], resolveModelInfo: async () => ({}), stream: () => { throw new Error('no network'); } };
function harness(session = Session.create(SessionId('task-policy')), extra: ProviderPolicyOptions = {}) {
  let now = 0; const delays: number[] = []; const abort = new AbortController();
  const controller = createProviderPolicyController(runtime, { now: () => now, sleep: async ms => { delays.push(ms); now += ms; },
    onRecovery: (record, agent) => appendPluginRecord(agent.session as Session, 'plugin:vsp/recovery-state', record), ...extra });
  const event = { agent: { session }, turn: 1, step: 1, signal: abort.signal };
  const request = () => controller.request(event, async () => gpt);
  async function fail() {
    const route = await request();
    async function* chunks(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'synthetic timeout' } } }; }
    for await (const _ of controller.stream({ ...route, messages: [], sessionId: session.id, signal: abort.signal }, chunks)) {}
    return controller.requestError({ ...event, provider: route.provider, failure: { code: 'TIMEOUT', message: 'synthetic timeout' } }, async () => undefined);
  }
  return { controller, event, session, request, fail, abort, delays, advance: (ms: number) => { now += ms; } };
}
function nativeAppend(session: Session, type: string, data: unknown) { (session as unknown as { append(type: string, data: unknown): void }).append(type, data); }
function change(session: Session, policy: SessionPolicy) { appendPluginRecord(session, POLICY_SETTINGS_EVENT, policy); }
function child(id: string, parent: string) { return Session.create(SessionId(id), [], { version: 4, id: SessionId(id), createdAt: 0, origin: 'subagent', parentSession: SessionId(parent), isSeeded: false }); }

test('registered explicit GPT relay is preserved; unknown primary cannot silently enter its fallback chain', () => {
  assert.deepEqual(planProviderPolicy(relay, groups, undefined, { session: { routes: [glm] } }), [relay, glm]);
  assert.deepEqual(planProviderPolicy({ ...gpt, provider: 'missing' }, groups, undefined, { session: { routes: [glm] } }), []);
});
test('parent deny and retry snapshot reach ordinary/role/Teams grandchildren, without copying identity', async () => {
  const parent = Session.create(SessionId('parent')); change(parent, { allowFallback: false, retry: { mode: 'until-cancelled' } });
  appendPluginRecord(parent, POLICY_SETTINGS_EVENT, { identity: { role: 'reviewer', source: 'delegation' } });
  const a = child('ordinary', parent.id), b = child('grandchild', a.id), role = child('role', parent.id), team = child('team', parent.id);
  appendPluginRecord(role, POLICY_SETTINGS_EVENT, { identity: { role: 'coder', source: 'delegation' } });
  nativeAppend(team, 'subagent/descriptor', { provider: 'spawn', label: 'agent-teams:demo:coder' } as never);
  const all = new Map([parent, a, b, role, team].map(s => [s.id as string, s])); const read = async (id: string) => all.get(id);
  for (const s of [a,b,role,team]) { await ensureInheritedPolicy(s, {}, read, async () => true); assert.equal(sessionSettings(s).allowFallback, false); assert.equal(sessionSettings(s).retry?.mode, 'until-cancelled'); }
  assert.equal(sessionSettings(a).identity, undefined); assert.equal(sessionSettings(role).identity?.role, 'executor');
  change(parent, { allowFallback: true }); await ensureInheritedPolicy(a, {}, read, async () => true); assert.equal(sessionSettings(a).allowFallback, false);
  change(b, { allowFallback: true, routes: [glm], retry: { mode: 'bounded' } }); assert.deepEqual(modelFallbacks(gpt, {}, { role: 'reviewer', source: 'delegation' }, sessionSettings(b)), [glm]);
});
test('explicit GPT chain overrides role defaults; allow true alone preserves role limits and false wins', () => {
  const identity = { role: 'consultant' as const, source: 'delegation' as const };
  assert.deepEqual(modelFallbacks(gpt, {}, identity, { allowFallback: true }), []);
  assert.deepEqual(modelFallbacks(gpt, {}, identity, { allowFallback: true, routes: [glm] }), [glm]);
  assert.deepEqual(modelFallbacks(gpt, {}, identity, { allowFallback: false, routes: [glm] }), []);
  assert.deepEqual(modelFallbacks(gpt, {}, identity, { allowFallback: true, routes: [glm], retry: { mode: 'until-cancelled' } }), []);
});
test('retry-budget-across-queue-and-reload: exhausted attempts do not grant a fallback', async () => {
  const h = harness(); change(h.session, { routes: [glm], retry: { maxRetries: 2, maxElapsedMs: 100000, fallbackOnTransient: true } });
  assert.deepEqual(await h.fail(), { kind: 'retry' });
  const resumed = harness(h.session);
  assert.deepEqual(await resumed.fail(), { kind: 'retry' });
  assert.equal(await resumed.fail(), undefined);
  assert.deepEqual(await resumed.request(), gpt);
  assert.equal(resumed.delays.filter(ms => ms > 0).length, 1);
});
const SESSION_RETRY = { maxRetries: 8, maxElapsedMs: 1_800_000, baseDelayMs: 1000, multiplier: 4, maxDelayMs: 300_000, fallbackOnTransient: false };
test('a later step starts a fresh retry budget after an earlier step recovered', async () => {
  const h = harness(); change(h.session, { retry: SESSION_RETRY });
  assert.deepEqual(await h.fail(), { kind: 'retry' });
  assert.deepEqual(await h.fail(), { kind: 'retry' });
  assert.deepEqual(await h.request(), gpt); // step 1 recovered
  h.advance(31 * 60_000);
  h.event.step = 2;
  assert.deepEqual(await h.fail(), { kind: 'retry' });
  assert.deepEqual(h.delays, [1000, 4000, 1000]);
  const reloaded = harness(h.session); reloaded.event.turn = 2; reloaded.advance(40 * 60_000);
  assert.deepEqual(await reloaded.fail(), { kind: 'retry' });
  assert.deepEqual(reloaded.delays, [1000]);
});
test('repeated failures in one step stay within the 8 retries / 30 minutes budget', async () => {
  const count = harness(); change(count.session, { retry: SESSION_RETRY });
  const counted = [];
  for (let i = 0; i < 9; i++) counted.push(await count.fail());
  assert.deepEqual(counted, [...Array(8).fill({ kind: 'retry' }), undefined]);
  assert.deepEqual(count.delays, [1000, 4000, 16000, 64000, 256000, 300000, 300000, 300000]);
  assert.equal(await harness(count.session).fail(), undefined); // a reload of the same step keeps the spent count
  const elapsed = harness(); change(elapsed.session, { retry: { ...SESSION_RETRY, maxElapsedMs: 400_000 } });
  const timed = [];
  for (let i = 0; i < 6; i++) timed.push(await elapsed.fail());
  assert.deepEqual(timed, [...Array(5).fill({ kind: 'retry' }), undefined]);
  assert.deepEqual(elapsed.delays, [1000, 4000, 16000, 64000, 256000]);
});
test('until-cancelled survives old count/deadline and remains promptly abortable during backoff', async () => {
  const h = harness(); change(h.session, { retry: { mode: 'until-cancelled', baseDelayMs: 0 } });
  assert.deepEqual(await h.fail(), { kind: 'retry' }); h.advance(86400000);
  for (let i = 0; i < 12; i++) assert.deepEqual(await h.fail(), { kind: 'retry' });
  assert.deepEqual(await h.request(), gpt); assert.ok(h.delays.every(ms => ms >= 1000));
  let waiting!: () => void; const entered = new Promise<void>(resolve => { waiting = resolve; });
  const blocking = harness(undefined, { sleep: (_ms, signal) => { waiting(); return new Promise((_resolve,reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }); } });
  change(blocking.session, { retry: { mode: 'until-cancelled' } }); const attempt = blocking.fail();
  await entered; blocking.abort.abort(new Error('cancel requested')); await assert.rejects(attempt, /cancel requested/);
});
test('policy changed during retry sleep is applied at next boundary without mutating the completed stream', async () => {
  let session!: Session;
  const h = harness(undefined, { sleep: async () => { change(session, { routes: [glm], retry: { mode: 'bounded', maxRetries: 0, fallbackOnTransient: true } }); } }); session = h.session;
  change(session, { retry: { mode: 'until-cancelled' } });
  assert.deepEqual(await h.fail(), { kind: 'retry' });
  assert.equal(await h.fail(), undefined);
  assert.deepEqual(await h.request(), gpt);
});
test('fallback reads the current Host pool instead of either session snapshot and denies unregistered routes', async () => {
  const parent = Session.create(SessionId('pool-parent')); nativeAppend(parent, 'subagent/model-selection-policy', { allowedModels: [gpt, glm] } as never);
  const c = child('pool-child', parent.id); nativeAppend(c, 'subagent/model-selection-policy', { allowedModels: [relay] } as never);
  const read = async (id: string) => id === parent.id ? parent : undefined;
  let current = [gpt, glm];
  const pool = () => current;
  await validatePolicyRoutes(c, [glm], read, runtime, pool);
  await assert.rejects(validatePolicyRoutes(c, [relay], read, runtime, pool), /outside the parent model pool/);
  current = [relay];
  await validatePolicyRoutes(c, [relay], read, runtime, pool);
  await assert.rejects(validatePolicyRoutes(c, [glm], read, runtime, pool), /outside the parent model pool/);
  await assert.rejects(validatePolicyRoutes(c, [relay], read, runtime, () => undefined), /selection is disabled/);
  await assert.rejects(validatePolicyRoutes(c, [relay], async () => undefined, runtime, pool), /Parent model pool is unavailable/);
  await assert.rejects(validatePolicyRoutes(parent, [{ provider: 'missing', model: 'x' }], read, runtime, pool), /not registered/);
});
test('deny cross-model substitution does not deny separately enabled same-model channel recovery', () => {
  const official = { provider: 'deepseek-official', model: 'deepseek-flash' }, backup = { provider: 'example-alt-relay', model: 'deepseek-flash' };
  const catalogs = [official,backup].map(r => ({ id:r.provider,name:r.provider,models:[{id:r.model,name:r.model}] }));
  assert.deepEqual(planProviderPolicy(official,catalogs,undefined,{config:{channelFallbackProviders:[backup.provider]},session:{allowFallback:false}}),[official,backup]);
  assert.deepEqual(planProviderPolicy(official,catalogs,undefined,{config:{channelFallbackProviders:[backup.provider]},session:{allowFallback:false,allowChannelFallback:false}}),[official]);
  assert.deepEqual(planProviderPolicy(gpt,groups,undefined,{session:{allowFallback:false,routes:[relay,glm]}}),[gpt,relay]);
  assert.deepEqual(planProviderPolicy(gpt,groups,undefined,{session:{routes:[relay,glm],allowChannelFallback:false}}),[gpt,glm]);
});

test('inactive inherited fallback routes cannot block a valid primary request', async () => {
  let validations = 0;
  const h = harness(undefined, { validateRoutes: async () => { validations++; throw new Error('outside parent pool'); } });
  change(h.session, { allowFallback: false, routes: [glm] }); assert.deepEqual(await h.request(), gpt);
  change(h.session, { allowFallback: true, retry: { mode: 'until-cancelled' } }); assert.deepEqual(await h.request(), gpt);
  assert.equal(validations, 0);
  change(h.session, { retry: { mode: 'bounded' } }); await assert.rejects(h.request(), /outside parent pool/);
});
test('resetting sticky preserves the old recovery budget on returning to primary', async () => {
  const h = harness(); change(h.session, { routes: [glm], retry: { maxRetries: 1, fallbackOnTransient: true } });
  assert.deepEqual(await h.fail(), { kind: 'retry' }); assert.equal(await h.fail(), undefined);
  appendPluginRecord(h.session, POLICY_SETTINGS_EVENT, { resetSticky: true });
  assert.deepEqual(await h.request(), gpt);
  assert.equal(await h.fail(), undefined); assert.deepEqual(await h.request(), gpt);
});

test('DSL bounds reject unknown fields, foreign choices and oversized programs', () => {
  for (const text of [
    'when proxy == "direct" -> primary\nelse -> stop',
    'when phase == "start" -> choose(unregistered)\nelse -> stop',
    'when phase == "start" -> primary',
    'when phase == "start" -> primary\n'.repeat(33) + 'else -> stop',
    ' '.repeat(8193),
  ]) assert.throws(() => compileStrategy({ kind: 'expression', languageVersion: 1, text }), { code: 'routing/invalid-strategy' });
  const compiled = compileStrategy({ kind: 'expression', languageVersion: 1, text: 'when phase == "start" -> primary\nelse -> stop' });
  assert.deepEqual(compiled?.decide({ phase: 'attemptFailed', failure: 'transient', canRetry: true, hasNext: true }), { ruleId: 2, action: 'stop' });
});

test('loader restart restores recovery count and never replays the cancelled queue', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-queue-reload-'));
  const config = join(root, 'cordis.yml');
  await writeFile(config, JSON.stringify([{ id: 'session', name: import.meta.resolve('@deepseek-ai/dsh-session') }]));
  const first = await boot('routing-fixture', config).catch(async error => { await rm(root, { force: true, recursive: true }); throw error; });
  const session = first.sessions.create(SessionId('reload-owned-queue'));
  const configPolicy = { retry: { maxRetries: 1 }, capacityPools: [{ id: 'one-slot', maxConcurrent: 1, providers: [gpt.provider] }] };
  const current = harness(session, { config: configPolicy });
  assert.deepEqual(await current.fail(), { kind: 'retry' });
  const retry = await current.request();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const admitted = new Promise<void>(resolve => { entered = resolve; });
  let dispatch = 0;
  const occupy = current.controller.stream({ ...gpt, messages: [] }, async function* () { entered(); await blocked; });
  const active = occupy[Symbol.asyncIterator]().next();
  let reopened: typeof first | undefined;
  try {
    await admitted;
    const abort = current.abort;
    const waiting = current.controller.stream({ ...retry, sessionId: session.id, messages: [], signal: abort.signal }, async function* () { dispatch++; });
    const queued = waiting[Symbol.asyncIterator]().next();
    void queued.catch(() => {});
    const until = Date.now() + 2000;
    while (!current.controller.capacity().some(pool => pool.queued === 1)) {
      assert.ok(Date.now() < until, 'managed retry did not enter the queue');
      await new Promise(resolve => setImmediate(resolve));
    }
    abort.abort(new Error('queue cancelled'));
    await assert.rejects(queued, /queue cancelled/);
    assert.equal(dispatch, 0);
    const saved = session.snapshotEvents();
    await first.fiber.dispose();
    reopened = await boot('routing-fixture', config);
    const restored = Session.create(session.id, saved, session.header);
    const reloaded = harness(restored, { config: configPolicy });
    assert.equal(await reloaded.fail(), undefined);
    assert.deepEqual(reloaded.delays, []);
  } finally {
    release(); await active;
    current.controller.clear();
    await reopened?.fiber.dispose(); await first.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});


test('DSL hot reload keeps the active stream and rejects an invalid next revision', async () => {
  let cfg: FallbackPolicy = { retry: { maxRetries: 3 }, strategy: { kind: 'builtin', id: 'bounded-same-route' } };
  const rejected: string[] = [];
  const h = harness(undefined, { config: () => cfg, onInvalidStrategy: error => rejected.push(error.code) });
  await h.request();
  let entered!: () => void, release!: () => void;
  const dispatched = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  const stream = h.controller.stream({ ...gpt, messages: [], sessionId: h.session.id }, async function* () {
    attempts++; entered(); await resume;
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'synthetic timeout' } } };
  });
  const complete = (async () => { for await (const _ of stream) {} })();
  try {
    await dispatched;
    cfg = { ...cfg, strategy: { kind: 'expression', languageVersion: 1, text: 'else -> choose(unregistered)' } };
    release(); await complete;
    assert.deepEqual(await h.controller.requestError({ ...h.event, provider: gpt.provider }, async () => undefined), { kind: 'retry' });
    assert.equal(attempts, 1);
    assert.deepEqual(rejected, ['routing/invalid-strategy']);
    cfg = { ...cfg, strategy: { kind: 'builtin', id: 'stop' } };
    assert.equal(await h.fail(), undefined);
  } finally { release(); await complete; h.controller.clear(); }
});
