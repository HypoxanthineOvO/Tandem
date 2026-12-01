/**
 * Model-facing delegation through one configured `ctx.subagents` provider.
 * Provider lifecycle controls tool registration and context-sensitive schema
 * wording. Every delegation starts a managed activation and returns its child
 * id; the subagent runtime owns result delivery and resource cleanup.
 * @module @deepseek-ai/dsh-tool-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  assertSubagentMaxDepth,
  delegationDepthOf,
} from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type { DelegationModelRequest } from './model-selection.ts'
import { registerListSubagentModels } from './list-models.ts'
import { SubagentPresetSelection, type PresetSelectionRequest } from './preset-selection.ts'
import type { PresetSelectionConfig } from '@deepseek-ai/dsh-subagent-delegation'
import type {} from './model-selection-settings.ts'
import type {} from '@deepseek-ai/dsh-subagent-delegation'

export const name = 'tool-subagent'
export const inject = ['tools', 'subagents', 'systemPrompt', 'sessionProjections', 'subagentDelegation']

// Definition identity keeps shared guidance scoped to the actual visible tools,
// including scoped overrides and independently loaded tool registries.
const delegationTools = new Set<ToolDefinition>()

/** Config: which registered provider this tool delegates to, plus child defaults. */
export interface Config extends PresetSelectionConfig {
  /** The `ctx.subagents` provider name to start runs on (e.g. `spawn`, `acp`). */
  provider: string
  /**
   * Model-facing tool name (default `subagent`). Each loaded instance must use
   * a distinct name.
   */
  toolName?: string | undefined
  /** Register the configured delegation tool; false retains policy, model discovery, and continuity tools. Defaults to true. */
  delegationTool?: boolean | undefined
  /**
   * Opt-in `continuity_commit` tool name. Omitted disables continuity tools on
   * this composition; each continuity-enabled instance must use a distinct name.
   */
  continuityToolName?: string | undefined
  /**
   * Sample the Host `subagent-model-selection` setting for each new top-level
   * Session and inherit that decision in its child Sessions.
   */
  modelSelectionSettings?: boolean | undefined
  modelSelection?: boolean | undefined
  modelDiscovery?: boolean | undefined
  /**
   * Agent options applied to every child; omitted fields use child-loop defaults.
   */
  agentOptions?: AgentOptions | undefined
  /**
   * Maximum child depth: a non-negative safe integer (`0` forbids delegation),
   * or `'provider-managed'` to send no cap. A numeric cap
   * requires the provider's `depthLimit` capability (mount fails loud
   * otherwise). The provider checks the calling agent's current depth at every
   * start; the tool remains model-visible so runtime policy owns rejection.
   * `'provider-managed'` is for an out-of-process provider whose recursion
   * budget belongs to the child runtime or its own deployment. Omission reads
   * the current Host subagent depth setting (default `1`) at each delegation.
   */
  maxDepth?: number | 'provider-managed' | undefined
}

export const Config = z.object({
  provider: z.string().required(),
  toolName: z.string().default('subagent'),
  delegationTool: z.boolean().default(true),
  continuityToolName: z.string().min(1),
  modelSelectionSettings: z.boolean().default(false),
  modelSelection: z.boolean().default(false),
  modelDiscovery: z.boolean().default(false),
  // Prevent Schemastery from materializing omitted agentOptions as `{}`.
  agentOptions: z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }),
  agentPreset: z.string().min(1),
  allowedAgentPresets: (z.array(z.string().min(1)).min(1) as z<string[] | undefined>).default(undefined),
  maxDepth: z.union([z.natural().max(Number.MAX_SAFE_INTEGER), z.const('provider-managed' as const)]),
})

/**
 * Model-facing wording from the provider's conversation-history descriptor
 * ({@link SubagentProvider.inheritsParentContext}).
 * A fresh child needs a standalone prompt; a forked child already sees the
 * conversation's completed turns — telling the model to restate everything
 * (or, worse, that the child "does not see this conversation") would be false
 * for a fork.
 * @param inheritsConversation - whether the child's conversation is seeded
 *   with the parent's completed turns; this says nothing about tool, service,
 *   scope, or authority inheritance.
 * @returns the tool `description` and the `prompt` parameter description.
 */
