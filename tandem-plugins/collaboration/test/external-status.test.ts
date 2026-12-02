/** Parent-log external projection and mechanical health; no external model/process calls. */
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { externalNode, externalInspection } from '../src/external-status.ts'
import { classifyInspection } from '../src/inspection-fold.ts'
import { snapshotText } from '../src/snapshot.ts'
import type { ObservedEvent } from '../src/util.ts'
const row = { id: 'external-child', parentId: 'parent', label: 'External task' }
const limits = { executorQuietMs: 900000, managerQuietMs: 1800000, streamSilentMs: 600000, retryContinuousMs: 1800000, recoveringMs: 0 }
function event(status: unknown, extra: Record<string, unknown> = {}): ObservedEvent {
  return { type: 'plugin:vsp/external-task', time: 1000, data: { childId: row.id, provider: 'codex-acp', model: 'flash', effort: 'low', name: row.label, role: 'executor', at: 1000, status, ...extra } }
}
for (const [status, state] of [['running','running'],['completed','done'],['error','error'],['aborted','cancelled'],['cancelled','cancelled']] as const) test(`external ${status} projects ${state} without a local Session`, () => {
  const node = externalNode(row, [event(status)], 'parent')
  assert.equal(node.state, state)
  assert.deepEqual(node.backend, { kind: 'external', agent: 'codex-acp' })
  assert.equal(node.capabilities.open, false); assert.equal(node.capabilities.send, false)
  assert.equal(node.runtime?.actual, undefined)
  const health = classifyInspection(externalInspection(node), 'worker', 1001, limits)
  assert.equal(health?.state, status === 'running' ? 'working' : undefined)
})
test('cleanup failure overrides completed; remains visible and inspected even though terminal', () => {
  const node = externalNode(row, [event('completed', { cleanup: { status: 'failed', quiescence: 'unverified' } })], 'parent')
  assert.equal(node.state, 'error'); assert.match(node.stateDetail!, /清理失败.*未核验/)
  assert.deepEqual(node.external?.cleanup, { status: 'failed', quiescence: 'unverified' })
  assert.equal(classifyInspection(externalInspection(node), 'worker', 1001, limits)?.state, 'abnormal')
})
test('missing, unavailable and invalid newer status are unknown, never idle or an older completed receipt', () => {
  for (const events of [undefined, [], [event('completed'), event('unrecognized')], [event(undefined)]]) {
    const node = externalNode(row, events, 'parent')
    assert.equal(node.state, 'unknown'); assert.match(node.stateDetail!, /外部状态未知/)
    assert.equal(node.capabilities.interrupt, false)
    assert.equal(classifyInspection(externalInspection(node), 'worker', 1001, limits)?.state, 'abnormal')
  }
})
test('external running with activity telemetry alerts at the activity deadline, without invented native frames', () => {
  const evidence = externalInspection(externalNode(row, [event('running', { lastActivityAt: 1000, updateCounts: { tool_call: 1 } })], 'parent'))
  assert.equal(evidence.requestSince, undefined); assert.equal(evidence.lastOutput, undefined)
  assert.equal(classifyInspection(evidence, 'worker', 900999, limits)?.state, 'working')
  assert.equal(classifyInspection(evidence, 'worker', 901000, limits)?.state, 'abnormal')
})
test('recent backend activity prevents an alarm; legacy running receipts explicitly lack telemetry and never age-alert', () => {
  const fresh = event('running', { at: 901000, lastActivityAt: 901000, updateCounts: { agent_message_chunk: 99 } }); fresh.time = 901000
  assert.equal(classifyInspection(externalInspection(externalNode(row, [fresh], 'parent')), 'worker', 901001, limits)?.state, 'working')
  const legacy = externalNode(row, [event('running')], 'parent')
  assert.match(legacy.stateDetail!, /活动遥测不可用/)
  assert.equal(classifyInspection(externalInspection(legacy), 'worker', 999999999, limits)?.state, 'working')
})
test('receipt belongs only to the matching child; actual requires independent source and timestamp', () => {
  const configured = { model: 'flash', effort: 'low', source: 'acp-config-options', confirmedAt: '2026-11-15T00:00:00Z' }
  const node = externalNode(row, [event('running', { childId: 'other' }), event('completed', { modelReceipt: { configured, actual: { model: 'unverified' } } })], 'parent')
  assert.equal(node.runtime?.configured?.model, 'flash'); assert.equal(node.runtime?.actual, undefined)
  assert.equal(node.external?.actualVerified, false)
  assert.equal(snapshotText({ rootId: 'parent', currentSessionId: 'parent', nodes: { [row.id]: node }, questions: [], source: 'host', revision: 1, at: 1001 }),
    'external-child | parent=parent | External task (executor) | done | execution=idle; last-run=completed | delivery=delivered | acceptance=pending | external=codex-acp; status=completed | configured=codex-acp/flash low | actual=未核验')
  const verified = externalNode(row, [event('completed', { modelReceipt: { actual: { model: 'actual', source: 'request', observedAt: '2026-11-15T00:00:00Z' } } })], 'parent')
  assert.equal(verified.runtime?.actual?.model, 'actual')
})

