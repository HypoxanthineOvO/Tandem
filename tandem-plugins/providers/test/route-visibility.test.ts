import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session';
import { appendDispatchReceipt, type DispatchReceipt } from '../src/dispatch-receipts.js';
import { registerRouteVisibilityFollow } from '../src/route-visibility-follow.js';
import { createRouteVisibilityReader, parseVisibilityRequest, summarizeRouteVisibility } from '../src/route-visibility.js';
import { ROUTE_EVENT_TYPE } from '../src/route-events-contract.js';

test('visibility separates selected next model from a prepared native request', () => {
  const result = summarizeRouteVisibility('child', {
    header: { config: { provider: 'devin', model: 'gemini' } },
    projections: { values: { modelSelection: {
      next: { provider: 'openai-codex', model: 'gpt-6.1-sol' },
      lastUsed: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'medium' },
    } } }, events: [{ type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'medium' } } } }],
  });
  assert.equal(result.prepared?.account, 'cpa2');
  assert.equal(result.configured?.provider, 'openai-codex');
  assert.equal(result.actual, undefined);
});
test('a child with a configured default and no request has no fabricated actual model', () => {
  const result = summarizeRouteVisibility('child', { header: { config: { provider: 'devin', model: 'gemini' } }, events: [] });
  assert.equal(result.actual, undefined);
  assert.equal(result.configured?.provider, 'devin');
});
test('parent receipts retain child identity without changing the parent actual model', () => {
  const receipt = { version: 1, sessionId: 'child', requested: { provider: 'devin', model: 'gemini' },
    previous: { provider: 'devin', model: 'gemini' }, actual: { provider: 'kimi-coding', model: 'k3.1-pro' },
    reasonCode: 'PROVIDER_FAILURE', at: 1000, turn: 1, step: 1, attempt: 1 };
  const result = summarizeRouteVisibility('parent', { header: {},
    projections: { values: { modelSelection: { lastUsed: { provider: 'openai-codex', model: 'gpt' } } } },
    events: [{ type: ROUTE_EVENT_TYPE, data: receipt }],
  });
  assert.equal(result.actual, undefined);
  assert.equal(result.history[0].sessionId, 'child');
});
test('request outcomes and matching tool results yield useful summaries without raw arguments', () => {
  const result = summarizeRouteVisibility('child', { header: {}, events: [
    { type: 'user/message', data: { content: [{ type: 'text', text: '检查视频输出并生成字幕' }] } },
    { type: 'assistant/attempt', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'text', text: '已找到字幕轨道，正在检查音画同步。' }] } } },
    { type: 'tool/call', time: 1000, data: { callId: 't1', name: 'bash', arguments: '{"command":"private argument"}' } },
    { type: 'tool/result', data: { message: { toolCallId: 't1', isError: false, content: 'private output' } } },
  ] });
  assert.equal(result.task, '检查视频输出并生成字幕');
  assert.match(result.lastUpdate!, /字幕轨道/);
  assert.equal(result.requestCount, 2);
  assert.equal(result.lastTool?.status, 'completed');
  assert.doesNotMatch(JSON.stringify(result), /private argument|private output/);
});
test('unchanged native cursors avoid materializing histories and every lease is disposed', async () => {
  let materialized = 0, disposed = 0;
  const read = createRouteVisibilityReader({ observeSession: async () => ({
    cursor: 4, header: {}, get events() { materialized++; return []; },
    [Symbol.dispose]() { disposed++; },
  }) });
  await read({ sessionIds: ['child'] }); await read({ sessionIds: ['child'] });
  assert.equal(materialized, 1); assert.equal(disposed, 2);
});
test('unreadable child cannot retain a stale actual provider while other cards remain available', async () => {
  const read = createRouteVisibilityReader({ observeSession: async id => {
    if (id === 'missing') throw new Error('private path or backend message');
    return { cursor: 0, header: {}, events: [], [Symbol.dispose]() {} };
  } });
  const result = await read({ sessionIds: ['child', 'missing'] });
  assert.equal(result.sessions[1].unavailable, true);
  assert.equal(result.sessions[1].actual, undefined);
  assert.equal(result.sessions[0].unavailable, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private path/);
});
test('visibility validates batch size and identities before accessing the corpus', () => {
  assert.deepEqual(parseVisibilityRequest({ sessionIds: ['child', 'child', 'parent'] }), ['child', 'parent']);
  for (const input of [{ sessionIds: ['../escape'] }, { sessionIds: [] }, { sessionIds: Array(65).fill('child') }, { sessionIds: ['child'], provider: 'unexpected' }]) {
    assert.throws(() => parseVisibilityRequest(input), /routeVisibilityInvalidInput/);
  }
});
test('terminal errors and cancellation stay distinct from idle or completed work', () => {
  for (const kind of ['error', 'aborted', 'completed', 'blocked', 'interrupted', 'max-tokens', 'forked'] as const) {
    const value = summarizeRouteVisibility('child', { header: {}, events: [
      { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { reason: { kind } } },
    ] });
    assert.equal(value.status, kind === 'aborted' ? 'cancelled' : kind === 'forked' ? 'interrupted' : kind);
  }
});
test('forked child does not inherit parent model, workload, task, or progress as its own', () => {
  const parent = { provider: 'devin', model: 'gemini-4-argon' };
  const value = summarizeRouteVisibility('child', {
    header: { origin: 'subagent' }, inheritedEventCount: 3,
    projections: { values: { modelSelection: { lastUsed: parent, next: parent } } },
    events: [
      { type: 'user/message', data: { content: 'parent task' } },
      { type: 'request/header', data: { header: { config: parent } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'parent progress' }] } } },
      { type: 'subagent/descriptor', data: { agentProvider: 'openai-codex', agentModel: 'gpt-6.1-sol' } },
      { type: 'user/message', data: { content: 'child task' } },
    ],
  });
  assert.equal(value.actual, undefined);
  assert.equal(value.configured?.provider, 'openai-codex');
  assert.equal(value.requestCount, 0);
  assert.equal(value.task, 'child task');
  assert.equal(value.lastUpdate, undefined);
});

