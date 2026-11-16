/** Strict decoders for routing inputs (contract section 2). */
import { ContractDecodeError } from './errors.ts';
import type { SessionId } from './ids.ts';
import {
  LEGACY_ROLES, LEGACY_TIERS, ROLE_IDS,
  type ExpertRoutingInput, type ExpertRoutingV3, type FallbackChain, type FallbackRoute,
  type LegacyExpertRoutingV1, type LegacyExpertRoutingV2, type LegacyFallbackTarget, type LegacyRoleBranches,
  type LegacyRoute, type PrimaryAuthority, type RoleId, type RoleRecovery, type RoleRoute, type Route,
  type RouteAuthority, type RoutingEditDraft,
} from './routing.ts';
import {
  arrayOf, booleanOf, enumOf, idOf, integerOf, optionalOf, optionalRecordOf, recordOf,
  requireKeys, routeKey, sameRoute, tokenOf,
} from './codec-helpers.ts';

export function decodeRoute(value: unknown, path = 'route'): Route {
  const record = recordOf(value, path);
  requireKeys(record, path, ['provider', 'model'], ['effort']);
  const route: Route = {
    provider: tokenOf(record.provider, `${path}.provider`, 128),
    model: tokenOf(record.model, `${path}.model`, 256),
    ...(record.effort === undefined ? {} : { effort: tokenOf(record.effort, `${path}.effort`, 64) }),
  };
  return route;
}

export function decodeFallbackRoute(value: unknown, path = 'fallbackRoute'): FallbackRoute {
  const record = recordOf(value, path);
  requireKeys(record, path, ['provider', 'model']);
  return { provider: tokenOf(record.provider, `${path}.provider`, 128), model: tokenOf(record.model, `${path}.model`, 256) };
}

export function decodeFallbackChain(value: unknown, path = 'fallback', primary?: { provider: string; model: string }): FallbackChain {
  const chain = arrayOf(value, path, decodeFallbackRoute, { max: 3 });
  const seen = new Set<string>();
  for (const [index, route] of chain.entries()) {
    if (seen.has(routeKey(route))) throw new ContractDecodeError(`${path}[${index}]`, 'a route that does not repeat an earlier hop', `duplicate hop ${route.provider}/${route.model}`);
    seen.add(routeKey(route));
    if (primary !== undefined && sameRoute(route, primary)) {
      throw new ContractDecodeError(`${path}[${index}]`, 'a fallback that differs from the role primary', `hop repeats ${route.provider}/${route.model}`);
    }
  }
  return chain as unknown as FallbackChain;
}

export function decodeRoleRecovery(value: unknown, path: string): RoleRecovery {
  const record = recordOf(value, path);
  requireKeys(record, path, ['fallback', 'onUnavailable']);
  return decodeRecoveryFields(record, path);
}

function decodeRecoveryFields(record: Record<string, unknown>, path: string): RoleRecovery {
  return {
    fallback: decodeFallbackChain(record.fallback, `${path}.fallback`),
    onUnavailable: enumOf(record.onUnavailable, `${path}.onUnavailable`, ['stop', 'fallback'] as const),
  };
}

export function decodeRoleRoute(value: unknown, path = 'roleRoute'): RoleRoute {
  const record = recordOf(value, path);
  const kind = enumOf(record.kind, `${path}.kind`, ['inherit-parent', 'exact'] as const);
  if (kind === 'inherit-parent') {
    requireKeys(record, path, ['kind', 'fallback', 'onUnavailable']);
    return { kind, ...decodeRecoveryFields(record, path) };
  }
  requireKeys(record, path, ['kind', 'primary', 'fallback', 'onUnavailable']);
  const primary = decodeRoute(record.primary, `${path}.primary`);
  return {
    kind,
    primary,
    fallback: decodeFallbackChain(record.fallback, `${path}.fallback`, primary),
    onUnavailable: enumOf(record.onUnavailable, `${path}.onUnavailable`, ['stop', 'fallback'] as const),
  };
}

function decodeExtraModels(value: unknown, path: string, max: number): FallbackRoute[] {
  const models = arrayOf(value, path, decodeFallbackRoute, { max });
  const seen = new Set<string>();
  for (const [index, route] of models.entries()) {
    if (seen.has(routeKey(route))) throw new ContractDecodeError(`${path}[${index}]`, 'a unique extra model', `duplicate ${route.provider}/${route.model}`);
    seen.add(routeKey(route));
  }
  return models;
}

