import { isCpaClaudePool } from './cpa-account.js';
import { cpaBaseModel } from './cpa-account.js';
/** Routing identity v1: exact wire ids plus this deliberately small reviewed alias table.
 * Display names and model-picker canonical groups are never routing evidence. */
export interface ModelRoute { provider: string; model: string }
export const ROUTE_MODEL_IDENTITY_VERSION = 1;
const aliases: Readonly<Record<string, string>> = {
  'gpt-6-1-sol': 'gpt-6.1-sol',
  'gpt-6-1-terra': 'gpt-6.1-terra',
};
function identity(route: ModelRoute): string {
  const model = isCpaClaudePool(route.provider) || route.provider === 'claude-cpa'
    ? cpaBaseModel(route.model) : route.model;
  return aliases[model] ?? model;
}
export function sameRouteModel(a: ModelRoute, b: ModelRoute): boolean {
  return identity(a) === identity(b);
}
export function routeTransition(a: ModelRoute, b: ModelRoute): 'same-model-channel' | 'model-substitution' {
  return sameRouteModel(a, b) ? 'same-model-channel' : 'model-substitution';
}
/** Keep the caller's dormant value untouched; only a new editor selection activates v2. */
export function selectRoleFallback(route: import('./delegation.js').Route, target: ModelRoute | null): import('./delegation.js').Route {
  return { ...route, fallback: target ? { provider: target.provider, model: target.model, effort: null } : null, onUnavailable: target ? 'fallback' : 'stop' };
}
