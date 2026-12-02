import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, buildForkSeed, type SessionEvent } from '@deepseek-ai/dsh-session'
import { externalNode } from '../src/external-status.ts'
import { snapshotText } from '../src/snapshot.ts'
import { formatWorkload, staleWorkload, workloadFields, WorkloadFold, WorkloadStore, type WorkloadV1 } from '../src/workload.ts'
import type { CollabSnapshot } from '../src/collab-snapshot.ts'

function ownEvents() {
  const fold = new WorkloadFold()
  let seq = 0
  return { fold, append(type: string, time: number, data: object, surface?: { surfaceOp: { op: string }; sourceEventSeqs: number[] }) {
    const event = { type, time, data, seq: seq++, ...surface }
    fold.consume(event)
    return event
  } }
}

test('counts own ended logical steps and only wall time within turns', () => {
  const { fold, append } = ownEvents()
  assert.equal(fold.sample(0).elapsedMs, null)
  assert.equal(formatWorkload(fold.sample(0)), '', 'nothing measured yet renders no label')
  append('turn/start', 1000, { turn: 1 })
  append('step/start', 1000, { turn: 1, step: 1 })
  append('assistant/attempt', 2000, { turn: 1, step: 1 })
  append('llm/retry-started', 3000, { turn: 1, step: 1 })
  assert.equal(fold.sample(4000).elapsedMs, 3000)
  const ended = append('step/end', 5000, { turn: 1, step: 1 })
  fold.consume(ended)
  append('turn/end', 6000, { turn: 1, reason: { kind: 'completed' } })
  assert.equal(fold.sample(24_000_000).elapsedMs, 5000)
  append('turn/start', 44_000_000, { turn: 2, retryOf: { turn: 1, step: 1 } })
  append('step/start', 44_000_000, { turn: 2, step: 1 })
  append('step/end', 44_001_000, { turn: 2, step: 1 })
  append('step/start', 44_001_000, { turn: 2, step: 2 })
  append('step/end', 44_002_000, { turn: 2, step: 2 })
  append('turn/end', 44_003_000, { turn: 2, reason: { kind: 'completed' } })
  assert.equal(fold.sample(89_000_000).steps, 2)
  assert.equal(fold.sample(89_000_000).elapsedMs, 8000)
})

test('a recovered open turn has no wall-clock total that includes the gap', () => {
  const { fold, append } = ownEvents()
  append('turn/start', 101, { turn: 1 })
  append('step/start', 102, { turn: 1, step: 1 })
  fold.crossRestoreBoundary()
  assert.equal(fold.sample(1_000_000).elapsedMs, null)
  append('step/end', 1_000_010, { turn: 1, step: 1 })
  append('turn/end', 1_000_011, { turn: 1, reason: { kind: 'completed' } })
  assert.equal(fold.sample(1_000_011).freshness, 'stale')
  assert.equal(fold.sample(1_000_011).elapsedMs, null)
  assert.equal(fold.sample(1_000_011).steps, 1)
})

test('counts a successful linked replacement once, ignoring failures, prune, and unrelated replacements', () => {
  const { fold, append } = ownEvents()
  const compact = (id: string, link: boolean, error?: string) => {
    const summary = append('compaction/summary', 2, { compactionId: id })
    append('tool/result', 3, { callId: 'same-call' }, { surfaceOp: { op: 'replace' }, sourceEventSeqs: [summary.seq] })
    append('user/message', 4, {}, { surfaceOp: { op: 'replace' }, sourceEventSeqs: [link ? summary.seq : 99] })
    append('compaction/end', 5, { compactionId: id, error })
  }
  compact('failed', true, 'no result')
  compact('missing-replacement', false)
  assert.equal(fold.sample(6).compactions, 0)
  compact('ok', true)
  compact('ok', true)
  assert.equal(fold.sample(6).compactions, 1)
})

test('throttles measurement, reuses exact revision results, and separates unknown from zero', () => {
  const session = Session.create(SessionId('session-1'))
  let now = 1000, measurements = 0
  const store = new WorkloadStore(() => now, 2)
  store.attach(session)
  assert.equal(store.readResident(session).context, null)
  assert.equal(store.readResident(session).steps, 0)
  const measure = () => { measurements++; return { logRevision: session.seq, totalTokens: 312_400, baseline: { kind: 'usage' as const } } }
  session.append('request/context', { provider: 'p', model: 'm' })
  store.observe(session, measure)
  const sample = store.readResident(session)
  assert.deepEqual(sample.context, { usedTokens: 312_400, basis: 'usage-anchored-estimate' })
  assert.equal(formatWorkload(sample), '上下文约 312K')
  assert.ok(Object.isFrozen(sample) && Object.isFrozen(sample.context))
  now += 1000
  session.append('step/start', { turn: 1, step: 1 })
  session.append('step/end', { turn: 1, step: 1 })
  store.observe(session, measure)
  assert.equal(measurements, 1)
  assert.equal(store.readResident(session).context, sample.context)
  assert.equal(store.recordContext(session, { ...measure(), logRevision: session.seq - 1 }), false)
  assert.equal(store.recordContext(session, { logRevision: session.seq, totalTokens: 0, baseline: { kind: 'estimated' } }), true)
  assert.equal(store.readResident(session).context?.usedTokens, 0)
  assert.equal(store.readCold(session.id, session.header.createdAt).freshness, 'stale')
  assert.equal(store.readCold(session.id, session.header.createdAt + 1).freshness, 'unknown')
  assert.equal(store.readCold('unseen', 1).steps, null)
  assert.equal(store.readResident(session).freshness, 'fresh')
})

