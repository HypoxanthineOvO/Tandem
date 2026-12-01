import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
/** Shared delegation resolution and activation, independent of visible tool definitions. */
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  assertSubagentMaxDepth, parentAgentOptionsForDelegation, resolveChildDepth,
} from '@deepseek-ai/dsh-subagent'
import type { SubagentActivation, SubagentProvider } from '@deepseek-ai/dsh-subagent'
import {
  assertAllowedModelSelection, hasConfiguredLlmSelection, hasDelegationModelRequest,
  preflightChildLlmRoute, requestedAgentOptions,
} from './model-selection.ts'
import type { AllowedModelRoute, ModelSelectionPolicy } from './model-selection.ts'
import {
  recordSubagentModelSelection, subagentModelSelectionPolicy,
  subagentModelSelectionProjectionDefinition,
} from './model-selection-state.ts'
import { SubagentPresetSelection } from './preset-selection.ts'
import type {} from './model-selection-settings.ts'
import type {} from '@deepseek-ai/dsh-tools'
import type {
  DelegationConfig, DelegationPolicy, DelegationRequest, DelegationRoute, DelegationSpec,
  DelegationStartHooks, DelegationTarget, ResolvedDelegation,
} from './types.ts'

export type { DelegationConfig, DelegationPolicy, DelegationRequest, DelegationSpec, DelegationRoute, DelegationTarget, DelegationStartHooks } from './types.ts'
export type { PresetSelectionConfig, PresetSelectionRequest } from './preset-selection.ts'
export { SubagentPresetSelection } from './preset-selection.ts'
export { SubagentModelSelectionConfig } from './model-selection-settings.ts'
export type { SubagentModelSelectionSettings, ModelSelectionSettingsConfig } from './model-selection-settings.ts'
export * from './model-selection.ts'
export * from './model-selection-state.ts'

interface RegisteredPolicy {
  readonly config: DelegationConfig
  readonly presets: SubagentPresetSelection
  readonly owner: Context
  registered: boolean
  holders: number
}

/** Expected refusal while resolving or starting a delegation. */
export class DelegationError extends HarnessError {
  constructor(message: string, code: 'UNREGISTERED_POLICY' | 'INVALID_SPEC' | 'UNSUPPORTED_CAPABILITY' | 'UNAUTHORIZED' | 'route-unavailable' | 'route-no-longer-available', options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'DelegationError'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Shared native dispatch; no tool must be visible for consumers to use it. */
    subagentDelegation: SubagentDelegation
  }
}

/** Service Definition and Provider for all native delegation consumers. */
export default class SubagentDelegation extends Service {
  static inject = ['subagents', 'sessionProjections']
  private readonly policies = new Map<DelegationPolicy, RegisteredPolicy>()
  private readonly specs = new WeakMap<DelegationSpec, ResolvedDelegation>()
  private readonly reserved = new Map<SessionId, { signal: AbortSignal; before?: DelegationStartHooks['beforeChildStart'] }>()

  protected async [Service.init](): Promise<void> {
    await this.ctx.sessionProjections.register<'subagentModelSelectionPolicy', AllowedModelRoute[] | null>(subagentModelSelectionProjectionDefinition)
  }


  constructor(ctx: Context) {
    super(ctx, 'subagentDelegation')
    ctx.on('agent/created', async ({ agent }) => {
      for (const entry of this.policies.values()) {
        if (entry.registered && entry.config.modelSelectionSettings === true && this.belongsToOwner(entry, agent)) {
          this.selectionPolicy(agent.session, true)
        }
      }
      const reservation = this.reserved.get(agent.id)
      if (reservation === undefined) return
      reservation.signal.throwIfAborted()
      await reservation.before?.(agent, reservation.signal)
      reservation.signal.throwIfAborted()
    })
  }

