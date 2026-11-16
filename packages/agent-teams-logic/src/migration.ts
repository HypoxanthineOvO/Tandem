/**
 * Pure V1/V2 -> V3 routing migration (contract section 2).
 *
 * The contract changes the old parser in two deliberate ways:
 * - a role without a selected legacy route becomes `inherit-parent` instead of a
 *   personal default model, and
 * - dropped legacy tiers and their fallbacks become *pending* extra-model
 *   candidates: they stay selectable but are not silently enabled as the role's
 *   pool until the user confirms them.
 *
 * Expected role/tier mappings and the "no model is lost" property are checked
 * against fixtures transcribed from the baseline tests (`roles-v2.test.ts`).
 */
import {
  ROLE_IDS, decodeExpertRoutingV1, decodeExpertRoutingV2, routeKey, sameRoute,
  type ExpertRoutingV3, type FallbackChain, type FallbackRoute, type LegacyExpertRoutingV1,
  type LegacyExpertRoutingV2, type LegacyRole, type LegacyRoute, type LegacyTier, type RoleId, type Route,
} from '@tandem-dsh/agent-teams-contracts';

export type MigrationPendingKind =
  | 'missing-role'
  | 'on-unavailable-unconfirmed'
  | 'extra-model-candidate'
  | 'fallback-needs-review';

export interface MigrationPending {
  kind: MigrationPendingKind;
  role?: RoleId;
  route?: FallbackRoute;
  /** Human-readable reason; contains no personal model chains. */
  detail: string;
}

export interface MigrationOutcome {
  routing: ExpertRoutingV3;
  pending: readonly MigrationPending[];
  /** Union of selected primaries, migrated chains and extra models; proves no legacy model disappeared. */
  retainedModels: readonly FallbackRoute[];
}

interface Selection {
  role: RoleId;
  legacyRole: LegacyRole;
  tier: LegacyTier;
}

const V1_SELECTION: Record<Exclude<RoleId, 'mentor'>, { legacyRole: LegacyRole; tier: LegacyTier }> = {
  'executor-light': { legacyRole: 'explore', tier: 'default' },
  executor: { legacyRole: 'coder', tier: 'default' },
  reviewer: { legacyRole: 'reviewer', tier: 'default' },
  consultant: { legacyRole: 'consultant', tier: 'default' },
  writer: { legacyRole: 'writing', tier: 'default' },
  frontend: { legacyRole: 'frontend', tier: 'default' },
  media: { legacyRole: 'media', tier: 'default' },
  computer: { legacyRole: 'computer', tier: 'default' },
};

/** Mentor prefers `coder.hard`; otherwise the old plan default. */
function v1Selections(legacy: LegacyExpertRoutingV1): Selection[] {
  return ROLE_IDS.map(role => {
    if (role === 'mentor') {
      return legacy.roles.coder?.hard === undefined
        ? { role, legacyRole: 'plan', tier: 'default' }
        : { role, legacyRole: 'coder', tier: 'hard' };
    }
    return { role, ...V1_SELECTION[role] };
  });
}

function routeOf(legacy: LegacyRoute): Route {
  return {
    provider: legacy.provider,
    model: legacy.model,
    ...(legacy.effort === null ? {} : { effort: legacy.effort }),
  };
}

function asFallback(route: Route): FallbackRoute {
  return { provider: route.provider, model: route.model };
}

function unique(routes: readonly FallbackRoute[]): FallbackRoute[] {
  const seen = new Set<string>();
  const result: FallbackRoute[] = [];
  for (const route of routes) {
    if (seen.has(routeKey(route))) continue;
    seen.add(routeKey(route));
    result.push({ provider: route.provider, model: route.model });
  }
  return result;
}

function chainOf(primary: Route, legacy: LegacyRoute, role: RoleId | undefined, pending: MigrationPending[]): FallbackChain {
  if (legacy.fallback === null) return [];
  const target: FallbackRoute = { provider: legacy.fallback.provider, model: legacy.fallback.model };
  if (sameRoute(target, primary)) {
    pending.push({
      kind: 'fallback-needs-review',
      ...(role === undefined ? {} : { role }),
      route: target,
      detail: '旧备用与主选重复；V3 拒绝重复跳，迁移时未写入备用，需要用户复核',
    });
    return [];
  }
  return [target];
}

