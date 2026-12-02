/** Cards display the same fallback calculation the first child request executes. */
import type { Route } from '../delegation.js';
import { modelFallbacks, roleRoutePolicy, type FallbackPolicy } from '../fallback-policy.js';
import type { ExpertRole } from '../role-identity.js';
export function consoleFallbacks(route: Route, role: ExpertRole, policy: FallbackPolicy = {}) {
  return modelFallbacks(route, policy, { role, source: 'delegation' }, roleRoutePolicy(route));
}

/** External fallback is unsupported; readonly primaries require the provider opt-in. */
export function externalOptionDisabled(model: { execution?: 'external'; readonlyRoles?: 'reject' | 'trust-instructions' }, role: ExpertRole, fallback: boolean): boolean {
  return model.execution === 'external' && (fallback || (role === 'reviewer' || role === 'consultant') && model.readonlyRoles !== 'trust-instructions');
}
