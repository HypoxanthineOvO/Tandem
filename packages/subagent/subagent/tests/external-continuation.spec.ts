import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { generationLogPath } from '../../../session/session-persistence-jsonl/src/format.ts'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { type ResolvedSubagentStartRequest, type SubagentResult, SubagentAdmissionPolicy, type SubagentAdmissionRequest, type SubagentPromptRequestId } from '../src/index.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { externalActivityRecorder, recordExternalTurn, externalDescriptor } from '../src/external-continuation.ts'
import { SUBAGENT_DESCRIPTOR_VERSION } from '../src/descriptor.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { spawnSubprocess } from '../../../subprocess/subprocess-local/src/spawn.ts'
import { startAcpRun, type AcpRunSpec } from '../../subagent-acp/src/run.ts'

interface LegacyVspTask { childId: string; provider: string; model: string; role: string; name: string; at: number; status: 'completed' }
function recordExternalTask(parent: Session, task: LegacyVspTask): void {
  // Historical fixtures retain an external plugin's record without importing or declaring its current schema.
  Reflect.apply(appendPluginRecord, undefined, [parent, 'plugin:vsp/external-task', task])
}

const signal = new AbortController().signal
const childId = SessionId('remote-child')
const receipt = { remoteSessionId: 'remote-conversation', continuation: { state: 'original-policy' } }
const readonlyReminder = '本轮仍只做阅读和分析，请勿改动文件或环境。'
async function setup(supports = true, capacity = 16, manager = false, legacyV4 = false) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const rootId = SessionId('parent')
  let log: { path: string; prefix: string } | undefined
  if (legacyV4) {
    const storage = await mkdtemp(join(tmpdir(), 'dsh-external-v4-'))
    await ctx.plugin(JsonlSessionPersistence, { root: storage, compression: 'none' })
    const path = generationLogPath(storage, undefined, rootId, 4, 'none')
    const prefix = [
      { type: 'session', version: 4, id: rootId, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      { type: 'subagent/catalog', seq: 0, time: 1, data: { version: 2, mode: 'external', childId, childCreatedAt: 1, label: 'remote label' } },
      { type: 'plugin:subagent/external-turn', seq: 1, time: 2, ignorable: true,
        data: { at: 2, status: 'running', descriptor: { childId, provider: 'fixture-acp', cwd: storage, readonlyTask: true, selection: { model: 'original', effort: 'medium' }, ...receipt } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, prefix)
    log = { path, prefix }
    onTestFinished(() => rm(storage, { recursive: true, force: true }))
  }
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime, { maxActiveSubagents: capacity })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(Array.from({ length: 12 }, () => textResponse('ack'))))
  const agentOptions = { provider: 'mock', model: 'mock' }
  const root = legacyV4 ? (await ctx.agents.resume({ resumeSessionId: rootId, agentOptions })).agent
    : await ctx.agentLoop.create(rootId, agentOptions)
  const parent = manager ? (await ctx.agents.create({ sessionId: SessionId('manager'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: root.id, agentPreset: 'manager', delegationDepth: 1 } })).agent : root
  if (manager) {
    parent.session.append('subagent/descriptor', { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'spawn', label: 'manager' })
    root.session.append('subagent/catalog', { version: 0, mode: 'continuable', childId: parent.id, childCreatedAt: parent.session.header.createdAt, label: 'manager' })
  }
  const requests: ResolvedSubagentStartRequest[] = []
  const next = Promise.withResolvers<SubagentResult>()
  let failResume = false, failDispose = false, disposed = 0
  let resumeHook: (() => void) | undefined
  const unregister = ctx.subagents.registerProvider({ name: 'fixture-acp', inheritsParentContext: false,
    capabilities: { externalModel: true, externalContinuation: supports, agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start(request) {
      requests.push(request)
      if (request.continuation) resumeHook?.()
      if (request.continuation && failResume) throw new Error('remote session expired')
      return { id: request.continuation?.childId ?? childId,
        result: request.continuation ? next.promise : Promise.resolve({ output: [{ type: 'text', text: 'first' }], stopReason: 'completed', modelReceipt: supports ? receipt : { remoteSessionId: receipt.remoteSessionId } }),
        async dispose() { disposed++; if (request.continuation && failDispose) throw new Error('cleanup unverified') } }
    },
  })
  onTestFinished(async () => { next.resolve({ output: [], stopReason: 'aborted' }); await ctx.fiber.dispose() })
  if (!legacyV4) {
    const run = await ctx.subagents.startActivation({ provider: 'fixture-acp', request: { parent, prompt: [{ type: 'text', text: 'remember secret' }], externalModel: { model: 'original', effort: 'medium' }, continuationInstructions: readonlyReminder }, label: 'remote label', signal, delivery: 'parent' })
    await run.result
  }
  return { ctx, root, parent, requests, next, unregister, log, failCleanup: () => { failDispose = true }, onResume: (hook: () => void) => { resumeHook = hook }, disposed: () => disposed, expire: () => { failResume = true } }
}
function edges(parent: Awaited<ReturnType<typeof setup>>['parent']) {
  return parent.session.snapshotEvents().flatMap(event => event.type === 'subagent/external-turn' ? [event.data] : [])
}
it('reattaches the same external identity, route and policy; logs and settles every turn without a local Session', async () => {
  const f = await setup()
  expect(await f.ctx.subagents.resolveTarget(f.parent, 'remote label', signal)).toEqual({ kind: 'resolved', id: childId })
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'recall' }], { signal })
  expect(f.requests[1]).toMatchObject({ externalModel: { model: 'original', effort: 'medium' }, continuation: { childId, remoteSessionId: receipt.remoteSessionId, state: 'original-policy' } })
  expect(f.requests[1]?.cwd).toBe(f.requests[0]?.cwd)
  expect(f.ctx.agents.get(childId)).toBeUndefined()
  expect(f.ctx.sessions.get(childId)).toBeUndefined()
  f.next.resolve({ output: [{ type: 'text', text: 'remembered' }], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(f.disposed()).toBe(2))
  await vi.waitFor(() => expect(edges(f.parent)).toHaveLength(4))
  const inputs = edges(f.parent).filter(value => value.input !== undefined)
  expect(inputs.map(value => value.input)).toEqual(f.requests.map(request => request.prompt))
  expect(inputs.map(value => value.input?.[0])).toEqual([
    { type: 'text', text: '〔上级｜主线｜委派〕\n' },
    { type: 'text', text: '〔上级｜主线｜消息（Agent 转述）〕\n' },
  ])
  expect(inputs.map(value => value.attributionV1)).toEqual(['delegation', 'message'].map(category => ({
    senderKind: 'agent', senderSessionId: f.parent.id, relation: 'superior', displayName: '主线', category, recipientSessionId: childId,
  })))
  expect(edges(f.parent).map(value => (value as { status: string }).status).join(' → ')).toMatchInlineSnapshot(`"running → completed → running → completed"`)
  expect(edges(f.parent).map(value => { const d = value as { status: string; descriptor: { childId: string; remoteSessionId?: string } }; return [d.status, d.descriptor.childId, d.descriptor.remoteSessionId ?? null] })).toEqual([
    ['running', 'remote-child', null], ['completed', 'remote-child', 'remote-conversation'],
    ['running', 'remote-child', 'remote-conversation'], ['completed', 'remote-child', 'remote-conversation'],
  ])
})
it('reconciles and resumes a legacy V4 log, then writes only required external-turn events', async () => {
  const f = await setup(true, 16, false, true)
  const log = f.log!
  await f.ctx.subagents.reconcileExternal(f.parent.id, signal)
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'follow up' }], { signal })
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0]).toMatchObject({ externalModel: { model: 'original', effort: 'medium' },
    continuation: { childId, remoteSessionId: receipt.remoteSessionId, state: 'original-policy' } })
  expect(f.requests[0]?.prompt[1]).toEqual({ type: 'text', text: readonlyReminder })
  expect(f.ctx.sessions.get(childId)).toBeUndefined()
  f.next.resolve({ output: [], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(edges(f.parent).at(-1)).toMatchObject({ status: 'completed', descriptor: { readonlyTask: true } }))
  expect(await f.ctx.sessions.flush(f.parent.session)).toBe(true)
  const bytes = readFileSync(log.path, 'utf8')
  expect(bytes.startsWith(log.prefix)).toBe(true)
  const turns = bytes.slice(log.prefix.length).trim().split('\n').map(line => JSON.parse(line)).filter(row => String(row.type).includes('external-turn'))
  expect(turns.map(row => [row.type, row.ignorable, row.data.status])).toEqual([
    ['subagent/external-turn', undefined, 'cancelled'],
    ['subagent/external-turn', undefined, 'running'],
    ['subagent/external-turn', undefined, 'completed'],
  ])
})
it('rejects unsupported remote continuation without starting a replacement run', async () => {
  const f = await setup(false)
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'follow up' }], { signal })).rejects.toThrow('该后端不支持续聊')
  expect(f.requests).toHaveLength(1)
})
it('records expired remote session failure and never allocates a replacement identity', async () => {
  const f = await setup(); f.expire()
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'follow up' }], { signal })).rejects.toThrow('expired')
  expect(f.requests).toHaveLength(2)
  expect(edges(f.parent).at(-1)).toMatchObject({ status: 'error', result: { diagnostic: '外部续聊启动失败；未新建替代会话' } })
})
it('mutually excludes overlapping continuations through the shared child admission lock', async () => {
  const f = await setup()
  const send = () => f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'follow up' }], { signal })
  const results = await Promise.allSettled([send(), send()])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(r => r.status === 'rejected')).toHaveLength(1)
  expect(f.requests).toHaveLength(2)
})
it('coalesces activity with a trailing receipt and clears the timer at settlement', () => {
  vi.useFakeTimers()
  try {
    const samples: number[] = []
    const recorder = externalActivityRecorder(30000, activity => samples.push(activity.lastActivityAt))
    recorder.update({ lastActivityAt: 1, updateCounts: { tool: 1 } })
    recorder.update({ lastActivityAt: 2, updateCounts: { tool: 2 } })
    expect(samples).toEqual([1])
    vi.advanceTimersByTime(30000)
    expect(samples).toEqual([1, 2])
    recorder.update({ lastActivityAt: 3, updateCounts: { tool: 3 } })
    expect(recorder.finish()?.lastActivityAt).toBe(3)
    vi.advanceTimersByTime(30000)
    expect(samples).toEqual([1, 2])
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

class AdmissionProbe extends SubagentAdmissionPolicy {
  readonly requests: SubagentAdmissionRequest[] = []
  check(request: SubagentAdmissionRequest) { this.requests.push(request); return { allow: true as const } }
}
it('checks admission against the actual model sender and repeats logged readonly instructions', async () => {
  const f = await setup()
  await f.ctx.plugin(AdmissionProbe)
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'followup' }], { signal })
  const policy = f.ctx.get('subagentAdmissionPolicy') as AdmissionProbe
  expect(policy.requests.length).toBeGreaterThan(0)
  expect(policy.requests.every(request => request.parent === f.parent)).toBe(true)
  expect(f.requests[1]?.prompt[1]).toEqual({ type: 'text', text: readonlyReminder })
  expect(f.requests[1]?.prompt.filter(block => block.type === 'text' && block.text === readonlyReminder)).toHaveLength(1)
  expect(JSON.stringify(f.requests[1]?.prompt)).not.toMatch(/\[外部 ACP|\[角色手册/)
  expect(f.requests[1]?.prompt[1]).toMatchInlineSnapshot(`
    {
      "text": "本轮仍只做阅读和分析，请勿改动文件或环境。",
      "type": "text",
    }
  `)
  expect(edges(f.parent).at(-1)).toMatchObject({ input: f.requests[1]?.prompt, source: { kind: 'agent-message' } })
})
it.each(['subagent', 'subagent-readonly', 'manager'])('rejects external continuation from a sibling %s without spawning', async preset => {
  const f = await setup()
  const sibling = await f.ctx.agents.withInitiator(f.parent, () => f.ctx.agents.create({ sessionId: SessionId('sibling'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { origin: 'subagent', parentSession: f.parent.id, agentPreset: preset } }))
  // A real native child has a durable continuable descriptor.
  sibling.agent.session.append('subagent/descriptor', { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'spawn', label: 'sibling' })
  await expect(f.ctx.subagents.sendMessage(sibling.agent, childId, [{ type: 'text', text: 'work' }], { signal })).rejects.toThrow(preset === 'subagent-readonly' ? '只读子代理' : preset === 'subagent' ? 'worker' : '直接父级')
  expect(f.requests).toHaveLength(1)
})
it('keeps user attribution and suppresses settlement when a human bypasses Manager', async () => {
  const f = await setup(true, 16, true)
  await f.parent.whenIdle()
  const steer = vi.spyOn(f.parent, 'steer'), followup = vi.spyOn(f.parent, 'followup')
  await f.ctx.subagents.sendHumanExternal(f.root, childId, f.parent.id, [{ type: 'text', text: 'human input' }], { kind: 'user', rpcId: 'human-request' as SubagentPromptRequestId }, signal)
  expect(f.requests[1]?.prompt).toEqual([{ type: 'text', text: '〔用户｜直接消息〕\n' }, { type: 'text', text: readonlyReminder }, { type: 'text', text: 'human input' }])
  expect(edges(f.parent).at(-1)).toMatchObject({ source: { kind: 'user', rpcId: 'human-request' } })
  f.next.resolve({ output: [{ type: 'text', text: 'answer' }], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(f.disposed()).toBe(2))
  expect(steer).not.toHaveBeenCalled(); expect(followup).not.toHaveBeenCalled()
})
it('reports continuability to only the direct parent when the backend and receipt support it', async () => {
  const f = await setup(true, 16, true)
  await f.parent.whenIdle()
  const steer = vi.spyOn(f.parent, 'steer'), followup = vi.spyOn(f.parent, 'followup'), root = vi.spyOn(f.root, 'followup')
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'next' }], { signal })
  f.next.resolve({ output: [], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(f.disposed()).toBe(2))
  const notices = [...steer.mock.calls, ...followup.mock.calls].map(args => JSON.stringify(args))
  expect(notices.join()).toContain('unless you send it more')
  expect(notices.join()).not.toContain('cannot receive follow-up')
  expect(root).not.toHaveBeenCalled()
})
it('capacity rejection leaves the previous record and continuation completely unchanged', async () => {
  const f = await setup(true, 1)
  const busy = Promise.withResolvers<SubagentResult>()
  f.ctx.subagents.registerProvider({ name: 'busy', inheritsParentContext: false, capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, async start() { return { id: SessionId('busy'), result: busy.promise, async dispose() { busy.resolve({ output: [], stopReason: 'aborted' }) } } } })
  const run = await f.ctx.subagents.startActivation({ provider: 'busy', label: 'busy', request: { parent: f.parent, prompt: [] }, signal, delivery: 'caller' })
  const before = edges(f.parent)
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })).rejects.toMatchObject({ code: 'ACTIVATION_LIMIT_REACHED' })
  expect(edges(f.parent)).toEqual(before); expect(f.requests).toHaveLength(1)
  await run.dispose()
  await f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })
  expect(f.requests).toHaveLength(2)
})
it('cancellation during startup drops continuation and persists error when disposal fails', async () => {
  const f = await setup(); const cancel = new AbortController()
  f.failCleanup()
  f.onResume(() => { f.next.resolve({ output: [], stopReason: 'aborted', modelReceipt: receipt }); cancel.abort() })
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [], { signal: cancel.signal })).rejects.toThrow()
  expect(edges(f.parent).at(-1)).toMatchObject({ status: 'error', result: { stopReason: 'error', cleanup: { status: 'failed', quiescence: 'unverified' } } })
  expect(externalDescriptor(f.parent.session.snapshotEvents(), childId)?.continuation).toBeUndefined()
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })).rejects.toMatchObject({ code: 'NOT_CONTINUABLE' })
  expect(f.requests).toHaveLength(2)
})
it('cancellation during startup without cleanup error is cancelled and retryable', async () => {
  const f = await setup(); const cancel = new AbortController()
  f.onResume(() => { f.next.resolve({ output: [], stopReason: 'aborted', modelReceipt: receipt }); cancel.abort() })
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [], { signal: cancel.signal })).rejects.toThrow()
  expect(edges(f.parent).at(-1)).toMatchObject({ status: 'cancelled', descriptor: { continuation: receipt.continuation } })
})
it('persists cleanup failure before the continuation turn result is published', async () => {
  const f = await setup(); f.failCleanup()
  await f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })
  f.next.resolve({ output: [], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(edges(f.parent).at(-1)).toMatchObject({ status: 'error', result: { stopReason: 'error', cleanup: { status: 'failed', quiescence: 'unverified' } } }))
})
it('reconciles pre-process running once under concurrent readers and keeps its remote continuation', async () => {
  const f = await setup()
  const descriptor = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  recordExternalTurn(f.parent.session, { descriptor, status: 'running', at: 0 })
  const before = edges(f.parent).length
  await Promise.all([f.ctx.subagents.reconcileExternal(f.parent.id, signal), f.ctx.subagents.reconcileExternal(f.parent.id, signal)])
  expect(edges(f.parent)).toHaveLength(before + 1)
  expect(edges(f.parent).at(-1)).toMatchObject({ status: 'cancelled', descriptor, result: { diagnostic: expect.stringContaining('interrupted') } })
  await f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })
  expect(f.requests).toHaveLength(2)
})
it('never reconciles a running receipt written in this process, even without a resident', async () => {
  const f = await setup()
  const descriptor = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  recordExternalTurn(f.parent.session, { descriptor, status: 'running', at: Date.now() })
  const before = edges(f.parent)
  await f.ctx.subagents.reconcileExternal(f.parent.id, signal)
  expect(edges(f.parent)).toEqual(before)
})
it('does not reconcile a resident external execution even with an old receipt timestamp', async () => {
  const f = await setup()
  await f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })
  const descriptor = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  recordExternalTurn(f.parent.session, { descriptor, status: 'running', at: 0 })
  const before = edges(f.parent)
  await f.ctx.subagents.reconcileExternal(f.parent.id, signal)
  expect(edges(f.parent)).toEqual(before)
})

