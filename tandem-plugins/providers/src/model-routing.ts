import { sourceCatalogAllows, validateSourceCatalogs } from './catalog-ops.js';
/** Canonical model identities, global source order and the v2 configuration migration. */
import { invalidCatalogOverrides, projectSeriesCatalog } from './series-catalog.js';
import { isDeepStrictEqual } from 'node:util';
import bundled from '../defaults/model-routing.json' with { type: 'json' };
import roleDefaults from '../defaults/roles.json' with { type: 'json' };
import roleModels from '../defaults/role-models.json' with { type: 'json' };
import type { ModelRouting, RoutingModel, SourcePolicy, SourceStep, SourceTrigger, ExpertRoutingV3, ExpertRoutingV4, ExpertRoutingConfig, MigrationNotice, RoleDefinition, RoleTier, TieredRole, TierRoutes, RoleRouteV3, ManagerDefaults, OnAllSourcesDown } from './console-v3-contract.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import { DEFAULT_EXPERT_ROUTING, type ExpertRouting, type DelegationModel } from './delegation.js';
import { displayIdentity } from './client/model-catalog.js';
import { modelDisplayName } from './model-display-name.js';
import { modelFallbacks, roleRoutePolicy, type FallbackPolicy, type SessionPolicy } from './fallback-policy.js';
import { roleAccess } from './role-identity.js';

