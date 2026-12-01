import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SubagentDelegation from '@deepseek-ai/dsh-subagent-delegation'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
/** Default-off settings and per-session model-selection decisions. */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { bindScopeParent, createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as tool from '../src/index.ts'
import { mountScriptedProvider } from './scripted-provider.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import {
  subagentModelSelectionPolicy,
  subagentModelSelectionProjectionDefinition,
} from '../src/model-selection-state.ts'
import { callSubagent, text } from './harness.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const ALLOWED_MODELS = [{ provider: 'alpha', model: 'fast-model' }]

const selectionConfigs = new WeakMap<Context, Awaited<ReturnType<typeof liveConfig>>>()
const subagentConfigs = new WeakMap<Context, Awaited<ReturnType<typeof liveConfig>>>()

/** Read whether one Agent's delegation definition contains route fields. */
function selectable(ctx: Context, agent: Awaited<ReturnType<Context['agents']['create']>>['agent']): boolean {
  const schema = ctx.tools.getAll(agent).find(candidate => candidate.name === 'subagent')
  const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  return properties?.['provider'] !== undefined
    && properties['model'] !== undefined
    && properties['reasoning_effort'] !== undefined
    && ctx.tools.getAll(agent).some(candidate => candidate.name === 'list_subagent_models')
}

const modelSelectionPresets = new WeakMap<Context, ReturnType<typeof createScope>>()

/** Mount the real settings, Agent, provider, and optional preset tool services. */
async function boot(withPreset = true, scripted = false): Promise<Context> {
  const ctx = new Context()

  selectionConfigs.set(ctx, await liveConfig(ctx, SubagentModelSelectionConfig))
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  subagentConfigs.set(ctx, await liveConfig(ctx, SubagentRuntime))
  await ctx.plugin(SubagentDelegation)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  if (scripted) await mountScriptedProvider(ctx, { name: 'scripted' })
  if (withPreset) {
    const preset = createScope(ctx, { preset: 'model-selection-test' })
    await preset.ctx.plugin(tool, {
      provider: scripted ? 'scripted' : 'spawn',
      modelSelectionSettings: true,
    })
    modelSelectionPresets.set(ctx, preset)
  }
  return ctx
}

/** Create one Agent joined to the test's standing preset. */
async function createAgent(ctx: Context, id: string, options: {
  meta?: { parentSession: SessionId; origin: 'subagent' }
  seed?: readonly SessionEvent[]
} = {}) {
  const preset = modelSelectionPresets.get(ctx)
  if (preset === undefined) throw new Error('context has no model-selection preset')
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    ...options,
    setup: (agentCtx) => {
      bindScopeParent(scopeOf(agentCtx)!, scopeOf(preset.ctx)!)
    },
  })
  return handle.agent
}

