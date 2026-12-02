import React, { useState } from 'react';
import type { QuotaCardView } from '../quota-types.js';
import { providerDisplayName } from '../model-display-name.js';
import { BalanceQuota, RatioQuota, UsageQuota } from './quota-metrics.js';
import { failureKey, formatAmount, validMetric, type QuotaText } from './quota-presentation.js';
import { QuotaEditor, readQuotaPreferences, saveQuotaPreferences } from './quota-editor.js';
import { QuotaBindingForm } from './quota-binding.js';
import { useQuotaStore } from './use-quota-store.js';
import type { QuotaRpc } from './quota-store.js';
import type { WorkbenchKey } from './workbench-locales.js';
import css from './console.module.css';
export function QuotaReadings({ card, t }: { card: QuotaCardView; t: QuotaText }) {
  const metrics = card.metrics.filter(validMetric);
  return <>
    {card.pairing === 'pending' && <div className={css.quotaSource}>{t('quotaPairRequired')}</div>}
    {!metrics.length && !card.unbounded.length && <div className={css.quotaUnknown}>{t(card.state === 'not-configured' ? 'quotaNotConfigured' : 'quotaUnavailable')}</div>}
    {metrics.map(metric => metric.kind === 'balance' ? <BalanceQuota key={metric.id} metric={metric} card={card} t={t} /> : metric.kind === 'ratio' ? <RatioQuota key={metric.id} metric={metric} card={card} t={t} /> : <UsageQuota key={metric.id} metric={metric} card={card} t={t} />)}
    {card.unbounded.map(item => <div key={`${item.scopeKind}:${item.metricId}`} className={css.quotaUnknown}>{t('quotaUnbounded')}<span>{t(`quotaScope_${item.scopeKind}`)}{item.updatedAt === null ? ` · ${t('quotaSampleUnknown')}` : item.stale ? ` · ${t('quotaStale')}` : ''}</span></div>)}
    {card.threshold && <div className={css.quotaSource}>{t('quotaThreshold')} · {t(card.threshold.kind === 'usage' ? 'quotaThresholdAbove' : 'quotaThresholdBelow')} {card.threshold.kind === 'ratio' ? `${card.threshold.belowPercent}%` : formatAmount(card.threshold.kind === 'balance' ? card.threshold.below : card.threshold.above, card.threshold.denomination)}{'windowId' in card.threshold && card.threshold.windowId ? ` · ${card.threshold.windowId}` : ''}</div>}
    {card.failure && <details className={css.quotaSource}><summary>{t(failureKey[card.failure])}</summary>{t(card.state === 'not-configured' ? 'quotaNotConfigured' : 'quotaUnavailable')}</details>}
  </>;
}
/** Shared by the console and accounts page; no component owns a polling timer. */
export function ConsoleQuotas({ rpc, t: translate }: { rpc: QuotaRpc; t(key: WorkbenchKey): string }) {
  const { store, view, refreshing, error } = useQuotaStore(rpc);
  const t: QuotaText = key => translate(key as WorkbenchKey);
  const [editing, setEditing] = useState<string>(), [pairing, setPairing] = useState<string>(), [saving, setSaving] = useState(false), [saveError, setSaveError] = useState('');
  async function hide(card?: QuotaCardView) {
    if (saving) return; setSaving(true); setSaveError('');
    try {
      const current = await readQuotaPreferences(rpc);
      let found = false;
      const bindingId = card?.bindingId ?? card?.metrics[0]?.bindingId ?? current.preferences.find(item => item.legacyCardId === card?.id)?.bindingId;
      if (card && !bindingId) throw new Error();
      const preferences = current.preferences.map(item => {
        if (!card || item.legacyCardId === card.id || bindingId && item.bindingId === bindingId) { found = true; return { ...item, hidden: !!card }; }
        return item;
      });
      if (card && !found) preferences.push({ bindingId: bindingId!, legacyCardId: card.id, hidden: true });
      if (!await saveQuotaPreferences(rpc, { revision: current.revision, preferences })) { setSaveError(t('quotaConflict')); return; }
      await store.read();
    } catch { setSaveError(t('saveFailed')); } finally { setSaving(false); }
  }
  return <section className={css.section} id="vsp-console-quotas" data-vsp-console-quotas>
    <div className={css.sectionHead}><h2>{t('quotaTitle')}</h2><button className={css.link} type="button" disabled={refreshing} onClick={() => void store.refresh()}>{t('quotaRefreshAll')}</button><button className={css.link} type="button" disabled={saving || !view} onClick={() => void hide()}>{t('restoreQuotaCards')}</button></div>
    {(error || saveError) && <p role="alert">{saveError || t('requestFailed')}</p>}
    {!view && !error && <p className={css.quotaSource}>{t('quotaLoading')}</p>}
    <div className={css.quotaGrid}>{view?.cards.filter(card => !card.hidden).map(card => <article className={css.quotaCard} key={card.id} data-vsp-quota={card.id}>
      <header className={css.quotaHead}><h3>{card.name}</h3>{!card.readOnly && <><button className={css.link} disabled={refreshing} onClick={() => void store.refresh(card.id)}>{t('quotaRefresh')}</button><button className={css.link} disabled={saving} onClick={() => setEditing(card.id)}>{t('edit')}</button><button className={css.link} disabled={saving} aria-label={`${t('deleteQuotaCard')} ${card.name}`} onClick={() => void hide(card)}>×</button></>}</header>
      <div className={css.quotaSource}>{card.sourceName || providerDisplayName(card.provider)}</div>
      {card.detail === 'agyQuotaUnknown' && <p className={css.quotaSource}>{t('agyQuotaUnknown')}</p>}
      {!card.readOnly && editing === card.id ? <QuotaEditor rpc={rpc} card={card} t={t} onClose={() => setEditing(undefined)} /> : <QuotaReadings card={card} t={t} />}
      {card.pairing === 'pending' && <button type="button" className={css.link} onClick={() => setPairing(card.id)}>{t('quotaPair')}</button>}
      {pairing === card.id && <QuotaBindingForm rpc={rpc} cardId={card.id} t={t} onClose={() => setPairing(undefined)} />}
    </article>)}</div>
  </section>;
}
