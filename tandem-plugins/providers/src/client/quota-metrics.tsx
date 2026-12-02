import React from 'react';
import type { QuotaCardView, QuotaMetricView } from '../quota-types.js';
import { formatAmount, metricStatus, scopeLabel, thresholdCrossed, time, type QuotaText } from './quota-presentation.js';
import css from './console.module.css';
type Metric<K extends QuotaMetricView['kind']> = Extract<QuotaMetricView, { kind: K }>;
type Props<K extends QuotaMetricView['kind']> = { metric: Metric<K>; card: QuotaCardView; t: QuotaText };
function Status({ metric, t }: { metric: QuotaMetricView; t: QuotaText }) { return <><div className={css.quotaSource}>{scopeLabel(metric, t)}{metric.provenance === 'estimated' ? ` · ${t('quotaEstimated')}` : ''}</div><div className={css.quotaSource}>{metricStatus(metric, t)}</div></>; }
export function BalanceQuota({ metric, card, t }: Props<'balance'>) {
  return <div data-quota-kind="balance"><Status metric={metric} t={t} /><div className={css.quotaAmount}><span data-quota-value className={`${css.quotaBig} ${metric.stale ? css.quotaStale : ''} ${thresholdCrossed(metric, card) ? css.quotaLow : ''}`}>{formatAmount(metric.remaining, metric.denomination)}</span><span className={css.quotaUnit}>{t('quotaBalance')}</span></div><dl className={css.quotaMeta}>
    {metric.expiresAt !== undefined && <><dt>{t('quotaExpires')}</dt><dd>{time(metric.expiresAt)}</dd></>}
    {metric.group && <><dt>{t('quotaGroup')}</dt><dd>{metric.group.name ?? metric.group.id}</dd></>}
    {metric.multiplier && <><dt>{t('quotaMultiplier')}</dt><dd>{metric.multiplier.value}× · {t(`quotaApplies_${metric.multiplier.appliesTo}`)}{metric.multiplier.modelId ? ` · ${metric.multiplier.modelId}` : ''} · {metric.multiplier.basis}</dd></>}
    {metric.equivalent && <><dt>{t('quotaEquivalent')}</dt><dd>{formatAmount(metric.equivalent.value, metric.denomination)} · {metric.equivalent.basis}</dd></>}
  </dl></div>;
}
export function RatioQuota({ metric, card, t }: Props<'ratio'>) {
  return <div data-quota-kind="ratio"><Status metric={metric} t={t} /><div className={css.quotaAmount}><span data-quota-value className={`${css.quotaBig} ${metric.stale ? css.quotaStale : ''} ${thresholdCrossed(metric, card) ? css.quotaLow : ''}`}>{new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(metric.remainingPercent)}%</span><span className={css.quotaUnit}>{metric.window?.label} {t('quotaRemaining')}</span></div><div className={css.quotaSource}>{metric.resetAt === undefined ? t('quotaResetMissing') : `${t('quotaReset')} ${time(metric.resetAt)}`}</div></div>;
}
export function UsageQuota({ metric, card, t }: Props<'usage'>) {
  return <div data-quota-kind="usage"><Status metric={metric} t={t} /><div className={css.quotaAmount}><span data-quota-value className={`${css.quotaBig} ${metric.stale ? css.quotaStale : ''} ${thresholdCrossed(metric, card) ? css.quotaLow : ''}`}>{formatAmount(metric.used, metric.denomination)}</span><span className={css.quotaUnit}>{metric.window?.label} {t('quotaUsed')}</span></div><div className={css.quotaSource}>{t(`quotaCoverage_${metric.coverage}`)}{metric.window?.startAt !== undefined ? ` · ${time(metric.window.startAt)}` : ''}{metric.window?.endAt !== undefined ? ` – ${time(metric.window.endAt)}` : ''}</div></div>;
}
