import type { RouteMigration } from './gemini-migration.js';
import type { RoutingStrategy } from './routing-strategy.js';
import { cpaBaseModel } from './cpa-account.js';
import { BUNDLED_POLICIES } from './default-data.js';
import { sameRouteModel } from './route-model-identity.js';
import type { Route } from './delegation.js';
/** Declarative model substitution defaults. Channel failover is planned separately. */
import { normalizeExpertRole, type ExpertRole, type LegacyRole } from './role-identity.js';
export interface FallbackTarget { provider: string; model: string }
export type CpaFailover = 'never' | 'unavailable' | 'always';
export interface RetryOverrides {
  mode?: 'bounded' | 'until-cancelled';
  goalMaxRetries?: number; goalMaxElapsedMs?: number;
  maxRetries?: number; maxElapsedMs?: number; baseDelayMs?: number; maxDelayMs?: number; multiplier?: number; fallbackOnTransient?: boolean;
}
export interface SessionPolicy {
  modelId?: string;
  intentRoute?: FallbackTarget;
  explicitProvider?: boolean;
  retry?: RetryOverrides;
  allowChannelFallback?: boolean;
  allowFallback?: boolean;
  cpaFailover?: CpaFailover;
  cpaPoolOnly?: boolean;
  /** Automatic selection only; an explicit domestic provider is otherwise authoritative. */
  automaticDomestic?: boolean;
  /** Explicit ordered task fallback chain, overriding model-family and role defaults. */
  routes?: FallbackTarget[];
}
export interface RoleFallbackRule {
  stop?: boolean;
  gptMaxHops?: number;
  gemini?: FallbackTarget[];
  opus?: FallbackTarget[];
  requireExplicit?: boolean;
}
export interface FallbackPolicy {
  strategy?: RoutingStrategy;
  routeMigrations?: RouteMigration[];
  /** Ordered same-model backup providers for automatic domestic channel policy. */
  channelFallbackProviders?: string[];
  retry?: RetryOverrides & { goalMaxRetries?: number; goalMaxElapsedMs?: number };
  /** Retry the selected GPT again at a later step after a temporary replacement. */
  primaryRecheckMs?: number;
  /** Shared local request limits, including aliases using the same credential. */
  capacityPools?: { id: string; providers: string[]; maxConcurrent: number }[];
  unattendedDecisions?: boolean;
  gpt?: { terra?: FallbackTarget[]; other?: FallbackTarget[] };
  roles?: Partial<Record<ExpertRole | LegacyRole, RoleFallbackRule>>;
  other?: FallbackTarget[];
  cpaFailover?: CpaFailover;
  cpaPoolOnly?: boolean;
  presetRoles?: Record<string, ExpertRole | LegacyRole>;
  teamsStateDir?: string;
  sessions?: Record<string, SessionPolicy>;
}
export interface PolicyIdentity { role: ExpertRole | LegacyRole | 'manager'; tier?: string; source: 'preset' | 'teams' | 'delegation' }
/** Bundled recommendations; route chains execute only when explicitly present in profile/task policy. */
export const DEFAULT_FALLBACK_POLICY = BUNDLED_POLICIES;
/** New keys win over legacy aliases, independently of object insertion order. */
export function roleFallbackRule(config: FallbackPolicy, role: ExpertRole): RoleFallbackRule {
  const legacy = role === 'mentor' ? 'plan' : role === 'writer' ? 'writing' : role === 'executor-light' ? 'explore' : role === 'executor' ? 'coder' : undefined;
  const { gemini: _gemini, opus: _opus, ...safeDefaults } = DEFAULT_FALLBACK_POLICY.roles[role] ?? {};
  return { ...safeDefaults, ...(legacy ? config.roles?.[legacy] : {}), ...config.roles?.[role] };
}
/** Resolve the configurable GPT primary recheck interval; invalid values keep the policy default. */
export function primaryRecheckMs(config: FallbackPolicy = {}): number {
  return Number.isSafeInteger(config.primaryRecheckMs) && config.primaryRecheckMs! >= 0
    ? config.primaryRecheckMs! : DEFAULT_FALLBACK_POLICY.primaryRecheckMs;
}
export function retryPolicy(config: FallbackPolicy = {}, longTask = false, session: SessionPolicy = {}) {
  const bounded = (value: number | undefined, fallback: number, max: number) => Number.isSafeInteger(value) && value! >= 0 ? Math.min(value!, max) : fallback;
  const defaults = DEFAULT_FALLBACK_POLICY.retry;
  const override = session.retry;
  if (override) config = { ...config, retry: { ...config.retry, ...override,
    ...(override.maxRetries === undefined ? {} : { goalMaxRetries: override.goalMaxRetries ?? override.maxRetries }),
    ...(override.maxElapsedMs === undefined ? {} : { goalMaxElapsedMs: override.goalMaxElapsedMs ?? override.maxElapsedMs }) } };
  return {
    ...(config.retry?.mode === 'until-cancelled' ? { mode: 'until-cancelled' as const } : {}),
    maxRetries: longTask ? bounded(config.retry?.goalMaxRetries, defaults.goalMaxRetries, 10_000) : bounded(config.retry?.maxRetries, defaults.maxRetries, 10_000),
    baseDelayMs: bounded(config.retry?.baseDelayMs, defaults.baseDelayMs, 60_000),
    maxDelayMs: bounded(config.retry?.maxDelayMs, defaults.maxDelayMs, 300_000),
    multiplier: Math.max(1, bounded(config.retry?.multiplier, defaults.multiplier, 10)),
    maxElapsedMs: longTask ? bounded(config.retry?.goalMaxElapsedMs, defaults.goalMaxElapsedMs, 24 * 60 * 60_000) : bounded(config.retry?.maxElapsedMs, defaults.maxElapsedMs, 24 * 60 * 60_000),
    fallbackOnTransient: config.retry?.fallbackOnTransient ?? defaults.fallbackOnTransient,
  };
}
/** Identify the selected GPT family independently of provider aliases. */
export function isGptModel(model: string): boolean {
  return /^gpt(?:[-_.]|$)|^o[1-9](?:[-_.]|$)/i.test(cpaBaseModel(model).replace(/^(?:openai|anthropic|google)\//, ''));
}
/** Explicit role overrides precede generic model rules; session denial always wins. */
export function modelFallbacks(request: FallbackTarget, config: FallbackPolicy = {}, identity?: PolicyIdentity, session: SessionPolicy = {}): FallbackTarget[] {
  const role = normalizeExpertRole(identity?.role, identity?.tier);
  const rule = role ? roleFallbackRule(config, role) : undefined;
  if (session.allowFallback === false || session.retry?.mode === 'until-cancelled') {
    if (session.allowChannelFallback === false) return [];
    // Permission to change channels is independent, including inherited global chains.
    const permitted = modelFallbacks(request, config, identity, { ...session, allowFallback: undefined, retry: { ...session.retry, mode: 'bounded' } });
    return permitted.filter(route => sameRouteModel(route, request) && route.provider !== request.provider);
  }
  if (session.routes !== undefined) return session.routes;
  if (rule?.stop) return [];
  const model = cpaBaseModel(request.model).replace(/^(?:openai|anthropic|google)\//, '');
  if (isGptModel(model)) {
    const branch = /gpt[-_.]6[-_.]1[-_.]terra/i.test(model) ? 'terra' : 'other';
    const routes = config.gpt?.[branch] ?? [];
    return rule?.gptMaxHops === undefined ? routes : routes.slice(0, Math.max(0, rule.gptMaxHops));
  }
  if (/gemini/i.test(model)) return rule?.gemini ?? [];
  if (/claude/i.test(model)) return /opus/i.test(model) && (!rule?.requireExplicit || session.allowFallback === true) ? rule?.opus ?? [] : [];
  return session.routes ?? config.other ?? [];
}

/** Only a new explicit card choice overrides inherited role substitution rules. */
export function roleRoutePolicy(route: Route | undefined): SessionPolicy {
  if (route?.onUnavailable === 'stop') return { allowFallback: false };
  if (route?.onUnavailable === 'fallback') return { allowFallback: true, routes: route.fallback ? [{ provider: route.fallback.provider, model: route.fallback.model }] : [] };
  return {};
}
