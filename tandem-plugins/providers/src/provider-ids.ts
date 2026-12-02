/** Exact provider renames for a deployment. Aliases are never advertised as additional channels. */
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
export type ProviderIdMap = Readonly<Record<string, string>>;
export type CanonicalRoute = <T extends { provider: string; model: string }>(route: T) => T;

/**
 * Validate a flat, one-way map with no self mappings, chains, or special object keys.
 * @param value - configured provider alias dictionary, possibly unset.
 * @returns validated change set keyed by historical id.
 */
export function parseProviderIds(value: unknown): ReadonlyMap<string, string> {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid providerAliases dictionary.');
  const entries = Object.entries(value);
  const forbidden = new Set(['constructor', 'prototype']);
  const old = new Set(entries.map(([id]) => id));
  if (entries.length > 64) throw new Error('Too many providerAliases.');
  const result = new Map<string, string>();
  for (const [from, to] of entries) {
    if (typeof to !== 'string' || from.length > 128 || to.length > 128 || !slug.test(from) || !slug.test(to)
      || forbidden.has(from) || forbidden.has(to) || old.has(to)) throw new Error('Invalid providerAliases entry.');
    result.set(from, to);
  }
  return result;
}

/** Resolve an id against a validated rename map. Missing properties do not follow object prototypes. */
export function renamedProvider(id: string, aliases: ProviderIdMap): string {
  return Object.hasOwn(aliases, id) ? aliases[id]! : id;
}

/** Replace a provider without changing wire model, effort, account prefix or user policy. */
export function canonicalRouteFor(resolve: (provider: string) => string): CanonicalRoute {
  return route => {
    const provider = resolve(route.provider);
    return provider === route.provider ? route : { ...route, provider };
  };
}