it('DRAINING rejects external continuation without rewriting the previous receipt', async () => {
  const f = await setup()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), result = Promise.withResolvers<SubagentResult>()
  f.ctx.subagents.registerProvider({ name: 'draining', inheritsParentContext: false, capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, async start() { return { id: SessionId('draining'), result: result.promise, async dispose() { entered.resolve(); await release.promise; result.resolve({ output: [], stopReason: 'aborted' }) } } } })
  await f.ctx.subagents.startActivation({ provider: 'draining', label: 'draining', request: { parent: f.parent, prompt: [] }, signal, delivery: 'caller' })
  const before = edges(f.parent), drain = f.ctx.subagents.drainDescendants([f.parent])
  // Disposal awaits the result first, so release it while keeping handle cleanup pending.
  result.resolve({ output: [], stopReason: 'aborted' })
  await entered.promise
  await expect(f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })).rejects.toMatchObject({ code: 'DRAINING' })
  expect(edges(f.parent)).toEqual(before)
  release.resolve(); await drain
})

it('reasserts and logs readonly constraints for historical receipts without instruction metadata', async () => {
  const f = await setup()
  const { instructions: _instructions, ...descriptor } = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  recordExternalTurn(f.parent.session, { descriptor, at: Date.now(), status: 'completed', result: { output: [], stopReason: 'completed', modelReceipt: { ...receipt, readonly: 'instruction-only', sandbox: 'not-guaranteed' } } })
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'continue' }], { signal })
  expect(f.requests[1]?.prompt[1]).toEqual({ type: 'text', text: readonlyReminder })
  expect(JSON.stringify(f.requests[1]?.prompt)).not.toMatch(/\[外部 ACP|\[角色手册|instruction-only/)
  expect(f.requests[1]?.prompt.filter(block => block.type === 'text' && block.text === readonlyReminder)).toHaveLength(1)
  expect(edges(f.parent).at(-1)).toMatchObject({ input: f.requests[1]?.prompt })
})