describe('SubagentModelSelectionConfig', () => {
  it('uses the composed default without a settings provider', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: ALLOWED_MODELS })

    expect(ctx.subagentModelSelection.current()).toEqual({ enabled: true, allowedModels: ALLOWED_MODELS })
    await ctx.fiber.dispose()
  })

  it('defaults off and follows the validated user layer', async () => {
    const ctx = new Context()

    selectionConfigs.set(ctx, await liveConfig(ctx, SubagentModelSelectionConfig))

    expect(ctx.subagentModelSelection.current()).toEqual({ enabled: false, allowedModels: [] })
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    expect(ctx.subagentModelSelection.current()).toEqual({ enabled: true, allowedModels: ALLOWED_MODELS })
    await ctx.fiber.dispose()
  })

  it('rejects duplicate routes, enabled empty settings, and an empty durable policy', async () => {
    const ctx = new Context()

    selectionConfigs.set(ctx, await liveConfig(ctx, SubagentModelSelectionConfig))
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(subagentModelSelectionProjectionDefinition)

    // A stored policy the service cannot apply fails when it is read, not when the profile row is written.
    await selectionConfigs.get(ctx)!.update({ enabled: true, allowedModels: [...ALLOWED_MODELS, ...ALLOWED_MODELS] })
    expect(() => ctx.subagentModelSelection.current()).toThrow('repeats route "alpha/fast-model"')

    await selectionConfigs.get(ctx)!.update({ enabled: true, allowedModels: [] })
    expect(() => ctx.subagentModelSelection.current()).toThrow('enabled subagent model selection requires at least one allowed model')
    await selectionConfigs.get(ctx)!.update({
      enabled: false,
      allowedModels: ALLOWED_MODELS,
    })
    expect(ctx.subagentModelSelection.current()).toEqual({ enabled: false, allowedModels: ALLOWED_MODELS })
    await selectionConfigs.get(ctx)!.update({ allowedModels: [] })
    expect(ctx.subagentModelSelection.current()).toEqual({ enabled: false, allowedModels: [] })

    const invalid = Session.create(SessionId('empty-policy'))
    invalid.append('subagent/model-selection-policy', { allowedModels: [] })
    expect(() => subagentModelSelectionPolicy(ctx.sessionProjections, invalid)).toThrow('requires at least one route')

    const malformed = Session.create(SessionId('malformed-policy'))
    malformed.append('subagent/model-selection-policy', {
      allowedModels: [{ provider: 1, model: 'fast-model' }],
    } as never)
    expect(() => subagentModelSelectionPolicy(ctx.sessionProjections, malformed))
      .toThrow('requires non-empty provider and model ids')
    await ctx.fiber.dispose()
  })

  it('keeps opted-in schemas available when Host selection is toggled for existing sessions', async () => {
    const ctx = await boot()
    const disabled = await createAgent(ctx, 'disabled')
    expect(selectable(ctx, disabled)).toBe(true)
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, disabled.session)).toBeUndefined()

    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    const enabled = await createAgent(ctx, 'enabled')
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, enabled.session)).toEqual(ALLOWED_MODELS)
    expect(selectable(ctx, enabled)).toBe(true)
    expect(selectable(ctx, disabled)).toBe(true)

    await selectionConfigs.get(ctx)!.update({ enabled: false })
    const disabledAgain = await createAgent(ctx, 'disabled-again')
    expect(selectable(ctx, disabledAgain)).toBe(true)
    expect(selectable(ctx, enabled)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('installs a direct Agent setup before Agent publication', async () => {
    const ctx = await boot(false)
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    let prepared: Awaited<ReturnType<Context['agents']['create']>>['agent'] | undefined
    let visibleAtAgentCreated = false
    ctx.on('agent/created', () => {
      visibleAtAgentCreated = prepared !== undefined && selectable(ctx, prepared)
    })

    const handle = await ctx.agents.create({
      sessionId: SessionId('direct-agent-setup'),
      setup: async (agentCtx, agent) => {
        prepared = agent
        const fiber = agentCtx.inject(tool.inject, (runtimeCtx) => {
          return tool.apply(runtimeCtx, {
            provider: 'spawn',
            modelSelectionSettings: true,
          }, agent.session)
        })
        await fiber.await()
      },
    })

    expect(visibleAtAgentCreated).toBe(true)
    expect(selectable(ctx, handle.agent)).toBe(true)
    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('does not copy a standing tool when recording the Session policy triggers a registry refresh', async () => {
    const ctx = await boot()
    try {
      await selectionConfigs.get(ctx)!.update({
        enabled: true,
        allowedModels: ALLOWED_MODELS,
      })
      const preset = modelSelectionPresets.get(ctx)!
      ctx.on('session/event', (_session, event) => {
        if (event.type === 'subagent/model-selection-policy') {
          ctx.emit(scopeTarget({}, scopeOf(preset.ctx)), 'tools/change')
        }
      })
      const register = vi.spyOn(ctx.tools, 'register')

      const agent = await createAgent(ctx, 'policy-refresh')

      expect(selectable(ctx, agent)).toBe(true)
      expect(register.mock.calls.filter(([definition]) => definition.name === 'subagent')).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('still rejects unregistered child targets before child creation', async () => {
    const ctx = await boot()
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: [...ALLOWED_MODELS, { provider: 'unknown-provider', model: 'other-model' }],
    })
    const agent = await createAgent(ctx, 'enforced')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('disallowed-session-route'),
      name: 'subagent',
      arguments: {
        description: 'forced route',
        prompt: 'do it',
        provider: 'unknown-provider',
        model: 'other-model',
      },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/no adapter registered for provider/i)
    await ctx.fiber.dispose()
  })

  it('inherits standing definitions and follows preset reparenting without Agent-owned copies', async () => {
    const ctx = await boot(false)
    const preset = createScope(ctx, { preset: 'standard' })
    const other = createScope(ctx, { preset: 'minimal' })
    await preset.ctx.plugin(tool, {
      provider: 'spawn',
      modelSelectionSettings: true,
    })

    let enabledBinding: ReturnType<typeof bindScopeParent> | undefined
    const createComposed = async (id: string) => ctx.agents.create({
      sessionId: SessionId(id),
      setup: (agentCtx) => {
        const binding = bindScopeParent(scopeOf(agentCtx)!, scopeOf(preset.ctx)!)
        if (id === 'preset-enabled') enabledBinding = binding
      },
    })

    const disabled = await createComposed('preset-disabled')
    expect(selectable(ctx, disabled.agent)).toBe(true)
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    const enabled = await createComposed('preset-enabled')
    expect(selectable(ctx, enabled.agent)).toBe(true)
    expect(selectable(ctx, disabled.agent)).toBe(true)

    enabledBinding!.rebind(scopeOf(other.ctx)!)
    ctx.emit(scopeTarget({}, scopeOf(preset.ctx)), 'tools/change')
    await vi.waitFor(() => { expect(selectable(ctx, enabled.agent)).toBe(false) })
    const next = () => Promise.resolve({ kind: 'enter' as const, messages: [] })
    const payload = {
      agent: enabled.agent,
      messages: [],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }
    await expect(ctx.waterfall(ctx as never, 'agent/pre-step', payload, next))
      .resolves.toEqual({ kind: 'enter', messages: [] })

    enabledBinding!.rebind(scopeOf(preset.ctx)!)
    ctx.emit(scopeTarget({}, scopeOf(preset.ctx)), 'tools/change')
    await vi.waitFor(() => { expect(selectable(ctx, enabled.agent)).toBe(true) })
    await expect(ctx.waterfall(ctx as never, 'agent/pre-step', payload, next))
      .resolves.toEqual({ kind: 'enter', messages: [] })

    await enabled.dispose()
    ctx.emit(scopeTarget({}, scopeOf(preset.ctx)), 'tools/change')
    await disabled.dispose()
    await ctx.fiber.dispose()
  })

  it('retries discovery after a transient settings read without remounting tools', async () => {
    const ctx = await boot()
    try {
      const agent = await createAgent(ctx, 'discovery-retry')
      const definition = ctx.tools.get('list_subagent_models', agent)
      ctx.llm.registerAdapter(['alpha'], new MockAdapter([]))
      vi.spyOn(ctx.subagentModelSelection, 'current')
        .mockImplementationOnce(() => { throw new Error('transient settings read') })
        .mockReturnValue({ enabled: true, allowedModels: ALLOWED_MODELS })
      const list = () => executeToolFixture(ctx, { agent, name: 'list_subagent_models', arguments: {}, callId: ToolCallId('discovery'), signal: new AbortController().signal })
      expect(text(await list())).toContain('transient settings read')
      expect(text(await list())).toContain('alpha')
      expect(ctx.tools.get('list_subagent_models', agent)).toBe(definition)
    } finally { await ctx.fiber.dispose() }
  })

  it('existing parents and children discover and use a newly registered provider from the current Host pool', async () => {
    const ctx = await boot(true, true)
    try {
      await selectionConfigs.get(ctx)!.update({ enabled: true, allowedModels: ALLOWED_MODELS })
      const parent = await createAgent(ctx, 'live-pool-parent')
      const child = await createAgent(ctx, 'live-pool-child', { meta: { parentSession: parent.id, origin: 'subagent' } })
      const list = (agent: typeof parent) => executeToolFixture(ctx, { agent, name: 'list_subagent_models', arguments: {}, callId: ToolCallId('live-discovery'), signal: new AbortController().signal })
      expect(text(await list(parent))).not.toContain('beta')
      ctx.llm.registerAdapter(['beta'], new MockAdapter([textResponse('child finished')]))
      const newRoute = { provider: 'beta', model: 'new-model' }
      await selectionConfigs.get(ctx)!.update({ enabled: true, allowedModels: [newRoute] })
      expect(text(await list(parent))).toContain('beta')
      expect(text(await list(child))).toContain('beta')
      const delegate = () => executeToolFixture(ctx, { agent: parent, name: 'subagent', arguments: {
        description: 'current route', prompt: 'done', ...newRoute,
      }, callId: ToolCallId('live-delegate'), signal: new AbortController().signal })
      const result = await delegate()
      expect(result.isError, text(result)).toBe(false)
      // History is retained as audit data rather than an authorization ceiling.
      expect(subagentModelSelectionPolicy(ctx.sessionProjections, parent.session)).toEqual(ALLOWED_MODELS)
      await selectionConfigs.get(ctx)!.update({ enabled: false })
      expect(text(await list(parent))).toContain('without a parent provider and model')
      expect((await delegate()).isError).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('derived Host pool resolvers are live, validated, detached, and disposed with their owner', async () => {
    const ctx = await boot()
    try {
      let routes = ALLOWED_MODELS
      let ownerCtx!: Context, remove!: () => Promise<void>
      const owner = await ctx.plugin({ inject: ['subagentModelSelection'], apply(child: Context) {
        ownerCtx = child
        remove = child.subagentModelSelection.registerResolver(() => ({ enabled: true, allowedModels: routes }))
      } })
      expect(ctx.subagentModelSelection.current().allowedModels).toEqual(ALLOWED_MODELS)
      routes = [{ provider: 'new-provider', model: 'new-model' }]
      const sampled = ctx.subagentModelSelection.current()
      sampled.allowedModels[0] = { provider: 'local-only', model: 'new-model' }
      expect(ctx.subagentModelSelection.current().allowedModels).toEqual(routes)
      expect(() => ownerCtx.subagentModelSelection.registerResolver(() => sampled)).toThrow('already registered')
      routes = []
      expect(ctx.subagentModelSelection.current()).toEqual({ enabled: true, allowedModels: [] })
      await remove()
      expect(ctx.subagentModelSelection.current().enabled).toBe(false)
      ownerCtx.subagentModelSelection.registerResolver(() => ({ enabled: true, allowedModels: ALLOWED_MODELS }))
      await owner.dispose()
      expect(ctx.subagentModelSelection.current().enabled).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('uses current Host settings for children and restored Sessions while preserving historical policy events', async () => {
    const ctx = await boot()
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    const parent = await createAgent(ctx, 'parent')
    await selectionConfigs.get(ctx)!.update({ enabled: false })
    const child = await createAgent(ctx, 'child', {
      meta: { parentSession: parent.id, origin: 'subagent' },
    })
    expect(selectable(ctx, child)).toBe(true)
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, child.session)).toBeUndefined()

    const orphan = await createAgent(ctx, 'orphan', {
      meta: { parentSession: SessionId('missing-parent'), origin: 'subagent' },
    })
    expect(selectable(ctx, orphan)).toBe(true)

    const enabledSeed = Session.create(SessionId('enabled-seed'))
    enabledSeed.append('subagent/model-selection-policy', { allowedModels: ALLOWED_MODELS })
    const resumedEnabled = await createAgent(ctx, 'resumed-enabled', { seed: enabledSeed.snapshotEvents() })
    expect(selectable(ctx, resumedEnabled)).toBe(true)
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, resumedEnabled.session)).toEqual(ALLOWED_MODELS)

    const oldSeed = Session.create(SessionId('old-seed'), [])
    await selectionConfigs.get(ctx)!.update({
      enabled: true,
      allowedModels: ALLOWED_MODELS,
    })
    const resumedEmpty = await createAgent(ctx, 'resumed-empty', { seed: [] })
    expect(selectable(ctx, resumedEmpty)).toBe(true)
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, resumedEmpty.session)).toEqual(ALLOWED_MODELS)

    const resumedDisabled = await createAgent(ctx, 'resumed-disabled', { seed: oldSeed.snapshotEvents() })
    expect(selectable(ctx, resumedDisabled)).toBe(true)
    expect(subagentModelSelectionPolicy(ctx.sessionProjections, resumedDisabled.session)).toEqual(ALLOWED_MODELS)
    await ctx.fiber.dispose()
  })

  it('requires both the Host setting owner and a scoped standing preset', async () => {
    const withoutSettings = new Context()
    await mountAgentLoopTestDependencies(withoutSettings)
    await mountWorkingDirectoryFixture(withoutSettings)
    await withoutSettings.plugin(SubagentRuntime)
    await withoutSettings.plugin(SubagentDelegation)
    await expect(tool.apply(withoutSettings, {
      provider: 'missing',
      modelSelectionSettings: true,
      maxDepth: 'provider-managed',
    })).rejects.toThrow('requires @deepseek-ai/dsh-tool-subagent/model-selection-settings')
    await withoutSettings.fiber.dispose()

    const withoutAgent = await boot(false)
    await expect(tool.apply(withoutAgent, {
      provider: 'spawn',
      modelSelectionSettings: true,
    })).rejects.toThrow('requires a scoped preset Context')

    await withoutAgent.fiber.dispose()
  })

  it('reads the current Host model pool for a child without requiring its parent Session registry', async () => {
    const ctx = new Context()
    try {
      selectionConfigs.set(ctx, await liveConfig(ctx, SubagentModelSelectionConfig))
      await ctx.plugin(SessionProjectionRegistry)
      await mountWorkingDirectoryFixture(ctx)
      subagentConfigs.set(ctx, await liveConfig(ctx, SubagentRuntime))
      await ctx.plugin(SubagentDelegation)
      const childId = SessionId('child-without-session-registry')
      const child = Session.create(childId, undefined, {
        version: SESSION_FORMAT_VERSION,
        id: childId,
        createdAt: 1,
        isSeeded: false,
        origin: 'subagent',
        parentSession: SessionId('missing-parent'),
      })

      await selectionConfigs.get(ctx)!.update({ enabled: true, allowedModels: ALLOWED_MODELS })
      expect(ctx.subagentDelegation.selectionPolicy(child, true)).toEqual({ routes: ALLOWED_MODELS })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

it('reads the saved default depth at each delegation without remounting the tool', async () => {
  const ctx = await boot(false)
  const depths: Array<number | undefined> = []
  try {
    ctx.subagents.registerProvider({
      name: 'capture-depth',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      start: async (request) => {
        depths.push(request.maxDepth)
        return { id: SessionId(`depth-${depths.length}`),
          result: Promise.resolve({ output: [], stopReason: 'completed' as const }), dispose: async () => {} }
      },
    })
    await ctx.plugin(tool, { provider: 'capture-depth' })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('live-depth-context') })
    const initial = await ctx.systemPrompt.assemble(assembleContextFor(agent))
    expect(initial.contexts.find(part => part.name === 'tool:subagent:depth')?.text)
      .toBe('')
    await callSubagent(ctx, { description: 'first', prompt: 'work' })
    await subagentConfigs.get(ctx)!.update({ maxDepth: 5 })
    const updated = ctx.systemPrompt.refreshContext(initial, assembleContextFor(agent))
    expect(updated.contexts.find(part => part.name === 'tool:subagent:depth')?.text)
      .toBe('')
    await callSubagent(ctx, { description: 'second', prompt: 'work' })
    await subagentConfigs.get(ctx)!.update({ maxDepth: 0 })
    const disabled = ctx.systemPrompt.refreshContext(initial, assembleContextFor(agent))
    expect(disabled.contexts.find(part => part.name === 'tool:subagent:depth')?.text)
      .toBe('Delegation depth for `subagent`: current 0, maximum 0, remaining levels 0. Do not call `subagent` at this depth; carry out the work directly.')
    expect(disabled.sections).toEqual(initial.sections)
    expect(disabled.tools).toEqual(initial.tools)
    await subagentConfigs.get(ctx)!.update({ maxDepth: 2 })
    expect(ctx.systemPrompt.refreshContext(disabled, assembleContextFor(agent))
      .contexts.find(part => part.name === 'tool:subagent:depth')?.text).toBe('')
    await subagentConfigs.get(ctx)!.update({ maxDepth: 0 })
    expect((await callSubagent(ctx, { description: 'disabled', prompt: 'work' })).isError).toBe(true)
    expect(depths).toEqual([1, 5])
  } finally {
    await ctx.fiber.dispose()
  }
})
