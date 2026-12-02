import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectAgentRuntime, RUNTIME_OUTPUT_LIMIT, type RuntimeDependencies } from '../src/agent-runtime.js';
import { defineAgentRuntimeTool } from '../src/agent-runtime-tool.js';
import { createRouteVisibilityReader } from '../src/route-visibility.js';
import type { PolicyRouteEvent } from '../src/route-events-contract.js';
import type { RouteVisibility } from '../src/route-visibility-contract.js';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';

const actual = { provider: 'anthropic', model: 'cpa1/claude-opus-5-5', account: 'cpa1', reasoningEffort: 'high' };
function receipt(id: string, reason: PolicyRouteEvent['reasonCode'] = 'PROVIDER_FAILURE'): PolicyRouteEvent {
  return { version: 1, sessionId: id, requested: actual, previous: actual, actual,
    reasonCode: reason, at: 123456, turn: 1, step: 2, attempt: 1 };
}
function fixture() {
  const calls: string[][] = [];
  const rows = new Map<string, RouteVisibility>(['root', 'child', 'nested'].map(sessionId => [sessionId, { sessionId, actual, history: [], status: 'completed' }]));
  const deps: RuntimeDependencies = {
    listDescendants: async id => { assert.equal(id, 'root'); return [
      { kind: 'child', id: 'child', parentId: 'root', depth: 1, label: 'Inspect code' },
      { kind: 'child', id: 'nested', parentId: 'child', depth: 2, label: 'Check parser' },
    ]; },
    readVisibility: async ({ sessionIds }) => { calls.push(sessionIds); return { sessions: sessionIds.flatMap(id => rows.get(id) ?? []) }; },
    now: () => 1000,
  };
  return { deps, calls, rows };
}
test('default runtime includes self and nested descendants with real direct-parent identities', async () => {
  const f = fixture();
  const result = await inspectAgentRuntime(f.deps, 'root', {});
  assert.deepEqual(result.sessions.map(row => row.sessionId), ['root', 'child', 'nested']);
  assert.equal(result.sessions[2]!.parentId, 'child');
  assert.equal(result.sessions[2]!.depth, 2);
  assert.equal(result.total, 3);
  assert.equal(result.checkedAt, 1000);
  assert.deepEqual(f.calls, [['root', 'child', 'nested']]);
});
test('requested foreign and forged parent scopes are rejected before reading any runtime', async () => {
  const f = fixture();
  await assert.rejects(inspectAgentRuntime(f.deps, 'root', { session_ids: ['child', 'foreign'] }), /session-forbidden/);
  await assert.rejects(inspectAgentRuntime(f.deps, 'root', { parentId: 'foreign' }), /invalid-input/);
  await assert.rejects(inspectAgentRuntime(f.deps, undefined, {}), /session-required/);
  assert.deepEqual(f.calls, []);
});
test('explicit local IDs use parent headers and leave unresolved IDs to the external catalog', async () => {
  const f = fixture();
  const seen: string[] = [];
  f.deps.readHeader = async id => {
    seen.push(id);
    if (id === 'nested') return { id, origin: 'subagent', parentSession: 'child' };
    if (id === 'child') return { id, origin: 'subagent', parentSession: 'root' };
    if (id === 'foreign') return { id, parentSession: 'root' };
    if (id === 'cycle') return { id, origin: 'subagent', parentSession: 'cycle' };
    return undefined;
  };
  let walks = 0;
  f.deps.listDescendants = async () => {
    walks++;
    return [{ kind: 'child', id: 'acp:child', parentId: 'child', depth: 2, mode: 'external' }];
  };
  const result = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['nested'] });
  assert.deepEqual(seen, ['nested', 'child']);
  assert.deepEqual(f.calls, [['nested']]);
  assert.equal(walks, 0);
  assert.equal(result.sessions[0]!.parentId, 'child');
  assert.equal(result.sessions[0]!.depth, 2);
  for (const id of ['foreign', 'cycle']) {
    await assert.rejects(inspectAgentRuntime(f.deps, 'root', { session_ids: [id] }), /session-forbidden/);
  }
  assert.equal(walks, 0);
  f.deps.readExternal = async parentIds => {
    assert.deepEqual(parentIds, ['child']);
    return { descendants: [{ kind: 'child', id: 'acp:child', parentId: 'child', depth: 2, mode: 'external' }],
      sessions: [{ sessionId: 'acp:child', history: [], actual }] };
  };
  const mixed = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['child', 'acp:child'] });
  assert.equal(walks, 1);
  assert.deepEqual(mixed.sessions.map(row => row.sessionId), ['child', 'acp:child']);
  assert.deepEqual(mixed.sessions[1]!.actual, actual);
});
test('configured is never promoted to actual and fallback receipts cannot leak between generations', async () => {
  const f = fixture();
  f.rows.set('root', { sessionId: 'root', history: [receipt('nested')] });
  f.rows.set('child', { sessionId: 'child', configured: actual, history: [] });
  f.rows.set('nested', { sessionId: 'nested', actual, role: { id: 'reviewer', label: 'reviewer', source: 'agent-preset/selected' },
    history: [receipt('root'), receipt('nested', 'POLICY_PRIMARY'), receipt('nested')], lastTool: { name: 'read', status: 'completed' }, lastUpdate: 'Parser verified' });
  const result = await inspectAgentRuntime(f.deps, 'root', {});
  assert.deepEqual(result.sessions[0]!.history, []);
  assert.equal(result.sessions[1]!.actual, undefined);
  assert.deepEqual(result.sessions[1]!.configured, actual);
  assert.equal(result.sessions[2]!.history?.length, 1);
  assert.equal(result.sessions[2]!.history?.[0]?.reasonCode, 'PROVIDER_FAILURE');
  assert.equal(result.sessions[2]!.history?.[0]?.at, 123456);
  assert.deepEqual(result.sessions[2]!.actual, actual);
  assert.equal(result.sessions[2]!.role?.id, 'reviewer');
});
test('failed reread cannot display a cached actual route or progress', async () => {
  const f = fixture();
  await inspectAgentRuntime(f.deps, 'root', {});
  f.deps.readVisibility = async () => { throw new Error('private path and token'); };
  const result = await inspectAgentRuntime(f.deps, 'root', {});
  for (const row of result.sessions) { assert.equal(row.unavailable, true); assert.equal(row.actual, undefined); assert.equal(row.lastUpdate, undefined); }
  assert.doesNotMatch(JSON.stringify(result), /private path|token/);
});
test('runtime preserves the initial assignment separately from configured and actual routes', async () => {
  const f = fixture();
  const assigned = { provider: 'openai-codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' };
  const configured = { provider: 'zai-coding-cn', model: 'glm-5.3' };
  f.rows.set('child', { sessionId: 'child', assigned, configured, actual, history: [] });
  const result = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['child'] });
  assert.deepEqual(result.sessions[0]!.assigned, assigned);
  assert.deepEqual(result.sessions[0]!.configured, configured);
  assert.deepEqual(result.sessions[0]!.actual, actual);
});
test('unreadable catalog branches fail closed even if a stale reader supplied an actual route', async () => {
  const f = fixture();
  f.deps.listDescendants = async () => [{ kind: 'diagnostic', id: 'child', parentId: 'root', depth: 1, reason: 'corrupt' }];
  const result = await inspectAgentRuntime(f.deps, 'root', {});
  assert.equal(result.sessions[1]!.unavailable, true);
  assert.equal(result.sessions[1]!.actual, undefined);
  assert.deepEqual(f.calls, [['root']]);
  const explicit = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['child'] });
  assert.equal(explicit.sessions[0]!.unavailable, true);
  assert.deepEqual(f.calls, [['root']], 'an explicit diagnostic ID must never reach the reader');
  f.deps.listDescendants = async () => { throw new Error('private failure'); };
  await assert.rejects(inspectAgentRuntime(f.deps, 'root', {}), /^Error: agent-runtime-scope-unavailable$/);
});
test('pagination controls session count and output size while retaining a continuation offset', async () => {
  const f = fixture();
  f.deps.listDescendants = async () => Array.from({ length: 30 }, (_, i) => ({ kind: 'child', id: `child-${i}`, parentId: 'root', depth: 1 }));
  f.deps.readVisibility = async ({ sessionIds }) => ({ sessions: sessionIds.map(sessionId => ({ sessionId, actual,
    history: [receipt(sessionId), receipt(sessionId), receipt(sessionId)], lastUpdate: 'x'.repeat(5000) })) });
  const first = await inspectAgentRuntime(f.deps, 'root', {});
  assert.equal(first.sessions.length, 8);
  assert.equal(first.nextOffset, 8);
  assert.equal(first.total, 31);
  const second = await inspectAgentRuntime(f.deps, 'root', { offset: first.nextOffset, limit: 16 });
  assert.equal(second.sessions[0]!.sessionId, 'child-7');
  assert.ok(JSON.stringify(second).length <= RUNTIME_OUTPUT_LIMIT);
  assert.ok(second.sessions.every(row => !row.history || row.history.length <= 2));
  assert.ok(second.sessions.every(row => row.historyCount === 3 && row.historyTruncated === true));
  for (const input of [{ limit: 17 }, { offset: -1 }, { session_ids: [] }, { session_ids: ['../x'] }]) await assert.rejects(inspectAgentRuntime(f.deps, 'root', input), /invalid-input/);
});
test('long route metadata activates the character budget without losing pagination progress', async () => {
  const f = fixture();
  const route = { provider: 'p'.repeat(128), model: 'm'.repeat(256), reasoningEffort: 'e'.repeat(64) };
  f.deps.listDescendants = async () => Array.from({ length: 20 }, (_, i) => ({ kind: 'child', id: `child-${i}`, parentId: 'root', depth: 1 }));
  f.deps.readVisibility = async ({ sessionIds }) => ({ sessions: sessionIds.map(sessionId => ({ sessionId, actual: route, configured: route,
    history: Array.from({ length: 2 }, () => ({ ...receipt(sessionId), requested: route, previous: route, actual: route })), lastUpdate: 'x'.repeat(280) })) });
  const page = await inspectAgentRuntime(f.deps, 'root', { limit: 16 });
  assert.ok(page.sessions.length > 0 && page.sessions.length < 16);
  assert.equal(page.nextOffset, page.sessions.length);
  assert.ok(JSON.stringify(page).length <= RUNTIME_OUTPUT_LIMIT);
});
test('an oversized first record becomes bounded unavailable and pagination advances past it', async () => {
  const f = fixture();
  f.rows.set('root', { sessionId: 'root', actual: { provider: 'invalid-source', model: 'x'.repeat(RUNTIME_OUTPUT_LIMIT + 1) }, history: [] });
  const first = await inspectAgentRuntime(f.deps, 'root', { limit: 1 });
  assert.deepEqual(first.sessions, [{ sessionId: 'root', depth: 0, unavailable: true, unavailableReason: 'output-limit' }]);
  assert.equal(first.nextOffset, 1);
  assert.ok(JSON.stringify(first).length <= RUNTIME_OUTPUT_LIMIT);
  const second = await inspectAgentRuntime(f.deps, 'root', { offset: first.nextOffset, limit: 1 });
  assert.equal(second.sessions[0]!.sessionId, 'child');
  assert.equal(second.nextOffset, 2);
});
test('cancellation stops before runtime reads and forwards the caller signal', async () => {
  const f = fixture(); const controller = new AbortController();
  f.deps.listDescendants = async (_id, signal) => { assert.equal(signal, controller.signal); controller.abort(); return []; };
  await assert.rejects(inspectAgentRuntime(f.deps, 'root', {}, controller.signal), { name: 'AbortError' });
  assert.deepEqual(f.calls, []);
});
test('tool permission root is native exec.agent.session.id, not an arbitrary agent id or argument', async () => {
  const f = fixture(); const tool = defineAgentRuntimeTool(f.deps);
  const value = await tool.execute({}, { agent: { id: 'foreign', session: { id: 'root' } }, signal: new AbortController().signal } as unknown as ToolRunContext);
  assert.equal(typeof value, 'string');
  assert.equal(JSON.parse(value as string).scope, 'root');
  assert.match(tool.description, /Configured parameters express intent/);
  assert.match(tool.description, /Report unverified when actual is absent/);
  assert.match(tool.description, /Empty history does not establish that no fallback occurred/);
});
test('native visibility reader reports failed children without retaining their prior actual route', async () => {
  const f = fixture(); let failed = false;
  f.deps.readVisibility = createRouteVisibilityReader({ observeSession: async id => {
    if (failed && id === 'child') throw new Error('gone');
    return { cursor: 1, header: {}, events: [{ type: 'request/header', data: { header: { config: actual } } }], [Symbol.dispose]() {} };
  } });
  const before = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['child'] }); assert.deepEqual(before.sessions[0]!.prepared, actual);
  failed = true;
  const after = await inspectAgentRuntime(f.deps, 'root', { session_ids: ['child'] }); assert.equal(after.sessions[0]!.unavailable, true); assert.equal(after.sessions[0]!.actual, undefined);
});


test('runtime announces the history suffix even when older noteworthy receipts omitted by it cannot be counted', async () => {
  const f = fixture();
  const readVisibility = createRouteVisibilityReader({ async observeSession() {
    return { cursor: 42, header: {}, events: [receipt('root'), ...Array.from({ length: 40 }, () => receipt('root', 'POLICY_PRIMARY'))]
      .map(data => ({ type: 'plugin:vsp/model-route', data })), [Symbol.dispose]() {} };
  } });
  const result = await inspectAgentRuntime({ ...f.deps, readVisibility }, 'root', { session_ids: ['root'], limit: 1 });
  assert.equal(result.sessions[0]?.historyCount, 0);
  assert.equal(result.sessions[0]?.historyTruncated, true);
  assert.deepEqual(result.sessions[0]?.historyWindow, { retained: 40, omitted: true });
});