test('running and failed continuation retain configured evidence while clearing prior actual and activity', () => {
  const configured = { model: 'flash', source: 'acp-config-options', confirmedAt: 'now' };
  const first = event('completed', { role: 'reviewer', lastActivityAt: 1000, updateCounts: { tool: 99 }, modelReceipt: { readonly: 'instruction-only', sandbox: 'not-guaranteed', configured, actual: { model: 'old', source: 'request', observedAt: 'now' } } });
  const descriptor = { childId: row.id, provider: 'codex-acp', selection: { model: 'flash' }, remoteSessionId: 'remote', continuation: {} };
  const running = { type: 'plugin:subagent/external-turn', time: 2000, data: { descriptor, at: 2000, status: 'running' } };
  for (const events of [[first, running], [first, running, { ...running, time: 3000, data: { ...running.data, at: 3000, status: 'error' } }]]) {
    const node = externalNode(row, events, 'parent');
    assert.equal(node.runtime?.configured?.model, 'flash'); assert.equal(node.runtime?.actual, undefined);
    assert.equal(node.external?.lastActivityAt, undefined); assert.equal(node.external?.updateCounts, undefined);
    assert.equal(node.external?.readonly, 'instruction-only'); assert.equal(node.external?.sandbox, 'not-guaranteed');
  }
});

test('offline pre-process running is pending reconciliation, not waiting or alarming, and cannot send', () => {
  const node = externalNode(row, [event('running', { remoteSessionId: 'remote', continuation: {}, lastActivityAt: 1000, updateCounts: { tool: 1 } })], 'parent', { rootOnline: false, processStartedAt: 2000 });
  assert.equal(node.state, 'unknown'); assert.equal(node.external?.pendingReconciliation, true);
  assert.match(node.stateDetail!, /可能已中断，待根会话打开后对账/);
  assert.equal(node.capabilities.send, false); assert.equal(node.capabilities.interrupt, false);
  assert.equal(externalInspection(node).responsible, false);
  assert.equal(classifyInspection(externalInspection(node), 'worker', 999999999, limits), undefined);
  const current = externalNode(row, [event('running', { at: 3000 })], 'parent', { rootOnline: false, processStartedAt: 2000 });
  assert.equal(current.state, 'running'); assert.equal(current.external?.pendingReconciliation, undefined);
});

test('external status formats structured English copy without leaking Chinese strings', () => {
  const unknown = externalNode(row, [event('unrecognized')], 'parent', { locale: 'en' });
  assert.equal(unknown.stateDetail, 'External status unknown / not loaded');
  assert.equal(unknown.lastAction?.text, 'External status unknown / not loaded');

  const pending = externalNode(row, [event('running', { remoteSessionId: 'remote', continuation: {} })], 'parent', { rootOnline: false, processStartedAt: 2000, locale: 'en' });
  assert.equal(pending.stateDetail, 'Possibly interrupted; awaiting reconciliation on root open');

  const legacy = externalNode(row, [event('running')], 'parent', { locale: 'en' });
  assert.equal(legacy.stateDetail, 'Running; activity telemetry unavailable');

  const denied = externalNode(row, [event('completed', { modelReceipt: { permissionDenied: { count: 2, kinds: ['edit', 'execute'], policy: 'read-only' } } })], 'parent', { locale: 'en' });
  assert.equal(denied.stateDetail, 'Permission denied (2×; edit/execute; policy read-only); task incomplete');
});

