/** Safe quota cards, user-owned thresholds and per-session period reminders. */
import type { UsageSnapshot } from './usage.js';
import type { PreferenceSettings } from './model-preferences.js';
import { isCpaClaudePool } from './cpa-account.js';
import { isAccountId } from './account-id.js';
import { providerDisplayName } from './model-display-name.js';
export interface QuotaPreference { name?: string; threshold: number; hidden?: boolean }
export type QuotaPreferences = Record<string, QuotaPreference>;
export interface QuotaCard {
  id: string; provider: string; routeAccount?: string; name: string; threshold: number; hidden: boolean; notificationsEnabled?: boolean; checkedAt?: number; stale?: boolean;
  windows: { label: string; remainingPercent: number; resetsAt?: number; modelIds?: string[] }[];
  /** Read-only source placeholders have no editable quota or inferred remaining values. */
  readOnly?: boolean; detail?: 'agyQuotaUnknown';
  balance?: { value: number; currency: string };
  failure?: import('./quota-types.js').QueryFailure;
}
export class QuotaCardsError extends Error {
  constructor(readonly code: 'quotaCardsInvalid' | 'quotaCardsConflict' | 'quotaCardsUnavailable') { super(code); this.name = 'QuotaCardsError'; }
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export function parseQuotaPreferences(value: unknown): QuotaPreferences {
  if (!object(value) || Object.keys(value).length > 128) throw new QuotaCardsError('quotaCardsInvalid');
  const result: QuotaPreferences = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!isAccountId(id) || !object(raw) || Object.keys(raw).some(key => !['name', 'threshold', 'hidden'].includes(key)) || typeof raw.threshold !== 'number' || !Number.isFinite(raw.threshold) || raw.threshold < 0 || raw.threshold > 1e9 || raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 128 || /[\u0000-\u001f]/.test(raw.name)) || raw.hidden !== undefined && typeof raw.hidden !== 'boolean') throw new QuotaCardsError('quotaCardsInvalid');
    result[id] = { threshold: raw.threshold, ...(typeof raw.name === 'string' ? { name: raw.name.trim() } : {}), ...(raw.hidden === undefined ? {} : { hidden: raw.hidden as boolean }) };
  }
  return result;
}
export function createQuotaPreferencesController(settings: PreferenceSettings, ns = 'vsp-providers') {
  const read = () => {
    const current = settings.describe({ redactSecrets: true }).find(item => item.ns === ns);
    if (!current || !object(current.value)) throw new QuotaCardsError('quotaCardsUnavailable');
    return { revision: current.revision, preferences: parseQuotaPreferences(current.value.quotaCards ?? {}) };
  };
  return { read, async save(input: unknown) {
    if (!object(input) || Object.keys(input).some(key => !['revision', 'preferences'].includes(key)) || !Number.isSafeInteger(input.revision)) throw new QuotaCardsError('quotaCardsInvalid');
    const preferences = parseQuotaPreferences(input.preferences), current = read();
    if (input.revision !== current.revision) throw new QuotaCardsError('quotaCardsConflict');
    try { await settings.mutate(ns, [{ op: 'set', path: ['quotaCards'], value: preferences }], current.revision); }
    catch (error) { throw new QuotaCardsError(object(error) && error.code === 'SETTINGS_CONFLICT' ? 'quotaCardsConflict' : 'quotaCardsUnavailable'); }
    const next = read();
    if (JSON.stringify(next.preferences) !== JSON.stringify(preferences)) throw new QuotaCardsError('quotaCardsUnavailable');
    return next;
  } };
}
/** Only explicit safe fields from the existing VSP usage source cross this projection. */
export function quotaCard(account: { id: string; provider: string; label?: string; binding?: { routeAccount?: string } }, preferences: QuotaPreferences, usage?: UsageSnapshot): QuotaCard {
  const preference = preferences[account.id] ?? { threshold: 15 };
  return { id: account.id, provider: account.provider, ...(account.binding?.routeAccount ? { routeAccount: account.binding.routeAccount } : {}), name: providerDisplayName(account.provider, preference.name ?? account.label), threshold: preference.threshold, hidden: preference.hidden === true, notificationsEnabled: preferences[account.id] !== undefined,
    windows: (usage?.windows ?? []).slice(0, 32).flatMap(window => Number.isFinite(window.usedPercent) ? [{ label: window.label.slice(0, 128), remainingPercent: Math.max(0, 100 - window.usedPercent), ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }), ...(window.modelIds?.length ? { modelIds: window.modelIds.filter((id): id is string => typeof id === 'string') } : {}) }] : []),
    ...(usage ? { checkedAt: usage.checkedAt, stale: usage.stale === true || usage.state !== 'ready' } : {}),
    ...(usage?.balance && Number.isFinite(usage.balance.value) ? { balance: { value: usage.balance.value, currency: usage.balance.currency.slice(0, 16) } } : {}),
  };
}
/** No account ids, providers, paths, upstream details or credential fields reach the model tool. */
export function quotaToolCards(cards: readonly QuotaCard[]) {
  return cards.filter(card => !card.hidden).map(card => ({ name: card.name, usage: card.stale ? null : card.windows.length ? { remaining: card.windows.map(window => ({ label: window.label, percent: window.remainingPercent, ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }) })) } : card.balance ? { balance: card.balance } : null, threshold: card.threshold, resetAt: card.windows.map(window => window.resetsAt ?? null) }));
}
export interface QuotaNoticeKey { id: string; cycle: string }
export function quotaNotice(card: QuotaCard, now: number): { key: QuotaNoticeKey; text: string } | undefined {
  if (card.hidden || card.stale || card.notificationsEnabled === false) return undefined;
  const low = card.windows.filter(window => window.remainingPercent < card.threshold && (window.resetsAt === undefined || window.resetsAt > now)).sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  if (low) return { key: { id: card.id, cycle: `${low.label}:${low.resetsAt ?? 'unknown'}` }, text: `额度提醒：${card.name} 剩余 ${low.remainingPercent.toFixed(1)}%，低于设定阈值 ${card.threshold}%。${low.resetsAt === undefined ? '' : `重置时间：${new Date(low.resetsAt).toISOString()}。`}` };
  if (!card.windows.length && card.balance && card.balance.value < card.threshold) return { key: { id: card.id, cycle: 'balance:no-reset' }, text: `额度提醒：${card.name} 余额 ${card.balance.value.toFixed(2)} ${card.balance.currency}，低于设定阈值 ${card.threshold} ${card.balance.currency}。` };
  return undefined;
}
/** CPA model prefixes identify an exact account; a pool alias does not imply all cards. */
export function relevantQuota(card: Pick<QuotaCard, 'id' | 'provider' | 'routeAccount'> & { binding?: { routeAccount?: string } }, route: { provider: string; model: string; account?: string } | undefined, isCpaPool = isCpaClaudePool): boolean {
  if (!route) return false;
  if ((isCpaPool(route.provider) || route.provider === 'claude-cpa') && (isCpaPool(card.provider) || card.provider === 'claude-cpa')) {
    const account = card.routeAccount ?? card.binding?.routeAccount;
    const prefix = route.model.includes('/') ? route.model.slice(0, route.model.indexOf('/')) : undefined;
    return account !== undefined && (prefix === account || prefix === undefined && route.account === account) && (route.account === undefined || route.account === account);
  }
  return card.provider === (route.provider === 'deepseek-official' ? 'deepseek' : route.provider);
}


