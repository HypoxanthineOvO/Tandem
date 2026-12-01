/** Host checkpoint and Session recovery for continuable native child residency. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { queueHostSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'

import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openHostMaintenance } from '../../../../apps/cli/src/host-maintenance.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Subagents, { SubagentAdmissionPolicy } from '../src/index.ts'
import type { SubagentAdmissionRequest } from '../src/index.ts'
import { loadStoredSession } from './persistence-helpers.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

const rootId = SessionId('maintenance-root')
const agentOptions = { provider: 'mock', model: 'mock' }
const signal = new AbortController().signal
const text = (value: string) => [{ type: 'text' as const, text: value }]
type Preset = 'subagent' | 'subagent-readonly' | 'manager'

class Admission extends SubagentAdmissionPolicy {
  check() { return { allow: true as const } }

  override nativeCapability({ preset }: SubagentAdmissionRequest) {
    switch (preset) {
      case 'manager': return { role: 'manager', access: 'write' } as const
      case 'subagent-readonly': return { role: 'worker', access: 'read' } as const
      case 'subagent': return { role: 'worker', access: 'write' } as const
      default: return undefined
    }
  }
}

async function fixtureDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-child-maintenance-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function mount(dir: string, adapter: MockAdapter) {
  const host = await openHostMaintenance({ home: dir, profileDir: dir, profile: 'web' })
  const ctx = new Context()
  const gates: Array<() => void> = []
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    for (const release of gates) release()
    try { await ctx.fiber.dispose() }
    finally { await host.close() }
  }
  onTestFinished(close)
  ctx.provide('hostMaintenance', host)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Jsonl, { root: join(dir, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresets, { default: 'unused' })
  for (const id of ['subagent', 'subagent-readonly', 'manager']) await ctx.agentPresets.register({ id, plugins: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(Admission)
  await ctx.plugin(Subagents)
  await ctx.plugin(Spawn)
  ctx.llm.registerAdapter(['mock'], adapter)
  const registerTool = (name: string, run: (callId: string) => Promise<void> = () => Promise.resolve()) =>
    ctx.tools.register(defineContentToolFixture({ name, description: name, parameters: {},
      async execute(_input, context) {
        await run(context.callId)
        return text(name)
      },
    }))
  ctx.on('agent/maintenance-reopen', async ({ sessionId, parentId }, next) => parentId !== undefined ? next()
    : (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })).agent)
  ctx.on('agent/pre-step', async ({ agent }, next) => agent.id === rootId ? { kind: 'reject' } : next(), { global: true })
  const createRoot = async () => (await ctx.agents.create({ sessionId: rootId, agentOptions, meta: { cwd: dir } })).agent
  const start = (parent: Agent, preset?: Preset, delivery: 'parent' | 'caller' = 'parent') =>
    ctx.subagents.startActivation({ provider: 'spawn', label: 'native child', delivery, signal,
      request: { parent, prompt: text('turn one'), ...(preset === undefined ? {} : { agentPreset: preset }) } })
  const prepare = () => host.prepare({ scope: { kind: 'host' }, principal: 'fixture', requestId: 'prepare',
    reason: 'restart', expectedHostEpoch: host.status().hostEpoch })
  return { ctx, host, close, createRoot, start, prepare, registerTool, gates }
}

type Runtime = Awaited<ReturnType<typeof mount>>
type Ready = Awaited<ReturnType<Runtime['prepare']>>

async function restart(first: Runtime, ready: Ready, dir: string, adapter: MockAdapter, tools: (runtime: Runtime) => void) {
  const claim = await first.host.claimStop({ operationId: String(ready.operationId), expectedRevision: ready.revision,
    hostEpoch: ready.hostEpoch, pid: ready.pid, profileFingerprint: ready.profileFingerprint,
    membersDigest: String(ready.membersDigest), requestId: 'stop', total: ready.total, ttlMs: 10_000 })
  if (claim.permit === null) throw new Error('missing stop permit')
  first.host.sealStop()
  await first.close()
  const second = await mount(dir, adapter)
  tools(second)
  await second.host.recover()
  const status = second.host.status()
  expect(status.activationGate).toBe('awaiting-release')
  await second.host.releaseResume({ operationId: String(ready.operationId), permitId: claim.permit.permitId,
    hostEpoch: status.hostEpoch, expectedRevision: status.revision })
  return second
}

function accepted(events: readonly SessionEvent[]) {
  return events.flatMap(event => event.type === 'subagent/activation' && event.data.phase === 'accepted' ? [event.data] : [])
}

function received(events: readonly SessionEvent[]) {
  return events.flatMap(event => event.type === 'subagent/activation-received' ? [event.data] : [])
}

function settlements(events: readonly SessionEvent[]) {
  return events.flatMap(event => event.type === 'subagent/activation-settlement' ? [event.data] : [])
}

async function idleDisk(runtime: Runtime, childId: SessionId) {
  await vi.waitFor(() => { expect(runtime.ctx.agents.get(childId)).toBeUndefined() })
  return (await loadStoredSession(runtime.ctx.sessionPersistence, childId)).events
}

async function expectNoCrashEdges(dir: string) {
  const crash = JSON.parse(await readFile(join(dir, 'maintenance', 'crash.json'), 'utf8')) as { native?: unknown }
  expect(crash.native).toEqual([])
}

it.each([
  { preset: 'subagent', human: false, access: 'write' },
  { preset: 'subagent-readonly', human: false, access: 'read' },
  { preset: 'subagent', human: true, access: 'write' },
] as const)('checkpoints and settles the exact cold-resumed turn ($preset, human=$human)', async ({ preset, human, access }) => {
  const dir = await fixtureDirectory()
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const calls: string[] = []
  const firstCall = toolCallResponse('before-stop', 'fixture_read', {}).slice(0, -2)
  const secondCall = toolCallResponse('after-restart', 'fixture_read', {}).map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)
  const firstAdapter = new MockAdapter([textResponse('first result'), [...firstCall, ...secondCall]])
  const first = await mount(dir, firstAdapter)
  first.gates.push(() => { release.resolve(undefined) })
  first.registerTool('fixture_read', async (callId) => {
    calls.push(callId)
    if (callId === 'before-stop') {
      started.resolve(undefined)
      await release.promise
    }
  })
  const parent = await first.createRoot()
  const child = await first.start(parent, preset)
  await child.result
  await parent.whenIdle()
  expect(first.ctx.agents.get(child.childId)).toBeUndefined()
  const [initial] = accepted(parent.session.ownEvents())
  expect(received(parent.session.ownEvents())).toHaveLength(1)
  first.registerTool('new_tool')

  const messageId = human
    ? await queueHostSubagentPrompt(first.ctx.subagents, parent, child.childId, text('human follow-up'), { kind: 'user', rpcId: brandString<Branded<'session-request-id'>>('fixture') }, signal)
    : await first.ctx.subagents.sendMessage(parent, child.childId, text('model follow-up'), { signal })
  await started.promise
  const records = accepted(parent.session.ownEvents())
  const followup = records.at(-1)
  expect(records).toHaveLength(2)
  expect(followup).toMatchObject({ composition: { permissions: { access, allowed: ['fixture_read'] } },
    execution: { openingMessageId: messageId } })
  expect(followup?.activationId).not.toBe(initial?.activationId)
  expect(firstAdapter.requests[1]?.tools?.map(tool => tool.name)).toEqual(['fixture_read'])
  const preparing = first.prepare()
  release.resolve(undefined)
  const ready = await preparing
  expect(ready).toMatchObject({ state: 'ready', total: 2, safe: 2, blockers: [] })
  expect(calls).toEqual(['before-stop'])

  const secondAdapter = new MockAdapter([textResponse('follow-up result')])
  const second = await restart(first, ready, dir, secondAdapter, (runtime) => {
    runtime.registerTool('fixture_read', async (callId) => { calls.push(callId) })
    runtime.registerTool('new_tool')
  })
  const resumedParent = second.ctx.agents.get(rootId)!
  await vi.waitFor(() => { expect(received(resumedParent.session.ownEvents())).toHaveLength(2) })
  const stored = await idleDisk(second, child.childId)
  const terminal = settlements(stored)
  expect(terminal.map(row => row.activationId)).toEqual(records.map(row => row.activationId))
  expect(terminal[1]).toMatchObject({ suppressSettlement: human, result: { stopReason: 'completed',
    output: human ? [] : text('follow-up result') } })
  const receipts = received(resumedParent.session.ownEvents())
  expect(receipts.map(row => row.activationId)).toEqual(records.map(row => row.activationId))
  expect(receipts[1]?.messageId === undefined).toBe(human)
  expect(secondAdapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['fixture_read'])
  expect(calls).toEqual(['before-stop', 'after-restart'])
  await vi.waitFor(() => expectNoCrashEdges(dir))
})

it('reopens a held idle child without creating another turn or settling twice', async () => {
  const dir = await fixtureDirectory()
  const first = await mount(dir, new MockAdapter([textResponse('first result')]))
  const parent = await first.createRoot()
  const child = await first.start(parent, 'subagent')
  await child.result
  await parent.whenIdle()
  const held = await first.ctx.subagents.acquireLive(undefined, child.childId, signal)
  first.gates.push(() => { held.release() })
  expect(held.agent.status).toBe('idle')
  const ready = await first.prepare()
  expect(ready).toMatchObject({ state: 'ready', total: 2, safe: 2, blockers: [] })

  const adapter = new MockAdapter([])
  const second = await restart(first, ready, dir, adapter, () => {})
  expect(second.host.resumeReport().sessions).toContainEqual({ sessionId: child.childId, result: 'settled' })
  const stored = await idleDisk(second, child.childId)
  expect(stored.filter(event => event.type === 'turn/start')).toHaveLength(1)
  expect(settlements(stored)).toHaveLength(1)
  expect(received(second.ctx.agents.get(rootId)!.session.ownEvents())).toHaveLength(1)
  expect(adapter.requests).toHaveLength(0)
  await expectNoCrashEdges(dir)
})

it('reopens an idle restored Manager as the owner of its running child', async () => {
  const dir = await fixtureDirectory()
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const running = [
    ...toolCallResponse('before-stop', 'fixture_read', {}).slice(0, -2),
    ...toolCallResponse('after-restart', 'fixture_read', {}).map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk),
  ]
  const first = await mount(dir, new MockAdapter([textResponse('manager result'), textResponse('first result'), running]))
  first.gates.push(() => { release.resolve(undefined) })
  first.registerTool('fixture_read', async () => {
    started.resolve(undefined)
    await release.promise
  })
  const parent = await first.createRoot()
  const manager = await first.start(parent, 'manager')
  await manager.result
  await parent.whenIdle()
  first.ctx.on('agent/pre-step', async ({ agent }, next) => agent.id === manager.childId ? { kind: 'reject' } : next(), { global: true })
  const held = await first.ctx.subagents.acquireLive(undefined, manager.childId, signal)
  first.gates.push(() => { held.release() })
  const child = await first.start(held.agent, 'subagent')
  await child.result
  await held.agent.whenIdle()
  held.release()
  await idleDisk(first, manager.childId)

  await first.ctx.subagents.sendMessage(parent, child.childId, text('grandchild follow-up'), { signal })
  await started.promise
  const preparing = first.prepare()
  release.resolve(undefined)
  const ready = await preparing
  expect(ready).toMatchObject({ state: 'ready', total: 3, safe: 3, blockers: [] })

  const second = await restart(first, ready, dir, new MockAdapter([textResponse('grandchild reply'), textResponse('manager reply')]),
    (runtime) => { runtime.registerTool('fixture_read') })
  expect(second.host.resumeReport().sessions).toContainEqual({ sessionId: manager.childId, result: 'settled' })
  expect(second.host.resumeReport().sessions).toContainEqual({ sessionId: child.childId, result: 'resumed' })
  const managerEvents = await idleDisk(second, manager.childId)
  expect(received(managerEvents).map(row => row.childId)).toEqual([child.childId, child.childId])
  expect(settlements(managerEvents)).toHaveLength(1)
  expect(settlements(await idleDisk(second, child.childId)).at(-1)?.result.output).toEqual(text('grandchild reply'))
  await expectNoCrashEdges(dir)
})

it('discards an uncommitted follow-up, clears its crash edge, and accepts a later retry', async () => {
  const dir = await fixtureDirectory()
  const adapter = new MockAdapter([textResponse('first result'), textResponse('retry result')])
  const runtime = await mount(dir, adapter)
  const parent = await runtime.createRoot()
  const child = await runtime.start(parent, 'subagent')
  await child.result
  await parent.whenIdle()
  const flush = runtime.ctx.sessions.flush.bind(runtime.ctx.sessions)
  let rejectReceipt = true
  vi.spyOn(runtime.ctx.sessions, 'flush').mockImplementation((session: Session) => {
    if (rejectReceipt && session === parent.session && accepted(session.ownEvents()).length === 2) {
      rejectReceipt = false
      return Promise.resolve(false)
    }
    return flush(session)
  })
  const send = (value: string) => runtime.ctx.subagents.sendMessage(parent, child.childId, text(value), { signal, effectId: 'retry-effect' })
  await expect(send('rejected follow-up')).rejects.toThrow('Native child receipt did not flush')
  expect(adapter.requests).toHaveLength(1)
  expect(runtime.ctx.agents.get(child.childId)).toBeUndefined()
  await expectNoCrashEdges(dir)
  const retry = await send('retry follow-up')
  const stored = await idleDisk(runtime, child.childId)
  expect(settlements(stored)).toHaveLength(2)
  expect(accepted(stored).at(-1)?.execution.openingMessageId).toBe(retry)
  expect(settlements(stored).at(-1)?.result.output).toEqual(text('retry result'))
  expect(adapter.requests[1]?.messages.some(message => JSON.stringify(message.content).includes('rejected follow-up'))).toBe(false)
  const notices = () => parent.session.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced'
    ? event.data.inserted.filter(message => message.source.kind === 'subagent-settled') : [])
  expect(notices()).toHaveLength(2)
  await expect(send('retry follow-up')).resolves.toBe(retry)
  await idleDisk(runtime, child.childId)
  expect(adapter.requests).toHaveLength(2)
  expect(notices()).toHaveLength(2)
  await vi.waitFor(() => expectNoCrashEdges(dir))
})

it.each([
  { delivery: 'caller', preset: 'subagent', code: 'maintenance/native-caller-wait-unavailable' },
  { delivery: 'parent', preset: undefined, code: 'maintenance/native-child-unverifiable-permissions' },
] as const)('fails closed when the child has no usable durable permission record ($delivery)', async ({ delivery, preset, code }) => {
  const dir = await fixtureDirectory()
  const runtime = await mount(dir, new MockAdapter([textResponse('first result'), 'hang']))
  const parent = await runtime.createRoot()
  const child = await runtime.start(parent, preset, delivery)
  await child.result
  await parent.whenIdle()
  const held = await runtime.ctx.subagents.acquireLive(undefined, child.childId, signal)
  runtime.gates.push(() => { held.release() })
  if (delivery === 'parent') {
    held.release()
    await idleDisk(runtime, child.childId)
    await runtime.ctx.subagents.sendMessage(parent, child.childId, text('legacy follow-up'), { signal })
  }
  const blocked = await runtime.prepare()
  expect(blocked).toMatchObject({ state: 'blocked', blockers: [{ sessionId: child.childId, code }] })
})
