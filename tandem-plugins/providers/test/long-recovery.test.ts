import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, SessionId, appendPluginRecord } from '@deepseek-ai/dsh-session';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { createProviderPolicyController, type ProviderPolicyOptions, type PolicyRuntime } from '../src/provider-policy.js';
import { activeGoalInLineage, recoveryDelay } from '../src/recovery-policy.js';
import { retryPolicy } from '../src/fallback-policy.js';
import { CapacityGate } from '../src/capacity.js';
import { DISPATCH_RECEIPT, type DispatchReceipt } from '../src/dispatch-receipts.js';
import { summarizeRouteVisibility } from '../src/route-visibility.js';
import { ROUTE_EVENT_TYPE, type PolicyRouteEvent } from '../src/route-events-contract.js';

const gpt = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
const kimi = { provider: 'example-alt-relay', model: 'k3.1-pro' };
const runtime: PolicyRuntime = {
  listProviders: () => [gpt, kimi].map(route => ({ id: route.provider, name: route.provider })),
  listModels: async provider => [gpt, kimi].filter(route => route.provider === provider).map(route => ({ id: route.model, name: route.model })),
  resolveModelInfo: async () => ({}), stream: () => { throw new Error('No nested model calls'); },
};
async function* emit(...chunks: StreamChunk[]) { yield* chunks; }
function fixture(options: ProviderPolicyOptions = {}, session = Session.create(SessionId('long-recovery'))) {
  let clock = 0;
  const delays: number[] = [];
  const receipts: PolicyRouteEvent[] = [];
  const stickyClocks: Parameters<NonNullable<ProviderPolicyOptions['onRoute']>>[2][] = [];
  const controller = createProviderPolicyController(runtime, {
    config: { gpt: { other: [kimi] } }, now: () => clock,
    sleep: async ms => { delays.push(ms); clock += ms; },
    onRoute: (event, _agent, clock) => { receipts.push(event); stickyClocks.push(clock); appendPluginRecord(session, ROUTE_EVENT_TYPE, event); }, ...options,
  });
  const abort = new AbortController();
  const event = { agent: { session }, turn: 1, step: 1, signal: abort.signal };
  async function fail(code: string, message: string, partial: StreamChunk[] = [], retryAfterMs?: number) {
    const route = await controller.request(event, async () => gpt);
    const failure = { code, message, ...(retryAfterMs ? { providerRetryAfterMs: retryAfterMs } : {}) };
    for await (const _ of controller.stream({ ...route, messages: [], sessionId: session.id, signal: abort.signal }, () => emit(...partial, { type: 'finish', reason: { kind: 'error', failure } }))) { /* drain */ }
    return { route, action: await controller.requestError({ ...event, provider: route.provider, failure }, async () => undefined) };
  }
  return { controller, event, fail, abort, delays, receipts, stickyClocks, session, advance: (ms: number) => { clock += ms; } };
}

test('partial text, reasoning and tool arguments prevent automatic replay', async () => {
  for (const partial of [
    { type: 'text-delta', index: 0, text: 'Already visible' },
    { type: 'reasoning-delta', index: 0, text: 'Thinking' },
    { type: 'tool-call-delta', index: 0, id: 'not-executed', name: 'bash', argumentsDelta: '{"command":' },
  ] as StreamChunk[]) {
    const h = fixture();
    assert.deepEqual(await h.fail('TIMEOUT', 'pi-ai stream idle timeout', [partial]), { route: gpt, action: undefined });
    assert.deepEqual(h.delays, []);
  }
});

test('transient retry exhaustion never triggers a model change by default', async () => {
  const h = fixture({ config: { retry: { maxRetries: 0 }, gpt: { other: [kimi] } } });
  assert.equal((await h.fail('TRANSPORT', 'ECONNRESET')).action, undefined);
  assert.equal(h.receipts.some(event => event.kind === 'model-fallback'), false);
});

test('active goals wait past an hour while checking at least every five minutes', async () => {
  const h = fixture({ longTask: () => true });
  for (let i = 0; i < 18; i++) assert.deepEqual((await h.fail('TRANSPORT', 'network down')).action, { kind: 'retry' });
  assert.ok(h.delays.reduce((a, b) => a + b, 0) > 3600_000);
  assert.equal(Math.max(...h.delays), 300_000);
  h.advance(6 * 3600_000);
  await assert.rejects(h.fail('TRANSPORT', 'still down'), /deadline expired/);
});