function recoveryFor(
  role: RoleId,
  legacy: LegacyRoute,
  pending: MigrationPending[],
): { fallback: FallbackChain; onUnavailable: 'stop' | 'fallback' } {
  const fallback = chainOf(routeOf(legacy), legacy, role, pending);
  if (legacy.onUnavailable === undefined) {
    pending.push({
      kind: 'on-unavailable-unconfirmed',
      role,
      detail: '旧值没有 onUnavailable；旧有效行为取决于 fallbackPolicy，需预览后确认。迁移暂按 stop 保存，已填备用保留但不执行',
    });
    return { fallback, onUnavailable: 'stop' };
  }
  return { fallback, onUnavailable: legacy.onUnavailable };
}

function retainedFromRouting(routing: ExpertRoutingV3): FallbackRoute[] {
  const routes: FallbackRoute[] = [];
  for (const role of ROLE_IDS) {
    const entry = routing.roles[role];
    if (entry.kind === 'exact') routes.push(asFallback(entry.primary));
    routes.push(...entry.fallback);
  }
  routes.push(...routing.extraModels);
  return unique(routes);
}

/** Deterministic import of a V1 value; never fills personal default models. */
export function migrateV1ToV3(input: unknown): MigrationOutcome {
  const legacy = decodeExpertRoutingV1(input);
  const pending: MigrationPending[] = [];
  const roles = {} as ExpertRoutingV3['roles'];
  const selections = v1Selections(legacy);
  for (const selection of selections) {
    const branch = legacy.roles[selection.legacyRole]?.[selection.tier];
    if (branch === undefined) {
      roles[selection.role] = { kind: 'inherit-parent', fallback: [], onUnavailable: 'stop' };
      pending.push({
        kind: 'missing-role',
        role: selection.role,
        detail: `旧配置没有选择 ${selection.legacyRole}/${selection.tier}；V3 存为 inherit-parent，不填个人模型`,
      });
      continue;
    }
    const primary = routeOf(branch);
    roles[selection.role] = { kind: 'exact', primary, ...recoveryFor(selection.role, branch, pending) };
  }
  const routing: ExpertRoutingV3 = {
    version: 3,
    roles,
    extraModels: unique(legacy.extraModels ?? []),
  };
  const retained = retainedFromRouting(routing);
  const retainedKeys = new Set(retained.map(routeKey));
  const candidates: FallbackRoute[] = [];
  for (const legacyRole of Object.keys(legacy.roles) as LegacyRole[]) {
    const branches = legacy.roles[legacyRole];
    if (branches === undefined) continue;
    for (const tier of Object.keys(branches) as LegacyTier[]) {
      const chosen = selections.some(item => item.legacyRole === legacyRole && item.tier === tier);
      if (chosen) continue;
      const branch = branches[tier];
      if (branch === undefined) continue;
      for (const target of [asFallback(routeOf(branch)), ...(branch.fallback === null ? [] : [{ provider: branch.fallback.provider, model: branch.fallback.model }])]) {
        if (retainedKeys.has(routeKey(target))) continue;
        retainedKeys.add(routeKey(target));
        candidates.push(target);
        pending.push({
          kind: 'extra-model-candidate',
          route: target,
          detail: `${legacyRole}/${tier} 未选为角色路由；保留为待确认 extraModels，不静默启用`,
        });
      }
    }
  }
  return { routing, pending, retainedModels: unique([...retained, ...candidates]) };
}

/** Deterministic import of a V2 value: exact primaries survive, fallback effort is dropped. */
export function migrateV2ToV3(input: unknown): MigrationOutcome {
  const legacy = decodeExpertRoutingV2(input);
  const pending: MigrationPending[] = [];
  const roles = {} as ExpertRoutingV3['roles'];
  for (const role of ROLE_IDS) {
    const entry = legacy.roles[role];
    const primary = routeOf(entry);
    roles[role] = { kind: 'exact', primary, ...recoveryFor(role, entry, pending) };
  }
  const routing: ExpertRoutingV3 = {
    version: 3,
    roles,
    extraModels: unique(legacy.extraModels ?? []),
  };
  return { routing, pending, retainedModels: retainedFromRouting(routing) };
}

/** Models the user still has to accept before they enter the role pool. */
export function pendingExtraModels(outcome: MigrationOutcome): readonly FallbackRoute[] {
  return outcome.pending.flatMap(item => (item.kind === 'extra-model-candidate' && item.route !== undefined ? [item.route] : []));
}