  /**
   * Register deployment permissions with reversible Context ownership. Unknown providers may
   * register later; incompatible available providers reject immediately.
   * @param config - Explicit backend, preset, route-selection and depth permissions.
   * @param owner - Plugin Context that owns and disposes the registration.
   * @returns An instance-local policy token; disposal revokes future resolve/start operations.
   */
  register(config: DelegationConfig, owner: Context): DelegationPolicy {
    if (config.maxDepth !== 'provider-managed') assertSubagentMaxDepth(config.maxDepth)
    const detached: DelegationConfig = {
      ...config,
      ...config.externalProviders === undefined ? {} : { externalProviders: [...config.externalProviders] },
      ...config.agentOptions === undefined ? {} : { agentOptions: { ...config.agentOptions } },
      ...config.allowedAgentPresets === undefined ? {} : { allowedAgentPresets: [...config.allowedAgentPresets] },
      ...config.modelSelectionPolicy === undefined ? {} : {
        modelSelectionPolicy: { routes: config.modelSelectionPolicy.routes.map(route => ({ ...route })) },
      },
    }
    const entry: RegisteredPolicy = {
      config: detached, presets: new SubagentPresetSelection(detached), owner, registered: true, holders: 0,
    }
    const validate = (provider: SubagentProvider): void => {
      if (provider.name === config.provider || provider.name === config.forkProvider) this.assertProvider(entry, provider)
    }
    for (const name of [config.provider, ...config.forkProvider === undefined ? [] : [config.forkProvider]]) {
      const provider = this.ctx.subagents.getProvider(name)
      if (provider !== undefined) validate(provider)
    }
    owner.on('subagent/provider-added', validate)
    const policy = Object.freeze({ token: Symbol('delegation-policy') })
    owner.effect(() => {
      this.policies.set(policy, entry)
      return () => {
        entry.registered = false
        if (entry.holders === 0) this.policies.delete(policy)
      }
    })
    return policy
  }

  /**
   * Retain an accepted holder-owned operation through consumer reload.
   * @param policy - Active deployment registration to retain before its owner unloads.
   * @returns Idempotent release; revoked registrations disappear after the last release.
   */
  retain(policy: DelegationPolicy): () => void {
    const entry = this.policies.get(policy)
    if (entry === undefined || !entry.registered) throw new DelegationError('delegation configuration is not registered', 'UNREGISTERED_POLICY')
    entry.holders += 1
    let released = false
    return () => {
      if (released) return
      released = true
      entry.holders -= 1
      if (!entry.registered && entry.holders === 0) this.policies.delete(policy)
    }
  }

  private belongsToOwner(entry: RegisteredPolicy, parent: Agent): boolean {
    const scope = scopeOf(entry.owner)
    return scope === undefined || (this.ctx.get('tools')?.scopesFor(scopeOf(parent.ctx)) ?? scopeChainOf(scopeOf(parent.ctx))).includes(scope)
  }

  private expectPolicy(policy: DelegationPolicy, parent: Agent): RegisteredPolicy {
    const entry = this.policies.get(policy)
    if (entry === undefined) throw new DelegationError('delegation configuration is not registered', 'UNREGISTERED_POLICY')
    if (!this.belongsToOwner(entry, parent)) {
      throw new DelegationError('delegation configuration does not belong to the calling agent', 'UNAUTHORIZED')
    }
    return entry
  }

  private assertProvider(entry: RegisteredPolicy, provider: SubagentProvider): void {
    const { config, presets } = entry
    presets.assertProvider(provider)
    if (this.ctx.subagents.resolveMaxDepth(config.maxDepth) !== undefined && !provider.capabilities.depthLimit) {
      throw new Error(`tool-subagent: provider "${provider.name}" cannot enforce maxDepth (no depthLimit capability) — set maxDepth: 'provider-managed' to leave the recursion budget to the provider`)
    }
    if (config.agentOptions !== undefined && !provider.capabilities.agentOptions) {
      throw new Error(`tool-subagent: provider "${provider.name}" does not support child agentOptions`)
    }
    if ((config.modelSelectionEnabled === true || config.modelSelectionSettings === true) && !provider.capabilities.agentOptions) {
      throw new Error(`tool-subagent: provider "${provider.name}" does not support child model selection`)
    }
  }

  /**
   * Read the current Host model pool for every opted-in Session, including restored children.
   * Historical policy events remain audit records; they do not hide newly configured routes.
   * @param target - Session receiving delegation permissions.
   * @param enabled - Whether the deployment opts into Host setting sampling.
   * @returns Captured selection permission, or undefined for a fixed-route composition.
   */
  selectionPolicy(target: Session, enabled: boolean): ModelSelectionPolicy | undefined {
    if (!enabled) return undefined
    const settings = this.ctx.get('subagentModelSelection')
    const allowedModels = settings?.allowedRoutes()
    if (allowedModels?.length) recordSubagentModelSelection(this.ctx.sessionProjections, target, allowedModels)
    return allowedModels === undefined ? undefined : { routes: allowedModels }
  }