test('elapsed deadline and provider Retry-After are retained across attempts', async () => {
  const h = fixture();
  await h.fail('RATE_LIMIT', 'busy', [], 90_000);
  assert.deepEqual(h.delays, [90_000]);
  h.advance(30 * 60_000);
  await assert.rejects(h.fail('TIMEOUT', 'timeout'), /deadline expired/);
  assert.equal(recoveryDelay(retryPolicy(), 0, 0, 0, 31 * 60_000), undefined);
});

test('temporary PI_AI_ERROR service messages use the existing bounded same-route retry', async () => {
  for (const message of [
    '{"type":"error","error":{"type":"api_error","message":"Unable to complete this request right now. Please try again."}}',
    'overloaded_error: please try again',
    'internal server error',
    'temporarily unavailable',
  ]) {
    const h = fixture();
    assert.deepEqual((await h.fail('PI_AI_ERROR', message)).action, { kind: 'retry' });
    assert.deepEqual(h.delays, [1000]);
  }
});

test('temporary PI_AI_ERROR stops when the bounded retry budget is exhausted', async () => {
  const h = fixture({ config: { retry: { maxRetries: 1 }, gpt: { other: [kimi] } } });
  assert.deepEqual((await h.fail('PI_AI_ERROR', 'api_error: please try again')).action, { kind: 'retry' });
  assert.equal((await h.fail('PI_AI_ERROR', 'api_error: please try again')).action, undefined);
  assert.deepEqual(h.delays, [1000]);
  assert.equal(h.receipts.some(event => event.kind === 'model-fallback'), false);
});

test('non-temporary PI_AI_ERROR remains non-retryable', async () => {
  const h = fixture();
  assert.equal((await h.fail('PI_AI_ERROR', 'The response format is unsupported.')).action, undefined);
  assert.deepEqual(h.delays, []);
});

test('account concurrency errors queue recovery rather than changing models', async () => {
  const h = fixture();
  const result = await h.fail('PI_AI_ERROR', 'Concurrency limit exceeded for account, please retry later');
  assert.deepEqual(result, { route: gpt, action: { kind: 'retry' } });
  assert.deepEqual(h.delays, [1000]);
});

test('context overflow before output delegates to native compaction without substituting a model', async () => {
  const h = fixture(); await h.controller.request(h.event, async () => gpt);
  const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context too large' };
  for await (const _ of h.controller.stream({ ...gpt, sessionId: h.session.id, messages: [] }, () => emit({ type: 'finish', reason: { kind: 'error', failure } }))) { /* drain */ }
  let calls = 0;
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: gpt.provider, failure }, async () => { calls++; return { kind: 'retry' }; }), { kind: 'retry' });
  assert.equal(calls, 1);
  assert.deepEqual(await h.controller.request(h.event, async () => gpt), gpt);
});

test('parent goal inheritance follows real lineage and stops at cleared goals', () => {
  const parent = { id: 'parent', ownEvents: () => [{ type: 'goal/change', data: { goal: { phase: 'active' } } }] };
  const child = { id: 'child', header: { parentSession: 'parent' } };
  assert.equal(activeGoalInLineage(child, id => id === 'parent' ? parent : undefined), true);
  assert.equal(activeGoalInLineage({ id: 'unrelated' }, () => parent), false);
  assert.equal(activeGoalInLineage({ ...parent, ownEvents: () => [...parent.ownEvents(), { type: 'goal/change', data: { operation: 'clear' } }] }, () => undefined), false);
});

test('expired GPT fallback returns to the selected model after controller reload', async () => {
  const h = fixture(); await h.fail('QUOTA_EXHAUSTED', 'quota exhausted');
  assert.deepEqual(await h.controller.request(h.event, async () => gpt), kimi);
  const resumed = fixture({ now: () => 601_000 }, h.session);
  assert.deepEqual(await resumed.controller.request({ ...resumed.event, step: 2 }, async () => kimi), gpt);
  const again = fixture({ now: () => 602_000 }, h.session);
  assert.deepEqual(await again.controller.request({ ...again.event, step: 3 }, async () => gpt), gpt);
});

