/** Deterministic outbox and deadline tests with actual Session event replay. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { userInputBody } from '../src/input-attribution.ts'
import { Session, SessionId, SessionSeq, type UserMessage } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { BatchQueue, boundedBatchOutput } from '../src/batch-queue.ts'

/** Queue clock and parent carrier are independent of real timers or model callbacks. */
async function fixture(size = 2) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(Array.from({ length: 8 }, () => textResponse('ack'))))
  const { agent } = await ctx.agents.create({ sessionId: SessionId('batch-fixture'), agentOptions: { provider: 'mock', model: 'mock' } })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'seed' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const output = agent.session.ownEvents().findLast(event => event.type === 'assistant/message')
  if (output?.type !== 'assistant/message') throw new Error('Missing assistant fixture')
  // Keep the already validated assistant payload, without the later step/end, as an open scheduler plan.
  const session = Session.create(agent.id, agent.session.ownEvents().filter(event => event.seq <= output.seq))
  // The test owns the Session and captures admission synchronously through the durable inbox event.
  const parent = Object.assign(Object.create(agent), { session }) as Agent
  const messages: UserMessage[] = []
  let endpoint: Agent | undefined = parent
  let now = 10_000
  let busy = false
  let failOnAdmission = false
  let failFlush = false
  let flushFails: (() => boolean) | undefined
  let recordAdmission = true
  const attempts: UserMessage[] = []
  let sendError: 'before' | 'after' | undefined
  const journal = () => {
    const result = new BatchQueue({
      flush: async () => !failFlush && flushFails?.() !== true,
      parent: () => endpoint,
      canSend: () => !busy,
      send: (owner, message) => {
        if (sendError === 'before') throw new Error('transport unavailable')
        attempts.push(message)
        if (!recordAdmission) return
        messages.push(message)
        owner.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
        if (sendError === 'after') throw new Error('transport unavailable')
        if (failOnAdmission) failFlush = true
      },
      deadlineMs: () => 60_000,
      warn: () => {},
      drained: () => {},
      now: () => now,
    })
    onTestFinished(() => result.dispose())
    return result
  }
  const slots = Array.from({ length: size }, (_, i) => ToolCallId(`slot-${i}`))
  const start = async (queue: BatchQueue) => {
    await queue.open(session, session.id, SessionSeq(output.seq), slots)
    return Promise.all(slots.map(async (slot) => {
      const attempt = await queue.start(session, slot, SessionId(`child-${slot}`))
      if (attempt === undefined) throw new Error('Missing planned attempt')
      await queue.started(session, attempt)
      return attempt
    }))
  }
  const settleAll = async (queue: BatchQueue) => {
    for (const attempt of await start(queue)) await queue.settle(session, attempt, { outcome: 'completed' })
  }
  return { parent, session, journal, start, settleAll, messages, output, slots,
    deadline() { now += 60_000 },
    rewind() { now -= 60_000 },
    busy(value: boolean) { busy = value },
    setParent(value: Agent | undefined) { endpoint = value },
    failAfterInbox(value: boolean) { failOnAdmission = value; if (!value) failFlush = false },
    failSend(value: typeof sendError) { sendError = value },
    failFlushWhen(value: typeof flushFails) { flushFails = value },
    recordAdmission(value: boolean) { recordAdmission = value },
    attempts,
  }
}

it('freezes a progress notice and keeps detached slots closed after replay even if the clock moves back', async () => {
  const f = await fixture()
  const queue = f.journal()
  const [early, late] = await f.start(queue)
  if (!early || !late) throw new Error('Missing planned attempts')
  await queue.settle(f.session, early, { outcome: 'completed', text: 'early result' })
  const candidate = createUserMessage({ content: [{ type: 'text', text: 'buffered before deadline' }], source: { kind: 'user' } })
  await queue.report(f.session, late, candidate, undefined, f.session.seq)
  expect(f.messages).toEqual([])
  f.deadline()
  await queue.reconcile(f.session)
  expect(f.messages).toHaveLength(1)
  expect(JSON.stringify(f.messages[0]?.content)).toContain('still-running')
  expect(JSON.stringify(f.messages[0]?.content)).toContain('early result')
  expect(JSON.stringify(f.messages[0]?.content)).not.toContain('timed-out')

  const restored = Session.create(f.session.id, f.session.ownEvents())
  f.rewind()
  f.setParent(Object.assign(Object.create(f.parent), { session: restored }) as Agent)
  const restarted = f.journal()
  const report = createUserMessage({ content: [{ type: 'text', text: 'full explicit result' }], source: { kind: 'user' } })
  expect(restarted.isOpen(restored, late)).toBe(false)
  expect(restarted.candidate(restored, late)?.content.text).toBe('buffered before deadline')
  await expect(restarted.report(restored, late, report, undefined, restored.seq)).resolves.toBeUndefined()
  await expect(restarted.settle(restored, late, { outcome: 'completed' })).resolves.toBe(false)
  await restarted.reconcile(restored)
  expect(f.messages).toHaveLength(1)
  expect(restored.ownEvents().filter(event => event.type === 'subagent/batch-result').map(event => event.type === 'subagent/batch-result' && event.data.state)).toEqual(['terminal', 'candidate'])
})