  private validateAdmission(resolved: ResolvedDelegation, signal: AbortSignal): Promise<void> {
    const entry = this.expectPolicy(resolved.policy, resolved.parent)
    if (this.ctx.subagents.getProvider(resolved.provider.name) !== resolved.provider) {
      throw new DelegationError(`backend "${resolved.provider.name}" was withdrawn or replaced`, 'route-no-longer-available')
    }
    resolveChildDepth(resolved.parent, this.ctx.subagents.resolveMaxDepth(entry.config.maxDepth))
    return resolved.revalidate(signal)
  }

  /**
   * Describe the verified target of an unconsumed resolution.
   * @param spec - Result from this service's resolve method.
   * @returns The frozen target descriptor; not evidence of a model request.
   */
  targetOf(spec: DelegationSpec): DelegationTarget {
    const target = this.specs.get(spec)?.target
    if (target === undefined) throw new DelegationError('delegation spec is unknown or already started', 'INVALID_SPEC')
    return target
  }

  private assertHostRoute(parent: Agent, route: DelegationRoute, starting: boolean): void {
    const policy = this.selectionPolicy(parent.session, true)
    if (!policy?.routes.some(item => item.provider === route.provider && item.model === route.model)) {
      throw new DelegationError(`Delegation route "${route.provider}/${route.model}" is not in the current Host model pool`,
        starting ? 'route-no-longer-available' : 'route-unavailable')
    }
  }

