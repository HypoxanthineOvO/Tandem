import routing from '../defaults/routing.json' with { type: 'json' };
import policies from '../defaults/policies.json' with { type: 'json' };
import { BUILTIN_V2_ROLES as EXPERT_ROLES } from './role-identity.js';
import type { ExpertRouting, Target } from './delegation.js';
import type { FallbackPolicy, RoleFallbackRule, FallbackTarget, RetryOverrides } from './fallback-policy.js';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function fields(value: unknown, allowed: string[], required = allowed): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) throw new Error('Invalid bundled routing/policies data');
  return value;
}
function id(value: unknown): string { if (typeof value !== 'string' || !value || value.length > 256 || /\s|[\u0000-\u001f\u007f]/u.test(value)) throw new Error('Invalid bundled route reference'); return value; }
function target(value: unknown, effort = false): Target {
  const d = fields(value, effort ? ['provider', 'model', 'effort'] : ['provider', 'model']);
  return { provider: id(d.provider), model: id(d.model), effort: effort && d.effort !== null ? id(d.effort) : null };
}
function chain(value: unknown): FallbackTarget[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('Invalid bundled fallback chain');
  const seen = new Set<string>();
  return value.map(raw => { const { provider, model } = target(raw); const key = JSON.stringify([provider, model]); if (seen.has(key)) throw new Error('Duplicate bundled fallback route'); seen.add(key); return { provider, model }; });
}
function rule(value: unknown): RoleFallbackRule {
  const d = fields(value, ['stop', 'gptMaxHops', 'gemini', 'opus', 'requireExplicit'], []), result: RoleFallbackRule = {};
  for (const key of ['stop', 'requireExplicit'] as const) if (d[key] !== undefined) { if (typeof d[key] !== 'boolean') throw new Error('Invalid bundled role rule'); result[key] = d[key]; }
  if (d.gptMaxHops !== undefined) { if (!Number.isSafeInteger(d.gptMaxHops) || Number(d.gptMaxHops) < 0) throw new Error('Invalid bundled hop limit'); result.gptMaxHops = Number(d.gptMaxHops); }
  for (const key of ['gemini', 'opus'] as const) if (d[key] !== undefined) result[key] = chain(d[key]);
  return result;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value;
}
export function loadRoutingDefaults(value: unknown): ExpertRouting {
  const d = fields(value, ['version', 'roles', 'extraModels']); if (d.version !== 1) throw new Error('Unsupported routing defaults version');
  const roles = fields(d.roles, [...EXPERT_ROLES]);
  const extras = chain(d.extraModels);
  const result: ExpertRouting = { version: 2, roles: {} as ExpertRouting['roles'], ...(extras.length ? { extraModels: extras } : {}) };
  for (const role of EXPERT_ROLES) { const row = fields(roles[role], ['primary', 'onUnavailable'], ['primary']); if (row.onUnavailable !== undefined && row.onUnavailable !== 'stop' && row.onUnavailable !== 'fallback') throw new Error('Invalid default route policy'); result.roles[role] = { ...target(row.primary, true), fallback: null, ...(row.onUnavailable ? { onUnavailable: row.onUnavailable as 'stop' | 'fallback' } : {}) }; }
  return freeze(result);
}
export function loadPolicyDefaults(value: unknown) {
  const d = fields(value, ['version', 'primaryRecheckMs', 'retry', 'modelChains', 'roleRules', 'cpaFailover', 'teamsStateDir']);
  if (d.version !== 1) throw new Error('Unsupported policy defaults version');
  if (!Number.isSafeInteger(d.primaryRecheckMs) || Number(d.primaryRecheckMs) < 0) throw new Error('Invalid default primary recheck');
  const retry = fields(d.retry, ['maxRetries', 'baseDelayMs', 'multiplier', 'maxDelayMs', 'maxElapsedMs', 'goalMaxRetries', 'goalMaxElapsedMs', 'fallbackOnTransient']);
  for (const [key, value] of Object.entries(retry)) if (key === 'fallbackOnTransient' ? typeof value !== 'boolean' : !Number.isSafeInteger(value) || Number(value) < 0) throw new Error('Invalid default retry policy');
  const chains = fields(d.modelChains, ['gpt', 'other']), gpt = fields(chains.gpt, ['terra', 'other']);
  const roleRules = fields(d.roleRules, [...EXPERT_ROLES], []), roles: Partial<Record<(typeof EXPERT_ROLES)[number], RoleFallbackRule>> = {};
  for (const role of EXPERT_ROLES) if (roleRules[role] !== undefined) roles[role] = rule(roleRules[role]);
  if (!['never', 'unavailable', 'always'].includes(String(d.cpaFailover))) throw new Error('Invalid default CPA policy');
  const result = { primaryRecheckMs: Number(d.primaryRecheckMs), retry: retry as Required<Omit<RetryOverrides, 'mode'>>, gpt: { terra: chain(gpt.terra), other: chain(gpt.other) }, roles, other: chain(chains.other), cpaFailover: d.cpaFailover as FallbackPolicy['cpaFailover'], teamsStateDir: id(d.teamsStateDir) };
  return freeze(result);
}
/** Recommendation data is not an authorization or an executable model catalog. */
export const BUNDLED_ROUTING = loadRoutingDefaults(routing);
export const BUNDLED_POLICIES = loadPolicyDefaults(policies);