it('replays a legacy singleton card marker without discarding its captured result', async () => {
  const f = await fixture()
  const [slot] = f.slots
  if (!slot) throw new Error('Missing delegate slot')
  const identity = { version: 1 as const, batchId: 'legacy', parentId: f.session.id, rootId: f.session.id, assistantSeq: f.output.seq }
  const attempt = { ...identity, slot, childId: SessionId('worker'), activationId: 'worker-attempt' }
  f.session.append('subagent/batch-open', { ...identity, slots: [slot], openedAt: 1, deadlineAt: 50_000 })
  f.session.append('subagent/batch-sealed', { ...identity, slots: [slot] })
  f.session.append('subagent/batch-member', { ...attempt, state: 'starting' })
  f.session.append('subagent/batch-member', { ...attempt, state: 'started' })
  const card = createUserMessage({ content: [{ type: 'text', text: 'Task card' }], source: {
    kind: 'task-handoff', effectId: 'card', rootId: identity.rootId, ownerId: attempt.childId, recipientId: identity.parentId,
    attemptId: attempt.activationId, trigger: 'task-completed', revision: 1, digest: 'card',
  } })
  f.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [card] })
  f.session.append('subagent/batch-result', { ...attempt, state: 'candidate', messageId: card.id, reportedAt: f.session.seq,
    content: { text: 'Explicit result body' } })
  f.session.append('subagent/batch-result', { ...attempt, state: 'terminal', cardHandedOff: true,
    result: { outcome: 'completed', text: 'Explicit result body' } })
  const queue = f.journal()
  expect(queue.hasPending(f.session)).toBe(true)
  await queue.reconcile(f.session)
  expect(f.messages.map(message => userInputBody(message))).toEqual([expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Explicit result body') })])])
})

it('includes a buffered report alongside a subsequent failure in the batch result', async () => {
  const f = await fixture()
  const queue = f.journal()
  const [failed, completed] = await f.start(queue)
  if (!failed || !completed) throw new Error('Missing planned attempts')
  const report = createUserMessage({ content: [{ type: 'text', text: 'Progress already reported' }], source: { kind: 'user' } })
  await queue.report(f.session, failed, report, undefined, f.session.seq)
  await queue.settle(f.session, failed, { outcome: 'failed', text: 'Terminal execution error' })
  await queue.settle(f.session, completed, { outcome: 'completed' })
  await queue.reconcile(f.session)
  const [message] = f.messages
  const block = message === undefined ? undefined : userInputBody(message)[0]
  if (block?.type !== 'text') throw new Error('Missing batch result')
  const payload = JSON.parse(block.text.split('\n')[1] ?? '{}')
  expect(payload.members[0]).toMatchObject({ status: 'failed', text: 'Terminal execution error\nProgress already reported' })
})

it('preserves the first and last parts of oversized UTF-8 text', () => {
  const text = '开头' + '中国😀'.repeat(1600) + '结尾'
  const result = boundedBatchOutput([{ type: 'text', text }])
  expect(result.outputOmitted).toBeUndefined()
  expect(result.text).toMatch(/^开头.*\n\.\.\.\[truncated; see child session \/ TASK.md\]\.\.\.\n.*结尾$/u)
  expect(Buffer.byteLength(result.text ?? '')).toBeLessThanOrEqual(8192)
  expect(Buffer.from(result.text ?? '').toString('utf8')).toBe(result.text)
})

