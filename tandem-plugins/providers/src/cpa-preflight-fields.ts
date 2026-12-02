import { ROLE_TIERS } from './console-v3-contract.js';
import { LEGACY_TIERS, normalizeExpertRole } from './role-identity.js';
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function scalars(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(value, key)) {
    const item = value[key];
    if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) throw new Error('INVALID_PREFLIGHT_FIELD');
    result[key] = item;
  }
  return result;
}
function route(value: unknown): unknown {
  if (value === null) return null;
  if (!record(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
  const result = scalars(value, ['provider', 'model', 'effort', 'onUnavailable']);
  if (Object.hasOwn(value, 'fallback')) result.fallback = route(value.fallback);
  return result;
}
function tierRoutes(row: Record<string, unknown>): Record<string, unknown> {
  const tiers = row.tiers;
  if (!record(tiers) || !ROLE_TIERS.every(tier => Object.hasOwn(tiers, tier))) throw new Error('INVALID_PREFLIGHT_FIELD');
  return { ...scalars(row, ['defaultTier']), tiers: rows(tiers, entry => scalars(entry, ['model', 'effort'])) };
}
function bindings(value: unknown): unknown {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
  return value.map(row => {
    if (!record(row)) throw new Error('INVALID_PREFLIGHT_FIELD');
    return scalars(row, ['id', 'provider', 'routeAccount', 'pairing', 'poolPriority', 'pool_priority']);
  });
}
function rows(value: unknown, project: (row: Record<string, unknown>, id: string) => unknown): Record<string, unknown> {
  if (!record(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
  return Object.fromEntries(Object.entries(value).map(([id, row]) => {
    if (!record(row)) throw new Error('INVALID_PREFLIGHT_FIELD');
    return [id, project(row, id)];
  }));
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('INVALID_PREFLIGHT_FIELD');
  return value;
}
function sourcePolicy(row: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(row.steps)) throw new Error('INVALID_PREFLIGHT_FIELD');
  return { ...scalars(row, ['returnAfterMinutes']), steps: row.steps.map(step => {
    if (!record(step)) throw new Error('INVALID_PREFLIGHT_FIELD');
    return { ...scalars(step, ['source', 'failures']), when: strings(step.when) };
  }) };
}
function modelRouting(row: Record<string, unknown>) {
  const result = scalars(row, ['version', 'inheritDefaults']);
  if (Object.hasOwn(row, 'sources')) result.sources = rows(row.sources, source => ({ ...scalars(source, ['id', 'kind', 'enabled']), name: '', accounts: [] }));
  if (Object.hasOwn(row, 'models')) result.models = rows(row.models, model => ({ ...scalars(model, ['id', 'family']), name: '', vendor: '', implementations: rows(model.implementations, impl => ({
    ...scalars(impl, ['provider', 'model', 'execution', 'readonlyRoles']), ...(impl.aliases === undefined ? {} : { aliases: strings(impl.aliases) }),
  })) }));
  if (Object.hasOwn(row, 'families')) result.families = rows(row.families, family => {
    if (!record(family.policy)) throw new Error('INVALID_PREFLIGHT_FIELD');
    return { name: '', vendor: '', policy: sourcePolicy(family.policy) };
  });
  if (Object.hasOwn(row, 'overrides')) result.overrides = rows(row.overrides, sourcePolicy);
  for (const [key, fields] of [['removed', ['sources', 'models', 'families', 'overrides']], ['subagentPool', ['models']], ['display', ['hiddenCards']]] as const) {
    const value = row[key];
    if (!Object.hasOwn(row, key)) continue;
    if (!record(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
    result[key] = Object.fromEntries(fields.filter(field => Object.hasOwn(value, field)).map(field => [field, strings(value[field])]));
  }
  return result;
}
/** Pick only non-credential fields while retaining their patch hierarchy and absent-versus-empty meaning. */
export function pickCpaPreflightFields(value: unknown): Record<string, unknown> {
  if (!record(value)) throw new Error('INVALID_PREFLIGHT_FIELD');
  const result = scalars(value, ['provider', 'model']);
  if (Object.hasOwn(value, 'cpaPoolProviders')) {
    result.cpaPoolProviders = value.cpaPoolProviders === null ? null : strings(value.cpaPoolProviders);
  }
  if (Object.hasOwn(value, 'modelRouting')) {
    if (!record(value.modelRouting)) throw new Error('INVALID_PREFLIGHT_FIELD');
    result.modelRouting = modelRouting(value.modelRouting);
  }
  if (Object.hasOwn(value, 'accounts')) result.accounts = bindings(value.accounts);
  if (Object.hasOwn(value, 'providerAccess')) {
    if (value.providerAccess === null) result.providerAccess = null;
    else {
      if (!record(value.providerAccess)) throw new Error('INVALID_PREFLIGHT_FIELD');
      const access = scalars(value.providerAccess, ['version']);
      if (Object.hasOwn(value.providerAccess, 'bindings')) access.bindings = bindings(value.providerAccess.bindings);
      result.providerAccess = access;
    }
  }
  if (Object.hasOwn(value, 'expertRouting')) {
    if (!record(value.expertRouting)) throw new Error('INVALID_PREFLIGHT_FIELD');
    const routing = scalars(value.expertRouting, ['version']);
    const canonical = routing.version === 3 || routing.version === 4;
    if (Object.hasOwn(value.expertRouting, 'roles')) {
      if (!record(value.expertRouting.roles)) throw new Error('INVALID_PREFLIGHT_FIELD');
      const roles: Record<string, unknown> = {};
      for (const [role, row] of Object.entries(value.expertRouting.roles)) {
        if (!record(row) || !canonical && !normalizeExpertRole(role)) continue;
        if (canonical) {
          const down = row.onAllSourcesDown;
          if (!record(down)) throw new Error('INVALID_PREFLIGHT_FIELD');
          roles[role] = { ...scalars(row, routing.version === 4 ? ['access', 'mode'] : ['model', 'effort', 'access']), ...(routing.version === 4 && row.mode !== 'inheritParent' ? tierRoutes(row) : {}), label: '', description: '', onAllSourcesDown: {
            ...scalars(down, ['mode', 'returnAfterMinutes']), ...(down.models === undefined ? {} : { models: strings(down.models) }),
          } };
          continue;
        }
        const tiers = LEGACY_TIERS.filter(tier => Object.hasOwn(row, tier));
        roles[role] = tiers.length ? Object.fromEntries(tiers.map(tier => [tier, route(row[tier])])) : route(row);
      }
      routing.roles = roles;
    }
    if (routing.version === 4 && value.expertRouting.positionDefaults !== undefined) {
      const position = value.expertRouting.positionDefaults;
      if (!record(position) || !record(position.manager)) throw new Error('INVALID_PREFLIGHT_FIELD');
      routing.positionDefaults = { manager: { ...scalars(position.manager, ['mode']), ...(position.manager.mode === 'tiers' ? tierRoutes(position.manager) : {}) } };
    }
    if (canonical && value.expertRouting.removedRoles !== undefined) routing.removedRoles = strings(value.expertRouting.removedRoles);
    result.expertRouting = routing;
  }
  if (Object.hasOwn(value, 'fallbackPolicy')) {
    if (value.fallbackPolicy === null) result.fallbackPolicy = null;
    else {
      if (!record(value.fallbackPolicy)) throw new Error('INVALID_PREFLIGHT_FIELD');
      const policy: Record<string, unknown> = {};
      if (Object.hasOwn(value.fallbackPolicy, 'gpt')) {
        if (value.fallbackPolicy.gpt === null) policy.gpt = null;
        else {
          if (!record(value.fallbackPolicy.gpt)) throw new Error('INVALID_PREFLIGHT_FIELD');
          const gpt: Record<string, unknown> = {};
          for (const branch of ['terra', 'other']) if (Object.hasOwn(value.fallbackPolicy.gpt, branch)) {
            const rows = value.fallbackPolicy.gpt[branch];
            if (!Array.isArray(rows)) throw new Error('INVALID_PREFLIGHT_FIELD');
            gpt[branch] = rows.map(route);
          }
          policy.gpt = gpt;
        }
      }
      if (Object.hasOwn(value.fallbackPolicy, 'other')) {
        if (!Array.isArray(value.fallbackPolicy.other)) throw new Error('INVALID_PREFLIGHT_FIELD');
        policy.other = value.fallbackPolicy.other.map(route);
      }
      if (Object.hasOwn(value.fallbackPolicy, 'roles')) {
        if (value.fallbackPolicy.roles === null) policy.roles = null;
        else {
          if (!record(value.fallbackPolicy.roles)) throw new Error('INVALID_PREFLIGHT_FIELD');
          const roles: Record<string, unknown> = {};
          for (const [name, row] of Object.entries(value.fallbackPolicy.roles)) {
            if (!normalizeExpertRole(name)) continue;
            if (!record(row)) throw new Error('INVALID_PREFLIGHT_FIELD');
            const rule = scalars(row, ['stop', 'gptMaxHops', 'requireExplicit']);
            for (const branch of ['gemini', 'opus']) if (Object.hasOwn(row, branch)) {
              if (!Array.isArray(row[branch])) throw new Error('INVALID_PREFLIGHT_FIELD');
              rule[branch] = row[branch].map(route);
            }
            roles[name] = rule;
          }
          policy.roles = roles;
        }
      }
      // Non-route retry settings are intentionally absent, not an instruction to clear earlier chains.
      result.fallbackPolicy = policy;
    }
  }
  return result;
}
/** Cordis config-field composition: nested records merge, explicit arrays/scalars replace. */
export function mergeCpaPreflightFields(previous: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const result = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    const prior = result[key];
    result[key] = record(value) && record(prior) ? mergeCpaPreflightFields(prior, value) : value;
  }
  return result;
}