it.each([true, false])('omits old host headers and role manuals across follow-ups, readonly=%s', async readonly => {
  const f = await setup()
  const descriptor = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  const instructions = '[外部 ACP：无 DSH OS sandbox 保证；只读任务是任务约束，不是权限隔离。]\n[角色手册：旧手册]\n请按验收标准分析问题。\n[/角色手册]\n'
  recordExternalTask(f.parent.session, { childId, provider: descriptor.provider, model: 'original', role: readonly ? 'reviewer' : 'writer', name: 'legacy agy.6 task', at: Date.now(), status: 'completed' })
  recordExternalTurn(f.parent.session, { descriptor: { ...descriptor, instructions }, at: Date.now(), status: 'completed', result: { output: [], stopReason: 'completed', modelReceipt: { ...receipt, readonly: 'instruction-only', sandbox: 'not-guaranteed' } } })
  const historical = edges(f.parent)
  for (let turn = 1; turn <= 2; turn++) {
    await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: `请继续核对第 ${turn} 项。` }], { signal })
    const prompt = f.requests[turn]!.prompt
    expect(JSON.stringify(prompt)).not.toMatch(/\[外部 ACP|\[\/?角色手册|请按验收标准分析问题|DSH|sandbox|instruction-only/)
    expect(prompt.filter(block => block.type === 'text' && block.text === readonlyReminder)).toHaveLength(readonly ? 1 : 0)
    expect(edges(f.parent).findLast(value => (value as { input?: unknown }).input !== undefined)).toMatchObject({ input: prompt })
    f.next.resolve({ output: [], stopReason: 'completed', modelReceipt: receipt })
    await vi.waitFor(() => expect(f.disposed()).toBe(turn + 1))
  }
  expect(edges(f.parent).slice(0, historical.length)).toEqual(historical)
  expect(externalDescriptor(f.parent.session.snapshotEvents(), childId)?.instructions).toBe(readonly ? readonlyReminder : undefined)
})

