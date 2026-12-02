import { createRouteExecutionState } from '../src/route-execution-state.js';
import { DEFAULT_MODEL_ROUTING } from '../src/model-routing.js';
import { DISPATCH_RECEIPT, type DispatchReceipt } from '../src/dispatch-receipts.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Session, SessionId, pluginRecordOf } from '@deepseek-ai/dsh-session';
import { createSystemMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { createProviderPolicyController, type PolicyRuntime } from '../src/provider-policy.js';
import { createRouteEventJournal, RouteReceiptError } from '../src/route-events.js';
import type { PolicyRouteEvent } from '../src/route-events-contract.js';

const primary = { provider: 'openai-codex', model: 'gpt-6.1-sol' };
const backup = { provider: 'example-alt-relay', model: 'k3.1-pro' };
const runtime: PolicyRuntime = {
  listProviders: () => [primary, backup].map(route => ({ id: route.provider, name: route.provider })),
  listModels: async provider => [primary, backup].filter(route => route.provider === provider).map(route => ({ id: route.model, name: route.model })),
  resolveModelInfo: async () => ({}), stream: () => { throw new Error('Unexpected nested dispatch'); },
};
async function* emit(...items: StreamChunk[]) { yield* items; }
const notices = (session: Session) => session.deriveMessages().filter(message => message.role === 'user' && message.source.kind === 'vsp-fallback');

for (const cancel of [false, true]) test(`fallback execution evidence (queue cancellation: ${cancel})`, async () => {
  const session = Session.create(SessionId('handoff'));
  const system = createSystemMessage('fixed persona and tool policy');
  session.append('system/message', { turn: 1, step: 1, message: system }, { surfaceOp: 'append' });
  const journal = createRouteEventJournal({ flush: async () => true });
  const routing = structuredClone(DEFAULT_MODEL_ROUTING);
  routing.sources[backup.provider] = { id: backup.provider, name: 'Example Relay', kind: 'relay', enabled: true, accounts: [] };
  routing.models[backup.model]!.implementations[backup.provider] = backup;
  const routeState = createRouteExecutionState(() => routing, () => {});
  const controller = createProviderPolicyController(runtime, { ...journal,
    config: { gpt: { other: [backup] }, retry: { maxRetries: 1 }, capacityPools: [{ id: 'backup', providers: [backup.provider], maxConcurrent: 1 }] },
    async onRoute(route, agent) { await journal.onRoute(route, agent); if (route.kind !== 'retry' && route.kind !== 'stop') routeState.plan(agent.session, route, undefined, null); },
    onExecution(receipt) { routeState.observe(session, receipt); }, sleep: async () => {},
  });
  const abort = new AbortController();
  const event = { agent: { session }, turn: 1, step: 1, signal: abort.signal };
  const seen: string[] = [];
  function dispatch(request: GenerateOptions, ...chunks: StreamChunk[]) {
    return controller.stream(request, () => {
      seen.push(request.provider);
      controller.reportDispatch?.(request, { kind: 'transport' });
      return emit(...chunks);
    });
  }
  const failure = { code: 'QUOTA_EXHAUSTED', message: 'api_key=secret-provider-key' };
  const req = (route: typeof primary): GenerateOptions => ({ ...route, messages: session.deriveMessages(), sessionId: session.id, signal: abort.signal });
  const drain = async (stream: AsyncIterable<StreamChunk>) => { for await (const _ of stream) {} };
  const original = await controller.request(event, async () => primary);
  await drain(dispatch(req(original), { type: 'finish', reason: { kind: 'error', failure } }));
  assert.deepEqual(await controller.requestError({ ...event, provider: primary.provider, failure }, async () => undefined), { kind: 'retry' });
  const selected = await controller.request(event, async () => primary);
  assert.deepEqual(selected, backup);
  assert.equal(notices(session).length, 0);
  assert.equal(routeState.current(session), undefined);
  const output: StreamChunk = { type: 'text-delta', index: 0, text: 'accepted' };
  if (cancel) {
    let release!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
    const occupy = drain(controller.stream({ ...backup, messages: [] }, async function* () { started(); await held; }));
    await entered;
    try {
      const queued = drain(dispatch(req(selected), output));
      void queued.catch(() => {});
      const limit = Date.now() + 2000;
      while (!controller.capacity().some(pool => pool.queued === 1)) { assert.ok(Date.now() < limit); await new Promise(resolve => setImmediate(resolve)); }
      assert.equal(routeState.current(session), undefined);
      abort.abort(new Error('cancelled while queued'));
      await assert.rejects(queued, /cancelled while queued/);
    } finally { release(); await occupy; }
    assert.deepEqual(seen, [primary.provider]);
    assert.equal(notices(session).length, 0);
    const ledger = session.ownEvents().map(pluginRecordOf).filter(row => row?.type === DISPATCH_RECEIPT).map(row => row!.data as DispatchReceipt).filter(row => row.route.provider === backup.provider);
    assert.deepEqual(ledger.map(row => row.phase), ['planned', 'queued', 'terminal']);
    assert.ok(ledger.every(row => !row.dispatched));
  } else {
    const iter = dispatch(req(selected), output, { type: 'finish', reason: { kind: 'stop' } })[Symbol.asyncIterator]();
    await iter.next();
    assert.equal(routeState.current(session)?.provider, backup.provider);
    const [notice] = notices(session);
    assert.equal(notices(session).length, 1);
    assert.ok(notice?.role === 'user');
    assert.deepEqual(notice.attributionV1, { senderKind: 'system', relation: 'system', recipientSessionId: session.id, displayName: '来源调度', category: 'notice' });
    assert.deepEqual(notice.content[0], { type: 'text', text: '〔系统｜来源调度｜通知〕\n' });
    assert.doesNotMatch(JSON.stringify(notice), /secret-provider-key/);
    await iter.next(); await iter.next();
    assert.deepEqual(session.deriveMessages().filter(message => message.role === 'system'), [system]);
    assert.equal(notices(Session.create(session.id, session.snapshotEvents())).length, 1);
  }
  assert.equal(routeState.current(session), undefined);
  controller.clear();
});

test('CPA account selection and sticky account changes do not impersonate model substitution', async () => {
  const session = Session.create(SessionId('same-cpa-model'));
  const journal = createRouteEventJournal({ flush: async () => true });
  const requested = { provider: 'anthropic', model: 'claude-opus-5-5' };
  const actual = { provider: 'anthropic', model: 'cpa2/claude-opus-5-5' };
  for (const kind of ['account-switch', 'sticky'] as const) {
    await journal.onRoute({ version: 1, sessionId: session.id, requested, previous: requested, actual,
      kind, reasonCode: 'CPA_UNAVAILABLE', at: 1, turn: 1, step: 1, attempt: 1 }, { session });
  }
  assert.equal(notices(session).length, 0);
});

test('a failed planning durability barrier stops admission without a takeover notice', async () => {
  const session = Session.create(SessionId('notice-barrier'));
  let calls = 0;
  const journal = createRouteEventJournal({ flush: async () => ++calls !== 1 });
  const receipt: PolicyRouteEvent = { version: 1, sessionId: session.id, requested: primary, previous: primary, actual: backup,
    at: 1, turn: 1, step: 1, attempt: 1, reasonCode: 'QUOTA_EXHAUSTED', kind: 'model-fallback' };
  await assert.rejects(journal.onRoute(receipt, { session }), RouteReceiptError);
  assert.equal(notices(session).length, 0);
  await journal.onRoute(receipt, { session });
  assert.equal(notices(session).length, 0);
});
