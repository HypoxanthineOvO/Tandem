/** Pure deployment migration. Input contains routing only, never provider credentials. */
import { DEFAULT_EXPERT_ROUTING, parseExpertRouting } from './delegation.js';
import { resolveModelRouting, storeModelRouting } from './model-routing.js';
import type { FallbackPolicy } from './fallback-policy.js';
export function migrateRoutingDocument(input: { expertRouting?: unknown; modelRouting?: unknown; fallbackPolicy?: FallbackPolicy; allowedModels?: { provider: string; model: string }[]; externalProviders?: string[] }) {
  const resolution = resolveModelRouting(input.expertRouting, input.modelRouting, input.fallbackPolicy ?? {}, () => input.expertRouting ? parseExpertRouting(input.expertRouting) : structuredClone(DEFAULT_EXPERT_ROUTING), input.allowedModels ?? [], input.externalProviders);
  return { ...resolution, modelRouting: storeModelRouting(resolution.modelRouting) };
}