it.each([
  { name: 'descriptor false overrides policy true and readonly role', readonlyTask: false, policy: true, role: 'reviewer', expected: false },
  { name: 'descriptor true overrides policy false and writer role', readonlyTask: true, policy: false, role: 'writer', expected: true },
  { name: 'legacy ACP policy false overrides readonly role', policy: false, role: 'consultant', expected: false },
  { name: 'legacy ACP policy true overrides writer role', policy: true, role: 'writer', expected: true },
  { name: 'legacy writer role overrides provider receipt', role: 'writer', expected: false },
  { name: 'legacy consultant role retains readonly', role: 'consultant', expected: true },
  { name: 'unknown role falls back conservatively to receipt', role: 'retired-role', expected: true },
])('resolves task access from parent history: $name', async ({ readonlyTask, policy, role, expected }) => {
  const f = await setup()
  const { instructions: _instructions, ...saved } = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  const descriptor = { ...saved, ...(readonlyTask === undefined ? {} : { readonlyTask }), ...(readonlyTask === false ? { instructions: readonlyReminder } : {}), continuation: { state: policy === undefined ? 'old-opaque-state' : JSON.stringify({ readonlyTask: policy, readonlyRoles: 'trust-instructions' }) } }
  recordExternalTask(f.parent.session, { childId, provider: descriptor.provider, model: 'original', role, name: 'historical task', at: Date.now(), status: 'completed' })
  recordExternalTurn(f.parent.session, { descriptor, at: Date.now(), status: 'completed', result: { output: [], stopReason: 'completed', modelReceipt: { ...receipt, readonly: 'instruction-only', sandbox: 'not-guaranteed' } } })
  const historical = edges(f.parent)
  const body = { type: 'text' as const, text: '请继续写入第二段，保留这条完整正文。' }
  await f.ctx.subagents.sendMessage(f.parent, childId, [body], { signal })
  expect(f.requests[1]?.prompt).toEqual([{ type: 'text', text: '〔上级｜主线｜消息（Agent 转述）〕\n' }, ...(expected ? [{ type: 'text', text: readonlyReminder }] : []), body])
  expect(edges(f.parent).at(-1)).toMatchObject({ input: f.requests[1]?.prompt })
  expect(edges(f.parent).slice(0, historical.length)).toEqual(historical)
})