  /**
   * Resolve preset, exact LLM selection, live adapter preflight and current depth without creating a child.
   * @param parent - Exact live parent Agent; native activation checks it again at admission.
   * @param request - Consumer-neutral task and optional overrides.
   * @param policy - Token from this service's deployment registration.
   * @param signal - Cancellation through route preflight.
   * @returns A single-use spec; it can only be started by this service while the policy is registered.
   */
  async resolve(parent: Agent, request: DelegationRequest, policy: DelegationPolicy, signal: AbortSignal): Promise<DelegationSpec> {
    const entry = this.expectPolicy(policy, parent)
    const { config, presets } = entry
    if (request.externalProvider !== undefined || request.externalModel !== undefined) {
      return this.resolveExternal(parent, request, policy, entry, signal)
    }
    const providerName = request.inheritContext === true ? config.forkProvider ?? config.provider : config.provider
    const provider = this.ctx.subagents.getProvider(providerName)
    if (provider === undefined) throw new DelegationError(`no subagent provider registered for "${providerName}"`, 'route-unavailable')
    if (request.inheritContext !== undefined && request.inheritContext !== provider.inheritsParentContext) {
      throw new DelegationError(`subagent provider "${providerName}" does not support the requested context inheritance`, 'UNSUPPORTED_CAPABILITY')
    }
    this.assertProvider(entry, provider)
    if (presets.configured) await presets.validate(this.ctx)
    const agentPreset = presets.resolve(request.agentPreset === undefined ? {} : { agent_preset: request.agentPreset })
    const modelRequest = {
      ...request.provider === undefined ? {} : { provider: request.provider },
      ...request.model === undefined ? {} : { model: request.model },
      ...request.reasoningEffort === undefined ? {} : { reasoning_effort: request.reasoningEffort },
    }
    const parentOptions = parentAgentOptionsForDelegation(parent)
    const requiresPreflight = hasDelegationModelRequest(modelRequest) || hasConfiguredLlmSelection(config.agentOptions)
    const defaults = requiresPreflight && provider.agentRouteDefaults !== undefined
      ? { ...provider.agentRouteDefaults, ...config.agentOptions } : config.agentOptions
    const selectionEnabled = config.modelSelectionSettings === true || config.modelSelectionEnabled === true
    const childOptions = requestedAgentOptions(parentOptions, defaults, modelRequest, selectionEnabled)
    const assertDeploymentPolicy = () => {
      if (config.modelSelectionPolicy !== undefined) assertAllowedModelSelection(config.modelSelectionPolicy, parentOptions, childOptions, modelRequest)
      if (config.modelSelectionSettings === true && hasDelegationModelRequest(modelRequest)) {
        const hostPolicy = this.selectionPolicy(parent.session, true)
        if (request.source === 'tool') assertAllowedModelSelection(hostPolicy, parentOptions, childOptions, modelRequest)
      } else if (config.modelSelectionSettings !== true) {
        const routes = subagentModelSelectionPolicy(this.ctx.sessionProjections, parent.session)
        if (routes !== undefined) assertAllowedModelSelection({ routes }, parentOptions, childOptions, modelRequest)
      }
    }
    assertDeploymentPolicy()
    if (request.outputSchema !== undefined && !provider.capabilities.outputSchema) {
      throw new DelegationError(`backend "${providerName}" does not support structured output`, 'UNSUPPORTED_CAPABILITY')
    }
    const llm = this.ctx.get('llm')
    const routeProvider = childOptions?.provider ?? parentOptions.provider
    const routeModel = childOptions?.model ?? parentOptions.model
    const route = routeProvider === undefined || routeModel === undefined ? undefined
      : Object.freeze({ provider: routeProvider, model: routeModel })
    const adapterIdentity = route === undefined ? undefined : llm?.adapterIdentity(route.provider)
    const enforceHostRoute = config.enforceHostModelPool === true && request.provider !== undefined
    const validate = async (checkSignal: AbortSignal, starting: boolean) => {
      checkSignal.throwIfAborted()
      if (enforceHostRoute && route !== undefined && request.source !== 'tool') this.assertHostRoute(parent, route, starting)
      if (requiresPreflight) {
        if (llm === undefined) {
          throw new ToolContextUnavailableError('cannot resolve the selected child LLM route because the `llm` service is unavailable')
        }
        if (route === undefined) {
          throw new ToolContextUnavailableError('cannot select child LLM values without an effective provider and model')
        }
        try {
          if (llm.adapterIdentity(route.provider) !== adapterIdentity) throw new Error('LLM adapter was withdrawn or replaced')
          await preflightChildLlmRoute(llm, parentOptions, childOptions, checkSignal, provider.agentRouteDefaults === undefined && !hasDelegationModelRequest(modelRequest))
          if (llm.adapterIdentity(route.provider) !== adapterIdentity) throw new Error('LLM adapter changed during route validation')
        } catch (cause) {
          checkSignal.throwIfAborted()
          if (cause instanceof HarnessError && cause.name === 'LlmError') throw cause
          throw new DelegationError(`cannot use child route "${route.provider}/${route.model}": ${cause instanceof Error ? cause.message : String(cause)}`, starting ? 'route-no-longer-available' : 'route-unavailable', { cause })
        }
      }
      assertDeploymentPolicy()
      if (route !== undefined) {
        config.validateRoute?.(parent, route, starting)
        await this.ctx.get('conversationRouteGuard')?.validate(parent.id, route, 'inference', checkSignal)
        if (enforceHostRoute && request.source !== 'tool') this.assertHostRoute(parent, route, starting)
      }
    }
    await validate(signal, false)
    if (this.ctx.subagents.getProvider(providerName) !== provider) {
      throw new DelegationError(`subagent provider "${providerName}" changed while resolving the child LLM route; retry the delegation`, 'route-no-longer-available')
    }
    signal.throwIfAborted()
    const maxDepth = this.ctx.subagents.resolveMaxDepth(config.maxDepth)
    resolveChildDepth(parent, maxDepth)
    const spec = Object.freeze({ provider: providerName, ...request.childId === undefined ? {} : { childId: request.childId } })
    this.specs.set(spec, {
      policy, parent, provider,
      target: Object.freeze({ route, capabilities: Object.freeze({
        inheritsHistory: provider.inheritsParentContext,
        interactive: provider.prepareContinuable !== undefined,
        readonlyIsolation: provider.prepareContinuable !== undefined && agentPreset === 'subagent-readonly' ? 'enforced-preset' : 'unsupported',
        outputSchema: provider.capabilities.outputSchema, cancellation: true,
      }) }),
      revalidate: checkSignal => validate(checkSignal, true),
      activation: {
        provider: providerName, label: request.label,
        ...(request.name === undefined ? {} : { name: request.name }), delivery: request.delivery ?? 'parent',
        source: request.source ?? 'service',
        ...request.childId === undefined ? {} : { childId: request.childId },
        request: {
          parent,
          prompt: typeof request.prompt === 'string' ? [{ type: 'text', text: request.prompt }] : structuredClone([...request.prompt]),
          ...request.cwd === undefined ? {} : { cwd: request.cwd },
          ...agentPreset === undefined ? {} : { agentPreset },
          ...childOptions === undefined ? {} : { agentOptions: childOptions },
          ...maxDepth === undefined ? {} : { maxDepth },
          ...request.outputSchema === undefined ? {} : { outputSchema: structuredClone(request.outputSchema) },
        },
      },
    })
    return spec
  }