test('role comes from the explicit own spawn preset, not its task wording or current projection', () => {
  const value = summarizeRouteVisibility('child', {
    header: { agentPreset: 'parent-preset' },
    projections: { values: { agentPreset: 'later-fork-preset' } },
    events: [
      { type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } },
      { type: 'subagent/descriptor', data: { label: 'Implement parser', persona: 'You are a coder' } },
      { type: 'agent-preset/selected', data: { agentPreset: 'later-fork-preset' } },
    ],
  });
  assert.deepEqual(value.role, { id: 'reviewer', label: 'Reviewer', source: 'agent-preset/selected' });
});
test('inherited presets, default headers, personas and late fork selections cannot invent a child role', () => {
  const inherited = [
    { type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } },
    { type: 'subagent/descriptor', data: { label: 'Review parent' } },
  ];
  for (const ownEvents of [
    [{ type: 'subagent/descriptor', data: { label: 'Review test design', persona: 'You are a reviewer' } }],
    [{ type: 'subagent/descriptor', data: {} }, { type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } }],
    [{ type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } }],
  ]) {
    const value = summarizeRouteVisibility('child', {
      header: { origin: 'subagent', agentPreset: 'reviewer' },
      projections: { values: { agentPreset: 'reviewer' } }, inheritedEventCount: inherited.length,
      events: [...inherited, ...ownEvents],
    });
    assert.equal(value.role, undefined);
  }
});
test('independently selected fork role uses only its own durable selection and preserves custom names', () => {
  const value = summarizeRouteVisibility('child', {
    header: {}, inheritedEventCount: 2,
    events: [
      { type: 'agent-preset/selected', data: { agentPreset: 'parent-reviewer' } },
      { type: 'subagent/descriptor', data: {} },
      { type: 'agent-preset/selected', data: { agentPreset: 'initial' } },
      { type: 'agent-preset/selected', data: { agentPreset: 'video-specialist' } },
      { type: 'subagent/descriptor', data: {} },
    ],
  });
  assert.deepEqual(value.role, { id: 'video-specialist', label: 'video-specialist', source: 'agent-preset/selected' });
});
test('invalid role identifiers are omitted and a failed selection cannot reuse an earlier role', () => {
  for (const agentPreset of [null, 42, '', ' reviewer ', 'reviewer\nprivate', 'x'.repeat(129)]) {
    const value = summarizeRouteVisibility('child', { header: {}, events: [
      { type: 'agent-preset/selected', data: { agentPreset: 'reviewer' } },
      { type: 'agent-preset/selected', data: { agentPreset } },
      { type: 'subagent/descriptor', data: {} },
    ] });
    assert.equal(value.role, undefined);
  }
});


test('revision hits skip observation; append, replacement, live promotion and deletion invalidate facts', async () => {
  let source: unknown = Symbol('disk'), revision = 'r1', provider = 'first', observations = 0, disposed = 0;
  let exists = true;
  const read = createRouteVisibilityReader({ observeSession: async () => {
    observations++;
    if (!exists) throw new Error('deleted');
    return { cursor: 1, source: 'persisted', revision, header: { config: { provider, model: 'model' } }, events: [], [Symbol.dispose]() { disposed++; } };
  } }, async () => exists ? { source, revision } : undefined);
  const request = { sessionIds: ['child'] };
  assert.equal((await read(request)).sessions[0].configured?.provider, 'first');
  await read(request); assert.equal(observations, 1);
  revision = 'r2'; provider = 'appended';
  assert.equal((await read(request)).sessions[0].configured?.provider, 'appended');
  source = Symbol('replaced persistence'); provider = 'replaced';
  assert.equal((await read(request)).sessions[0].configured?.provider, 'replaced');
  source = {}; provider = 'live';
  assert.equal((await read(request)).sessions[0].configured?.provider, 'live');
  exists = false;
  assert.equal((await read(request)).sessions[0].unavailable, true);
  assert.equal(disposed, 4);
});

