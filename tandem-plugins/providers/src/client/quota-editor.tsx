import React, { useEffect, useState } from 'react';
import type { QuotaCardView, QuotaPreferenceV1 } from '../quota-types.js';
import type { QuotaRpc } from './quota-store.js';
import { getQuotaStore } from './quota-store.js';
import { thresholdMatches, unitLabel, validMetric, type QuotaText } from './quota-presentation.js';
import css from './console.module.css';
export interface PreferencesView { revision: number; preferences: QuotaPreferenceV1[] }
export async function readQuotaPreferences(rpc: QuotaRpc): Promise<PreferencesView> { const result = await rpc.call('/api', 'vsp-providers.quotaPreferences', {}); if (!result.ok) throw new Error(); return result.value as PreferencesView; }
export async function saveQuotaPreferences(rpc: QuotaRpc, view: PreferencesView): Promise<boolean> { return (await rpc.call('/api', 'vsp-providers.saveQuotaPreferences', view)).ok; }
export function QuotaEditor({ rpc, card, t, onClose }: { rpc: QuotaRpc; card: QuotaCardView; t: QuotaText; onClose(): void }) {
  const [view, setView] = useState<PreferencesView>(), [name, setName] = useState(card.name), [notifications, setNotifications] = useState(card.notificationsEnabled), [selected, setSelected] = useState(''), [amount, setAmount] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const metrics = card.metrics.filter(validMetric), metric = metrics.find(item => item.id === selected);
  const bindingId = card.bindingId ?? metric?.bindingId ?? card.metrics[0]?.bindingId ?? view?.preferences.find(item => item.legacyCardId === card.id)?.bindingId;
  useEffect(() => { let active = true; void readQuotaPreferences(rpc).then(next => { if (active) setView(next); }, () => { if (active) setError(t('requestFailed')); }); return () => { active = false; }; }, [rpc]);
  function choose(id: string) {
    setSelected(id); const item = metrics.find(value => value.id === id);
    const threshold = view?.preferences.find(value => item && value.bindingId === item.bindingId && value.metricId === item.metricId && thresholdMatches(item, value.threshold))?.threshold ?? (item && thresholdMatches(item, card.threshold) ? card.threshold : undefined);
    setAmount(threshold ? String(threshold.kind === 'ratio' ? threshold.belowPercent : threshold.kind === 'balance' ? threshold.below : threshold.above) : '');
  }
  async function save() {
    if (!view || busy) return;
    if (!bindingId) { setError(t('saveFailed')); return; }
    setBusy(true); setError('');
    try {
      // Keep every non-edited metric/window preference; never reconstruct them from a primary card threshold.
      let preferences = view.preferences.map(value => value.legacyCardId === card.id || bindingId && value.bindingId === bindingId ? { ...value, name: name.trim(), notificationsEnabled: notifications } : value);
      const threshold: QuotaPreferenceV1['threshold'] = !metric || amount === '' ? undefined : metric.kind === 'ratio' ? { kind: 'ratio', belowPercent: Number(amount), ...(metric.window ? { windowId: metric.window.id } : {}) } : metric.kind === 'balance' ? { kind: 'balance', below: Number(amount), denomination: metric.denomination } : { kind: 'usage', above: Number(amount), denomination: metric.denomination, ...(metric.window ? { windowId: metric.window.id } : {}) };
      if (metric) {
        const index = preferences.findIndex(value => value.bindingId === metric.bindingId && value.metricId === metric.metricId && (!value.threshold || thresholdMatches(metric, value.threshold)));
        const edited = { ...(index < 0 ? {} : preferences[index]), bindingId: metric.bindingId, metricId: metric.metricId, legacyCardId: card.id, name: name.trim(), notificationsEnabled: notifications, threshold };
        if (index < 0) preferences.push(edited); else preferences[index] = edited;
      } else if (!preferences.some(value => value.legacyCardId === card.id)) preferences.push({ bindingId, legacyCardId: card.id, name: name.trim(), notificationsEnabled: notifications });
      if (!await saveQuotaPreferences(rpc, { revision: view.revision, preferences })) { setError(t('quotaConflict')); return; }
      await getQuotaStore(rpc).read(); onClose();
    } catch { setError(t('saveFailed')); } finally { setBusy(false); }
  }
  const invalidAmount = amount !== '' && (!Number.isFinite(Number(amount)) || metric?.kind === 'ratio' && (Number(amount) < 0 || Number(amount) > 100));
  return <form className={css.quotaEditing} onSubmit={event => { event.preventDefault(); void save(); }}>
    {error && <p role="alert">{error}</p>}
    <label className={css.qField}>{t('quotaName')}<input className={css.input} value={name} onChange={event => setName(event.target.value)} /></label>
    <label className={css.qField}>{t('quotaThresholdMetric')}<select className={css.input} value={selected} onChange={event => choose(event.target.value)}><option value="">{t('quotaCardOnly')}</option>{metrics.map(item => <option key={item.id} value={item.id}>{item.window?.label ?? item.metricId} · {item.kind === 'ratio' ? '%' : unitLabel(item.denomination)} · {t(`quotaScope_${item.scope.kind}`)}</option>)}</select></label>
    {metric && <label className={css.qField}>{t(metric.kind === 'usage' ? 'quotaThresholdAbove' : 'quotaThresholdBelow')} ({metric.kind === 'ratio' ? '%' : unitLabel(metric.denomination)})<input className={css.input} type="number" placeholder={t('quotaNoThreshold')} step="any" min={metric.kind === 'ratio' ? 0 : undefined} max={metric.kind === 'ratio' ? 100 : undefined} value={amount} onChange={event => setAmount(event.target.value)} /></label>}
    <label><input type="checkbox" checked={notifications} disabled={card.pairing === 'pending'} onChange={event => setNotifications(event.target.checked)} />{t('quotaNotifications')}</label>
    <div className={css.qActions}><button type="button" className="vsp-button" onClick={onClose}>{t('cancel')}</button><button className="vsp-button vsp-primary" disabled={!view || busy || !name.trim() || invalidAmount}>{t('save')}</button></div>
  </form>;
}
