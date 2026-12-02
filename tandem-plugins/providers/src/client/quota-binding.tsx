import React, { useEffect, useState } from 'react';
import type { QuotaRpc } from './quota-store.js';
import { getQuotaStore } from './quota-store.js';
import type { QuotaText } from './quota-presentation.js';
import css from './console.module.css';
interface BindingView { id: string; cardId: string; accountName: string; routeAccount?: string; pairing?: 'paired' | 'pending'; candidates: Array<{ id: string; name: string }> }
interface BindingsView { revision: number; bindings: BindingView[] }
/** Only opaque backend candidate IDs cross this form; never external account refs. */
export function QuotaBindingForm({ rpc, cardId, t, onClose }: { rpc: QuotaRpc; cardId: string; t: QuotaText; onClose(): void }) {
  const [view, setView] = useState<BindingsView>(), [route, setRoute] = useState(''), [candidate, setCandidate] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const load = async () => { setError(''); try { const result = await rpc.call('/api', 'vsp-providers.quotaBindings', {}); if (!result.ok) throw new Error(); const next = result.value as BindingsView; setView(next); setRoute(next.bindings.find(item => item.cardId === cardId)?.routeAccount ?? ''); } catch { setError(t('quotaBindingLoadFailed')); } };
  useEffect(() => { void load(); }, [rpc, cardId]);
  const binding = view?.bindings.find(item => item.cardId === cardId);
  return <form className={css.quotaEditing} onSubmit={event => { event.preventDefault(); if (!view || !binding || busy || !route.trim()) return; setBusy(true); void rpc.call('/api', 'vsp-providers.saveQuotaBinding', { revision: view.revision, bindingId: binding.id, routeAccount: route.trim(), ...(candidate ? { candidateId: candidate } : {}) }).then(async result => { if (!result.ok) { setError(t('quotaPairFailed')); return; } await getQuotaStore(rpc).refresh(cardId); onClose(); }, () => setError(t('quotaPairFailed'))).finally(() => setBusy(false)); }}>
    {error && <p role="alert">{error}<button type="button" className={css.link} onClick={() => void load()}>{t('quotaRefresh')}</button></p>}
    <label className={css.qField}>{t('quotaRouteAccount')}<input className={css.input} value={route} onChange={event => setRoute(event.target.value)} /></label>
    {!!binding?.candidates.length && <label className={css.qField}>{t('quotaCandidate')}<select className={css.input} value={candidate} onChange={event => setCandidate(event.target.value)}><option value="">—</option>{binding.candidates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    <div className={css.qActions}><button type="button" className="vsp-button" onClick={onClose}>{t('cancel')}</button><button className="vsp-button" disabled={busy || !binding || !route.trim() || !!binding.candidates.length && !candidate}>{t('quotaPair')}</button></div>
  </form>;
}