import { createHash } from 'node:crypto';
import { validateProviderAccess } from './provider-access.js';
import { quotaConfiguration, type NativeQuotaBindings } from './quota-configuration.js';
import { sanitizeQuotaResult } from './quota-service.js';
import type { AmountUnit, ProviderAccessModel, QuotaAccountReadings, QuotaCardView, QuotaCardsResponse, QuotaMetricView, QuotaPreferenceV1, QuotaReadResult, QuotaSnapshot } from './quota-types.js';
const unitKey = (unit: AmountUnit | { unit: 'percent' }): string => unit.unit === 'money' ? `money:${unit.currency}` : unit.unit === 'points' ? `points:${unit.label}` : unit.unit;
/** This projection never spreads an upstream object. Service has already sanitized each metric. */
export function projectQuotaCards(model: ProviderAccessModel, results: ReadonlyMap<string, QuotaReadResult>, selectedModel?: string, now?: number, nativeBindings?: NativeQuotaBindings): (QuotaCardView & { sourceId: string; configured: boolean })[] {
  const sourcesById = new Map(model.sources.map(s => [s.id, s]));
  const connectorsById = new Map(model.connectors.map(c => [c.id, c]));
  const bindingsByConnector = new Map<string, ProviderAccessModel['bindings']>();
  for (const b of model.bindings) {
    const list = bindingsByConnector.get(b.connectorId);
    if (list) list.push(b);
    else bindingsByConnector.set(b.connectorId, [b]);
  }
  const prefsByBinding = new Map<string, QuotaPreferenceV1[]>();
  for (const p of parseStandardPreferences(model.preferences, model)) {
    const list = prefsByBinding.get(p.bindingId);
    if (list) list.push(p);
    else prefsByBinding.set(p.bindingId, [p]);
  }
  const sanitizedByConnector = new Map<string, QuotaReadResult>();
  const readSanitized = (connectorId: string): QuotaReadResult | undefined => {
    if (sanitizedByConnector.has(connectorId)) return sanitizedByConnector.get(connectorId);
    const rawResult = results.get(connectorId), connector = connectorsById.get(connectorId);
    if (!rawResult || !connector) return undefined;
    if (rawResult.checkedAt === 0 && !rawResult.snapshots.length && !rawResult.failures.length && !rawResult.unbounded?.length) {
      return undefined;
    }
    const sanitized = sanitizeQuotaResult(rawResult, connector, bindingsByConnector.get(connectorId) ?? [], rawResult.checkedAt);
    sanitizedByConnector.set(connectorId, sanitized);
    return sanitized;
  };
  return model.bindings.map(binding => {
    const source = sourcesById.get(binding.sourceId)!;
    const connection = source.inference.find(c => binding.connectionIds.includes(c.connectionId));
    const accountId = 'accountId' in binding.scope ? binding.scope.accountId : undefined;
    const account = source.accounts.find(a => a.id === accountId);
    const prefs = prefsByBinding.get(binding.id) ?? [];
    const preference = prefs.find(p => !p.metricId) ?? prefs[0];
    const connector = connectorsById.get(binding.connectorId);
    const result = readSanitized(binding.connectorId);
    const metrics: QuotaMetricView[] = (result?.snapshots ?? []).filter(s => s.bindingId === binding.id).map(s => {
      const { scope: _scope, evidenceRef: _evidence, ...safe } = s;
      const sample = s.updatedAt ?? s.fetchedAt;
      const end = Math.min(s.resetAt ?? Infinity, s.window?.endAt ?? Infinity, s.kind === 'balance' ? s.expiresAt ?? Infinity : Infinity);
      const freshUntil = Math.min(s.updatedAt === null ? 0 : sample + (connector?.refresh.freshForMs ?? 0), end);
      const staleUntil = Math.min(sample + (connector?.refresh.maxStaleMs ?? 0), end);
      return { ...safe, scope: { kind: s.scope.kind }, freshUntil, staleUntil, stale: s.stale || now !== undefined && now >= freshUntil };
    }).filter(metric => now === undefined || now < (metric.staleUntil ?? Infinity));
    const wireModel = binding.routeAccount && selectedModel?.startsWith(`${binding.routeAccount}/`) ? selectedModel.slice(binding.routeAccount.length + 1) : selectedModel;
    const applicable = metrics.filter(m => !m.stale && (!wireModel || !m.modelIds?.length || m.modelIds.includes(wireModel)));
    const primary = [...applicable.filter((m): m is QuotaMetricView & {kind:'ratio';remainingPercent:number} => m.kind === 'ratio')].sort((a, b) => a.remainingPercent - b.remainingPercent)[0] ?? applicable[0];
    const failures = (result?.failures ?? []).filter(f => !f.bindingId || f.bindingId === binding.id)
      .map(({ reason, metricId }) => metricId === undefined ? { reason } : { reason, metricId });
    const failure = failures[0]?.reason;
    const readings: QuotaAccountReadings = {
      ...(accountId === undefined ? {} : { accountId }), scope: binding.scope.kind,
      billingKind: ['cpa', 'codex-pool-snapshot', 'official-openai-codex', 'official-anthropic', 'legacy-cpa-file'].includes(connector?.parser.id ?? '')
        ? 'subscription' : 'unknown',
      windows: [], balances: [], failures,
    };
    for (const m of metrics) {
      if (m.kind === 'balance') {
        readings.balances.push({ id: m.id, remaining: m.remaining, unit: m.denomination, stale: m.stale,
          ...(m.expiresAt === undefined ? {} : { expiresAt: m.expiresAt }) });
        continue;
      }
      if (m.kind !== 'ratio' && !m.window) continue;
      const start = m.window?.startAt, end = m.window?.endAt;
      readings.windows.push({ id: m.window?.id ?? m.metricId, label: m.window?.label ?? m.metricId,
        ...(m.kind === 'ratio' ? m.usedPercent === undefined ? {} : { percent: m.usedPercent } : { used: m.used }),
        ...(m.resetAt === undefined ? {} : { resetAt: m.resetAt }),
        ...(start !== undefined && end !== undefined && end > start ? { durationSeconds: (end - start) / 1000 } : {}),
        ...(m.modelIds ? { modelIds: m.modelIds } : {}), state: m.stale ? 'stale' : 'ready', unit: m.denomination });
    }
    const unbounded = (result?.unbounded ?? []).flatMap(u => {
      if (u.bindingId !== binding.id) return [];
      const sampleAt = u.updatedAt ?? result!.checkedAt, end = u.expiresAt ?? Infinity;
      const freshUntil = Math.min(u.updatedAt === null ? 0 : sampleAt + (connector?.refresh.freshForMs ?? 0), end);
      const staleUntil = Math.min(sampleAt + (connector?.refresh.maxStaleMs ?? 0), end);
      if (now !== undefined && now >= staleUntil) return [];
      return [{ metricId: u.metricId, scopeKind: u.scope.kind, updatedAt: u.updatedAt, stale: u.stale || (now !== undefined && now >= freshUntil), freshUntil, staleUntil }];
    });
    const thresholdRule = prefs.find(p => p.metricId && p.metricId === primary?.metricId && (!p.threshold || !('windowId' in p.threshold) || !p.threshold.windowId || p.threshold.windowId === primary?.window?.id)) ?? preference;
    const hasCheckedAt = result !== undefined && (result.checkedAt > 0 || metrics.length > 0 || unbounded.length > 0 || failures.length > 0);
    return { id: preference?.legacyCardId ?? (source.legacyRefs?.accountIds.includes(accountId ?? '') ? accountId : undefined) ?? binding.id, bindingId: binding.id, sourceId: source.id, ...(accountId === undefined ? {} : { accountId }),
      ...quotaConfiguration(model, source, binding, nativeBindings), provider: connection?.provider ?? '', sourceName: source.name, name: preference?.name ?? account?.name ?? source.name,
      ...(binding.routeAccount ? { routeAccount: binding.routeAccount } : {}), ...(binding.pairing ? { pairing: binding.pairing } : {}),
      hidden: preference?.hidden === true, notificationsEnabled: prefs.some(p => p.notificationsEnabled === true) && binding.pairing !== 'pending',
      ...(thresholdRule?.threshold ? { threshold: structuredClone(thresholdRule.threshold) } : {}),
      state: !connector?.enabled || !source.enabled ? 'not-configured' : metrics.length || unbounded.length ? !failure && !metrics.some(m => m.stale) && !unbounded.some(m => m.stale) ? 'ready' : 'partial' : 'unavailable',
      ...(failure ? { failure } : {}), ...(hasCheckedAt ? { checkedAt: result.checkedAt } : {}), ...(primary ? { primaryMetricId: primary.metricId } : {}), metrics, readings, unbounded };
  });
}
/** Summarize successful sample times; an unsuccessful check does not advance them. */
export function quotaSnapshotMetadata(cards: readonly QuotaCardView[]) {
  let snapshotUpdatedAt: number | null = null, hasStale = false;
  for (const card of cards) {
    if (card.hidden || card.configured === false) continue;
    for (const value of [...card.metrics, ...card.unbounded]) {
      if (value.updatedAt !== null && value.updatedAt > (snapshotUpdatedAt ?? 0)) snapshotUpdatedAt = value.updatedAt;
      hasStale ||= value.stale;
    }
  }
  return { snapshotUpdatedAt, snapshotStale: snapshotUpdatedAt === null || hasStale };
}