it('retains ordinary task instructions for explicitly writable continuations', async () => {
  const f = await setup()
  const descriptor = externalDescriptor(f.parent.session.snapshotEvents(), childId)!
  const instructions = '请保持简洁自然的中文表达。'
  recordExternalTurn(f.parent.session, { descriptor: { ...descriptor, readonlyTask: false, instructions }, at: Date.now(), status: 'completed', result: { output: [], stopReason: 'completed', modelReceipt: { ...receipt, readonly: 'instruction-only', sandbox: 'not-guaranteed' } } })
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: '继续写作。' }], { signal })
  expect(f.requests[1]?.prompt).toEqual([{ type: 'text', text: '〔上级｜主线｜消息（Agent 转述）〕\n' }, { type: 'text', text: instructions }, { type: 'text', text: '继续写作。' }])
  expect(edges(f.parent).at(-1)).toMatchObject({ input: f.requests[1]?.prompt })
})

it.each(['writer', 'reviewer', 'consultant'])('keeps real trust-instructions ACP receipts across two %s follow-ups without changing task access', async role => {
  const f = await setup(), dir = mkdtempSync(join(tmpdir(), 'external-task-access-'))
  const capture = join(dir, 'calls.jsonl'), requests: ResolvedSubagentStartRequest[] = []
  const readonly = role !== 'writer'
  const spec: AcpRunSpec = { command: process.execPath, args: [fileURLToPath(new URL('../../subagent-acp/tests/continuation-agent.mjs', import.meta.url))],
    cwd: dir, permission: 'read-only', readonlyRoles: 'trust-instructions',
    env: { CONT_MODE: 'resume', CONT_CAPTURE: capture, CONT_MEMORY: join(dir, 'memory') },
    initializeTimeoutMs: 5000, newSessionTimeoutMs: 5000, promptTimeoutMs: 5000, promptIdleTimeoutMs: 1000,
    disposeEofGraceMs: 50, disposeGraceMs: 100, disposeExitTimeoutMs: 5000, spawn: spawnSubprocess }
  f.ctx.subagents.registerProvider({ name: 'real-trust-acp', inheritsParentContext: false,
    capabilities: { externalModel: true, externalContinuation: true, agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    start(request) { requests.push(request); return startAcpRun(request, spec) } })
  const initial = await f.ctx.subagents.startActivation({ provider: 'real-trust-acp', label: role, delivery: 'parent', signal,
    request: { parent: f.parent, externalReadonlyTask: readonly, ...(readonly ? { continuationInstructions: readonlyReminder } : {}),
      prompt: [{ type: 'text', text: readonly ? '这次只需要阅读和分析，请检查第一项。' : '请写出第一段正文。' }], externalModel: { model: 'original', effort: 'medium' } } })
  expect((await initial.result).modelReceipt).toMatchObject({ ...(readonly ? { readonly: 'instruction-only' } : {}), sandbox: 'not-guaranteed' })
  expect((await initial.result).modelReceipt?.readonly).toBe(readonly ? 'instruction-only' : undefined)
  await initial.dispose()
  expect(requests[0]?.externalReadonlyTask).toBe(readonly)
  expect(JSON.stringify(requests[0]?.prompt)).not.toContain(readonlyReminder)
  for (let turn = 1; turn <= 2; turn++) {
    const body = { type: 'text' as const, text: `请继续${readonly ? '检查' : '写作'}第 ${turn + 1} 项。\n这条正文必须完整保留。` }
    await f.ctx.subagents.sendMessage(f.parent, initial.childId, [body], { signal })
    await vi.waitFor(() => expect(edges(f.parent).findLast(value => value.descriptor.childId === initial.childId)).toMatchObject({ status: 'completed' }))
    const prompt = [{ type: 'text', text: '〔上级｜主线｜消息（Agent 转述）〕\n' }, ...(readonly ? [{ type: 'text', text: readonlyReminder }] : []), body]
    expect(requests[turn]?.prompt).toEqual(prompt)
    expect(edges(f.parent).findLast(value => value.descriptor.childId === initial.childId && value.input !== undefined)).toMatchObject({ input: prompt })
    expect(edges(f.parent).findLast(value => value.descriptor.childId === initial.childId)).toMatchObject({ descriptor: { readonlyTask: readonly }, result: { modelReceipt: { ...(readonly ? { readonly: 'instruction-only' } : {}), sandbox: 'not-guaranteed' } } })
    expect(edges(f.parent).findLast(value => value.descriptor.childId === initial.childId)?.result?.modelReceipt?.readonly).toBe(readonly ? 'instruction-only' : undefined)
  }
  const wire = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; params: { prompt?: unknown } })
  expect(wire.filter(call => call.method === 'session/new')).toHaveLength(1)
  expect(wire.filter(call => call.method === 'session/resume')).toHaveLength(2)
  expect(wire.filter(call => call.method === 'session/prompt').map(call => call.params.prompt)).toEqual(requests.map(request => request.prompt))
})

