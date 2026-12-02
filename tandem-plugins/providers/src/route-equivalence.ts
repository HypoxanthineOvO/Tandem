import { isCpaClaudePool } from './cpa-account.js';
import { cpaBaseModel } from './cpa-account.js';
/** CPA account aliases for native subagent settlement notices. */
import type { Context } from '@deepseek-ai/cordis';

/** Local declaration keeps registration compatible with hosts predating this optional service. */
interface ModelRoute { readonly provider: string; readonly model: string }
interface RouteEquivalence { isSameRoute(selected: ModelRoute, actual: ModelRoute): boolean }

/**
 * Compare routes without changing their recorded provider or physical account identity.
 * @param selected - selected child route.
 * @param actual - recorded child request route.
 * @returns whether the routes identify the same model under the same provider.
 */
export function isSameRoute(selected: ModelRoute, actual: ModelRoute, isCpaPool = isCpaClaudePool): boolean {
  if (selected.provider !== actual.provider) return false;
  const model = (route: ModelRoute) => isCpaPool(route.provider) || route.provider === 'claude-cpa'
    ? cpaBaseModel(route.model) : route.model;
  return model(selected) === model(actual);
}

/**
 * Publish the optional native comparison without importing newer core types.
 * @param ctx - owning plugin context; its effect removes the service on unload.
 */
export function registerRouteEquivalence(ctx: Context, canonical: import('./provider-ids.js').CanonicalRoute = route => route, isCpaPool = isCpaClaudePool): void {
  const service: RouteEquivalence = { isSameRoute: (selected, actual) => isSameRoute(canonical(selected), canonical(actual), isCpaPool) };
  ctx.effect(() => ctx.reflect.provide('subagentRouteEquivalence', service), 'VSP: subagent route equivalence');
}