/** Quota reads are local snapshots; a manual request only schedules work for the requested card. */
export function createQuotaCardsReader(options: {
  cards(now: number): QuotaCardView[];
  preferences(): { revision: number; preferences: unknown };
  revision(): number;
  refresh(card?: QuotaCardView): void;
  isRefreshing(): boolean;
  now?(): number;
}) {
  return async (payload: unknown, manual: boolean, signal: AbortSignal): Promise<QuotaCardsResponse & { refreshing: boolean }> => {
    signal.throwIfAborted();
    if (payload !== undefined && payload !== null && (!object(payload) || Object.keys(payload).some(k => k !== 'cardId') || payload.cardId !== undefined && typeof payload.cardId !== 'string')) throw new QuotaCardsError('quotaCardsInvalid');
    const cardId = object(payload) && typeof payload.cardId === 'string' ? payload.cardId : undefined;
    const now = (options.now ?? Date.now)();
    const cards = options.cards(now);
    const card = cardId === undefined ? undefined : cards.find(c => c.id === cardId);
    if (cardId !== undefined && !card) throw new QuotaCardsError('quotaCardsInvalid');
    if (manual) options.refresh(card);
    return { ...options.preferences(), cards, ...quotaSnapshotMetadata(cards), quotaRevision: options.revision(), now, refreshing: options.isRefreshing() };
  };
}
export function legacyQuotaResults(model: ProviderAccessModel, cards: readonly QuotaCard[]): Map<string, QuotaReadResult> {
  const results = new Map<string, QuotaReadResult>();
  for (const binding of model.bindings) {
    const accountId = 'accountId' in binding.scope ? binding.scope.accountId : undefined;
    const card = cards.find(c => c.id === accountId || c.id === binding.id), snapshots: QuotaSnapshot[] = [];
    const base = { connectorId: binding.connectorId, bindingId: binding.id, scope: binding.scope, updatedAt: card?.checkedAt ?? null, fetchedAt: card?.checkedAt ?? 0, stale: card?.stale !== false, provenance: 'reported' as const };
    for (const window of card?.windows ?? []) snapshots.push({ ...base, id: `${binding.id}:${window.label}`, metricId: `legacy:${window.label}`, sourceKind: 'upstream-subscription', kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: window.remainingPercent, window: { id: window.label, label: window.label }, ...(window.modelIds?.length ? { modelIds: [...window.modelIds] } : {}), ...(window.resetsAt === undefined ? {} : { resetAt: window.resetsAt }) });
    if (card?.balance) snapshots.push({ ...base, id: `${binding.id}:balance`, metricId: 'legacy:balance', sourceKind: 'gateway-budget', kind: 'balance', denomination: { unit: 'money', currency: card.balance.currency }, remaining: card.balance.value });
    const group = results.get(binding.connectorId) ?? { state: 'unavailable', snapshots: [], checkedAt: 0, failures: [] };
    group.snapshots.push(...snapshots);
    if (card?.failure || !snapshots.length && card?.checkedAt !== undefined) group.failures.push({ bindingId: binding.id, reason: card?.failure ?? 'not-reported' });
    group.state = group.snapshots.length ? group.failures.length ? 'partial' : 'ready' : 'unavailable';
    group.checkedAt = Math.max(group.checkedAt, card?.checkedAt ?? 0);
    results.set(binding.connectorId, group);
  }
  return results;
}
/** All model tool fields are explicit. No ids, endpoints, external identity, refs or raw errors. */
export function standardQuotaToolCards(cards: readonly QuotaCardView[]) {
  return cards.filter(c => !c.hidden).map(c => ({ name: c.name, state: c.state, ...(c.failure ? { failure: c.failure } : {}),
    threshold: c.threshold, metrics: c.metrics.map(m => ({ kind: m.kind, unit: m.denomination, scopeKind: m.scope.kind, stale: m.stale, updatedAt: m.updatedAt, ...(m.resetAt === undefined ? {} : { resetAt: m.resetAt }), ...(m.window ? { window: m.window.label } : {}),
      ...(m.kind === 'ratio' ? { remainingPercent: m.remainingPercent } : m.kind === 'balance' ? { remaining: m.remaining } : { used: m.used, coverage: m.coverage }) })),
    unbounded: c.unbounded.map(u => ({ scopeKind: u.scopeKind, stale: u.stale, updatedAt: u.updatedAt })) }));
}
export function standardQuotaNotice(card: QuotaCardView, now: number, preferences?: readonly QuotaPreferenceV1[]): { key: QuotaNoticeKey; text: string } | undefined {
  if (card.hidden || !card.notificationsEnabled || card.pairing === 'pending') return undefined;
  const rules = preferences?.length ? preferences : card.threshold ? [{ threshold: card.threshold }] : [];
  for (const rule of rules) {
    if ('notificationsEnabled' in rule && rule.notificationsEnabled === false || 'hidden' in rule && rule.hidden) continue;
    const threshold = rule.threshold; if (!threshold) continue;
    for (const metric of card.metrics) {
      if (metric.stale || metric.updatedAt === null || metric.provenance !== 'reported' || metric.resetAt !== undefined && metric.resetAt <= now || metric.window?.endAt !== undefined && metric.window.endAt <= now || 'metricId' in rule && rule.metricId && rule.metricId !== metric.metricId || 'windowId' in threshold && threshold.windowId && threshold.windowId !== metric.window?.id) continue;
      let text: string | undefined;
      if (threshold.kind === 'ratio' && metric.kind === 'ratio' && metric.remainingPercent < threshold.belowPercent) text = `剩余 ${metric.remainingPercent.toFixed(1)}%，低于设定阈值 ${threshold.belowPercent}%`;
      if (threshold.kind === 'balance' && metric.kind === 'balance' && unitKey(metric.denomination) === unitKey(threshold.denomination) && metric.remaining < threshold.below) text = `余额 ${metric.remaining} ${unitLabel(metric.denomination)}，低于设定阈值 ${threshold.below} ${unitLabel(threshold.denomination)}`;
      if (threshold.kind === 'usage' && metric.kind === 'usage' && unitKey(metric.denomination) === unitKey(threshold.denomination) && metric.used > threshold.above) text = `已使用 ${metric.used} ${unitLabel(metric.denomination)}，超过设定阈值 ${threshold.above} ${unitLabel(threshold.denomination)}`;
      if (text) return { key: { id: card.id, cycle: `${metric.metricId}:${metric.window?.id ?? 'balance'}:${metric.resetAt ?? metric.window?.endAt ?? 'no-reset'}` }, text: `额度提醒：${card.name} ${metric.window?.label ?? ''} ${text}。${metric.resetAt === undefined ? '' : `重置时间：${new Date(metric.resetAt).toISOString()}。`}` };
    }
  }
  return undefined;
}
function unitLabel(unit: AmountUnit): string { return unit.unit === 'money' ? unit.currency : unit.label ?? unit.unit; }
export function parseStandardPreferences(value: unknown, model: ProviderAccessModel): QuotaPreferenceV1[] {
  if (!Array.isArray(value) || value.length > 512) throw new QuotaCardsError('quotaCardsInvalid');
  const ids = new Set(model.bindings.map(b => b.id)), unique = new Set<string>();
  return value.map(raw => {
    if (!object(raw) || Object.keys(raw).some(k => !['bindingId', 'metricId', 'legacyCardId', 'name', 'hidden', 'notificationsEnabled', 'threshold'].includes(k)) || typeof raw.bindingId !== 'string' || !ids.has(raw.bindingId)) throw new QuotaCardsError('quotaCardsInvalid');
    if (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 128 || /[\u0000-\u001f]/.test(raw.name)) || ['hidden', 'notificationsEnabled'].some(k => raw[k] !== undefined && typeof raw[k] !== 'boolean') || ['metricId', 'legacyCardId'].some(k => raw[k] !== undefined && (typeof raw[k] !== 'string' || (raw[k] as string).length > 512))) throw new QuotaCardsError('quotaCardsInvalid');
    const threshold = raw.threshold;
    if (threshold !== undefined) {
      if (!object(threshold) || !['balance', 'ratio', 'usage'].includes(String(threshold.kind)) || Object.keys(threshold).some(k => !(threshold.kind === 'ratio' ? ['kind', 'belowPercent', 'windowId'] : threshold.kind === 'balance' ? ['kind', 'below', 'denomination'] : ['kind', 'above', 'denomination', 'windowId']).includes(k))) throw new QuotaCardsError('quotaCardsInvalid');
      const amount = threshold.kind === 'ratio' ? threshold.belowPercent : threshold.kind === 'balance' ? threshold.below : threshold.above;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || threshold.kind === 'ratio' && (amount < 0 || amount > 100) || threshold.windowId !== undefined && typeof threshold.windowId !== 'string') throw new QuotaCardsError('quotaCardsInvalid');
      if (threshold.kind !== 'ratio') {
        const unit = threshold.denomination;
        if (!object(unit) || !['money', 'points', 'tokens', 'requests'].includes(String(unit.unit)) || Object.keys(unit).some(k => !['unit', 'currency', 'label'].includes(k)) || unit.unit === 'money' && (typeof unit.currency !== 'string' || !/^[A-Z]{3}$/.test(unit.currency)) || unit.unit === 'points' && (typeof unit.label !== 'string' || !unit.label || unit.label.length > 64)) throw new QuotaCardsError('quotaCardsInvalid');
      }
    }
    const key = JSON.stringify([raw.bindingId, raw.metricId ?? null, object(threshold) ? threshold.windowId ?? null : null]);
    if (unique.has(key)) throw new QuotaCardsError('quotaCardsInvalid'); unique.add(key);
    return structuredClone(raw) as unknown as QuotaPreferenceV1;
  });
}
/** One writer: first P1 save materializes the reversible legacy projection into authoritative v1. */
export function createProviderQuotaController(settings: PreferenceSettings, model: () => ProviderAccessModel, ns = 'vsp-providers') {
  const current = () => { const row = settings.describe({ redactSecrets: true }).find(s => s.ns === ns); if (!row || !object(row.value)) throw new QuotaCardsError('quotaCardsUnavailable'); return row; };
  async function save(revision: unknown, next: ProviderAccessModel) {
    const row = current(); if (revision !== row.revision) throw new QuotaCardsError('quotaCardsConflict');
    if (validateProviderAccess(next).length) throw new QuotaCardsError('quotaCardsInvalid');
    const persisted = { ...next, origin: 'configured' as const };
    try { await settings.mutate(ns, [{ op: 'set', path: ['providerAccess'], value: persisted }], row.revision); }
    catch (e) { throw new QuotaCardsError(object(e) && e.code === 'SETTINGS_CONFLICT' ? 'quotaCardsConflict' : 'quotaCardsUnavailable'); }
    const after = current();
    if (JSON.stringify((after.value as Record<string, unknown>).providerAccess) !== JSON.stringify(persisted)) throw new QuotaCardsError('quotaCardsUnavailable');
    return { revision: after.revision };
  }
  const candidate = (bindingId: string, external: string, connector: ProviderAccessModel['connectors'][number]) => createHash('sha256').update(JSON.stringify([bindingId, external, connector.id, connector.parser, connector.query.map(query => [query.method, query.url]), connector.managementCredentialRef ?? null])).digest('hex');
  return {
    readPreferences() { const value = model(); return { revision: current().revision, preferences: parseStandardPreferences(value.preferences, value) }; },
    async saveLegacy(input: unknown) {
      if (!object(input) || !Number.isSafeInteger(input.revision)) throw new QuotaCardsError('quotaCardsInvalid');
      const preferences = parseQuotaPreferences(input.preferences), next = structuredClone(model());
      for (const [id, saved] of Object.entries(preferences)) {
        const binding = next.bindings.find(b => b.id === id || 'accountId' in b.scope && b.scope.accountId === id);
        if (!binding) throw new QuotaCardsError('quotaCardsInvalid');
        let preference = next.preferences.find(p => p.bindingId === binding.id && !p.metricId);
        if (!preference) { preference = { bindingId: binding.id, legacyCardId: id, notificationsEnabled: false }; next.preferences.push(preference); }
        preference.name = saved.name; preference.hidden = saved.hidden;
        const threshold = preference.threshold;
        if (threshold?.kind === 'ratio') { if (saved.threshold > 100) throw new QuotaCardsError('quotaCardsInvalid'); threshold.belowPercent = saved.threshold; }
        if (threshold?.kind === 'balance') threshold.below = saved.threshold;
        if (threshold?.kind === 'usage') threshold.above = saved.threshold;
      }
      return { ...await save(input.revision, next), preferences };
    },
    bindings() { const value = model(); return { revision: current().revision, bindings: value.bindings.filter(b => value.connectors.find(c => c.id === b.connectorId)?.parser.id === 'cpa' || value.connectors.find(c => c.id === b.connectorId)?.parser.id === 'legacy-cpa-file').map(b => {
      const source = value.sources.find(s => s.id === b.sourceId)!; const accountId = 'accountId' in b.scope ? b.scope.accountId : undefined;
      const name = source.accounts.find(a => a.id === accountId)?.name ?? source.name;
      const connector = value.connectors.find(c => c.id === b.connectorId);
      return { id: b.id, cardId: value.preferences.find(p => p.bindingId === b.id)?.legacyCardId ?? (source.legacyRefs?.accountIds.includes(accountId ?? '') ? accountId : undefined) ?? b.id, accountName: name, routeAccount: b.routeAccount, pairing: b.pairing ?? 'pending', candidates: b.externalAccountRef && connector ? [{ id: candidate(b.id, b.externalAccountRef, connector), name }] : [] };
    }) }; },
    async savePreferences(input: unknown) {
      if (!object(input) || Object.keys(input).some(k => !['revision', 'preferences'].includes(k)) || !Number.isSafeInteger(input.revision)) throw new QuotaCardsError('quotaCardsInvalid');
      const next = structuredClone(model()); next.preferences = parseStandardPreferences(input.preferences, next);
      return save(input.revision, next);
    },
    async saveBinding(input: unknown) {
      if (!object(input) || Object.keys(input).some(k => !['revision', 'bindingId', 'candidateId', 'routeAccount'].includes(k)) || !Number.isSafeInteger(input.revision) || typeof input.bindingId !== 'string' || typeof input.routeAccount !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.routeAccount)) throw new QuotaCardsError('quotaCardsInvalid');
      const next = structuredClone(model()), binding = next.bindings.find(b => b.id === input.bindingId);
      const connector = next.connectors.find(c => c.id === binding?.connectorId);
      if (!binding || !connector || !['cpa', 'legacy-cpa-file'].includes(connector.parser.id) || next.bindings.some(b => b.id !== binding.id && b.routeAccount === input.routeAccount)) throw new QuotaCardsError('quotaCardsInvalid');
      if ((connector.parser.id === 'cpa' && binding.externalAccountRef || input.candidateId !== undefined) && (!binding.externalAccountRef || input.candidateId !== candidate(binding.id, binding.externalAccountRef, connector))) throw new QuotaCardsError('quotaCardsInvalid');
      const complete = !!binding.externalAccountRef || connector.parser.id === 'legacy-cpa-file' && !!connector.parserOptions?.credentialFile;
      if (complete) { binding.routeAccount = input.routeAccount; binding.pairing = 'paired'; }
      else { delete binding.routeAccount; binding.pairing = 'pending'; }
      return { ...await save(input.revision, next), pairing: binding.pairing };
    },
  };
}
