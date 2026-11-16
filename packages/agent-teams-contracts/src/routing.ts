/** Routing types, contract section 2. Field names and unions are copied from the
 * contract text; role identities are the canonical ones from the baseline
 * `role-identity.ts` (legacy names exist only at import boundaries). */
import type { SessionId } from './ids.ts';

export type Route = Readonly<{ provider: string; model: string; effort?: string }>;
export const ROLE_IDS = [
  'executor-light', 'executor', 'mentor', 'reviewer', 'consultant', 'writer', 'frontend', 'media', 'computer',
] as const;
export type RoleId = typeof ROLE_IDS[number];
export type FallbackRoute = Readonly<{ provider: string; model: string }>;
export type FallbackChain =
  | readonly []
  | readonly [FallbackRoute]
  | readonly [FallbackRoute, FallbackRoute]
  | readonly [FallbackRoute, FallbackRoute, FallbackRoute];
export interface RoleRecovery {
  /** Ordered model-default-only hops; `stop` keeps the array but never runs it. */
  fallback: FallbackChain;
  onUnavailable: 'stop' | 'fallback';
}
export type RoleRoute = RoleRecovery & (
  | { kind: 'inherit-parent' }
  | { kind: 'exact'; primary: Route }
);
export interface ExpertRoutingV3 {
  version: 3;
  roles: Record<RoleId, RoleRoute>;
  extraModels: readonly FallbackRoute[];
}
export interface RoutingEditDraft {
  routing: ExpertRoutingV3;
  /** The native pool the user is editing; role routes must stay inside it. */
  desiredPool: readonly FallbackRoute[];
  sourceRevision: string;
  poolRevision: number;
}
export type PrimaryAuthority =
  | { kind: 'main-selection'; selectionSeq: number }
  | { kind: 'inherited'; parentId: SessionId; inheritedAtCreation: Route }
  | { kind: 'explicit-child'; poolSnapshotSeq: number };
export interface RouteAuthority {
  sessionId: SessionId;
  primary: Route;
  primaryAuthority: PrimaryAuthority;
  childPool?: { enabled: boolean; snapshotSeq?: number; routes: readonly Route[] };
}
export interface RouteCandidate {
  route: Route;
  origin: 'primary' | 'task-explicit' | 'role-auto' | 'global-auto' | 'channel-auto';
}
export interface FilteredHop {
  route: Route;
  reason: 'outside-child-pool' | 'selection-disabled' | 'unregistered';
}

/** Format of the legacy `expertRouting` value (baseline `delegation.ts:10-12`,
 * `parseExpertRouting`). Legacy names are accepted only by the import decoder. */
export interface LegacyFallbackTarget {
  provider: string;
  model: string;
  effort: string | null;
}
export interface LegacyRoute {
  provider: string;
  model: string;
  effort: string | null;
  fallback: LegacyFallbackTarget | null;
  onUnavailable?: 'fallback' | 'stop';
}
export const LEGACY_ROLES = ['explore', 'coder', 'frontend', 'plan', 'reviewer', 'consultant', 'media', 'computer', 'writing'] as const;
export type LegacyRole = typeof LEGACY_ROLES[number];
export const LEGACY_TIERS = ['default', 'fast', 'hard', 'mid', 'high'] as const;
export type LegacyTier = typeof LEGACY_TIERS[number];
export type LegacyRoleBranches = Partial<Record<LegacyTier, LegacyRoute>>;
export interface LegacyExpertRoutingV1 {
  version: 1;
  roles: Partial<Record<LegacyRole, LegacyRoleBranches>>;
  extraModels?: readonly FallbackRoute[];
}
export interface LegacyExpertRoutingV2 {
  version: 2;
  roles: Record<RoleId, LegacyRoute>;
  extraModels?: readonly FallbackRoute[];
}
export type ExpertRoutingInput =
  | { version: 1; value: LegacyExpertRoutingV1 }
  | { version: 2; value: LegacyExpertRoutingV2 }
  | { version: 3; value: ExpertRoutingV3 };
