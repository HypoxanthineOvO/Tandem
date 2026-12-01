/** Loader-composed static delegation with actual Agent inboxes and JSONL durability. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent, HostMaintenanceAccess } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, freezeMessage, MessageId, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { attributedInput, userInputBody } from '../src/input-attribution.ts'
import { Session, SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Control from '@deepseek-ai/dsh-tool-subagent-control'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Subagents from '../src/index.ts'
import type {} from '../src/activation-recovery.ts'
import type { SubagentActivation, SubagentResult } from '../src/types.ts'
import { loadStoredSession, seedStoredSession } from './persistence-helpers.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

const signal = new AbortController().signal
const content = (text: string) => [{ type: 'text' as const, text }]
const user = (text: string) => createUserMessage({ content: content(text), source: { kind: 'user' } })
const own = (agent: Agent, type: ReturnType<Agent['session']['ownEvents']>[number]['type']) => agent.session.ownEvents().filter(event => event.type === type)
function inboxMessages(agent: Agent, systemEffect?: string) {
  return agent.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []).filter(message =>
    systemEffect === undefined || message.source.kind === 'subagent-system-notice' && message.source.effectId?.startsWith(systemEffect))
}

type Delegate = string | { name: string; role: 'manager' }
type ChildStep = StreamChunk[] | ((options: GenerateOptions) => Promise<StreamChunk[]>)

function delegates(calls: Delegate[]): StreamChunk[] {
  return [...calls.flatMap((call, index): StreamChunk[] => {
    const args = typeof call === 'string' ? { name: call } : call
    return [
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: ToolCallId(args.name), name: 'delegate', argumentsDelta: JSON.stringify(args) },
      { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(args.name), name: 'delegate', arguments: JSON.stringify(args) } },
    ]
  }), { type: 'usage', usage: { inputTokens: 4, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'tool-calls' } }]
}

class Adapter extends MockAdapter {
  constructor(
    private readonly groups: Readonly<Record<string, Delegate[]>>,
    private readonly children: Readonly<Record<string, ChildStep[]>>,
  ) { super([]) }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (options.sessionId !== undefined && options.sessionId !== 'batch-parent') {
      const step = this.children[options.sessionId]?.shift()
      yield* typeof step === 'function' ? await step(options) : step ?? textResponse(`Final output for ${options.sessionId}`)
      return
    }
    const last = options.messages.findLast(message => message.role === 'tool'
      || (message.role === 'user' && message.source?.kind !== 'runtime-context'))
    const text = last?.role === 'user' && last.source?.kind === 'user' ? last.content.findLast(block => block.type === 'text')?.text ?? '' : ''
    const group = this.groups[text]
    yield* group === undefined ? textResponse('Acknowledged') : delegates(group)
  }
}

async function boot(
  groups: Readonly<Record<string, Delegate[]>>, children: Readonly<Record<string, ChildStep[]>> = {},
  options: {
    external?: Promise<SubagentResult>; externalDelivery?: 'caller'
    seeds?: readonly { header: SessionHeader; events: readonly SessionEvent[] }[]; maintenance?: boolean
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delegate-batch-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  let probe: Parameters<HostMaintenanceAccess['registerProbe']>[1] | undefined
  if (options.maintenance) {
    const release = () => () => {}
    ctx.provide('hostMaintenance', {
      allows: () => true, protects: () => false, owns: () => true, begin: release, track: release,
      registerNode: release, registerRestorer: release, onThaw: release, onPark: release, registerGoalOwner: release,
      registerProbe(_name, registered) { probe = registered; return () => { probe = undefined } },
    })
  }
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Jsonl, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  ctx.llm.registerAdapter(['mock'], new Adapter(groups, children))
  const activations = new Map<string, SubagentActivation>()
  const testDelegate = {
    name: 'test-delegate',
    inject: ['tools', 'subagents'],
    apply(scope: Context) {
      scope.effect(() => scope.tools.register(defineTool({
        name: 'delegate', description: 'Start a delegated test task.',
        parameters: { name: { type: 'string', required: true }, role: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => content(value) },
        isConcurrencySafe: () => true,
        async execute({ name }, exec) {
          if (exec.agent === undefined) throw new Error('Missing delegate parent')
          if (name.startsWith('reject')) throw new Error('Deliberate startup rejection')
          const parent = exec.agent
          const activation = await scope.subagents.startActivation({ label: name, ...(name === 'remote-worker'
            ? { provider: 'fixture-acp' } : { provider: 'spawn', childId: SessionId(name) }),
            request: { parent, prompt: content(name) }, delivery: name === 'remote-worker' ? options.externalDelivery ?? 'parent' : 'parent',
            signal: exec.signal,
            ...(exec.callId === exec.rootCallId ? { batchCallId: exec.callId } : {}) })
          activations.set(name, activation)
          return activation.childId
        },
      })))
    },
  }
  const profile = join(root, 'cordis.yml')
  await writeFile(profile, '- name: cordis:subagents\n  config: { maxDepth: 3, maxActiveSubagents: 16 }\n- name: cordis:spawn\n- name: cordis:control\n- name: cordis:testDelegate\n')
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, subagents: Subagents, spawn: Spawn, control: Control, testDelegate })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(profile).href } })
  await ctx.loader.await()
  if (options.external !== undefined) {
    const result = options.external
    ctx.effect(() => ctx.subagents.registerProvider({
      name: 'fixture-acp', inheritsParentContext: false,
      capabilities: {
        externalModel: true, externalContinuation: false, agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false,
      },
      start: async () => ({ id: SessionId('remote-worker'), result, dispose: async () => {} }),
    }))
  }
  const parentId = SessionId('batch-parent')
  const agentOptions = { provider: 'mock', model: 'mock' }
  for (const seed of options.seeds ?? []) await seedStoredSession(ctx.sessionPersistence, seed.header, seed.events)
  const { agent: parent } = options.seeds?.some(seed => seed.header.id === parentId)
    ? await ctx.agents.resume({ resumeSessionId: parentId, agentOptions })
    : await ctx.agents.create({ sessionId: parentId, agentOptions, meta: { cwd: root } })
  const batches = () => inboxMessages(parent, 'subagent-batch:')
  const reports = (name: string) => inboxMessages(parent).filter(message =>
    message.source.kind === 'agent-message' && message.source.senderSessionId === name)
  const settlements = (name: string) => inboxMessages(parent).filter(message =>
    message.source.kind === 'subagent-settled' && message.source.senderSessionId === name)
  const launch = async (input: string) => {
    parent.followup(user(input))
    await parent.whenIdle()
  }
  const result = async (name: string) => {
    const activation = activations.get(name)
    if (activation === undefined) {
      const result = parent.session.ownEvents().findLast(event =>
        event.type === 'tool/result' && event.data.message.toolCallId === name)
      throw new Error(`Missing activation ${name}: ${JSON.stringify(result?.data ?? parent.session.ownEvents().slice(-6).map(event => [event.type, event.type === 'turn/end' ? event.data.reason : undefined]))}`)
    }
    return activation.result
  }
  return { ctx, parent, batches, reports, settlements, launch, result, blockers: () => probe?.(parent.id) ?? [] }
}

function send(call: string, args: object): StreamChunk[] {
  return toolCallResponse(call, 'send_message', { to: 'parent', ...args })
}

function body(message: Parameters<typeof userInputBody>[0] | undefined): string {
  return message === undefined ? '' : userInputBody(message).map(block => block.type === 'text' ? block.text : '').join('\n')
}

it('starts one worker and a Manager alongside a lone worker without batching or echoing explicit results', async () => {
  const { ctx, parent, launch, result, reports, settlements } = await boot({
    single: ['solo'],
    mixed: [{ name: 'manager', role: 'manager' }, 'worker'],
  }, {
    solo: [send('solo-result', { kind: 'result', message: 'Solo delivery' }), textResponse('Duplicate solo closing text')],
    manager: [
      ...['plan', 'decision', 'milestone', 'over-budget', 'completed'].map(report_kind =>
        send(report_kind, { kind: 'report', report_kind, message: report_kind })),
      textResponse('Duplicate Manager closing text'),
    ],
  })
  await launch('single')
  expect((await result('solo')).stopReason).toBe('completed')
  expect(reports('solo').map(body)).toEqual(['Solo delivery'])
  expect(settlements('solo')).toEqual([])
  await ctx.subagents.sendMessage(parent, SessionId('solo'), content('Follow up on the delivered result'), { signal })
  await expect.poll(() => settlements('solo').map(body).join()).toContain('Final output for solo')
  await launch('mixed')
  await Promise.all([result('manager'), result('worker')])
  expect(reports('manager').map(body)).toEqual(['plan', 'decision', 'milestone', 'over-budget', 'completed'])
  expect(settlements('manager')).toEqual([])
  expect(settlements('worker').map(body).join()).toContain('Final output for worker')
  expect(own(parent, 'subagent/batch-open')).toHaveLength(0)
})

it('coalesces worker results and releases slots without an explicit completion report', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `worker-${i}`)
  const { ctx, parent, launch, result, batches, reports, settlements } = await boot({
    fanout: [...names, { name: 'standalone-manager', role: 'manager' }, 'reject-one'],
  }, {
    'worker-0': [send('worker-result', { kind: 'result', message: 'Explicit worker result' }), textResponse('Closing echo')],
    'worker-1': ['message', 'plan', 'decision', 'milestone', 'over-budget', 'blocked', 'answer'].map((kind, i) =>
      send(`progress-${i}`, { kind: kind === 'message' || kind === 'answer' ? kind : 'report', report_kind: kind, message: kind })),
  })
  await launch('fanout')
  await Promise.all([...names, 'standalone-manager'].map(result))
  await expect.poll(() => batches().length).toBe(1)
  expect(own(parent, 'subagent/batch-open')).toMatchObject([{ data: { slots: [...names, 'reject-one'] } }])
  expect(reports('worker-0')).toEqual([])
  const payload = JSON.parse(body(batches()[0]).split('\n')[1] ?? '{}')
  expect(payload.counts).toEqual({ completed: 10, 'start-failed': 1 })
  expect(payload.members[0]).toMatchObject({ slot: 'worker-0', text: 'Explicit worker result' })
  expect(payload.members[2]).toMatchObject({ slot: 'worker-2', text: 'Final output for worker-2' })
  expect(reports('worker-1').map(body)).toEqual(['message', 'plan', 'decision', 'milestone', 'over-budget', 'blocked', 'answer'])
  expect(settlements('standalone-manager')).toHaveLength(1)
  expect(ctx.agents.get(SessionId('worker-2'))).toBeUndefined()
  const child = await ctx.sessionPersistence?.open(SessionId('worker-0'), 'read')
  if (child === undefined) throw new Error('Missing worker Session')
  try {
    const { events } = await child.read()
    expect(events.filter(event => event.type === 'tool/result' && !event.data.message.isError)
      .map(event => event.type === 'tool/result' ? event.data.message.content : [])).toEqual([
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('result queued for batch ') })]),
    ])
  } finally {
    await child.close()
  }
})

it('keeps a child with an unanswered question available until its parent replies', async () => {
  const { ctx, parent, launch, result, batches, reports } = await boot({ decisions: ['questioner', 'other'] }, {
    questioner: [send('ask-parent', { kind: 'question', message: 'Which option?' }), textResponse('Waiting for a decision'), textResponse('Implemented the answer')],
  })
  await launch('decisions')
  await result('other')
  await expect.poll(() => reports('questioner').length).toBe(1)
  const [question] = reports('questioner')
  const child = ctx.agents.get(SessionId('questioner'))
  if (question === undefined || child === undefined) throw new Error('Missing open child question')
  await child.whenIdle()
  expect(batches()).toEqual([])
  await ctx.subagents.sendMessage(parent, child.id, content('Use option A'), { signal, kind: 'answer', replyTo: question.id })
  expect((await result('questioner')).stopReason).toBe('completed')
  await expect.poll(() => batches().length).toBe(1)
  expect(body(batches()[0])).toContain('Implemented the answer')
})

it('wakes the parent after a deadline with full explicit and implicit late results', async () => {
  const finished = Promise.withResolvers<StreamChunk[]>()
  const implicit = Promise.withResolvers<StreamChunk[]>()
  const buffered = Promise.withResolvers<StreamChunk[]>()
  onTestFinished(() => {
    for (const gate of [finished, implicit, buffered]) gate.resolve(textResponse('Released'))
    vi.useRealTimers()
  })
  const longResult = '完整后续结果😂'.repeat(900)
  const { ctx, parent, launch, result, batches, reports, settlements } = await boot({ timeout: ['early', 'late-explicit', 'late-implicit', 'late-buffered'] }, {
    'late-explicit': [() => finished.promise, textResponse('Explicit closing echo')],
    'late-implicit': [() => implicit.promise],
    'late-buffered': [send('before-deadline', { kind: 'result', message: 'Buffered before deadline' }), () => buffered.promise],
  })
  const handoffAttempts: SessionId[] = []
  ctx.on('subagent/task-handoff-completed', async (info) => {
    handoffAttempts.push(info.childId)
    if (info.childId !== SessionId('late-buffered') || info.outcome !== 'completed') return false
    parent.followup(createUserMessage({ content: content('Confirmed direct-parent task card'), source: {
      kind: 'task-handoff', effectId: `fixture-card:${info.activationId}`, rootId: parent.id, recipientId: parent.id,
      ownerId: info.childId, attemptId: info.activationId, trigger: 'task-completed', revision: 1, digest: 'confirmed',
    } }))
    return true
  }, { global: true })
  await launch('timeout')
  await result('early')
  await expect.poll(() => own(parent, 'subagent/batch-result').some(event => event.type === 'subagent/batch-result'
    && event.data.state === 'candidate' && event.data.slot === 'late-buffered')).toBe(true)
  expect(batches()).toEqual([])
  const opened = own(parent, 'subagent/batch-open')[0]
  if (opened?.type !== 'subagent/batch-open') throw new Error('Missing deadline')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(opened.data.deadlineAt + 1)
  await launch('recheck deadline')
  await expect.poll(() => batches().length).toBe(1)
  expect(body(batches()[0])).toContain('still-running')
  expect(body(batches()[0])).toContain('Final output for early')
  expect(body(batches()[0])).not.toContain('timed-out')
  const child = ctx.agents.get(SessionId('late-explicit'))
  if (child === undefined) throw new Error('Missing detached child')
  for (const reportKind of ['plan', 'milestone', 'decision', 'over-budget']) {
    await ctx.subagents.sendMessage(child, parent.id, content(reportKind), { signal, kind: 'report', reportKind })
  }
  await ctx.subagents.sendMessage(child, parent.id, content('Ordinary late message'), { signal })
  finished.resolve(send('after-deadline', { kind: 'result', message: longResult }))
  implicit.resolve(textResponse(longResult))
  buffered.resolve(textResponse('Buffered child final output'))
  await Promise.all([result('late-explicit'), result('late-implicit'), result('late-buffered')])
  expect(reports('late-explicit').map(body)).toEqual(['plan', 'milestone', 'decision', 'over-budget', 'Ordinary late message', longResult])
  expect(settlements('late-explicit')).toEqual([])
  expect(handoffAttempts).toContain(SessionId('late-explicit'))
  expect(settlements('late-implicit').map(body).join()).toContain(longResult)
  expect(inboxMessages(parent).filter(message => message.source.kind === 'task-handoff').map(body))
    .toEqual(['Confirmed direct-parent task card'])
  expect(settlements('late-buffered').map(body).join()).toContain('Buffered before deadline')
  expect(settlements('late-buffered').map(body).join()).toContain('Buffered child final output')
  expect(batches()).toHaveLength(1)
  expect(own(parent, 'subagent/batch-result').filter(event => event.type === 'subagent/batch-result' && event.data.state === 'late')).toEqual([])
})

it('reports synchronous failure only in the rejected delegate tool results', async () => {
  const { parent, launch, batches } = await boot({ failure: ['reject-one', 'reject-two'] })
  await launch('failure')
  await expect.poll(() => own(parent, 'subagent/batch-member').filter(event => event.type === 'subagent/batch-member'
    && event.data.state === 'start-failed').length).toBe(2)
  expect(own(parent, 'tool/result').filter(event => event.type === 'tool/result' && event.data.message.isError)).toHaveLength(2)
  expect(batches()).toEqual([])
  expect(own(parent, 'subagent/batch-delivery')).toEqual([])
})

it('reports cancellation even after an ordinary child already sent a result', async () => {
  const { ctx, parent, launch, result, reports, settlements } = await boot({ cancel: ['cancelled-worker'] }, {
    'cancelled-worker': [send('optimistic', { kind: 'result', message: 'Initial result' }), async (options) => {
      if (!options.signal?.aborted) await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
      return textResponse('Interrupted')
    }],
  })
  await launch('cancel')
  await expect.poll(() => reports('cancelled-worker').length).toBe(1)
  await ctx.subagents.interrupt(SessionId('cancelled-worker'), { kind: 'ancestor', agent: parent })
  expect((await result('cancelled-worker')).stopReason).toBe('aborted')
  expect(settlements('cancelled-worker').map(body).join()).toMatch(/abort|cancel|stop/i)
})

it('uses an explicit failed or cancelled disposition after a normal child turn', async () => {
  const dispositions = ['failed', 'error', 'cancelled', 'aborted']
  const workerName = (status: string) => `reported-${status}`
  const names = dispositions.map(workerName)
  const scripts = Object.fromEntries(dispositions.map(status => [workerName(status), [
    send(`result-${status}`, { kind: 'result', result_status: status, message: `Reported ${status}` }),
    textResponse('Normal turn end'),
  ]]))
  const { parent, launch, batches, result } = await boot({ launch: names }, scripts)
  await launch('launch')
  expect((await Promise.all(names.map(result))).map(item => item.stopReason)).toEqual(names.map(() => 'completed'))
  await expect.poll(() => batches().length).toBe(1)
  const payload = JSON.parse(body(batches()[0]).split('\n')[1] ?? '{}') as {
    counts: Record<string, number>
    members: { status: string }[]
  }
  expect(payload.counts).toEqual({ failed: 2, cancelled: 2 })
  expect(payload.members.map(member => member.status)).toEqual(['failed', 'failed', 'cancelled', 'cancelled'])
  const reported = own(parent, 'subagent/batch-result').flatMap(event =>
    event.type === 'subagent/batch-result' && event.data.state === 'candidate' ? [event.data.resultStatus] : [])
  expect(reported.sort()).toEqual([...dispositions].sort())
})

it.each([false, true])('lets a terminal result supersede an unanswered question (batched: %s)', async (batched) => {
  const { ctx, launch, result, batches, reports } = await boot({ launch: batched ? ['resolving', 'sibling'] : ['resolving'] }, {
    resolving: [
      send('ask-first', { kind: 'question', message: 'Do we need a decision?' }),
      send('resolve-question', { kind: 'result', message: 'I resolved the question myself' }),
      textResponse('Finished'),
    ],
  })
  await launch('launch')
  await expect(result('resolving')).resolves.toMatchObject({ stopReason: 'completed' })
  expect(ctx.agents.get(SessionId('resolving'))).toBeUndefined()
  expect(reports('resolving').map(body)).toEqual(batched
    ? ['Do we need a decision?'] : ['Do we need a decision?', 'I resolved the question myself'])
  if (batched) {
    await expect.poll(() => batches().length).toBe(1)
    expect(body(batches()[0])).toContain('I resolved the question myself')
  }
})

it('keeps a later question open after a terminal candidate supersedes an earlier question', async () => {
  const worker = SessionId('asking-again')
  const { ctx, parent, launch, result, reports } = await boot({ launch: [worker, 'sibling'] }, {
    [worker]: [
      send('first-question', { kind: 'question', message: 'First decision?' }),
      send('first-result', { kind: 'result', message: 'Resolved the first decision' }),
      send('second-question', { kind: 'question', message: 'Second decision?' }),
      textResponse('Waiting for the second decision'),
      textResponse('Second decision accepted'),
    ],
  })
  await launch('launch')
  await expect.poll(() => reports(worker).map(body)).toEqual(['First decision?', 'Second decision?'])
  const child = ctx.agents.get(worker)
  const question = reports(worker).at(-1)
  if (child === undefined || question === undefined) throw new Error('Missing worker or second question')
  await child.whenIdle()
  expect(ctx.agents.get(worker)).toBe(child)
  await ctx.subagents.sendMessage(parent, worker, content('Confirmed'), { signal, kind: 'answer', replyTo: question.id })
  await expect(result(worker)).resolves.toMatchObject({ stopReason: 'completed' })
})

it.each([false, true])('delivers natural output in a later turn of the same activation (batched: %s)', async (batched) => {
  const firstTurn = Promise.withResolvers<StreamChunk[]>()
  const worker = SessionId('two-turns')
  const { ctx, launch, result, batches, settlements } = await boot({ launch: batched ? [worker, 'sibling'] : [worker] }, {
    [worker]: [
      send('explicit-first', { kind: 'result', message: 'Explicit output in turn one' }),
      () => firstTurn.promise,
      textResponse('Natural output in turn two'),
    ],
  })
  try {
    await launch('launch')
    const child = ctx.agents.get(worker)
    if (child === undefined) throw new Error('Missing resident child')
    child.followup(user('Continue the delegated task in the next turn'))
  } finally { firstTurn.resolve(textResponse('Closing the first turn')) }
  await result(worker)
  if (batched) await expect.poll(() => batches().length).toBe(1)
  const delivery = (batched ? batches() : settlements(worker)).map(body).join()
  expect(delivery).toContain('Natural output in turn two')
  expect(delivery).not.toContain('Explicit output in turn one')
})

it.each([false, true])('keeps a resident human turn local through settlement and restart (batched: %s)', async (batched) => {
  const firstTurn = Promise.withResolvers<StreamChunk[]>()
  const worker = SessionId('human-branch')
  const { ctx, parent, launch, result, batches, settlements } = await boot({ launch: batched ? [worker, 'sibling'] : [worker] }, {
    [worker]: [() => firstTurn.promise, textResponse('Private human reply')],
  })
  const handoff = vi.fn(async () => false)
  ctx.on('subagent/task-handoff-completed', handoff, { global: true })
  try {
    await launch('launch')
    if (batched) await result('sibling')
    const child = ctx.agents.get(worker)
    if (child === undefined) throw new Error('Missing resident child')
    child.followup(createUserMessage({ content: content('A human question'), source: { kind: 'user', rpcId: 'branch-request' } }))
  } finally { firstTurn.resolve(textResponse('Delegated turn')) }
  await result(worker)
  expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ childId: worker, outcome: 'completed' }))
  if (batched) await expect.poll(() => batches().length).toBe(1)
  expect(settlements(worker)).toHaveLength(0)
  expect(batches().map(body).join()).not.toContain('Private human reply')
  const stored = await loadStoredSession(ctx.sessionPersistence, worker)
  expect(stored.events.findLast(event => event.type === 'subagent/activation-settlement')).toMatchObject({
    data: { suppressSettlement: true, result: { output: [] } },
  })

  expect(stored.events.some(event => event.type === 'assistant/message' && event.data.message.content.some(block =>
    block.type === 'text' && block.text === 'Private human reply'))).toBe(true)

  const events = parent.session.ownEvents()
  const cut = events.findIndex(event => batched
    ? event.type === 'subagent/batch-result' && event.data.state === 'terminal' && event.data.slot === ToolCallId(worker)
    : event.type === 'subagent/activation-received' && event.data.childId === worker)
  expect(cut).toBeGreaterThan(0)
  const replay = await boot({}, {}, { seeds: [
    { header: parent.session.header, events: events.slice(0, cut) },
    { header: stored.meta, events: stored.events },
  ] })
  await expect.poll(() => replay.parent.session.ownEvents().some(event =>
    event.type === 'subagent/activation-received' && event.data.childId === worker)).toBe(true)
  if (batched) await expect.poll(() => replay.batches().length).toBe(1)
  expect(replay.settlements(worker)).toHaveLength(0)
  expect(replay.batches().map(body).join()).not.toContain('Private human reply')
})

it('replays a flushed external turn into its batch and keeps a failed batch flush from falling back', async () => {
  const remote = Promise.withResolvers<SubagentResult>()
  const { ctx, parent, launch, result, batches, settlements } = await boot({ launch: ['remote-worker', 'sibling'] }, {}, { external: remote.promise })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let crashCut: readonly SessionEvent[] | undefined
  let failed = false
  const checkpoint = vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
    const events = session.ownEvents()
    if (session === parent.session && !failed && events.some(event => event.type === 'subagent/batch-result'
      && event.data.slot === 'remote-worker' && event.data.state === 'terminal')) {
      failed = true
      throw new Error('Lost batch-terminal flush acknowledgement')
    }
    const saved = await flush(session)
    if (session === parent.session && crashCut === undefined && events.some(event =>
      event.type === 'subagent/external-turn' && event.data.settlement?.batch !== undefined)) crashCut = events
    return saved
  })
  try {
    await launch('launch')
    await result('sibling')
  } finally { remote.resolve({ output: content('Durable external answer'), stopReason: 'completed' }) }
  await result('remote-worker')
  expect(failed).toBe(true)
  await expect.poll(() => batches().length).toBe(1)
  expect(settlements('remote-worker')).toHaveLength(0)
  expect(body(batches()[0])).toContain('Durable external answer')
  checkpoint.mockRestore()

  if (crashCut === undefined) throw new Error('Missing flushed external cut')
  const replay = await boot({}, {}, { seeds: [{ header: parent.session.header, events: crashCut }] })
  await expect.poll(() => replay.batches().length).toBe(1)
  expect(body(replay.batches()[0])).toContain('Durable external answer')
  expect(body(replay.batches()[0])).not.toContain('still-running')
  expect(replay.settlements('remote-worker')).toHaveLength(0)
  expect(own(replay.parent, 'subagent/batch-result').filter(event =>
    event.type === 'subagent/batch-result' && event.data.state === 'terminal' && event.data.slot === 'remote-worker')).toHaveLength(1)
})

it.each(['human turn', 'explicit report'])('historical settlement ignores a later %s', async later => {
  const worker = SessionId('history-worker')
  const { ctx, parent, launch, result } = await boot({ launch: [worker] }, { [worker]: [textResponse('Original delegated result')] })
  await launch('launch')
  await result(worker)
  const stored = await loadStoredSession(ctx.sessionPersistence, worker)
  const terminal = stored.events.findLast(event => event.type === 'subagent/activation-settlement')
  if (terminal?.type !== 'subagent/activation-settlement' || terminal.data.message === undefined) throw new Error('Missing native terminal')
  const savedMessage = terminal.data.message
  const { suppressSettlement: _suppression, finalTurnStart: _turn, finalParentOffset: _offset, ...historical } = terminal.data
  const child = Session.create(worker, [...stored.events.slice(0, terminal.seq), { ...terminal, data: historical }], stored.meta)
  const nextTurn = createUserMessage({ content: content('Reopened turn'), source: later === 'human turn'
    ? { kind: 'user', rpcId: 'future-human' }
    : { kind: 'agent-message', form: 'relay', senderSessionId: parent.id } })
  child.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [nextTurn] })
  child.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  child.append('turn/start', { turn: 2 })
  child.append('user/message', nextTurn, { surfaceOp: 'append' })
  child.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const parentEvents = parent.session.ownEvents()
  const cut = parentEvents.findIndex(event => event.type === 'agent/inbox/spliced'
    && event.data.inserted.some(message => message.id === savedMessage.id))
  expect(cut).toBeGreaterThan(0)
  const replayParent = parentEvents.slice(0, cut)
  if (later === 'explicit report') {
    const id = MessageId('future-completion')
    const report = freezeMessage({ id, role: 'user', ...attributedInput(content('Result from the reopened turn'), {
      senderKind: 'agent', senderSessionId: worker, displayName: worker, relation: 'subordinate',
      category: 'result', recipientSessionId: parent.id,
    }), source: {
      kind: 'agent-message', form: 'relay', senderSessionId: worker,
      message: { messageId: id, source: worker, target: parent.id, kind: 'result', resultStatus: 'completed' },
    } })
    const time = Math.max(terminal.time, replayParent.at(-1)?.time ?? 0) + 100
    replayParent.push({ type: 'agent/inbox/spliced', time, seq: SessionSeq(cut), data: { target: 'next-turn', start: 0, inserted: [report] } })
  }
  const replay = await boot({}, {}, { seeds: [
    { header: parent.session.header, events: replayParent },
    { header: stored.meta, events: child.ownEvents() },
  ] })
  await expect.poll(() => replay.settlements(worker).map(input => input.id)).toEqual([savedMessage.id])
  expect(body(replay.settlements(worker)[0])).toContain('Original delegated result')
})

it.each(['direct', 'batch', 'caller'] as const)('retries the first frozen external checkpoint for a live parent (%s)', async delivery => {
  const batched = delivery === 'batch'
  const caller = delivery === 'caller'
  const remote = Promise.withResolvers<SubagentResult>()
  const { ctx, parent, launch, result, batches, settlements, blockers } = await boot({
    launch: batched ? ['remote-worker', 'sibling'] : ['remote-worker'],
  }, {}, { external: remote.promise, ...(caller ? { externalDelivery: 'caller' } : {}), maintenance: true })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let failed = false
  let receiptStarted = false
  const releaseReceipt = Promise.withResolvers<void>()
  onTestFinished(() => releaseReceipt.resolve())
  const checkpoint = vi.spyOn(ctx.sessions, 'flush').mockImplementation(async session => {
    if (session === parent.session) {
      const events = session.ownEvents()
      if (!failed && events.some(event => event.type === 'subagent/external-turn' && event.data.status !== 'running')) {
        failed = true
        return false
      }
      if (batched && !receiptStarted && events.some(event => event.type === 'subagent/batch-delivery' && event.data.state === 'received')) {
        receiptStarted = true
        await releaseReceipt.promise
        return false
      }
    }
    return flush(session)
  })
  try {
    await launch('launch')
    if (batched) await result('sibling')
    remote.resolve({ output: content('Recovered frozen answer'), stopReason: 'completed' })
    await result('remote-worker')
    expect(failed).toBe(true)
    expect(blockers()).toMatchObject([{ code: 'maintenance/external-settlement-unverified' }])
    expect(settlements('remote-worker')).toHaveLength(0)
    if (batched) {
      await expect.poll(() => receiptStarted, { timeout: 4000 }).toBe(true)
      expect(blockers()).toMatchObject([{ code: 'maintenance/external-settlement-unverified' }])
      releaseReceipt.resolve()
    }
    await expect.poll(blockers, { timeout: 4000 }).toEqual([])
    const delivered = batched ? batches() : settlements('remote-worker')
    expect(delivered).toHaveLength(caller ? 0 : 1)
    if (!caller) expect(body(delivered[0])).toContain('Recovered frozen answer')
    const stored = await loadStoredSession(ctx.sessionPersistence, parent.id)
    const terminal = stored.events.filter(event => event.type === 'subagent/external-turn' && event.data.status !== 'running')
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ data: { status: 'completed', result: { output: content('Recovered frozen answer') } } })
    if (!caller) expect(stored.events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
      .filter(message => message.id === delivered[0]?.id)).toHaveLength(1)
  } finally {
    remote.resolve({ output: [], stopReason: 'aborted' })
    releaseReceipt.resolve()
    checkpoint.mockRestore()
  }
})

it('replays a detached external turn directly with its saved message identity', async () => {
  const remote = Promise.withResolvers<SubagentResult>()
  const { parent, launch, result, batches, settlements } = await boot({ launch: ['remote-worker', 'sibling'] }, {}, { external: remote.promise })
  try {
    await launch('launch')
    await result('sibling')
    const opened = own(parent, 'subagent/batch-open')[0]
    if (opened?.type !== 'subagent/batch-open') throw new Error('Missing deadline')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(opened.data.deadlineAt + 1)
    await launch('wake after deadline')
    await expect.poll(() => batches().length).toBe(1)
    expect(body(batches()[0])).toContain('still-running')
  } finally {
    vi.useRealTimers()
    remote.resolve({ output: content('External answer after detachment'), stopReason: 'completed' })
  }
  await result('remote-worker')
  const events = parent.session.ownEvents()
  const saved = events.findLast(event => event.type === 'subagent/external-turn' && event.data.settlement !== undefined)
  if (saved?.type !== 'subagent/external-turn' || saved.data.settlement === undefined) throw new Error('Missing external settlement')
  const { message } = saved.data.settlement
  expect(settlements('remote-worker').map(input => input.id)).toEqual([message.id])

  const replay = await boot({}, {}, { seeds: [{ header: parent.session.header, events: events.slice(0, saved.seq + 1) }] })
  await expect.poll(() => replay.settlements('remote-worker').map(input => input.id)).toEqual([message.id])
  await replay.ctx.subagents.reconcileExternal(replay.parent.id, signal)
  expect(replay.settlements('remote-worker').map(input => input.id)).toEqual([message.id])
})
