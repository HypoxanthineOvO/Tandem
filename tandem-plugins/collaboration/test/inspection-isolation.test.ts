import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Inspector, type InspectionRecord, type InspectionNode } from '../src/inspection.ts'

const limits = { executorQuietMs: 5, managerQuietMs: 5, streamSilentMs: 5, retryContinuousMs: 5, recoveringMs: 0 }
const node = (id: string, parentId?: string): InspectionNode => ({ id, parentId, kind: 'worker', label: id, evidence: { lastActivity: 0, lastAction: 'fixture', responsible: !!parentId, terminal: false } })
const root = node('root'), first = node('first', 'root'), later = node('later', 'root')

test('inspection-failure-keeps-later-node: an episode write failure does not prevent the next node', async () => {
  let now = 10, fail = true
  const accepted = new Map<string, string>()
  const inspector = new Inspector({ now: () => now, every: () => () => {} }, limits, {
    persist: async id => { if (id === first.id && fail) throw new Error('test write failure') },
    deliver: async (_id, _recipient, _text, effect) => { accepted.set(effect, effect); return { state: 'accepted', messageId: effect } },
    lookup: async (_recipient, effect) => accepted.has(effect) ? { state: 'accepted', messageId: effect } : { state: 'unknown' },
  })
  await inspector.tick([root, first, later])
  assert.equal(inspector.health(later.id)?.state, 'abnormal')
  assert.equal(inspector.lastPass?.status, 'partial')
  assert.equal(inspector.lastFullPassAt, undefined)
  assert.deepEqual(inspector.lastPass?.failedNodes?.map(failure => failure.id), ['first'])
  now = 20; fail = false; await inspector.tick([root, first, later])
  assert.equal(inspector.lastPass?.status, 'full')
  assert.equal(inspector.lastFullPassAt, 20)
  assert.equal(accepted.size, 2)
})

test('accepted-but-flush-failed: reconcile one accepted inbox effect without sending it again', async () => {
  const log: InspectionRecord[] = [], effects = new Map<string, string>()
  let fail = true, sends = 0
  const sink = {
    persist: async (_id: string, record: InspectionRecord) => { if (fail && record.reportedTo.length) throw new Error('test receipt flush failure'); log.push(structuredClone(record)) },
    deliver: async (_id: string, _recipient: string, _text: string, effect: string) => { sends++; effects.set(effect, 'message-1'); return { state: 'accepted' as const, messageId: 'message-1' } },
    lookup: async (_recipient: string, effect: string) => effects.has(effect) ? { state: 'accepted' as const, messageId: effects.get(effect)! } : { state: 'unknown' as const },
  }
  const clock = { now: () => 10, every: () => () => {} }
  const inspector = new Inspector(clock, limits, sink)
  await inspector.tick([root, first])
  assert.equal(inspector.delivery(first.id)?.state, 'unknown')
  assert.equal(inspector.lastPass?.status, 'partial')
  assert.equal(log.at(-1)?.reportedTo.length, 0)
  fail = false
  const resumed = new Inspector(clock, limits, sink)
  resumed.restore(first.id, log.map(data => ({ type: 'plugin:hypo-collab/inspection', time: data.at, data })))
  await resumed.tick([root, first])
  assert.equal(resumed.lastPass?.status, 'full')
  assert.equal(resumed.delivery(first.id)?.messageId, 'message-1')
  assert.deepEqual(log.at(-1)?.reportedTo, ['root'])
  assert.equal(sends, 1)
})

test('cancel-does-not-fake-pass: stop without delivering after cancellation', async () => {
  const stop = new AbortController()
  let sends = 0, now = 10, cancel = false
  const inspector = new Inspector({ now: () => now, every: () => () => {} }, limits, {
    persist: async () => { if (cancel) stop.abort(); },
    deliver: async () => { sends++; return { state: 'unknown' } },
    lookup: async () => ({ state: 'unknown' }),
  })
  await inspector.tick([root]); now = 20; cancel = true
  await assert.rejects(inspector.tick([root, first, later], { signal: stop.signal }), /abort/i)
  assert.equal(inspector.lastPass?.status, 'cancelled')
  assert.equal(inspector.lastFullPassAt, 10)
  assert.equal(inspector.lastAttemptAt, 20)
  assert.equal(sends, 0)
})


test('an operation deadline is partial and never retries an in-flight effect', async () => {
  let settle: (() => void) | undefined, sends = 0
  const hanging = new Promise<void>(resolve => { settle = resolve })
  const inspector = new Inspector({ now: () => 10, every: () => () => {} }, { ...limits, inspectionOperationMs: 15 }, {
    persist: async () => {},
    deliver: async (id, _recipient, _text, effect) => { if (id === first.id) { sends++; await hanging } return { state: 'accepted', messageId: effect } },
    lookup: async () => ({ state: 'not-admitted' }),
  })
  try {
    await inspector.tick([root, first, later]); await inspector.tick([root, first, later])
    assert.equal(sends, 1)
    assert.equal(inspector.delivery(later.id)?.state, 'accepted')
    assert.equal(inspector.lastPass?.status, 'partial')
  } finally { settle?.() }
})
