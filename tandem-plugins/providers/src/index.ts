import { canonicalRouteFor, parseProviderIds } from './provider-ids.js';
import { createFailureDetailReader } from './failure-detail.js';
import { registerRouteVisibilityFollow } from './route-visibility-follow.js';
import { registerSourceHealth } from './source-health-host.js';
import { createRouteExecutionState } from './route-execution-state.js';
import { compileStrategy } from './routing-strategy.js';
import { refreshNativeQuotaBindings, type NativeQuotaBindings } from './quota-configuration.js';
import { boundedQuotaRead, createQuotaRefreshLoop } from './quota-refresh-loop.js';
import { sourceAccountStatus } from './source-account-status.js';
import { selectModelIntent } from './model-intent.js';
import { ConsoleV3Controller } from './console-v3.js';
import { resolveModelRouting, projectExpertRouting, addCatalogModels, identifyModel, modelSources, routeEnabled, parseModelRouting, parseExpertRoutingConfig, DEFAULT_MODEL_ROUTING } from './model-routing.js';
import { configureExpertRoles } from './role-identity.js';
import { createNativeCatalogSnapshot } from './native-catalog-snapshot.js';
import { addNativeCatalogModels, currentHostModelPool } from './host-model-pool.js';
import { loadDelegationCatalog, parseExpertRouting, DEFAULT_EXPERT_ROUTING } from './delegation.js';
import { CPA_ACCOUNT_PATTERN, exportCpaInventory, preflightCpaInventory, cpaBaseModel, isCpaClaudePool } from './cpa-account.js';
import { createAgyQuotaSnapshot, type CliQuotaProbe } from './agy-quota.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { projectPortalUi } from './portal-config.js';
import { isAccountId } from './account-id.js';
import Schema from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection';
import { AccountLogins, DevinNetworkAuthError, keyFor, localDevin, readAccess, registerDevinFlow, type AccountProvider } from './auth.js';
import { DevinAdapter } from './devin-adapter.js';
import { providerFetch } from './network.js';
import { readUsage, UsageError, type UsageSnapshot } from './usage.js';
import { refreshUsageSnapshot } from './usage-refresh.js';
import { readAntigravityUsage } from './antigravity-usage.js';
import type {} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-credentials';
import type {} from '@deepseek-ai/dsh-authorization';
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment';
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm';
import { publishDeviceLaunch } from './device-launch.js';
import { CpaAccessError } from './cpa-auth.js';
import { NativeAccessError } from './native-auth.js';
import { accountAccess, accountCredentialOwners, accountAuthMethod, API_ENV, defaultUsageProviderIds, supportsAccountUsage, usageAccounts, accountSnapshot, USAGE_KINDS, type AccountBinding } from './accounts.js';
import { nativeMigrationDispatch } from './gemini-migration.js';
import { readRelayUsage, relayQueryURL } from './relay-usage.js';
import { readAdditionalUsage } from './additional-usage.js';
import { registerProviderPolicy } from './provider-policy.js';
import { registerRecoveryGuide } from './recovery-guide.js';
import { createCpaScheduler, readLocalCpaCapacityPlan, type CpaCapacitySource } from './cpa-scheduler.js';
import { registerCpaCatalogAliases } from './cpa-aliases.js';
import { registerRouteEquivalence } from './route-equivalence.js';
import { createRouteEventJournal } from './route-events.js';
import { createRouteVisibilityReader, type VisibilityQuery, type VisibilityRevisionReader } from './route-visibility.js';
import { registerAgentRuntimeTool } from './agent-runtime-tool.js';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import type {} from '@deepseek-ai/dsh-settings';
import type {} from '@deepseek-ai/dsh-config-editor';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { DelegationError } from './delegation.js';
import { createDelegationController } from './delegation-host.js';
import { registerSessionExpertGuide } from './session-expert-guide.js';
import { projectWorkRules } from './work-rule-projection.js';
import { createQuotaPreferencesController, createProviderQuotaController, createQuotaCardsReader, legacyQuotaResults, projectQuotaCards, parseQuotaPreferences, quotaCard, relevantQuota, QuotaCardsError, type QuotaCard, type QuotaPreferences } from './quota-cards.js';
import { compileProviderAccess, configuredProviderAccess, providerCpaAccounts, validateProviderAccess } from './provider-access.js';
import { createQuotaService, createQuotaGenerationProbe } from './quota-service.js';
import { readCodexPoolSnapshotFile } from './codex-pool-snapshot-file.js';
import { cpaQuotaDenial } from './quota-parsers/common.js';
import { saveTypedQuota } from './quota-rpc-guard.js';
import { providerQuotaQueryFetch, quotaQueryFetch } from './quota-query-transport.js';
import { getQuotaParser } from './quota-parsers/index.js';
import type { ProviderAccessModel, QueryFailure, QuotaCardView, QuotaBinding, QuotaConnector } from './quota-types.js';
import { registerQuotaNotices } from './quota-notices.js';
import { createModelPreferencesController, ModelPreferencesError } from './model-preferences.js';
import { defaultModelPreferences } from './client/model-catalog.js';
import type { FallbackPolicy } from './fallback-policy.js';
import { sessionSettings, registerPolicySessionTool, resolvePolicyIdentity, type PolicySession } from './policy-session.js';
import { registerDelegationTools } from './delegate-tool.js';
import { externalRouteCatalog } from './external-routes.js';
import { externalRuntimeReader } from './external-runtime-reader.js';
import { accountsFromProviderSettings } from './provider-settings-directory.js';
import { buildRelayDirectory, type RelayAccountInput } from './relay-directory.js';
import { createProviderBindingController, ProviderBindingError } from './provider-binding.js';

import { ensureInheritedPolicy, validatePolicyRoutes, readPolicyObservation, type ReadPolicySession } from './policy-inheritance.js';
declare module '@deepseek-ai/cordis' { interface Context { vspProviderPolicy: { readonly managesFallback: true } } }
export const name = 'tandem-providers';
export const inject = ['llm', 'credentials', 'authorization', 'sessions', 'sessionQuery'];
export const Config = Schema.object({
  proxyUrl: Schema.string().default('').description('HTTP(S) proxy for account requests; empty uses the existing network.'),
  antigravityProxyUrl: Schema.string().default('').description('Optional dedicated HTTP(S) proxy for Antigravity account requests.'),
  claudeProxyUrl: Schema.string().default('').description('Optional dedicated HTTP(S) proxy for Claude account requests.'),
  usageCacheSeconds: Schema.number().min(10).max(600).default(300),
  quotaSnapshotRefreshSeconds: Schema.number().min(60).max(300).default(60).description('Background quota snapshot refresh cadence; connectors retain their own minimum polling intervals.'),
  deviceLaunchFile: Schema.string().default(''),
  deviceBaseUrl: Schema.string().default(''),
  quotaSourceReader: Schema.union(['v1', 'legacy']).default('v1').description('Provider access/quota reader; legacy restores the pre-P1 account usage projection.'),
  providerAccess: Schema.any().volatile(),
  providerBindingRevisions: Schema.dict(Schema.number()).default({}).hidden().volatile(),
  codexPoolQuotaSnapshotPath: Schema.string().default('').volatile().description('Absolute path to the local Codex pool quota snapshot.'),
  cpaPoolProviders: Schema.union([Schema.const(null), Schema.array(Schema.string())]).default(null).volatile(),
  cpaStatePath: Schema.string(),
  cpaCapacity: Schema.object({ snapshotPath: Schema.string(), inventoryPath: Schema.string(), usageStatePath: Schema.string(), pythonExecutable: Schema.string() }).volatile(),
  ui: Schema.union([Schema.const(null), Schema.object({ portal: Schema.union([Schema.const(null), Schema.object({ visibleOrigins: Schema.array(Schema.string()).required(), returnUrl: Schema.string().required(), label: Schema.string() })]).default(null) })]).default(null),
  accounts: Schema.array(Schema.object({ id: Schema.string().required(), provider: Schema.string(), label: Schema.string(), routeAccount: Schema.string().pattern(CPA_ACCOUNT_PATTERN), credentialRef: Schema.string(), credentialFile: Schema.string(), poolPriority: Schema.number(), relayUsage: Schema.union([Schema.const(null), Schema.object({
    baseUrl: Schema.string().required(), format: Schema.union(['newapi', 'oneapi', 'sub2api', 'custom']),
    statusPath: Schema.string(), accountPath: Schema.string(), tokenPath: Schema.string(),
    dataPath: Schema.string(), remainingField: Schema.string(), usedField: Schema.string(), unlimitedField: Schema.string(),
    currency: Schema.union(['USD', 'CNY']), unitsPerCurrency: Schema.number().min(0.00000001),
    managementUserId: Schema.string(), managementUserIdHeader: Schema.string(),
  })]).default(null), region: Schema.union(['cn', 'global']).default('cn'), managementCredentialRef: Schema.string().pattern(/^[A-Za-z_][A-Za-z0-9_]*$/), billingMultiplier: Schema.number().min(Number.MIN_VALUE).max(100), initialBalanceUSD: Schema.number().min(0), billingBaselineUsedUSD: Schema.number().min(0), billingKeyFingerprint: Schema.string().pattern(/^[a-f0-9]{64}$/) })).default([]).volatile(),
  relayDirectoryAccounts: Schema.array(Schema.object({ id: Schema.string().required(), provider: Schema.string().required(), label: Schema.string(), baseURL: Schema.string(), relayName: Schema.string(), displayName: Schema.string(), relayGroupId: Schema.string(), protocol: Schema.string(), credentialRef: Schema.string(), services: Schema.array(Schema.object({ id: Schema.string().required(), label: Schema.string().required() })), models: Schema.array(Schema.object({ id: Schema.string().required(), name: Schema.string(), displayName: Schema.string(), efforts: Schema.array(Schema.string()) })), modelGrants: Schema.dict(Schema.array(Schema.string())) })).default([]).volatile(),
  hiddenAccounts: Schema.array(Schema.string()).default([]).volatile(),
  hiddenProviders: Schema.array(Schema.string()).default([]).volatile(),
  roleManualDir: Schema.string().default('').description('Role manual directory; empty uses $DSH_HOME/roles.'),
  agentTrigger: Schema.boolean().default(true).description('Register the VSP subagent action in the conversation header.'),
  cliQuotaProbes: Schema.array(Schema.object({
    provider: Schema.string().required(), command: Schema.string().required(), args: Schema.union([Schema.const(null), Schema.array(Schema.string())]).default(null),
    label: Schema.string(), timeoutMs: Schema.number().min(100).max(60000),
    groups: Schema.union([Schema.const(null), Schema.array(Schema.object({ name: Schema.string().required(), id: Schema.string().required(), label: Schema.string() }))]).default(null),
  })).default([]),
  externalProviders: Schema.array(Schema.string().pattern(/^[^\s]+$/u)).default([]).description('Opt-in external ACP backends; not native LLM providers.'),
  externalCatalogAdmission: Schema.boolean().default(false).volatile().description('Use an opted-in ACP backend’s profile externalModels as its deployment allowlist; false preserves the v3 pool intersection.'),
  delegateTool: Schema.boolean().default(false).description('Expose unified delegate through the native delegation service.'),
  cleanEvaluation: Schema.boolean().default(false).description('Enable delegate_eval with the fixed eval-clean preset.'),
  legacyDelegateExpert: Schema.boolean().default(true).description('Keep the legacy delegate_expert tool available.'),
  syncTeams: Schema.boolean().default(false).description('Retained for profile compatibility; Settings does not synchronize AgentTeams.'),
  expertRouting: Schema.any().volatile(),
  modelRouting: Schema.any().volatile(),
  fallbackPolicy: Schema.any().default({}).volatile(),
  quotaCards: Schema.any().default({}).volatile(),
  providerAliases: Schema.dict(Schema.string()).default({}).description('Explicit historical provider id to current registered provider id. No chains or implicit fallback.'),
  modelPreferences: Schema.any().default(defaultModelPreferences()).volatile(),
});
interface Config { providerAliases?: Record<string, string>; modelRouting?: { get(): unknown }; cpaCapacity?: CpaCapacitySource | { get(): CpaCapacitySource | undefined }; cpaStatePath?: string; cpaPoolProviders?: { get(): string[] | null }; ui?: unknown | { get(): unknown }; externalProviders?: string[]; cliQuotaProbes?: CliQuotaProbe[]; externalCatalogAdmission?: { get(): boolean }; quotaSourceReader?: 'v1' | 'legacy'; providerAccess?: { get(): unknown }; codexPoolQuotaSnapshotPath?: { get(): string }; hiddenAccounts?: string[] | { get(): string[] }; hiddenProviders?: string[] | { get(): string[] }; quotaCards?: { get(): unknown }; relayDirectoryAccounts?: RelayAccountInput[] | { get(): RelayAccountInput[] }; agentTrigger?: boolean; delegateTool?: boolean; cleanEvaluation?: boolean; legacyDelegateExpert?: boolean; syncTeams?: boolean; roleManualDir?: string; proxyUrl: string; claudeProxyUrl?: string; antigravityProxyUrl?: string; usageCacheSeconds: number; quotaSnapshotRefreshSeconds?: number; deviceLaunchFile: string; deviceBaseUrl: string; accounts?: AccountBinding[] | { get(): AccountBinding[] }; expertRouting?: { get(): unknown }; fallbackPolicy?: { get(): FallbackPolicy } }
interface Input { provider: AccountProvider; accountId?: string; attempt?: string; value?: string; force?: boolean }
function input(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request.');
  const data = value as Record<string, unknown>;
  if (!isAccountId(data.provider)) throw new Error('Unknown account provider.');
  if (data.accountId !== undefined && !isAccountId(data.accountId)) throw new Error('Invalid account identity.');
  if (data.value !== undefined && (typeof data.value !== 'string' || data.value.length > 8192)) throw new Error('Invalid authorization answer.');
  if (data.attempt !== undefined && (typeof data.attempt !== 'string' || data.attempt.length > 64)) throw new Error('Invalid authorization attempt.');
  if (data.force !== undefined && typeof data.force !== 'boolean') throw new Error('Invalid refresh option.');
  return { provider: data.provider as AccountProvider, accountId: data.accountId as string | undefined, attempt: data.attempt as string | undefined, value: data.value as string | undefined, force: data.force as boolean | undefined };
}