test('visibility cache retains 1024 revision-checked facts, requests only modelSelection projection, and honors cached-hit cancellation', async () => {
  let observed = 0;
  const seenOptions: Array<Record<string, unknown>> = [];
  const read = createRouteVisibilityReader({ observeSession: async (_id, options) => {
    observed++;
    seenOptions.push({ ...options });
    return { cursor: 0, header: {}, events: [], [Symbol.dispose]() {} };
  } }, async () => ({ source: 'disk', revision: 1 }));
  for (let i = 0; i < 1025; i++) await read({ sessionIds: [`child-${i}`] });
  assert.deepEqual(seenOptions[0]?.projectionKeys, ['modelSelection']);
  assert.equal(seenOptions[0]?.projectionMode, undefined);
  await read({ sessionIds: ['child-1024'] }); assert.equal(observed, 1025);
  await read({ sessionIds: ['child-0'] }); assert.equal(observed, 1026);
  const abort = new AbortController(); abort.abort(new Error('cancelled'));
  await assert.rejects(read({ sessionIds: ['child-0'] }, abort.signal), /cancelled/);
});


test('follow publishes one committed dispatch, rechecks revoked ancestry and rebuilds a reconnected baseline', async () => {
  const ctx = new Context();
  const store = await ctx.plugin(SessionStore);
  const sessions = ctx.sessions;
  const root = sessions.prepare(SessionId('root'));
  const detachRoot = sessions.enter(root);
  await sessions.announce(root);
  const child = sessions.prepare(SessionId('child'), { meta: { origin: 'subagent', parentSession: root.id } });
  const detachChild = sessions.enter(child);
  await sessions.announce(child);
  const other = sessions.prepare(SessionId('other'));
  const detachOther = sessions.enter(other);
  await sessions.announce(other);
  const read = async (session: Session) => summarizeRouteVisibility(session.id, { header: session.header, events: session.ownEvents() });
  const reads: string[] = [];
  type Adapter = { authorize(scope: string, signal: AbortSignal): Promise<boolean>; read(scope: string, signal: AbortSignal): Promise<{ state: { sessions: ReturnType<typeof summarizeRouteVisibility>[]; truncated: boolean; count: number } }>; observe(scope: string, callback: () => void): () => void };
  let accept!: (adapter: Adapter) => void;
  const ready = new Promise<Adapter>(resolve => { accept = resolve; });
  const disposeRegistry = ctx.reflect.provide('hostState', { register(adapter: Adapter) { accept(adapter); return () => {}; } });
  const plugin = await ctx.plugin({ inject: ['sessions'], apply(scope) {
    registerRouteVisibilityFollow(scope, async ({ sessionIds: [id] }) => {
      reads.push(id);
      return { sessions: [await read(sessions.get(SessionId(id))!)] };
    });
  } });
  try {
    const adapter = await ready;
    const signal = new AbortController().signal;
    assert.equal(await adapter.authorize(root.id, signal), true);
    let updates = 0;
    let stop = adapter.observe(root.id, () => { updates++; });
    assert.deepEqual((await adapter.read(root.id, signal)).state, { sessions: [], count: 0, truncated: false });
    const receipt: DispatchReceipt = { version: 1, sessionId: child.id, logicalRequestId: 'request', attemptId: 'attempt', route: { provider: 'fixture', model: 'sent' }, at: 1, phase: 'dispatch', dispatched: true, evidence: 'transport' };
    assert.equal(updates, 0);
    appendDispatchReceipt(other, { ...receipt, sessionId: other.id });
    assert.equal(updates, 0);
    appendDispatchReceipt(child, receipt);
    assert.equal(updates, 1);
    const visible = (await adapter.read(root.id, signal)).state;
    assert.equal(visible.sessions[0]?.dispatched?.model, 'sent');
    assert.equal(visible.sessions[0]?.actual, undefined);
    assert.deepEqual(reads, ['child']);
    stop();
    stop = adapter.observe(root.id, () => { updates++; });
    assert.deepEqual((await adapter.read(root.id, signal)).state, visible);
    assert.deepEqual(reads, ['child']);
    detachRoot();
    assert.equal(updates, 2);
    assert.equal(await adapter.authorize(root.id, signal), false);
    stop();
  } finally {
    await plugin.dispose();
    detachOther(); detachChild(); detachRoot();
    disposeRegistry();
    await store.dispose();
  }
});