export interface ExactRoute { provider: string; model: string }
export interface RoutingResolution { modelRouting: ModelRouting; expertRouting: ExpertRoutingConfig; migration: MigrationNotice[]; settingsRevision?: string }
export const DEFAULT_MODEL_ROUTING = bundled as ModelRouting;
export const DEFAULT_ROLE_DEFINITIONS = roleDefaults as Record<string, RoleDefinition>;
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const key = (r: ExactRoute) => JSON.stringify([r.provider, r.model]);
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !['__proto__', 'constructor', 'prototype'].includes(v) && !/[\s\u0000-\u001f]/u.test(v);
export class ModelRoutingError extends Error { constructor(readonly issues: string[]) { super(issues.join('; ')); this.name = 'ModelRoutingError'; } }
const readonlyRoleIssue = (role: string) => `roles.${role}.access must be "read" for a built-in read-only role`;
/** Config and RPC parser; validation rejects dangling references instead of changing model identity. */
export function parseModelRouting(value: unknown): ModelRouting {
  if (object(value).inheritDefaults === true) {
    if (object(value).version !== 1) throw new ModelRoutingError(['modelRouting.version']);
    value = materializeModelRouting(value);
  }
  const d = object(value), errors: string[] = [];
  if (d.version !== 1 || !d.models || !d.sources || !d.families || !d.overrides) throw new ModelRoutingError(['modelRouting.version']);
  const checkPolicy = (raw: unknown, path: string) => {
    const p = object(raw), seen = new Set<string>();
    if (!Array.isArray(p.steps)) { errors.push(path + '.steps'); return; }
    if (p.returnAfterMinutes !== null && (typeof p.returnAfterMinutes !== 'number' || !Number.isFinite(p.returnAfterMinutes) || p.returnAfterMinutes < 0)) errors.push(path + '.returnAfterMinutes');
    for (const item of p.steps) {
      const s = object(item);
      if (!id(s.source) || !Object.hasOwn(object(d.sources), s.source) || seen.has(s.source)) errors.push(path + '.source');
      else seen.add(s.source);
      if (!Array.isArray(s.when) || s.when.some(t => !['auth', 'quota', 'failures', 'unavailable'].includes(String(t)))) errors.push(path + '.when');
      if (s.failures !== undefined && (!Number.isSafeInteger(s.failures) || Number(s.failures) < 1)) errors.push(path + '.failures');
    }
  };
  for (const [source, raw] of Object.entries(object(d.sources))) {
    const s = object(raw);
    if (!id(source) || s.id !== source || typeof s.name !== 'string' || typeof s.enabled !== 'boolean' || !['official', 'relay', 'pool', 'custom'].includes(String(s.kind)) || !Array.isArray(s.accounts)) errors.push('sources.' + source);
    if (Array.isArray(s.accounts)) for (const rawAccount of s.accounts) { const a = object(rawAccount); if (!id(a.id) || typeof a.label !== 'string' || typeof a.enabled !== 'boolean' || !Number.isFinite(a.priority)) errors.push('sources.' + source + '.accounts'); }
    if (s.pool !== undefined) { const strategy = object(object(s.pool).strategy); if (!(strategy.kind === 'builtin' && id(strategy.preset) || strategy.kind === 'script' && typeof strategy.path === 'string' && strategy.path.length > 0)) errors.push('sources.' + source + '.pool'); }
  }
  for (const [family, raw] of Object.entries(object(d.families))) checkPolicy(object(raw).policy, 'families.' + family);
  const pairs = new Set<string>();
  for (const [model, raw] of Object.entries(object(d.models))) {
    const m = object(raw);
    if (!id(model) || m.id !== model || typeof m.name !== 'string' || typeof m.vendor !== 'string' || !id(m.family) || !Object.hasOwn(object(d.families), m.family)) errors.push('models.' + model);
    if (m.release !== undefined) {
      const release = object(m.release);
      if (!id(release.modelSeriesId) || !Array.isArray(release.versionTuple) || release.versionTuple.length < 2 || release.versionTuple.length > 4
        || release.versionTuple.some(n => !Number.isSafeInteger(n) || n < 0) || !['stable', 'preview'].includes(String(release.track))
        || !['bundled', 'verified-catalog'].includes(String(release.metadataSource))) errors.push('models.' + model + '.release');
    }
    if (m.description !== undefined) {
      const description = object(m.description);
      if (!['override', 'clear', 'inherit', 'library'].includes(String(description.mode)) || description.mode === 'override' && (typeof description.text !== 'string' || description.text.length > 8192)) errors.push('models.' + model + '.description');
    }
    for (const [source, rawImpl] of Object.entries(object(m.implementations))) {
      const impl = object(rawImpl);
      if (impl.execution !== undefined && !['native', 'external'].includes(String(impl.execution)) || impl.readonlyRoles !== undefined && !['reject', 'trust-instructions'].includes(String(impl.readonlyRoles)) || impl.aliases !== undefined && (!Array.isArray(impl.aliases) || impl.aliases.some(a => !id(a)))) errors.push('implementations.' + model + '.' + source);
      if (!Object.hasOwn(object(d.sources), source) || !id(impl.provider) || !id(impl.model)) { errors.push('implementations.' + model + '.' + source); continue; }
      for (const wire of [impl.model, ...(Array.isArray(impl.aliases) ? impl.aliases : [])]) { const k = key({ provider: impl.provider, model: String(wire) }); if (pairs.has(k)) errors.push('duplicate implementation ' + k); pairs.add(k); }
    }
  }
  for (const [model, p] of Object.entries(object(d.overrides))) { if (!Object.hasOwn(object(d.models), canonicalModelId(value as ModelRouting, model))) errors.push('overrides.' + model); checkPolicy(p, 'overrides.' + model); }
  const pool = object(d.subagentPool).models;
  if (!Array.isArray(pool)) errors.push('modelRouting.subagentPool.models must be an array');
  else {
    const seen = new Set<string>();
    for (const [index, model] of pool.entries()) {
      const field = `modelRouting.subagentPool.models[${index}]`;
      if (!id(model)) errors.push(`${field} must be a nonempty model id`);
      else if (!Object.hasOwn(object(d.models), canonicalModelId(value as ModelRouting, model))) errors.push(`${field}: unknown model "${model}"`);
      else if (seen.has(model)) errors.push(`${field}: duplicate model "${model}"`);
      else seen.add(model);
    }
  }
  if (!Array.isArray(object(d.display).hiddenCards)) errors.push('display.hiddenCards');
  for (const old of invalidCatalogOverrides(value as ModelRouting)) errors.push('catalog.replacementOverrides.' + old);
  if (errors.length) throw new ModelRoutingError(errors);
  const routing = structuredClone(value) as ModelRouting;
  validateSourceCatalogs(routing);
  for (const model of Object.values(routing.models)) for (const impl of Object.values(model.implementations)) delete impl.toolSchema;
  return coalesceModels(routing);
}
/** Historical local ids resolve through their exact implementation, never through display labels. */
export function canonicalModelId(routing: ModelRouting, model: string): string {
  if (routing.models[model]) return model;
  const route = localRoute(model);
  return route ? identifyModel(routing, route)?.model ?? model : model;
}
function identityKey(model: RoutingModel): string {
  const impl = Object.values(model.implementations)[0];
  if (!impl) return model.id;
  const identity = displayIdentity(impl.provider, impl.model);
  return identity.company + '/' + identity.id;
}
function coalesceModels(routing: ModelRouting): ModelRouting {
  const groups = new Map<string, RoutingModel>(), aliases = new Map<string, string>();
  const models = Object.values(routing.models).sort((a, b) => Number(a.id.startsWith('local/')) - Number(b.id.startsWith('local/')));
  for (const model of models) {
    const key = identityKey(model), target = groups.get(key);
    if (model.id.startsWith('local/') && target && !target.id.startsWith('local/') && !model.release && !model.description) {
      for (const [source, impl] of Object.entries(model.implementations)) {
        const previous = target.implementations[source];
        if (!previous) target.implementations[source] = impl;
        else previous.aliases = [...new Set([...(previous.aliases ?? []), impl.model, ...(impl.aliases ?? [])])].filter(id => id !== previous.model);
      }
      aliases.set(model.id, target.id);
      delete routing.models[model.id];
    } else groups.set(key, model);
  }
  const canonical = (id: string) => aliases.get(id) ?? canonicalModelId(routing, id);
  routing.subagentPool.models = [...new Set(routing.subagentPool.models.map(canonical))];
  for (const [id, policy] of Object.entries(routing.overrides)) {
    const target = canonical(id);
    if (target === id) continue;
    const existing = routing.overrides[target];
    routing.overrides[target] = existing ? { ...existing, steps: [...existing.steps, ...policy.steps.filter(step => !existing.steps.some(old => old.source === step.source))] } : policy;
    delete routing.overrides[id];
  }
  return routing;
}
export function parseExpertRoutingV3(value: unknown, routing: ModelRouting): ExpertRoutingV3 {
  value = structuredClone(value);
  const d = object(value), errors: string[] = [];
  if (d.version !== 3 || !d.roles) throw new ModelRoutingError(['expertRouting.version']);
  if (d.removedRoles !== undefined && (!Array.isArray(d.removedRoles) || d.removedRoles.some(role => typeof role !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(role)))) throw new ModelRoutingError(['expertRouting.removedRoles']);
  const roles = object(d.roles), removed = new Set(d.removedRoles as string[] ?? []);
  for (const raw of Object.values(roles)) {
    const route = object(raw);
    if (typeof route.model === 'string') route.model = canonicalModelId(routing, route.model);
    const down = object(route.onAllSourcesDown);
    if (down.mode === 'fallback' && Array.isArray(down.models)) {
      const models = [...new Set(down.models.map(model => typeof model === 'string' ? canonicalModelId(routing, model) : model))].filter(model => model !== route.model);
      down.models = models;
      if (!models.length) route.onAllSourcesDown = { mode: 'stop' };
    }
  }
  for (const [role, metadata] of Object.entries(DEFAULT_ROLE_DEFINITIONS)) {
    if (roles[role] || removed.has(role)) continue;
    const legacy = DEFAULT_EXPERT_ROUTING.roles[role];
    const selected = (roleModels as Record<string, { model: string; effort: string | null }>)[role];
    const model = selected?.model ?? (legacy ? ensureModel(routing, legacy, []).model : undefined);
    if (!model || !routing.models[model]) throw new ModelRoutingError(['roles.' + role + '.defaultModel']);
    roles[role] = { ...metadata, model, effort: selected?.effort ?? legacy?.effort ?? null, onAllSourcesDown: { mode: 'stop' } };
    if (!routing.subagentPool.models.includes(model)) routing.subagentPool.models.push(model);
  }
  for (const [role, raw] of Object.entries(object(d.roles))) {
    const r = object(raw), down = object(r.onAllSourcesDown);
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(role) || typeof r.label !== 'string' || r.access !== 'read' && r.access !== 'write' || typeof r.description !== 'string') errors.push('roles.' + role);
    else if (roleAccess(role, r.access) !== r.access) errors.push(readonlyRoleIssue(role));
    if (!id(r.model) || !Object.hasOwn(routing.models, r.model)) errors.push('roles.' + role + '.model');
    if (r.effort !== null && !id(r.effort)) errors.push('roles.' + role + '.effort');
    if (down.mode !== 'stop' && down.mode !== 'fallback') errors.push('roles.' + role + '.onAllSourcesDown');
    if (down.mode === 'fallback' && down.returnAfterMinutes !== undefined && down.returnAfterMinutes !== null && (typeof down.returnAfterMinutes !== 'number' || !Number.isFinite(down.returnAfterMinutes) || down.returnAfterMinutes < 0)) errors.push('roles.' + role + '.returnAfterMinutes');
    if (down.mode === 'fallback' && (!Array.isArray(down.models) || down.models.some(m => !id(m) || !Object.hasOwn(routing.models, m) || m === r.model))) errors.push('roles.' + role + '.fallback');
  }
  if (errors.length) throw new ModelRoutingError(errors);
  return structuredClone(value) as ExpertRoutingV3;
}
/** Build a v4 editing view without mutating or saving the input. */
export function materializeExpertRoutingV4(config: ExpertRoutingConfig): ExpertRoutingV4 {
  if (config.version === 4) {
    const view = structuredClone(config);
    return { ...view, roles: Object.fromEntries(Object.entries(view.roles).map(([id, role]) => {
      const missing = { model: '', effort: null };
      return [id, { ...role, defaultTier: role.defaultTier ?? 'standard',
        tiers: role.tiers ?? { fast: { ...missing }, standard: { ...missing }, hard: { ...missing } } }];
    })) };
  }
  return {
    version: 4,
    ...(config.removedRoles ? { removedRoles: [...config.removedRoles] } : {}),
    roles: Object.fromEntries(Object.entries(config.roles).map(([role, { model, effort, ...metadata }]) => [role, {
      ...structuredClone(metadata), defaultTier: 'standard',
      tiers: { fast: { model, effort }, standard: { model, effort }, hard: { model, effort } },
    }])),
    positionDefaults: { manager: { mode: 'inheritParent' } },
  };
}