it('shares the aggregate byte budget across long members and accounts for JSON escaping', async () => {
  const f = await fixture(8)
  const queue = f.journal()
  const output = '首部' + '\"\n中国😀'.repeat(1600) + '末尾'
  for (const attempt of await f.start(queue)) {
    await queue.settle(f.session, attempt, { outcome: 'completed', ...boundedBatchOutput([{ type: 'text', text: output }]) })
  }
  await queue.reconcile(f.session)
  const [message] = f.messages
  const block = message === undefined ? undefined : userInputBody(message)[0]
  if (block?.type !== 'text') throw new Error('Missing aggregate output')
  expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(48 * 1024)
  const payload = JSON.parse(block.text.split('\n')[1] ?? '{}')
  expect(payload.members).toHaveLength(8)
  for (const member of payload.members) {
    expect(member.text).toMatch(/^首部.*truncated.*末尾$/su)
    expect(member.outputOmitted).toBeUndefined()
  }
})

it('retains ready through busy and cold state then replays one input without starting children', async () => {
  const f = await fixture()
  const queue = f.journal()
  f.busy(true)
  await f.settleAll(queue)
  await queue.reconcile(f.session)
  expect(f.messages).toHaveLength(0)
  const saved = f.session.ownEvents().findLast(event => event.type === 'subagent/batch-delivery')
  expect(saved).toMatchObject({ data: { state: 'ready' } })
  await queue.dispose()
  f.busy(false)
  f.setParent(undefined)
  const restored = Session.create(f.session.id, f.session.ownEvents())
  const restarted = f.journal()
  await restarted.reconcile(restored)
  expect(f.messages).toHaveLength(0)
  f.setParent(Object.assign(Object.create(f.parent), { session: restored }) as Agent)
  await restarted.reconcile(restored)
  expect(f.messages).toHaveLength(1)
  expect(saved?.type === 'subagent/batch-delivery' && saved.data.messageId).toBe(f.messages[0]?.id)
  await restarted.reconcile(restored)
  expect(f.messages).toHaveLength(1)
  expect(restored.ownEvents().filter(event => event.type === 'subagent/batch-member' && event.data.state === 'started')).toHaveLength(2)
})

it('reconciles a durable insertion witness when restart precedes the received receipt', async () => {
  const f = await fixture()
  const queue = f.journal()
  f.busy(true)
  await f.settleAll(queue)
  await queue.reconcile(f.session)
  f.busy(false)
  f.failAfterInbox(true)
  await expect(queue.reconcile(f.session)).rejects.toThrow('not acknowledged')
  expect(f.messages).toHaveLength(1)
  expect(f.session.ownEvents().some(event => event.type === 'subagent/batch-delivery' && event.data.state === 'received')).toBe(false)
  await queue.dispose()
  f.failAfterInbox(false)
  const restored = Session.create(f.session.id, f.session.ownEvents())
  f.setParent(Object.assign(Object.create(f.parent), { session: restored }) as Agent)
  await f.journal().reconcile(restored)
  expect(f.messages).toHaveLength(1)
  expect(restored.ownEvents().some(event => event.type === 'subagent/batch-delivery' && event.data.state === 'received')).toBe(true)
})

it.each(['before', 'after'] as const)('retries a transport throw %s inbox admission without duplicating the input', async (failure) => {
  const f = await fixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const queue = f.journal()
    f.busy(true)
    await f.settleAll(queue)
    await queue.reconcile(f.session)
    f.busy(false)
    f.failSend(failure)
    await expect(queue.reconcile(f.session)).rejects.toThrow('transport unavailable')
    expect(f.messages).toHaveLength(failure === 'before' ? 0 : 1)
    f.failSend(undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.messages).toHaveLength(1)
    expect(queue.hasPending(f.session)).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['before-send', 'no-witness', 'received-flush'] as const)('retries a deadline delivery after %s', async (failure) => {
  const f = await fixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const queue = f.journal()
    await f.start(queue)
    f.deadline()
    if (failure === 'no-witness') f.recordAdmission(false)
    else f.failFlushWhen(() => failure === 'before-send' || f.session.ownEvents().some(event =>
      event.type === 'subagent/batch-delivery' && event.data.state === 'received'))

    await expect(queue.reconcile(f.session)).rejects.toThrow(failure === 'no-witness' ? 'admission was not observed' : 'not acknowledged')
    const ready = f.session.ownEvents().findLast(event =>
      event.type === 'subagent/batch-delivery' && event.data.state === 'ready')
    if (ready?.type !== 'subagent/batch-delivery') throw new Error('Missing frozen message')
    f.recordAdmission(true)
    f.failFlushWhen(undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.messages.map(message => message.id)).toEqual([ready.data.messageId])
    expect(f.attempts.map(message => message.id)).toEqual(
      failure === 'no-witness' ? [ready.data.messageId, ready.data.messageId] : [ready.data.messageId],
    )
    expect(queue.hasPending(f.session)).toBe(false)
  } finally { vi.useRealTimers() }
})
