import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { DetailsBlock, Disclosure, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconGlobeOutlineRegular, IconLockOutlineRegular, IconSearchOutlineRegular, SegmentedControl, useOverlayLayer } from '@deepseek-ai/dsh-client-ui-primitives';
import { COMPANY_ORDER, chooseModelSource, preferredSource, searchCanonicalGroups, selectableEfforts, selectionForDraft, type CanonicalModelGroup, type ModelChoiceDraft, type ModelSelection } from './model-catalog.js';
import type { ModelChoiceDialogProps, RouteReadback } from './model-picker.js';
import { modelPickerZh, type ModelPickerText } from './model-picker-locales.js';
import { pickerChannels, pickerChannelLabel } from './model-picker-channels.js';
import { modelCompanyAssets } from './model-picker-brand-assets.js';

function CompanyMark({ company }: { company: string }) {
  const asset = modelCompanyAssets[company];
  if (!asset) return <span className="vsp-picker-brand" aria-hidden="true"><IconGlobeOutlineRegular /></span>;
  return asset.monochrome
    ? <span className="vsp-picker-brand vsp-picker-brand-mask" style={{ maskImage: `url("${asset.url}")` }} aria-hidden="true" />
    : <img className="vsp-picker-brand" src={asset.url} alt="" />;
}
function FavoriteMark({ active = false }: { active?: boolean }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z" /></svg>;
}
const sameSelection = (left: ModelSelection | null, right: ModelSelection | null) => left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort;

/** Session picker: each choice goes through the native select/read-back transaction. */
type RouteLockRow = NonNullable<RouteReadback['constraints']>['locks'][number];
/**
 * Explain why a route is not selectable, from the Host readback only (spec §2.4, G-9).
 * @returns a localized reason, or undefined when the route is selectable.
 */
function routeBlockReason(route: RouteReadback | undefined, provider: string, model: string, current: ModelSelection | null, t: (key: ModelPickerText) => string): string | undefined {
  const constraints = route?.constraints;
  if (!constraints) return undefined;
  const explained = constraints.candidates?.find(candidate => candidate.provider === provider && candidate.model === model);
  if (explained && !explained.available) {
    if (explained.reasonCode === 'route-unavailable') return t('routeUnavailable');
    return explained.lock?.axis === 'provider' ? t('lockedProvider') : t('lockedModel');
  }
  const isCurrent = current?.provider === provider && current?.model === model;
  if (isCurrent) return undefined;
  if (!constraints.canChangeModel) return t('lockedModel');
  if (!constraints.canChangeProvider && current && provider !== current.provider) return t('notSameProvider');
  return undefined;
}
function lockReasonText(lock: RouteLockRow, t: (key: ModelPickerText) => string): string {
  return lock.reasonCode === 'inherited' ? t('reasonInherited') : lock.reasonCode === 'impliedByProvider' ? t('reasonImplied') : t('reasonLocal');
}