/** Extend native accounts without replacing their adapters, credentials or refresh logic. */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(() => ctx.reflect.provide('vspProviderPolicy', { managesFallback: true as const }), 'VSP: owns request fallback');
  const aliases = parseProviderIds(config.providerAliases);
  ctx.effect(() => ctx.reflect.provide('llmProviderAliases', aliases), 'VSP: exact provider id compatibility');
  const canonicalProvider = (provider: string) => {
    const llm = ctx.llm as typeof ctx.llm & { canonicalProvider?(id: string): string };
    if (llm.canonicalProvider) return llm.canonicalProvider(provider);
    const alias = aliases.get(provider);
    if (!alias) return provider;
    const ids = new Set(llm.listProviders().map(row => row.id));
    return !ids.has(provider) && ids.has(alias) ? alias : provider;
  };
  const canonicalRoute = canonicalRouteFor(canonicalProvider);
  const readPolicySession: ReadPolicySession = async id => {
    const resident = ctx.sessions.get(id as import('@deepseek-ai/dsh-session').SessionId);
    if (resident) return resident;
    try {
      return await readPolicyObservation(ctx.get('sessionQuery') as unknown as Parameters<typeof readPolicyObservation>[0], id);
    } catch { return undefined; }
  };
  const currentModelPool = (): readonly { provider: string; model: string }[] | undefined => {
    const current = ctx.get('subagentModelSelection')?.current();
    return current?.enabled ? current.allowedModels : undefined;
  };
  const policyAccess = {
    ensure: (session: PolicySession) => ensureInheritedPolicy(session, config.fallbackPolicy?.get() ?? {}, readPolicySession, s => ctx.sessions.flush(s as import('@deepseek-ai/dsh-session').Session)),
    nativeRoute: (session: PolicySession, route: { provider: string; model: string }) => {
      return nativeMigrationDispatch(route, currentModelPool(), config.fallbackPolicy?.get().routeMigrations);
    },
    routeAvailable: (route: { provider: string; model: string }) => routeEnabled(routingResolution().modelRouting, route),
    canonicalRoute,
    async validateExact(_session: PolicySession, routes: readonly { provider: string; model: string }[]) {
      for (const route of routes.map(canonicalRoute)) {
        if (!currentModelPool()?.some(item => item.provider === route.provider && item.model === route.model)) {
          throw new Error(`Fallback route ${route.provider}/${route.model} is not in the current Host model pool.`);
        }
        if (!(await ctx.llm.listModels(route.provider)).some(model => model.id === route.model) || !routeEnabled(routingResolution().modelRouting, route)) {
          throw new Error(`Fallback route ${route.provider}/${route.model} is unavailable.`);
        }
      }
    },
    validate: (session: PolicySession, routes: readonly { provider: string; model: string }[]) => validatePolicyRoutes(session, routes.map(canonicalRoute), readPolicySession, ctx.llm, currentModelPool),
  };
  const cpaAccounts = () => Array.isArray(config.accounts) ? config.accounts : config.accounts?.get() ?? [];
  const cpaAccess = () => config.quotaSourceReader === 'legacy' ? undefined : config.providerAccess?.get();
  const cpaBindings = (provider: string) => providerCpaAccounts(cpaAccounts(), configuredProviderAccess(cpaAccess()),
    provider, config.cpaPoolProviders?.get(), canonicalProvider);
  // The pin file records account history across pools. Dispatch eligibility comes from cpaBindings.
  const cpaInventory = () => {
    const legacy = exportCpaInventory(cpaAccounts()).accounts;
    const typed = exportCpaInventory([], cpaAccess()).accounts;
    return [...new Map([...legacy, ...typed].map(account => [account.routeAccount, account])).values()];
  };
  const cpaCapacity = () => config.cpaCapacity && 'get' in config.cpaCapacity ? config.cpaCapacity.get() : config.cpaCapacity;
  const isCpaPool = (provider?: string) => provider !== undefined && (provider === 'claude-cpa' && cpaBindings(provider).hasBindings
    || (config.cpaPoolProviders?.get()?.some(id => canonicalProvider(id) === provider)
      ?? (isCpaClaudePool(provider) && preflightCpaInventory(cpaAccounts(), cpaAccess()).declarationCount > 0)));
  registerCpaCatalogAliases(ctx, isCpaPool);
  registerRouteEquivalence(ctx, canonicalRoute, isCpaPool);
  const cpaScheduler = createCpaScheduler({ statePath: config.cpaStatePath, readPlan: () => readLocalCpaCapacityPlan(cpaCapacity()), readInventory: cpaInventory });
  const visibilityLiveSources = new WeakMap<object, symbol>();
  const liveVisibilityStamp = (session: import('@deepseek-ai/dsh-session').Session) => {
    let source = visibilityLiveSources.get(session);
    if (!source) { source = Symbol('live Session'); visibilityLiveSources.set(session, source); }
    return { source, revision: session.seq };
  };
  const revisionOf: VisibilityRevisionReader = async (id, signal) => {
    const sessionId = id as import('@deepseek-ai/dsh-session').SessionId;
    const live = ctx.sessions.get(sessionId);
    if (live) return liveVisibilityStamp(live);
    const persistence = ctx.get('sessionPersistence');
    if (!persistence) return undefined;
    const stored = await persistence.stat(sessionId, { signal });
    // Promotion may race stat; never reuse a cold fact after a live writer appears.
    const attached = ctx.sessions.get(sessionId);
    if (attached) return liveVisibilityStamp(attached);
    if (ctx.get('sessionPersistence')?.identity !== persistence.identity) return undefined;
    return stored ? { source: persistence.identity, revision: stored.revision } : undefined;
  };
  const query = ctx.get('sessionQuery') as VisibilityQuery;
  const routeVisibility = createRouteVisibilityReader(query, revisionOf);
  const failureDetail = createFailureDetailReader(query);
  registerRouteVisibilityFollow(ctx, routeVisibility);
  registerAgentRuntimeTool(ctx, routeVisibility, externalRuntimeReader(query, undefined, revisionOf));
  registerPolicySessionTool(ctx, () => config.fallbackPolicy?.get() ?? {}, policyAccess);
  let routingEpoch = 0;
  let routingCache: {
    epoch: number;
    raw: unknown;
    models: unknown;
    fallbackRaw: unknown;
    providerKey: string;
    externalKey: string;
    value: ReturnType<typeof resolveModelRouting>;
  } | undefined;
  const invalidateRouting = () => { routingEpoch++; routingCache = undefined; };
  const nativeCatalog = createNativeCatalogSnapshot(signal => loadDelegationCatalog(ctx.llm, signal));
  ctx.effect(async function* () { yield () => { nativeCatalog.dispose(); invalidateRouting(); }; await nativeCatalog.refresh().finally(invalidateRouting); }, 'VSP: preload native catalog snapshot');
  const refreshNativeCatalog = () => {
    invalidateRouting();
    return nativeCatalog.refresh().finally(invalidateRouting);
  };
  ctx.on('llm/adapters-updated', refreshNativeCatalog);
  ctx.on('loader/volatile-update', refreshNativeCatalog);
  ctx.on('credentials/record-updated', refreshNativeCatalog);
  ctx.on('credentials/reference-updated', refreshNativeCatalog);
  const routingResolution = () => {
    const raw = config.expertRouting?.get();
    const models = config.modelRouting?.get(), fallbackRaw = config.fallbackPolicy?.get();
    const providerList = ctx.llm.listProviders();
    const providerKey = providerList.map(provider => provider.id).join('\0');
    const externalModels = (config.externalProviders?.length ?? 0) > 0 ? externalRouteCatalog(ctx, config.externalProviders!) : [];
    const externalKey = externalModels.length ? externalModels.map(m => `${m.provider}:${m.model}:${m.efforts.join(',')}:${m.readonlyRoles}`).join('|') : '';
    if (routingCache && routingCache.epoch === routingEpoch && routingCache.raw === raw && routingCache.models === models
      && routingCache.fallbackRaw === fallbackRaw && routingCache.providerKey === providerKey && routingCache.externalKey === externalKey) {
      return routingCache.value;
    }
    const fallback = fallbackRaw ?? {};
    const result = resolveModelRouting(raw, models, fallback, () => raw ? parseExpertRouting(raw) : structuredClone(DEFAULT_EXPERT_ROUTING), [], config.externalProviders);
    result.settingsRevision = createHash('sha256').update(JSON.stringify([raw, models, fallback])).digest('hex');
    const providers = new Set(providerList.map(provider => provider.id));
    addNativeCatalogModels(result, providers, nativeCatalog.read(providers));
    addCatalogModels(result, externalModels);
    configureExpertRoles(result.expertRouting.roles);
    routingCache = { epoch: routingEpoch, raw, models, fallbackRaw, providerKey, externalKey, value: result };
    return result;
  };
  ctx.effect(() => ctx.reflect.provide('conversationRouteIdentity', {
    identify(input: { provider: string; model: string }) {
      const route = canonicalRoute(input);
      const routing = routingResolution().modelRouting;
      const known = identifyModel(routing, route) ?? identifyModel(routing, { provider: route.provider, model: isCpaPool(route.provider) ? cpaBaseModel(route.model) : route.model });
      return known && { sourceId: known.source, modelId: known.model };
    },
    automaticPolicy: (session: PolicySession) => sessionSettings(session, config.fallbackPolicy?.get() ?? {}),
    nativeCandidates(modelId: string) {
      return modelSources(routingResolution().modelRouting, modelId).filter(route => route.execution === 'native');
    },
    displayProvider(provider: string) {
      const configured = config.modelRouting?.get() as { sources?: Record<string, { name?: string }> } | undefined;
      const name = configured?.sources?.[provider]?.name;
      return name && name !== provider ? name : undefined;
    },
    enabled(input: { provider: string; model: string }) {
      const route = canonicalRoute(input);
      const external = ctx.get('subagents')?.getProvider(route.provider);
      return (!external?.capabilities.externalModel || config.externalProviders?.includes(route.provider) === true)
        && routeEnabled(routingResolution().modelRouting, route);
    },
  }), 'VSP: map conversation locks to logical source and canonical model');
  registerDelegationTools(ctx, { isCpaPool, externalProviders: config.externalProviders, externalModels: () => externalRouteCatalog(ctx, config.externalProviders ?? []), delegateTool: config.delegateTool, cleanEvaluation: config.cleanEvaluation, legacyDelegateExpert: config.legacyDelegateExpert, routing: () => projectExpertRouting(routingResolution()), modelRouting: routingResolution, access: policyAccess, manualDir: () => config.roleManualDir });
  const routeState = createRouteExecutionState(() => routingResolution().modelRouting, session => {
    void ctx.sessions.flush(session).then(ok => { if (!ok) throw new Error('flush failed'); }).catch(() => ctx.logger.warn('VSP takeover notice could not be saved'));
  });
  let agents: Context['agents'] | undefined;
  ctx.inject(['agents'], scope => {
    scope.effect(() => {
      agents = scope.agents;
      return () => { agents = undefined; };
    }, 'VSP: bind live Agent registry');
  });
  const sourceHealth = registerSourceHealth(ctx, input => {
    const route = canonicalRoute(input);
    const routing = routingResolution().modelRouting;
    const identity = identifyModel(routing, route) ?? (isCpaPool(route.provider)
      ? identifyModel(routing, { provider: route.provider, model: cpaBaseModel(route.model) }) : undefined);
    return identity && { sourceId: identity.source, canonicalModelId: identity.model };
  }, () => {
    const routing = routingResolution().modelRouting;
    const hidden = new Set(hiddenList(config.hiddenProviders));
    const visible = new Set(Object.keys(routing.sources).filter(source => !hidden.has(source)));
    for (const model of Object.values(routing.models)) {
      for (const [source, implementation] of Object.entries(model.implementations)) {
        if (hidden.has(implementation.provider)) visible.delete(source);
      }
    }
    return visible;
  }, () => Object.fromEntries([...aliases].filter(([old, id]) => canonicalRoute({ provider: old, model: '' }).provider === id)));
  const journal = createRouteEventJournal(ctx.sessions, { observeParent: readPolicySession });
  const providerPolicy = registerProviderPolicy(ctx, {
    canonicalRoute,
    modelRouting: routingResolution,
    onInvalidStrategy: error => ctx.logger.warn('VSP route strategy rejected: %o', error.validation),
    config: () => config.fallbackPolicy?.get() ?? {},
    beforePlan: agent => policyAccess.ensure(agent.session),
    validateRoutes: (agent, routes) => policyAccess.validate(agent.session, routes),
    validateExactRoutes: (agent, routes) => policyAccess.validateExact(agent.session, routes),
    validateCandidate: (agent, route, signal) => ctx.get('conversationRouteGuard')?.validate(SessionId(agent.session.id), route, 'inference', signal),
    isCpaPool,
    cpaRouteAccounts: provider => cpaBindings(provider).routeAccounts,
    cpaModel: cpaScheduler.selectModel,
    ...journal,
    onExecution(receipt) {
      try {
        const session = ctx.sessions.get(SessionId(receipt.sessionId));
        if (session) routeState.observe(session, receipt);
      } catch (error: unknown) {
        // Missing diagnostics must not replay a request that may already have been sent.
        ctx.logger.warn('VSP execution receipt could not be saved', error instanceof Error ? error.name : 'unknown');
      }
    },
    async onRoute(event, agent, sticky) {
      await journal.onRoute(event, agent);
      if (event.kind === 'retry' || event.kind === 'stop') return;
      const role = (await resolvePolicyIdentity(agent.session, config.fallbackPolicy?.get() ?? {}))?.role;
      routeState.plan(agent.session, event, role, sticky?.returnAt ?? null);
    },
  });
  registerRecoveryGuide(ctx, () => config.fallbackPolicy?.get() ?? {}, providerPolicy.capacity);
  let delegation: ReturnType<typeof createDelegationController> | undefined;
  let consoleV3: ConsoleV3Controller | undefined;
  let quotaPreferences: ReturnType<typeof createQuotaPreferencesController> | undefined;
  let providerQuota: ReturnType<typeof createProviderQuotaController> | undefined;
  let providerBinding: ReturnType<typeof createProviderBindingController> | undefined;
  const connectorGenerations = new Map<string, number>();
  let cpaPlanCache: Awaited<ReturnType<typeof readLocalCpaCapacityPlan>> | undefined;
  let cpaPlanFlight: Promise<void> | undefined;
  let cpaPlanEpoch = 0;
  let preferences: ReturnType<typeof createModelPreferencesController> | undefined;
  let describeProviderSettings: (namespaces?: readonly string[]) => readonly { ns: string; value: unknown }[] = () => [];
  ctx.inject(['settings', 'configEditor', 'systemPrompt'], scope => {
    describeProviderSettings = namespaces => scope.settings.describe({ redactSecrets: true, ...(namespaces ? { namespaces } : {}) });
    scope.effect(() => scope.settings.configure({ auto: false, validateEdit({ current, next, expectedRevision }) {
      if (expectedRevision === undefined) throw new DelegationError('delegationConflict');
      const changed = (field: string) => !isDeepStrictEqual(current[field], next[field]);
      if (changed('providerAccess')) {
        if (config.quotaSourceReader === 'legacy') throw new QuotaCardsError('quotaCardsUnavailable');
        if (next.providerAccess !== undefined && validateProviderAccess(next.providerAccess as ProviderAccessModel).length) throw new QuotaCardsError('quotaCardsInvalid');
      }
      if (changed('fallbackPolicy')) {
        const candidate = next.fallbackPolicy;
        if (candidate != null && (typeof candidate !== 'object' || Array.isArray(candidate))) throw new DelegationError('delegationInvalidInput');
        compileStrategy(candidate && 'strategy' in candidate ? candidate.strategy : undefined);
      }
      if (changed('modelRouting') && next.modelRouting !== undefined) parseModelRouting(next.modelRouting);
      if (changed('expertRouting') || changed('modelRouting')) {
        const version = (value: unknown) => value && typeof value === 'object' && 'version' in value ? value.version : undefined;
        const nextVersion = version(next.expertRouting);
        if (nextVersion === 3 || nextVersion === 4) parseExpertRoutingConfig(next.expertRouting, parseModelRouting(nextVersion === 4 ? next.modelRouting ?? DEFAULT_MODEL_ROUTING : next.modelRouting));
        else if (changed('expertRouting') && next.expertRouting !== undefined) parseExpertRouting(next.expertRouting);
      }
    } }, ctx.fiber), 'VSP: explicit account and expert pages');
    const entries = scope.get('configEditor')?.entries?.() ?? [];
    const ownEntryId = (ctx.fiber as { entry?: { id?: string } } | undefined)?.entry?.id;
    const namespace = (typeof ownEntryId === 'string' && ownEntryId && entries.some(entry => entry.options.id === ownEntryId) ? ownEntryId : undefined)
      ?? (ctx.fiber === undefined ? undefined : entries.find(entry => entry.fiber === ctx.fiber || (entry.fiber as { ctx?: { fiber?: unknown } } | undefined)?.ctx?.fiber === ctx.fiber)?.options.id)
      ?? entries.find(entry => (entry as { disabled?: boolean }).disabled !== true && ((entry.options as { name?: string }).name === name || entry.options.id === name))?.options.id
      ?? entries.find(entry => (entry as { disabled?: boolean }).disabled !== true && entry.options.id === 'vsp-providers')?.options.id
      ?? 'vsp-providers';
    const controller = createDelegationController(scope, { sourceNamespace: namespace, syncTeams: false, externalModels: () => externalRouteCatalog(ctx, config.externalProviders ?? []) });
    delegation = controller;
    consoleV3 = new ConsoleV3Controller(controller.host, access => displayQuotaCards(Date.now(), access), { runtime: () => agents?.list().flatMap(agent => {
      const view = agent.status === 'running' && routeState.current(agent.session);
      return view ? [view] : [];
    }), isCpaPool, discovery: () => ctx.get('providerCatalogDiscovery'), registered: provider => ctx.llm.listProviders().some(row => row.id === provider), providerName: provider => (ctx.llm.listProviders() as readonly { id: string; name?: string }[]).find(row => row.id === provider)?.name, access: providerAccessModel, legacyQuota: () => config.quotaSourceReader === 'legacy', cpaPlan: async () => cpaPlanCache });
    preferences = createModelPreferencesController(scope.settings, namespace, canonicalProvider);
    quotaPreferences = createQuotaPreferencesController(scope.settings, namespace);
    providerQuota = createProviderQuotaController(scope.settings, providerAccessModel, namespace);
    providerBinding = createProviderBindingController({
      read() {
        const form = scope.settings.describe({ namespaces: [namespace], redactSecrets: true }).find(row => row.ns === namespace);
        if (!form) throw new ProviderBindingError('PROVIDER_BINDING_UNAVAILABLE');
        try { return { ...form, writable: scope.settings.writable, blockedPaths: controller.blockedSourcePaths() }; }
        catch (_unavailableLayers) { throw new ProviderBindingError('PROVIDER_BINDING_UNAVAILABLE'); }
      },
      mutate: (ops, revision) => scope.settings.mutate(namespace, ops, revision),
      credentials: ctx.credentials,
      providerIds: () => ctx.llm.listProviders().map(provider => provider.id),
      inferenceRef(provider) {
        const directory = (ctx.llm.listConfigurableProviders?.() ?? []).filter(row => row.provider === provider);
        return accountsFromProviderSettings([{ id: provider }], directory, describeProviderSettings(directory.map(row => row.settingsNs)), [])[0]?.credentialRef;
      },
      useProviderAccess: () => config.quotaSourceReader !== 'legacy',
      usageCacheSeconds: config.usageCacheSeconds,
      changed(accountIds, connectorIds) {
        for (const id of new Set(accountIds)) reset(id);
        invalidateConnectors(connectorIds);
        queueMicrotask(() => {
          try { launchQuotaRefresh(quotaLoop.signal); } catch { logQuotaRefreshFailure(); }
        });
      },
    });
    scope.effect(() => () => { delegation = undefined; consoleV3 = undefined; preferences = undefined; quotaPreferences = undefined; providerQuota = undefined; providerBinding = undefined; describeProviderSettings = () => []; }, 'VSP: detach configuration services');
    registerSessionExpertGuide(scope, (agent, tools) => {
      // Settings writes may still roll back; multi-namespace delegation commits
      // also withhold the projection between their individual writes.
      if (scope.configEditor.editing || !controller.guideReady()) return undefined;
      const expert = config.expertRouting?.get(), models = config.modelRouting?.get();
      const resolution = routingResolution();
      return projectWorkRules(agent, tools, {
        settings: { expert, models, fallback: config.fallbackPolicy?.get(), providerAccess: config.providerAccess?.get() },
        directory: resolution.modelRouting,
        roles: Object.keys(resolution.expertRouting.roles).sort(),
        manualDir: config.roleManualDir,
      });
    });
  });
  ctx.inject(['subagentModelSelection'], scope => {
    type HostPool = { enabled: boolean; allowedModels: { provider: string; model: string }[] };
    type ConfiguredPool = { readonly enabled: boolean; readonly allowedModels: readonly { provider: string; model: string }[] };
    const service = scope.get('subagentModelSelection') as { registerResolver(resolve: (base: ConfiguredPool) => HostPool): () => Promise<void> };
    scope.effect(() => service.registerResolver(base => {
      if (!base.enabled) return { enabled: false, allowedModels: [] };
      const raw = config.expertRouting?.get(), models = config.modelRouting?.get();
      const externalCatalogAdmission = config.externalCatalogAdmission?.get() === true;
      if (raw == null && models == null && !externalCatalogAdmission) return { enabled: true, allowedModels: [...base.allowedModels] };
      const resolution = resolveModelRouting(raw, models, config.fallbackPolicy?.get() ?? {}, () => raw ? parseExpertRouting(raw) : structuredClone(DEFAULT_EXPERT_ROUTING), base.allowedModels, config.externalProviders);
      const nativeProviders = new Set(ctx.llm.listProviders().map(p => p.id));
      const externalCatalog = externalRouteCatalog(ctx, config.externalProviders ?? [], true);
      return { enabled: true, allowedModels: currentHostModelPool(resolution, nativeProviders, externalCatalog, nativeCatalog.read(nativeProviders), externalCatalogAdmission) };
    }), 'VSP: derive current Host model pool');
  });
  const network = providerFetch(config.proxyUrl, config.claudeProxyUrl, config.antigravityProxyUrl);
  const cpaNetworks = new Map<string, ReturnType<typeof providerFetch>>();
  let attachments: AttachmentStore | undefined;
  ctx.inject(['attachments'], scope => { attachments = scope.attachments; scope.effect(() => () => { attachments = undefined; }, 'VSP: detach image store'); });
  const devin = new DevinAdapter(ctx.credentials, network.fetch, () => attachments, (purpose, model, dispatch) =>
    ctx.get('providerNetworkTransport')?.resolveRequest?.({ providerId: 'devin', purpose,
      ...(model === undefined ? {} : { implementationId: `devin/${model}` }),
      credentialOwner: 'devin', origin: 'https://server.codeium.com' }, dispatch));
  const usageCache = new Map<string, { at: number; value: UsageSnapshot }>();
  const inflight = new Map<string, Promise<UsageSnapshot>>();
  const controllers = new Map<string, AbortController>();
  const revisions = new Map<string, number>();
  const fingerprints = new Map<string, string>();
  const readAccounts = () => Array.isArray(config.accounts) ? config.accounts : config.accounts?.get() ?? [];
  const hiddenList = (value: string[] | { get(): string[] } | undefined): readonly string[] => Array.isArray(value) ? value : value?.get() ?? [];
  const isHidden = (account: { id: string; provider: string }) => hiddenList(config.hiddenAccounts).includes(account.id) || hiddenList(config.hiddenProviders).includes(account.provider);
  const visibleAccounts = () => accounts.filter(account => !isHidden(account));
  const providerIds = () => [...new Set([...defaultUsageProviderIds(), ...(ctx.llm.listProviders?.() ?? []).map(provider => provider.id)])];
  const isolatedGoogle = undefined; // Only explicit accounts are admitted; no private-directory discovery.
  const configuredCpaPoolProviders = (pool?: readonly string[] | null) =>
    Array.isArray(pool) ? [...new Set([...pool, ...pool.map(canonicalProvider)])] : pool;
  ctx.on('internal/config', (fiber, next) => {
    const raw = next();
    if (fiber === ctx.fiber) {
      const candidate = Config(raw);
      const routing = candidate.modelRouting?.get(), experts = candidate.expertRouting?.get();
      // The Loader retains the active entry when validation throws before a volatile commit.
      if (experts && typeof experts === 'object' && 'version' in experts && (experts.version === 3 || experts.version === 4)) {
        parseExpertRoutingConfig(experts, parseModelRouting(experts.version === 4 ? routing ?? DEFAULT_MODEL_ROUTING : routing));
      } else if (routing != null) parseModelRouting(routing);
      accountSnapshot([...candidate.accounts.get()], [], isolatedGoogle, providerIds(), configuredCpaPoolProviders(candidate.cpaPoolProviders.get()));
    }
    return raw;
  });
  let accounts = accountSnapshot(readAccounts(), [], isolatedGoogle, providerIds(), configuredCpaPoolProviders(config.cpaPoolProviders?.get())).accounts;
  let accountById = new Map(accounts.map(account => [account.id, account]));
  let hiddenIdentityIds = new Set(accounts.filter(isHidden).map(account => account.id));
  const selectAccount = (args: Input) => {
    const candidates = visibleAccounts().filter(account => account.provider === args.provider);
    const selected = args.accountId ? accountById.get(args.accountId) : candidates.length === 1 ? candidates[0] : accountById.get(args.provider);
    if (!selected || isHidden(selected) || selected.provider !== args.provider) throw new Error('Select a valid account.');
    return selected;
  };
  const lastAttempt = new Map<string, number>();
  const legacyQuotaFailures = new Map<string, { reason: QueryFailure; at: number }>();
  const reset = (accountId?: string) => {
    for (const selected of accountId ? [accountId] : accounts.map(account => account.id)) {
      revisions.set(selected, (revisions.get(selected) ?? 0) + 1);
      lastAttempt.delete(selected);
      legacyQuotaFailures.delete(selected);
      for (const key of usageCache.keys()) if (key.startsWith(`${selected}:`)) usageCache.delete(key);
      for (const [key, controller] of controllers) if (key.startsWith(`${selected}:`)) { controller.abort(); controllers.delete(key); inflight.delete(key); }
      if (selected === 'devin') devin.clear();
    }
  };
  ctx.on('loader/volatile-update', () => {
    invalidateNativeQuotaBindings();
    cpaPlanCache = undefined;
    cpaPlanEpoch++;
    try {
      const next = accountSnapshot(readAccounts(), accounts, isolatedGoogle, providerIds(), configuredCpaPoolProviders(config.cpaPoolProviders?.get()));
      const nextHidden = new Set(next.accounts.filter(isHidden).map(account => account.id));
      const visibilityChanges = [...new Set([...hiddenIdentityIds, ...nextHidden])].filter(id => hiddenIdentityIds.has(id) !== nextHidden.has(id));
      const changed = [...new Set([...next.changed, ...visibilityChanges])];
      if (!changed.length) return;
      // Cancel only changed accounts' quota reads, never active model requests.
      for (const id of changed) { reset(id); fingerprints.delete(id); }
      accounts = next.accounts;
      hiddenIdentityIds = nextHidden;
      accountById = new Map(accounts.map(account => [account.id, account]));
    } catch { ctx.logger.error('VSP account update rejected: invalid account configuration.'); }
  });
  const logins = new AccountLogins(ctx.authorization, () => reset());
  let devinRegistration: AdapterRegistrationHandle | undefined;
  ctx.effect(() => {
    const registration = ctx.llm.registerAdapter(['devin'], devin);
    devinRegistration = registration;
    return () => { devinRegistration = undefined; registration(); };
  }, 'VSP: Devin provider');
  const admitDevinLogin = () => {
    const owner = ctx.get('providerNetworkTransport');
    try {
      owner?.assertOAuth('devin');
      if (owner?.resolveRequest?.({ providerId: 'devin', credentialOwner: 'devin', purpose: 'login', origin: 'https://api.devin.ai' })) {
        throw new DevinNetworkAuthError();
      }
    } catch { throw new DevinNetworkAuthError(); }
  };
  ctx.effect(() => registerDevinFlow(ctx.credentials, ctx.authorization, network.fetch, admitDevinLogin), 'VSP: Devin sign-in');
  const prewarmTimers = new Set<ReturnType<typeof setTimeout>>();
  const invalidateConnectors = (connectorIds: Iterable<string>) => {
    const ids = [...new Set(connectorIds)];
    if (!ids.length) return;
    for (const id of ids) connectorGenerations.set(id, (connectorGenerations.get(id) ?? 0) + 1);
    quotaGeneration.invalidate(ids);
    quotaService.invalidate(ids);
  };
  ctx.on('credentials/record-updated', key => {
    invalidateNativeQuotaBindings();
    for (const account of accounts) if (keyFor(account.provider) === key) reset(account.id);
    try {
      const model = providerAccessModel();
      const connectorIds: string[] = [], bindingIds: string[] = [];
      for (const binding of model.bindings) {
        const source = model.sources.find(s => s.id === binding.sourceId);
        const connections = source?.inference.filter(c => binding.connectionIds.includes(c.connectionId)) ?? [];
        const owns = connections.some(c => {
          if (c.nativeAuthRef === key) return true;
          try { if (isAccountId(c.provider) && keyFor(c.provider) === key) return true; } catch { /* non-account provider id */ }
          return accountCredentialOwners(c.provider, quotaOwnerBinding(binding)).includes(key);
        });
        if (owns) { connectorIds.push(binding.connectorId); bindingIds.push(binding.id); }
      }
      invalidateConnectors(connectorIds);
      if (bindingIds.length) schedulePrewarm(bindingIds);
    } catch { /* Invalid transient config does not widen invalidation. */ }
  });
  ctx.on('credentials/reference-updated', ref => {
    invalidateNativeQuotaBindings();
    for (const account of accounts) if (account.binding?.credentialRef === ref || account.binding?.managementCredentialRef === ref) reset(account.id);
    try {
      const model = providerAccessModel();
      const connectorIds: string[] = [], bindingIds: string[] = [];
      for (const connector of model.connectors) {
        const headerMatch = connector.managementCredentialRef === ref
          || connector.query.some(q => Object.values(q.headers).some(h => 'credentialRef' in h && h.credentialRef === ref));
        const connBindings = model.bindings.filter(b => b.connectorId === connector.id);
        const bindingMatch = connBindings.some(binding => {
          const source = model.sources.find(s => s.id === binding.sourceId);
          const connections = source?.inference.filter(c => binding.connectionIds.includes(c.connectionId)) ?? [];
          return connections.some(c => c.credentialRef === ref || c.nativeAuthRef === ref
            || accountCredentialOwners(c.provider, quotaOwnerBinding(binding, connector)).includes(ref));
        });
        if (headerMatch || bindingMatch) {
          connectorIds.push(connector.id);
          for (const b of connBindings) bindingIds.push(b.id);
        }
      }
      invalidateConnectors(connectorIds);
      if (bindingIds.length) schedulePrewarm(bindingIds);
    } catch { /* Invalid transient config does not widen invalidation. */ }
  });
  ctx.effect(() => () => { logins.close(); reset(); inflight.clear(); void network.close(); for (const route of cpaNetworks.values()) void route.close(); cpaNetworks.clear(); }, 'VSP: release account resources');

  function directoryInputs() {
    const providers = ctx.llm.listProviders?.() ?? [];
    const configurable = ctx.llm.listConfigurableProviders?.() ?? [];
    const declared = Array.isArray(config.relayDirectoryAccounts) ? config.relayDirectoryAccounts : config.relayDirectoryAccounts?.get() ?? [];
    return { providers, configurable, topology: accountsFromProviderSettings(providers, configurable, describeProviderSettings(), readAccounts(), declared, isCpaPool) };
  }
  /** Pure configuration reader. New v1 wins; legacy references are projected, never read as files here. */
  function providerAccessModel(): ProviderAccessModel {
    const configured = config.quotaSourceReader === 'legacy' ? undefined : configuredProviderAccess(config.providerAccess?.get());
    if (configured) return configured;
    let topology: RelayAccountInput[] = [];
    try { topology = directoryInputs().topology; } catch { /* Exact existing account bindings still work without the display directory. */ }
    const legacyAccounts = accounts.filter(account => supportsAccountUsage(account.provider, account.binding) || account.binding).map(account => {
      const declared = topology.find(item => item.id === account.id && item.provider === account.provider);
      return { ...declared, ...account.binding, id: account.id, provider: account.provider, label: account.label };
    });
    const model = compileProviderAccess({ providerAccess: config.quotaSourceReader === 'legacy' ? undefined : config.providerAccess?.get(), accounts: legacyAccounts,
      relayDirectoryAccounts: Array.isArray(config.relayDirectoryAccounts) ? config.relayDirectoryAccounts : config.relayDirectoryAccounts?.get() ?? [],
      quotaCards: config.quotaCards?.get() ?? {}, providerIds: providerIds(), usageCacheSeconds: config.usageCacheSeconds });
    return model;
  }
  const resolveQuotaCredential = async (ref: string) => (await ctx.credentials.resolve(credentialRef(ref)))?.value;
  function quotaOwnerBinding(binding: QuotaBinding, connector?: QuotaConnector): AccountBinding | undefined {
    const id = 'accountId' in binding.scope ? binding.scope.accountId : undefined;
    const existing = id ? accountById.get(id) : undefined;
    const model = providerAccessModel();
    if (existing && model.origin === 'legacy-projection') return existing.binding ?? { id: existing.id, provider: existing.provider };
    const source = model.sources.find(s => s.id === binding.sourceId), connection = source?.inference.find(c => binding.connectionIds.includes(c.connectionId));
    if (!id || !connection) return undefined;
    return { ...((connector ?? model.connectors.find(c => c.id === binding.connectorId))?.parserOptions ?? {}), id, provider: connection.provider, credentialRef: connection.credentialRef };
  }
  const admitLegacyAccountEgress = (provider: string, owners: readonly string[], networkProfileRef?: string) => {
    const routes = provider === 'claude-cpa' ? [provider, canonicalProvider('anthropic')] : provider === 'deepseek' ? [provider, 'deepseek-official'] : [provider];
    try {
      if (networkProfileRef) throw new Error('Unscoped quota transport');
      const networkOwner = ctx.get('providerNetworkTransport');
      for (const route of routes) networkOwner?.assertLegacyEgress?.(route, owners);
    } catch { throw new NativeAccessError('NETWORK_TRANSPORT_UNSUPPORTED'); }
  };
  const admitQuotaOwner = (connector: QuotaConnector, binding: QuotaBinding) => {
    if (!connector.parser.id.startsWith('official-') && connector.parser.id !== 'legacy-cpa-file') return;
    const model = providerAccessModel();
    const source = model.sources.find(row => row.id === binding.sourceId && row.enabled);
    const current = model.connectors.find(row => row.id === connector.id && row.enabled);
    if (!source || !current || !model.bindings.some(row => row.id === binding.id && isDeepStrictEqual(row, binding))
      || !isDeepStrictEqual(current, connector)) throw Object.assign(new Error('Quota binding was revoked.'), { reason: 'forbidden' });
    const bound = source.inference.filter(row => binding.connectionIds.includes(row.connectionId));
    if (!bound.length) throw Object.assign(new Error('Quota owner is unavailable.'), { reason: 'forbidden' });
    for (const connection of bound) {
      const owners = [...accountCredentialOwners(connection.provider, quotaOwnerBinding(binding, connector)), connection.credentialRef, connection.nativeAuthRef];
      try { admitLegacyAccountEgress(connection.provider, owners.filter((id): id is string => typeof id === 'string'), connection.networkProfileRef); }
      catch { throw Object.assign(new NativeAccessError('NETWORK_TRANSPORT_UNSUPPORTED'), { reason: 'unsupported' }); }
    }
  };
  const quotaOwnerAccess = async (connector: QuotaConnector, binding: QuotaBinding, signal: AbortSignal) => {
    admitQuotaOwner(connector, binding);
    const model = providerAccessModel(), source = model.sources.find(s => s.id === binding.sourceId), connection = source?.inference.find(c => binding.connectionIds.includes(c.connectionId));
    const ownerBinding = quotaOwnerBinding(binding, connector);
    if (!connection || !ownerBinding) return undefined;
    if (model.origin === 'legacy-projection' && !accountById.get(ownerBinding.id)?.binding) {
      // Presence metadata is enough to omit quota reads for unconfigured default accounts.
      const { provider } = connection;
      const ref = ownerBinding.credentialRef ?? API_ENV[provider];
      const record = await ctx.credentials.describeRecord?.(keyFor(provider));
      signal.throwIfAborted();
      if (!record?.configured && !(ref && (await ctx.credentials.describe?.(credentialRef(ref)))?.configured)) return undefined;
    }
    // Reuse the existing credential owner. Quota reads never acquire OAuth refresh ownership.
    return accountAccess(ctx.credentials, connection.provider, ownerBinding, false, signal);
  };
  const queryFetch = providerQuotaQueryFetch(providerAccessModel, () => ctx.get('providerNetworkTransport'));
  const quotaGeneration = createQuotaGenerationProbe({ resolveCredential: resolveQuotaCredential, access: quotaOwnerAccess, queryFetch, admitOwner: admitQuotaOwner });
  const quotaService = createQuotaService({ model: providerAccessModel, parser: getQuotaParser, fetch: quotaQueryFetch, queryFetch, resolveCredential: resolveQuotaCredential,
    readCodexPoolSnapshot: signal => readCodexPoolSnapshotFile(config.codexPoolQuotaSnapshotPath?.get(), signal),
    generation: connector => JSON.stringify([connectorGenerations.get(connector.id) ?? 0, quotaGeneration.generation(connector),
      connector.parser.id === 'codex-pool-snapshot' ? config.codexPoolQuotaSnapshotPath?.get() : undefined]),
    access: quotaOwnerAccess,
    admitOwner: admitQuotaOwner,
    ownerFetch: async (connector, binding, signal) => {
      const guard = (fetcher: typeof fetch): typeof fetch => (input, init) => {
        admitQuotaOwner(connector, binding);
        return fetcher(input, init);
      };
      const access = await quotaOwnerAccess(connector, binding, signal);
      if (access && 'proxyUrl' in access && typeof access.proxyUrl === 'string' && access.proxyUrl) {
        let routed = cpaNetworks.get(access.proxyUrl);
        if (!routed) { routed = providerFetch(config.proxyUrl, access.proxyUrl, config.antigravityProxyUrl); cpaNetworks.set(access.proxyUrl, routed); }
        return guard(routed.fetch);
      }
      return guard(network.fetch);
    },
    legacyBinding: binding => { const owner = quotaOwnerBinding(binding); return owner ? { ...owner } : undefined; },
  });
  let activeAllReads = 0;
  const activeBindingReads = new Map<string, number>();
  const isQuotaRefreshing = (bindingIds?: ReadonlySet<string>): boolean => {
    if (activeAllReads > 0) return true;
    if (activeBindingReads.size > 0) {
      if (!bindingIds) return true;
      for (const id of bindingIds) if ((activeBindingReads.get(id) ?? 0) > 0) return true;
    }
    return quotaService.isRefreshing(bindingIds);
  };
  async function sharedQuotaRead(input: Parameters<typeof quotaService.read>[0] = {}) {
    const model = providerAccessModel();
    if (input.bindingId) {
      if (!input.manual && quotaService.staleConnectorIds(new Set([input.bindingId]), model).length === 0) {
        return quotaService.peek();
      }
      activeBindingReads.set(input.bindingId, (activeBindingReads.get(input.bindingId) ?? 0) + 1);
      try {
        // Exact inference-directed refresh remains independent from UI visibility.
        await quotaGeneration.sample(model, input.bindingId);
        return await quotaService.read(input);
      } finally {
        const next = (activeBindingReads.get(input.bindingId) ?? 1) - 1;
        if (next <= 0) activeBindingReads.delete(input.bindingId);
        else activeBindingReads.set(input.bindingId, next);
      }
    }
    const sourcesById = new Map(model.sources.map(item => [item.id, item]));
    const visible = (input.bindingIds ? model.bindings.filter(b => input.bindingIds!.has(b.id)) : model.bindings).filter(binding => {
      const source = sourcesById.get(binding.sourceId);
      const id = 'accountId' in binding.scope ? binding.scope.accountId ?? binding.id : binding.id;
      return source?.inference.some(connection => binding.connectionIds.includes(connection.connectionId) && !isHidden({ id, provider: connection.provider }));
    });
    const visibleIds = new Set(visible.map(binding => binding.id));
    if (!visibleIds.size) return quotaService.peek();
    const staleIds = input.manual ? undefined : new Set(quotaService.staleConnectorIds(visibleIds, model));
    if (staleIds && !staleIds.size) return quotaService.peek();
    activeAllReads++;
    try {
      const byConnector = new Map<string, QuotaBinding[]>();
      for (const binding of visible) {
        if (staleIds && !staleIds.has(binding.connectorId)) continue;
        const group = byConnector.get(binding.connectorId);
        if (group) group.push(binding);
        else byConnector.set(binding.connectorId, [binding]);
      }
      await Promise.all(model.connectors.map(async connector => {
        const bindings = byConnector.get(connector.id);
        if (!bindings) return;
        // Probe and refresh each connector independently; a slow owner probe cannot delay other sources.
        await quotaGeneration.sample({ ...model, bindings, connectors: [connector] });
        await quotaService.read({ ...input, bindingIds: new Set(bindings.map(binding => binding.id)) });
      }));
      return quotaService.peek();
    } finally {
      activeAllReads = Math.max(0, activeAllReads - 1);
    }
  }
  function schedulePrewarm(bindingIds: Iterable<string>, delayMs = 250) {
    if (config.quotaSourceReader === 'legacy') return;
    const scoped = new Set(bindingIds);
    const timer = setTimeout(() => {
      prewarmTimers.delete(timer);
      if (quotaAbort.signal.aborted || config.quotaSourceReader === 'legacy') return;
      refreshNativeMetadata(quotaAbort.signal);
      void sharedQuotaRead({ bindingIds: scoped }).catch(logQuotaRefreshFailure);
    }, delayMs);
    timer.unref?.();
    prewarmTimers.add(timer);
  }
  ctx.effect(() => () => {
    for (const timer of prewarmTimers) clearTimeout(timer);
    prewarmTimers.clear();
    quotaGeneration.dispose();
    quotaService.dispose();
  }, 'VSP: dispose shared quota service');
  let nativeQuotaSnapshot: { model: ProviderAccessModel; bindings: Map<string, boolean> } | undefined;
  let nativeQuotaFlight: AbortController | undefined;
  let nativeQuotaRevision = 0;
  function invalidateNativeQuotaBindings() {
    nativeQuotaFlight?.abort();
    nativeQuotaFlight = undefined;
    if (nativeQuotaSnapshot?.bindings.size) nativeQuotaRevision++;
    nativeQuotaSnapshot = undefined;
  }
  function peekNativeQuotaBindings(model: ProviderAccessModel): NativeQuotaBindings | undefined {
    return nativeQuotaSnapshot && isDeepStrictEqual(nativeQuotaSnapshot.model, model) ? nativeQuotaSnapshot.bindings : undefined;
  }
  function refreshNativeMetadata(owner: AbortSignal) {
    if (owner.aborted) return;
    const model = providerAccessModel();
    if (nativeQuotaSnapshot && !isDeepStrictEqual(nativeQuotaSnapshot.model, model)) invalidateNativeQuotaBindings();
    if (nativeQuotaFlight) return;
    const snapshot = nativeQuotaSnapshot ??= { model, bindings: new Map() };
    const flight = nativeQuotaFlight = new AbortController();
    const signal = AbortSignal.any([owner, flight.signal]);
    void refreshNativeQuotaBindings(model, ctx.credentials, signal, (id, configured) => {
      if (signal.aborted || nativeQuotaSnapshot !== snapshot || snapshot.bindings.get(id) === configured) return;
      snapshot.bindings.set(id, configured);
      nativeQuotaRevision++;
    }).catch(logQuotaRefreshFailure).finally(() => {
      if (nativeQuotaFlight === flight) nativeQuotaFlight = undefined;
    });
  }
  function safeQuotaCards(results = quotaService.peek(), model = providerAccessModel(), selectedModel?: string, includeHidden = false, native?: NativeQuotaBindings): QuotaCardView[] {
    return projectQuotaCards(model, results, selectedModel, undefined, native).filter(card => includeHidden || !isHidden(card));
  }
  function relayDirectory() {
    const { providers, configurable, topology } = directoryInputs();
    const bindings = readAccounts();
    const visibleTopology = topology.filter(account => !isHidden(account) && !bindings.some(binding => binding.id === account.id && isHidden({ id: binding.id, provider: binding.provider ?? binding.id })));
    return buildRelayDirectory(providers.filter(provider => !isHidden({ id: provider.id, provider: provider.id }) && (!topology.some(account => account.provider === provider.id) || visibleTopology.some(account => account.provider === provider.id))), visibleTopology, [], configurable.filter(provider => !hiddenList(config.hiddenProviders).includes(provider.provider)));
  }
  async function status() {
    const selectedAccounts = visibleAccounts();
    const localAvailable = selectedAccounts.some(account => account.provider === 'devin') ? await localDevin().then(() => true, () => false) : false;
    let topology: RelayAccountInput[] = [];
    try { topology = directoryInputs().topology; } catch (_publicSettingsUnavailable) { /* Native account status remains readable; custom routes report unknown. */ }
    return Promise.all(selectedAccounts.map(async account => {
      const { id, provider, label, binding } = account;
      const method = accountAuthMethod(account, selectedAccounts);
      const usageAvailable = supportsAccountUsage(provider, binding);
      const login = method === 'oauth' ? logins.view(provider) : undefined;
      if (!usageAvailable) {
        const ref = binding?.credentialRef ?? topology.find(item => item.id === id && item.provider === provider)?.credentialRef;
        try {
          if (!ref || typeof ctx.credentials.describe !== 'function') return { id, provider, label, method, usageAvailable, revision: revisions.get(id) ?? 0, connected: false, configured: Boolean(binding), connectionState: 'unknown' };
          const info = await ctx.credentials.describe(credentialRef(ref));
          return { id, provider, label, method, usageAvailable, revision: revisions.get(id) ?? 0, connected: info.configured, configured: Boolean(binding) || info.configured, credentialConfigured: info.configured, connectionState: info.configured ? 'configured' : 'unconfigured', source: info.source };
        } catch (_descriptionUnavailable) {
          return { id, provider, label, method, usageAvailable, revision: revisions.get(id) ?? 0, connected: false, configured: Boolean(binding), connectionState: 'unknown' };
        }
      }
      try {
        const access = await accountAccess(ctx.credentials, provider, binding);
        return { id, provider, label, method, usageAvailable, revision: revisions.get(id) ?? 0, connected: !!access, configured: Boolean(binding) || !!access, source: access?.source, managementAvailable: !!binding?.relayUsage && !!binding.managementCredentialRef, managementConfigured: !!binding?.relayUsage && !!binding.managementCredentialRef && !!(await ctx.credentials.describe?.(credentialRef(binding.managementCredentialRef)))?.configured, expiresAt: access?.expires, localAvailable: provider === 'devin' && localAvailable, login, catalogError: provider === 'devin' ? devin.catalogError : undefined };
      } catch (error) { return { id, provider, label, method, usageAvailable, revision: revisions.get(id) ?? 0, connected: false, configured: Boolean(binding), detail: error instanceof CpaAccessError ? error.code : 'credentialExpired', localAvailable: provider === 'devin' && localAvailable, login }; }
    }));
  }
  function admitLegacyUsageAccount(account: ReturnType<typeof selectAccount>) {
    const accountId = account.id;
    if (accountById.get(accountId) !== account) throw new Error('usageAccountChanged');
    const refs = [...accountCredentialOwners(account.provider, account.binding),
      account.binding?.managementCredentialRef];
    const model = providerAccessModel();
    const bindings = model.bindings.filter(binding => 'accountId' in binding.scope && binding.scope.accountId === accountId);
    const declaredNetworks = model.sources.flatMap(source => source.inference.filter(connection =>
      bindings.some(binding => binding.sourceId === source.id && binding.connectionIds.includes(connection.connectionId))));
    const owners = refs.filter((id): id is string => typeof id === 'string');
    admitLegacyAccountEgress(account.provider, owners);
    for (const connection of declaredNetworks) {
      admitLegacyAccountEgress(connection.provider, owners, connection.networkProfileRef);
    }
  }
  async function usage(args: Input, signal: AbortSignal, refreshAccess = true) {
    const account = selectAccount(args);
    if (!supportsAccountUsage(account.provider, account.binding)) throw new Error('This provider has no VSP usage adapter.');
    const accountId = account.id;
    const admit = () => admitLegacyUsageAccount(account);
    admit();
    const access = await accountAccess(ctx.credentials, args.provider, account.binding, refreshAccess, signal, admit);
    signal.throwIfAborted();
    admit();
    if (accountById.get(accountId) !== account) throw new Error('usageAccountChanged');
    if (!access) {
      if (!refreshAccess) throw new UsageError(401);
      throw new Error('Sign in to this provider first.');
    }
    const fingerprint = createHash('sha256').update(access.token).digest('hex');
    if (fingerprints.has(accountId) && fingerprints.get(accountId) !== fingerprint) reset(accountId);
    fingerprints.set(accountId, fingerprint);
    const revision = revisions.get(accountId) ?? 0;
    const key = `${accountId}:${fingerprint}`;
    const cached = usageCache.get(key);
    if (cached && Date.now() - cached.at < (args.force ? 10_000 : config.usageCacheSeconds * 1000)) return cached.value;
    const pending = inflight.get(key);
    if (pending) return pending;
    if (Date.now() - (lastAttempt.get(accountId) ?? 0) < 5000) throw new Error('Please wait a few seconds before refreshing again.');
    lastAttempt.set(accountId, Date.now());
    const kind = USAGE_KINDS[args.provider as keyof typeof USAGE_KINDS];
    const relay = account.binding?.relayUsage, managementRef = account.binding?.managementCredentialRef;
    let usageFetch = relay ? network.fetchRelay(relayQueryURL(relay.baseUrl, '/').origin) : network.fetch;
    if (args.provider === 'claude-cpa' && 'proxyUrl' in access && typeof access.proxyUrl === 'string' && access.proxyUrl) {
      let routed = cpaNetworks.get(access.proxyUrl);
      if (!routed) { routed = providerFetch(config.proxyUrl, access.proxyUrl, config.antigravityProxyUrl); cpaNetworks.set(access.proxyUrl, routed); }
      usageFetch = routed.fetch;
    }
    const controller = new AbortController();
    controllers.set(key, controller);
    const combinedSignal = AbortSignal.any([signal, controller.signal]);
    const legacySend: typeof fetch = (input, init) => {
      admit();
      return usageFetch(input, init);
    };
    const query = async () => relay
      ? readRelayUsage(access.token, managementRef ? (await ctx.credentials.resolve(credentialRef(managementRef)))?.value : undefined, account.binding ?? {}, relay, legacySend, combinedSignal)
      : args.provider === 'antigravity'
      ? readAntigravityUsage(access.token, access.projectId, legacySend, combinedSignal, access.userAgent)
      : args.provider === 'xiaomi-token-plan-cn'
      ? Promise.resolve<UsageSnapshot>({ state: 'unavailable', checkedAt: Date.now(), plan: 'Token Plan', windows: [], detail: 'mimoConsole' })
      : kind ? readAdditionalUsage(kind, access.token, legacySend, combinedSignal, account.binding?.region ?? 'cn')
      : readUsage(args.provider === 'claude-cpa' ? 'anthropic' : args.provider, access.token, legacySend, combinedSignal);
    const request = refreshUsageSnapshot(query, cached?.value, combinedSignal).then(value => {
      combinedSignal.throwIfAborted();
      if ((revisions.get(accountId) ?? 0) !== revision) throw new Error('usageAccountChanged');
      if (!value.stale) {
        for (const old of usageCache.keys()) if (old.startsWith(`${accountId}:`)) usageCache.delete(old);
        usageCache.set(key, { at: Date.now(), value });
      } else if (cached) usageCache.set(key, { at: cached.at, value });
      return value;
    }).finally(() => { if (inflight.get(key) === request) inflight.delete(key); if (controllers.get(key) === controller) controllers.delete(key); });
    inflight.set(key, request);
    return request;
  }
  const quotaPollMs = (config.quotaSnapshotRefreshSeconds ?? 60) * 1000;
  const cliQuota = new Map((config.cliQuotaProbes ?? []).map(probe => [probe.provider, createAgyQuotaSnapshot(quotaPollMs, { probe })]));
  if (config.externalProviders?.includes('agy-acp') && !cliQuota.has('agy-acp')) cliQuota.set('agy-acp', createAgyQuotaSnapshot(quotaPollMs));
  const activeCliQuota = () => [...cliQuota].filter(([provider]) => !isHidden({ id: provider, provider })).map(([, probe]) => probe);
  async function readQuotaCards(signal: AbortSignal, route?: { provider: string; model: string }, saved?: QuotaPreferences) {
    const preferences = saved ?? quotaPreferences?.read().preferences ?? parseQuotaPreferences(config.quotaCards?.get() ?? {});
    const selected = usageAccounts(visibleAccounts()).filter(account => route === undefined || preferences[account.id] !== undefined && relevantQuota(account, route, isCpaPool));
    return Promise.all(selected.map(async account => {
      let snapshot: UsageSnapshot | undefined;
      try { snapshot = await usage({ provider: account.provider, accountId: account.id }, signal); }
      catch (_error) { signal.throwIfAborted(); /* Existing account source errors remain unknown quota, never zero. */ }
      return quotaCard(account, preferences, snapshot);
    }));
  }
  const quotaRefreshes = new Set<string>(), quotaAbort = new AbortController();
  ctx.effect(() => () => { quotaAbort.abort(); quotaRefreshes.clear(); }, 'VSP: stop background quota refresh');
  const quotaSnapshot = (id: string) => [...usageCache].find(([key]) => key.startsWith(`${id}:`))?.[1];
  function cachedQuotaCards(route: { provider: string; model: string }) {
    const preferences = quotaPreferences?.read().preferences ?? parseQuotaPreferences(config.quotaCards?.get() ?? {});
    return usageAccounts(visibleAccounts()).filter(account => preferences[account.id] !== undefined && relevantQuota(account, route, isCpaPool)).map(account => {
      const cached = quotaSnapshot(account.id), snapshot = cached ? { ...cached.value, stale: cached.value.stale === true || Date.now() - cached.at >= config.usageCacheSeconds * 1000 } : undefined;
      return quotaCard(account, preferences, snapshot);
    });
  }
  registerQuotaNotices(ctx, async signal => config.quotaSourceReader === 'legacy' ? readQuotaCards(signal) : safeQuotaCards(await sharedQuotaRead()),
    route => config.quotaSourceReader === 'legacy' ? cachedQuotaCards(route) : safeQuotaCards(undefined, undefined, route.model, true).filter(card => relevantQuota(card, route, isCpaPool)).map(card => ({ ...card, metrics: card.metrics.filter(metric => !metric.modelIds?.length || metric.modelIds.includes(card.routeAccount && route.model.startsWith(`${card.routeAccount}/`) ? route.model.slice(card.routeAccount.length + 1) : route.model)) })),  (route, skipped) => {
    if (quotaAbort.signal.aborted) return;
    if (config.quotaSourceReader !== 'legacy') {
      const model = providerAccessModel();
      for (const card of safeQuotaCards(undefined, model, route.model, true)) {
        if (card.hidden || skipped.has(card.id) || !relevantQuota(card, route, isCpaPool)) continue;
        const binding = model.bindings.find(b => b.id === card.id || 'accountId' in b.scope && b.scope.accountId === card.id || model.preferences.some(p => p.bindingId === b.id && p.legacyCardId === card.id));
        if (binding) void sharedQuotaRead({ bindingId: binding.id }).catch(() => {});
      }
      return;
    }
    const preferences = quotaPreferences?.read().preferences ?? {};
    for (const account of usageAccounts(visibleAccounts())) {
      const saved = preferences[account.id], cached = quotaSnapshot(account.id);
      if (!saved || saved.hidden || !relevantQuota(account, route, isCpaPool) || skipped.has(account.id) || quotaRefreshes.has(account.id) || cached && !cached.value.stale && Date.now() - cached.at < config.usageCacheSeconds * 1000) continue;
      quotaRefreshes.add(account.id);
      void usage({ provider: account.provider, accountId: account.id }, quotaAbort.signal).catch((_error) => { /* Unknown quota never blocks a conversation or becomes zero. */ }).finally(() => quotaRefreshes.delete(account.id));
    }
  }, card => {
    const model = providerAccessModel(), binding = model.bindings.find(b => b.id === card.id || 'accountId' in b.scope && b.scope.accountId === card.id || model.preferences.some(p => p.bindingId === b.id && p.legacyCardId === card.id));
    return model.preferences.filter(p => p.bindingId === binding?.id);
  }, isCpaPool);
  const legacyQuotaFlights = new Map<string, Promise<void>>();
  let legacyQuotaRevision = 0, queuedQuotaRefreshes = 0;
  function refreshLegacySnapshots(owner: AbortSignal, manual: boolean, accountId?: string) {
    for (const account of usageAccounts(visibleAccounts())) {
      const id = account.id;
      if (accountId && id !== accountId || legacyQuotaFlights.has(id)) continue;
      const cached = quotaSnapshot(id), failure = legacyQuotaFailures.get(id), at = Date.now();
      if (failure && at - failure.at < (manual ? 10_000 : quotaPollMs)) continue;
      if (!manual && cached && !cached.value.stale && at - cached.at < config.usageCacheSeconds * 1000) continue;
      const revision = revisions.get(id);
      const work = boundedQuotaRead(signal => usage({ provider: account.provider, accountId: id, force: manual }, signal, false), 20_000, owner).then(value => {
        if (!owner.aborted && accountById.get(id) === account) {
          if (value.stale) legacyQuotaFailures.set(id, { reason: 'network', at: Date.now() });
          else legacyQuotaFailures.delete(id);
          legacyQuotaRevision++;
        }
      }, error => {
        if (owner.aborted || accountById.get(id) !== account || revisions.get(id) !== revision) return;
        const reason = cpaQuotaDenial(error) ?? (error instanceof UsageError ? error.status === 401 ? 'auth-required' : error.status === 403 ? 'forbidden' : error.status === 429 ? 'rate-limited' : 'network' : error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network');
        if (reason === 'auth-required' || reason === 'forbidden') {
          for (const key of usageCache.keys()) if (key.startsWith(`${id}:`)) usageCache.delete(key);
        }
        legacyQuotaFailures.set(id, { reason, at: Date.now() });
        legacyQuotaRevision++;
      }).finally(() => { if (legacyQuotaFlights.get(id) === work) legacyQuotaFlights.delete(id); });
      legacyQuotaFlights.set(id, work);
    }
  }
  function peekLegacyQuota(): QuotaCard[] {
    const preferences = quotaPreferences?.read().preferences ?? {};
    const now = Date.now();
    return usageAccounts(visibleAccounts()).map(account => {
      const cached = quotaSnapshot(account.id), failure = legacyQuotaFailures.get(account.id);
      const known = cached && now - cached.value.checkedAt < 60 * 60_000 && failure?.reason !== 'auth-required' && failure?.reason !== 'forbidden' ? cached.value : undefined;
      const card = quotaCard(account, preferences, known && { ...known, stale: Boolean(failure) || known.stale === true || now - cached!.at >= config.usageCacheSeconds * 1000 });
      return failure ? { ...card, checkedAt: card.checkedAt ?? failure.at, failure: failure.reason } : card;
    });
  }
  function displayQuotaCards(now: number, model = providerAccessModel()): QuotaCardView[] {
    const results = config.quotaSourceReader === 'legacy' ? legacyQuotaResults(model, peekLegacyQuota()) : quotaService.peek(model);
    return [...projectQuotaCards(model, results, undefined, now, peekNativeQuotaBindings(model)), ...activeCliQuota().flatMap(probe => probe.peek())].filter(card => !isHidden(card));
  }
  function logQuotaRefreshFailure() {
    if (!quotaAbort.signal.aborted) ctx.logger?.warn('VSP: background quota snapshot refresh could not complete.');
  }
  function refreshCpaDisplayPlan(signal: AbortSignal) {
    const capacity = cpaCapacity();
    if (cpaPlanFlight || signal.aborted || !capacity?.snapshotPath && !capacity?.inventoryPath) return;
    const epoch = cpaPlanEpoch;
    cpaPlanFlight = boundedQuotaRead(() => readLocalCpaCapacityPlan(capacity), 10_000, signal).then(plan => {
      if (!signal.aborted && cpaPlanEpoch === epoch) cpaPlanCache = plan;
    }, () => { /* Capacity is optional; quota cards still use their connector readings. */ }).finally(() => { cpaPlanFlight = undefined; });
  }
  function launchQuotaRefresh(signal: AbortSignal, manual = false, card?: QuotaCardView) {
    if (signal.aborted) return;
    if (!card) refreshCpaDisplayPlan(signal);
    const cli = card?.provider ? cliQuota.get(card.provider) : undefined;
    if (cli) { void cli.refresh(signal); return; }
    if (!card) for (const probe of activeCliQuota()) void probe.refresh(signal);
    refreshNativeMetadata(signal);
    if (config.quotaSourceReader === 'legacy') refreshLegacySnapshots(signal, manual, card?.accountId ?? card?.id);
    else void sharedQuotaRead({ manual, ...(card?.bindingId ? { bindingIds: new Set([card.bindingId]) } : {}) }).catch(logQuotaRefreshFailure);
  }
  const quotaLoop = createQuotaRefreshLoop(quotaPollMs, signal => launchQuotaRefresh(signal), logQuotaRefreshFailure);
  ctx.effect(() => { quotaLoop.start(); return quotaLoop.stop; }, 'VSP: refresh quota snapshots');
  const quotaCardsRpc = createQuotaCardsReader({ cards: displayQuotaCards,
    preferences: () => { if (!quotaPreferences) throw new QuotaCardsError('quotaCardsUnavailable'); return quotaPreferences.read(); },
    revision: () => quotaService.revision + [...cliQuota.values()].reduce((sum, probe) => sum + probe.revision, 0) + legacyQuotaRevision + nativeQuotaRevision,
    refresh(card) {
      queuedQuotaRefreshes++;
      // Accept the command before initiating any credential, file or network reads.
      queueMicrotask(() => {
        try { launchQuotaRefresh(quotaLoop.signal, true, card); }
        catch { logQuotaRefreshFailure(); }
        finally { queuedQuotaRefreshes--; }
      });
    },
    isRefreshing: () => Boolean(queuedQuotaRefreshes || nativeQuotaFlight || activeCliQuota().some(probe => probe.refreshing) || legacyQuotaFlights.size || isQuotaRefreshing()),
  });
  async function dispatch(endpoint: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    switch (endpoint) {
      case 'sourceHealth.read': return sourceHealth.read(payload);
      case 'sourceHealth.attempts': return sourceHealth.attempts(payload);
      case 'settings.models.catalog.read': return consoleV3?.catalog('read', payload, signal) ?? { ok: false, code: 'CATALOG_UNAVAILABLE' };
      case 'settings.models.catalog.preview': return consoleV3?.catalog('preview', payload, signal) ?? { ok: false, code: 'CATALOG_UNAVAILABLE' };
      case 'settings.models.catalog.apply': {
        const applied = await (consoleV3?.catalog('apply', payload, signal) ?? { ok: false, code: 'CATALOG_UNAVAILABLE' });
        invalidateRouting();
        return applied;
      }
      case 'status.sources.accounts.read': {
        if (!payload || typeof payload !== 'object' || !('sourceId' in payload) || typeof payload.sourceId !== 'string') return { ok: false, code: 'STATUS_INVALID_INPUT' };
        signal.throwIfAborted();
        const model = providerAccessModel();
        return sourceAccountStatus(payload.sourceId, model, displayQuotaCards(Date.now(), model), peekNativeQuotaBindings(model));
      }
    }
    if (endpoint === 'selectModelIntent') return selectModelIntent(ctx, payload, signal);
    if (endpoint === 'providerBindingRead' || endpoint === 'providerBindingSave') {
      if (!providerBinding) throw new ProviderBindingError('PROVIDER_BINDING_UNAVAILABLE');
      return endpoint === 'providerBindingRead' ? providerBinding.read(payload) : providerBinding.save(payload, signal);
    }
    if (endpoint === 'routeStrategyRead' || endpoint === 'routeStrategyPreview' || endpoint === 'routeStrategySave') {
      if (!consoleV3) return { ok: false, code: 'consoleUnavailable' };
      return consoleV3.strategy(endpoint === 'routeStrategyRead' ? 'read' : endpoint === 'routeStrategyPreview' ? 'preview' : 'save', payload, signal);
    }
    if (endpoint === 'consoleV3Read' || endpoint === 'settings.models.read') {
      return consoleV3?.read(signal) ?? { ok: false, code: 'consoleUnavailable' };
    }
    if (endpoint === 'consoleV3Save' || endpoint === 'settings.models.patch') {
      if (!consoleV3) return { ok: false, code: 'consoleUnavailable' };
      let update = payload;
      if (endpoint === 'settings.models.patch') {
        if (!payload || typeof payload !== 'object' || !('expectedRevision' in payload) || !('patch' in payload)
          || Object.keys(payload).some(key => key !== 'expectedRevision' && key !== 'patch')
          || typeof payload.expectedRevision !== 'string' || !payload.patch || typeof payload.patch !== 'object'
          || Array.isArray(payload.patch) || Object.hasOwn(payload.patch, 'revision')) return { ok: false, code: 'consoleInvalidInput' };
        update = { ...payload.patch, revision: payload.expectedRevision };
      }
      const result = await consoleV3.save(update, signal);
      if (result.ok) {
        invalidateRouting();
        queueMicrotask(() => {
          try { launchQuotaRefresh(quotaLoop.signal); } catch { logQuotaRefreshFailure(); }
        });
      }
      return result;
    }
    if (endpoint === 'quotaCards' || endpoint === 'refreshQuota') return quotaCardsRpc(payload, endpoint === 'refreshQuota', signal);
    if (endpoint === 'quotaPreferences') { if (!providerQuota) throw new QuotaCardsError('quotaCardsUnavailable'); return providerQuota.readPreferences(); }
    if (endpoint === 'quotaBindings' || endpoint === 'getQuotaBindings') { if (!providerQuota) throw new QuotaCardsError('quotaCardsUnavailable'); return providerQuota.bindings(); }
    if (endpoint === 'saveQuotaPreferences' || endpoint === 'saveQuotaBinding') {
      const saved = await saveTypedQuota(providerQuota, config.quotaSourceReader, endpoint, payload);
      // Binding changes are fenced by the connector key; preference-only writes need no quota re-read.
      if (endpoint === 'saveQuotaBinding') queueMicrotask(() => {
        try { launchQuotaRefresh(quotaLoop.signal); } catch { logQuotaRefreshFailure(); }
      });
      return saved;
    }
    if (endpoint === 'saveQuotaCards') { if (!quotaPreferences || !providerQuota) throw new QuotaCardsError('quotaCardsUnavailable'); return config.quotaSourceReader === 'legacy' ? quotaPreferences.save(payload) : providerQuota.saveLegacy(payload); }
    if (endpoint === 'clientConfig') {
      const ui = config.ui && typeof config.ui === 'object' && 'get' in config.ui && typeof config.ui.get === 'function' ? config.ui.get() : config.ui;
      return { agentTrigger: config.agentTrigger !== false, ui: projectPortalUi(ui) };
    }
    if (endpoint === 'relayDirectory') return relayDirectory();
    if (endpoint === 'routeVisibility') return routeVisibility(payload, signal);
    if (endpoint === 'failureDetail') return failureDetail(payload, signal);
    if (endpoint === 'status') return status();
    if (endpoint === 'delegation') { if (!delegation) throw new DelegationError('delegationUnavailable'); return delegation.get(signal); }
    if (endpoint === 'saveDelegation') {
      const expertRouting = config.expertRouting?.get();
      if (expertRouting && typeof expertRouting === 'object' && 'version' in expertRouting && expertRouting.version === 4) throw new DelegationError('delegationConflict');
      if (!delegation) throw new DelegationError('delegationUnavailable');
      const saved = await delegation.save(payload, signal);
      invalidateRouting();
      return saved;
    }
    if (endpoint === 'modelPreferences') { if (!preferences) throw new ModelPreferencesError('modelPreferencesUnavailable'); return preferences.read(); }
    if (endpoint === 'saveModelPreferences') { if (!preferences) throw new ModelPreferencesError('modelPreferencesUnavailable'); return preferences.save(payload); }
    const args = input(payload);
    const selected = selectAccount(args);
    const method = accountAuthMethod(selected, visibleAccounts());
    switch (endpoint) {
      case 'usage': return usage(args, signal);
      case 'login':
        if (method !== 'oauth') throw new Error('Use this account’s native configuration.');
        if (args.provider === 'devin') admitDevinLogin();
        return logins.begin(args.provider);
      case 'setManagementKey': {
        const account = selected;
        const relay = account.binding?.relayUsage, managementRef = account.binding?.managementCredentialRef;
        if (!relay || !managementRef || !args.value?.trim()) throw new Error('Invalid request.');
        const admit = () => admitLegacyUsageAccount(account);
        admit();
        const access = await accountAccess(ctx.credentials, args.provider, account.binding);
        if (!access) throw new Error('credentialExpired');
        const relayFetch = network.fetchRelay(relayQueryURL(relay.baseUrl, '/').origin);
        const admittedFetch: typeof fetch = (input, init) => {
          admit();
          return relayFetch(input, init);
        };
        const checked = await readRelayUsage(access.token, args.value.trim(), account.binding ?? {}, relay, admittedFetch, signal);
        if (checked.state !== 'ready' || !checked.balance) throw new Error('usageNotReported');
        signal.throwIfAborted();
        admit();
        await ctx.credentials.set(credentialRef(managementRef), args.value.trim());
        reset(account.id); return { configured: true };
      }
      case 'setKey': {
        if (method !== 'api-key' || !args.value?.trim()) throw new Error('A nonempty API key is required.');
        const binding = selected.binding;
        if (binding?.credentialRef) await ctx.credentials.set(credentialRef(binding.credentialRef), args.value.trim());
        else {
          if (selected.id !== selected.provider) throw new Error('This account requires an independent credential reference.');
          await ctx.credentials.modifyRecord(keyFor(selected.provider), async () => ({ kind: 'api-key', key: args.value!.trim() }));
        }
        reset(selected.id); return { saved: true };
      }
      case 'answer': if (method !== 'oauth') throw new Error('Use native configuration.'); logins.answer(args.provider, args.attempt ?? '', args.value ?? ''); return { accepted: true };
      case 'cancel': if (method !== 'oauth') throw new Error('Use native configuration.'); logins.cancel(args.provider, args.attempt ?? ''); return { cancelled: true };
      case 'reuse': {
        if (args.provider !== 'devin' || method !== 'oauth') throw new Error('Local credential reuse is managed by the native provider.');
        await localDevin();
        await ctx.credentials.modifyRecord(keyFor('devin'), async () => ({ kind: 'grant', payload: { source: 'local-cli' } }));
        reset('devin'); return { connected: true };
      }
      case 'logout': {
        if (method !== 'oauth') throw new Error('Manage this credential through its owning provider.');
        const key = keyFor(args.provider);
        ctx.authorization.cancel(key);
        const deadline = Date.now() + 15000;
        while (ctx.authorization.describe(key)?.inFlight) {
          if (Date.now() >= deadline) throw new Error('Authorization is still committing; retry disconnect shortly.');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await ctx.credentials.deleteRecord(key); reset(selected.id); return { disconnected: true };
      }
      case 'catalog': {
        if (args.provider !== 'devin' || method !== 'oauth') throw new Error('Use native model settings for this provider.');
        const models = await devin.refreshCatalog();
        devinRegistration?.replace(['devin']);
        return { models, detail: devin.catalogError };
      }
      default: throw new Error('Unknown account operation.');
    }
  }
  ctx.inject(['connection'], scope => {
    const connection = scope.get('connection') as HostConnectionHandle & { authenticatedUrl?(base: string): string };
    const launchURL = config.deviceLaunchFile && config.deviceBaseUrl ? connection.authenticatedUrl?.(config.deviceBaseUrl) : undefined;
    if (launchURL) scope.effect(() => publishDeviceLaunch(config.deviceLaunchFile, launchURL), 'VSP: private device launch capability');
    for (const endpoint of ['selectModelIntent', 'routeStrategyRead', 'routeStrategyPreview', 'routeStrategySave', 'settings.models.read', 'settings.models.patch', 'settings.models.catalog.read', 'settings.models.catalog.preview', 'settings.models.catalog.apply', 'status.sources.accounts.read', 'sourceHealth.read', 'sourceHealth.attempts', 'consoleV3Read', 'consoleV3Save', 'providerBindingRead', 'providerBindingSave', 'quotaCards', 'refreshQuota', 'quotaPreferences', 'saveQuotaPreferences', 'quotaBindings', 'getQuotaBindings', 'saveQuotaBinding', 'saveQuotaCards', 'status', 'relayDirectory', 'usage', 'login', 'answer', 'cancel', 'reuse', 'logout', 'catalog', 'setKey', 'setManagementKey', 'delegation', 'saveDelegation', 'modelPreferences', 'saveModelPreferences', 'routeVisibility', 'failureDetail', 'clientConfig']) {
      const method = endpoint.startsWith('settings.models.') || endpoint.startsWith('status.sources.') || endpoint.startsWith('sourceHealth.') ? endpoint : `vsp-providers.${endpoint}`;
      scope.effect(() => connection.fetch.register({
        path: `/api/${method}`, methods: ['POST'], requestBody: 'buffered',
        async fetch(request: Request, peer?: { principal: { kind: string } }) {
          if (endpoint === 'sourceHealth.attempts' && peer?.principal.kind !== 'owner') return new Response('forbidden', { status: 403 });
          if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return new Response('Expected JSON.', { status: 415 });
          let body: unknown;
          try {
            const text = await request.text();
            const limit = endpoint === 'consoleV3Save' || endpoint === 'settings.models.patch' ? 262_144
              : ['providerBindingSave', 'saveQuotaCards', 'saveQuotaPreferences', 'saveModelPreferences', 'saveDelegation', 'routeVisibility'].includes(endpoint) ? 64_000 : 12_000;
            const length = endpoint === 'providerBindingSave' ? Buffer.byteLength(text) : text.length;
            if (length > limit) return new Response('Request too large.', { status: 413 });
            body = JSON.parse(text);
          } catch { return new Response('Invalid JSON.', { status: 400 }); }
          const envelope = body as { type?: string; rpcId?: string; method?: string; payload?: unknown } | null;
          if (!envelope || envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 128 || envelope.method !== method) return new Response('Invalid request.', { status: 400 });
          let result;
          try { result = { ok: true, value: await dispatch(endpoint, envelope.payload, request.signal) }; }
          catch (error) {
            if (endpoint === 'selectModelIntent' && error !== null && typeof error === 'object' && 'code' in error
              && typeof error.code === 'string' && error.code.startsWith('session/') && 'details' in error && 'message' in error) {
              return Response.json({ type: 'server-response', rpcId: envelope.rpcId,
                result: { ok: false, error: { code: error.code, message: error.message, details: error.details } },
              }, { headers: { 'cache-control': 'no-store' } });
            }
            const status = error instanceof UsageError ? error.status : undefined;
            const code = error instanceof DevinNetworkAuthError || error instanceof QuotaCardsError || error instanceof ProviderBindingError || error instanceof DelegationError || error instanceof ModelPreferencesError || error instanceof NativeAccessError || error instanceof CpaAccessError ? error.code : status === 401 || status === 403 ? 'usageDenied' : status === 429 ? 'usageRateLimited' : endpoint === 'usage' ? 'usageFailed' : 'operationFailed';
            result = { ok: false, error: { code, message: code, details: {} } };
          }
          return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result }, { headers: { 'cache-control': 'no-store' } });
        },
      }), `VSP: ${method}`);
    }
  });
}