it('still delivers a noncontinuable settlement if the external provider was removed during execution', async () => {
  const f = await setup()
  await f.parent.whenIdle()
  const steer = vi.spyOn(f.parent, 'steer'), followup = vi.spyOn(f.parent, 'followup')
  await f.ctx.subagents.sendMessage(f.parent, childId, [], { signal })
  f.unregister()
  f.next.resolve({ output: [], stopReason: 'completed', modelReceipt: receipt })
  await vi.waitFor(() => expect(f.disposed()).toBe(2))
  expect(JSON.stringify([...steer.mock.calls, ...followup.mock.calls])).toContain('cannot receive follow-up messages')
})

it.each([{ output: [] }, { output: [{ type: 'text' as const, text: 'partial answer' }] }])('persists denied completed external turns as error without replacing remote stop reason %j', async ({ output }) => {
  const f = await setup()
  await f.ctx.subagents.sendMessage(f.parent, childId, [{ type: 'text', text: 'continue' }], { signal })
  f.next.resolve({ stopReason: 'completed', output, modelReceipt: { ...receipt, permissionDenied: { count: 1, kinds: ['execute'], policy: 'read-only' } } })
  await vi.waitFor(() => expect(edges(f.parent).at(-1)).toMatchObject({ status: 'error', result: { stopReason: 'completed', modelReceipt: { permissionDenied: { count: 1, kinds: ['execute'], policy: 'read-only' } } } }))
})