test('permission denial is visible in structured and model-facing collaboration snapshots, never normal success', () => {
  const permissionDenied = { count: 2, kinds: ['edit', 'execute'], policy: 'read-only' };
  const first = event('completed', { modelReceipt: { sandbox: 'not-guaranteed', permissionDenied } });
  const node = externalNode(row, [first], 'parent');
  assert.equal(node.state, 'error'); assert.deepEqual(node.external?.permissionDenied, permissionDenied);
  assert.equal(node.external?.sandbox, 'not-guaranteed'); assert.equal(node.external?.readonly, undefined);
  assert.match(snapshotText({ rootId: 'parent', currentSessionId: 'parent', nodes: { [row.id]: node }, questions: [], source: 'host', revision: 1, at: 1001 }), /权限被拒绝（2 次；edit\/execute；策略 read-only）；未完成任务/);
  const running = { type: 'plugin:subagent/external-turn', time: 2000, data: { descriptor: { childId: row.id, provider: 'codex-acp', readonlyTask: false }, at: 2000, status: 'running' } };
  const next = externalNode(row, [first, running], 'parent');
  assert.equal(next.state, 'running'); assert.equal(next.external?.permissionDenied, undefined);
});

// Package-local copy of local-plugins/external-readonly-cases.json; keep it in sync with VSP.
interface ReadonlyCase { name: string; readonlyTask?: boolean; policy?: boolean; role?: string; state?: string; marked?: boolean; expected: boolean }
const readonlyCases: ReadonlyCase[] = JSON.parse(readFileSync(new URL('./fixtures/external-readonly-cases.json', import.meta.url), 'utf8'));
for (const c of readonlyCases) test(`collaboration task readonly projection: ${c.name}`, () => {
  const modelReceipt = { sandbox: 'not-guaranteed', ...(c.marked === false ? {} : { readonly: 'instruction-only' }) };
  const descriptor = { childId: row.id, provider: 'codex-acp', cwd: '/tmp', selection: { model: 'flash' },
    ...(c.readonlyTask === undefined ? {} : { readonlyTask: c.readonlyTask }),
    continuation: { state: c.state ?? JSON.stringify(c.policy === undefined ? {} : { readonlyTask: c.policy }) } };
  const events: ObservedEvent[] = [event('completed', { role: c.role, modelReceipt }),
    { type: 'plugin:subagent/external-turn', time: 2000, data: { descriptor, at: 2000, status: 'completed', result: { modelReceipt } } }];
  const historical = structuredClone(events);
  for (const running of [false, true]) {
    if (running) {
      const { readonlyTask: _readonlyTask, continuation: _continuation, ...sparse } = descriptor;
      events.push({ type: 'plugin:subagent/external-turn', time: 3000, data: { descriptor: sparse, at: 3000, status: 'running' } });
      events.push({ type: 'plugin:subagent/external-turn', time: 4000, data: { descriptor: { ...descriptor, childId: 'foreign', readonlyTask: !c.expected }, at: 4000, status: 'running' } });
    }
    const node = externalNode(row, events, 'parent');
    assert.equal(node.external?.readonly, c.expected ? 'instruction-only' : undefined);
    assert.equal(node.external?.sandbox, 'not-guaranteed');
    assert.equal(node.state, running ? 'running' : 'done');
    const snapshot = { rootId: 'parent', currentSessionId: 'parent', nodes: { [row.id]: node }, questions: [], source: 'host', revision: 1, at: 4001 };
    assert.equal(JSON.stringify(snapshot).includes('\"readonly\":\"instruction-only\"'), c.expected);
  }
  assert.deepEqual(events.slice(0, historical.length), historical);
});
