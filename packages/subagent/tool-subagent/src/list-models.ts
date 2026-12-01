/** Model-facing discovery of LLM routes available to child Agents. */

import type { Context } from '@deepseek-ai/cordis'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import type { LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { parentAgentOptionsForDelegation, SubagentError } from '@deepseek-ai/dsh-subagent'
import type { ModelSelectionPolicy } from './model-selection.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'

interface ListSubagentModelsRequest {
  readonly provider?: string
  readonly model?: string
}

/** Resolve one registered provider with a model-correctable diagnostic. */
function registeredProvider(
  llm: LlmRuntime,
  policy: ModelSelectionPolicy,
  providerId: string,
): LlmProviderInfo {
  const providers = llm.listProviders()
  const provider = providers.find(candidate => candidate.id === providerId)
  if (provider !== undefined) return provider
  const available = providers
    .filter(candidate => policy.routes.some(route => route.provider === candidate.id))
    .map(candidate => candidate.id)
    .join(', ') || '(none)'
  throw new SubagentError(`LLM provider "${providerId}" is not registered; available providers: ${available}`, 'LLM_PROVIDER_NOT_FOUND')
}

/** Render one advertised or resolved model. */
function modelLine(provider: string, model: { id: string; name: string; description?: string }): string {
  return `${provider}/${model.id} — ${model.name}${model.description === undefined ? '' : `: ${model.description}`}`
}

function allowedExternalModels(provider: SubagentProvider, policy: ModelSelectionPolicy) {
  return (provider.externalModels ?? []).filter(model =>
    policy.routes.some(route => route.provider === provider.name && route.model === model.id))
}

/** List ACP model IDs in provider discovery and use the same admitted catalog for detailed lookups. */
async function listSubagentModels(
  ctx: Context,
  policy: ModelSelectionPolicy,
  request: ListSubagentModelsRequest,
  signal: AbortSignal,
  selectionEnabled: boolean,
): Promise<string> {
  const subagents = ctx.get('subagents')
  const external = selectionEnabled ? subagents?.list().flatMap((name) => {
    const provider = subagents.getProvider(name)
    return provider?.capabilities.externalModel && provider.externalModels !== undefined ? [provider] : []
  }) ?? [] : []
  if (request.model !== undefined && request.provider === undefined) throw new ToolArgsError(['`model` requires `provider`'])
  const backend = external.find(provider => provider.name === request.provider)
  if (backend !== undefined) {
    const allowed = policy.routes.filter(route => route.provider === backend.name)
    if (!allowed.length) throw new Error(`external provider "${backend.name}" is not allowed for this Session`)
    const models = allowedExternalModels(backend, policy)
    if (request.model === undefined) return models.map(model => `${modelLine(backend.name, model)} [external ACP; configured catalog; no OS sandbox guarantee]`).join('\n') || '(no allowed external models)'
    const model = models.find(model => model.id === request.model)
    if (model === undefined) throw new Error(`unknown or forbidden external route "${backend.name}/${request.model}"`)
    return `${modelLine(backend.name, model)} [external ACP; configured catalog; actual model unverified until receipt]\nReasoning efforts:\n${model.efforts.join('\n') || '(none)'}`
  }
  const externalLines = external.flatMap((provider) => {
    const models = allowedExternalModels(provider, policy)
    if (models.length === 0) return []
    return [`${provider.name} — external ACP agent (models: ${models.map(model => model.id).join(', ')}. Call with provider="${provider.name}" for details.)`]
  })
  const llm = ctx.get('llm')
  if (llm === undefined) {
    if (request.provider === undefined && externalLines.length) return externalLines.join('\n')
    throw new ToolContextUnavailableError('cannot discover child LLM routes because the `llm` service is unavailable')
  }
  if (request.provider === undefined) {
    const providers = llm.listProviders()
      .filter(provider => policy.routes.some(route => route.provider === provider.id))
    const lines = [...providers.map(provider => `${provider.id} — ${provider.name}`), ...externalLines]
    return lines.length === 0 ? '(no LLM providers)' : lines.join('\n')
  }
  const allowedRoutes = policy.routes.filter(route => route.provider === request.provider)
  const [firstRoute] = allowedRoutes
  if (firstRoute === undefined) {
    throw new SubagentError(`LLM provider "${request.provider}" is not allowed by the current subagent model selection setting`, 'MODEL_ROUTE_NOT_ALLOWED')
  }
  const provider = registeredProvider(llm, policy, request.provider)
  if (request.model === undefined) {
    const models = selectionEnabled
      ? (await llm.listModels(provider.id)).filter(model => allowedRoutes.some(route => route.model === model.id))
      : [await llm.resolveModelInfo(provider.id, firstRoute.model, signal)]
    signal.throwIfAborted()
    return models.length === 0
      ? `(no advertised models for ${provider.id})`
      : models.map(model => modelLine(provider.id, model)).join('\n')
  }
  if (!allowedRoutes.some(route => route.model === request.model)) {
    throw new SubagentError(`child LLM route "${provider.id}/${request.model}" is not allowed by the current subagent model selection setting`, 'MODEL_ROUTE_NOT_ALLOWED')
  }
  const model = await llm.resolveModelInfo(provider.id, request.model, signal)
  const efforts = model.reasoning?.efforts.map(effort => (
    `${effort.id}${model.reasoning?.defaultEffort === effort.id ? ' (default)' : ''} — ${effort.name}`
    + (effort.description === undefined ? '' : `: ${effort.description}`)
  )).join('\n') || '(no advertised reasoning efforts)'
  return `${modelLine(provider.id, model)}\nReasoning efforts:\n${efforts}`
}

/**
 * Register `list_subagent_models` for one owning delegation-tool instance.
 * @param ctx - Context whose tool registry owns the fixed discovery definition.
 * @param policy - Fixed deployment policy, or a reader of the current calling Agent's permissions.
 */
export function registerListSubagentModels(
  ctx: Context, policy?: ModelSelectionPolicy | ((agent: Agent | undefined) => ModelSelectionPolicy | undefined),
): void {
  ctx.tools.register(defineTool({
    name: 'list_subagent_models',
    description:
      'Discover LLM routes for subagents without changing the current Agent. Call with no arguments to list '
      + 'registered providers, with `provider` to list its advertised models, or with `provider` and `model` '
      + 'to inspect that exact model and its reasoning efforts. Catalog membership is advisory: an adapter may '
      + 'accept an unlisted model id. Use the returned ids with a delegation tool\'s `provider`, `model`, and '
      + '`reasoning_effort` fields. External ACP agents use a configured catalog, not a native LLM adapter; '
       + 'their listing verifies neither actual model use nor OS sandboxing. Only explicitly compatible delegation consumers can dispatch them.',
    parameters: {
      provider: {
        type: 'string',
        description: 'Provider id from the no-argument listing.',
      },
      model: {
        type: 'string',
        description: 'Exact model id; requires provider.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    // Route and model metadata reads do not mutate parent-agent state.
    isConcurrencySafe: () => true,
    execute(args, exec) {
      if (exec.agent === undefined && (policy === undefined || typeof policy === 'function')) {
        throw new ToolContextUnavailableError('list_subagent_models requires a calling agent')
      }
      const request = {
        ...args.provider?.trim() ? { provider: args.provider.trim() } : {},
        ...args.model?.trim() ? { model: args.model.trim() } : {},
      }
      const routes = policy === undefined
        ? ctx.get('subagentModelSelection')?.allowedRoutes()
        : (typeof policy === 'function' ? policy(exec.agent) : policy)?.routes
      if (routes !== undefined) return listSubagentModels(ctx, { routes }, request, exec.signal, true)
      if (exec.agent === undefined) throw new ToolContextUnavailableError('list_subagent_models requires a calling agent')
      const { provider, model } = parentAgentOptionsForDelegation(exec.agent)
      if (provider === undefined || model === undefined) {
        throw new ToolContextUnavailableError('cannot discover child LLM routes without a parent provider and model')
      }
      return listSubagentModels(ctx, { routes: [{ provider, model }] }, request, exec.signal, false)
    },
  }))
}
