import { compileStrategy, RoutingStrategyError } from './routing-strategy.js';
import { setTimeout as timerWait } from 'node:timers/promises';
import { planModelSources, resolveRoleTier, identifyModel, routeEnabled, sourcePolicy, sourceAllows, type RoutingResolution } from './model-routing.js';
import type { SourceStep, SourceTrigger } from './console-v3-contract.js';
import { cpaBaseModel, cpaModelAccount, isCpaClaudePool, type CpaAccount } from './cpa-account.js';
import type { CpaSelectionOptions } from './cpa-scheduler.js';
import { sameRouteModel } from './route-model-identity.js';
/** Shared admission boundary: channel policy, retry-before-fallback and durable sticky routing. */
import { migratedRoute } from './gemini-migration.js';
import { createDispatchTracker, type AttemptErrorCode, type DispatchReceipt } from './dispatch-receipts.js';
import { CapacityGate } from './capacity.js';
import { activeGoalInLineage, recoveryDelay } from './recovery-policy.js';
import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions, StreamChunk, LlmCallConfig } from '@deepseek-ai/dsh-llm';
import { routeTarget, safeRouteFailureCode, routeFailureReason, sanitizeFailure, parseRouteEvent, type PolicyFailure, type PolicyRouteEvent, type RouteReasonCode, type RouteKind } from './route-events-contract.js';
import { buildCanonicalGroups, type ModelProviderGroup } from './client/model-catalog.js';
import { modelFallbacks, retryPolicy, isGptModel, primaryRecheckMs, type FallbackPolicy, type PolicyIdentity, type SessionPolicy } from './fallback-policy.js';
import { ROLE_TIERS } from './console-v3-contract.js';
import { ownEvents, sessionSettings, resolvePolicyIdentity, POLICY_SETTINGS_EVENT, object, type PolicySession } from './policy-session.js';
import { cleanEvalSelection } from './eval-clean-policy.js';
export interface PolicyTarget { provider: string; model: string; reasoningEffort?: string; canonicalModel?: string; sourceStep?: SourceStep }
export interface PolicyCatalogModel extends PolicyTarget { name: string }
export interface PolicyRetryEvent { sessionId: string; turn: number; step: number; provider: string; reasonCode: RouteReasonCode; retry: number; maxRetries: number; delayMs?: number; kind?: RouteKind; failure?: PolicyFailure }
export interface ProviderPolicyOptions {
  canonicalRoute?: import('./provider-ids.js').CanonicalRoute;
  modelRouting?(): RoutingResolution;
  /** Legacy extension for otherwise unclassified models, not a universal international fallback. */
  domesticFallback?(request: Readonly<GenerateOptions>, catalog: readonly PolicyCatalogModel[]): PolicyTarget | undefined;
  beforePlan?(agent: PolicyAgent): Promise<void>;
  validateRoutes?(agent: PolicyAgent, routes: readonly { provider: string; model: string }[]): Promise<void>;
  validateCandidate?(agent: PolicyAgent, route: PolicyTarget, signal?: AbortSignal): Promise<void> | undefined;
  validateExactRoutes?(agent: PolicyAgent, routes: readonly { provider: string; model: string }[]): Promise<void>;
  config?: FallbackPolicy | (() => FallbackPolicy);
  identity?(agent: PolicyAgent): PolicyIdentity | undefined | Promise<PolicyIdentity | undefined>;
  sessionPolicy?(agent: PolicyAgent): SessionPolicy | Promise<SessionPolicy>;
  isCpaPool?(provider: string | undefined): boolean;
  /** Account prefixes assigned to this provider. */
  cpaRouteAccounts?(provider: string): readonly CpaAccount[];
  cpaModel?(model: string, sessionId: string, options?: CpaSelectionOptions): string | undefined | Promise<string | undefined>;
  onExecution?(receipt: DispatchReceipt): void;
  onRecovery?(state: RecoveryState, agent: PolicyAgent): unknown | Promise<unknown>;
  onRoute?(event: PolicyRouteEvent, agent: PolicyAgent, sticky?: Readonly<{ since: number; returnAt: number | null }>): unknown | Promise<unknown>;
  onRetry?(event: PolicyRetryEvent, agent: PolicyAgent): unknown | Promise<unknown>;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  now?(): number;
  longTask?(agent: PolicyAgent): boolean;
  onInvalidStrategy?(error: RoutingStrategyError): void;
}
export interface PolicyRuntime {
  listProviders(): { id: string; name: string }[];
  listModels(provider: string): Promise<readonly { id: string; name: string }[]>;
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string }[] } }>;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
const official: Readonly<Record<string, string>> = { Moonshot: 'kimi-coding', Zhipu: 'zai-coding-cn', DeepSeek: 'deepseek-official', MiniMax: 'minimax-cn', Xiaomi: 'xiaomi-token-plan-cn' };
export function isOfficialDomestic(provider: string): boolean { return provider === 'deepseek' || Object.values(official).includes(provider); }
function key(route: PolicyTarget): string { return JSON.stringify([route.provider, route.model]); }
function target(options: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>): PolicyTarget { return { provider: options.provider, model: options.model, ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }) }; }
export interface PlanContext { isCpaPool?(provider: string | undefined): boolean; config?: FallbackPolicy; identity?: PolicyIdentity; session?: SessionPolicy }
/** Explicit domestic bindings are authoritative. Only automatically selected hops prefer official channels. */
export function planProviderPolicy(request: PolicyTarget, groups: readonly ModelProviderGroup[], domesticFallback?: PolicyTarget, context: PlanContext = {}): PolicyTarget[] {
  const isCpaPool = context.isCpaPool ?? isCpaClaudePool;
  const canonical = buildCanonicalGroups(groups);
  const all = groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id, name: model.name })));
  const findGroup = (choice: PolicyTarget) => {
    const exact = canonical.find(group => group.sources.some(source => source.provider === choice.provider && source.model.id === choice.model));
    if (exact) return exact;
    const probeProvider = /claude/i.test(choice.model) ? 'anthropic' : /(?:^|\/)(?:gpt|o[1-9])/i.test(choice.model) ? 'openai-codex' : /gemini/i.test(choice.model) ? 'devin' : choice.provider;
    const probe = buildCanonicalGroups([{ id: probeProvider, name: '', models: [{ id: choice.model, name: choice.model }] }])[0];
    return canonical.find(group => probe && group.company === probe.company && group.id === probe.id);
  };
  const channelChain = (choice: PolicyTarget, automatic: boolean): PolicyTarget[] => {
    const group = findGroup(choice), company = group?.company;
    const base = cpaBaseModel(choice.model);
    // A registered explicit route is authoritative, irrespective of model family.
    // Unknown routes fail closed instead of silently switching to another provider.
    const exact = all.some(model => model.provider === choice.provider && model.model === choice.model);
    const cpaAlias = isCpaPool(choice.provider) && /^claude-/.test(base)
      && all.some(model => model.provider === choice.provider && cpaBaseModel(model.model) === base);
    if (!exact && !cpaAlias) return [];
    if (!company || !official[company]) return [choice];
    // An exact provider-owned id is also identity evidence when only one channel advertises a versioned display name.
    const sources = [...group.sources, ...all.map(model => ({ provider: model.provider, model: { id: model.model } }))]
      .filter(source => sameRouteModel(choice, { provider: source.provider, model: source.model.id }));
    const requested = sources.find(source => source.provider === choice.provider && source.model.id === choice.model);
    const primary = automatic ? sources.find(source => source.provider === official[company]) ?? (company === 'DeepSeek' ? sources.find(source => source.provider === 'deepseek') : undefined) : requested;
    const first = primary ? { ...choice, provider: primary.provider, model: primary.model.id } : choice;
    const routes = [first];
    if (context.session?.allowChannelFallback !== false && isOfficialDomestic(first.provider)) {
      for (const provider of context.config?.channelFallbackProviders ?? []) {
        const backup = sources.find(source => source.provider === provider);
        if (backup) routes.push({ provider: backup.provider, model: backup.model.id });
      }
    }
    return routes;
  };
  const routes = channelChain(migratedRoute(request, context.config?.routeMigrations), context.session?.automaticDomestic === true);
  if (!routes.length) return [];
  let backups = modelFallbacks(request, context.config, context.identity, context.session);
  if (domesticFallback && !isOfficialDomestic(request.provider) && !context.config?.channelFallbackProviders?.includes(request.provider) && !backups.length && !/claude|gemini|gpt/i.test(request.model) && context.session?.allowFallback !== false && !['computer', 'consultant'].includes(context.identity?.role ?? '')) backups = [domesticFallback];
  for (const backup of backups) {
    const fallback = migratedRoute(backup, context.config?.routeMigrations);
    const sameModel = sameRouteModel(fallback, request);
    if (sameModel && context.session?.allowChannelFallback === false) continue;
    if (!all.some(model => model.provider === fallback.provider && (model.model === fallback.model || isCpaPool(fallback.provider) && cpaBaseModel(model.model) === fallback.model))) continue;
    routes.push(...channelChain(fallback, false));
  }
  return routes.filter((route, index) => routes.findIndex(candidate => key(candidate) === key(route)) === index);
}
export interface PolicyAgent { session: PolicySession }
export interface PolicyRequest { agent: PolicyAgent; turn: number; step: number; signal: AbortSignal; manageRecovery?(deadline?: number): void }
export interface PolicyRequestError extends PolicyRequest { stage?: 'before-dispatch' | 'model-stream'; provider: string; failure?: { code?: unknown; message?: unknown; status?: unknown; [key: string]: unknown } }
const failureReason = routeFailureReason;
function interruptedStream(failure: PolicyFailure): boolean {
  return /^(?:TRANSPORT|STREAM_CLOSED|INCOMPLETE_STREAM|NETWORK_ERROR|ECONNRESET|UND_ERR_SOCKET)$/i.test(failure.code)
    || /\bunexpected EOF\b|\bhandshake upstream: EOF\b/i.test(failure.message ?? '');
}
function temporary(failure: PolicyFailure): boolean {
  if (failure.status === 404 || /MODEL.*(?:NOT_FOUND|UNAVAILABLE)/i.test(failure.code)) return false;
  if (['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(failureReason(failure))) return false;
  if (/^PI_AI_ERROR$/i.test(failure.code) && /\b(?:api_error|overloaded_error)\b|try\s+again|internal server error|temporarily unavailable/i.test(failure.message ?? '')) return true;
  if (failureReason(failure) === 'RATE_LIMIT' || interruptedStream(failure) || failure.status === 429 || failure.status !== undefined && failure.status >= 500) return true;
  return /EMPTY_RESPONSE|TRANSPORT|INCOMPLETE_STREAM|STREAM_CLOSED|NETWORK|TIMEOUT|TIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|FETCH|RATE_LIMIT|OVERLOAD|UNAVAILABLE|SERVER|INTERNAL_ERROR|^429$|^5\d\d$|HTTP_5\d\d/i.test(failure.code)
    || /\b(?:429|5\d\d)\b|network|fetch failed|timed? ?out|socket|empty response|overloaded/i.test(failure.message ?? '');
}
function emittedContent(chunk: StreamChunk): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.text.length > 0;
  if (chunk.type === 'tool-call-delta') return Boolean(chunk.name || chunk.argumentsDelta);
  if (chunk.type === 'block-end') return chunk.block.type === 'text' || chunk.block.type === 'reasoning' ? chunk.block.text.length > 0 : true;
  return false; // Usage and empty block framing are not emitted model content.
}
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  while (ms > 0) {
    const slice = Math.min(ms, 2_147_483_647);
    await timerWait(slice, undefined, { signal });
    ms -= slice;
  }
}
export interface RecoveryState { retryPolicyKey: string; turn: number; step: number; requested: PolicyTarget; retries: number; totalRetries: number; startedAt?: number; selection: string; reset: number; mode: 'bounded' | 'until-cancelled' }
declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:vsp/recovery-state': RecoveryState } }
interface Sticky { requested: PolicyTarget; actual: PolicyTarget; selection?: string; resetCount: number; turn: number; since: number }
function selectionSignature(session: PolicySession): string { return String(ownEvents(session).filter(event => event.type === 'model/selection').length); }
function compoundSelectionAfter(session: PolicySession, selection: string | undefined): boolean {
  return ownEvents(session).filter(event => event.type === 'model/selection').slice(Number(selection ?? 0))
    .some(event => typeof object(event.data).intentDigest === 'string');
}
function resetCount(session: PolicySession) { return ownEvents(session).filter(event => event.type === POLICY_SETTINGS_EVENT && object(event.data).resetSticky === true).length; }
function restoreSticky(session: PolicySession): Sticky | undefined {
  let sticky: Sticky | undefined;
  for (const event of ownEvents(session)) {
    if (event.type === 'model/selection' || event.type === POLICY_SETTINGS_EVENT && object(event.data).resetSticky === true) sticky = undefined;
    const route = event.type === 'plugin:vsp/model-route' ? parseRouteEvent(event.data) : undefined;
    if (route?.sessionId === session.id && !route.kind && route.reasonCode === 'POLICY_PRIMARY' && sticky && key(route.actual) === key(sticky.requested)) sticky = undefined;
    if (route?.sessionId === session.id && ['model-fallback', 'channel-fallback', 'account-switch', 'sticky'].includes(route.kind ?? '')) sticky = { requested: route.requested, actual: route.actual, resetCount: route.stickyEpoch?.reset ?? resetCount(session), selection: route.stickyEpoch ? String(route.stickyEpoch.selection) : selectionSignature(session), turn: route.turn, since: sticky && key(sticky.requested) === key(route.requested) ? sticky.since : route.at };
  }
  return sticky;
}
/** Recover an explicit return/reset over native last-actual request seeds. Do not consume a selection deferred during the failed turn. */
function requestedAfterUserChange(session: PolicySession, input: PolicyTarget, turn: number, canonical: import('./provider-ids.js').CanonicalRoute): PolicyTarget | undefined {
  let fallback: PolicyRouteEvent | undefined;
  let change: { requested: PolicyTarget; actual: PolicyTarget; turn: number } | undefined;
  let returnReceipt: PolicyTarget | undefined;
  for (const event of ownEvents(session)) {
    if (event.type === 'request/header' && change && returnReceipt) {
      const config = object(object(event.data).header).config;
      if (config && key(config) === key(returnReceipt)) { change = undefined; fallback = undefined; returnReceipt = undefined; }
    }
    if (event.type === 'model/selection' && fallback) {
      const selected = object(event.data);
      if (typeof selected.provider === 'string' && typeof selected.model === 'string') { change = { requested: target(selected as LlmCallConfig), actual: fallback.actual, turn: fallback.turn }; returnReceipt = undefined; }
    }
    if (event.type === POLICY_SETTINGS_EVENT && object(event.data).resetSticky === true && fallback) { change = { requested: fallback.requested, actual: fallback.actual, turn: fallback.turn }; returnReceipt = undefined; }
    const route = event.type === 'plugin:vsp/model-route' ? parseRouteEvent(event.data) : undefined;
    if (route?.sessionId !== session.id) continue;
    // A durable policy receipt precedes preparation and can still be aborted. Consume only after its matching native request/header is accepted.
    if (change && route.turn !== change.turn && !route.kind && ['POLICY_PRIMARY', 'POLICY_REDIRECT', 'CPA_ACCOUNT_SELECTED'].includes(route.reasonCode)) returnReceipt = route.actual;
    if (['model-fallback', 'channel-fallback', 'account-switch', 'sticky'].includes(route.kind ?? '')) fallback = route;
  }
  return change && change.turn !== turn && key(input) === key(canonical(change.actual)) ? canonical(change.requested) : undefined;
}
/** A prefixed last-used header is not evidence of a manual card choice. Preserve an automatic CPA origin until a real model/selection event replaces it. */
function automaticCpaOrigin(session: PolicySession, input: PolicyTarget, canonical: import('./provider-ids.js').CanonicalRoute, isCpaPool: (provider: string) => boolean): PolicyTarget | undefined {
  let origin: { requested: PolicyTarget; actual: PolicyTarget } | undefined;
  for (const event of ownEvents(session)) {
    if (event.type === 'model/selection') origin = undefined;
    const route = event.type === 'plugin:vsp/model-route' ? parseRouteEvent(event.data) : undefined;
    if (route?.sessionId === session.id && /claude/i.test(route.requested.model) && !Boolean(cpaModelAccount(route.requested.model)) && isCpaPool(canonical(route.actual).provider) && Boolean(cpaModelAccount(route.actual.model))) origin = route;
  }
  return origin && key(input) === key(canonical(origin.actual)) ? canonical(origin.requested) : undefined;
}
export function createProviderPolicyController(runtime: PolicyRuntime, policy: ProviderPolicyOptions) {
  const isCpaPool = policy.isCpaPool ?? isCpaClaudePool;
  const normalizeRoute: NonNullable<ProviderPolicyOptions['canonicalRoute']> = policy.canonicalRoute ?? (route => route);
  type RouteIntent = Pick<SessionPolicy, 'intentRoute' | 'explicitProvider' | 'modelId'>;
  interface State { agent: PolicyAgent; role?: string; intent: RouteIntent; selection: string; policyStamp?: string; turn: number; step: number; routes: PolicyTarget[]; index: number; retries: number; totalRetries: number; requested: PolicyTarget; committed: boolean; failed: boolean; previous: PolicyTarget; reasonCode: RouteReasonCode; kind?: RouteKind; failure?: PolicyFailure; receiptFailed?: boolean; settings: SessionPolicy; config: FallbackPolicy; explicitCpa: boolean; recoveryStartedAt?: number; recovering?: boolean; triedCards: Set<string>; pin?: Sticky; cleanup?: () => void }
  const states = new WeakMap<PolicyAgent, State>(), sessions = new Map<string, State>(), sticky = new Map<string, Sticky>();
  let cache: { at: number; groups: ModelProviderGroup[] } | undefined, loading: Promise<ModelProviderGroup[]> | undefined;
  let catalogEpoch = 0;
  const sourceConfig = () => typeof policy.config === 'function' ? policy.config() : policy.config ?? {};
  let lastConfig = sourceConfig();
  let compiled = compileStrategy(lastConfig.strategy);
  let accepted = JSON.stringify(lastConfig.strategy);
  let rejected: unknown;
  const config = () => {
    const result = sourceConfig();
    if (rejected !== undefined && rejected === result.strategy) return lastConfig;
    if (JSON.stringify(result.strategy) !== accepted) {
      try { compiled = compileStrategy(result.strategy); }
      catch (error) {
        if (!(error instanceof RoutingStrategyError)) throw error;
        rejected = result.strategy;
        policy.onInvalidStrategy?.(error);
        return lastConfig;
      }
      accepted = JSON.stringify(result.strategy);
      rejected = undefined;
    }
    lastConfig = result;
    return result;
  };
  function decision(phase: 'prepareFailed' | 'attemptFailed', failure: PolicyFailure, canRetry: boolean, hasNext: boolean) {
    const category = temporary(failure) ? 'transient' : trigger(failure);
    return compiled?.decide({ phase, failure: category === 'failures' ? 'other' : category, canRetry, hasNext }).action;
  }
  const now = policy.now ?? Date.now;
  const execution = policy.onExecution && createDispatchTracker(policy.onExecution, now, isCpaPool);
  const capacity = new CapacityGate(() => config().capacityPools ?? []);
  function retryFor(state: State, event: Pick<PolicyRequest, 'agent'>) { return retryPolicy(state.config, policy.longTask?.(event.agent) ?? activeGoalInLineage(event.agent.session, () => undefined), state.settings); }
  function nextDelay(state: State, event: PolicyRequest, failure: PolicyFailure) {
    state.recoveryStartedAt ??= now();
    return recoveryDelay(retryFor(state, event), state.totalRetries, state.recoveryStartedAt, now(), failure.providerRetryAfterMs);
  }
  function budgetAllows(state: State, event: PolicyRequest) {
    const retry = retryFor(state, event);
    return retry.mode === 'until-cancelled' || state.totalRetries < retry.maxRetries
      && (state.recoveryStartedAt === undefined || now() - state.recoveryStartedAt < retry.maxElapsedMs);
  }
  async function reserveRecovery(state: State, event: PolicyRequest) {
    state.recoveryStartedAt ??= now();
    state.totalRetries++;
    state.recovering = true;
    const retry = retryFor(state, event);
    await policy.onRecovery?.({
      retryPolicyKey: JSON.stringify(retry), turn: event.turn, step: event.step, requested: state.requested,
      retries: state.retries, totalRetries: state.totalRetries, startedAt: state.recoveryStartedAt,
      selection: state.selection, reset: resetCount(event.agent.session), mode: retry.mode ?? 'bounded',
    }, event.agent);
    event.signal.throwIfAborted();
  }
  async function catalog() {
    if (cache && Date.now() - cache.at < 30_000) return cache.groups;
    if (loading) return loading;
    const epoch = catalogEpoch;
    const request = Promise.all(runtime.listProviders().map(async provider => ({ id: provider.id, name: provider.name, models: await runtime.listModels(provider.id).catch(() => []) }))).then(groups => { if (epoch === catalogEpoch) cache = { at: Date.now(), groups }; return groups; }).finally(() => { if (loading === request) loading = undefined; });
    loading = request; return request;
  }
  async function filterCandidates(routes: PolicyTarget[], agent?: PolicyAgent, signal?: AbortSignal): Promise<PolicyTarget[]> {
    if (!agent || !policy.validateCandidate || !routes.length) return routes;
    let refusal: unknown;
    const permitted: PolicyTarget[] = [];
    for (const route of routes) {
      try { await policy.validateCandidate(agent, route, signal); permitted.push(route); }
      catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && (error.code === 'session/route-locked' || error.code === 'session/model-unavailable'))) throw error;
        refusal ??= error;
      }
    }
    if (!permitted.length) throw refusal;
    return permitted;
  }
  async function plan(input: LlmCallConfig, agent?: PolicyAgent, capturedIntent?: RouteIntent, signal?: AbortSignal) {
    if (agent) await policy.beforePlan?.(agent);
    const groups = await catalog(), cfg = config();
    const evaluation = agent && cleanEvalSelection(agent.session);
    if (agent && evaluation) {
      const { provider, model, effort } = evaluation;
      const exact = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      const settings = sessionSettings(agent.session, cfg);
      await policy.validateExactRoutes?.(agent, [exact]);
      const routes = groups.some(group => group.id === provider && group.models.some(candidate => candidate.id === model))
        ? await filterCandidates([exact], agent, signal) : [];
      return { routes, config: cfg, settings, identity: undefined, stamp: JSON.stringify([cfg, settings, routes, catalogEpoch]) };
    }
    const identity = agent ? await (policy.identity?.(agent) ?? resolvePolicyIdentity(agent.session, cfg)) : undefined;
    const settings = agent ? { ...await policy.sessionPolicy?.(agent), ...sessionSettings(agent.session, cfg) } : {};
    if (capturedIntent) {
      delete settings.modelId; delete settings.explicitProvider; delete settings.intentRoute;
      Object.assign(settings, capturedIntent);
    }
    if (settings.intentRoute) settings.intentRoute = normalizeRoute(settings.intentRoute);
    if (settings.routes) settings.routes = settings.routes.map(normalizeRoute).filter((route, index, routes) => routes.findIndex(other => key(other) === key(route)) === index);
    if (settings.intentRoute && key(settings.intentRoute) !== key(input)) {
      delete settings.modelId; delete settings.explicitProvider; delete settings.intentRoute;
    }
    const routing = policy.modelRouting?.();
    const tier = ROLE_TIERS.find(tier => tier === identity?.tier);
    const selectedRole = routing && identity?.role ? resolveRoleTier(routing, identity.role, tier) : undefined;
    if (routing && tier && identity?.source === 'delegation' && !selectedRole) {
      return { routes: [], config: cfg, settings, identity, stamp: 'delegation-role-withdrawn' };
    }
    if (compiled?.decide({ phase: 'start', failure: 'none', canRetry: false, hasNext: false }).action === 'stop') return { routes: [], config: cfg, settings, identity, stamp: 'strategy-stop' };
    // A named delegation is compiled once; later rechecks validate that exact primary, not role defaults.
    if (identity?.source === 'delegation' && settings.intentRoute && settings.explicitProvider && settings.routes !== undefined) {
      const primary = normalizeRoute(migratedRoute(settings.intentRoute, cfg.routeMigrations));
      const sameCanonical = (route: PolicyTarget) => {
        const left = routing && identifyModel(routing.modelRouting, primary)?.model;
        const right = routing && identifyModel(routing.modelRouting, route)?.model;
        return left && right ? left === right : sameRouteModel(primary, route);
      };
      const available = (route: PolicyTarget) => (!routing || routeEnabled(routing.modelRouting, route))
        && groups.some(group => group.id === route.provider && group.models.some(model => model.id === route.model));
      const authorised = settings.routes.map(route => normalizeRoute(migratedRoute(route, cfg.routeMigrations))).filter(route => sameCanonical(route) ? settings.allowChannelFallback !== false : settings.allowFallback !== false && settings.retry?.mode !== 'until-cancelled');
      if (agent && authorised.length) await policy.validateExactRoutes?.(agent, authorised);
      const routes = available(primary) ? [{ ...primary, ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }) }, ...authorised.filter(available)] : [];
      const guarded = await filterCandidates(routes, agent, signal);
      if (guarded.length && key(guarded[0]!) !== key(primary)) await policy.validateCandidate?.(agent!, primary, signal);
      return { routes: guarded, config: cfg, settings, identity, stamp: JSON.stringify([cfg, settings, routing, guarded, catalogEpoch]) };
    }
    if (agent && settings.routes !== undefined) {
      const activeRoutes = modelFallbacks(target(input), cfg, identity, settings).filter(route => settings.allowChannelFallback !== false || !sameRouteModel(route, input));
      if (activeRoutes.length) await policy.validateRoutes?.(agent, activeRoutes);
    }
    const models = groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id, name: model.name ?? model.id })));
    const migrated = normalizeRoute(migratedRoute(input, cfg.routeMigrations));
    const routeInput = key(input) === key(migrated) ? input : migrated;
    const routeModel = routing && identifyModel(routing.modelRouting, routeInput)?.model;
    const canonical = routeInput === input ? settings.modelId ?? routeModel : routeModel;
    const exactAvailable = (route: PolicyTarget) => (!routing || routeEnabled(routing.modelRouting, route))
      && models.some(model => key(model) === key(route));
    const explicit = settings.explicitProvider ?? !identity;
    const inherited = selectedRole?.mode === 'inheritParent' && !settings.intentRoute
      && routeModel !== undefined && routeModel === canonical && exactAvailable(target(routeInput));
    const routes: PolicyTarget[] = routing && canonical ? planModelSources(routing, routeInput, { role: identity?.role, tier, model: canonical, explicitProvider: explicit || inherited, available: models, session: settings }).map(route => ({ provider: route.provider, model: route.model, canonicalModel: route.canonicalModel, sourceStep: route.step, ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}) })) : planProviderPolicy(target(input), groups, policy.domesticFallback?.({ ...input, messages: [] }, models), { config: cfg, session: settings, identity, isCpaPool });
    if (routing && explicit && !exactAvailable(target(routeInput))) {
      return { routes: [], config: cfg, settings, identity, stamp: JSON.stringify([cfg, settings, routing, catalogEpoch]) };
    }
    if (routing && (settings.routes !== undefined || canonical && selectedRole?.mode !== 'route')) {
      if (settings.routes !== undefined) routes.splice(0, routes.length, ...routes.filter(route => route.canonicalModel === canonical));
      for (const candidate of settings.routes ?? modelFallbacks(target(input), cfg, identity, settings)) {
        const fallback = normalizeRoute(migratedRoute(candidate, cfg.routeMigrations));
        const ref = identifyModel(routing.modelRouting, fallback);
        const same = canonical && ref ? canonical === ref.model : sameRouteModel(fallback, input);
        if (same ? settings.allowChannelFallback === false : settings.allowFallback === false || settings.retry?.mode === 'until-cancelled') continue;
        if (exactAvailable(fallback) && !routes.some(route => key(route) === key(fallback))) {
          routes.push({ ...fallback, ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}), ...(ref ? { canonicalModel: ref.model } : {}) });
        }
      }
    }
    if (routing) routes.splice(0, routes.length, ...routes.filter(route => routeEnabled(routing.modelRouting, route)));
    // Defaults, role rules and automatically expanded channels obey the same durable parent pool.
    const primary = routes[0];
    if (explicit && primary && agent) await policy.validateCandidate?.(agent, primary, signal);
    const guarded = await filterCandidates(routes, agent, signal);
    const dependencies = guarded.filter(route => key(route) !== key(target(input)));
    if (agent && dependencies.length) await policy.validateRoutes?.(agent, dependencies);
    return { routes: guarded, config: cfg, settings, identity, stamp: JSON.stringify([cfg, settings, routing, guarded, catalogEpoch]) };
  }
  async function refreshStatePolicy(state: State, event: PolicyRequest): Promise<boolean> {
    const planned = await plan(state.requested as LlmCallConfig, event.agent, state.intent, event.signal);
    const stamp = planned.stamp;
    if (stamp === state.policyStamp) return false;
    const current = state.routes[state.index];
    const reset = planned.settings.resetSticky && resetCount(event.agent.session) !== (state.pin?.resetCount ?? 0);
    state.config = planned.config; state.settings = planned.settings; state.policyStamp = stamp;
    state.routes = planned.routes;
    const offset = current ? state.routes.findIndex(route => key(route) === key(current)) : -1;
    state.index = reset || offset < 0 ? 0 : offset;
    if (reset || offset < 0) { sticky.delete(event.agent.session.id); state.pin = undefined; state.kind = undefined; state.reasonCode = 'POLICY_PRIMARY'; }
    return !!current && !!state.routes[state.index] && key(current) !== key(state.routes[state.index]!);
  }
  function trigger(failure: PolicyFailure): SourceTrigger {
    const reason = failureReason(failure);
    return reason === 'AUTH_UNAVAILABLE' ? 'auth' : reason === 'QUOTA_EXHAUSTED' ? 'quota' : failure.status === 404 || /MODEL.*(?:NOT_FOUND|UNAVAILABLE)|NOT_FOUND/i.test(failure.code) ? 'unavailable' : 'failures';
  }
  function nextPermitted(state: State, failure: PolicyFailure): boolean {
    const next = state.routes[state.index + 1], current = state.routes[state.index];
    if (!next || !current) return false;
    if (!next.sourceStep || next.canonicalModel !== current.canonicalModel) return true;
    return sourceAllows(next.sourceStep, trigger(failure), state.retries + 1);
  }
  function sameModel(a: PolicyTarget, b: PolicyTarget): boolean {
    if (a.canonicalModel && b.canonicalModel) return a.canonicalModel === b.canonicalModel;
    const normalize = (route: PolicyTarget) => isCpaPool(route.provider) ? { ...route, model: cpaBaseModel(route.model) } : route;
    return sameRouteModel(normalize(a), normalize(b));
  }
  function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    return typeof error === 'object' && error !== null && (
      ('name' in error && (error as { name?: unknown }).name === 'AbortError')
      || ('code' in error && (error as { code?: unknown }).code === 'ABORT_ERR')
    );
  }
  function cpaRouteAllowed(route: PolicyTarget): boolean {
    const account = isCpaPool(route.provider) ? cpaModelAccount(route.model) : undefined;
    return !account || (policy.cpaRouteAccounts?.(route.provider).includes(account) ?? true);
  }
  async function selectCpa(route: PolicyTarget, sessionId: string, options?: CpaSelectionOptions, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const effort = route.reasoningEffort;
    const base = cpaBaseModel(route.model);
    const allowedAccounts = policy.cpaRouteAccounts?.(route.provider);
    let models: readonly { id: string; name: string }[];
    try {
      models = await runtime.listModels(route.provider);
    } catch (error) {
      signal?.throwIfAborted();
      if (isAbortError(error, signal)) throw error;
      options?.onUnavailable?.(sanitizeFailure(error));
      return undefined;
    }
    signal?.throwIfAborted();
    const supported = await Promise.all(models.map(async ({ id }) => {
      const account = cpaModelAccount(id);
      if (!account || allowedAccounts && !allowedAccounts.includes(account) || cpaBaseModel(id) !== base) return undefined;
      if (effort === undefined) return account;
      try {
        const info = await runtime.resolveModelInfo(route.provider, id, signal);
        return info?.reasoning?.efforts.some(candidate => candidate.id === effort) ? account : undefined;
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        return undefined;
      }
    }));
    signal?.throwIfAborted();
    return policy.cpaModel?.(route.model, sessionId, { ...options, compatibleAccounts: new Set(supported.filter(account => account !== undefined)) });
  }
  async function resolve(input: LlmCallConfig, route: PolicyTarget, signal?: AbortSignal): Promise<LlmCallConfig> {
    const info = await runtime.resolveModelInfo(route.provider, route.model, signal);
    const effort = route.reasoningEffort;
    if (effort && !info.reasoning?.efforts.some(candidate => candidate.id === effort)) {
      throw Object.assign(new Error('The exact model implementation does not support the requested effort.'), { code: 'MODEL_UNAVAILABLE' });
    }
    if (input.provider === route.provider && input.model === route.model) return input;
    const { provider: _p, model: _m, reasoningEffort: _e, maxTokens: _t, ...common } = input;
    return { ...common, provider: route.provider, model: route.model, ...(effort === undefined ? {} : { reasoningEffort: effort as LlmCallConfig['reasoningEffort'] }) };
  }
  function returnAt(config: FallbackPolicy, requested: PolicyTarget, actual: PolicyTarget, since: number, role?: string): number | null {
    if (key(actual) === key(requested)) return null;
    const modelRouting = policy.modelRouting?.();
    const canonical = modelRouting && identifyModel(modelRouting.modelRouting, requested)?.model;
    const actualModel = modelRouting && identifyModel(modelRouting.modelRouting, actual)?.model;
    const selected = modelRouting && role ? resolveRoleTier(modelRouting, role) : undefined;
    const down = selected?.mode === 'route' ? selected.onAllSourcesDown : undefined;
    const minutes = canonical && actualModel !== canonical
      ? down?.mode === 'fallback' ? down.returnAfterMinutes : undefined
      : modelRouting && canonical ? sourcePolicy(modelRouting.modelRouting, canonical).returnAfterMinutes : undefined;
    return minutes === undefined ? isGptModel(requested.model) ? since + primaryRecheckMs(config) : null
      : minutes === null ? null : since + minutes * 60_000;
  }
  async function receipt(state: State, event: PolicyRequest, actual: PolicyTarget, kind?: RouteKind) {
    try {
      const at = now();
      const takeover = kind && ['sticky', 'model-fallback', 'channel-fallback', 'account-switch'].includes(kind);
      const since = state.pin?.since ?? at;
      await policy.onRoute?.({ version: 1, sessionId: event.agent.session.id, requested: routeTarget(state.requested, isCpaPool), previous: routeTarget(state.previous, isCpaPool), actual: routeTarget(actual, isCpaPool), reasonCode: state.reasonCode, at, turn: event.turn, step: event.step, attempt: state.index, ...(kind ? { kind } : {}), ...(state.failure ? { failure: state.failure } : {}), ...(kind && ['sticky', 'model-fallback', 'channel-fallback', 'account-switch'].includes(kind) ? { stickyEpoch: { selection: Number(state.pin?.selection ?? state.selection), reset: state.pin?.resetCount ?? resetCount(event.agent.session) } } : {}), ...(kind === 'sticky' ? { hint: `计划沿用备用路线 ${actual.provider}/${actual.model}；${isGptModel(state.requested.model) ? `经过 ${primaryRecheckMs(state.config) / 60_000} 分钟后，在下一步骤试回 ${state.requested.provider}/${state.requested.model}` : '本轮保留备用，停止后由用户决定是否切回'}；也可手动重新选择模型，或让父 Agent 调用 configure_provider_policy(reset_sticky=true)。` } : {}) }, event.agent, takeover ? { since, returnAt: returnAt(state.config, state.requested, actual, since, state.role) } : undefined);
      event.signal.throwIfAborted();
      if (takeover) remember(state, event.agent, actual, since);
    } catch (error) { state.receiptFailed = true; state.cleanup?.(); sessions.delete(event.agent.session.id); throw error; }
  }
  function remember(state: State, agent: PolicyAgent, actual: PolicyTarget, since: number) {
    sticky.delete(agent.session.id);
    state.pin = { requested: state.requested, actual, selection: state.pin?.selection ?? state.selection, resetCount: state.pin?.resetCount ?? resetCount(agent.session), turn: state.turn, since };
    sticky.set(agent.session.id, state.pin);
    // Durable own-session receipts remain authoritative after eviction/reload.
    while (sticky.size > 1024) sticky.delete(sticky.keys().next().value!);
  }
  return {
    async request(event: PolicyRequest, next: () => Promise<LlmCallConfig>): Promise<LlmCallConfig> {
      event.manageRecovery?.();
      const proposed = normalizeRoute(await next()); event.signal.throwIfAborted();
      const evaluation = cleanEvalSelection(event.agent.session);
      const { reasoningEffort: _proposedEffort, ...shared } = proposed;
      const input: LlmCallConfig = evaluation === undefined ? proposed : { ...shared, provider: evaluation.provider, model: evaluation.model,
        ...(evaluation.effort === undefined ? {} : { reasoningEffort: evaluation.effort as LlmCallConfig['reasoningEffort'] }) };
      let state = states.get(event.agent);
      if (!state || state.turn !== event.turn || state.step !== event.step) {
        state?.cleanup?.();
        const origin = evaluation ? undefined : requestedAfterUserChange(event.agent.session, target(input), event.turn, normalizeRoute) ?? automaticCpaOrigin(event.agent.session, target(input), normalizeRoute, isCpaPool);
        const { reasoningEffort: _inheritedEffort, ...common } = input;
        let seed = origin ? { ...common, ...origin } as LlmCallConfig : input;
        if (!evaluation && config().cpaPoolOnly && isCpaPool(seed.provider)) seed = { ...seed, model: cpaBaseModel(seed.model) };
        const selection = selectionSignature(event.agent.session);
        const planned = await plan(seed, event.agent, undefined, event.signal);
        let routes = planned.routes, kind: RouteKind | undefined, reasonCode: RouteReasonCode = 'POLICY_PRIMARY';
        let requested = target(seed);
        const prior = sticky.get(event.agent.session.id) ?? restoreSticky(event.agent.session);
        const pin = prior && { ...prior, requested: normalizeRoute(prior.requested), actual: normalizeRoute(prior.actual) };
        if (!evaluation && pin && pin.resetCount === resetCount(event.agent.session)
          && (pin.turn === event.turn && !compoundSelectionAfter(event.agent.session, pin.selection)
            || pin.selection === selection && (key(pin.requested) === key(requested) || key(pin.actual) === key(requested)))) {
          if (key(requested) !== key(pin.requested)) routes = (await plan(pin.requested as LlmCallConfig, event.agent, undefined, event.signal)).routes;
          requested = pin.requested;
          const offset = routes.findIndex(route => key(route) === key(pin.actual));
          const deadline = returnAt(planned.config, requested, pin.actual, pin.since, planned.identity?.role);
          const recheck = deadline !== null && now() >= deadline;
          if (recheck || offset < 0) { sticky.delete(event.agent.session.id); }
          else {
            routes = routes.slice(offset);
            kind = 'sticky'; reasonCode = 'STICKY_FALLBACK';
          }
        } else sticky.delete(event.agent.session.id);
        const explicitCpa = isCpaPool(requested.provider) && Boolean(cpaModelAccount(requested.model));
        let accountChange: { previous: PolicyTarget; failure: PolicyFailure } | undefined;
        let accountUnavailable: PolicyFailure | undefined;
        let accountUnknown: PolicyFailure | undefined;
        if (!evaluation && routes[0] && isCpaPool(routes[0].provider) && policy.cpaModel && (kind !== 'sticky' || planned.config.cpaPoolOnly)) {
          const primary = routes[0];
          const model = await selectCpa(planned.config.cpaPoolOnly ? { ...primary, model: cpaBaseModel(primary.model) } : primary, event.agent.session.id, { failover: planned.settings.cpaFailover ?? planned.config.cpaFailover ?? (explicitCpa ? 'never' : 'unavailable'), explicit: explicitCpa, rebalance: planned.config.cpaPoolOnly && event.step === 1,
            onSwitch: (previous, failure) => { accountChange = { previous: { provider: routes[0]!.provider, model: previous }, failure: sanitizeFailure(failure) }; },
            onUnavailable: failure => { accountUnavailable = sanitizeFailure(failure); },
            onUnknownSelection: failure => { accountUnknown = sanitizeFailure(failure); },
          }, event.signal);
          if (model === undefined) { routes.shift(); reasonCode = 'CPA_UNAVAILABLE'; kind = routes.length ? sameModel(primary, routes[0]!) ? 'channel-fallback' : 'model-fallback' : 'stop'; }
          else if (!model || typeof model !== 'string') throw new Error('CPA scheduler returned an invalid model route.');
          else routes[0] = { ...routes[0], model };
        }
        const { intentRoute, explicitProvider, modelId } = planned.settings;
        state = { agent: event.agent, role: planned.identity?.role, intent: { intentRoute, explicitProvider, modelId }, selection, turn: event.turn, step: event.step, routes, index: 0, retries: 0, totalRetries: 0, requested, previous: requested, reasonCode, kind, committed: false, failed: false, config: planned.config, settings: planned.settings, policyStamp: planned.stamp, explicitCpa, triedCards: new Set(), ...(kind === 'sticky' ? { pin } : {}) };
        const saved = ownEvents(event.agent.session).findLast(event => event.type === 'plugin:vsp/recovery-state');
        const recovery = object(saved?.data) as Partial<RecoveryState>;
        // The retry budget belongs to one logical request (turn + step). A reload of the same step restores the
        // persisted count and deadline; a later step or turn means the earlier request ended, so both start over.
        const sameRequest = recovery.turn === event.turn && recovery.step === event.step;
        state.totalRetries = sameRequest && Number.isSafeInteger(recovery.totalRetries) && recovery.totalRetries! > 0 ? recovery.totalRetries! : 0;
        state.recoveryStartedAt = sameRequest && Number.isFinite(recovery.startedAt) ? recovery.startedAt : undefined;
        if (sameRequest) state.recovering = true;
        if (accountUnavailable) state.failure = accountUnavailable;
        if (accountUnknown) state.failure = accountUnknown;
        if (accountChange) { state.previous = accountChange.previous; state.failure = accountChange.failure; state.reasonCode = safeRouteFailureCode(accountChange.failure.code); state.kind = 'account-switch'; }
        states.set(event.agent, state); sessions.set(event.agent.session.id, state);
        const current = state, onAbort = () => { if (sessions.get(event.agent.session.id) === current) sessions.delete(event.agent.session.id); };
        event.signal.addEventListener('abort', onAbort, { once: true }); state.cleanup = () => event.signal.removeEventListener('abort', onAbort);
      }
      await refreshStatePolicy(state, event);
      if (state.receiptFailed) throw new Error('Model dispatch stopped because the route receipt could not be saved.');
      while (state.index < state.routes.length) {
        const retry = retryFor(state, event);
        const remaining = state.recovering && retry.mode !== 'until-cancelled' && state.recoveryStartedAt !== undefined
          ? retry.maxElapsedMs - (now() - state.recoveryStartedAt) : undefined;
        if (remaining !== undefined && remaining <= 0) throw new Error('Model recovery deadline expired before dispatch.');
        if (remaining !== undefined) event.manageRecovery?.(Date.now() + remaining);
        let actual = state.routes[state.index]!;
        if (!evaluation && isCpaPool(actual.provider) && policy.cpaModel && (!cpaModelAccount(actual.model) || !cpaRouteAllowed(actual))) {
          const model = await selectCpa(actual, event.agent.session.id, { failover: state.settings.cpaFailover ?? state.config.cpaFailover ?? 'unavailable' }, event.signal);
          if (!model) { state.previous = actual; state.failure = { code: 'CPA_UNAVAILABLE', message: 'No eligible CPA account for the configured fallback hop.' }; state.reasonCode = 'CPA_UNAVAILABLE'; state.index++; continue; }
          actual = state.routes[state.index] = { ...actual, model };
        }
        let resolved: LlmCallConfig;
        try { resolved = await resolve(input, actual, event.signal); }
        catch (error) {
          event.signal.throwIfAborted(); state.previous = actual; state.failure = sanitizeFailure(error); state.reasonCode = 'MODEL_UNAVAILABLE';
          const retry = retryFor(state, event);
          const retryDelay = temporary(state.failure) ? nextDelay(state, event, state.failure) : undefined;
          const action = decision('prepareFailed', state.failure, retryDelay !== undefined, nextPermitted(state, state.failure));
          if (action === 'stop' || action === 'primary' || action === 'retry' && retryDelay === undefined) { await receipt(state, event, actual, 'stop'); throw error; }
          if (retryDelay !== undefined && action !== 'choose(next)') {
            const delayMs = retryDelay; state.retries++;
            try {
              await reserveRecovery(state, event);
              await policy.onRetry?.({ sessionId: event.agent.session.id, turn: event.turn, step: event.step, provider: actual.provider, reasonCode: safeRouteFailureCode(state.failure.code), retry: state.totalRetries, maxRetries: Math.max(state.totalRetries, retry.maxRetries), delayMs, kind: 'retry', failure: state.failure }, event.agent);
              await receipt(state, event, actual, 'retry');
              await (policy.sleep ?? sleep)(delayMs, event.signal);
            } catch (error) { state.receiptFailed = true; throw error; }
            continue;
          }
          if (temporary(state.failure) && (retry.mode === 'until-cancelled' || !budgetAllows(state, event))) { await receipt(state, event, actual, 'stop'); throw error; }
          if (temporary(state.failure) && !retry.fallbackOnTransient && !(state.routes[state.index + 1]?.canonicalModel === actual.canonicalModel && nextPermitted(state, state.failure))) { await receipt(state, event, actual, 'stop'); throw error; }
          if (!nextPermitted(state, state.failure) || ++state.index >= state.routes.length) { await receipt(state, event, actual, 'stop'); throw error; }
          state.retries = 0; state.kind = sameModel(actual, state.routes[state.index]!) ? 'channel-fallback' : 'model-fallback'; continue;
        }
        state.committed = false; state.failed = false;
        if (state.reasonCode === 'POLICY_PRIMARY') state.reasonCode = isCpaPool(actual.provider) && Boolean(cpaModelAccount(actual.model)) ? 'CPA_ACCOUNT_SELECTED' : key(state.requested) !== key(actual) ? 'POLICY_REDIRECT' : 'POLICY_PRIMARY';
        // A retry's same-route receipt was already flushed when it was scheduled; do not show a duplicate card on admission.
        if (state.kind !== 'retry') await receipt(state, event, target(resolved), state.kind);
        return resolved;
      }
      await receipt(state, event, state.requested, 'stop');
      throw new Error(state.reasonCode === 'CPA_UNAVAILABLE' ? `The selected CPA account is unavailable (CPA_UNAVAILABLE); ${state.failure?.code ?? 'CPA_UNAVAILABLE'}: ${state.failure?.message ?? 'no permitted model fallback.'}` : 'No configured route allowed by provider policy.');
    },
    async requestError(event: PolicyRequestError, next: () => Promise<{ kind: 'retry' } | undefined>): Promise<{ kind: 'retry' } | undefined> {
      const state = states.get(event.agent);
      if (!state || state.turn !== event.turn || state.step !== event.step) return next();
      if (state.receiptFailed || !state.failed && event.stage !== 'before-dispatch' || event.signal.aborted) { state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      let failure = sanitizeFailure({ ...state.failure, ...event.failure });
      const previous = state.routes[state.index];
      if (!previous) { state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      state.recoveryStartedAt ??= now();
      state.reasonCode = failureReason(failure);
      state.failure = failure;
      if (state.committed || !budgetAllows(state, event)) { await receipt(state, event, previous, 'stop'); state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      if (await refreshStatePolicy(state, event)) {
        if (!budgetAllows(state, event)) return undefined;
        if (temporary(failure) && retryFor(state, event).mode === 'until-cancelled') return undefined;
        state.previous = previous;
        await reserveRecovery(state, event);
        await policy.onRetry?.({ sessionId: event.agent.session.id, turn: event.turn, step: event.step, provider: previous.provider,
          reasonCode: 'POLICY_REDIRECT', retry: state.totalRetries, maxRetries: state.totalRetries, delayMs: 0, kind: 'retry', failure }, event.agent);
        return { kind: 'retry' };
      }
      const current = state.routes[state.index];
      if (!current) { state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      // The gateway identifies the exact exhausted account/model in this response.
      // Do not treat a generic 429 or a different account's message as quota evidence.
      let cooldownMessage = failure.message ?? '';
      if (cooldownMessage.startsWith('429 ')) {
        try {
          const envelope: unknown = JSON.parse(cooldownMessage.slice(4));
          if (envelope && typeof envelope === 'object' && 'type' in envelope && envelope.type === 'error' && 'error' in envelope
            && envelope.error && typeof envelope.error === 'object' && 'type' in envelope.error && envelope.error.type === 'rate_limit_error'
            && 'message' in envelope.error && typeof envelope.error.message === 'string') cooldownMessage = envelope.error.message;
        } catch { /* Malformed envelopes remain ordinary rate limits. */ }
      }
      const cooldown = /^All credentials for model ([^\s]+) are cooling down \(last error: rate_limit_error: This request would exceed your account['’]s rate limit\. Please try again later\.\)$/.exec(cooldownMessage);
      if (isCpaPool(current.provider) && cpaModelAccount(current.model) && cooldown?.[1] === current.model
        && (failure.status === 429 || failureReason(failure) === 'RATE_LIMIT')) failure = { ...failure, code: 'QUOTA_EXHAUSTED' };
      // Subscription exhaustion is also reported as an ambiguous 429/cooldown by CPA.
      // Recheck the fresh capacity snapshot before sleeping; a 429 alone is NOT quota evidence.
      const failover = state.settings.cpaFailover ?? state.config.cpaFailover ?? 'unavailable';
      let capacityReplacement: string | undefined;
      if (!state.committed && isCpaPool(current.provider) && failureReason(failure) === 'RATE_LIMIT'
        && policy.cpaModel && failover !== 'never'
        && (!state.explicitCpa || state.settings.cpaFailover !== undefined || state.config.cpaFailover !== undefined)) {
        let evidence: PolicyFailure | undefined;
        const capture = (value: PolicyFailure) => {
          if (['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(failureReason(value))) evidence = value;
        };
        const model = await selectCpa(current, event.agent.session.id, {
          failover, explicit: state.explicitCpa, preferResetOrder: state.config.cpaPoolOnly, excluded: [...state.triedCards],
          onSwitch: (_previous, value) => capture(value), onUnavailable: capture,
        }, event.signal);
        if (evidence) {
          failure = { ...failure, code: failureReason(evidence) };
          if (model && model !== current.model) capacityReplacement = model;
        }
      }
      // Native compaction/image recovery owns these failures; run it before model substitution.
      if (!temporary(failure) && !['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(failureReason(failure)) && !(current.canonicalModel && trigger(failure) === 'unavailable')) {
        const recovered = await next();
        if (recovered?.kind === 'retry' && budgetAllows(state, event)) { await reserveRecovery(state, event); return recovered; }
        state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined;
      }
      // Failed streams are attempt records. Their partial tool arguments have never executed.
      if (state.committed && !temporary(failure)) { state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      state.failure = failure; state.reasonCode = failureReason(failure);
      const retry = retryFor(state, event);
      let delayMs = 0, kind: RouteKind | undefined;
      const sourceSwitch = !!current.canonicalModel && state.routes[state.index + 1]?.canonicalModel === current.canonicalModel && nextPermitted(state, failure);
      const retryDelay = temporary(failure) ? nextDelay(state, event, failure) : undefined;
      const action = decision('attemptFailed', failure, retryDelay !== undefined, nextPermitted(state, failure));
      if (action === 'stop' || action === 'primary' || action === 'retry' && retryDelay === undefined) { await receipt(state, event, current, 'stop'); state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
      if (retryDelay !== undefined && action !== 'choose(next)') { state.retries++; delayMs = retryDelay; kind = 'retry'; }
      else {
        if (temporary(failure) && (retry.mode === 'until-cancelled' || !retry.fallbackOnTransient && !sourceSwitch)) { await receipt(state, event, current, 'stop'); state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
        const failover = state.settings.cpaFailover ?? state.config.cpaFailover ?? 'unavailable';
        const definite = ['QUOTA_EXHAUSTED', 'AUTH_UNAVAILABLE'].includes(state.reasonCode);
        if (isCpaPool(current.provider) && policy.cpaModel && failover !== 'never' && (!state.explicitCpa || state.settings.cpaFailover !== undefined || state.config.cpaFailover !== undefined) && (definite || failover === 'always')) {
          state.triedCards.add(current.model.split('/')[0]!);
          const model = capacityReplacement ?? await selectCpa(current, event.agent.session.id, { failover, failedModel: current.model, excluded: [...state.triedCards], rebalance: state.config.cpaPoolOnly, failure, explicit: state.explicitCpa }, event.signal);
          if (model && model !== current.model && !state.triedCards.has(model.split('/')[0]!)) { state.routes[state.index] = { ...current, model }; kind = 'account-switch'; }
        }
        if (!kind && nextPermitted(state, failure)) {
          state.index++;
          const next = state.routes[state.index]!;
          const same = sameModel(next, current);
          kind = same ? 'channel-fallback' : 'model-fallback';
        }
        if (!kind) { await receipt(state, event, current, 'stop'); state.cleanup?.(); sessions.delete(event.agent.session.id); return undefined; }
        state.retries = 0;
      }
      state.previous = current; state.kind = kind;
      if (!budgetAllows(state, event)) return undefined;
      try {
        await reserveRecovery(state, event);
        // Native accounting uses a monotonically increasing retry chain across model/card/channel transitions.
        await policy.onRetry?.({ sessionId: event.agent.session.id, turn: event.turn, step: event.step, provider: current.provider, reasonCode: state.reasonCode, retry: state.totalRetries, maxRetries: Math.max(state.totalRetries, retry.maxRetries), delayMs, kind, failure }, event.agent);
        if (kind === 'retry') await receipt(state, event, current, 'retry');
        await (policy.sleep ?? sleep)(delayMs, event.signal); event.signal.throwIfAborted();
      } catch (error) { state.receiptFailed = true; state.cleanup?.(); sessions.delete(event.agent.session.id); throw error; }
      return { kind: 'retry' };
    },
    stream(request: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
      return (async function* (): AsyncGenerator<StreamChunk> {
        // Compaction shares the session id, not the main request's admission or failure state.
        const state = request.purpose !== 'compaction' && request.sessionId ? sessions.get(request.sessionId) : undefined;
        const tracker = execution?.start(request, state);
        let outcome: 'success' | 'error' | 'cancelled' | 'unknown' = 'unknown';
        let errorCode: AttemptErrorCode | undefined;
        try {
          if (state) {
            const expected = state.routes[state.index];
            if (!expected || key(expected) !== key(request)) {
              outcome = 'error'; errorCode = 'PROVIDER_POLICY_MISMATCH';
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_POLICY_MISMATCH', message: 'Model route changed after provider policy admission.' } } };
              return;
            }
          } else {
            // Auxiliary calls never replay or substitute an unapproved model.
            const { routes } = await plan(request);
            let route: PolicyTarget | undefined = routes[0];
            if (route && isCpaPool(route.provider) && policy.cpaModel) {
              const model = await selectCpa(route, request.sessionId ?? 'auxiliary', undefined, request.signal);
              route = model === undefined ? undefined : { ...route, model };
            }
            if (!route || key(route) !== key(request)) {
              outcome = 'error'; errorCode = 'PROVIDER_POLICY';
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_POLICY', message: route ? `Use allowed provider ${route.provider} for this auxiliary model request.` : 'No configured route allowed by provider policy.' } } };
              return;
            }
          }
          const release = await capacity.acquire(request.provider, request.signal, tracker?.queued);
          try {
            request.signal?.throwIfAborted();
            const routing = policy.modelRouting?.();
            if (state?.recovering && retryFor(state, state).mode !== 'until-cancelled'
              && state.recoveryStartedAt !== undefined
              && now() - state.recoveryStartedAt >= retryFor(state, state).maxElapsedMs) {
              outcome = 'error'; errorCode = 'RECOVERY_DEADLINE';
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RECOVERY_DEADLINE', message: 'Model recovery deadline expired while queued.' } } };
              return;
            }
            if (routing && !routeEnabled(routing.modelRouting, request)) {
              outcome = 'error'; errorCode = 'PROVIDER_POLICY';
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_POLICY', message: 'The selected route was disabled before dispatch.' } } };
              return;
            }
            if (!cpaRouteAllowed(request)) {
              outcome = 'error'; errorCode = 'PROVIDER_POLICY';
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_POLICY', message: 'The selected CPA account is outside the provider’s pool.' } } };
              return;
            }
            if (state) await policy.validateCandidate?.(state.agent, request, request.signal);
            request.signal?.throwIfAborted();
            tracker?.admitted();
            for await (const chunk of next()) {
              if (emittedContent(chunk)) {
                tracker?.output();
                if (state) state.committed = true;
              }
              if (chunk.type === 'finish') {
                outcome = chunk.reason.kind === 'error' ? 'error' : chunk.reason.kind === 'aborted' ? 'cancelled' : 'success';
                const failure = chunk.reason.kind === 'error' ? sanitizeFailure(chunk.reason.failure) : undefined;
                if (failure) errorCode = failureReason(failure);
                if (state) {
                  state.failed = failure !== undefined;
                  if (failure) state.failure = failure;
                  else { sessions.delete(request.sessionId!); state.cleanup?.(); }
                }
              }
              yield chunk;
            }
          } finally { release(); }
        } catch (error) {
          outcome = request.signal?.aborted ? 'cancelled' : 'error';
          const failure = sanitizeFailure(error);
          if (outcome === 'error') errorCode = failureReason(failure);
          if (state) { state.failed = true; state.failure = failure; }
          throw error;
        } finally {
          const terminal = request.signal?.aborted ? 'cancelled' : outcome;
          tracker?.finish(terminal, terminal === 'cancelled' ? 'REQUEST_CANCELLED' : errorCode);
        }
      })();
    },
    reportDispatch: execution?.report,
    invalidateCatalog() { catalogEpoch++; cache = undefined; loading = undefined; },
    capacity: () => capacity.snapshot(),
    capacityConfigChanged: () => capacity.refresh(),
    clear() { capacity.close(); for (const state of sessions.values()) state.cleanup?.(); sessions.clear(); sticky.clear(); cache = undefined; },
  };
}
export function registerProviderPolicy(ctx: Context, options: ProviderPolicyOptions) {
  const controller = createProviderPolicyController(ctx.llm, {
    longTask: agent => activeGoalInLineage(agent.session, id => ctx.sessions.get(id as import('@deepseek-ai/dsh-session').SessionId)),
    ...options,
  });
  const events = ctx as unknown as { on(name: string, callback: (...args: any[]) => any, prepend?: boolean): unknown };
  events.on('agent/request', controller.request, true); events.on('agent/request-error', controller.requestError, true);
  ctx.on('llm/stream', controller.stream, true);
  if (controller.reportDispatch) ctx.on('llm/dispatch', controller.reportDispatch);
  ctx.on('loader/volatile-update', () => { controller.invalidateCatalog(); controller.capacityConfigChanged(); });
  ctx.on('llm/adapters-updated', () => controller.invalidateCatalog());
  ctx.effect(() => () => controller.clear(), 'VSP: release provider policy state');
  return controller;
}