test('fork-inherited step and synthetic closer do not count as child work', () => {
  const parent: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time: 10, data: { turn: 1 } },
    { type: 'step/start', seq: SessionSeq(1), time: 20, data: { turn: 1, step: 1 } },
    { type: 'step/end', seq: SessionSeq(2), time: 30, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: SessionSeq(3), time: 40, data: { turn: 1, step: 2 } },
  ]
  const id = SessionId('fork-1')
  const child = Session.create(id, buildForkSeed(parent, SessionSeq(3)), { id, createdAt: 100, version: SESSION_FORMAT_VERSION, isSeeded: true }, SessionLogOffset(parent.length))
  const store = new WorkloadStore(() => 10_000, 1)
  store.attach(child)
  assert.equal(store.readResident(child).steps, 0)
  assert.equal(store.readResident(child).elapsedMs, null)
})

test('ACP reports wall time of ended runs, tool calls and agent context, never native steps', () => {
  const row = { id: 'child', parentId: 'root' }
  const turn = (seq: number, at: number, status: string, extra: object = {}) => ({ type: 'subagent/external-turn', seq, time: at, data: { descriptor: { childId: 'child' }, at, status, ...extra } })
  const task = (seq: number, at: number, status: string, extra: object = {}) => ({ type: 'plugin:vsp/external-task', seq, time: at, data: { childId: 'child', provider: 'agy-acp', model: 'm', at, status, ...extra } })
  const unpaired = externalNode(row, [turn(11, 5000, 'completed')], '')
  assert.equal(unpaired.workload?.elapsedMs, null)
  assert.equal(unpaired.workloadText, undefined, 'an unpaired settlement measures nothing')
  // Live layout: fresh turn, running task receipt, turn settlement, then the task settlement carrying final counters.
  const first = externalNode(row, [turn(10, 1000, 'running'), task(11, 1001, 'running'), turn(12, 5000, 'completed'),
    task(13, 6000, 'completed', { updateCounts: { tool_call: 3, usage_update: 2 }, usage: { usedTokens: 41_000, windowTokens: 1_000_000 } })], '').workload
  assert.equal(first?.elapsedKind, 'task-wall')
  assert.equal(first?.elapsedMs, 4000)
  assert.equal(first?.toolCalls, 3)
  assert.deepEqual(first?.context, { usedTokens: 41_000, windowTokens: 1_000_000, basis: 'estimate' })
  assert.equal(first?.steps, null)
  assert.equal(first?.compactions, null)
  assert.equal(formatWorkload(first!), '工具调用 3 次 · 上下文约 41K/1M · 用时 4秒')
  // A continued run adds its own time and counters.
  const second = externalNode(row, [turn(10, 1000, 'running'), turn(12, 5000, 'completed', { activity: { updateCounts: { tool_call: 3 } } }),
    turn(20, 10_000, 'running'), turn(21, 11_000, 'running', { activity: { lastActivityAt: 11_000, updateCounts: { tool_call: 2 } } }), turn(22, 70_000, 'completed')], '').workload
  assert.equal(second?.elapsedMs, 64_000)
  assert.equal(second?.toolCalls, 5)
  // Prompt token totals are per run and add up across runs.
  const tokens = { input: 11375, output: 29, total: 11404 }
  const counted = externalNode(row, [turn(10, 1000, 'running'), turn(12, 5000, 'completed', { activity: { updateCounts: {}, tokens } }),
    turn(20, 10_000, 'running'), turn(22, 12_000, 'completed', { activity: { updateCounts: {}, tokens } })], '').workload
  assert.deepEqual(counted?.tokens, { input: 22750, output: 58, total: 22808 })
  assert.equal(formatWorkload(counted!), 'Token 23K · 用时 6秒')
  const running = externalNode(row, [turn(10, 1000, 'running'), turn(11, 2000, 'running', { activity: { updateCounts: { tool_call: 1 } } })], '').workload
  assert.equal(running?.elapsedMs, null, 'an open run has no total yet')
  assert.equal(running?.toolCalls, 1)
})

test('status text, wire label and frozen report render the same four values', () => {
  const frozen: WorkloadV1 = Object.freeze({ v: 1, scope: 'own-session', asOfSeq: 231, asOfMs: 1795200000000,
    steps: 42, context: { usedTokens: 312_400, windowTokens: 1_000_000, basis: 'usage-anchored-estimate' as const }, compactions: 1,
    elapsedMs: 412_000, elapsedKind: 'active-turn-wall', freshness: 'fresh' })
  const status: CollabSnapshot = { revision: 7, at: 1795200000000, rootId: 'root', currentSessionId: 'root', source: 'host', questions: [],
    nodes: { root: { id: 'root', kind: 'main', label: 'Main', state: 'idle', backend: { kind: 'native' },
      capabilities: { open: true, send: false, interrupt: false }, startedAt: 0, activity: [], ...workloadFields(frozen) } } }
  const report = JSON.parse(JSON.stringify({ workload: frozen })) as { workload: WorkloadV1 }
  const expected = '42 步 · 上下文约 312K/1M · 压缩 1 次 · 回合内 6分52秒'
  assert.equal(formatWorkload(report.workload), expected)
  assert.equal(status.nodes.root?.workloadText?.zh, expected)
  assert.ok(snapshotText(status).endsWith(expected))
  assert.equal(formatWorkload(staleWorkload(frozen)), expected, 'a cold sample shows its values without a cache timestamp')
  const absent = workloadFields(staleWorkload())
  assert.equal(absent.workload, undefined)
  assert.equal(absent.workloadText, undefined, 'nothing measured renders no label')
})
