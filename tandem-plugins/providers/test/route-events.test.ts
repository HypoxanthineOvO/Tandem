import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import { createRouteEventJournal, createRouteEventWriter, RouteReceiptError } from '../src/route-events.js';
import { parseRouteEvent, routeTarget, safeRouteFailureCode, type PolicyRouteEvent } from '../src/route-events-contract.js';
import { Session, SessionId, SessionSeq, pluginRecordOf } from '@deepseek-ai/dsh-session';
import { createMessage } from '@deepseek-ai/dsh-llm';
import type { StreamChunk, GenerateOptions } from '@deepseek-ai/dsh-llm';
const requested = { provider: 'devin', model: 'gpt-6-1-sol' };
const codex = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
const domestic = { provider: 'kimi-coding', model: 'k3.1-pro' };
const groups = [{ id: 'devin', name: 'Devin', models: [{ id: requested.model, name: 'GPT 6.1 Sol' }] }, { id: codex.provider, name: 'Codex', models: [{ id: codex.model, name: 'GPT 6.1 Sol' }] }, { id: domestic.provider, name: 'Kimi', models: [{ id: domestic.model, name: 'Kimi K3.1 Pro' }] }, { id: 'anthropic', name: 'CPA', models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] }];
function harness(onRoute: (event: PolicyRouteEvent, agent: { session: { id: string } }) => unknown | Promise<unknown>, resolveModelInfo: PolicyRuntime['resolveModelInfo'] = async () => ({})) {
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async id => groups.find(group => group.id === id)!.models, resolveModelInfo, stream: () => { throw new Error('Unexpected dispatch'); } };
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => domestic, config: { gpt: { other: [domestic] }, retry: { maxRetries: 1, fallbackOnTransient: true } }, cpaModel: model => `cpa2/${model}`, onRoute });
  const event = { agent: { session: { id: 'test-session' } }, turn: 1, step: 2, signal: new AbortController().signal };
  return { controller, event };
}
async function collect(stream: AsyncIterable<StreamChunk>) { for await (const _ of stream) { /* drain */ } }
async function* failed(): AsyncGenerator<StreamChunk> { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXHAUSTED', message: 'Sensitive provider text must not be recorded' } } }; }
function receipt(): PolicyRouteEvent { return { version: 1, sessionId: 'test-session', requested, previous: requested, actual: codex, reasonCode: 'POLICY_REDIRECT', at: 10, turn: 1, step: 2, attempt: 0 }; }

test('route receipt waits for durable barrier before returning callable configuration', async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const receipts: PolicyRouteEvent[] = [];
  const h = harness(async event => { receipts.push(event); await barrier; });
  let returned = false;
  const dispatch = h.controller.request(h.event, async () => requested).then(config => { returned = true; return config; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false); assert.equal(receipts.length, 1);
  release(); assert.deepEqual(await dispatch, requested);
  assert.deepEqual({ ...receipts[0], at: 10 }, { ...receipt(), actual: requested, reasonCode: 'POLICY_PRIMARY' });
});
test('failed provider route records original, previous, actual, safe reason and step before fallback', async () => {
  const receipts: PolicyRouteEvent[] = [];
  const h = harness(event => { receipts.push(event); });
  const config = await h.controller.request(h.event, async () => requested);
  await collect(h.controller.stream({ ...config, messages: [], sessionId: h.event.agent.session.id as GenerateOptions['sessionId'] }, failed));
  assert.deepEqual(await h.controller.requestError({ ...h.event, provider: codex.provider, failure: { code: 'QUOTA_EXHAUSTED' } }, async () => undefined), { kind: 'retry' });
  assert.deepEqual(await h.controller.request(h.event, async () => requested), domestic);
  assert.deepEqual(receipts[1], { version: 1, sessionId: 'test-session', requested, previous: requested, actual: domestic, reasonCode: 'QUOTA_EXHAUSTED', at: receipts[1]!.at, turn: 1, step: 2, attempt: 1, kind: 'model-fallback', failure: { code: 'QUOTA_EXHAUSTED', message: 'Sensitive provider text must not be recorded' }, stickyEpoch: { selection: 0, reset: 0 } });
  assert.equal(receipts[1]?.failure?.code, 'QUOTA_EXHAUSTED');
});
test('failed receipt stops dispatch and cannot turn into another provider fallback', async () => {
  let count = 0;
  const h = harness(async () => { count++; throw new RouteReceiptError(); });
  await assert.rejects(h.controller.request(h.event, async () => requested), RouteReceiptError);
  assert.equal(count, 1);
  assert.equal(await h.controller.requestError({ ...h.event, provider: codex.provider }, async () => ({ kind: 'retry' })), undefined);
  await assert.rejects(h.controller.request(h.event, async () => requested), /receipt/);
  assert.equal(count, 1);
});
test('CPA receipt identifies actual selected account before native request preparation', async () => {
  const receipts: PolicyRouteEvent[] = [];
  const h = harness(event => { receipts.push(event); });
  await h.controller.request(h.event, async () => ({ provider: 'anthropic', model: 'claude-opus-5-5' }));
  assert.equal(receipts[0]?.actual.account, 'cpa2');
  assert.equal(receipts[0]?.reasonCode, 'CPA_ACCOUNT_SELECTED');
});
test('catalog resolution fallback is visible with the failed target and cannot leak raw failure text', async () => {
  const receipts: PolicyRouteEvent[] = [];
  const h = harness(event => { receipts.push(event); }, async provider => { if (provider === requested.provider) throw new Error('secret token=not-real'); return {}; });
  await h.controller.request(h.event, async () => requested);
  assert.equal(receipts[0]?.reasonCode, 'MODEL_UNAVAILABLE');
  assert.deepEqual(receipts[0]?.previous, requested); assert.deepEqual(receipts[0]?.actual, domestic);
  assert.ok(!JSON.stringify(receipts).includes('not-real')); assert.ok(JSON.stringify(receipts).includes('[redacted]'));
});
test('abort while persisting never releases an admitted model configuration', async () => {
  const abort = new AbortController();
  const h = harness(async () => { abort.abort(); });
  await assert.rejects(h.controller.request({ ...h.event, signal: abort.signal }, async () => requested), { name: 'AbortError' });
});
test('writer appends then flushes the exact session and rejects missing durability', async () => {
  const session = { id: 'test-session' } as Session;
  const seen: string[] = [];
  const writer = createRouteEventWriter({ flush: async value => { assert.equal(value, session); seen.push('flush'); return true; } }, (value, event) => { assert.equal(value, session); assert.deepEqual(event, receipt()); seen.push('append'); });
  await writer(receipt(), { session }); assert.deepEqual(seen, ['append', 'flush']);
  await assert.rejects(createRouteEventWriter({ flush: async () => false }, () => {})(receipt(), { session }), RouteReceiptError);
  await assert.rejects(createRouteEventWriter({ flush: async () => { throw new Error('sensitive disk path'); } }, () => {})(receipt(), { session }), error => error instanceof RouteReceiptError && !error.message.includes('sensitive'));
});
test('writer rejects session mismatch and malformed metadata before append', async () => {
  let appended = false;
  const writer = createRouteEventWriter({ flush: async () => true }, () => { appended = true; });
  await assert.rejects(writer(receipt(), { session: { id: 'wrong-session' } }), RouteReceiptError);
  await assert.rejects(writer({ ...receipt(), at: NaN }, { session: { id: 'test-session' } }), RouteReceiptError);
  assert.equal(appended, false);
});
test('configured account numbers beyond the original pool pass the durable receipt writer', async () => {
  const session = { id: 'test-session' } as Session;
  const saved: PolicyRouteEvent[] = [];
  const writer = createRouteEventWriter({ flush: async () => true }, (_session, event) => { saved.push(event); });
  for (const account of ['cpa6', 'cpa7', 'cpa12', 'cpa42']) {
    const actual = routeTarget({ provider: 'anthropic', model: `${account}/claude-opus-5-5` });
    await writer({ ...receipt(), actual, kind: 'account-switch' }, { session });
    assert.equal(saved.at(-1)?.actual.account, account);
  }
  assert.equal(saved.length, 4);
  assert.equal(parseRouteEvent({ ...receipt(), actual: { provider: 'anthropic', model: 'cpa0/claude-opus-5-5', account: 'cpa0' } }), undefined);
});
test('untrusted reader payloads are validated, normalized and never render raw error strings', () => {
  assert.equal(parseRouteEvent(null), undefined);
  assert.equal(parseRouteEvent({ ...receipt(), attempt: -1 }), undefined);
  assert.equal(parseRouteEvent({ ...receipt(), reasonCode: 'token-private' }), undefined);
  const parsed = parseRouteEvent({ ...receipt(), actual: { ...codex, secret: 'sensitive' }, secret: 'sensitive' });
  assert.deepEqual(parsed, receipt());
  assert.equal(safeRouteFailureCode('token=secret'), 'PROVIDER_FAILURE');
  assert.equal(safeRouteFailureCode('usage_limit_reached'), 'QUOTA_EXHAUSTED');
  assert.deepEqual(routeTarget({ provider: 'anthropic', model: 'cpa1/claude-opus-5-5' }).account, 'cpa1');
});

test('identical initial route is recorded once while every failure fallback is still durable', async () => {
  const session = { id: 'test-session' } as Session;
  const events: PolicyRouteEvent[] = [];
  const writer = createRouteEventWriter({ flush: async () => true }, (_session, event) => { events.push(event); });
  await writer(receipt(), { session });
  await writer({ ...receipt(), turn: 2, step: 3 }, { session });
  assert.equal(events.length, 1);
  const fallback: PolicyRouteEvent = { ...receipt(), reasonCode: 'RATE_LIMIT', actual: domestic, attempt: 1 };
  await writer(fallback, { session }); await writer({ ...fallback, step: 4 }, { session });
  assert.equal(events.length, 3);
  await writer(receipt(), { session }); assert.equal(events.length, 4);
});
test('child routing receipts are flushed in the child and every exact live ancestor', async () => {
  const root = { id: 'root', header: {} } as Session;
  const parent = { id: 'parent', header: { origin: 'subagent', parentSession: 'root' } } as Session;
  const child = { id: 'test-session', header: { origin: 'subagent', parentSession: 'parent' } } as Session;
  const events: { session: string; event: PolicyRouteEvent }[] = [];
  const flushes: string[] = [];
  const writer = createRouteEventWriter({ get: id => [root, parent].find(session => session.id === id), flush: async session => { flushes.push(session.id); return true; } }, (session, event) => { events.push({ session: session.id, event }); });
  await writer(receipt(), { session: child });
  assert.deepEqual(flushes, ['test-session', 'parent', 'root']);
  assert.equal(events.length, 3); assert.ok(events.every(event => event.event.sessionId === child.id));
});
test('missing parent and failed parent persistence stop child dispatch', async () => {
  const child = { id: 'test-session', header: { origin: 'subagent', parentSession: 'parent' } } as Session;
  const parent = { id: 'parent', header: {} } as Session;
  let calls = 0;
  await assert.rejects(createRouteEventWriter({ flush: async () => true }, () => { calls++; })(receipt(), { session: child }), RouteReceiptError);
  assert.equal(calls, 0);
  await assert.rejects(createRouteEventWriter({ get: () => parent, flush: async session => session.id !== 'parent' }, () => {})(receipt(), { session: child }), RouteReceiptError);
});
test('parent resolver releases leases and lineage cycles stop before append', async () => {
  const child = { id: 'test-session', header: { origin: 'subagent', parentSession: 'parent' } } as Session;
  const parent = { id: 'parent', header: {} } as Session;
  let released = false;
  await createRouteEventWriter({ flush: async () => true }, () => {}, { resolveParent: async () => ({ session: parent, release: () => { released = true; } }) })(receipt(), { session: child });
  assert.equal(released, true);
  const cyclicParent = { id: 'parent', header: { origin: 'subagent', parentSession: 'test-session' } } as Session;
  await assert.rejects(createRouteEventWriter({ get: () => cyclicParent, flush: async () => true }, () => { throw new Error('must not append a cycle'); })(receipt(), { session: child }), RouteReceiptError);
});


test('real native Session accepts receipt, marks it ignorable and keeps it outside model context', async () => {
  const session = Session.create(SessionId('test-session'));
  await createRouteEventWriter({ flush: async () => true })(receipt(), { session });
  const event = session.eventAt(SessionSeq(0));
  assert.equal(event?.ignorable, true);
  assert.equal(event?.type, 'plugin:vsp/model-route');
  assert.deepEqual(pluginRecordOf(event!)?.data, receipt());
  assert.deepEqual(session.deriveMessages(), []);
  assert.equal(session.surface.nodes.length, 0);
});


test('native fallback retry markers preserve failed and successful provider usage instead of replacing it', async () => {
  const session = Session.create(SessionId('test-session'));
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 2 });
  const first = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 };
  const second = { inputTokens: 14, outputTokens: 5, cacheReadTokens: 8, cacheWriteTokens: 1 };
  const stream = (usage: typeof first) => [{ type: 'chunk' as const, time: 0, chunk: { type: 'usage' as const, usage } }];
  session.append('assistant/attempt', { turn: 1, step: 2, stream: stream(first) });
  const flushed: string[] = [];
  const journal = createRouteEventJournal({ flush: async value => { flushed.push(value.id); return true; } });
  await journal.onRetry({ sessionId: session.id, turn: 1, step: 2, provider: 'openai-codex', reasonCode: 'RATE_LIMIT', retry: 1, maxRetries: 2 }, { session });
  session.append('assistant/message', { turn: 1, step: 2, stream: stream(second), usage: second,
    message: createMessage({ role: 'assistant', content: [], source: { kind: 'model', provider: 'kimi-coding', model: 'k3.1-pro' } }) }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 2 }); session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const events = session.snapshotEvents();
  const scheduled = events.find(event => event.type === 'llm/retry')!;
  const started = events.find(event => event.type === 'llm/retry-started')!;
  assert.equal(scheduled.type, 'llm/retry'); assert.equal(started.type, 'llm/retry-started');
  assert.equal(scheduled.data.retryId, started.data.retryId);
  assert.equal(scheduled.data.policyKey, 'vsp-provider-fallback');
  assert.deepEqual(flushed, ['test-session']);
  const referencePath = '@deepseek-ai/dsh-token-meter/src/usage-projection.ts';
  const { tokenUsageProjectionDefinition: native } = await import(referencePath);
  let state = native.init(); for (const event of events) state = native.apply(state, event);
  assert.deepEqual(native.wire.view(state), { uncachedInputTokens: 24, outputTokens: 7, cacheReadTokens: 11, cacheWriteTokens: 1 });
});
test('retry journal flushes only the source child, never parent-coordinate retry events', async () => {
  const session = Session.create(SessionId('test-session'), [], { id: SessionId('test-session'), version: 4, createdAt: 0, isSeeded: false, origin: 'subagent', parentSession: SessionId('parent') });
  const flushes: string[] = [];
  const journal = createRouteEventJournal({ get: () => { throw new Error('retry must not consult parent'); }, flush: async value => { flushes.push(value.id); return true; } });
  const retry = { sessionId: session.id, turn: 1, step: 2, provider: 'openai-codex', reasonCode: 'RATE_LIMIT' as const, retry: 1, maxRetries: 2 };
  await journal.onRetry(retry, { session }); await journal.onRetry({ ...retry, retry: 2 }, { session });
  const events = session.snapshotEvents().filter(event => event.type === 'llm/retry');
  assert.equal(events[0].data.retryId, events[1].data.retryId);
  assert.deepEqual(flushes, ['test-session', 'test-session']);
});
test('retry receipt durability failure is terminal before advancing route and never invokes generic retry', async () => {
  const h = harness(() => {});
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async id => groups.find(group => group.id === id)!.models, resolveModelInfo: async () => ({}), stream: failed };
  let retries = 0;
  const controller = createProviderPolicyController(runtime, { config: { gpt: { other: [domestic] } }, domesticFallback: () => domestic, onRetry: async () => { retries++; throw new RouteReceiptError(); } });
  await controller.request(h.event, async () => codex);
  await collect(controller.stream({ ...codex, messages: [], sessionId: h.event.agent.session.id as GenerateOptions['sessionId'] }, failed));
  await assert.rejects(controller.requestError({ ...h.event, provider: codex.provider }, async () => { throw new Error('Must not use generic retry'); }), RouteReceiptError);
  assert.equal(retries, 1);
  await assert.rejects(controller.request(h.event, async () => codex), /receipt/);
});
test('retry journal rejects invalid coordinates and missing durability', async () => {
  const session = Session.create(SessionId('test-session'));
  const retry = { sessionId: session.id, turn: 1, step: 2, provider: 'openai-codex', reasonCode: 'RATE_LIMIT' as const, retry: 1, maxRetries: 2 };
  const journal = createRouteEventJournal({ flush: async () => false });
  await assert.rejects(journal.onRetry({ ...retry, sessionId: 'other' }, { session }), RouteReceiptError);
  assert.equal(session.seq, 0);
  await assert.rejects(journal.onRetry(retry, { session }), RouteReceiptError);
});