export function decodeExpertRoutingV3(value: unknown, path = 'routing'): ExpertRoutingV3 {
  const record = recordOf(value, path);
  requireKeys(record, path, ['version', 'roles', 'extraModels']);
  if (record.version !== 3) throw new ContractDecodeError(`${path}.version`, '3 for a V3 routing value');
  const rolesRecord = recordOf(record.roles, `${path}.roles`);
  requireKeys(rolesRecord, `${path}.roles`, ROLE_IDS);
  const roles = {} as Record<RoleId, RoleRoute>;
  for (const role of ROLE_IDS) roles[role] = decodeRoleRoute(rolesRecord[role], `${path}.roles.${role}`);
  return { version: 3, roles, extraModels: decodeExtraModels(record.extraModels, `${path}.extraModels`, 256) };
}

export function decodeRoutingEditDraft(value: unknown, path = 'draft'): RoutingEditDraft {
  const record = recordOf(value, path);
  requireKeys(record, path, ['routing', 'desiredPool', 'sourceRevision', 'poolRevision']);
  const desiredPool = arrayOf(record.desiredPool, `${path}.desiredPool`, decodeFallbackRoute, { max: 512 });
  const seen = new Set<string>();
  for (const [index, route] of desiredPool.entries()) {
    if (seen.has(routeKey(route))) throw new ContractDecodeError(`${path}.desiredPool[${index}]`, 'a unique desired pool entry', `duplicate ${route.provider}/${route.model}`);
    seen.add(routeKey(route));
  }
  const poolRevision = integerOf(record.poolRevision, `${path}.poolRevision`, 0);
  const routing = decodeExpertRoutingV3(record.routing, `${path}.routing`);
  return {
    routing,
    desiredPool,
    sourceRevision: tokenOf(record.sourceRevision, `${path}.sourceRevision`),
    poolRevision,
  };
}

export function decodeLegacyFallbackTarget(value: unknown, path: string): LegacyFallbackTarget {
  const record = recordOf(value, path);
  requireKeys(record, path, ['provider', 'model'], ['effort']);
  return {
    provider: tokenOf(record.provider, `${path}.provider`, 128),
    model: tokenOf(record.model, `${path}.model`, 256),
    effort: record.effort === undefined ? null : record.effort === null ? null : tokenOf(record.effort, `${path}.effort`, 64),
  };
}

export function decodeLegacyRoute(value: unknown, path: string): LegacyRoute {
  const record = recordOf(value, path);
  requireKeys(record, path, ['provider', 'model', 'effort', 'fallback'], ['onUnavailable']);
  const onUnavailable = record.onUnavailable === undefined
    ? undefined
    : enumOf(record.onUnavailable, `${path}.onUnavailable`, ['fallback', 'stop'] as const);
  return {
    provider: tokenOf(record.provider, `${path}.provider`, 128),
    model: tokenOf(record.model, `${path}.model`, 256),
    effort: record.effort === null ? null : tokenOf(record.effort, `${path}.effort`, 64),
    fallback: record.fallback === null ? null : decodeLegacyFallbackTarget(record.fallback, `${path}.fallback`),
    ...(onUnavailable === undefined ? {} : { onUnavailable }),
  };
}

export function decodeExpertRoutingV1(value: unknown, path = 'routing'): LegacyExpertRoutingV1 {
  const record = recordOf(value, path);
  requireKeys(record, path, ['version', 'roles'], ['extraModels']);
  if (record.version !== 1) throw new ContractDecodeError(`${path}.version`, '1 for a V1 routing value');
  const rolesRecord = recordOf(record.roles, `${path}.roles`);
  // The baseline parser requires these six legacy roles; media/computer/writing were optional.
  requireKeys(rolesRecord, `${path}.roles`, ['explore', 'coder', 'frontend', 'plan', 'reviewer', 'consultant'], ['media', 'computer', 'writing']);
  const roles: LegacyExpertRoutingV1['roles'] = {};
  for (const role of LEGACY_ROLES) {
    if (!Object.hasOwn(rolesRecord, role)) continue;
    const branchPath = `${path}.roles.${role}`;
    const branchesRecord = recordOf(rolesRecord[role], branchPath);
    requireKeys(branchesRecord, branchPath, ['default'], LEGACY_TIERS.filter(tier => tier !== 'default'));
    const branches: LegacyRoleBranches = {};
    for (const tier of LEGACY_TIERS) {
      if (!Object.hasOwn(branchesRecord, tier)) continue;
      branches[tier] = decodeLegacyRoute(branchesRecord[tier], `${branchPath}.${tier}`);
    }
    roles[role] = branches;
  }
  const extraModels = record.extraModels === undefined ? undefined : decodeExtraModelsAllowingDuplicates(record.extraModels, `${path}.extraModels`, 128);
  return { version: 1, roles, ...(extraModels === undefined ? {} : { extraModels }) };
}