  private async resolveExternal(
    parent: Agent, request: DelegationRequest, policy: DelegationPolicy, entry: RegisteredPolicy, signal: AbortSignal,
  ): Promise<DelegationSpec> {
    const providerName = request.externalProvider
    const selection = request.externalModel
    if (!providerName || !selection?.model || selection.effort === '') {
      throw new DelegationError('externalProvider and a nonempty externalModel are required together', 'UNSUPPORTED_CAPABILITY')
    }
    if (!entry.config.externalProviders?.includes(providerName)) {
      throw new DelegationError(`external backend "${providerName}" is not allowed by this deployment`, 'UNAUTHORIZED')
    }
    if (request.agentPreset !== undefined || request.inheritContext === true || request.provider !== undefined
      || request.model !== undefined || request.reasoningEffort !== undefined || request.childId !== undefined
      || entry.config.agentOptions !== undefined) {
      throw new DelegationError('external delegation does not support native presets, context inheritance, reserved ids or native Agent options', 'UNSUPPORTED_CAPABILITY')
    }
    const provider = this.ctx.subagents.getProvider(providerName)
    if (provider === undefined) throw new DelegationError(`no subagent provider registered for "${providerName}"`, 'route-unavailable')
    if (!provider.capabilities.externalModel || provider.prepareContinuable !== undefined || provider.inheritsParentContext) {
      throw new DelegationError(`backend "${providerName}" is not an independent external-model backend`, 'UNSUPPORTED_CAPABILITY')
    }
    const route = Object.freeze({ provider: providerName, model: selection.model })
    const effort = selection.effort
    const readonly = request.externalReadonlyTask === true
    const structured = request.outputSchema !== undefined
    const validate = (starting: boolean) => {
      if (entry.config.enforceHostModelPool === true) this.assertHostRoute(parent, route, starting)
      const durable = entry.config.modelSelectionSettings === true ? undefined
        : subagentModelSelectionPolicy(this.ctx.sessionProjections, parent.session)
      for (const pool of [entry.config.modelSelectionPolicy?.routes, durable]) {
        if (pool !== undefined && !pool.some(item => item.provider === route.provider && item.model === route.model)) {
          throw new DelegationError(`external route "${route.provider}/${route.model}" is not allowed for this Session`, 'UNAUTHORIZED')
        }
      }
      const model = provider.externalModels?.find(model => model.id === route.model)
      if (model === undefined) throw new DelegationError(`unknown external route "${route.provider}/${route.model}"`, starting ? 'route-no-longer-available' : 'route-unavailable')
      if (effort !== undefined && !model.efforts.includes(effort)) {
        throw new DelegationError(`unsupported external effort "${effort}"`, 'UNSUPPORTED_CAPABILITY')
      }
      if (readonly && provider.externalReadonlyRoles !== 'trust-instructions') {
        throw new DelegationError('backend does not permit instruction-only read-only tasks', 'UNSUPPORTED_CAPABILITY')
      }
      if (structured && !provider.capabilities.outputSchema) {
        throw new DelegationError(`backend "${providerName}" does not support structured output`, 'UNSUPPORTED_CAPABILITY')
      }
      entry.config.validateRoute?.(parent, route, starting)
    }
    validate(false)
    await this.ctx.get('conversationRouteGuard')?.validate(parent.id, route, 'inference', signal)
    signal.throwIfAborted()
    const maxDepth = this.ctx.subagents.resolveMaxDepth(entry.config.maxDepth)
    resolveChildDepth(parent, maxDepth)
    const spec = Object.freeze({ provider: providerName })
    this.specs.set(spec, { policy, parent, provider,
      target: Object.freeze({ route, capabilities: Object.freeze({
        inheritsHistory: false,
        interactive: provider.capabilities.externalContinuation === true,
        readonlyIsolation: provider.externalReadonlyRoles === 'trust-instructions' ? 'instruction-only' : 'unsupported',
        outputSchema: provider.capabilities.outputSchema, cancellation: true,
      }) }),
      revalidate: async (checkSignal) => { checkSignal.throwIfAborted(); validate(true) },
      activation: {
        provider: providerName, label: request.label,
        ...(request.name === undefined ? {} : { name: request.name }), source: request.source ?? 'service', delivery: request.delivery ?? 'parent',
        request: { parent, prompt: typeof request.prompt === 'string' ? [{ type: 'text', text: request.prompt }] : structuredClone([...request.prompt]),
          externalModel: { ...selection },
          ...request.continuationInstructions === undefined ? {} : { continuationInstructions: request.continuationInstructions },
          ...request.externalReadonlyTask === undefined ? {} : { externalReadonlyTask: request.externalReadonlyTask },
          ...request.onActivity === undefined ? {} : { onActivity: request.onActivity },
          ...request.cwd === undefined ? {} : { cwd: request.cwd },
          ...request.outputSchema === undefined ? {} : { outputSchema: structuredClone(request.outputSchema) },
          ...provider.capabilities.depthLimit && maxDepth !== undefined ? { maxDepth } : {},
        },
      } })
    return spec
  }

