/**
 * Pure authorization for one request (contract section 2).
 *
 * Rules encoded here:
 * - a main-selection or inherited primary is always authorized, even when the
 *   child pool is disabled or does not list it; it only has to be registered;
 * - a child's explicit primary (including an effort-only change) must stay inside
 *   the creation-time pool snapshot while native selection is enabled;
 * - automatic role/global/channel hops outside that snapshot are filtered one hop
 *   at a time and reported as `FilteredHop`, never by rejecting the request;
 * - an explicit task chain with any illegal hop rejects the whole request.
 */
import {
  ROLE_IDS, decodeRoutingEditDraft, routeKey, sameRoute,
  type ExpertRoutingV3, type FallbackChain, type FallbackRoute, type FilteredHop,
  type RoleId, type Route, type RouteAuthority, type RouteCandidate,
  type RoutingEditDraft, type SessionId,
} from '@tandem-dsh/agent-teams-contracts';

export type RouteFilterReason = FilteredHop['reason'];

export interface RequestRoutingInput {
  authority: RouteAuthority;
  /** Ordered candidates; entries with origin `primary` are informational and never become hops. */
  candidates: readonly RouteCandidate[];
  /** Defaults to "everything is registered"; real callers pass the adapter registry. */
  isRegistered?: (route: Route) => boolean;
}

export type RequestRoutingResult =
  | { kind: 'authorized'; primary: Route; hops: readonly Route[]; filteredHops: readonly FilteredHop[] }
  | { kind: 'rejected'; issues: readonly FilteredHop[] };

function hopReason(authority: RouteAuthority, route: Route, isRegistered: (route: Route) => boolean): RouteFilterReason | undefined {
  const pool = authority.childPool;
  if (pool === undefined || !pool.enabled) return 'selection-disabled';
  if (!pool.routes.some(candidate => sameRoute(candidate, route))) return 'outside-child-pool';
  if (!isRegistered(route)) return 'unregistered';
  return undefined;
}

export function authorizeRequest(input: RequestRoutingInput): RequestRoutingResult {
  const { authority } = input;
  const isRegistered = input.isRegistered ?? (() => true);
  const primary = authority.primary;
  const authorityKind = authority.primaryAuthority.kind;
  if (authorityKind === 'explicit-child') {
    const reason = hopReason(authority, primary, isRegistered);
    // Selection-disabled still wins for explicit input; the pool may not grow implicitly.
    if (reason !== undefined) return { kind: 'rejected', issues: [{ route: primary, reason }] };
  } else if (!isRegistered(primary)) {
    return { kind: 'rejected', issues: [{ route: primary, reason: 'unregistered' }] };
  }
  const hops: Route[] = [];
  const filteredHops: FilteredHop[] = [];
  const explicitIssues: FilteredHop[] = [];
  for (const candidate of input.candidates) {
    if (candidate.origin === 'primary') continue;
    const reason = hopReason(authority, candidate.route, isRegistered);
    if (candidate.origin === 'task-explicit') {
      if (reason !== undefined) explicitIssues.push({ route: candidate.route, reason });
      else hops.push(candidate.route);
      continue;
    }
    if (reason !== undefined) filteredHops.push({ route: candidate.route, reason });
    else hops.push(candidate.route);
  }
  if (explicitIssues.length) return { kind: 'rejected', issues: explicitIssues };
  return { kind: 'authorized', primary, hops, filteredHops };
}

/** Derive the child's pure inheritance from its direct parent, never from the root Main. */
export function inheritRouteAuthority(parent: RouteAuthority, childSessionId: SessionId, inheritedAtCreation: Route = parent.primary): RouteAuthority {
  return {
    sessionId: childSessionId,
    primary: inheritedAtCreation,
    primaryAuthority: { kind: 'inherited', parentId: parent.sessionId, inheritedAtCreation },
  };
}

export function mainSelectionAuthority(input: { sessionId: SessionId; primary: Route; selectionSeq: number }): RouteAuthority {
  return { sessionId: input.sessionId, primary: input.primary, primaryAuthority: { kind: 'main-selection', selectionSeq: input.selectionSeq } };
}

export type RoutingValidationCode =
  | 'primary-not-in-desired-pool'
  | 'fallback-not-in-desired-pool';

export interface RoutingValidationIssue {
  code: RoutingValidationCode;
  role: RoleId;
  route: FallbackRoute;
}

/**
 * Save-time check for a routing edit draft (contract line "保存先用
 * RoutingEditDraft.desiredPool 检查角色手写 primary/fallback 引用").
 * Route format (missing roles, chain length, duplicate hops, fallback effort) is
 * already rejected by the V3 decoder; this function only checks pool references
 * and never repairs the draft.
 */
export function validateRoutingEdit(value: unknown): RoutingValidationIssue[] {
  const draft: RoutingEditDraft = decodeRoutingEditDraft(value);
  const poolKeys = new Set(draft.desiredPool.map(routeKey));
  const issues: RoutingValidationIssue[] = [];
  for (const role of ROLE_IDS) {
    const entry = draft.routing.roles[role];
    if (entry.kind === 'exact') {
      const primary = { provider: entry.primary.provider, model: entry.primary.model };
      if (!poolKeys.has(routeKey(primary))) issues.push({ code: 'primary-not-in-desired-pool', role, route: primary });
    }
    for (const hop of entry.fallback) {
      if (!poolKeys.has(routeKey(hop))) issues.push({ code: 'fallback-not-in-desired-pool', role, route: hop });
    }
  }
  return issues;
}

export interface NativePoolPlan {
  /** False when every role inherits and nothing adds a model; no empty native event may be written. */
  enabled: boolean;
  allowedModels: readonly FallbackRoute[];
}

/**
 * `allowedExpertModels` equivalent for V3: exact primaries, migrated fallback
 * hops and extra models only. Inherited runtime values never enter the pool.
 */
export function deriveNativePool(routing: ExpertRoutingV3): NativePoolPlan {
  const models: FallbackRoute[] = [];
  const seen = new Set<string>();
  const add = (route: { provider: string; model: string }): void => {
    const key = routeKey(route);
    if (seen.has(key)) return;
    seen.add(key);
    models.push({ provider: route.provider, model: route.model });
  };
  for (const role of ROLE_IDS) {
    const entry = routing.roles[role];
    if (entry.kind === 'exact') add(entry.primary);
    for (const hop of entry.fallback as FallbackChain) add(hop);
  }
  for (const model of routing.extraModels) add(model);
  return { enabled: models.length > 0, allowedModels: models };
}
