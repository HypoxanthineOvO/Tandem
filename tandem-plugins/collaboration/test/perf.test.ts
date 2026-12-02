/** Linear restoration and conservative cold admission regressions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectionGroups, isInactive, ColdIndex, type ColdSummary } from '../src/perf.ts'
import { snapshotDelta, applyDelta } from '../src/snapshot-delta.ts'
import type { CollabSnapshot } from '../src/collab-snapshot.ts'
import { Inspector } from '../src/inspection.ts'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { ObservedEvent } from '../src/util.ts'
const limits = { executorQuietMs: 1, managerQuietMs: 1, streamSilentMs: 1, retryContinuousMs: 1, recoveringMs: 100 }
const record = (id: string, time: number, episode: number): ObservedEvent => ({ type: 'plugin:hypo-collab/inspection', time, data: { schemaVersion: 1, nodeId: id, episode, active: true, at: time, health: { state: 'abnormal' }, reportedTo: ['parent'] } })
test('warm restore does not evaluate providers; group scanning is linear and yields', async () => {
  const inspector = new Inspector({ now: () => 1000, every: () => () => {} }, limits, { persist: async () => {}, deliver: async () => ({ state: 'accepted', messageId: 'accepted' }), lookup: async () => ({ state: 'unknown' }) })
  inspector.restore('warm', [])
  inspector.restore('warm', () => { throw new Error('eager restore') })
  let visits = 0, yielded = false
  const sources = Array.from({ length: 100 }, (_, n) => ({ id: `node-${n}`, events: Array.from({ length: 2000 }, () => ({ get type() { visits++; return 'tool/result' }, time: 1, data: {} })) }))
  setImmediate(() => { yielded = true })
  const groups = await inspectionGroups(sources, new Set(sources.map(s => s.id)))
  assert.equal(visits, 200000)
  assert.equal(groups.size, 100)
  assert.equal(yielded, true)
  assert.ok([...groups.values()].every(events => events.length === 1), 'irrelevant histories are not materialized per inspected node')
})
test('ancestor episodes retain chronological replay and delivery idempotence', async () => {
  const grouped = await inspectionGroups([{ id: 'parent', events: [record('child', 20, 2), record('child', 10, 1)] }, { id: 'child', events: [{ type: 'turn/start', time: 5, data: {} }] }, { id: 'foreign', events: [record('external', 30, 8)] }, { id: 'parent', events: [record('external', 20, 2)] }], new Set(['child','external']), new Map([['external', new Set(['parent'])]]))
  let deliveries = 0
  const inspector = new Inspector({ now: () => 1000, every: () => () => {} }, { ...limits, recoveringMs: 0 }, { persist: async () => {}, deliver: async () => { deliveries++; return { state: 'accepted', messageId: 'accepted' } }, lookup: async () => ({ state: 'unknown' }) })
  inspector.restore('child', grouped.get('child')!)
  await inspector.tick([{ id: 'child', parentId: 'parent', label: 'Child', kind: 'worker', evidence: { lastActivity: 0, lastAction: 'read', responsible: true, terminal: false } }])
  assert.equal(deliveries, 0, 'already reported ancestor episode does not deliver again')
  assert.equal(grouped.get('external')!.length, 1, 'external records only come from authorized ancestors')
})
test('only confirmed settled, old, unviewed, responsibility-free nodes are inactive', async () => {
  const row: ColdSummary = { revision: 'r', header: { id: SessionId('cold'), version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false }, children: [], node: { id: 'cold', kind: 'worker', label: 'Cold', state: 'done', startedAt: 1, backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: true, interrupt: false } }, lastActivity: 1, settled: true, attention: false, inspections: [] }
  assert.equal(isInactive(row, 172800002, 172800000, false), true)
  for (const changed of [{ settled: false }, { attention: true }, { lastActivity: 172800000 }]) assert.equal(isInactive({ ...row, ...changed }, 172800002, 172800000, false), false)
  assert.equal(isInactive(row, 172800002, 172800000, true), false)
  const dir = await mkdtemp(join(tmpdir(), 'collab-cold-index-')), index = new ColdIndex(dir, 1)
  index.put(row); index.put({ ...row, header: { ...row.header, id: 'new' as typeof row.header.id }, node: { ...row.node, id: 'new' } })
  assert.equal(index.rows.size, 1)
  await index.flush()
  const restored = new ColdIndex(dir, 1); await restored.load()
  assert.equal(restored.rows.get('new')?.revision, '', 'a persisted opaque revision cannot attest the restored summary')
  const early = new ColdIndex(dir, 2)
  early.put({ ...row, header: { ...row.header, id: SessionId('before-load') }, node: { ...row.node, id: 'before-load' } })
  await early.flush()
  assert.equal(early.rows.size, 2, 'early lifecycle checkpoint retains prior persisted topology')
  assert.ok(early.rows.has('new')); assert.ok(early.rows.has('before-load'))
})

test('cold index coalesces checkpoints and persists bounded topology hints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'collab-compact-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const index = new ColdIndex(dir, 4)
  const id = SessionId('cold')
  const history = Array.from({ length: 10_000 }, () => record(id, 3, 2))
  const row: ColdSummary = {
    revision: 'revision', header: { id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false }, children: [],
    node: { id, kind: 'worker', label: 'Cold', state: 'done', startedAt: 1, backend: { kind: 'native' },
      activity: [], capabilities: { open: true, send: true, interrupt: false } },
    lastActivity: 1, settled: true, attention: false, inspections: history, factEvents: history,
  }
  index.put(row)
  await index.flushIfDue(1000)
  const file = join(dir, 'cold-index-v3.json')
  const initial = await readFile(file, 'utf8')
  const oversized = join(dir, 'oversized')
  await mkdir(oversized)
  await writeFile(join(oversized, 'cold-index-v3.json'), initial + ' '.repeat(4 * 1024 * 1024))
  const skipped = new ColdIndex(oversized, 4)
  await skipped.load()
  assert.equal(skipped.rows.size, 0)
  assert.ok(Buffer.byteLength(initial) < 4096)
  assert.equal(index.rows.get(id)?.factEvents?.length, 10_000)
  assert.equal(index.rows.get(id)?.inspections.length, 10_000)

  const large = SessionId('large')
  index.put({ ...row, header: { ...row.header, id: large }, node: { ...row.node, id: large, label: '字'.repeat(2_000_000) } })
  index.put({ ...row, lastActivity: 2 })
  await index.flushIfDue(15_999)
  assert.equal(await readFile(file, 'utf8'), initial)
  await index.flushIfDue(16_000)
  const restored = new ColdIndex(dir, 4)
  await restored.load()
  assert.equal(restored.rows.get(id)?.lastActivity, 2)
  assert.equal(restored.rows.get(id)?.revision, '')
  assert.equal(restored.rows.get(id)?.factEvents, undefined)
  assert.deepEqual(restored.rows.get(id)?.inspections, [])
  assert.equal(restored.rows.has(large), false)

  index.put({ ...row, lastActivity: 3 })
  await index.flush()
  const stopped = new ColdIndex(dir, 4)
  await stopped.load()
  assert.equal(stopped.rows.get(id)?.lastActivity, 3)
})

test('revision deltas replace changed nodes, remove old nodes and reject an unrelated baseline', () => {
  const node = { id: 'root', kind: 'main' as const, label: 'Main', state: 'unknown' as const, startedAt: 1, backend: { kind: 'native' as const }, activity: [], capabilities: { open: true, send: false, interrupt: false } }
  const previous: CollabSnapshot = { revision: 1, at: 1, rootId: 'root', currentSessionId: 'root', nodes: { root: node, gone: { ...node, id: 'gone', parentId: 'root' } }, questions: [], source: 'host', partial: ['topology-incomplete'] }
  const next: CollabSnapshot = { ...previous, revision: 2, at: 2, nodes: { root: { ...node, state: 'running', detailLevel: 'full' } }, partial: undefined }
  const delta = snapshotDelta(previous, next)
  assert.deepEqual(delta.removed, ['gone'])
  assert.deepEqual(applyDelta(previous, delta), next)
  assert.throws(() => applyDelta({ ...previous, revision: 0 }, delta), /baseline/)
  assert.throws(() => applyDelta({ ...previous, rootId: 'other-root' }, delta), /baseline/)
  assert.throws(() => applyDelta({ ...previous, currentSessionId: 'other-viewer' }, delta), /baseline/)
  assert.deepEqual(snapshotDelta(next, { ...next, revision: 3 }).nodes, {}, 'unchanged nodes are not retransmitted')
})

test('shared-build-timeout: waiter deadlines, last-reader cancellation, queue removal and background retention', async t => {
  const { TreeBuildQueue } = await import('../src/tree-queue.ts')
  const queue = new TreeBuildQueue(1, 1, 16, { deadlineMs: 10000, buildMs: 80000 })
  t.after(() => queue.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const key = { rootId: 'root-a', parentId: 'parent', priority: 'foreground' as const }
  const aAbort = new AbortController(), bAbort = new AbortController(), queuedAbort = new AbortController()
  let stopped = 0, started = 0, queuedStarts = 0
  const blocked = (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    started++
    setTimeout(() => resolve('late 74-second response'), 74000)
    signal.addEventListener('abort', () => { stopped++; reject(signal.reason) }, { once: true })
  })
  const a = queue.request({ ...key, signal: aAbort.signal }, blocked)
  const aResult = assert.rejects(a, { code: 'collab-timeout' })
  t.mock.timers.tick(2000)
  const b = queue.request({ ...key, signal: bAbort.signal }, blocked)
  const bResult = assert.rejects(b, { code: 'collab-cancelled' })
  const queued = queue.request({ rootId: 'root-b', parentId: 'waiting', priority: 'foreground', signal: queuedAbort.signal }, async () => { queuedStarts++; return 'unwanted' })
  const queuedResult = assert.rejects(queued, { code: 'collab-cancelled' })
  queuedAbort.abort()
  t.mock.timers.tick(8000)
  assert.equal(stopped, 0, 'timing out one waiter did not cancel the remaining waiter')
  assert.equal(started, 1)
  // Clear the baseline variant without leaving a pending promise when the test is used as a negative control.
  if (!queue.stats || stopped) { await queue.close(); await Promise.allSettled([aResult, bResult, queuedResult]); assert.fail('shared build lacks deadline and waiter accounting') }
  await aResult; await queuedResult
  bAbort.abort()
  await bResult
  await queue.whenIdle()
  assert.equal(stopped, 1); assert.equal(queuedStarts, 0)
  assert.deepEqual(queue.stats(), { waiting: 0, active: 0, waiters: 0, background: 0 })
  let release!: (value: string) => void
  const keep = queue.request({ ...key, priority: 'background' }, signal => new Promise<string>((resolve, reject) => {
    release = resolve
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const panel = new AbortController(), transient = queue.request({ ...key, signal: panel.signal }, blocked)
  const cancelled = assert.rejects(transient, { code: 'collab-cancelled' })
  panel.abort(); await cancelled
  assert.equal(queue.stats().background, 1, 'a retained writer has its own background responsibility')
  release('background commit'); assert.equal(await keep, 'background commit')
  await queue.whenIdle(); assert.equal(queue.stats().active, 0)
})

test('shared-build-timeout: a cancelled reader cannot duplicate an unwinding provider read', async t => {
  const { TreeBuildQueue } = await import('../src/tree-queue.ts')
  const queue = new TreeBuildQueue(2, 2, 16)
  const key = { rootId: 'root-a', parentId: 'parent', priority: 'foreground' as const }
  const controller = new AbortController()
  let release!: () => void, starts = 0
  const barrier = new Promise<void>(resolve => { release = resolve })
  t.after(async () => { release(); await queue.close() })
  const cancelled = queue.request({ ...key, signal: controller.signal }, async () => { starts++; await barrier })
  const rejected = assert.rejects(cancelled, { code: 'collab-cancelled' })
  controller.abort()
  await rejected
  const replacement = queue.request(key, async () => ++starts)
  assert.equal(starts, 1)
  assert.equal(queue.stats().waiting, 1)
  release()
  assert.equal(await replacement, 2)
  await queue.whenIdle()
})

test('event-isolation: only visible parent revision changes advance first', async t => {
  const { TreeIndex } = await import('../src/tree-index.ts')
  const dir = await mkdtemp(join(tmpdir(), 'collab-first-revision-')), index = new TreeIndex(dir, () => {})
  t.after(() => index.close())
  const row = (id: string, parentId?: string, label = id) => ({ identity: 1, pending: 0,
    node: { id, parentId, label, kind: parentId ? 'worker' as const : 'main' as const, state: 'idle' as const,
      startedAt: 1, backend: { kind: 'native' as const }, activity: [], capabilities: { open: true, send: false, interrupt: false } } })
  index.write('main', [row('main'), row('one', 'main'), row('two', 'one'), row('three', 'two')], 1)
  const before = index.root('main')!
  index.write('main', [row('three', 'two', 'new deep label')], 2)
  assert.equal(index.root('main')?.first, before.first)
  assert.equal(index.root('main')?.badge, before.badge)
  const parent = index.page('main', 'one')!
  index.write('main', [row('two', 'one', 'new direct page label')], 3)
  assert.ok(index.page('main', 'one')!.revision > parent.revision)
  assert.ok(index.root('main')!.first > before.first, 'the changed parentRevision is visible in first')
  assert.equal(index.root('main')?.badge, before.badge)
})

test('badge reads count failed descendants without a write-path scan', async t => {
  const { TreeIndex } = await import('../src/tree-index.ts')
  const dir = await mkdtemp(join(tmpdir(), 'collab-failed-count-')), index = new TreeIndex(dir, () => {})
  t.after(() => index.close())
  const row = (id: string, parentId: string | undefined, state: 'idle' | 'error' | 'running') => ({ identity: 1, pending: 0,
    node: { id, parentId, label: id, kind: parentId ? 'worker' as const : 'main' as const, state,
      startedAt: 1, backend: { kind: 'native' as const }, activity: [], capabilities: { open: true, send: false, interrupt: false } } })
  index.write('main', [row('main', undefined, 'error'), row('a', 'main', 'error'), row('b', 'main', 'running'), row('c', 'a', 'error')], 1)
  assert.equal(index.failed('main'), 2, 'Main itself is not a failed subagent')
  index.write('main', [row('a', 'main', 'idle')], 2)
  assert.equal(index.failed('main'), 1)
})