function inheritedRoles(removed: readonly string[] = []): ExpertRoutingV4<TieredRole>['roles'] {
  return Object.fromEntries(Object.entries(DEFAULT_ROLE_DEFINITIONS).filter(([role]) => !removed.includes(role))
    .map(([role, metadata]) => [role, { ...metadata, mode: 'inheritParent', onAllSourcesDown: { mode: 'stop' } }]));
}

/** Validate all tiers before publishing an expert routing configuration. */
export function parseExpertRoutingV4(value: unknown, routing: ModelRouting): ExpertRoutingV4<TieredRole> {
  const d = object(value), rawRoles = object(d.roles), position = object(d.positionDefaults), manager = object(position.manager);
  if (d.version !== 4 || d.roles !== rawRoles || Object.keys(position).some(key => key !== 'manager')) {
    throw new ModelRoutingError(['expertRouting.version or roles']);
  }
  const fail = (path: string): never => { throw new ModelRoutingError([path]); };
  const removed = d.removedRoles;
  if (removed !== undefined && (!Array.isArray(removed) || removed.some(role => typeof role !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(role)))) return fail('expertRouting.removedRoles');
  const tier = (v: unknown): v is RoleTier => ROLE_TIERS.some(tier => tier === v);
  const parseTiers = (row: Record<string, unknown>, path: string): TierRoutes => {
    if (!tier(row.defaultTier)) return fail(path + '.defaultTier');
    const raw = object(row.tiers);
    if (Object.keys(raw).length !== ROLE_TIERS.length) return fail(path + '.tiers');
    const read = (tier: RoleTier) => {
      const entry = object(raw[tier]);
      if (!id(entry.model) || Object.keys(entry).some(key => key !== 'model' && key !== 'effort')) return fail(path + '.tiers.' + tier);
      const model = canonicalModelId(routing, entry.model);
      if (!Object.hasOwn(routing.models, model)) return fail(path + '.tiers.' + tier + '.model');
      if (entry.effort !== null && !id(entry.effort)) return fail(path + '.tiers.' + tier + '.effort');
      return { model, effort: entry.effort };
    };
    return { defaultTier: row.defaultTier, tiers: { fast: read('fast'), standard: read('standard'), hard: read('hard') } };
  };
  const parsedRoles: ExpertRoutingV4<TieredRole>['roles'] = Object.fromEntries(Object.entries(rawRoles).map(([role, raw]) => {
    const row = object(raw), path = 'roles.' + role;
    if (role === 'manager' || !/^[a-z][a-z0-9-]{0,63}$/.test(role) || typeof row.label !== 'string' ||
      row.access !== 'read' && row.access !== 'write' || typeof row.description !== 'string' ||
      Object.keys(row).some(key => !['label', 'access', 'description', 'mode', 'defaultTier', 'tiers', 'onAllSourcesDown'].includes(key))) return fail(path);
    if (roleAccess(role, row.access) !== row.access) return fail(readonlyRoleIssue(role));
    if (row.mode !== undefined && row.mode !== 'inheritParent' && row.mode !== 'tiers') return fail(path + '.mode');
    const down = object(row.onAllSourcesDown);
    let onAllSourcesDown: OnAllSourcesDown = { mode: 'stop' };
    if (down.mode === 'fallback') {
      if (!Array.isArray(down.models) || (down.returnAfterMinutes !== undefined && down.returnAfterMinutes !== null &&
        (typeof down.returnAfterMinutes !== 'number' || !Number.isFinite(down.returnAfterMinutes) || down.returnAfterMinutes < 0))) return fail(path + '.onAllSourcesDown');
      const models = down.models.map((model: unknown) => {
        if (!id(model)) return fail(path + '.onAllSourcesDown.models');
        const canonical = canonicalModelId(routing, model);
        return Object.hasOwn(routing.models, canonical) ? canonical : fail(path + '.onAllSourcesDown.models');
      });
      onAllSourcesDown = { mode: 'fallback', models: [...new Set(models)], returnAfterMinutes: down.returnAfterMinutes ?? null };
    } else if (down.mode !== 'stop') return fail(path + '.onAllSourcesDown');
    const metadata = { label: row.label, access: row.access, description: row.description, onAllSourcesDown };
    if (row.mode === 'inheritParent') return [role, { ...metadata, mode: 'inheritParent' }];
    return [role, { ...metadata, ...(row.mode === 'tiers' ? { mode: 'tiers' } : {}), ...parseTiers(row, path) }];
  }));
  const managerDefaults: ManagerDefaults = manager.mode === 'inheritParent' && Object.keys(manager).length === 1 ? { mode: 'inheritParent' }
    : manager.mode === 'tiers' && Object.keys(manager).length === 3 ? { mode: 'tiers', ...parseTiers(manager, 'positionDefaults.manager') }
      : fail('positionDefaults.manager');
  return { version: 4, ...(removed ? { removedRoles: [...removed] } : {}), roles: { ...inheritedRoles(removed), ...parsedRoles }, positionDefaults: { manager: managerDefaults } };
}

