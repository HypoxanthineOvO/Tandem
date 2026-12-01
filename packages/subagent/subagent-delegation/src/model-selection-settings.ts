import { SubagentError } from '@deepseek-ai/dsh-subagent'
/** Host-owned opt-in setting for model-selectable subagent delegation. */
import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  AllowedModelRouteSchema,
  assertAllowedModelRoutes,
  type AllowedModelRoute,
} from './model-selection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User preference sampled when a new Session receives delegation tools. */
    subagentModelSelection: SubagentModelSelectionConfig
  }
}

/** Stored user preference; the shipped composition defaults it off. */
export interface SubagentModelSelectionSettings {
  /** Whether newly composed top-level Sessions receive model selection. */
  enabled: boolean
  /** Exact child LLM routes offered to newly composed top-level Sessions. */
  allowedModels: AllowedModelRoute[]
}

/** Optional deployment base for the preference. */
export interface ModelSelectionSettingsConfig {
  /** Initial enabled state inherited when the user document does not override it. */
  enabled: Volatile<boolean>
  /** Initial route list inherited when the user document does not override it. */
  allowedModels: Volatile<AllowedModelRoute[]>
}

type ConfiguredPool = { readonly enabled: boolean; readonly allowedModels: readonly AllowedModelRoute[] }
type PoolResolver = (configured: ConfiguredPool) => SubagentModelSelectionSettings

/** Settings owner for discovery and delegation by new and existing Sessions. */
export class SubagentModelSelectionConfig extends Service {
  static Config = z.object({
    enabled: z.boolean().default(false).volatile(),
    allowedModels: z.array(AllowedModelRouteSchema).default([]).volatile(),
  })

  private resolver: PoolResolver | undefined

  constructor(ctx: Context, private config: ModelSelectionSettingsConfig) {
    super(ctx, 'subagentModelSelection')
  }

  /**
   * Register the Host's derived model pool, for example model ids expanded over current native channels.
   * Exactly one owner may supply it; unloading that owner restores the configured Host pool.
   * @param resolver - derives the live pool. An empty result admits no selected routes; errors stop discovery and delegation.
   * @returns disposer for this exact registration.
   */
  registerResolver(resolver: PoolResolver): () => Promise<void> {
    if (this.resolver !== undefined) throw new Error('subagent model selection resolver is already registered')
    return this.ctx.effect(() => {
      this.resolver = resolver
      return () => { this.resolver = undefined }
    }, 'subagentModelSelection.registerResolver()')
  }

  /**
   * Read and validate a detached current Host pool for any existing or new Session.
   * @returns the enabled state and exact allowed routes.
   */
  current(): SubagentModelSelectionSettings {
    const configured = { enabled: this.config.enabled.get(), allowedModels: this.config.allowedModels.get() }
    const { enabled, allowedModels } = this.resolver?.(configured) ?? configured
    if (enabled) assertAllowedModelRoutes(allowedModels)
    if (enabled && allowedModels.length === 0 && this.resolver === undefined) {
      throw new SubagentError('enabled subagent model selection requires at least one allowed model', 'INVALID_MODEL_SELECTION_SETTINGS')
    }
    return { enabled, allowedModels: allowedModels.map(route => ({ ...route })) }
  }
  /** Read the current opted-in routes without retaining an earlier setting. */
  allowedRoutes(): readonly AllowedModelRoute[] | undefined {
    const current = this.current()
    return current.enabled ? current.allowedModels : undefined
  }
}

export const name = 'subagent-model-selection-settings'
export default SubagentModelSelectionConfig