test('GPT recheck waits for the configured boundary and never interrupts one step', async () => {
  const h = fixture(); await h.fail('QUOTA_EXHAUSTED', 'quota exhausted');
  assert.deepEqual(await h.controller.request(h.event, async () => gpt), kimi);
  h.advance(599_999);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => gpt), kimi);
  h.advance(1);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => gpt), kimi);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 3 }, async () => gpt), gpt);
});

test('a GPT selected through an alias also retries its original primary after expiry', async () => {
  const session = Session.create(SessionId('long-recovery'));
  const alias = { provider: 'example-alt-relay', model: gpt.model };
  appendPluginRecord(session, ROUTE_EVENT_TYPE, { version: 1, sessionId: session.id, requested: alias, previous: alias,
    actual: kimi, kind: 'model-fallback', reasonCode: 'QUOTA_EXHAUSTED', at: 0, turn: 1, step: 1, attempt: 1 });
  const aliasRuntime = { ...runtime, listModels: async (provider: string) => [...await runtime.listModels(provider), ...(provider === 'example-alt-relay' ? [{ id: alias.model, name: alias.model }] : [])] };
  const controller = createProviderPolicyController(aliasRuntime, { now: () => 600_000, config: { gpt: { other: [kimi] } } });
  assert.deepEqual(await controller.request({ agent: { session }, turn: 1, step: 2, signal: new AbortController().signal }, async () => alias), alias);
});

test('a restored sticky route cannot bypass a newer session denial', async () => {
  const h = fixture(); await h.fail('QUOTA_EXHAUSTED', 'quota exhausted');
  assert.deepEqual(await h.controller.request(h.event, async () => gpt), kimi);
  const resumed = fixture({ config: { gpt: { other: [kimi] }, sessions: { [h.session.id]: { allowFallback: false } } } }, h.session);
  assert.deepEqual(await resumed.controller.request({ ...resumed.event, step: 2 }, async () => kimi), gpt);
});

test('sixteen streams share eight slots across provider aliases; cancellation releases the queue', async () => {
  const gate = new CapacityGate(() => [{ id: 'account', providers: ['example-alt-relay', 'example-alt-relay-responses'], maxConcurrent: 8 }]);
  const active = await Promise.all(Array.from({ length: 8 }, () => gate.acquire('example-alt-relay')));
  let admitted = 0;
  const pending = Array.from({ length: 8 }, () => gate.acquire('example-alt-relay-responses').then(release => { admitted++; return release; }));
  await Promise.resolve();
  assert.equal(admitted, 0); assert.equal(gate.snapshot()[0]!.queued, 8);
  active[0]!(); const first = await pending[0]!;
  assert.equal(admitted, 1); assert.equal(gate.snapshot()[0]!.active, 8);
  for (const release of active.slice(1)) release(); first();
  for (const release of await Promise.all(pending)) release();
  assert.equal(gate.snapshot()[0]!.active, 0);
  const full = await Promise.all(Array.from({ length: 8 }, () => gate.acquire('example-alt-relay')));
  const abort = new AbortController(); const cancelled = gate.acquire('example-alt-relay', abort.signal);
  abort.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(gate.snapshot()[0]!.queued, 0);
  const disposed = gate.acquire('example-alt-relay'); gate.close(); await assert.rejects(disposed, /disposed/);
  for (const release of full) release();
});

test('retry backoff does not hold an account stream slot', async () => {
  const h = fixture({ config: { capacityPools: [{ id: 'codex', providers: ['openai-codex'], maxConcurrent: 1 }] }, sleep: async () => { assert.equal(h.controller.capacity()[0]!.active, 0); } });
  assert.deepEqual((await h.fail('TIMEOUT', 'timeout')).action, { kind: 'retry' });
});

test('cancellation interrupts a recovery wait without falling back', async () => {
  const h = fixture({ sleep: async (_ms, signal) => { h.abort.abort(); signal.throwIfAborted(); } });
  await assert.rejects(h.fail('TIMEOUT', 'timeout'), { name: 'AbortError' });
  assert.equal(h.receipts.some(event => event.kind === 'model-fallback'), false);
});