function providerWording(inheritsConversation: boolean): { description: string; promptDescription: string } {
  if (inheritsConversation) {
    return {
      description:
        'Delegate a task to a subagent that inherits this conversation: a child agent seeded with all '
        + 'completed turns so far (it does not see the current in-flight turn). Use this when the subtask '
        + 'builds on this conversation\'s context — a follow-up analysis, '
        + 'a review, a continuation — without consuming this conversation\'s context for the work itself. '
        + 'You receive its result, not its intermediate steps.',
      promptDescription:
        'The task for the subagent. It already sees this conversation\'s completed turns, so build on them '
        + 'freely and state only what is new.',
    }
  }
  return {
    description:
      'Delegate a self-contained task to a subagent (a separate agent that works in its own context) '
      + 'to offload focused, independent work — research, a scoped '
      + 'implementation, an analysis — so it does not consume this conversation\'s context. The subagent '
      + 'returns its result, not its intermediate steps.',
    promptDescription:
      'The complete, self-contained task for the subagent. It does not share this '
      + 'conversation\'s context, so include everything it needs.',
  }
}

/**
 * Install one delegation-tool composition.
 * Standing preset choices are validated for each Agent before its tool is installed.
 * @param ctx - Context that owns the registrations.
 * @param config - delegation-tool configuration.
 * @param session - unpublished Session supplied by a direct Agent setup; omit for a standing composition.
 */
