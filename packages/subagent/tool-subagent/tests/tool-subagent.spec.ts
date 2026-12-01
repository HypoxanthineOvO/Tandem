import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SubagentDelegation from '@deepseek-ai/dsh-subagent-delegation'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { ToolCallId, ReasoningEffortId, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { SubagentPromptRequest } from '@deepseek-ai/dsh-subagent'
import { loadStoredSession } from '../../subagent/tests/persistence-helpers.ts'
import { TestSessionQuery } from '../../subagent/tests/test-session-query.ts'
import * as mock from './scripted-provider.ts'
import * as tool from '../src/index.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  callSubagent,
  disposeSetupProvider,
  ownContext,
  modelSelectionSetupAgent,
  setup,
  testToolSignal,
  text,
} from './harness.ts'

/** Create a package-test context with the tool's required projection seam. */
async function projectedContext(): Promise<Context> {
  const ctx = ownContext(new Context())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

/** Read the model-visible delegation paragraphs, excluding empty sections. */
async function delegationGuidance(ctx: Context, agent?: Agent): Promise<string[]> {
  const assembly = await ctx.systemPrompt.assemble(agent === undefined ? undefined : assembleContextFor(agent))
  return assembly.sections.map(section => section.text).filter(text => text.startsWith('Start independent delegations'))
}

/**
 * Drives the REAL plugin body: mounts `dsh-tool-subagent` on a real
 * `ToolRuntime` + `SubagentRuntime`, with a package-local scripted child
 * boundary, and invokes the registered `subagent` tool through
 * `ctx.tools.execute`. Everything downstream of the child boundary is the
 * shipping code path.
 */

describe('dsh-tool-subagent', () => {
  it('defaults delegationTool to true and rejects a non-boolean configuration', () => {
    expect(tool.Config({ provider: 'mock' }).delegationTool).toBe(true)
    expect(() => tool.Config(JSON.parse('{"provider":"mock","delegationTool":"false"}'))).toThrow()
  })

  it.each(['subagent', 'subagent_fork'])('omits %s while retaining executable continuity tools', async (toolName) => {
    const ctx = await setup({
      provider: 'mock', toolName, delegationTool: false, continuityToolName: 'continuity_commit',
    })
    const agent = modelSelectionSetupAgent(ctx)
    expect(ctx.tools.getAll(agent).map(schema => schema.name).sort())
      .toEqual(['continuity_commit', 'continuity_commit_read', 'continuity_prepare'])
    expect(await delegationGuidance(ctx, agent)).toEqual([])
    const result = await executeToolFixture(ctx, {
      agent, name: 'continuity_commit_read', arguments: { keys: [] },
      signal: testToolSignal, callId: ToolCallId('continuity-only-read'),
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('尚未绑定为受管支线')
  })

  it('loads continuity-only configuration through Loader and withdraws its tools on disposal', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    await mock.mountScriptedProvider(ctx, { name: 'mock' })
    await ctx.plugin(Loader)
    ctx.loader.builtins['test-tool-subagent'] = tool
    const rows = JSON.parse(readFileSync(
      new URL('./fixtures/continuity-only.cordis.yml', import.meta.url), 'utf8',
    )) as EntryOptions[]
    for (const row of rows) await ctx.loader.create(row)
    await ctx.loader.await()
    expect(ctx.tools.getAll().map(schema => schema.name).sort())
      .toEqual(['continuity_commit', 'continuity_commit_read', 'continuity_prepare'])
    await ctx.loader.resolve('continuity-only').fiber!.dispose()
    expect(ctx.tools.getAll()).toEqual([])
  })

  it('retains model discovery when only the delegation tool is disabled', async () => {
    const ctx = await setup({
      provider: 'mock', delegationTool: false, continuityToolName: 'continuity_commit', withModelSelection: true,
    })
    const agent = modelSelectionSetupAgent(ctx)
    expect(ctx.tools.getAll(agent).map(schema => schema.name).sort())
      .toEqual(['continuity_commit', 'continuity_commit_read', 'continuity_prepare', 'list_subagent_models'])
    expect(await delegationGuidance(ctx, agent)).toEqual([])
  })

  it('keeps continuity tools visible, explains unbound/main calls, and resolves omitted base_rev per branch', async () => {
    const ctx = await setup({ provider: 'mock', continuityToolName: 'decision' })
    const main = modelSelectionSetupAgent(ctx)
    const child = (await ctx.agents.create({ sessionId: SessionId('tool-branch') })).agent
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(true)
    const schemas = JSON.stringify(ctx.tools.getAll(main))
    const commitSchema = ctx.tools.getAll(main).find(schema => schema.name === 'decision')!
    expect((commitSchema.parameters as { required?: string[] }).required).not.toContain('base_rev')
    const invoke = (agent: Agent, name: string, args: object) => executeToolFixture(ctx, {
      agent, name, arguments: args, signal: testToolSignal, callId: ToolCallId(`continuity-${agent.id}-${name}`),
    })
    const input = { event_id: 'tool-decision', patch: [{ key: 'notes.value', before: null, after: 'yes' }], reason: 'confirmed' }
    const unbound = await invoke(main, 'decision', input)
    expect(unbound.isError).toBe(true)
    expect(text(unbound)).toContain('尚未绑定为受管支线')
    ctx.subagents.continuity.bind(main, child.id)
    const rejectedMain = await invoke(main, 'decision_read', { keys: [] })
    expect(rejectedMain.isError).toBe(true)
    expect(text(rejectedMain)).toContain('这是主线会话')
    const read = await invoke(child, 'decision_read', { keys: ['notes.value'] })
    expect(read.isError).toBe(false)
    expect(text(read)).toMatchInlineSnapshot(`
      "连续性账本版本：0
      {\"notes.value\":null}"
    `)
    const unconfirmed = await invoke(child, 'decision', input)
    expect(text(unconfirmed)).toMatchInlineSnapshot('"连续性决议 tool-decision：confirmation-required"')
    child.session.append('turn/start', { turn: 1 })
    const prepared = await invoke(child, 'decision_prepare', { patch: input.patch, reason: input.reason })
    expect(prepared.isError).toBe(false)
    const preview = child.session.snapshotEvents().findLast(event => event.type === 'continuity/preview')
    if (preview?.type !== 'continuity/preview') throw new Error('expected a durable decision preview')
    expect(text(prepared)).toBe(preview.data.displayText)
    child.session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: preview.data.displayText }],
        source: { kind: 'model', provider: 'mock', model: 'test' } }),
    }, { surfaceOp: 'append' })
    child.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const confirmationSource = { kind: 'user' as const, rpcId: 'tool-browser-rpc', viaBrowserPeer: true as const, humanConfirmation: true as const }
    const user = createUserMessage({ content: [{ type: 'text', text: preview.data.confirmationText }], source: confirmationSource })
    child.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [user] })
    child.session.append('turn/start', { turn: 2 })
    child.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    child.session.append('user/message', user, { surfaceOp: 'append' })
    const committed = await invoke(child, 'decision', input)
    expect(committed.isError).toBe(false)
    expect(text(committed)).toMatchInlineSnapshot('"连续性决议 tool-decision：committed-local"')
    expect(JSON.stringify(ctx.tools.getAll(main))).toBe(schemas)
  })

  it('rejects configured child agent options at mount when the provider cannot apply them', async () => {
    await expect(setup(
      { provider: 'mock', maxDepth: 'provider-managed', agentOptions: { model: 'configured-model' } },
      { capabilities: { agentOptions: false } },
    )).rejects.toThrow('does not support child agentOptions')
  })

  it('starts a managed subagent and returns its id without collecting its output', async () => {
    const ctx = await setup({ provider: 'mock' }, { reply: 'child says hi' })
    const result = await callSubagent(ctx, {
      description: 'do a thing',
      prompt: 'go research X',
    })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected subagent success')
    expect(result.value).toHaveProperty('kind', 'activation')
    expect(result.value).toHaveProperty('subagentId', expect.any(String))
    expect(text(result)).toMatch(/^started subagent /)
  })

  it('resolves an explicit child directory without changing the parent directory', async () => {
    let childCwd: string | undefined
    const ctx = await setup({ provider: 'mock' }, {
      onStart: (request) => { childCwd = request.cwd },
    })
    const parent = modelSelectionSetupAgent(ctx)
    const parentCwd = ctx.workingDirectory.get(parent.session)
    try {
      const result = await callSubagent(ctx, {
        description: 'inspect packages',
        prompt: 'list the packages',
        cwd: 'packages',
      }, { agent: parent })
      expect(result.isError).toBe(false)
      expect(childCwd).toBe(path.resolve(parentCwd, 'packages'))
      expect(ctx.workingDirectory.get(parent.session)).toBe(parentCwd)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('exposes only task inputs without scheduling controls', async () => {
    const ctx = await setup({ provider: 'mock' })
    const schema = ctx.tools.getAll().find(s => s.name === 'subagent')
    const props = (schema!.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual([
      'cwd',
      'description',
      'name',
      'prompt',
    ])
    expect(schema!.description).not.toContain('job_output')
  })

  it('classifies delegations as concurrency-safe', async () => {
    const ctx = await setup({ provider: 'mock' })
    expect(new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) }).executionMode({
      signal: testToolSignal,
      callId: ToolCallId('subagent-first'),
      name: 'subagent',
      arguments: { description: 'do work', prompt: 'Reply OK' },
    })).toEqual({ kind: 'parallel' })
    expect(new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) }).executionMode({
      signal: testToolSignal,
      callId: ToolCallId('subagent-second'),
      name: 'subagent',
      arguments: { description: 'do work', prompt: 'Reply OK' },
    })).toEqual({ kind: 'parallel' })
  })

  it('overlaps sibling delegations dispatched concurrently', async () => {
    // Two children each block until both have started: hidden serialization
    // in the tool body, registry pipeline, or provider start path would
    // deadlock here instead of passing silently.
    const started: string[] = []
    let releaseBoth!: () => void
    const bothStarted = new Promise<void>((resolve) => { releaseBoth = resolve })
    const ctx = await setup({ provider: 'mock' }, {
      onStart: (request: SubagentStartRequest) => {
        started.push(request.label ?? '(unlabeled)')
        if (started.length === 2) releaseBoth()
        return bothStarted
      },
    })
    const results = await Promise.all([
      callSubagent(ctx, { description: 'first', prompt: 'p1' }),
      callSubagent(ctx, { description: 'second', prompt: 'p2' }),
    ])
    expect(started.sort()).toEqual(['first', 'second'])
    for (const result of results) expect(result.isError).toBe(false)
  })

  it('registers under a configurable toolName so multiple providers can coexist', async () => {
    // The defining multi-provider use case: two loads, two distinct tool names,
    // each bound to a different provider — the tool registry rejects duplicate
    // names, so a configurable name is what makes this work.
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    await mock.mountScriptedProvider(ctx, { name: 'spawn', reply: 'from spawn' })
    await mock.mountScriptedProvider(ctx, { name: 'acp', reply: 'from acp' })
    await ctx.plugin(tool, { provider: 'spawn', toolName: 'subagent' })
    await ctx.plugin(tool, { provider: 'acp', toolName: 'subagent_acp' })

    const names = ctx.tools.getAll().map(s => s.name).filter(n => n.startsWith('subagent')).sort()
    expect(names).toEqual(['subagent', 'subagent_acp'])

    const parent = (await ctx.agents.create({ sessionId: SessionId('multi-provider-parent') })).agent
    const viaSpawn = await executeToolFixture(ctx, { signal: testToolSignal, callId: ToolCallId('c-spawn'), name: 'subagent', arguments: { description: 'd', prompt: 'p' }, agent: parent })
    const viaAcp = await executeToolFixture(ctx, { signal: testToolSignal, callId: ToolCallId('c-acp'), name: 'subagent_acp', arguments: { description: 'd', prompt: 'p' }, agent: parent })
    expect(text(viaSpawn)).toMatch(/^started subagent /)
    expect(text(viaAcp)).toMatch(/^started subagent /)
  })

  it('skips startup when cancellation wins asynchronous route preflight', async () => {
    const started = vi.fn()
    const ctx = await setup({
      provider: 'mock',
      agentOptions: { provider: 'alpha', model: 'selected-model' },
    }, { onStart: started })
    const parent = modelSelectionSetupAgent(ctx)
    const adapter = new MockAdapter([])
    let releasePreflight!: () => void
    const preflightGate = new Promise<void>((resolve) => { releasePreflight = resolve })
    const resolveModel = vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => {
      await preflightGate
      return { provider, id: model, name: model }
    })
    ctx.llm.registerAdapter(['alpha'], adapter)
    const controller = new AbortController()

    const resultPromise = callSubagent(ctx, {
      description: 'cancelled selection',
      prompt: 'do it',
    }, { agent: parent, signal: controller.signal })
    await vi.waitFor(() => { expect(resolveModel).toHaveBeenCalledOnce() })
    controller.abort()
    releasePreflight()
    const result = await resultPromise

    expect(result.isError).toBe(true)
    expect(started).not.toHaveBeenCalled()
  })

  it('rejects startup when the provider changes during asynchronous route preflight', async () => {
    const oldStart = vi.fn()
    const replacementStart = vi.fn(async (): Promise<never> => { throw new Error('replacement provider must not start') })
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      maxDepth: 'provider-managed',
    }, {
      agentRouteDefaults: { provider: 'alpha', model: 'selected-model' },
      onStart: oldStart,
    })
    const adapter = new MockAdapter([])
    let releasePreflight!: () => void
    const preflightGate = new Promise<void>((resolve) => { releasePreflight = resolve })
    const resolveModel = vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => {
      await preflightGate
      return { provider, id: model, name: model }
    })
    ctx.llm.registerAdapter(['alpha'], adapter)

    const pending = callSubagent(ctx, {
      description: 'swapped provider',
      prompt: 'do it',
      provider: 'alpha',
      model: 'selected-model',
    })
    await vi.waitFor(() => { expect(resolveModel).toHaveBeenCalledOnce() })
    await disposeSetupProvider(ctx)
    ctx.subagents.registerProvider({
      name: 'mock',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      agentRouteDefaults: { provider: 'beta', model: 'replacement-model' },
      start: replacementStart,
    })
    releasePreflight()

    const result = await pending
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('changed while resolving the child LLM route')
    expect(oldStart).not.toHaveBeenCalled()
    expect(replacementStart).not.toHaveBeenCalled()
  })

  it('merges model overrides over provider-owned route defaults before preflight', async () => {
    let seen: SubagentStartRequest | undefined
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      agentOptions: { reasoningEffort: ReasoningEffortId('high'), maxTokens: 321 },
      maxDepth: 'provider-managed',
    }, {
      agentRouteDefaults: { provider: 'alpha', model: 'child-model' },
      onStart: (request) => { seen = request },
    })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], {
      efforts: [{ id: ReasoningEffortId('high'), name: 'High' }],
    }))

    await callSubagent(ctx, {
      description: 'd',
      prompt: 'p',
      provider: 'alpha',
      model: 'child-model',
    })
    expect(ctx.tools.getAll(modelSelectionSetupAgent(ctx)).find(schema => schema.name === 'subagent')?.description)
      .toContain('this provider\'s route defaults')
    expect(seen?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'child-model',
      reasoningEffort: undefined,
      maxTokens: 321,
    })
  })

  it('does not inherit parent effort for a provider-owned route default', async () => {
    let seen: SubagentStartRequest | undefined
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      parentAgentOptions: {
        provider: 'alpha',
        model: 'child-model',
        reasoningEffort: ReasoningEffortId('high'),
      },
      maxDepth: 'provider-managed',
    }, {
      agentRouteDefaults: { provider: 'alpha', model: 'child-model' },
      onStart: (request) => { seen = request },
    })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([]))
    const parent = modelSelectionSetupAgent(ctx)

    const result = await callSubagent(ctx, {
      description: 'd',
      prompt: 'p',
      provider: 'alpha',
      model: 'child-model',
    }, { agent: parent })

    if (result.isError) throw new Error(text(result))
    expect(result.isError).toBe(false)
    expect(seen?.agentOptions).toEqual({ provider: 'alpha', model: 'child-model' })
  })

  it('defaults toolName and omits agentOptions when apply() is called directly (schema bypass)', async () => {
    // `ctx.plugin` validates+defaults config first (toolName→'subagent', the
    // agentOptions object→{}), so the runtime `?? 'subagent'` fallback and the
    // no-agentOptions branch are only reachable via a direct apply() that
    // bypasses schemastery — the same pattern acp-agent uses for its defaults.
    let seen: { agentOptions?: unknown } | undefined
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'bare',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async (request) => {
        seen = request
        return {
          id: SessionId('bare-child'),
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
    })
    // Direct apply with only `provider` — no toolName, no agentOptions.
    await tool.apply(ctx, { maxDepth: 'provider-managed', provider: 'bare' })
    await new Promise(r => setTimeout(r, 10))

    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(true)
    await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(seen?.agentOptions).toBeUndefined()
  })

  it('fails loud when invoked without a calling agent', async () => {
    const ctx = await setup({ provider: 'mock' })
    const result = await callSubagent(ctx, { description: 'd', prompt: 'p' }, { agent: undefined })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('requires a calling agent')
  })

  it('registers when the provider appears LATER — no load-order requirement (Loader starts siblings concurrently)', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    // Tool first: no provider yet — the tool must be absent, not broken.
    // Direct apply (schema bypass): also covers the waiting-note's default
    // toolName fallback, which validated config pre-fills.
    await tool.apply(ctx, { provider: 'mock' })
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(false)
    // Backend arrives (as a delayed sibling fiber would): the tool appears.
    await mock.mountScriptedProvider(ctx, { name: 'mock', reply: 'late but fine' })
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(true)
    const result = await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(text(result)).toMatch(/^started subagent /)
  })

  it('keeps continuable guidance empty while its provider is absent', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    await tool.apply(ctx, {
      provider: 'later-continuable',
      maxDepth: 'provider-managed',
    })

    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.find(section => section.name === 'tool:subagent')?.text).toBe('')
    expect(ctx.tools.getAll().some(schema => schema.name === 'subagent')).toBe(false)
  })

  it('shares delegation guidance across visible tools as providers and plugin fibers change', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    const forkTool = await ctx.plugin(tool, { provider: 'fork', toolName: 'subagent_fork' })
    const spawnTool = await ctx.plugin(tool, { provider: 'spawn' })
    expect(await delegationGuidance(ctx)).toEqual([])

    const forkProvider = await mock.mountScriptedProvider(ctx, { name: 'fork', inheritsParentContext: true })
    expect(await delegationGuidance(ctx)).toEqual([
      'Start independent delegations with `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])
    await mock.mountScriptedProvider(ctx, { name: 'spawn' })
    expect(await delegationGuidance(ctx)).toEqual([
      'Start independent delegations with `subagent` or `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])

    await forkProvider.dispose()
    expect(await delegationGuidance(ctx)).toEqual([
      'Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.',
    ])
    await mock.mountScriptedProvider(ctx, { name: 'fork', inheritsParentContext: true })
    await spawnTool.dispose()
    expect(await delegationGuidance(ctx)).toEqual([
      'Start independent delegations with `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])
    await forkTool.dispose()
    expect(await delegationGuidance(ctx)).toEqual([])
  })

  it('shares guidance only among the viewing agent\'s visible delegation definitions', async () => {
    const ctx = await setup({ provider: 'mock' })
    await ctx.plugin(tool, { provider: 'mock', toolName: 'subagent_fork' })
    const unrelated = await setup({ provider: 'mock', toolName: 'other_delegate' })
    const parent = (await ctx.agents.create({ sessionId: SessionId('guidance-parent') })).agent
    const peer = (await ctx.agents.create({ sessionId: SessionId('guidance-peer') })).agent
    const showSpawn = parent.ctx.tools.restrict({ deny: ['subagent'] })
    expect(await delegationGuidance(ctx, parent)).toEqual([
      'Start independent delegations with `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])
    expect(await delegationGuidance(ctx, peer)).toEqual([
      'Start independent delegations with `subagent` or `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])
    expect(await delegationGuidance(unrelated)).toEqual([
      'Start independent delegations with `other_delegate` together in one assistant message and continue useful work while they run.',
    ])
    showSpawn()

    const scoped = await parent.ctx.plugin(tool, { provider: 'mock', toolName: 'subagent' })
    expect(await delegationGuidance(ctx, parent)).toEqual([
      'Start independent delegations with `subagent` or `subagent_fork` together in one assistant message and continue useful work while they run.',
    ])
    await scoped.dispose()
    parent.ctx.tools.restrict({ deny: ['subagent', 'subagent_fork'] })
    expect(await delegationGuidance(ctx, parent)).toEqual([])
  })

  it('mirrors the provider lifecycle: gone on backend dispose, re-derived wording on re-registration', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    const backend = await mock.mountScriptedProvider(ctx, { name: 'mock' }) // fresh conversation (descriptor: false)
    await ctx.plugin(tool, { provider: 'mock' })
    expect(ctx.tools.getAll().find(s => s.name === 'subagent')!.description).toContain('works in its own context')

    // Backend unloads (HMR shape): the tool must not outlive its provider.
    await backend.dispose()
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(false)

    // Backend reloads with a DIFFERENT conversation-history descriptor: the wording is re-derived
    // from the fresh provider, not served stale from the first mount.
    await mock.mountScriptedProvider(ctx, { name: 'mock', inheritsParentContext: true })
    expect(ctx.tools.getAll().find(s => s.name === 'subagent')!.description).toContain('inherits this conversation')
  })

  it('the tool PLUGIN fiber owns its lifecycle listeners: disposal unmounts, and a disposed fiber never zombie-mounts', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)

    // Arm 1: a mounted tool and its prompt section die with the plugin fiber;
    // the provider survives.
    ctx.subagents.registerProvider({
      name: 'continuable',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async () => { throw new Error('lifecycle test does not start a child') },
      prepareContinuable: async () => ({}),
    })
    const mounted = await ctx.plugin(tool, {
      provider: 'continuable',
      maxDepth: 'provider-managed',
    })
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(true)
    expect((await ctx.systemPrompt.assemble()).sections.some(s => s.name === 'tool:subagent')).toBe(true)
    await mounted.dispose()
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(false)
    expect((await ctx.systemPrompt.assemble()).sections.some(s => s.name === 'tool:subagent')).toBe(false)
    expect(ctx.subagents.getProvider('continuable')).toBeDefined()

    // Arm 2: a fiber disposed while WAITING must not react to the provider
    // arriving later — a surviving listener would re-register a tool that no
    // live plugin owns (the zombie mount).
    const waiting = await ctx.plugin(tool, { provider: 'later', toolName: 'subagent_later' })
    await waiting.dispose()
    await mock.mountScriptedProvider(ctx, { name: 'later' })
    expect(ctx.tools.getAll().some(s => s.name === 'subagent_later')).toBe(false)
  })

  it('ignores lifecycle events for OTHER providers', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    await mock.mountScriptedProvider(ctx, { name: 'mock' })
    await ctx.plugin(tool, { provider: 'mock' })
    // An unrelated provider registering (added-event with another name) and
    // unregistering (removed-event with another name) must not touch the tool.
    const other = await mock.mountScriptedProvider(ctx, { name: 'other', inheritsParentContext: true })
    expect(ctx.tools.getAll().filter(s => s.name === 'subagent')).toHaveLength(1)
    expect(ctx.tools.getAll().find(s => s.name === 'subagent')!.description).toContain('works in its own context')
    await other.dispose()
    expect(ctx.tools.getAll().some(s => s.name === 'subagent')).toBe(true)
  })

  it('derives spawn-shaped wording from a fresh-conversation provider (default mock)', async () => {
    const ctx = await setup({ provider: 'mock' })
    const schema = ctx.tools.getAll().find(s => s.name === 'subagent')!
    expect(schema.description).toContain('works in its own context')
    const props = (schema.parameters as { properties: Record<string, { description: string }> }).properties
    expect(props['prompt']!.description).toContain('include everything it needs')
  })

  it('derives inherited-context wording from a seeded-conversation provider', async () => {
    const ctx = await setup({
      provider: 'mock',
      toolName: 'subagent',
    }, { inheritsParentContext: true })
    const schema = ctx.tools.getAll().find(s => s.name === 'subagent')!
    expect(schema.description).toContain('inherits this conversation')
    expect(schema.description).not.toContain('does not see this conversation')
    expect(schema.description).not.toContain('can prevent provider-side reuse of the inherited conversation prefix')
    const props = (schema.parameters as { properties: Record<string, { description: string }> }).properties
    expect(props['prompt']!.description).toContain('completed turns')
  })

  it('skips provider startup for an already-aborted signal', async () => {
    const sawAborted = vi.fn()
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'spy',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async (request) => {
        if (request.signal.aborted) sawAborted()
        throw new Error('start aborted')
      },
    })
    await ctx.plugin(tool, { provider: 'spy', maxDepth: 'provider-managed' })

    const controller = new AbortController()
    controller.abort() // already aborted BEFORE the tool runs
    const result = await callSubagent(ctx, { description: 'd', prompt: 'p' }, { signal: controller.signal })
    expect(sawAborted).not.toHaveBeenCalled()
    expect(result.isError).toBe(true)
    expect(result.error).toEqual({
      message: 'tool call aborted before dispatch',
      info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
    })
  })

  it('tools depend on the service: no `subagent` tool without ctx.subagents', async () => {
    const ctx = await projectedContext()
    // No SubagentRuntime mounted. The tool injects its required services so its
    // apply never runs; the tool is absent rather than half-registered.
    let booted = true
    try {
      await ctx.plugin(tool, { provider: 'mock' })
      await new Promise(r => setTimeout(r, 20))
    } catch {
      booted = false
    }
    // Either it never booted, or it booted but registered no tool.
    const present = ctx.get('tools')?.getAll().some(s => s.name === 'subagent') ?? false
    expect(booted && present).toBe(false)
  })

  it('has the namespace-plugin export shape (no stray default) so the Loader keeps name/inject/Config/apply', () => {
    // Postmortem 0001 guard: this plugin HAS an explicit `inject`, so
    // a stray `export default apply` would collapse the module via
    // `unwrapExports` (`exports.default ?? exports`), DROP `inject`, and crash at
    // load with "cannot get property … without inject". Guard the shape directly.
    expect('default' in tool).toBe(false)
    expect(tool.name).toBe('tool-subagent')
    expect(tool.inject).toEqual(['tools', 'subagents', 'systemPrompt', 'sessionProjections', 'subagentDelegation'])

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(tool) as Record<string, unknown>
    expect(unwrapped).toBe(tool)
    expect(unwrapped.name).toBe('tool-subagent')
    expect(unwrapped.inject).toEqual(['tools', 'subagents', 'systemPrompt', 'sessionProjections', 'subagentDelegation'])
    expect(typeof unwrapped.apply).toBe('function')
    expect(unwrapped.Config).toBeDefined()
  })

  it('passes maxDepth config through to the start request', async () => {
    let seen: { maxDepth?: number } | undefined
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'capture2',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: true },
      inheritsParentContext: false,
      start: async (request) => {
        seen = request
        return {
          id: SessionId('capture2-child'),
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
    })
    await ctx.plugin(tool, {
      provider: 'capture2',
      maxDepth: 2,
    })

    await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(seen?.maxDepth).toBe(2)
  })

  it.each([
    { label: 'a string', value: '1' as unknown as number },
    { label: 'NaN', value: Number.NaN },
    { label: 'positive infinity', value: Number.POSITIVE_INFINITY },
    { label: 'negative infinity', value: Number.NEGATIVE_INFINITY },
    { label: 'a negative integer', value: -1 },
    { label: 'a fractional number', value: 1.5 },
    { label: 'negative zero', value: -0 },
    { label: 'an unsafe integer', value: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects maxDepth=$label when the plugin loads', async ({ value }) => {
    await expect(setup({ provider: 'mock', maxDepth: value }))
      .rejects.toThrow()
  })

  it('validates maxDepth when apply() is invoked directly without Schemastery', async () => {
    const ctx = await projectedContext()
    await expect(tool.apply(ctx, {
      provider: 'unused',
      maxDepth: Number.NaN,
    })).rejects.toThrow('subagent maxDepth must be a non-negative safe integer')
  })

  it.each([
    { persona: 'Child persona' },
    { toolFilter: { deny: ['subagent'] } },
    { toolFilter: {} },
    { persona: undefined },
  ])('rejects removed composition configuration at plugin load: %j', async (removed) => {
    await expect(setup({ provider: 'mock', ...removed }))
      .rejects.toThrow(/no longer supported; configure persona and tool plugins in an Agent Preset/)
  })

  it('an omitted agentOptions does not materialize an empty object onto the request', async () => {
    // An omitted `agentOptions` materializes `{}` without the forced default,
    // which reads as present and puts a dishonest `agentOptions: {}` on every
    // start request.
    let seen: { agentOptions?: unknown } | undefined
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'capture4',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async (request) => {
        seen = request
        return {
          id: SessionId('capture4-child'),
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
    })
    await ctx.plugin(tool, { provider: 'capture4', maxDepth: 'provider-managed' })
    await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(seen).toBeDefined()
    expect(seen).not.toHaveProperty('agentOptions')
  })

})

describe('dsh-tool-subagent local activation', () => {
  const fixtures: { ctx: Context; root: string }[] = []
  afterEach(async () => {
    for (const { ctx, root } of fixtures.splice(0)) {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  /** Boot the continuable stack; confirmation tests compose the public services through Loader. */
  async function continuableSetup(confirmationAdapter?: MockAdapter) {
    const ctx = new Context()
    const root = mkdtempSync(path.join(tmpdir(), 'dsh-tool-subagent-continuable-'))
    fixtures.push({ ctx, root })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root })
    await ctx.plugin(AgentLoop, { agents: [] })
    await mountWorkingDirectoryFixture(ctx)
    if (confirmationAdapter === undefined) {
      await ctx.plugin(SubagentRuntime)
      await ctx.plugin(SubagentDelegation)
      await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
      await ctx.plugin(tool, { provider: 'spawn' })
    } else {
      await ctx.plugin(TestSessionQuery)
      await ctx.plugin(Loader)
      Object.assign(ctx.loader.builtins, { subagents: SubagentRuntime, delegation: SubagentDelegation, spawn: SubagentSpawn, tool })
      await ctx.loader.create({ name: 'cordis:subagents', config: { continuityAutoBind: true } })
      await ctx.loader.create({ name: 'cordis:delegation' })
      await ctx.loader.create({ name: 'cordis:spawn', config: { providerName: 'spawn' } })
      await ctx.loader.create({ name: 'cordis:tool', config: { provider: 'spawn', delegationTool: false, continuityToolName: 'continuity_commit' } })
      await ctx.loader.await()
    }
    ctx.llm.registerAdapter(['mock'], confirmationAdapter ?? new MockAdapter([textResponse('continuable answer')]))
    const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
    return { ctx, parent }
  }

  it.each(['missing commit confirmation', 'missing proposal confirmation', 'forged browser body', 'answer API echo', 'exact browser reply'] as const)(
    'recognizes continuity confirmation through the admitted child turn: %s', async (variant) => {
      const signal = testToolSignal
      const decision = { base_rev: 0, patch: [{ key: 'notes.target', before: null, after: 'approved' }],
        reason: 'Check child confirmation', proposal: variant !== 'missing commit confirmation' }
      const prepare = !variant.startsWith('missing')
      const eventId = 'child-decision'
      const showPreview = ({ messages }: Parameters<MockAdapter['stream']>[0]) => {
        const result = messages.findLast(message => message.role === 'tool' && message.source.callId === ToolCallId('prepare'))
        const text = result?.content[0]
        if (text?.type !== 'text') throw new Error('expected continuity preview text')
        return textResponse(text.text)
      }
      const adapter = new MockAdapter([
        textResponse('delegated answer'),
        ...(prepare ? [toolCallResponse('prepare', 'continuity_prepare', decision), showPreview] : []),
        toolCallResponse('submit', 'continuity_commit', { event_id: eventId, ...decision }),
        textResponse('done'),
      ])
      const { ctx, parent } = await continuableSetup(adapter)
      function makePeer(id: string): RemoteInvocation['peer'] {
        return { id: id as RemoteInvocation['peer']['id'], ctx, principal: { kind: 'owner' }, interactions: 'answer', signal, dispose: async () => {} }
      }
      const browser = makePeer('browser')
      const api = makePeer('api')
      ctx.provide('connection', { browserPeer: browser } as never)
      function prompt(peer: RemoteInvocation['peer'], request: SubagentPromptRequest) {
        return ctx.extend({ invocation: {
          request: { namespace: 'subagents', method: 'prompt', args: {} }, service: 'subagents', signal, peer,
          uplink: async function* () {},
        } satisfies RemoteInvocation }).subagents.prompt(request, signal)
      }
      const run = await ctx.subagents.startActivation({ provider: 'spawn', label: 'continuity child', delivery: 'caller',
        request: { parent, prompt: [{ type: 'text', text: 'Check a decision' }] }, signal })
      async function childEvents() {
        await vi.waitFor(() => expect(ctx.agents.get(run.childId)).toBeUndefined(), { timeout: 5_000 })
        return (await loadStoredSession(ctx.sessionPersistence, run.childId)).events
      }
      await run.result
      await childEvents()
      const request = { parentSessionId: parent.id, childSessionId: run.childId, mode: 'continuable', delivery: 'queue' } as const
      let line = 'Check without confirming.'
      let frozen: { previewId: string; digest: string } | undefined
      if (prepare) {
        await prompt(browser, { ...request, requestId: 'prepare-input' as SubagentPromptRequest['requestId'], content: [{ type: 'text', text: 'Prepare a decision' }] })
        const event = (await childEvents()).findLast(event => event.type === 'continuity/preview')
        if (event === undefined) throw new Error('expected persisted continuity preview')
        frozen = event.data
        line = event.data.confirmationText
      }
      const requestId = 'decision-input' as SubagentPromptRequest['requestId']
      const heading = { type: 'text' as const, text: '〔用户｜直接消息〕\n' }
      const content = variant === 'forged browser body' ? [heading, { type: 'text' as const, text: line }]
        : [{ type: 'text' as const, text: line }]
      const { messageId } = await prompt(variant === 'answer API echo' ? api : browser, { ...request, requestId, content })
      const events = await childEvents()
      const queued = events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []).find(message => message.id === messageId)
      const admitted = events.filter(event => event.type === 'user/message').find(event => event.data.id === messageId)?.data
      expect(queued).toMatchObject({ source: { kind: 'user', rpcId: requestId }, attributionV1: { senderKind: 'human', recipientSessionId: run.childId } })
      expect(queued?.content).toEqual([heading, ...content])
      expect(admitted).toEqual(queued)
      if (variant === 'answer API echo') expect(queued?.source).not.toHaveProperty('viaBrowserPeer')
      else expect(queued?.source).toHaveProperty('viaBrowserPeer', true)
      const accepted = variant === 'exact browser reply'
      if (accepted) expect(queued?.source).toHaveProperty('humanConfirmation', true)
      else expect(queued?.source).not.toHaveProperty('humanConfirmation')
      expect(events.filter(event => event.type === 'tool/result').find(event => event.data.message.source.callId === ToolCallId('submit'))?.data.message)
        .toMatchObject({ isError: false, content: [{ type: 'text', text: `连续性决议 ${eventId}：${accepted ? 'deferred' : 'confirmation-required'}` }] })
      const transactions = parent.session.snapshotEvents().flatMap(event => event.type === 'continuity/transaction' ? [event.data] : [])
      if (accepted) expect(transactions).toMatchObject([{ decision: { status: 'proposed' }, confirmation: {
        previewId: frozen?.previewId, digest: frozen?.digest, userMessageId: messageId, confirmationRpcId: requestId,
      } }])
      else expect(transactions).toEqual([])
    },
  )

  it('classifies local activations concurrency-safe', async () => {
    const { ctx } = await continuableSetup()
    expect(new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) }).executionMode({
      signal: testToolSignal,
      callId: ToolCallId('subagent-continuable'),
      name: 'subagent',
      arguments: { description: 'do work', prompt: 'Reply OK' },
    })).toEqual({ kind: 'parallel' })
  })

  it('starts a local activation and returns only its durable id', async () => {
    const { ctx, parent } = await continuableSetup()
    const schema = ctx.tools.getAll().find(s => s.name === 'subagent')!
    // Continuable delegation has no Task, so the schema promises no collection.
    expect(schema.description).not.toContain('job_output')
    expect(schema.description).not.toContain('job_kill')
    expect(schema.description).toContain('send_message')
    expect(schema.description).toContain('steer it while running')
    expect(schema.description).not.toContain('send_message` starts a later turn')
    expect(schema.description).toContain('immediately returns its id')
    expect(schema.description).not.toContain('never poll or wait on it')
    const properties = (schema.parameters as {
      properties: Record<string, { description?: string }>
    }).properties
    expect(properties.run_in_background).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(parent))
    const guidance = assembly.sections.find(section => section.name === 'tool:subagent')
    expect(guidance?.text).toBe('Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.')

    const started = await callSubagent(
      ctx,
      { description: 'continuable work', prompt: 'dig in' },
      { agent: parent },
    )
    expect(started.isError).toBe(false)
    expect(text(started)).toMatch(/^started subagent \S+$/)
    const value = started.isError ? undefined : started.value
    if (value === null || typeof value !== 'object' || !('subagentId' in value) || typeof value.subagentId !== 'string') {
      throw new Error('Expected the delegated Session id')
    }
    const childId = value.subagentId
    // No Task was created for the continuable child.

    await vi.waitFor(() => {
      expect(ctx.agents.get(SessionId(childId!))).toBeUndefined()
    }, { timeout: 5_000 })
    // The child id names a durable session carrying its continuation descriptor.
    const loaded = await loadStoredSession(ctx.sessionPersistence, SessionId(childId!))
    expect(loaded.events.some(event => event.type === 'subagent/descriptor')).toBe(true)
    expect(loaded.events.some(event => event.type === 'assistant/message')).toBe(true)
  })

  it('hides continuable guidance when the current agent cannot see the tool', async () => {
    const { ctx, parent } = await continuableSetup()
    parent.ctx.tools.restrict({ deny: ['subagent'] })

    expect(ctx.tools.get('subagent', parent)).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(parent))
    expect(assembly.sections.find(section => section.name === 'tool:subagent')?.text).toBe('')
  })

  it('isolates a cancelled continuable preparation from a concurrent sibling', async () => {
    const { ctx, parent } = await continuableSetup()
    const bothPreparing = Promise.withResolvers<undefined>()
    const releasePreparations = Promise.withResolvers<undefined>()
    const cancelled = new AbortController()
    let preparationCount = 0
    let cancelledChildId: ReturnType<typeof SessionId> | undefined
    let survivingChildId: ReturnType<typeof SessionId> | undefined
    ctx.subagents.registerProvider({
      name: 'gated',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      start: async () => { throw new Error('continuable policy must not start a one-shot child') },
      prepareContinuable: async (request) => {
        preparationCount += 1
        if (request.signal === cancelled.signal) cancelledChildId = request.sessionId
        else survivingChildId = request.sessionId
        if (preparationCount === 2) bothPreparing.resolve(undefined)
        await releasePreparations.promise
        return {}
      },
    })
    await tool.apply(ctx, {
      provider: 'gated',
      toolName: 'subagent_gated',
      maxDepth: 3,
    })

    const execute = (callId: string, description: string, signal: AbortSignal) => executeToolFixture(ctx, {
      signal,
      callId: ToolCallId(callId),
      name: 'subagent_gated',
      arguments: { description, prompt: 'work' },
      agent: parent,
    })
    const cancelledResult = execute('continuable-cancelled', 'cancelled sibling', cancelled.signal)
    const survivingResult = execute('continuable-surviving', 'surviving sibling', testToolSignal)
    await bothPreparing.promise
    cancelled.abort()
    releasePreparations.resolve(undefined)

    const [failed, succeeded] = await Promise.all([cancelledResult, survivingResult])
    expect(preparationCount).toBe(2)
    expect(failed.isError).toBe(true)
    expect(succeeded.isError).toBe(false)
    expect(cancelledChildId).toBeDefined()
    expect(survivingChildId).toBeDefined()
    expect(ctx.agents.get(cancelledChildId!)).toBeUndefined()
    await expect(loadStoredSession(ctx.sessionPersistence, cancelledChildId!)).rejects.toThrow(/not found/)

    expect(succeeded.isError ? undefined : succeeded.value).toMatchObject({
      kind: 'activation',
      subagentId: survivingChildId,
    })
    await vi.waitFor(() => {
      expect(ctx.agents.get(survivingChildId!)).toBeUndefined()
    }, { timeout: 5_000 })
    const loaded = await loadStoredSession(ctx.sessionPersistence, survivingChildId!)
    expect(loaded.events.some(event => event.type === 'subagent/descriptor')).toBe(true)
    expect(loaded.events.some(event => event.type === 'assistant/message')).toBe(true)
  })

})