test('study-route-receipt-before-dispatch: cold parent and repaired root/block storage', async () => {
  const root = Session.create(SessionId('study-topic-root'));
  const blockId = SessionId('study-topic-block');
  const block = Session.create(blockId, [], { version: 4, id: blockId, createdAt: 0, isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: root.id });
  let healthy = false;
  let readable = true;
  const flushed: string[] = [];
  const journal = createRouteEventJournal({ flush: async session => { flushed.push(session.id); return healthy; } }, {
    observeParent: async id => readable && id === root.id ? root : undefined,
  });
  for (const session of [root, block]) {
    flushed.length = 0;
    healthy = false;
    readable = true;
    let outbound = 0;
    const h = harness(journal.onRoute);
    const event = { ...h.event, agent: { session } };
    const attempt = async (turn: number) => {
      const config = await h.controller.request({ ...event, turn }, async () => requested);
      await collect(h.controller.stream({ ...config, messages: [], sessionId: session.id }, async function* () {
        outbound++;
        yield { type: 'finish', reason: { kind: 'stop' } };
      }));
      assert.deepEqual(config, requested);
    };
    if (session === block) {
      readable = false;
      await assert.rejects(attempt(1), { code: 'ROUTE_RECEIPT_ANCESTRY' });
      assert.deepEqual(flushed, []);
      readable = true;
    }
    await assert.rejects(attempt(2), { code: 'ROUTE_RECEIPT_UNAVAILABLE' });
    assert.equal(outbound, 0);
    assert.deepEqual(flushed, [session.id]);
    healthy = true;
    await attempt(3);
    assert.equal(outbound, 1);
    assert.deepEqual(flushed, [session.id, session.id]);
  }
});
