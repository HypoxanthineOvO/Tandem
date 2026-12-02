/** 0.2.8 subagent-state display regressions: ordinary turn ends are not task completion, unfinished tools stay active, ACP end_turn stays continuable. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { foldNode, summarizeChildWaits } from '../src/snapshot.ts'
import { classifyInspection, foldInspection, type InspectionEvidence } from '../src/inspection-fold.ts'
import { externalNode } from '../src/external-status.ts'
import { taskOutcomeFromLogs } from '../src/questions.ts'
import { ColdIndex } from '../src/perf.ts'
import type { ColdSummary } from '../src/perf.ts'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { ObservedEvent } from '../src/util.ts'
const limits = { executorQuietMs: 900000, managerQuietMs: 1800000, streamSilentMs: 600000, retryContinuousMs: 1800000, recoveringMs: 100 }
const event = (type: string, time: number, data: unknown = {}): ObservedEvent => ({ type, time, data })

test('activity formats the latest twelve visible entries and retains earlier token usage', () => {
  let oldBodyReads = 0
  const history = Array.from({ length: 80 }, (_, i) => event('assistant/message', i, {
    turn: i + 1, step: 1, usage: { inputTokens: 2, outputTokens: 3 },
    get message() { oldBodyReads++; return { text: 'earlier' } },
  }))
  const visible = Array.from({ length: 10 }, (_, i) => event('user/message', 100 + i, {
    source: { kind: 'user' }, text: `line ${i}`,
  }))
  const node = foldNode({
    header: { id: SessionId('activity'), version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false },
    events: [...history, ...visible, event('user/message', 110, { source: { kind: 'instructions' }, text: 'hidden' }),
      event('tool/call', 111, { name: 'read' }), event('assistant/message', 112, { message: { text: '   ' } }),
      event('assistant/message', 113, { message: { text: 'Bearer fixture-value' } })],
    viewer: 'activity', questions: [],
  })
  assert.deepEqual(node.activity.map(row => row.at), [...visible.map(row => row.time), 111, 113])
  assert.deepEqual(node.lastAction, { at: 113, kind: 'text', text: 'Bearer [已隐藏]' })
  assert.equal(node.metrics?.tokens, 400)
  assert.equal(oldBodyReads, 0)
})

test('1) an idle Manager with a running descendant reads waiting-children, never completed', () => {
  const ctx = new Context(), store = new SessionStore(ctx)
  const header = (id: string, parent?: string) => store.create(SessionId(id), { meta: parent ? { origin: 'subagent' as const, parentSession: SessionId(parent) } : {} }).header
  const worker = foldNode({ header: header('worker', 'manager'), events: [event('subagent/descriptor', 0, { version: 3, mode: 'continuable', provider: 'spawn', label: 'Worker' }), event('turn/start', 1), event('tool/call', 2, { name: 'bash', callId: 'b', arguments: '{}' })], viewer: 'root', questions: [], agentStatus: 'running' })
  const manager = foldNode({ header: header('manager', 'root'), events: [event('subagent/descriptor', 0, { version: 3, mode: 'continuable', provider: 'spawn', label: 'M' }), event('turn/start', 1), event('turn/end', 2, { reason: { kind: 'completed' } })], viewer: 'root', questions: [], parentEvents: [], agentStatus: 'idle' })
  const root = foldNode({ header: header('root'), events: [event('turn/end', 2, { reason: { kind: 'completed' } })], viewer: 'root', questions: [] })
  const nodes: Record<string, ReturnType<typeof foldNode>> = { root: root, manager: manager, worker: worker }
  summarizeChildWaits(nodes)
  assert.equal(worker.state, 'running')
  assert.equal(manager.state, 'waiting-children', 'an idle Manager waiting on a running child never reads done')
  assert.equal(root.state, 'waiting-children')
})

test('2) a continuable ordinary turn end reads idle-continuable; mid-turn reports and unanswered questions never complete', () => {
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('worker'), { meta: { origin: 'subagent', parentSession: SessionId('root') } })
  const descriptor = event('subagent/descriptor', 0, { version: 3, mode: 'continuable', provider: 'spawn', label: 'Worker' })
  const ordinary = foldNode({ header: session.header, events: [descriptor, event('turn/start', 1), event('turn/end', 2, { reason: { kind: 'completed' } })], viewer: 'root', questions: [], parentEvents: [], agentStatus: 'idle' })
  assert.equal(ordinary.state, 'idle', 'a continuable turn end is idle-continuable, not done')
  assert.equal(ordinary.capabilities.send, true, 'an idle-continuable node keeps send')
  assert.equal(ordinary.endedAt, undefined)
  // An ordinary report mid-task does not settle either.
  const report = foldNode({ header: session.header, events: [descriptor, event('turn/start', 1), event('tool/call', 2, { name: 'send_message', callId: 'r', arguments: JSON.stringify({ to: 'parent', kind: 'report', report_kind: 'milestone', message: 'halfway' }) }), event('tool/result', 3, { message: { toolCallId: 'r' } }), event('turn/end', 4, { reason: { kind: 'completed' } })], viewer: 'root', questions: [], parentEvents: [], agentStatus: 'idle' })
  assert.equal(report.state, 'idle')
  // An unanswered question survives its own turn end as asking-parent.
  const asked = foldNode({ header: session.header, events: [descriptor, event('turn/start', 1), event('turn/end', 4, { reason: { kind: 'completed' } })], parentEvents: [event('user/message', 3, { text: '需要决定', source: { kind: 'agent-message', senderSessionId: 'worker', message: { target: 'root', messageId: 'q', kind: 'question' } } })], viewer: 'root', questions: [], agentStatus: 'idle' })
  assert.equal(asked.state, 'asking-parent')
  assert.equal(asked.parentQuestion?.text, '需要决定', 'an ordinary turn end does not clear the unanswered parent question')
  // A non-terminal result_status never settles; the explicit terminal result still does.
  const progress = foldNode({ header: session.header, events: [descriptor, event('turn/start', 1), event('tool/call', 2, { name: 'send_message', callId: 'p', arguments: JSON.stringify({ to: 'parent', kind: 'result', result_status: 'progress', message: '进行中' }) }), event('tool/result', 3, { message: { toolCallId: 'p' } })], viewer: 'root', questions: [], agentStatus: 'running' })
  assert.equal(progress.state, 'running', 'a non-terminal result_status keeps the node running')
  const finished = foldNode({ header: session.header, events: [descriptor, event('turn/start', 1), event('tool/call', 2, { name: 'send_message', callId: 'r', arguments: JSON.stringify({ to: 'parent', kind: 'result', result_status: 'completed', message: '完成' }) }), event('tool/result', 3, { message: { toolCallId: 'r' } })], viewer: 'root', questions: [], agentStatus: 'running' })
  assert.equal(finished.state, 'running', 'a tool result is not the parent receipt and does not stop this turn')
  // One-shot children still settle on their ordinary turn end.
  const oneShot = foldNode({ header: session.header, events: [event('subagent/descriptor', 0, { version: 3, mode: 'one-shot', provider: 'spawn' }), event('turn/start', 1), event('turn/end', 2, { reason: { kind: 'completed' } })], viewer: 'root', questions: [] })
  assert.equal(oneShot.state, 'done')
})

test('2b) a continuable activation receipt never settles; an explicit delivery or a real stop does', () => {
  const receipt = event('plugin:hypo-collab/result', 5, { schemaVersion: 1, nodeId: 'worker', status: 'completed', at: 5 })
  const explicit = event('agent/inbox/spliced', 6, { inserted: [{ source: { kind: 'agent-message', senderSessionId: 'worker', message: { messageId: 'r', target: 'root', kind: 'result', resultStatus: 'completed' } } }] })
  assert.deepEqual(taskOutcomeFromLogs([receipt], 'worker', 'root'), [{ status: 'completed', at: 5, explicit: false, index: 0 }])
  const usable = (events: readonly ObservedEvent[]) => taskOutcomeFromLogs(events, 'worker', 'root').filter(record => record.explicit || record.status !== 'completed')
  assert.deepEqual(usable([receipt]), [], 'a completed activation receipt alone settles nothing continuable')
  assert.deepEqual(usable([receipt, explicit]).at(-1), { status: 'completed', at: 6, explicit: true, index: 1, messageId: 'r' })
  assert.deepEqual(usable([receipt, event('plugin:hypo-collab/result', 7, { schemaVersion: 1, nodeId: 'worker', status: 'stopped', at: 7 })]).at(-1), { status: 'stopped', at: 7, explicit: false, index: 1 })
})

test('2c) verified stopped/interrupted results do not mask a running turn and preserve continuable send', () => {
  const ctx = new Context(), session = new SessionStore(ctx).create(SessionId('worker'), { meta: { origin: 'subagent', parentSession: SessionId('root') } })
  for (const status of ['stopped', 'interrupted']) {
    const parentEvents = [event('user/message', 3, { source: { kind: 'agent-message', senderSessionId: 'worker', message: { target: 'root', messageId: 'result', kind: 'result', resultStatus: status } } })]
    const input = { header: session.header, events: [event('turn/start', 1)], viewer: 'root', questions: [], mode: 'continuable' as const, parentEvents }
    assert.equal(foldNode({ ...input, agentStatus: 'running' }).state, 'running')
    const node = foldNode({ ...input, events: [...input.events, event('turn/end', 4, { reason: { kind: 'completed' } })] })
    assert.equal(node.state, 'cancelled')
    assert.equal(node.capabilities.send, true)
  }
})

test('3) a long unfinished bash tool stays active past every quiet threshold', () => {
  const pending = foldInspection([event('turn/start', 0), event('tool/call', 1, { name: 'bash', callId: 'b1', arguments: '{}' })], 0, true)
  assert.deepEqual(pending.tool, { name: 'bash', at: 1 })
  const health = classifyInspection(pending, 'worker', 3 * 3600_000, limits)
  assert.equal(health?.state, 'working', 'an unfinished tool is work, not silence')
  assert.match(health?.detail ?? '', /工具执行中：bash/)
  const settled = foldInspection([event('turn/start', 0), event('tool/call', 1, { name: 'bash', callId: 'b1', arguments: '{}' }), event('tool/result', 2, { message: { toolCallId: 'b1' } })], 0, true)
  assert.equal(settled.tool, undefined, 'the matching tool/result releases the activity')
  const closed = foldInspection([event('turn/start', 0), event('tool/call', 1, { name: 'bash', callId: 'b1', arguments: '{}' }), event('turn/end', 2, { reason: { kind: 'interrupted' } })], 0, true)
  assert.equal(closed.tool, undefined, 'a turn boundary clears outstanding tools')
  // Interactive waits keep their dedicated wording instead of tool-running text.
  const asking = foldInspection([event('turn/start', 0), event('tool/call', 1, { name: 'ask_user_question', callId: 'a1', arguments: '{}' })], 0, false)
  assert.equal(asking.tool, undefined)
  assert.equal(classifyInspection({ ...asking, waiting: '等待用户' } satisfies InspectionEvidence, 'manager', 99999999, limits)?.state, 'waiting')
  // A verified wait outranks an ordinary running tool's wording.
  assert.equal(classifyInspection({ ...pending, waiting: '等待子任务' } satisfies InspectionEvidence, 'worker', 99999999, limits)?.state, 'waiting')
})

test('4) a continuable ACP end_turn reads idle-continuable and keeps send; one-shot end_turn still completes', () => {
  const row = { id: 'external-child', parentId: 'parent', label: 'External task' }
  const running = { type: 'plugin:vsp/external-task', time: 1000, data: { childId: row.id, provider: 'codex-acp', model: 'flash', effort: 'low', name: row.label, role: 'executor', at: 1000, status: 'running' } }
  const ended = { type: 'plugin:subagent/external-turn', time: 2000, data: { descriptor: { childId: row.id, provider: 'codex-acp', remoteSessionId: 'remote-1', continuation: {} }, at: 2000, status: 'completed' } }
  const node = externalNode(row, [running, ended], 'parent')
  assert.equal(node.state, 'idle', 'an end_turn of a resumable prompt is an ordinary turn end')
  assert.equal(node.capabilities.send, true, 'the continuable external node stays sendable')
  assert.equal(node.endedAt, undefined)
  assert.equal(node.stateDetail, '空闲 · 可继续')
  const oneShot = externalNode(row, [{ type: 'plugin:vsp/external-task', time: 1000, data: { childId: row.id, provider: 'codex-acp', at: 1000, status: 'completed' } }], 'parent')
  assert.equal(oneShot.state, 'done', 'without a saved continuation the end_turn is the final settlement')
})

test('5) cold-index rows folded under v1 derived-state semantics are ignored and rebuilt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'collab-cold-v2-'))
  const row: ColdSummary = { revision: 'r', header: { id: SessionId('cold'), version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false }, children: [], node: { id: 'cold', kind: 'worker', label: 'Cold', state: 'done', startedAt: 1, backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: true, interrupt: false } }, lastActivity: 1, settled: true, attention: false, inspections: [] }
  await writeFile(join(dir, 'cold-index-v1.json'), JSON.stringify({ version: 1, rows: [row] }))
  const index = new ColdIndex(dir, 10)
  await index.load()
  assert.equal(index.rows.size, 0, 'old derived-state summaries never leak into the new fold')
  index.put(row)
  await index.flush()
  const rebuilt = new ColdIndex(dir, 10)
  await rebuilt.load()
  assert.equal(rebuilt.rows.get('cold')?.node.id, 'cold', 'topology hints round-trip')
  assert.equal(rebuilt.rows.get('cold')?.revision, '', 'provider-instance revisions never survive restart')
})