export async function apply(ctx: Context, config: Config, session?: Session): Promise<void> {
  for (const field of ['persona', 'toolFilter']) {
    if (Object.hasOwn(config, field)) {
      throw new Error(`tool-subagent: ${field} is no longer supported; configure persona and tool plugins in an Agent Preset and select it with agentPreset (spawn only)`)
    }
  }
  const presets = new SubagentPresetSelection(config)
  if (presets.configured && ctx.get('agentPresets') === undefined) {
    throw new Error('tool-subagent: agent preset selection requires the agent-presets service')
  }
  // Direct apply() bypasses Schemastery's numeric constraints. A direct-apply
  // omission stays capless (the schema default only runs through the loader).
  if (config.maxDepth !== 'provider-managed') assertSubagentMaxDepth(config.maxDepth)
  const agentOptions = config.agentOptions !== undefined && Object.values(config.agentOptions).some(value => value !== undefined)
    ? config.agentOptions : undefined
  const toolName = config.toolName ?? 'subagent'

  const modelSelectionCapable = config.modelSelectionSettings === true || config.modelSelection === true
  const delegation = ctx.subagentDelegation

  const assertSubagentProviderConfiguration = (subagentProvider: SubagentProvider): void => {
    presets.assertProvider(subagentProvider)
    if (ctx.subagents.resolveMaxDepth(config.maxDepth) !== undefined && !subagentProvider.capabilities.depthLimit) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" cannot enforce maxDepth (no depthLimit capability) — `
        + 'set maxDepth: \'provider-managed\' to leave the recursion budget to the provider',
      )
    }
    if (agentOptions !== undefined && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child agentOptions`,
      )
    }
    if (modelSelectionCapable && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child model selection`,
      )
    }

  }

  // Validate provider-owned config outside the optional LLM binding so an
  // invalid provider always rejects its registration or this plugin's load.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider) assertSubagentProviderConfiguration(subagentProvider)
  })
  const initialProvider = ctx.subagents.getProvider(config.provider)
  if (initialProvider !== undefined) assertSubagentProviderConfiguration(initialProvider)

  const install = (runtimeCtx: Context): void => {
    const modelSelectionEnabled = modelSelectionCapable
    const delegationPolicy = delegation.register({
      provider: config.provider,
      ...config.agentPreset === undefined ? {} : { agentPreset: config.agentPreset },
      ...config.allowedAgentPresets === undefined ? {} : { allowedAgentPresets: config.allowedAgentPresets },
      ...agentOptions === undefined ? {} : { agentOptions },
      ...config.maxDepth === undefined ? {} : { maxDepth: config.maxDepth },
      modelSelectionSettings: modelSelectionCapable,
      enforceHostModelPool: modelSelectionCapable,
    }, runtimeCtx)
    if (modelSelectionCapable && (config.modelDiscovery === true || config.modelSelectionSettings === true)) {
      registerListSubagentModels(runtimeCtx, agent => agent === undefined ? undefined : delegation.selectionPolicy(agent.session, true))
    } else if (config.modelDiscovery === true) {
      registerListSubagentModels(runtimeCtx)
    }
    const decisionParameters = {
      base_rev: { type: 'number', description: 'Ledger revision this change is based on; omission uses this branch’s latest read or injected revision.' },
      patch: {
        type: 'array', required: true,
        description: 'Field changes as {key,before,after} objects.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            key: { type: 'string', required: true },
            before: { type: 'json' },
            after: { type: 'json' },
          },
        },
      },
      reason: { type: 'string', required: true, description: 'One-line explanation recorded in the ledger and pending review.' },
      proposal: { type: 'boolean', description: 'Submit as a cross-scope proposal for main-line confirmation.' },
    } as const
    const continuityPrepare = defineTool({
      name: config.continuityToolName === undefined ? 'continuity_prepare_DISABLED'
        : config.continuityToolName === 'continuity_commit' ? 'continuity_prepare' : `${config.continuityToolName}_prepare`,
      description: 'Freeze a decision preview for the human in this branch without submitting it. Copy the returned display text '
        + 'verbatim as your entire visible reply; wait for the human to confirm that preview in their next message.',
      parameters: decisionParameters,
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { display: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: value.display ?? '' }],
      },
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('连续性预览仅供受管支线使用。')
        const preview = await runtimeCtx.subagents.continuity.prepare({
          ...args.base_rev === undefined ? {} : { baseRev: args.base_rev },
          patch: args.patch.map(item => ({ key: item.key, before: item.before ?? null, after: item.after ?? null })),
          reason: args.reason,
          ...args.proposal === undefined ? {} : { proposal: args.proposal },
        }, exec.agent.id)
        return { display: preview.displayText }
      },
    })
    const continuityCommit = defineTool({
      name: config.continuityToolName ?? 'continuity_commit_DISABLED',
      description: 'Submit the exact decision the human confirmed after a continuity preview. This also applies to proposals.',
      parameters: {
        event_id: { type: 'string', required: true, description: 'Stable caller event id; identical retries are idempotent.' },
        ...decisionParameters,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            eventId: { type: 'string' },
            decisionId: { type: 'string' },
            rev: { type: 'number' },
            state: { type: 'string' },
            conflictKeys: { type: 'array', items: { type: 'string' } },
            currentRev: { type: 'number' },
            inboxId: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `连续性决议 ${String(value.eventId)}：${String(value.state)}` }],
        presentationMeta: (_args, value) => ({ state: String(value.state), conflictKeys: (value.conflictKeys ?? []).map(item => String(item)) }),
      },
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('连续性提交仅供受管支线使用，当前没有调用会话。')
        return await runtimeCtx.subagents.continuity.commit({
          eventId: args.event_id,
          ...args.base_rev === undefined ? {} : { baseRev: args.base_rev },
          actor: { kind: 'agent', id: exec.agent.id },
          source: { sessionId: exec.agent.id, turnId: String(exec.agent.session.seq) },
          patch: args.patch.map(item => ({ key: item.key, before: item.before ?? null, after: item.after ?? null })),
          reason: args.reason,
          at: Date.now(),
          ...args.proposal === undefined ? {} : { proposal: args.proposal },
        }).then(receipt => ({
          eventId: receipt.eventId,
          decisionId: receipt.decisionId ?? '',
          rev: receipt.rev ?? 0,
          state: receipt.state,
          conflictKeys: receipt.conflictKeys === undefined ? [] : [...receipt.conflictKeys],
          currentRev: receipt.currentRev ?? 0,
          inboxId: receipt.inboxId ?? '',
        }))
      },
    })
    const continuityRead = defineTool({
      name: config.continuityToolName === undefined ? 'continuity_read_DISABLED' : `${config.continuityToolName}_read`,
      description: 'Read current continuity ledger fields and register them as the active decision read set.',
      parameters: {
        keys: { type: 'array', required: true, items: { type: 'string' }, description: 'Normalized ledger keys.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            values: { type: 'string' },
            rev: { type: 'number' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `连续性账本版本：${String(value.rev)}\n${value.values}` }],
      },
      async execute(args, exec) {
        if (exec.agent === undefined) throw new Error('连续性读取仅供受管支线使用，当前没有调用会话。')
        const result = await runtimeCtx.subagents.continuity.read(args.keys, exec.agent.id)
        return { values: JSON.stringify(result.values), rev: result.rev }
      },
    })
    if (config.continuityToolName !== undefined) {
      runtimeCtx.effect(() => {
        const disposePrepare = runtimeCtx.tools.register(continuityPrepare)
        const disposeCommit = runtimeCtx.tools.register(continuityCommit)
        const disposeRead = runtimeCtx.tools.register(continuityRead)
        return () => {
          disposeRead()
          disposeCommit()
          disposePrepare()
        }
      }, 'tool-subagent.continuity()')
    }
    if (config.delegationTool === false) return
    // Load order and HMR replacement can change provider availability while
    // this fiber remains active.
    let mounted: { subagentProvider: SubagentProvider; definition: ToolDefinition; disposeTool: () => void } | undefined
    const mount = (subagentProvider: SubagentProvider): void => {
      assertSubagentProviderConfiguration(subagentProvider)
      const wording = providerWording(subagentProvider.inheritsParentContext)
      const choiceDescription = modelSelectionEnabled && subagentProvider.inheritsParentContext
        ? ' Changing the route can prevent provider-side reuse of the inherited conversation prefix.' : ''
      const routeDefaults = modelSelectionEnabled && subagentProvider.agentRouteDefaults !== undefined
        ? " Omitted route fields use this provider's route defaults." : ''
      const definition = defineTool({
        name: toolName,
        description: wording.description
          + ' This tool starts an independently managed subagent and immediately returns its id. The runtime notifies you when it finishes.'
          + (subagentProvider.prepareContinuable !== undefined
            ? ' The child reports results with `send_message`; use `send_message` to steer it while running or continue its conversation after it finishes.'
            : ' The completion notice includes its final answer. This backend does not accept follow-up messages.')
          + choiceDescription + routeDefaults,
        parameters: {
          cwd: {
            type: 'string',
            description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it. Later directory changes in either agent are independent.',
          },
          description: {
            type: 'string',
            required: true,
            description: 'A short (3-5 word) description of the delegated task, for display.',
          },
          name: {
            type: 'string',
            description: 'Choose a unique sibling name, or omit for an automatic name.',
          },
          prompt: {
            type: 'string',
            required: true,
            description: wording.promptDescription,
          },
          ...presets.choices === undefined ? {} : {
            agent_preset: {
              type: 'string' as const,
              enum: [...presets.choices],
              description: presets.description,
            },
          },
          ...modelSelectionEnabled ? {
            provider: {
              type: 'string' as const,
              description: 'LLM provider id for the subagent. Set it with `model` only when the task requires a specific model.'
                + (config.modelDiscovery === true ? ' Use a provider id listed by `list_subagent_models`.' : ''),
            },
            model: {
              type: 'string' as const,
              description: 'Exact model id paired with the selected provider.',
            },
            reasoning_effort: {
              type: 'string' as const,
              description: 'Reasoning effort id; requires `provider` and `model`. Omit to use that model\'s default effort.',
            },
          } : {},

        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'activation' },
              subagentId: { type: 'string', required: true },
              name: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const parent = exec.agent
          if (!parent) {
            // Non-agent callers provide no parent for delegation ownership.
            throw new Error('subagent tool requires a calling agent (exec.agent was undefined)')
          }

          const presetRequest = args as PresetSelectionRequest
          const agentPreset = presetRequest.agent_preset === undefined ? undefined : presets.resolve(presetRequest)
          const raw = args as DelegationModelRequest
          const modelRequest = {
            ...raw.provider ? { provider: raw.provider } : {},
            ...raw.model ? { model: raw.model } : {},
            ...raw.reasoning_effort ? { reasoning_effort: raw.reasoning_effort } : {},
          }
          const spec = await delegation.resolve(parent, {
            source: 'tool',
            prompt: args.prompt,
            label: args.description,
            ...(args.name === undefined ? {} : { name: args.name }),
            ...args.cwd === undefined ? {} : { cwd: args.cwd },
            ...agentPreset === undefined ? {} : { agentPreset },
            ...modelRequest.provider === undefined ? {} : { provider: modelRequest.provider },
            ...modelRequest.model === undefined ? {} : { model: modelRequest.model },
            ...modelRequest.reasoning_effort === undefined ? {} : { reasoningEffort: modelRequest.reasoning_effort },
          }, delegationPolicy, exec.signal)
          const started = await delegation.start(spec, exec.signal, exec.parent === undefined && toolName === 'delegate' ? { batchCallId: exec.callId } : {})
          return { kind: 'activation' as const, subagentId: started.childId, name: started.name }
        },
      })
      // Standing presets may refer to themselves or later declarations; metadata becomes
      // available after validation without reinstalling an Agent-owned tool definition.
      const presetParameter = (definition.parameters as { properties: { agent_preset?: { description: string } } }).properties.agent_preset
      if (presetParameter) Object.defineProperty(presetParameter, 'description', { enumerable: true, get: () => presets.description })
      const disposeTool = runtimeCtx.effect(() => {
        const unregister = runtimeCtx.tools.register(definition)
        delegationTools.add(definition)
        return () => {
          delegationTools.delete(definition)
          unregister()
        }
      })
      // oxlint-disable-next-line typescript/no-misused-promises -- Tool and guidance disposal are synchronous.
      mounted = { subagentProvider, definition, disposeTool }
    }

    // Register listeners before checking presence so no synchronous change is missed.
    runtimeCtx.on('subagent/provider-added', (subagentProvider) => {
      if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
    })
    runtimeCtx.on('subagent/provider-removed', (name) => {
      if (name !== config.provider || mounted === undefined) return
      mounted.disposeTool()
      mounted = undefined
    })
    const present = runtimeCtx.subagents.getProvider(config.provider)
    if (present !== undefined) {
      mount(present)
    } else {
      // A backend fiber may activate later; a misspelled provider remains visible in this log.
      runtimeCtx.logger.info(`subagent provider "${config.provider}" not registered yet; the "${config.toolName ?? 'subagent'}" tool will register when it appears`)
    }
    runtimeCtx.systemPrompt.section({
      name: `tool:${toolName}`,
      order: runtimeCtx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: (context) => {
        if (mounted === undefined) return ''
        const visible = [...delegationTools]
          .filter(tool => runtimeCtx.tools.get(tool.name, context.scope) === tool)
          .map(tool => tool.name)
          .sort()
        if (visible[0] !== toolName) return ''
        const names = visible.map(name => `\`${name}\``).join(' or ')
        return `Start independent delegations with ${names} together in one assistant message and continue useful work while they run.`
      },
    })
    runtimeCtx.systemPrompt.context({
      name: `tool:${toolName}:depth`,
      order: runtimeCtx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
      text: (context) => {
        if (context.agent === undefined || mounted === undefined
          || runtimeCtx.tools.get(toolName, context.scope) !== mounted.definition) return ''
        const maxDepth = runtimeCtx.subagents.resolveMaxDepth(config.maxDepth)
        if (maxDepth === undefined) return ''
        const depth = delegationDepthOf(context.agent)
        if (depth < maxDepth) return ''
        return `Delegation depth for \`${toolName}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0.`
          + ` Do not call \`${toolName}\` at this depth; carry out the work directly.`
      },
    })
  }

  const compositionScope = scopeOf(ctx)
  if (presets.configured && (session !== undefined || compositionScope === undefined)) await presets.validate(ctx)
  if (config.modelSelectionSettings === true && ctx.get('subagentModelSelection') === undefined) {
    throw new Error('tool-subagent: `modelSelectionSettings` requires @deepseek-ai/dsh-tool-subagent/model-selection-settings in the Host scope')
  }
  if (config.modelSelectionSettings === true && compositionScope === undefined) {
    throw new Error('tool-subagent: standing `modelSelectionSettings` requires a scoped preset Context')
  }
  if (session !== undefined && config.modelSelectionSettings === true) delegation.selectionPolicy(session, true)
  if (presets.configured && session === undefined && compositionScope !== undefined) {
    // Validate references only after the enclosing preset tree has finished mounting.
    ctx.on('agent/created', async () => { await presets.validate(ctx) })
  }
  // Standing registrations follow the preset's live tool capability source; no Agent-owned
  // copy can outlive a removed preset tool or retain an obsolete Host model pool.
  install(ctx)
}
