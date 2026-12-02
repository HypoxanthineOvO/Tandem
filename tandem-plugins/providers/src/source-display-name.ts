/** Console source labels from the configured routing and LLM provider names. */
import type { ModelRouting } from './console-v3-contract.js';

/**
 * Pick the label a source shows: an explicit routing name wins; a name that only repeats the id
 * falls back to the configured name of the LLM provider with the same id, then to the one provider
 * all of the source's implementations use.
 * @param source - routing source.
 * @param routing - routing document, for the implementations' providers.
 * @param providerName - configured provider names by provider id.
 * @returns the display label, or undefined when no configured name exists.
 */
export function sourceDisplayName(source: { id: string; name: string }, routing: Pick<ModelRouting, 'models'>, providerName?: (id: string) => string | undefined): string | undefined {
  const named = (value: string | undefined) => value && value.trim() && value.trim() !== source.id ? value.trim() : undefined;
  const explicit = named(source.name);
  if (explicit || !providerName) return explicit;
  const own = named(providerName(source.id));
  if (own) return own;
  const providers = new Set(Object.values(routing.models).flatMap(model => model.implementations[source.id] ? [model.implementations[source.id]!.provider] : []));
  return providers.size === 1 ? named(providerName([...providers][0]!)) : undefined;
}
