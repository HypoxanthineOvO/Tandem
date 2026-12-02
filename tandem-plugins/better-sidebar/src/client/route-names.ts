/**
 * Display names for routes, read from the Host model catalog (provider `displayName`, model `name`).
 * One table per plugin instance; it is replaced whenever the catalog is reloaded. Routes the catalog
 * does not describe (external ACP providers, retired models) fall back to the local naming rules.
 */
import { accountIdentity } from './account-identity.ts'

/** Catalog fields this table reads. */
export interface RouteCatalogGroup { readonly id: string; readonly name: string; readonly models: readonly { readonly id: string; readonly name?: string; readonly displayName?: string; readonly reasoning?: { readonly efforts: readonly { readonly id: string }[]; readonly defaultEffort?: string } }[] }
/** A route as shown to the user: every part is a display string. */
export interface RouteParts { provider: string; model: string; effort?: string; account?: string }

const efforts: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', none: 'None' }
/** Shown when a request named no effort for a model that offers efforts and has no configured default. */
export const DEFAULT_EFFORT_LABEL = 'Default'

/** Pre-0.2.13 provider IDs mapped to their canonical catalog provider IDs. */
export const LEGACY_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  anthropic: 'cpa-claude',
  'claude-cpa': 'cpa-claude',
  'cpa-max': 'cpa-claude-max',
}

function providerCandidates(id: string): readonly string[] {
  const alias = LEGACY_PROVIDER_ALIASES[id]
  return alias !== undefined && alias !== id ? [id, alias] : [id]
}

/** Provider and model names from the latest catalog load. */
export class RouteNames {
  private providers = new Map<string, string>()
  private models = new Map<string, string>()
  private accounts = new Map<string, string>()
  private reasoning = new Map<string, string | null>()
  private version = 0
  private readonly listeners = new Set<() => void>()

  /** @param groups - catalog groups; replaces the previous table. */
  set(groups: readonly RouteCatalogGroup[]): void {
    const providers = new Map<string, string>(), models = new Map<string, string>(), accounts = new Map<string, string>(), reasoning = new Map<string, string | null>()
    for (const group of groups) {
      if (group.name && group.name !== group.id) providers.set(group.id, group.name)
      for (const model of group.models) {
        // Account aliases carry account details after the first separator ("Claude Opus 5.5 · CPA 2 · …").
        const name = (model.displayName ?? model.name)?.split(' · ')[0]?.trim()
        // A configured name that only repeats the id ("claude-opus-5-5 · CPA 4") names nothing.
        if (name && name !== model.id && name !== model.id.split('/').at(-1)) models.set(`${group.id}\u0000${model.id}`, name)
        // A configured "<account>/<model>" alias names its account namespace.
        const slash = model.id.indexOf('/')
        if (slash > 0 && (model.displayName ?? model.name)?.includes(' · ')) accounts.set(`${group.id}\u0000${model.id}`, model.id.slice(0, slash))
        if (model.reasoning && model.reasoning.efforts.length > 0) reasoning.set(`${group.id}\u0000${model.id}`, model.reasoning.defaultEffort ?? null)
      }
    }
    this.providers = providers
    this.models = models
    this.accounts = accounts
    this.reasoning = reasoning
    this.version++
    for (const listener of this.listeners) listener()
  }
  /** @returns a value that changes whenever the table changes. */
  getVersion = (): number => this.version
  /** @param listener - called after each table replacement. @returns the unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  /** @param id - provider id. @returns the configured display name, if any. */
  provider(id: string): string | undefined {
    for (const candidate of providerCandidates(id)) {
      const found = this.providers.get(candidate)
      if (found !== undefined) return found
    }
    return undefined
  }
  /** @param provider - provider id. @param model - model id, possibly an account alias. @returns the configured model name, if any. */
  model(provider: string, model: string): string | undefined {
    const base = accountIdentity.parseRoute({ provider, model }).model
    const stripped = model.replace(/^cpa\d+\//i, '')
    for (const candidate of providerCandidates(provider)) {
      for (const id of [base, model, stripped]) {
        const found = this.models.get(`${candidate}\u0000${id}`)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  /** @param provider - provider id. @param model - model id. @returns the account namespace of a configured alias, if any. */
  account(provider: string, model: string): string | undefined {
    for (const candidate of providerCandidates(provider)) {
      const found = this.accounts.get(`${candidate}\u0000${model}`)
      if (found !== undefined) return found
    }
    return undefined
  }
  /**
   * The effort a request that names none runs at: the Host applies the model's catalog default.
   * @param provider - provider id. @param model - model id, possibly an account alias.
   * @returns the default effort id, null when the model offers efforts without a default, or undefined when the catalog lists no efforts for it.
   */
  implicitEffort(provider: string, model: string): string | null | undefined {
    const base = accountIdentity.parseRoute({ provider, model }).model
    const modelIds = [model, base, model.replace(/^cpa\d+\//i, '')]
    // A CPA pool alias ("cpa5/claude-opus-5-5") shares the efforts of its pool model.
    for (const candidate of providerCandidates(provider)) {
      const key = modelIds.map(id => `${candidate}\u0000${id}`).find(id => this.reasoning.has(id))
      if (key !== undefined) return this.reasoning.get(key)
    }
    return undefined
  }
}

/** @param effort - reasoning effort id. @returns its display form. */
export function effortLabel(effort: string): string {
  return efforts[effort.toLowerCase()] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

/**
 * Drop the family word the provider name already states: "CPA · Claude" + "Claude Opus 5.5" → "Opus 5.5".
 * @param provider - provider display name. @param model - model display name.
 * @returns the model name to show after the provider.
 */
export function modelAfterProvider(provider: string, model: string): string {
  const family = provider.split(' · ').at(-1)?.trim().toLowerCase()
  const [first, ...rest] = model.split(' ')
  return family && rest.length > 0 && first?.toLowerCase() === family ? rest.join(' ') : model
}