describe('depth budget configuration', () => {
  /** Mount the tool over a request-capturing provider with full capabilities. */
  async function captureSetup(config: Omit<NonNullable<Parameters<typeof tool.Config>[0]>, 'provider'> = {}) {
    const requests: SubagentStartRequest[] = []
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'capture',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      start: async (request) => {
        requests.push(request)
        return {
          id: SessionId(`capture-child-${requests.length}`),
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
    })
    await ctx.plugin(tool, { provider: 'capture', ...config })
    return { ctx, requests }
  }

  it('defaults maxDepth to 1 and forwards it in the start request', async () => {
    const { ctx, requests } = await captureSetup()
    await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(requests[0]?.label).toBe('d')
    expect(requests[0]?.maxDepth).toBe(1)
  })

  it('rejects a numeric maxDepth on a provider without the depthLimit capability at mount', async () => {
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'no-depth',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async () => { throw new Error('unreachable') },
    })
    await expect(ctx.plugin(tool, { provider: 'no-depth' }))
      .rejects.toThrow(/provider-managed/)
  })

  it("'provider-managed' omits the cap so a capability-less provider mounts and starts", async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await projectedContext()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentDelegation)
    ctx.subagents.registerProvider({
      name: 'external',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      start: async (request) => {
        requests.push(request)
        return {
          id: SessionId('external-child'),
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
    })
    await ctx.plugin(tool, { provider: 'external', maxDepth: 'provider-managed' })
    await callSubagent(ctx, { description: 'd', prompt: 'p' })
    expect(requests[0]?.maxDepth).toBeUndefined()
  })
})
