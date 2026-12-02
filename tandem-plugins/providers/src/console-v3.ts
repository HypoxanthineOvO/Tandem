import { isCpaClaudePool } from './cpa-account.js';
import type { ProviderCatalogDiscovery } from '@deepseek-ai/dsh-llm/types';
import { CatalogOperationError, createCatalogOperations, type CatalogSnapshot } from './catalog-ops.js';
import { projectSeriesCatalog } from './series-catalog.js';
import { sourceDisplayName } from './source-display-name.js';
import { PROVIDER_DISPLAY_NAMES } from './model-display-name.js';
import { compileStrategy, previewStrategy, RoutingStrategyError } from './routing-strategy.js';
/**
 * Name of the provider-access source whose inference connection serves this routing source's provider id.
 * @param access - provider-access model, if configured.
 * @param provider - routing source id, which equals its provider id.
 * @returns a configured name that is not the bare id, or undefined.
 */
function accessSourceName(access: { sources: readonly { name: string; inference: readonly { provider: string }[] }[] } | undefined, provider: string): string | undefined {
  const names = new Set(access?.sources.filter(item => item.inference.some(connection => connection.provider === provider)).map(item => item.name.trim()).filter(name => name && name !== provider));
  return names.size === 1 ? [...names][0] : undefined;
}
/** Revision-based console transaction using the existing Settings/ConfigEditor CAS owner. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ConsoleV3View, ConsoleV3Patch, ConsoleV3Result, ConsoleV3ErrorCode, ExpertRoutingV4, TieredRole, ConsoleTierView, RoleTier, ModelRouting, RuntimeSourceView, QuotaDisplay } from './console-v3-contract.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import { DelegationError, DEFAULT_EXPERT_ROUTING, parseExpertRouting, type DelegationHost, type DelegationSnapshot, type DelegationCatalog, type NamespaceChange, type PathOp } from './delegation.js';
import { addCatalogModels, expandModelPool, modelSources, parseModelRouting, parseExpertRoutingConfig, materializeExpertRoutingV4, resolveRoleTier, resolveModelRouting, sourcePolicy, recommendModel, storeModelRouting, ModelRoutingError, type RoutingResolution } from './model-routing.js';
import { configureExpertRoles } from './role-identity.js';
import type { FallbackPolicy } from './fallback-policy.js';
import { parseStandardPreferences } from './quota-cards.js';
import { validateProviderAccess } from './provider-access.js';
import type { QuotaCardView, ProviderAccessModel } from './quota-types.js';
import { isCpaAccount } from './cpa-account.js';
import type { CpaCapacityPlan } from './cpa-scheduler.js';
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const stable = (v: unknown): string => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => JSON.stringify(k) + ':' + stable(x)).join(',') + '}' : JSON.stringify(v) ?? 'null';
export function consoleV3Revision(snapshot: DelegationSnapshot): string {
  return createHash('sha256').update(stable([snapshot.source, snapshot.pool])).digest('hex');
}
export class ConsoleV3Error extends Error { constructor(readonly code: ConsoleV3ErrorCode, readonly issues: string[] = []) { super(code); } }
export function resolveConsoleRouting(snapshot: DelegationSnapshot, externalProviders?: readonly string[]): RoutingResolution {
  const raw = snapshot.source.value.expertRouting;
  return resolveModelRouting(raw, snapshot.source.value.modelRouting, object(snapshot.source.value.fallbackPolicy) as FallbackPolicy,
    () => raw ? parseExpertRouting(raw) : structuredClone(DEFAULT_EXPERT_ROUTING),
    Array.isArray(snapshot.pool.value.allowedModels) ? snapshot.pool.value.allowedModels : [], externalProviders);
}
function resolvedWithCatalog(snapshot: DelegationSnapshot, catalog: DelegationCatalog): RoutingResolution {
  const resolution = resolveConsoleRouting(snapshot, catalog.models.filter(model => model.execution === 'external').map(model => model.provider));
  addCatalogModels(resolution, catalog.models);
  return resolution;
}
function projectSourceAccounts(routing: ModelRouting, access?: ProviderAccessModel, cpaPlan?: CpaCapacityPlan, isCpaPool = isCpaClaudePool) {
  const viewSources = structuredClone(routing.sources);
  const capacityAccounts = Array.isArray(cpaPlan?.accounts) ? cpaPlan.accounts : [];
  const cpaBindings = access?.bindings.filter(binding => isCpaAccount(binding.routeAccount) && binding.pairing !== 'pending' && binding.scope.kind === 'account' && access.sources.some(owner => owner.id === binding.sourceId && owner.inference.some(i => (i.provider === 'claude-cpa' || isCpaPool(i.provider)) && binding.connectionIds.includes(i.connectionId))) && access.connectors.some(c => c.id === binding.connectorId && ['cpa', 'legacy-cpa-file'].includes(c.parser.id) && c.bindingIds.includes(binding.id))) ?? [];
  const providerSources = new Map<string, Set<string>>();
  for (const model of Object.values(routing.models)) for (const [sourceId, implementation] of Object.entries(model.implementations)) {
    const owners = providerSources.get(implementation.provider) ?? new Set<string>(); owners.add(sourceId); providerSources.set(implementation.provider, owners);
  }
  const bindingsBySource = new Map<string, Set<string>>();
  const poolSources = new Set<string>();
  for (const source of Object.values(viewSources)) {
    const providers = new Set([source.id, ...(source.id === 'deepseek-official' ? ['deepseek'] : []), ...Object.values(routing.models).flatMap(model => model.implementations[source.id] && providerSources.get(model.implementations[source.id]!.provider)?.size === 1 ? [model.implementations[source.id]!.provider] : [])]);
    const owners = access?.sources.filter(owner => owner.id === source.id || owner.inference.some(i => providers.has(i.provider))) ?? [];
    const bindingIds = new Set(access?.bindings.filter(binding => owners.some(owner => owner.id === binding.sourceId && (owner.id === source.id || owner.inference.some(i => providers.has(i.provider) && binding.connectionIds.includes(i.connectionId))))).map(binding => binding.id) ?? []);
    bindingsBySource.set(source.id, bindingIds);
    for (const owner of owners) for (const account of owner.accounts) {
      const ids = access?.bindings.filter(binding => bindingIds.has(binding.id) && binding.sourceId === owner.id && 'accountId' in binding.scope && binding.scope.accountId === account.id).map(binding => binding.id) ?? [];
      if (!ids.length) continue;
      const existing = source.accounts.find(item => item.id === account.id);
      if (existing) existing.quotaBindingIds = [...new Set([...(existing.quotaBindingIds ?? []), ...ids])];
      else source.accounts.push({ id: account.id, label: account.name, enabled: owner.enabled, priority: 0, quotaBindingIds: ids });
    }
    if ([...providers].some(isCpaPool)) poolSources.add(source.id);
    if (poolSources.has(source.id) && cpaBindings.length) {
      source.accounts = cpaBindings.flatMap(binding => {
        const owner = access!.sources.find(item => item.id === binding.sourceId)!;
        const account = owner.accounts.find(item => binding.scope.kind === 'account' && item.id === binding.scope.accountId);
        if (!account) return [];
        const existing = source.accounts.find(item => item.id === account.id);
        const configured = access!.connectors.find(item => item.id === binding.connectorId)?.parserOptions?.poolPriority;
        const priority = typeof configured === 'number' ? configured : capacityAccounts.find(item => item?.prefix === binding.routeAccount)?.pool_priority;
        return [{ id: account.id, label: existing?.label ?? account.name, enabled: existing?.enabled ?? owner.enabled,
          priority: typeof priority === 'number' && Number.isFinite(priority) ? priority : existing?.priority ?? 0, quotaBindingIds: [binding.id] }];
      });
    }
    const order = routing.display.accountOrder?.[source.id];
    if (order) source.accounts.sort((a, b) => (order.includes(a.id) ? order.indexOf(a.id) : order.length) - (order.includes(b.id) ? order.indexOf(b.id) : order.length));
  }
  return { viewSources, bindingsBySource, poolSources, cpaBindingIds: new Set(cpaBindings.map(binding => binding.id)) };
}
export function buildConsoleV3View(snapshot: DelegationSnapshot, catalog: DelegationCatalog, cards: QuotaCardView[] = [], runningSources?: RuntimeSourceView[], access?: ProviderAccessModel, cpaPlan?: CpaCapacityPlan, providerName?: (id: string) => string | undefined, isCpaPool = isCpaClaudePool): ConsoleV3View {
  const runtime = runningSources ?? [];
  const resolution = resolvedWithCatalog(snapshot, catalog);
  const { modelRouting: routing, migration } = resolution;
  const experts = materializeExpertRoutingV4(resolution.expertRouting);
  const { viewSources, bindingsBySource, cpaBindingIds, poolSources } = projectSourceAccounts(routing, access, cpaPlan, isCpaPool);
  const series = projectSeriesCatalog(routing);
  const tierView = (id: string, tier: RoleTier): ConsoleTierView => {
    const r = resolveRoleTier(resolution, id, tier);
    if (!r) throw new ModelRoutingError(['roles.' + id]);
    if (r.mode === 'inheritParent') return { model: '', effort: null, sourceIds: [], issues: [] };
    const recommendedModelId = recommendModel(routing, r.model, r, catalog.models, id === 'manager');
    return { model: r.model, effort: r.effort, recommendedModelId,
      sourceIds: modelSources(routing, recommendedModelId, { readonly: r.access === 'read', nativeOnly: id === 'manager' }).map(s => s.source),
      issues: modelSources(routing, recommendedModelId, { readonly: r.access === 'read', nativeOnly: id === 'manager', available: catalog.models, effort: r.effort }).length ? [] : ['modelUnavailable'] };
  };
  const tiers = (id: string) => ({ fast: tierView(id, 'fast'), standard: tierView(id, 'standard'), hard: tierView(id, 'hard') });
  const roles = Object.entries(experts.roles).map(([id, role]) => {
    const tierViews = tiers(id), active = tierViews[role.defaultTier];
    return { ...role, ...active, mode: role.mode ?? 'tiers' as const, tierViews, id, currentSources: runtime.filter(s => s.role === id),
      ...(active.recommendedModelId && active.recommendedModelId !== active.model ? { roleInheritedFromModelId: active.model } : {}),
      preset: role.access === 'read' ? 'subagent-readonly' as const : 'subagent' as const };
  });
  const manager = experts.positionDefaults.manager;
  const managerViews = manager.mode === 'tiers' ? tiers('manager') : undefined;
  const recommendations = new Set([...roles.flatMap(r => Object.values(r.tierViews)), ...Object.values(managerViews ?? {})].map(tier => tier.recommendedModelId));
  const models = Object.values(routing.models).map(model => {
    const { description: _description, ...row } = model;
    const sources = modelSources(routing, model.id), available = modelSources(routing, model.id, { available: catalog.models });
    return { ...row, ...series.row(model.id), recommendedForDelegation: recommendations.has(model.id)
        || routing.subagentPool.models.includes(model.id) && !series.successor(model.id),
      eligibleForExplicitUse: available.length > 0, ...(available.length ? {} : { blockedReason: 'route-unavailable' as const }), currentSources: runtime.filter(r => r.modelId === model.id), policy: sourcePolicy(routing, model.id), inherited: !routing.overrides[model.id], available: !!available.length,
      preferredSource: available[0]?.source ?? sources[0]?.source,
      sources: Object.entries(model.implementations).map(([id, impl]) => ({ id, enabled: routing.sources[id]?.enabled === true, inPolicy: sourcePolicy(routing, model.id).steps.some(step => step.source === id), available: catalog.models.some(entry => entry.provider === impl.provider && entry.model === impl.model) })),
      effectiveSources: available.map(source => source.source),
      efforts: [...new Set(available.flatMap(s => catalog.models.find(m => m.provider === s.provider && m.model === s.model)?.efforts ?? []))],
      usedBy: [...roles.filter(r => r.mode === 'tiers' && Object.values(r.tiers).some(tier => tier.model === model.id)).map(r => r.id),
         ...(manager.mode === 'tiers' && Object.values(manager.tiers).some(tier => tier.model === model.id) ? ['manager'] : [])] };
  });
  return { version: 3, revision: consoleV3Revision(snapshot), config: { modelRouting: routing, expertRouting: experts }, models, runningAgentsAvailable: runningSources !== undefined,
    quotaDisplay: { preferences: structuredClone(access?.preferences ?? []), windows: routing.display.windows ?? {}, accounts: Object.fromEntries(Object.values(viewSources).map(s => [s.id, { order: s.accounts.map(a => a.id), names: Object.fromEntries(s.accounts.map(a => [a.id, a.label])) }])) },
    sources: Object.values(viewSources).map(source => ({ ...source, sourceId: source.id, displayName: sourceDisplayName(source, routing, providerName) ?? accessSourceName(access, source.id) ?? (Object.hasOwn(PROVIDER_DISPLAY_NAMES, source.id) ? PROVIDER_DISPLAY_NAMES[source.id]! : source.name),
       sourceKind: source.kind === 'pool' || poolSources.has(source.id) || access?.sources.some(owner => owner.kind === 'gateway' && (owner.id === source.id || owner.inference.some(connection => connection.provider === source.id))) ? 'gateway' as const : source.kind === 'official' ? 'official' as const : 'relay' as const, hidden: routing.display.hiddenCards.includes(source.id),
      modelIds: models.filter(m => m.implementations[source.id]).map(m => m.id),
      cards: cards.filter(c => bindingsBySource.get(source.id)?.has(c.bindingId)
        || (poolSources.has(source.id) && cpaBindingIds.has(c.bindingId))
        || (!access?.bindings.some(b => b.id === c.bindingId) && (source.quotaSourceIds?.includes(c.provider) || c.provider === source.id || source.accounts.some(a => a.id === c.id)))),
      status: !source.enabled ? 'disabled' as const : catalog.models.some(m => models.some(model => model.implementations[source.id]?.provider === m.provider)) ? 'ready' as const : 'unknown' as const })),
    roles, ...(managerViews ? { managerViews } : {}),
    pool: { models: routing.subagentPool.models, expanded: expandModelPool(routing, catalog.models) }, migration,
    capabilities: { triggers: ['auth', 'quota', 'failures', 'unavailable'], nativeMultiAccount: false, scriptScheduling: false, readonlyExternal: 'trust-instructions' } };
}
function validate(routing: ModelRouting, experts: ExpertRoutingV4<TieredRole>, catalog: DelegationCatalog): void {
  const resolution = { modelRouting: routing, expertRouting: experts, migration: [] };
  const checkModel = (model: string, readonly: boolean, path: string, nativeOnly: boolean) => {
    if (!routing.subagentPool.models.includes(model)) throw new ConsoleV3Error('consolePoolMissing', [path + ': ' + model]);
    if (!modelSources(routing, model, { readonly, nativeOnly }).length) throw new ConsoleV3Error(readonly ? 'consoleRoleAccess' : 'consoleModelMissing', [path + ': ' + model]);
  };
  for (const id of [...Object.keys(experts.roles), 'manager']) {
    for (const tier of ROLE_TIERS) {
      const r = resolveRoleTier(resolution, id, tier);
      if (r?.mode !== 'route') continue;
      const path = id + '.' + tier, readonly = r.access === 'read', nativeOnly = id === 'manager';
      checkModel(r.model, readonly, path, nativeOnly);
      const available = catalog.models;
      const sources = modelSources(routing, r.model, { readonly, nativeOnly, available });
      if (r.effort !== null && !(sources.length
        ? modelSources(routing, r.model, { readonly, nativeOnly, available, effort: r.effort })
        : modelSources(routing, r.model, { readonly, nativeOnly, effort: r.effort })).length) throw new ConsoleV3Error('consoleEffortUnsupported', [path]);
      if (r.onAllSourcesDown.mode === 'fallback') for (const model of r.onAllSourcesDown.models) checkModel(model, readonly, id, nativeOnly);
    }
  }
}
function mapError(error: unknown): ConsoleV3Result<never> {
  if (error instanceof ConsoleV3Error) return { ok: false, code: error.code, issues: error.issues };
  if (error instanceof ModelRoutingError) return { ok: false, code: 'consoleInvalidInput', issues: error.issues };
  if (error instanceof DelegationError) return { ok: false, code: error.code === 'delegationConflict' ? 'consoleConflict' : error.code === 'delegationLocked' ? 'consoleLocked' : error.code === 'delegationInconsistent' ? 'consoleInconsistent' : 'consoleUnavailable' };
  return { ok: false, code: 'consoleApplyFailed' };
}
/** Single queue, one client revision, read-back verified writes and ownership-checked rollback. */
export class ConsoleV3Controller {
  private queue: Promise<void> = Promise.resolve();
  readonly catalog = createCatalogOperations({
    read: async signal => {
      const [snapshot, catalog] = await Promise.all([this.host.read(), this.host.catalog(signal)]);
      return { revision: consoleV3Revision(snapshot), routing: resolvedWithCatalog(snapshot, catalog).modelRouting };
    },
    apply: (snapshot, routing, signal) => this.writeCatalog(snapshot, routing, signal),
    discovery: () => this.extra.discovery?.(),
    registered: provider => this.extra.registered?.(provider) === true,
  });
  constructor(private readonly host: DelegationHost, private readonly cards: (access?: ProviderAccessModel) => QuotaCardView[] | Promise<QuotaCardView[]> = () => [], private readonly extra: { runtime?(): RuntimeSourceView[] | undefined; access?(): ProviderAccessModel; cpaPlan?(): Promise<CpaCapacityPlan | undefined>; legacyQuota?(): boolean; isCpaPool?(id: string | undefined): boolean; discovery?(): ProviderCatalogDiscovery | undefined; registered?(provider: string): boolean; providerName?(id: string): string | undefined } = {}) {}
  async read(signal?: AbortSignal): Promise<ConsoleV3Result<ConsoleV3View>> {
    try {
      const [snapshot, catalog] = await Promise.all([this.host.read(), this.host.catalog(signal)]);
      const access = this.extra.access?.(), cpaPlan = await this.extra.cpaPlan?.();
      return { ok: true, value: buildConsoleV3View(snapshot, catalog, await this.cards(access), this.extra.runtime?.(), access, cpaPlan, this.extra.providerName, this.extra.isCpaPool) };
    } catch (error) { return mapError(error); }
  }
  async save(input: unknown, signal?: AbortSignal): Promise<ConsoleV3Result<ConsoleV3View>> {
    const previous = this.queue; let release!: () => void;
    this.queue = new Promise<void>(r => { release = r; }); await previous;
    try { return { ok: true, value: await this.write(input, signal) }; }
    catch (error) { return mapError(error); }
    finally { release(); }
  }
  async strategy(operation: 'read' | 'preview' | 'save', input: unknown, signal?: AbortSignal) {
    const raw = object(input);
    if (operation === 'preview') {
      try { return { ok: true, decision: previewStrategy(raw.strategy, raw.input), validation: [] }; }
      catch (error) { if (error instanceof RoutingStrategyError) return { ok: false, code: error.code, validation: error.validation }; throw error; }
    }
    const previous = this.queue; let release!: () => void;
    this.queue = new Promise<void>(res => { release = res; }); await previous;
    try {
      signal?.throwIfAborted();
      const snapshot = await this.host.read(), revision = consoleV3Revision(snapshot);
      const policy = object(snapshot.source.value.fallbackPolicy);
      if (operation === 'read') return { ok: true, revision, strategy: policy.strategy ?? null, validation: [] };
      if (raw.expectedRevision !== revision) return { ok: false, code: 'consoleConflict', revision };
      if (!Object.hasOwn(raw, 'strategy') || Object.keys(raw).some(key => !['expectedRevision', 'strategy'].includes(key))) return { ok: false, code: 'consoleInvalidInput' };
      const strategy = raw.strategy === null ? undefined : raw.strategy;
      compileStrategy(strategy);
      const source = snapshot.source;
      if (source.writable === false || source.blockedPaths?.some(path => path.length === 0 || path[0] === 'fallbackPolicy')) return { ok: false, code: 'consoleLocked' };
      const next = { ...policy };
      if (strategy === undefined) delete next.strategy;
      else next.strategy = strategy;
      const ops: PathOp[] = [{ op: 'set', path: ['fallbackPolicy'], value: next }];
      const rollback: PathOp[] = [Object.hasOwn(source.user ?? {}, 'fallbackPolicy')
        ? { op: 'set', path: ['fallbackPolicy'], value: source.user!.fallbackPolicy } : { op: 'unset', path: ['fallbackPolicy'] }];
      await this.host.preflight?.([{ kind: 'source', ns: source.ns, expectedRevision: source.revision, ops, rollback }]);
      signal?.throwIfAborted();
      await this.host.mutate(source.ns, ops, source.revision, source.versionToken);
      const saved = await this.host.read();
      if (!isDeepStrictEqual(object(saved.source.value.fallbackPolicy).strategy, strategy)) return { ok: false, code: 'consoleInconsistent' };
      return { ok: true, revision: consoleV3Revision(saved), strategy: strategy ?? null, validation: [] };
    } catch (error) {
      return error instanceof RoutingStrategyError ? { ok: false, code: error.code, validation: error.validation } : mapError(error);
    } finally { release(); }
  }
  private async writeCatalog(snapshot: CatalogSnapshot, routing: ModelRouting, signal: AbortSignal): Promise<CatalogSnapshot> {
    const previous = this.queue; let release!: () => void;
    this.queue = new Promise<void>(resolve => { release = resolve; }); await previous;
    try {
      const before = await this.host.read(), source = before.source;
      if (consoleV3Revision(before) !== snapshot.revision) throw new CatalogOperationError('CATALOG_REVISION_CONFLICT');
      if (source.writable === false || source.blockedPaths?.some(path => path.length === 0 || path[0] === 'modelRouting')) throw new CatalogOperationError('CATALOG_WRITE_LOCKED');
      const next = parseModelRouting(routing);
      const raw = before.source.value.expertRouting;
      if (object(raw).version === 4) parseExpertRoutingConfig(raw, next);
      const value = storeModelRouting(next);
      const ops: PathOp[] = [{ op: 'set', path: ['modelRouting'], value }];
      const rollback: PathOp[] = [Object.hasOwn(source.user ?? {}, 'modelRouting')
        ? { op: 'set', path: ['modelRouting'], value: source.user!.modelRouting } : { op: 'unset', path: ['modelRouting'] }];
      await this.host.preflight?.([{ kind: 'source', ns: source.ns, expectedRevision: source.revision, ops, rollback }]);
      signal.throwIfAborted();
      await this.host.mutate(source.ns, ops, source.revision, source.versionToken);
      const after = await this.host.read();
      if (!isDeepStrictEqual(after.source.value.modelRouting, value)) throw new CatalogOperationError('CATALOG_WRITE_UNCERTAIN');
      const catalog = await this.host.catalog(signal);
      return { revision: consoleV3Revision(after), routing: resolvedWithCatalog(after, catalog).modelRouting };
    } finally { release(); }
  }
  private async write(input: unknown, signal?: AbortSignal): Promise<ConsoleV3View> {
    const raw = object(input);
    if (typeof raw.revision !== 'string' || Object.keys(raw).some(k => !['revision', 'modelRouting', 'expertRouting', 'quotaDisplay'].includes(k))) throw new ConsoleV3Error('consoleInvalidInput');
    const patch = input as ConsoleV3Patch;
    const before = await this.host.read();
    if (consoleV3Revision(before) !== patch.revision) throw new ConsoleV3Error('consoleConflict');
    const current = resolveConsoleRouting(before);
    if (current.expertRouting.version === 4 && patch.expertRouting && object(patch.expertRouting).version !== 4) {
      throw new ConsoleV3Error('consoleConflict', ['expertRouting.version: refresh Settings']);
    }
    const routing = parseModelRouting(patch.modelRouting ?? current.modelRouting);
    const requestedExperts = structuredClone(patch.expertRouting ?? current.expertRouting);
    if (patch.expertRouting && object(requestedExperts.roles) !== requestedExperts.roles) throw new ConsoleV3Error('consoleInvalidInput', ['expertRouting.roles']);
    if (patch.expertRouting) {
      const removed = Object.keys(current.expertRouting.roles).filter(role => !Object.hasOwn(requestedExperts.roles, role)
        && resolveRoleTier(current, role)?.mode === 'route');
      requestedExperts.removedRoles = [...new Set([...(current.expertRouting.removedRoles ?? []), ...(requestedExperts.removedRoles ?? []), ...removed])]
        .filter(role => !Object.hasOwn(requestedExperts.roles, role));
    }
    const parsedExperts = parseExpertRoutingConfig(requestedExperts, routing);
    const experts = parsedExperts.version === 4 ? parsedExperts : materializeExpertRoutingV4(parsedExperts);
    const catalog = await this.host.catalog(signal, { fresh: true });
    const legacyQuota = this.extra.legacyQuota?.() === true;
    if (legacyQuota && Object.hasOwn(raw, 'quotaDisplay')) {
      const currentDisplay = buildConsoleV3View(before, catalog, [], [], this.extra.access?.(), await this.extra.cpaPlan?.(), undefined, this.extra.isCpaPool).quotaDisplay;
      if (!isDeepStrictEqual(patch.quotaDisplay, currentDisplay)) throw new ConsoleV3Error('consoleLocked');
    }
    if (patch.modelRouting) {
      const previous = buildConsoleV3View(before, catalog).config.modelRouting;
      for (const field of ['models', 'sources', 'families'] as const) {
        const removed = [...new Set([...(routing.removed?.[field] ?? []), ...Object.keys(previous[field]).filter(id => !Object.hasOwn(routing[field], id))])].filter(id => !Object.hasOwn(routing[field], id));
        if (removed.length) (routing.removed ??= {})[field] = removed;
        else if (routing.removed) delete routing.removed[field];
      }
    }
    addCatalogModels({ modelRouting: routing, expertRouting: experts, migration: [] }, catalog.models);
    validate(routing, experts, catalog);
    let providerAccess: ProviderAccessModel | undefined;
    if (!legacyQuota && patch.quotaDisplay) {
      providerAccess = this.extra.access?.();
      if (!providerAccess) throw new ConsoleV3Error('consoleUnavailable', ['quotaDisplay']);
      providerAccess = structuredClone(providerAccess);
      const display = patch.quotaDisplay;
      providerAccess.preferences = parseStandardPreferences(display.preferences, providerAccess);
      for (const [card, windows] of Object.entries(display.windows ?? {})) if (!card || !Array.isArray(windows) || windows.some(w => typeof w !== 'string')) throw new ConsoleV3Error('consoleInvalidInput', ['quotaDisplay.windows']);
      routing.display.windows = structuredClone(display.windows ?? {});
      routing.display.accountOrder = {};
      const { bindingsBySource, cpaBindingIds, poolSources } = projectSourceAccounts(routing, providerAccess, undefined, this.extra.isCpaPool);
      const originalNames = new Map(providerAccess.sources.flatMap(source => source.accounts.map(account => [account, account.name] as const)));
      for (const [source, account] of Object.entries(display.accounts ?? {})) {
        if (!routing.sources[source] || !Array.isArray(account.order) || account.order.some(id => typeof id !== 'string') || Object.values(account.names).some(name => typeof name !== 'string' || name.length > 256)) throw new ConsoleV3Error('consoleInvalidInput', ['quotaDisplay.accounts']);
        routing.display.accountOrder[source] = [...new Set(account.order)];
        for (const a of routing.sources[source]!.accounts) if (account.names[a.id] !== undefined) a.label = account.names[a.id]!;
        // The pool account editor can rename only projected CPA members, not the official quota card.
        const allowedBindings = poolSources.has(source) && cpaBindingIds.size ? cpaBindingIds : bindingsBySource.get(source);
        for (const binding of providerAccess.bindings) {
          if (!allowedBindings?.has(binding.id) || !('accountId' in binding.scope)) continue;
          const accountId = binding.scope.accountId;
          const owner = providerAccess.sources.find(item => item.id === binding.sourceId);
          const target = owner?.accounts.find(item => item.id === accountId);
          const name = target && account.names[target.id];
          if (!target || name === undefined) continue;
          const original = originalNames.get(target);
          if (name === original) continue;
          if (target.name !== original && target.name !== name) throw new ConsoleV3Error('consoleInvalidInput', ['quotaDisplay.accounts']);
          target.name = name;
        }
      }
      providerAccess.origin = 'configured';
      if (validateProviderAccess(providerAccess).length) throw new ConsoleV3Error('consoleInvalidInput', ['quotaDisplay']);
    }
    const changes: NamespaceChange[] = [];
    for (const [kind, fields] of [['source', { modelRouting: storeModelRouting(routing, catalog.models), expertRouting: experts, ...(providerAccess ? { providerAccess } : {}) }]] as const) {
      const snap = before[kind], ops: PathOp[] = [], rollback: PathOp[] = [];
      for (const [field, value] of Object.entries(fields)) {
        if (isDeepStrictEqual(snap.value[field], value)) continue;
        if (snap.writable === false || snap.blockedPaths?.some(path => path.length === 0 || path[0] === field)) throw new ConsoleV3Error('consoleLocked');
        ops.push({ op: 'set', path: [field], value });
        rollback.unshift(Object.hasOwn(snap.user ?? {}, field) ? { op: 'set', path: [field], value: snap.user![field] } : { op: 'unset', path: [field] });
      }
      if (ops.length) changes.push({ kind, ns: snap.ns, expectedRevision: snap.revision, ops, rollback });
    }
    await this.host.preflight?.(changes);
    this.host.onState?.('applying');
    const done: Array<{ change: NamespaceChange; revision: number; token?: string }> = [];
    let uncertain = false;
    try {
      for (const change of changes) {
        signal?.throwIfAborted();
        const now = await this.host.read(), snap = now[change.kind]!;
        for (const kind of ['source', 'pool'] as const) {
          const own = done.find(d => d.change.kind === kind);
          if (now[kind].revision !== (own?.revision ?? before[kind].revision) || now[kind].versionToken !== (own ? own.token : before[kind].versionToken)) throw new ConsoleV3Error('consoleConflict');
        }
        uncertain = true;
        await this.host.mutate(change.ns, change.ops, snap.revision, snap.versionToken);
        const after = (await this.host.read())[change.kind]!;
        if (!change.ops.every(op => op.op === 'set' && isDeepStrictEqual(after.value[op.path[0]!], op.value))) throw new ConsoleV3Error('consoleInconsistent');
        done.push({ change, revision: after.revision, token: after.versionToken }); uncertain = false;
      }
      configureExpertRoles(experts.roles);
      this.host.onState?.('ready');
      const readback = await this.host.read(), access = this.extra.access?.(), cpaPlan = await this.extra.cpaPlan?.();
      return buildConsoleV3View(readback, catalog, await this.cards(access), this.extra.runtime?.(), access, cpaPlan, this.extra.providerName, this.extra.isCpaPool);
    } catch (error) {
      for (const { change, revision, token } of done.reverse()) {
        try { const now = (await this.host.read())[change.kind]!; if (now.revision !== revision || now.versionToken !== token) { uncertain = true; continue; } await this.host.mutate(change.ns, change.rollback, revision, token); }
        catch (_rollbackFailure) { uncertain = true; }
      }
      this.host.onState?.(uncertain ? 'inconsistent' : 'ready');
      if (uncertain) throw new ConsoleV3Error('consoleInconsistent');
      throw error;
    }
  }
}