function decodeExtraModelsAllowingDuplicates(value: unknown, path: string, max: number): FallbackRoute[] {
  return arrayOf(value, path, decodeFallbackRoute, { max });
}

export function decodeExpertRoutingV2(value: unknown, path = 'routing'): LegacyExpertRoutingV2 {
  const record = recordOf(value, path);
  requireKeys(record, path, ['version', 'roles'], ['extraModels']);
  if (record.version !== 2) throw new ContractDecodeError(`${path}.version`, '2 for a V2 routing value');
  const rolesRecord = recordOf(record.roles, `${path}.roles`);
  requireKeys(rolesRecord, `${path}.roles`, ROLE_IDS);
  const roles = {} as Record<RoleId, LegacyRoute>;
  for (const role of ROLE_IDS) roles[role] = decodeLegacyRoute(rolesRecord[role], `${path}.roles.${role}`);
  const extraModels = record.extraModels === undefined ? undefined : decodeExtraModels(record.extraModels, `${path}.extraModels`, 256);
  return { version: 2, roles, ...(extraModels === undefined ? {} : { extraModels }) };
}

/** Version dispatch used by import paths; V3 is the only format new saves may use. */
export function decodeExpertRoutingInput(value: unknown, path = 'routing'): ExpertRoutingInput {
  const record = recordOf(value, path);
  if (record.version === 3) return { version: 3, value: decodeExpertRoutingV3(record, path) };
  if (record.version === 2) return { version: 2, value: decodeExpertRoutingV2(record, path) };
  if (record.version === 1) return { version: 1, value: decodeExpertRoutingV1(record, path) };
  throw new ContractDecodeError(`${path}.version`, 'one of 1, 2, 3');
}

export function decodePrimaryAuthority(value: unknown, path = 'primaryAuthority'): PrimaryAuthority {
  const record = recordOf(value, path);
  const kind = enumOf(record.kind, `${path}.kind`, ['main-selection', 'inherited', 'explicit-child'] as const);
  if (kind === 'main-selection') {
    requireKeys(record, path, ['kind', 'selectionSeq']);
    return { kind, selectionSeq: integerOf(record.selectionSeq, `${path}.selectionSeq`, 0) };
  }
  if (kind === 'inherited') {
    requireKeys(record, path, ['kind', 'parentId', 'inheritedAtCreation']);
    return {
      kind,
      parentId: idOf<'session'>(record.parentId, `${path}.parentId`),
      inheritedAtCreation: decodeRoute(record.inheritedAtCreation, `${path}.inheritedAtCreation`),
    };
  }
  requireKeys(record, path, ['kind', 'poolSnapshotSeq']);
  return { kind, poolSnapshotSeq: integerOf(record.poolSnapshotSeq, `${path}.poolSnapshotSeq`, 0) };
}

export function decodeRouteAuthority(value: unknown, path = 'authority'): RouteAuthority {
  const record = recordOf(value, path);
  requireKeys(record, path, ['sessionId', 'primary', 'primaryAuthority'], ['childPool']);
  const child = optionalRecordOf(record, 'childPool', path, ['enabled', 'routes'], ['snapshotSeq']);
  let childPool: RouteAuthority['childPool'];
  if (child !== undefined) {
    const routes = arrayOf(child.routes, `${path}.childPool.routes`, decodeRoute, { max: 512 });
    const seen = new Set<string>();
    for (const [index, route] of routes.entries()) {
      if (seen.has(routeKey(route))) throw new ContractDecodeError(`${path}.childPool.routes[${index}]`, 'a unique pool route', `duplicate ${route.provider}/${route.model}`);
      seen.add(routeKey(route));
    }
    const snapshotSeq = optionalOf(child, 'snapshotSeq', `${path}.childPool`, (item, itemPath) => integerOf(item, itemPath, 0));
    childPool = {
      enabled: booleanOf(child.enabled, `${path}.childPool.enabled`),
      routes,
      ...(snapshotSeq === undefined ? {} : { snapshotSeq }),
    };
  }
  return {
    sessionId: idOf<'session'>(record.sessionId, `${path}.sessionId`) as SessionId,
    primary: decodeRoute(record.primary, `${path}.primary`),
    primaryAuthority: decodePrimaryAuthority(record.primaryAuthority, `${path}.primaryAuthority`),
    ...(childPool === undefined ? {} : { childPool }),
  };
}