test('sticky-time-from-first-takeover: continuation and cold restore share the first deadline', async () => {
  const h = fixture();
  h.advance(1000);
  await h.fail('QUOTA_EXHAUSTED', 'quota exhausted');
  assert.deepEqual(await h.controller.request(h.event, async () => gpt), kimi);
  assert.deepEqual(h.stickyClocks.at(-1), { since: 1000, returnAt: 601_000 });
  h.advance(300_000);
  assert.deepEqual(await h.controller.request({ ...h.event, step: 2 }, async () => gpt), kimi);
  assert.deepEqual(h.stickyClocks.at(-1), { since: 1000, returnAt: 601_000 });
  const resumed = fixture({ now: () => 600_999 }, h.session);
  assert.deepEqual(await resumed.controller.request({ ...resumed.event, step: 3 }, async () => kimi), kimi);
  assert.deepEqual(resumed.stickyClocks.at(-1), { since: 1000, returnAt: 601_000 });
});

test('hot-pool-reload-keeps-slots: waiters migrate FIFO while overlapping old leases drain', { timeout: 2_000 }, async t => {
  let pools = [{ id: 'old', providers: ['a', 'b'], maxConcurrent: 1 }];
  const gate = new CapacityGate(() => pools);
  t.after(() => gate.close());
  const active = await gate.acquire('a');
  t.after(active);
  const first = gate.acquire('b');
  void first.catch(() => {});
  pools = [{ id: 'new', providers: ['a', 'b'], maxConcurrent: 1 }];
  gate.refresh();
  const second = gate.acquire('a');
  void second.catch(() => {});
  const state = () => gate.snapshot().map(({ id, active, queued, draining }) => ({ id, active, queued, draining }));
  assert.deepEqual(state(), [
    { id: 'new', active: 0, queued: 2, draining: false },
    { id: 'old', active: 1, queued: 0, draining: true },
  ]);
  active();
  const release1 = await first;
  assert.deepEqual(state(), [{ id: 'new', active: 1, queued: 1, draining: false }]);
  pools = [{ id: 'new', providers: ['a', 'b'], maxConcurrent: 2 }];
  gate.refresh();
  const release2 = await second;
  assert.deepEqual(state(), [{ id: 'new', active: 2, queued: 0, draining: false }]);
  release1(); release2();
});


test('queued-is-not-actual: cancelling at capacity never reaches adapter or publishes dispatch', { timeout: 2_000 }, async t => {
  const rows: DispatchReceipt[] = [];
  const one = Session.create(SessionId('active-request'));
  const two = Session.create(SessionId('queued-request'));
  let ready!: () => void;
  let queued!: () => void;
  let release!: () => void;
  const readyToQueue = new Promise<void>(resolve => { ready = resolve; });
  const didQueue = new Promise<void>(resolve => { queued = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const abort = new AbortController();
  t.after(() => { abort.abort(); release(); });
  const h = fixture({ config: { capacityPools: [{ id: 'pool', providers: [gpt.provider], maxConcurrent: 1 }] },
    onExecution(receipt) { rows.push(receipt); if (receipt.phase === 'queued') queued(); },
  });
  let sent = 0;
  const first = { ...gpt, messages: [], sessionId: one.id };
  const second = { ...gpt, messages: [], sessionId: two.id, signal: abort.signal };
  async function drain(request: typeof first | typeof second, work: () => AsyncIterable<StreamChunk>) {
    for await (const _ of h.controller.stream(request, work)) { /* drain */ }
  }
  const active = drain(first, async function* () {
    sent++;
    h.controller.reportDispatch?.(first, { kind: 'response', actual: gpt });
    ready();
    await held;
    yield { type: 'text-delta', index: 0, text: 'reply' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  await readyToQueue;
  const pending = drain(second, async function* () { sent++; yield { type: 'finish', reason: { kind: 'stop' } }; });
  await didQueue;
  assert.deepEqual(rows.filter(row => row.sessionId === two.id).map(row => row.phase), ['planned', 'queued']);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release();
  await active;
  const events = [{ type: 'request/header', data: { header: { config: gpt } } }, ...rows.map(data => ({ type: DISPATCH_RECEIPT, data }))];
  const queuedView = summarizeRouteVisibility(two.id, { header: {}, events });
  assert.equal(queuedView.execution?.outcome, 'cancelled');
  assert.equal(queuedView.execution?.dispatched, false);
  assert.equal(queuedView.actual, undefined);
  assert.deepEqual(queuedView.prepared, gpt);
  assert.deepEqual(summarizeRouteVisibility(one.id, { header: {}, events }).actual, gpt);
  assert.equal(sent, 1);
});