/** Parse the declared canonical expert-routing version without saving a migration. */
export function parseExpertRoutingConfig(value: unknown, routing: ModelRouting): ExpertRoutingConfig {
  return object(value).version === 4 ? parseExpertRoutingV4(value, routing) : parseExpertRoutingV3(value, routing);
}

export type ResolvedRoleTier = { access: RoleDefinition['access']; tier: RoleTier; settingsRevision?: string } & (
  { mode: 'inheritParent' } | ({ mode: 'route' } & RoleRouteV3)
);
/** Select a tier from the given Host snapshot. Existing assignments keep the tier they recorded. */
export function resolveRoleTier(resolution: RoutingResolution, roleOrPosition: string, requestedTier?: RoleTier): ResolvedRoleTier | undefined {
  const config = resolution.expertRouting, settingsRevision = resolution.settingsRevision;
  if (roleOrPosition === 'manager') {
    const manager = config.version === 4 ? config.positionDefaults.manager : undefined;
    if (manager?.mode !== 'tiers') return { mode: 'inheritParent', access: 'write', tier: requestedTier ?? 'standard', settingsRevision };
    const tier = requestedTier ?? manager.defaultTier;
    return { mode: 'route', tier, settingsRevision, access: 'write', ...manager.tiers[tier], onAllSourcesDown: { mode: 'stop' } };
  }
  if (!Object.hasOwn(config.roles, roleOrPosition)) return undefined;
  if (config.version === 4) {
    const role = config.roles[roleOrPosition]!;
    const access = roleAccess(roleOrPosition, role.access);
    if (role.mode === 'inheritParent') return { mode: 'inheritParent', access, tier: requestedTier ?? 'standard', settingsRevision };
    if (!role.tiers || !role.defaultTier) throw new ModelRoutingError(['roles.' + roleOrPosition + '.tiers']);
    const tier = requestedTier ?? role.defaultTier;
    return { mode: 'route', tier, settingsRevision, ...role.tiers[tier], access, onAllSourcesDown: role.onAllSourcesDown };
  }
  const role = config.roles[roleOrPosition]!;
  const access = roleAccess(roleOrPosition, role.access);
  return { mode: 'route', tier: requestedTier ?? 'standard', settingsRevision, access, model: role.model, effort: role.effort, onAllSourcesDown: role.onAllSourcesDown };
}

