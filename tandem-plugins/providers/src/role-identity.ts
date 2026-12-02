/** Role identity is deployment data; access is enforced separately by the dispatch preset. */
import defaults from '../defaults/roles.json' with { type: 'json' };
export type ExpertRole = string;
export interface RoleInfo { label: string; access: 'read' | 'write'; description: string }
const builtinReadonlyRoles: ReadonlySet<string> = new Set(Object.entries(defaults).filter(([, role]) => role.access === 'read').map(([id]) => id));
/** Compatibility exports are updated in place when the Host configuration changes. */
export const ROLE_INFO: Record<string, RoleInfo> = structuredClone(defaults) as Record<string, RoleInfo>;
export const EXPERT_ROLES: string[] = Object.keys(ROLE_INFO).filter(id => id !== 'reviewer-doc');
export const BUILTIN_V2_ROLES = Object.keys(defaults).filter(id => id !== 'reviewer-doc');
export type LegacyRole = 'explore' | 'coder' | 'plan' | 'writing';
export const LEGACY_ROLES = ['explore', 'coder', 'frontend', 'plan', 'reviewer', 'consultant', 'media', 'computer', 'writing'] as const;
export const LEGACY_TIERS = ['default', 'fast', 'hard', 'mid', 'high'] as const;
/**
 * @param role - The canonical role id.
 * @param configured - Access from a routing snapshot, or the currently published access when omitted.
 * @returns Access capped by the bundled read-only roles; other roles default to write when unconfigured.
 */
export function roleAccess(role: ExpertRole, configured: RoleInfo['access'] = ROLE_INFO[role]?.access ?? 'write'): RoleInfo['access'] {
  return builtinReadonlyRoles.has(role) ? 'read' : configured;
}
/** Full replacement. Existing references observe additions and removals without restarting sessions. */
export function configureExpertRoles(roles: Record<string, RoleInfo>): void {
  const next = structuredClone(roles);
  for (const [role, info] of Object.entries(next)) info.access = roleAccess(role, info.access);
  for (const key of Object.keys(ROLE_INFO)) delete ROLE_INFO[key];
  Object.assign(ROLE_INFO, next);
  EXPERT_ROLES.splice(0, EXPERT_ROLES.length, ...Object.keys(roles));
}
export function normalizeExpertRole(value: unknown, tier?: unknown): ExpertRole | undefined {
  const aliases: Record<string, string> = { explore: 'executor-light', coder: tier === 'hard' ? 'mentor' : 'executor', plan: 'mentor', writing: 'writer' };
  if (typeof value !== 'string') return undefined;
  const role = aliases[value] ?? value;
  return Object.hasOwn(ROLE_INFO, role) ? role : undefined;
}
/** Parse only the plugin's trailing nonce marker, never arbitrary task-title words. */
export function roleFromExpertLabel(label: unknown): ExpertRole | undefined {
  if (typeof label !== 'string') return undefined;
  const match = /\[([a-z][a-z0-9-]*)(?:\/(default|fast|hard|mid|high))?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\]$/iu.exec(label);
  return match ? normalizeExpertRole(match[1], match[2]) : undefined;
}