export function InstantModelPicker({ anchorRef, groups, current, route, onConfirm, onCancel, preferences, onPreferencesChange, t = key => modelPickerZh[key], loading, error, onReload, preferencesBusy, onOpenParentSettings }: ModelChoiceDialogProps & { anchorRef?: React.RefObject<HTMLElement | null>; route?: RouteReadback; onOpenParentSettings?: (sessionId: string) => void }) {
  const [filter, setFilter] = useState('favorites');
  const [query, setQuery] = useState('');
  const [sourceMenu, setSourceMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailureState] = useState<{ text: string; details?: string; parentSessionId?: string } | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const setFailure = (text: string) => { setFailureState(text ? { text } : null); setDetailsOpen(false); };
  const [accepted, setAccepted] = useState(current);
  const selecting = useRef(false), alive = useRef(true);
  const dialog = useRef<HTMLDialogElement>(null), sourceButton = useRef<HTMLButtonElement>(null), sourceList = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  useOverlayLayer({ open: true, kind: 'modal', surface: dialog, owner: anchorRef, onClose: onCancel });
  // The source list is a child popup of the picker dialog (its owner lies inside the dialog), so it never displaces the dialog.
  useOverlayLayer({ open: sourceMenu, surface: sourceList, owner: sourceButton, onClose: () => setSourceMenu(false) });
  const prefs = preferences ?? { version: 1 as const, starred: [], sources: {}, efforts: {} };
  const companies = useMemo(() => [...new Set(groups.map(group => group.company))].sort((a, b) => {
    const rank = (name: string) => COMPANY_ORDER.includes(name) ? COMPANY_ORDER.indexOf(name) : COMPANY_ORDER.length;
    return rank(a) - rank(b) || a.localeCompare(b);
  }), [groups]);
  const matches = useMemo(() => searchCanonicalGroups(groups, query), [groups, query]);
  const rows = query.trim() ? matches : filter === 'favorites' ? matches.filter(group => prefs.starred.includes(group.id)) : filter === 'all' ? matches : matches.filter(group => group.company === filter);
  const selectedGroup = groups.find(group => group.sources.some(source => source.provider === accepted?.provider && source.model.id === accepted.model));
  const activeGroup = selectedGroup;
  const source = activeGroup?.sources.find(source => source.provider === accepted?.provider && source.model.id === accepted.model);
  const channels = activeGroup ? pickerChannels(activeGroup, prefs, accepted) : [];
  const channelLabel = (route: typeof channels[number]) => pickerChannelLabel(route, channels);
  const effortName = (id: string | undefined, name: string) => {
    const key = ({ low: 'levelLow', medium: 'levelMedium', high: 'levelHigh', xhigh: 'levelXhigh', max: 'levelMax', minimal: 'levelMinimal', off: 'levelOff', none: 'levelOff' } as Record<string, ModelPickerText>)[id ?? ''];
    return key ? t(key) : name;
  };
  const supportedLevels = source ? selectableEfforts(source).map(level => ({ ...level, name: effortName(level.id, level.name) })) : [];
  // Render committed/requested state, never a recommendation or remembered effort.
  const appliedEffort = accepted?.reasoningEffort ?? source?.model.reasoning?.defaultEffort;
  const currentLevel = supportedLevels.find(level => level.id === appliedEffort);
  const actualLabel = effortName(appliedEffort, source?.model.reasoning?.efforts.find(level => level.id === appliedEffort)?.name ?? appliedEffort ?? t('providerDefault'));
  const draft = activeGroup && source ? { model: activeGroup.id, source: source.key } : null;
  const constraints = route?.constraints ?? null;
  const routeLock = constraints?.locks.find(lock => lock.axis === 'model') ?? constraints?.locks.find(lock => lock.axis === 'provider');
  const lockBanner = !constraints || !routeLock ? undefined
    : !constraints.canChangeModel ? `${t('lockBannerModel')} · ${lockReasonText(routeLock, t)}`
      : !constraints.canChangeProvider ? `${t('lockBannerProvider')} · ${lockReasonText(routeLock, t)}` : undefined;
  const inheritedLock = routeLock?.reasonCode === 'inherited';

  useEffect(() => { setAccepted(current); }, [current?.provider, current?.model, current?.reasoningEffort]);
  useEffect(() => {
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    search.current?.focus();
    return () => { alive.current = false; element?.close(); previous?.focus(); };
  }, []);
  useEffect(() => {
    const element = dialog.current;
    const anchor = anchorRef?.current;
    if (!element || !anchor) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const width = element.offsetWidth, height = element.offsetHeight;
      element.style.margin = '0';
      element.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(rect.top - height - 8, window.innerHeight - height - 8))}px`;
    };
    position();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(element);
    window.addEventListener('resize', position);
    return () => { observer?.disconnect(); window.removeEventListener('resize', position); };
  }, [anchorRef]);
  useEffect(() => {
    if (!sourceMenu) return;
    const dismiss = (event: PointerEvent) => {
      if (!sourceList.current?.contains(event.target as Node) && !sourceButton.current?.contains(event.target as Node)) setSourceMenu(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [sourceMenu]);
  useEffect(() => { setSourceMenu(false); }, [activeGroup?.id, source?.key]);

  const apply = async (candidate: ModelChoiceDraft, explicitProvider = false) => {
    if (selecting.current) return;
    selecting.current = true; setBusy(true); setFailure(''); setSourceMenu(false);
    try {
      const selection = selectionForDraft(candidate, groups);
      if (!sameSelection(accepted, selection)) {
        // Only an explicitly chosen source-menu entry counts as an explicit provider.
        await onConfirm(explicitProvider ? { ...selection, explicitProvider: true } : selection);
        if (alive.current) setAccepted(selection);
      }
    } catch (error) {
      if (alive.current) {
        // Only localized text reaches the alert; raw Host codes stay in the copyable details (H-5).
        const details = error instanceof Error && 'details' in error && typeof error.details === 'string' ? error.details : undefined;
        const text = error instanceof Error && 'text' in error && typeof error.text === 'string' ? error.text : undefined;
        const parentSessionId = error instanceof Error && 'parentSessionId' in error && typeof error.parentSessionId === 'string' ? error.parentSessionId : undefined;
        const key = error instanceof Error ? error.message : '';
        setFailureState({
          text: text ?? (['sourceUnavailable', 'effortUnavailable', 'modelUnavailable', 'selectionSyncFailed'].includes(key) ? t(key as ModelPickerText) : t('selectionError')),
          ...(details !== undefined ? { details } : text === undefined && key ? { details: key } : {}),
          ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        });
        setDetailsOpen(false);
      }
    } finally {
      selecting.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const pickModel = (group: CanonicalModelGroup) => {
    const route = preferredSource(group, prefs, accepted);
    if (!route) { setFailure(t('sourceUnavailable')); return; }
    void apply(chooseModelSource({ model: group.id }, group, route.key, prefs, accepted));
  };
  const closeSource = () => { setSourceMenu(false); sourceButton.current?.focus(); };
  const navigate = (event: React.KeyboardEvent, buttons: HTMLButtonElement[]) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  };

  return <dialog ref={dialog} className="vsp-picker" aria-labelledby={`${id}-title`} aria-busy={busy} onCancel={event => {
    event.preventDefault(); if (sourceMenu) closeSource(); else if (!busy) onCancel();
  }} onClick={event => {
    if (event.target !== event.currentTarget || busy) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onCancel();
  }}>
    <header className="vsp-picker-header"><h2 id={`${id}-title`}>{t('models')}</h2><button type="button" className="vsp-picker-close" aria-label={t('close')} disabled={busy} onClick={onCancel}><IconCloseOutlineRegular /></button></header>
    {lockBanner && <div className="vsp-picker-lock" role="note"><IconLockOutlineRegular size={14} /><span>{lockBanner}</span>{inheritedLock && routeLock?.inheritedFromSessionId && onOpenParentSettings ? <button type="button" className="vsp-picker-lock-hint vsp-picker-link" onClick={() => onOpenParentSettings(routeLock.inheritedFromSessionId!)}>{t('editInParent')}</button> : inheritedLock && <span className="vsp-picker-lock-hint">{t('editInParent')}</span>}</div>}
    <label className="vsp-picker-search"><IconSearchOutlineRegular /><input ref={search} type="search" value={query} placeholder={t('search')} aria-label={t('search')} onChange={event => setQuery(event.target.value)} /></label>
    <div className="vsp-picker-layout">
      <nav className="vsp-picker-companies" aria-label={t('companies')}>
        <button type="button" aria-pressed={filter === 'favorites' && !query} onClick={() => { setFilter('favorites'); setQuery(''); }}><FavoriteMark /><span>{t('featured')}</span></button>
        <button type="button" aria-pressed={filter === 'all' && !query} onClick={() => { setFilter('all'); setQuery(''); }}><IconGlobeOutlineRegular /><span>{t('all')}</span></button>
        <hr />
        {companies.map(company => <button type="button" key={company} aria-pressed={filter === company && !query} onClick={() => { setFilter(company); setQuery(''); }}><CompanyMark company={company} /><span>{company === 'Other' ? t('other') : company}</span></button>)}
      </nav>
      <div className="vsp-picker-models" onKeyDown={event => navigate(event, [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-model-choice]:not(:disabled)')])}>
        {loading && <p role="status" className="vsp-picker-message">{t('loading')}</p>}
        {rows.map(group => {
          const selected = group.id === selectedGroup?.id;
          const starred = prefs.starred.includes(group.id);
          const reasons = group.sources.map(item => routeBlockReason(route, item.provider, item.model.id, accepted, t));
          const blocked = !selected && reasons.length > 0 && reasons.every(reason => reason !== undefined) ? reasons[0] : undefined;
          return <div key={`${group.company}/${group.id}`} className={`vsp-picker-row${selected ? ' is-selected' : ''}`}>
            <button type="button" data-model-choice className="vsp-picker-model" disabled={busy || loading || blocked !== undefined} title={blocked} aria-pressed={selected} aria-label={blocked ? `${group.name} · ${blocked}` : group.name} onClick={() => pickModel(group)}><CompanyMark company={group.company} /><span className="vsp-picker-name">{group.name}</span>{blocked && <span className="vsp-picker-blocked">{blocked}</span>}<span className="vsp-picker-check">{selected && <IconCheckOutlineRegular />}</span></button>
            {onPreferencesChange && <button type="button" className="vsp-picker-star" aria-label={`${t(starred ? 'unstar' : 'star')} ${group.name}`} aria-pressed={starred} disabled={preferencesBusy || busy} onClick={() => onPreferencesChange({ ...prefs, starred: starred ? prefs.starred.filter(id => id !== group.id) : [...prefs.starred, group.id] })}><FavoriteMark active={starred} /></button>}
          </div>;
        })}
        {!rows.length && !loading && <p className="vsp-picker-message">{t('empty')}</p>}
      </div>
    </div>
    {(error || failure) && <div className="vsp-picker-error" role="alert">
      <span>{failure?.text || error}</span>
      {failure?.parentSessionId && onOpenParentSettings && <button type="button" className="vsp-picker-link" onClick={() => onOpenParentSettings(failure.parentSessionId!)}>{t('editInParent')}</button>}
      {!failure && onReload && <button type="button" onClick={onReload}>{t('retry')}</button>}
      {failure?.details && <Disclosure open={detailsOpen} onOpenChange={setDetailsOpen} label={t('details')} className="vsp-picker-error-details"><DetailsBlock text={failure.details} copyLabel={t('copy')} copiedLabel={t('copied')} /></Disclosure>}
    </div>}
    <footer className="vsp-picker-footer">
      <div className="vsp-picker-current" aria-live="polite">{activeGroup ? <><CompanyMark company={activeGroup.company} /><span>{activeGroup.name}</span></> : <span>{accepted ? accepted.model : t('title')}</span>}{busy && <span className="vsp-picker-saving" role="status">{t('confirming')}</span>}</div>
      <div className="vsp-picker-options">
        <div className="vsp-picker-option"><span className="vsp-picker-label">{t('channel')}</span><div className="vsp-picker-sources">
          {!source ? <span>{t('sourceUnavailable')}</span> : activeGroup && channels.length > 0 ? <>
            <button type="button" ref={sourceButton} className="vsp-picker-source-trigger" disabled={busy} aria-haspopup="menu" aria-expanded={sourceMenu} aria-controls={`${id}-sources`} aria-label={t('channel')} onClick={() => setSourceMenu(value => !value)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setSourceMenu(true); requestAnimationFrame(() => sourceList.current?.querySelector<HTMLButtonElement>('button')?.focus()); } }}><span>{channelLabel(source)}</span><IconChevronDownOutlineRegular /></button>
            {sourceMenu && <div ref={sourceList} id={`${id}-sources`} className="vsp-picker-source-menu" role="menu" aria-label={t('channel')} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSource(); } else navigate(event, [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]); }}>
              {channels.map(channel => { const blockedReason = channel.key === source.key ? undefined : routeBlockReason(route, channel.provider, channel.model.id, accepted, t); return <button key={channel.key} type="button" role="menuitemradio" aria-checked={channel.key === source.key} disabled={blockedReason !== undefined} title={blockedReason} onClick={() => { if (channel.key === source.key) { closeSource(); return; } void apply(chooseModelSource({ model: activeGroup.id }, activeGroup, channel.key, prefs, accepted), true); sourceButton.current?.focus(); }}><span>{channelLabel(channel)}</span>{blockedReason && <small className="vsp-picker-blocked">{blockedReason}</small>}<span className="vsp-picker-check">{channel.key === source.key && <IconCheckOutlineRegular />}</span></button>; })}
            </div>}
          </> : <span className="vsp-picker-single-source">{source.providerName}</span>}
        </div></div>
        <div className="vsp-picker-option vsp-picker-option-effort"><span className="vsp-picker-label" id={`${id}-effort-label`}>{t('compactEffort')}</span>{source && supportedLevels.length > 0 ? <>
          {/* One segment per real level of this route (C-09); none renders when the model has no levels.
              Effort stays changeable when model and source are locked (spec §2.5a). */}
          <SegmentedControl
            id={`${id}-effort`}
            className="vsp-picker-segments"
            label={t('effort')}
            value={currentLevel?.id ?? ''}
            options={supportedLevels.map(level => ({ value: level.id, label: level.name }))}
            disabled={busy}
            onChange={next => { if (draft && next !== currentLevel?.id) void apply({ ...draft, effort: next }); }}
          />
          {!currentLevel && <span className="vsp-picker-single-source">{actualLabel}</span>}
        </> : <span className="vsp-picker-single-source">{source ? actualLabel : '—'}</span>}</div>
      </div>
    </footer>
  </dialog>;
}
