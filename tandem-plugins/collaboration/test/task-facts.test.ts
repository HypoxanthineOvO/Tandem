import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionId, SESSION_FORMAT_VERSION, type SessionHeader } from '@deepseek-ai/dsh-session'
import { foldNode, summarizeChildWaits } from '../src/snapshot.ts'
import { factEvents } from '../src/fact-events.ts'
import { foldInspection } from '../src/inspection-fold.ts'
import type { ObservedEvent } from '../src/util.ts'

const header = (id: string, parent?: string): SessionHeader => ({ id: SessionId(id), version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, ...(parent ? { origin: 'subagent', parentSession: SessionId(parent) } : {}) })
const event = (type: string, time: number, data: unknown = {}): ObservedEvent => ({ type, time, data })
const descriptor = event('subagent/descriptor', 1, { version: 3, mode: 'continuable', label: 'worker' })
const start = event('turn/start', 2, { turn: 1 })
const end = event('turn/end', 6, { turn: 1, reason: { kind: 'completed' } })
const result = event('tool/call', 3, { name: 'send_message', callId: 'r', arguments: '{"kind":"result","result_status":"completed","to":"parent"}' })
const toolReceipt = event('tool/result', 5, { message: { toolCallId: 'r' } })
const delivered = (target = 'root') => event('agent/inbox/spliced', 4, { inserted: [{ id: 'report', source: { kind: 'agent-message', effectId: 'agent-message:worker:r', senderSessionId: 'worker', message: { kind: 'result', target, messageId: 'report', resultStatus: 'completed' }, attributionV1: { senderKind: 'agent', senderSessionId: 'worker', relation: 'subordinate', category: 'result', recipientSessionId: target } } }] })
const worker = (events: ObservedEvent[], parentEvents?: ObservedEvent[]) => foldNode({ header: header('worker', 'root'), events, viewer: 'root', questions: [], parentEvents })

test('early-completed-still-running: accepted report does not end the turn or mask ongoing descendant work', () => {
  const node = worker([descriptor, start, result, toolReceipt], [delivered()])
  const root = foldNode({ header: header('root'), events: [end], viewer: 'root', questions: [] })
  summarizeChildWaits({ worker: node, root })
  assert.equal(node.state, 'running')
  assert.equal(root.state, 'waiting-children')
  assert.equal(node.taskFacts?.outcome, 'reported')
  assert.equal(node.taskFacts?.parentReceiptId, 'report')
})

test('settlement-is-not-acceptance: result, turn close, later turn, and acceptance are separate', () => {
  const ordinary = worker([descriptor, start, end], [])
  assert.equal(ordinary.execution?.lastRunOutcome, 'completed')
  assert.equal(ordinary.taskFacts?.outcome, 'open')
  const settled = worker([descriptor, start, result, toolReceipt, end], [delivered()])
  assert.equal(settled.taskFacts?.outcome, 'delivered')
  assert.equal(settled.acceptance?.status, 'pending')
  const later = worker([descriptor, start, result, toolReceipt, end, event('turn/start', 7, { turn: 2 })], [delivered()])
  assert.equal(later.state, 'running')
  assert.equal(later.taskFacts?.outcome, 'delivered')
  const failed = worker([descriptor, start, result, toolReceipt, event('turn/end', 6, { turn: 1, reason: { kind: 'error' } })], [delivered()])
  assert.equal(failed.execution?.lastRunOutcome, 'error')
  assert.equal(failed.taskFacts?.outcome, 'reported')
  assert.equal(failed.acceptance?.status, 'pending')
})

test('cold-and-partial-tree: a local tool receipt, horizontal delivery or unverified queue is not authority', () => {
  const childEvents = [descriptor, start, result, toolReceipt, end]
  const cold = worker(childEvents)
  assert.equal(cold.state, 'unknown')
  assert.equal(cold.freshness?.status, 'partial')
  const peer = worker(childEvents, [delivered('sibling')])
  assert.equal(peer.taskFacts?.outcome, 'open')
  assert.equal(foldInspection(childEvents, 0).terminal, false)
  const noQueue = worker([descriptor, start, end, event('plugin:hypo-collab/wait', 7, { kind: 'queued' })], [])
  assert.equal(noQueue.state, 'idle')
})


test('an accepted parent task-card revision is separate from delivery and a new explicit attempt', () => {
  const parentAcceptance = { status: 'completed', revision: 7 }
  const card = event('plugin:hypo-collab/task-snapshot', 4, { revision: 7 })
  const events = [descriptor, start, result, toolReceipt, end]
  const input = { header: header('worker', 'root'), events, viewer: 'root', questions: [], parentEvents: [delivered(), card], parentAcceptance }
  assert.equal(foldNode(input).acceptance?.status, 'accepted')
  assert.equal(foldNode(input).acceptance?.acceptedRevision, 7)
  assert.equal(foldNode({ ...input, parentEvents: [card, delivered()] }).acceptance?.status, 'pending', 'parent log order, not wall-clock timestamps, binds acceptance')
  const next = event('user/message', 7, { id: 'second-attempt', source: { kind: 'subagent-delegation', senderSessionId: 'root' }, attributionV1: { senderKind: 'agent', senderSessionId: 'root', category: 'delegation', recipientSessionId: 'worker' } })
  const reopened = foldNode({ ...input, events: [...events, event('turn/start', 7, { turn: 2 }), next] })
  assert.equal(reopened.state, 'running')
  assert.equal(reopened.taskFacts?.outcome, 'open')
  assert.equal(reopened.taskFacts?.attemptId, 'second-attempt')
  assert.equal(reopened.acceptance?.status, 'pending')
})

test('the compact cold cut and the detail cut resolve the same anchored parent question and report', () => {
  const question = event('agent/inbox/spliced', 42, { inserted: [{ text: 'Please decide', source: { kind: 'agent-message', senderSessionId: 'worker', message: { kind: 'question', target: 'root', messageId: 'q' } } }] })
  const answer = event('agent/inbox/spliced', 1, { inserted: [{ source: { kind: 'agent-message', senderSessionId: 'root', message: { kind: 'answer', target: 'worker', messageId: 'a', replyTo: 'q' } } }] })
  const child = [descriptor, start, result, toolReceipt, end, answer], parent = [question]
  const hot = worker(child, parent)
  const cold = worker(factEvents(child), factEvents(parent))
  assert.equal(cold.state, hot.state)
  assert.deepEqual(cold.execution, hot.execution)
  assert.equal(hot.parentQuestion, undefined)
  assert.deepEqual(cold.parentQuestion, hot.parentQuestion)
  assert.deepEqual(cold.taskFacts, hot.taskFacts)
})
