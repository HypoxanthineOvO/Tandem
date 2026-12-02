import type { AmountUnit, QuotaCardView, QuotaMetricView, QuotaPreferenceV1, QueryFailure } from '../quota-types.js';
export type QuotaText = (key: string) => string;
export function unitLabel(unit: AmountUnit): string { return unit.unit === 'money' ? unit.currency : unit.unit === 'points' ? unit.label : unit.label ?? unit.unit; }
export function sameUnit(a: AmountUnit, b: AmountUnit): boolean { return a.unit === b.unit && unitLabel(a) === unitLabel(b); }
export function formatAmount(value: number, unit: AmountUnit): string {
  if (unit.unit === 'money' && /^[A-Z]{3}$/.test(unit.currency)) {
    try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: unit.currency }).format(value); } catch { /* Preserve the reported denomination even if Intl does not know it. */ }
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(value)} ${unitLabel(unit)}`;
}
export function time(at: number): string { return new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
export function validMetric(metric: QuotaMetricView): boolean {
  return metric.kind === 'ratio' ? Number.isFinite(metric.remainingPercent) && metric.remainingPercent >= 0 && metric.remainingPercent <= 100 : Number.isFinite(metric.kind === 'balance' ? metric.remaining : metric.used);
}
export function thresholdMatches(metric: QuotaMetricView, threshold: QuotaPreferenceV1['threshold']): boolean {
  if (!threshold || metric.kind !== threshold.kind) return false;
  if (threshold.kind === 'ratio') return metric.kind === 'ratio' && (threshold.windowId === undefined || threshold.windowId === metric.window?.id);
  return metric.kind !== 'ratio' && sameUnit(metric.denomination, threshold.denomination) && (threshold.kind !== 'usage' || threshold.windowId === undefined || threshold.windowId === metric.window?.id);
}
export function thresholdCrossed(metric: QuotaMetricView, card: QuotaCardView): boolean {
  if (metric.stale || metric.updatedAt === null || card.pairing === 'pending' || !card.notificationsEnabled || !validMetric(metric) || !thresholdMatches(metric, card.threshold)) return false;
  const threshold = card.threshold!;
  return threshold.kind === 'ratio' && metric.kind === 'ratio' ? metric.remainingPercent < threshold.belowPercent : threshold.kind === 'balance' && metric.kind === 'balance' ? metric.remaining < threshold.below : threshold.kind === 'usage' && metric.kind === 'usage' ? metric.used > threshold.above : false;
}
export function metricStatus(metric: QuotaMetricView, t: QuotaText): string {
  if (metric.updatedAt === null) return t('quotaSampleUnknown');
  if (metric.staleReason === 'refresh-failed') return `${t('quotaUpdateFailed')} · ${time(metric.updatedAt)}`;
  if (metric.stale) return `${t('quotaStale')} · ${time(metric.updatedAt)}`;
  return `${t('quotaSampled')} ${time(metric.updatedAt)}`;
}
export function scopeLabel(metric: QuotaMetricView, t: QuotaText): string {
  const owner = metric.sourceKind === 'upstream-subscription' ? 'quotaSubscription' : metric.sourceKind === 'spend' ? 'quotaSpend' : metric.budgetOwner === 'official' ? 'quotaOfficialBalance' : 'quotaBudget';
  return `${t(owner)} · ${t(`quotaScope_${metric.scope.kind}`)}`;
}
export const failureKey: Record<QueryFailure, string> = { 'not-configured': 'quotaNotConfigured', unsupported: 'quotaUnsupported', 'auth-required': 'quotaAuthRequired', forbidden: 'quotaForbidden', 'rate-limited': 'quotaRateLimited', network: 'quotaNetwork', timeout: 'quotaTimeout', 'schema-mismatch': 'quotaSchemaMismatch', 'account-unmatched': 'quotaUnmatched', 'not-reported': 'quotaNotReported' };
