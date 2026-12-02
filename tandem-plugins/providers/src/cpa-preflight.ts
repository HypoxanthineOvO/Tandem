import { configuredCpaAccounts, cpaBaseModel, cpaModelAccount, isCpaClaudePool, preflightCpaInventory } from './cpa-account.js';
import { EXPERT_ROLES, LEGACY_TIERS, normalizeExpertRole } from './role-identity.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import { planModelSources, resolveModelRouting } from './model-routing.js';
import { pickCpaPreflightFields } from './cpa-preflight-fields.js';
import { DEFAULT_EXPERT_ROUTING, migrateV1Routing } from './delegation.js';
import { roleFallbackRule, type FallbackPolicy, type RoleFallbackRule } from './fallback-policy.js';
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const safeId = (value: unknown): string | undefined => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/.test(value) ? value : undefined;
/** Whitelist the account/route fields used by inference admission, never credential fields or paths. */
export function projectCpaPreflightConfig(config: unknown): Record<string, unknown> {
  if (!record(config)) return {};
  const result: Record<string, unknown> = {};
  const bindings = (values: unknown) => list(values).filter(record).map(row => ({ ...(safeId(row.id) ? { id: safeId(row.id) } : {}),
    ...(safeId(row.provider) ? { provider: safeId(row.provider) } : {}),
    ...(Object.hasOwn(row, 'routeAccount') ? { routeAccount: safeId(row.routeAccount) ?? '' } : {}),
    ...(row.pairing === 'paired' || row.pairing === 'pending' ? { pairing: row.pairing } : {}),
    ...(typeof (row.poolPriority ?? row.pool_priority) === 'number' && Number.isFinite(row.poolPriority ?? row.pool_priority) ? { poolPriority: row.poolPriority ?? row.pool_priority } : {}) }));
  if (Array.isArray(config.cpaPoolProviders)) result.cpaPoolProviders = config.cpaPoolProviders.filter(safeId);
  if (Object.hasOwn(config, 'accounts')) result.accounts = bindings(config.accounts);
  if (Object.hasOwn(config, 'providerAccess')) result.providerAccess = record(config.providerAccess) ? { version: config.providerAccess.version === 1 ? 1 : 0, bindings: bindings(config.providerAccess.bindings) } : null;
  const route = (value: unknown): Record<string, unknown> => record(value) ? { ...(safeId(value.provider) ? { provider: safeId(value.provider) } : {}), ...(safeId(value.model) ? { model: safeId(value.model) } : {}) } : {};
  if (record(config.expertRouting) && record(config.expertRouting.roles)) {
    const rawRoles = config.expertRouting.roles;
    const roles: Record<string, unknown> = {};
    if (config.expertRouting.version === 3 || config.expertRouting.version === 4) {
      const safe = pickCpaPreflightFields(config);
      try {
        const resolution = resolveModelRouting(safe.expertRouting, safe.modelRouting, {}, () => structuredClone(DEFAULT_EXPERT_ROUTING));
        const ids = Object.keys(resolution.expertRouting.roles);
        if (resolution.expertRouting.version === 4) ids.push('manager');
        const compiled = ids.flatMap(role => (resolution.expertRouting.version === 4 ? ROLE_TIERS : [undefined]).flatMap(tier =>
          planModelSources(resolution, { provider: '', model: '' }, { role, tier }).map(candidate => ({ role, ...route(candidate) }))));
        result.compiledRoutes = [...new Map(compiled.map(item => [JSON.stringify(item), item])).values()];
      } catch (cause) {
        throw new Error('INVALID_PREFLIGHT_ROUTING', { cause });
      }
    } else if (config.expertRouting.version === 1) {
      const legacyRoute = (value: unknown) => {
        if (!record(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
        return { ...route(value), effort: null, fallback: record(value.fallback) ? { ...route(value.fallback), effort: null } : null,
          ...(value.onUnavailable === 'fallback' || value.onUnavailable === 'stop' ? { onUnavailable: value.onUnavailable } : {}) };
      };
      const legacy = Object.fromEntries(Object.entries(rawRoles).map(([name, row]) => {
        if (!record(row)) throw new Error('INVALID_PREFLIGHT_FIELD');
        return [name, Object.fromEntries(LEGACY_TIERS.filter(tier => Object.hasOwn(row, tier)).map(tier => [tier, legacyRoute(row[tier])]))];
      }));
      const migrated = migrateV1Routing({ version: 1, roles: legacy });
      const explicit = new Set(Object.keys(rawRoles).map(name => normalizeExpertRole(name)).filter(name => name && EXPERT_ROLES.includes(name)));
      for (const name of explicit) if (name) {
        const selected = migrated.roles[name];
        roles[name] = { ...route(selected), ...(selected.onUnavailable === 'fallback' ? { fallback: route(selected.fallback) } : {}) };
      }
    } else {
      for (const [name, selected] of Object.entries(rawRoles)) {
        const role = normalizeExpertRole(name);
        if (!role || !EXPERT_ROLES.includes(role) || !record(selected)) continue;
        roles[role] = { ...route(selected), ...(selected.onUnavailable === 'fallback' ? { fallback: route(selected.fallback) } : {}) };
      }
    }
    result.roles = roles;
  }
  if (safeId(config.provider) && safeId(config.model)) result.primary = route(config);
  if (record(config.fallbackPolicy)) {
    const policy = config.fallbackPolicy;
    result.globalRoutes = [...list(record(policy.gpt) ? policy.gpt.terra : []), ...list(record(policy.gpt) ? policy.gpt.other : []), ...list(policy.other)].map(route);
    const rolePolicies: NonNullable<FallbackPolicy['roles']> = {};
    if (record(policy.roles)) for (const [name, value] of Object.entries(policy.roles)) {
      const role = normalizeExpertRole(name);
      if (!role || !EXPERT_ROLES.includes(role) || !record(value)) continue;
      const rule: RoleFallbackRule = {};
      for (const key of ['stop', 'requireExplicit'] as const) if (typeof value[key] === 'boolean') rule[key] = value[key];
      if (typeof value.gptMaxHops === 'number') rule.gptMaxHops = value.gptMaxHops;
      for (const family of ['gemini', 'opus'] as const) if (Array.isArray(value[family])) rule[family] = value[family].flatMap(item => {
        if (!record(item)) throw new Error('INVALID_PREFLIGHT_FIELD');
        const provider = safeId(item.provider), model = safeId(item.model);
        if (!provider || !model) throw new Error('INVALID_PREFLIGHT_FIELD');
        return [{ provider, model }];
      });
      rolePolicies[name as keyof NonNullable<FallbackPolicy['roles']>] = rule;
    }
    result.roleFallbackRoutes = EXPERT_ROLES.flatMap(role => {
      const rule = roleFallbackRule({ roles: rolePolicies }, role);
      return rule.stop ? [] : (['gemini', 'opus'] as const).flatMap(family => (rule[family] ?? []).map(target => ({ role, family, ...target })));
    });
  }
  return result;
}
/** Pure declaration-only preflight: does not resolve credentials, load sessions or issue requests. */
export function cpaSwitchPreflight(config: Record<string, unknown>, primary?: unknown) {
  const inventory = preflightCpaInventory(config.accounts, config.providerAccess);
  const accounts = configuredCpaAccounts(config.accounts, config.providerAccess);
  const providers = Array.isArray(config.cpaPoolProviders) ? new Set(config.cpaPoolProviders) : undefined;
  const declared: { scope: string; provider: string; model: string }[] = [];
  const add = (scope: string, value: unknown) => {
    if (!record(value)) return;
    const provider = safeId(value.provider), model = safeId(value.model);
    if (provider && (providers?.has(provider) ?? isCpaClaudePool(provider)) && model && cpaBaseModel(model).startsWith('claude-')) declared.push({ scope, provider, model });
  };
  add('main', primary ?? config.primary);
  for (const [role, route] of Object.entries(record(config.roles) ? config.roles : {})) {
    add(`role:${role}`, route);
    if (record(route)) add(`role:${role}:fallback`, route.fallback);
  }
  list(config.compiledRoutes).forEach(value => { if (record(value) && safeId(value.role)) add(`role:${value.role}`, value); });
  list(config.globalRoutes).forEach(value => add('global-fallback', value));
  list(config.roleFallbackRoutes).forEach(value => { if (record(value) && typeof value.role === 'string' && (value.family === 'gemini' || value.family === 'opus')) add(`policy-role:${value.role}:${value.family}`, value); });
  const blockedRoutes = declared.filter(route => !inventory.inventoryCount || cpaModelAccount(route.model) !== undefined && !accounts.includes(cpaModelAccount(route.model)!));
  const canSwitch = (inventory.ready || providers?.size === 0 && inventory.status === 'not-configured') && !blockedRoutes.length;
  return { schemaVersion: 1, scope: 'configured-declarations-only', gatewayPairing: 'unverified', canSwitch, exitCode: canSwitch ? 0 : 2,
    inventory, blockedRoutes, mayBlockUnlistedCpaRequests: inventory.inventoryCount === 0,
    ...(!canSwitch ? { suggestedConfig: { id: 'tandem-providers', config: { accounts: [{ id: '<existing-local-account-id>', provider: 'claude-cpa', routeAccount: '<existing-explicit-CPA-prefix>' }] } },
      action: 'Pair existing configured accounts before switching. Edit the matching account records; do not replace the complete accounts array with this illustrative fragment.' } : {}) };
}