/** Exact registry aliases are identity evidence; display names and vendor guesses are not. */
export function identifyModel(routing: ModelRouting, route: ExactRoute): { model: string; source: string } | undefined {
  for (const m of Object.values(routing.models)) for (const [source, impl] of Object.entries(m.implementations))
    if (impl.provider === route.provider && (impl.model === route.model || impl.aliases?.includes(route.model))) return { model: m.id, source };
  return undefined;
}
/** Explicitly disabled or removed directory routes must not dispatch through a live adapter. */
export function routeEnabled(routing: ModelRouting, route: ExactRoute): boolean {
  if (routing.sources[route.provider]?.enabled === false) return false;
  const reference = identifyModel(routing, route);
  if (reference) return routing.sources[reference.source]?.enabled === true && sourceCatalogAllows(routing, reference.source, route.provider, route.model);
  // A default implementation may still be advertised by its adapter after removal from the directory.
  const bundled = identifyModel(DEFAULT_MODEL_ROUTING, route);
  if (bundled) return false;
  const local = 'local/' + encodeURIComponent(route.provider) + '/' + encodeURIComponent(route.model);
  const owners = new Set(Object.values(routing.models).flatMap(model => Object.entries(model.implementations).filter(([, impl]) => impl.provider === route.provider).map(([source]) => source)));
  if (owners.size === 1 && !sourceCatalogAllows(routing, owners.values().next().value!, route.provider, route.model)) return false;
  return sourceCatalogAllows(routing, route.provider, route.provider, route.model) && !routing.removed?.sources?.includes(route.provider) && !routing.removed?.models?.includes(local);
}
export function sourcePolicy(routing: ModelRouting, model: string): SourcePolicy {
  model = canonicalModelId(routing, model);
  const m = routing.models[model];
  if (!m) throw new ModelRoutingError(['Unknown model ' + model]);
  return routing.overrides[model] ?? routing.families[m.family]!.policy;
}
export function modelSources(routing: ModelRouting, model: string, options: { readonly?: boolean; nativeOnly?: boolean; available?: readonly (ExactRoute & { efforts?: readonly string[] })[]; effort?: string | null } = {}): Array<ExactRoute & { source: string; step: SourceStep; execution: 'native' | 'external' }> {
  model = canonicalModelId(routing, model);
  const m = routing.models[model]; if (!m) return [];
  const policy = sourcePolicy(routing, model);
  // Source policies rank implementations; omitted sources are still same-model fallbacks.
  const steps: SourceStep[] = [...policy.steps, ...Object.keys(m.implementations).filter(source => !policy.steps.some(step => step.source === source)).map(source => ({ source, when: ['auth', 'quota', 'failures', 'unavailable'] as SourceTrigger[], failures: policy.steps.at(-1)?.failures ?? 1 }))];
  return steps.flatMap(step => {
    const impl = m.implementations[step.source];
    if (!impl || !routing.sources[step.source]?.enabled || routing.sources[impl.provider]?.enabled === false
      || impl.execution === 'external' && (options.nativeOnly || options.readonly && impl.readonlyRoles !== 'trust-instructions')) return [];
    const wires = [impl.model, ...(impl.aliases ?? [])].filter(model => sourceCatalogAllows(routing, step.source, impl.provider, model));
    const wire = options.available ? wires.find(model => options.available!.some(route => route.provider === impl.provider && route.model === model && (!options.effort || route.efforts?.includes(options.effort)))) : wires[0];
    if (!wire || !options.available && options.effort && !impl.efforts?.includes(options.effort)) return [];
    return [{ provider: impl.provider, model: wire, source: step.source, step, execution: impl.execution ?? 'native' }];
  });
}
/** Resolve a recommendation only when an enabled implementation supports the role. */
export function recommendModel(routing: ModelRouting, configured: string, role: { access: 'read' | 'write'; effort: string | null }, available?: readonly (ExactRoute & { efforts?: readonly string[] })[], nativeOnly = false): string {
  const catalog = projectSeriesCatalog(routing);
  let current = configured;
  for (let successor = catalog.successor(current); successor; successor = catalog.successor(current)) {
    if (!modelSources(routing, successor, { readonly: role.access === 'read', nativeOnly, effort: role.effort, ...(available ? { available } : {}) }).length) break;
    current = successor;
  }
  return current;
}

export function expandModelPool(routing: ModelRouting, available?: readonly ExactRoute[]): ExactRoute[] {
  const pairs = new Map<string, ExactRoute>();
  for (const model of routing.subagentPool.models) for (const r of modelSources(routing, model, { available })) if (r.execution !== 'external') pairs.set(key(r), { provider: r.provider, model: r.model });
  return [...pairs.values()];
}
/**
 * A source switch never changes the model. Cross-model steps follow all same-model sources.
 * A caller may supply separate cross-model admission for ACP when native task policy does not apply there.
 * Native preference ranks sources within each model, leaving ACP eligible when no native source is usable.
 */