  /**
   * Start a resolved task. Local identity hooks finish before the child receives its initial task;
   * their failures reject creation. Temporary reservations always release, including on cancellation.
   * @param spec - Single-use spec resolved by this service.
   * @param signal - Cancellation before native inbox acceptance.
   * @param hooks - Optional local identity preparation and durable-record flush callbacks.
   * @returns The native activation, preserving caller/parent delivery and structured results.
   */
  async start(spec: DelegationSpec, signal: AbortSignal, hooks: DelegationStartHooks = {}): Promise<SubagentActivation> {
    const resolved = this.specs.get(spec)
    if (resolved === undefined) throw new DelegationError('delegation spec is unknown or already started', 'INVALID_SPEC')
    this.specs.delete(spec)
    await this.validateAdmission(resolved, signal)
    const provider = resolved.provider
    const validateAdmission = (checkSignal: AbortSignal) => this.validateAdmission(resolved, checkSignal)
    const needsReservation = hooks.onChildReserved !== undefined || hooks.beforeChildStart !== undefined || spec.childId !== undefined
    if (needsReservation && provider?.prepareContinuable === undefined) {
      throw new DelegationError('reserved child ids require a local backend', 'UNSUPPORTED_CAPABILITY')
    }
    const batch = hooks.batchCallId === undefined ? {} : { batchCallId: hooks.batchCallId }
    if (!needsReservation) return this.ctx.subagents.startActivation({ ...resolved.activation, ...batch, signal, validateAdmission })
    const childId = spec.childId ?? SessionId(randomUUID())
    if (this.reserved.has(childId)) throw new DelegationError(`subagent "${childId}" is already reserved`, 'INVALID_SPEC')
    this.reserved.set(childId, { signal, before: async (child, checkSignal) => {
      await hooks.beforeChildStart?.(child, checkSignal)
      await validateAdmission(checkSignal)
    } })
    let release: void | (() => void) = undefined
    let outcome: { ok: true; activation: SubagentActivation } | { ok: false; error: unknown }
    try {
      release = await hooks.onChildReserved?.(childId)
      signal.throwIfAborted()
      const activation = await this.ctx.subagents.startActivation({ ...resolved.activation, ...batch, childId, signal, validateAdmission })
      outcome = { ok: true, activation }
    } catch (error: unknown) {
      outcome = { ok: false, error }
    } finally {
      this.reserved.delete(childId)
    }
    if (typeof release === 'function') {
      try { release() } catch (cleanupError: unknown) {
        const errors = outcome.ok ? [cleanupError] : [outcome.error, cleanupError]
        if (outcome.ok) {
          try { await outcome.activation.dispose() } catch (disposeError: unknown) { errors.push(disposeError) }
        }
        throw new AggregateError(errors, 'subagent identity cleanup failed; inspect caller identity state and any activation disposal errors before retrying')
      }
    }
    if (!outcome.ok) throw outcome.error
    return outcome.activation
  }
}
