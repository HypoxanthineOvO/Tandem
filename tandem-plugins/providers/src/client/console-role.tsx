import { modelDisplayName, providerDisplayName } from '../model-display-name.js';
import { routeTransition, selectRoleFallback } from '../route-model-identity.js';
import React, { useEffect, useRef, useState } from 'react';
import { consoleFallbacks, externalOptionDisabled } from './console-policy.js';
import type { ExpertRole } from '../role-identity.js';
import type { DelegationView, Route } from '../delegation.js';
import type { WorkbenchKey } from './workbench-locales.js';
import css from './console.module.css';
type Translate = (key: WorkbenchKey) => string;

/** A role edit is staged locally and saved with the console revision. */
export function ConsoleRoleEditor({ role, label, description, route, view, t, onCancel, onApply }: {
  role: ExpertRole; label: string; description: string; route: Route; view: DelegationView; t: Translate; onCancel(): void; onApply(route: Route): void;
}) {
  const [draft, setDraft] = useState(() => structuredClone(route));
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const primary = view.models.find(model => model.provider === draft.provider && model.model === draft.model);
  const choice = (fallback: boolean) => <select className={css.input} aria-label={t(fallback ? 'fallback' : 'primaryModel')} value={fallback ? draft.fallback ? `${draft.fallback.provider}\0${draft.fallback.model}` : '' : `${draft.provider}\0${draft.model}`} onChange={event => {
    const model = view.models.find(model => `${model.provider}\0${model.model}` === event.target.value);
    if (fallback) setDraft(current => selectRoleFallback(current, model ?? null));
    else if (model) setDraft(current => ({ ...current, provider: model.provider, model: model.model, effort: model.efforts.includes(current.effort ?? '') ? current.effort : null, ...(model.execution === 'external' ? { fallback: null, onUnavailable: 'stop' as const } : {}) }));
  }}>
    {fallback && <option value="">{t('noRoleFallback')}</option>}
    {view.models.map(model => <option key={`${model.provider}/${model.model}`} value={`${model.provider}\0${model.model}`} disabled={externalOptionDisabled(model, role, fallback) || fallback && model.provider === draft.provider && model.model === draft.model}>{modelDisplayName(model.model, model)} · {providerDisplayName(model.provider)}{fallback ? ` · ${routeTransition(draft, model) === 'same-model-channel' ? '同型号渠道 / Same model' : '更换模型 / Model substitution'}` : ''}</option>)}
  </select>;
  const unavailable = draft.onUnavailable ?? (consoleFallbacks(draft, role, view.fallbackPolicy).length ? 'fallback' : 'stop');
  return <dialog ref={dialog} className={css.editor} aria-label={`${t('editRole')} · ${label}`} onCancel={event => { event.preventDefault(); onCancel(); }}>
    <header><h2>{t('editRole')} · {label}</h2><p>{description}</p></header>
    <div className={css.formRow}><label className={css.formLabel}>{t('primaryModel')}</label><div className={css.formControl}>{choice(false)}</div></div>
    {primary?.execution === 'external' && <p className={css.formHint}>{t('externalACP')}</p>}
    <div className={css.formRow}><span className={css.formLabel}>{t('effort')}</span><div className={css.effortRow} role="radiogroup" aria-label={t('effort')}>
      {[null, ...(primary?.efforts ?? [])].map(effort => <button key={effort ?? 'default'} type="button" role="radio" aria-checked={draft.effort === effort} className={`${css.effortChip} ${draft.effort === effort ? css.effortChipOn : ''}`} onClick={() => setDraft(current => ({ ...current, effort }))}>{effort ?? t('modelDefault')}</button>)}
    </div></div>
    <div className={css.formRow}><span className={css.formLabel}>{t('onUnavailable')}</span><div className={css.effortRow} role="radiogroup" aria-label={t('onUnavailable')}>
      {(['fallback', 'stop'] as const).map(value => <button key={value} type="button" disabled={primary?.execution === 'external' && value === 'fallback'} role="radio" aria-checked={unavailable === value} className={`${css.effortChip} ${unavailable === value ? css.effortChipOn : ''}`} onClick={() => setDraft(current => ({ ...current, onUnavailable: value }))}>{t(value === 'stop' ? 'stopAndWait' : 'useFallback')}</button>)}
    </div></div>
    <div className={`${css.formRow} ${unavailable === 'stop' ? css.formDisabled : ''}`}><label className={css.formLabel}>{t('fallback')}</label><div className={css.formControl}>{choice(true)}<span className={css.formHint}>{t('fallbackEffort')}</span>{draft.fallback && draft.onUnavailable !== 'fallback' && <span className={css.formHint}>旧配置未启用 / Saved target is inactive</span>}</div></div>
    <footer className={css.qActions}><button type="button" className="vsp-button" onClick={onCancel}>{t('cancel')}</button><button type="button" className="vsp-button vsp-primary" disabled={JSON.stringify(draft) === JSON.stringify(route) || draft.onUnavailable === 'fallback' && !draft.fallback} onClick={() => onApply(draft)}>{t('stageChanges')}</button></footer>
  </dialog>;
}