export function planModelSources(resolution: RoutingResolution, request: ExactRoute, options: { role?: string; tier?: RoleTier; explicitProvider?: boolean; model?: string; available?: readonly ExactRoute[]; session?: SessionPolicy; allowExternalModelFallback?: boolean; nativeOnly?: boolean; preferNative?: boolean } = {}): Array<ExactRoute & { canonicalModel: string; source: string; step: SourceStep; execution: 'native' | 'external' }> {
  const { modelRouting: routing } = resolution;
  const selected = options.role ? resolveRoleTier(resolution, options.role, options.tier) : undefined;
  const role = selected?.mode === 'route' ? selected : undefined;
  const identity = identifyModel(routing, request), requestedModel = options.model ?? identity?.model ?? role?.model;
  const model = requestedModel ? canonicalModelId(routing, requestedModel) : undefined;
  if (!model || !routing.models[model]) return [];
  const read = role?.access === 'read', nativeOnly = options.role === 'manager' || options.nativeOnly;
  const sourcesFor = (model: string) => {
    const sources = modelSources(routing, model, { readonly: read, nativeOnly, available: options.available });
    return options.preferNative
      ? sources.sort((a, b) => Number(a.execution === 'external') - Number(b.execution === 'external'))
      : sources;
  };
  let initial = sourcesFor(model);
  if (options.explicitProvider) {
    const impl = identity?.model === model ? routing.models[model]!.implementations[identity.source] : undefined;
    const permitted = impl && routeEnabled(routing, request) && !(impl.execution === 'external' && (nativeOnly || read && impl.readonlyRoles !== 'trust-instructions'));
    const explicit = permitted ? { ...request, source: identity!.source, step: { source: identity!.source, when: [] } as SourceStep, execution: impl.execution ?? 'native' as const } : undefined;
    const remaining = initial.filter(r => r.source !== explicit?.source).map(route => route.step.source === sourcePolicy(routing, model).steps[0]?.source && !route.step.when.length
      ? { ...route, step: { ...route.step, when: ['auth', 'quota', 'failures', 'unavailable'] as SourceTrigger[] } } : route);
    if (!explicit || options.available && !options.available.some(r => key(r) === key(request))) return [];
    initial = [explicit, ...(options.session?.allowChannelFallback === false ? [] : remaining)];
  }
  else if (options.session?.allowChannelFallback === false) initial = initial.slice(0, 1);
  const result = initial.map(r => ({ ...r, canonicalModel: model }));
  const allowNativeFallback = options.session?.allowFallback !== false && options.session?.retry?.mode !== 'until-cancelled';
  const allowExternalFallback = options.allowExternalModelFallback ?? allowNativeFallback;
  if ((allowNativeFallback || allowExternalFallback) && role?.onAllSourcesDown.mode === 'fallback') {
    for (const fallback of role.onAllSourcesDown.models) {
      if (fallback === model) continue;
      const sources = sourcesFor(fallback);
      result.push(...(options.session?.allowChannelFallback === false ? sources.slice(0, 1) : sources)
        .filter(route => route.execution === 'external' ? allowExternalFallback : allowNativeFallback)
        .map(route => ({ ...route, canonicalModel: fallback })));
    }
  }
  return result;
}
export function sourceAllows(step: SourceStep, trigger: SourceTrigger, failures: number): boolean {
  return step.when.includes(trigger) && (trigger !== 'failures' || failures >= (step.failures ?? 1));
}
function ensureModel(routing: ModelRouting, route: ExactRoute, migration: MigrationNotice[]): { model: string; source: string } {
  const known = identifyModel(routing, route); if (known) return known;
  const source = route.provider;
  routing.sources[source] ??= { id: source, name: source, kind: 'custom', enabled: true, accounts: [] };
  const identity = displayIdentity(route.provider, route.model);
  const grouped = Object.values(routing.models).find(model => !model.id.startsWith('local/') && identityKey(model) === identity.company + '/' + identity.id);
  if (grouped) {
    const previous = grouped.implementations[source];
    if (previous) previous.aliases = [...new Set([...(previous.aliases ?? []), route.model])].filter(id => id !== previous.model);
    else grouped.implementations[source] = { provider: route.provider, model: route.model };
    return { model: grouped.id, source };
  }
  const model = 'local/' + encodeURIComponent(route.provider) + '/' + encodeURIComponent(route.model), family = 'local/' + source;
  routing.families[family] ??= { name: identity.company === 'Other' ? '其他' : identity.company, vendor: identity.company, policy: { steps: [{ source, when: [] }], returnAfterMinutes: null } };
  routing.models[model] = { id: model, name: modelDisplayName(route.model), vendor: identity.company, family, implementations: { [source]: { provider: route.provider, model: route.model } } };
  migration.push({ code: 'isolated-model', model, message: 'Unmapped exact route retained as an independent model: ' + route.provider + '/' + route.model });
  return { model, source };
}
/** Executor wins conflicting global source orders. Every difference remains visible in the report. */
export function migrateModelRouting(legacy: ExpertRouting, policy: FallbackPolicy = {}, configured?: unknown, pool: readonly ExactRoute[] = [], externalProviders: readonly string[] = []): RoutingResolution & { expertRouting: ExpertRoutingV3 } {
  const routing = configured ? parseModelRouting(configured) : structuredClone(DEFAULT_MODEL_ROUTING);
  const migration: MigrationNotice[] = [], roles: ExpertRoutingV3['roles'] = {}, familyOrders = new Map<string, { role: string; sources: string[] }>();
  const allPool = new Set(routing.subagentPool.models), fallbackSources: ExactRoute[] = [];
  const roleEntries = Object.entries(legacy.roles).sort(([a], [b]) => a === 'executor' ? -1 : b === 'executor' ? 1 : a.localeCompare(b));
  for (const [role, route] of roleEntries) {
    const primary = ensureModel(routing, route, migration), model = routing.models[primary.model]!;
    if (externalProviders.includes(route.provider)) model.implementations[primary.source]!.execution = 'external';
    const metadata = DEFAULT_ROLE_DEFINITIONS[role] ?? { label: role, access: 'write' as const, description: '' };
    // A v2 role's explicit fallback is its entire authorization, not a prefix of the global chain.
    const candidates = route.fallback && route.onUnavailable !== 'stop' ? [route.fallback] : modelFallbacks(route, policy, { role, source: 'delegation' }, roleRoutePolicy(route));
    const sources = [primary.source], cross: string[] = [];
    for (const candidate of candidates) {
      const mapped = ensureModel(routing, candidate, migration);
      allPool.add(mapped.model);
      if (mapped.model === primary.model) { if (!sources.includes(mapped.source)) sources.push(mapped.source); }
      else {
        if (!cross.includes(mapped.model)) cross.push(mapped.model);
        fallbackSources.push(candidate);
      }
    }
    const previous = familyOrders.get(model.family);
    if (!previous) familyOrders.set(model.family, { role, sources });
    else {
      if (sources.some((s, i) => previous.sources[i] !== s)) migration.push({ code: 'source-order-conflict', role, model: primary.model, message: `${role}: ${sources.join(' → ')}; global order follows ${previous.role}: ${previous.sources.join(' → ')}` });
      for (const source of sources) if (!previous.sources.includes(source)) previous.sources.push(source);
    }
    roles[role] = { ...metadata, model: primary.model, effort: route.effort, onAllSourcesDown: cross.length ? { mode: 'fallback', models: cross, returnAfterMinutes: policy.primaryRecheckMs === undefined ? 10 : policy.primaryRecheckMs / 60000 } : { mode: 'stop' } };
    allPool.add(primary.model);
  }
  // Pool entries are real v2 source choices too, not merely canonical model ids.
  for (const route of [...fallbackSources, ...legacy.extraModels ?? [], ...pool]) {
    const ref = ensureModel(routing, route, migration);
    allPool.add(ref.model);
    const family = routing.models[ref.model]!.family, previous = familyOrders.get(family);
    if (previous) { if (!previous.sources.includes(ref.source)) previous.sources.push(ref.source); }
    else familyOrders.set(family, { role: 'pool', sources: [ref.source] });
  }
  if (!configured) for (const [family, order] of familyOrders) {
    const previous = routing.families[family]!.policy;
    routing.families[family]!.policy = { ...previous, steps: order.sources.map((source, i) => ({ source, when: i ? ['auth', 'quota', 'failures', 'unavailable'] : [], failures: 3 })) };
  }
  // Deployment data supplies the document reviewer; an existing external writer takes precedence.
  if (!roles['reviewer-doc']) {
    const writer = legacy.roles.writer;
    const externalWriter = writer && (externalProviders.includes(writer.provider)
      || routing.models[roles.writer!.model]?.implementations[identifyModel(routing, writer)?.source ?? '']?.execution === 'external');
    const selected = externalWriter ? roles.writer! : roleModels['reviewer-doc'];
    roles['reviewer-doc'] = { ...DEFAULT_ROLE_DEFINITIONS['reviewer-doc']!, model: selected.model, effort: selected.effort, onAllSourcesDown: { mode: 'stop' } };
    const m = routing.models[selected.model]!;
    for (const source of Object.keys(m.implementations)) if (!routing.families[m.family]!.policy.steps.some(s => s.source === source)) routing.families[m.family]!.policy.steps.push({ source, when: ['auth', 'quota', 'failures', 'unavailable'], failures: 3 });
    allPool.add(selected.model);
  }
  routing.subagentPool.models = [...allPool];
  return { modelRouting: routing, expertRouting: parseExpertRoutingV3({ version: 3, roles }, routing), migration };
}
/** Sparse profile storage; console views continue to expose fully materialized routing. */
export interface StoredModelRouting extends ModelRouting {
  inheritDefaults: true;
  removed?: Partial<Record<'models' | 'sources' | 'families', string[]>>;
}
function localRoute(model: string): ExactRoute | undefined {
  const parts = model.split('/');
  if (parts.length !== 3 || parts[0] !== 'local') return undefined;
  try {
    const route = { provider: decodeURIComponent(parts[1]!), model: decodeURIComponent(parts[2]!) };
    return id(route.provider) && id(route.model) && model === 'local/' + encodeURIComponent(route.provider) + '/' + encodeURIComponent(route.model) ? route : undefined;
  } catch (_invalidEncoding) { return undefined; }
}
function materializeModelRouting(value: unknown): ModelRouting {
  const raw = object(value), base = structuredClone(DEFAULT_MODEL_ROUTING);
  const pool = object(raw.subagentPool).models;
  for (const model of [...Object.keys(object(raw.models)), ...Object.keys(object(raw.overrides)), ...(Array.isArray(pool) ? pool : [])]) {
    const route = typeof model === 'string' ? localRoute(model) : undefined;
    if (route) ensureModel(base, route, []);
  }
  for (const field of ['models', 'sources', 'families'] as const) {
    Object.assign(base[field], object(raw[field]));
    const removed = object(raw.removed)[field];
    if (removed !== undefined && (!Array.isArray(removed) || removed.some(k => typeof k !== 'string'))) throw new ModelRoutingError(['removed.' + field]);
    for (const key of removed as string[] ?? []) delete base[field][key];
  }
  return { ...base, ...(raw.catalog ? { catalog: raw.catalog } : {}), ...(raw.sourceCatalogs ? { sourceCatalogs: raw.sourceCatalogs } : {}), ...(raw.removed ? { removed: raw.removed } : {}), overrides: raw.overrides, subagentPool: raw.subagentPool, display: raw.display } as ModelRouting;
}
/** Persist user choices, not the current Host catalog or bundled implementation directory. */
export function storeModelRouting(routing: ModelRouting, _catalog: readonly DelegationModel[] = []): StoredModelRouting {
  const baseline = structuredClone(DEFAULT_MODEL_ROUTING);
  for (const model of Object.keys(routing.models)) { const route = localRoute(model); if (route) ensureModel(baseline, route, []); }
  // Runtime discovery is not a durable default: preserve discovered implementations across cold reads.
  const clean = (value: RoutingModel): RoutingModel => {
    const model = structuredClone(value);
    for (const impl of Object.values(model.implementations)) { delete impl.efforts; delete impl.toolSchema; }
    return model;
  };
  const stored: StoredModelRouting = { version: 1, inheritDefaults: true, ...(routing.catalog ? { catalog: structuredClone(routing.catalog) } : {}), ...(routing.sourceCatalogs ? { sourceCatalogs: structuredClone(routing.sourceCatalogs) } : {}), models: {}, sources: {}, families: {}, overrides: structuredClone(routing.overrides), subagentPool: structuredClone(routing.subagentPool), display: structuredClone(routing.display) };
  for (const [id, model] of Object.entries(routing.models)) if (!baseline.models[id] || !isDeepStrictEqual(clean(model), clean(baseline.models[id]!))) stored.models[id] = clean(model);
  for (const field of ['sources', 'families'] as const) for (const [id, entry] of Object.entries(routing[field])) if (!isDeepStrictEqual(entry, baseline[field][id]) || field === 'sources' && Object.hasOwn(routing.sourceCatalogs ?? {}, id)) Object.assign(stored[field], { [id]: structuredClone(entry) });
  for (const field of ['models', 'sources', 'families'] as const) {
    const removed = [...new Set([...(routing.removed?.[field] ?? []), ...Object.keys(DEFAULT_MODEL_ROUTING[field]).filter(id => !Object.hasOwn(routing[field], id))])].filter(id => !Object.hasOwn(routing[field], id));
    if (removed.length) (stored.removed ??= {})[field] = removed;
  }
  return stored;
}
/** Legacy dispatch consumers receive exact pairs; persisted v3 remains model-only. */
export function projectExpertRouting(resolution: RoutingResolution, available?: readonly ExactRoute[]): ExpertRouting {
  const roles: ExpertRouting['roles'] = {};
  for (const id of Object.keys(resolution.expertRouting.roles)) {
    const r = resolveRoleTier(resolution, id);
    if (r?.mode !== 'route') continue;
    const sources = modelSources(resolution.modelRouting, r.model, { readonly: r.access === 'read', available });
    const primary = sources[0] ?? modelSources(resolution.modelRouting, r.model, { readonly: r.access === 'read' })[0] ?? Object.values(resolution.modelRouting.models[r.model]?.implementations ?? {})[0];
    if (!primary) throw new ModelRoutingError(['No permitted source for role ' + id]);
    roles[id] = { provider: primary.provider, model: primary.model, effort: r.effort, fallback: null };
  }
  return { version: 2, roles, extraModels: expandModelPool(resolution.modelRouting, available) };
}
export function resolveModelRouting(raw: unknown, configured: unknown, policy: FallbackPolicy, legacy: () => ExpertRouting, pool: readonly ExactRoute[] = [], externalProviders: readonly string[] = []): RoutingResolution {
  if (raw == null) return {
    modelRouting: parseModelRouting(configured ?? DEFAULT_MODEL_ROUTING),
    expertRouting: { version: 4, roles: inheritedRoles(), positionDefaults: { manager: { mode: 'inheritParent' } } },
    migration: [],
  };
  if (object(raw).version !== 3 && object(raw).version !== 4) return migrateModelRouting(legacy(), policy, configured, pool, externalProviders);
  const modelRouting = parseModelRouting(object(raw).version === 4 ? configured ?? DEFAULT_MODEL_ROUTING : configured);
  return { modelRouting, expertRouting: parseExpertRoutingConfig(raw, modelRouting), migration: [] };
}
/** Catalog augmentation isolates unknown exact routes; it never silently aliases provider spellings. */
export function addCatalogModels(resolution: RoutingResolution, catalog: readonly DelegationModel[]): void {
  for (const entry of catalog) {
    const known = identifyModel(DEFAULT_MODEL_ROUTING, entry);
    const removed = resolution.modelRouting.removed;
    if (removed?.sources?.includes(known?.source ?? entry.provider) || removed?.models?.includes(known?.model ?? 'local/' + encodeURIComponent(entry.provider) + '/' + encodeURIComponent(entry.model))) continue;
    const ref = ensureModel(resolution.modelRouting, entry, []);
    const impl = resolution.modelRouting.models[ref.model]!.implementations[ref.source]!;
    impl.efforts = entry.efforts;
    if (impl.model === entry.model) {
      if (entry.toolSchema === undefined) delete impl.toolSchema;
      else impl.toolSchema = entry.toolSchema;
    }
    if (entry.execution === 'external') { impl.execution = 'external'; impl.readonlyRoles = entry.readonlyRoles ?? 'reject'; }
  }
}
