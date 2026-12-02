import { ModelSelectionReconciler, refreshModelSelection, selectWithReadback, type SelectionFrame, type SelectionProjectionReply } from './model-selection-sync.js';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots';
import {
  FEATURED_MODELS, COMPANY_ORDER, beginModelChoice, buildCanonicalGroups, catalogSelection, chooseModelSource,
  confirmModelChoice, defaultModelPreferences, normalizeModelPreferences, preferredSource,
  displayEffortForSelection, displayGroupForSelection, displayIdentity, searchCanonicalGroups, selectableEfforts,
  type CanonicalModelGroup, type ModelChoiceDraft, type ModelPreferences, type ModelProviderGroup, type ModelSelection,
} from './model-catalog.js';
import { cpaBaseModel } from '../cpa-account.js';
import { modelDisplayName } from '../model-display-name.js';
import { modelPickerZh, modelPickerEn, type ModelPickerText, type ModelPickerTranslate } from './model-picker-locales.js';
import styles from './model-picker.css';
import instantStyles from './model-picker-instant.css';
import { InstantModelPicker } from './model-picker-instant.js';
import { ModelPreferenceStore, rpcModelPreferences, type ModelPreferencesPersistence, type PreferenceRpc, type PreferenceSnapshot } from './model-picker-preferences.js';

export { buildCanonicalGroups } from './model-catalog.js';
export type { CanonicalModelGroup, ModelProviderGroup, ModelSelection, ModelPreferences } from './model-catalog.js';
const PREFERENCES_KEY = 'vsp.model-picker.v1';
const fallbackTranslate: ModelPickerTranslate = key => typeof document !== 'undefined' && document.documentElement.lang.startsWith('en') ? modelPickerEn[key] : modelPickerZh[key];

export function readPickerPreferences(): ModelPreferences {
  try { return normalizeModelPreferences(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? 'null')); }
  catch { return defaultModelPreferences(); }
}

export interface ModelChoiceDialogProps {
  groups: readonly CanonicalModelGroup[];
  current: ModelSelection | null;
  onConfirm: (selection: ModelSelection) => void | Promise<void>;
  onCancel: () => void;
  preferences?: ModelPreferences;
  onPreferencesChange?: (preferences: ModelPreferences) => void;
  t?: ModelPickerTranslate;
  title?: string;
  loading?: boolean;
  error?: string | null;
  onReload?: () => void;
  defaultEffortOnly?: boolean;
  preferencesBusy?: boolean;
}

function Star({ filled }: { filled: boolean }) {
  return <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z" /></svg>;
}

/** Controlled reusable chooser: it never writes settings, credentials or preferences itself. */
export function ModelChoiceDialog({ groups, current, onConfirm, onCancel, preferences, onPreferencesChange, t = fallbackTranslate, title, loading = false, error, onReload, defaultEffortOnly = false, preferencesBusy = false }: ModelChoiceDialogProps) {
  const defaults = useMemo(defaultModelPreferences, []);
  const prefs = preferences ?? defaults;
  const [draft, setDraft] = useState<ModelChoiceDraft | null>(null);
  const [sourceScope, setSourceScope] = useState<string[] | null>(null);
  const [company, setCompany] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const titleId = useId(), helpId = useId();
  const selectedGroup = groups.find(group => group.id === draft?.model);
  const selected = selectedGroup && sourceScope ? { ...selectedGroup, sources: selectedGroup.sources.filter(source => sourceScope.includes(source.key)) } : selectedGroup;
  const source = selected?.sources.find(source => source.key === draft?.source);
  const phase = draft?.source ? 'effort' : draft ? 'providers' : 'models';
  const choices = source ? selectableEfforts(source) : [];
  const matching = useMemo(() => searchCanonicalGroups(groups, query), [groups, query]);
  const byCompany = matching.filter(group => company === null || group.company === company);
  const favorites = prefs.starred.map(id => groups.find(group => group.id === id) ?? FEATURED_MODELS.find(group => group.id === id)).filter((item): item is CanonicalModelGroup | typeof FEATURED_MODELS[number] => !!item);

  useEffect(() => {
    alive.current = true;
    const element = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (element && !element.open) element.showModal();
    search.current?.focus();
    return () => { alive.current = false; element?.close(); previous?.focus(); };
  }, []);
  useEffect(() => {
    setFailure('');
    if (phase === 'models') search.current?.focus();
    else (content.current?.querySelector<HTMLButtonElement>('button[data-preferred="true"]:not(:disabled)') ?? content.current?.querySelector<HTMLButtonElement>('button[data-choice]:not(:disabled)'))?.focus();
  }, [phase, company]);

  const choose = (group: CanonicalModelGroup) => { setSourceScope(group.sources.map(source => source.key)); setDraft(beginModelChoice(group)); setQuery(''); };
  const back = () => {
    if (busy) return;
    if (draft?.source) setDraft({ model: draft.model });
    else if (draft) setDraft(null);
    else setCompany(null);
  };
  const save = async () => {
    if (busy) return;
    setBusy(true); setFailure('');
    try { await confirmModelChoice(draft, groups, onConfirm, defaultEffortOnly); }
    catch (error) {
      if (!alive.current) return;
      const code = error instanceof Error ? error.message : '';
      setFailure(['sourceUnavailable', 'effortUnavailable', 'modelUnavailable', 'selectionSyncFailed'].includes(code) ? t(code as ModelPickerText) : t('selectionError'));
    } finally { if (alive.current) setBusy(false); }
  };
  const modelRow = (model: CanonicalModelGroup | typeof FEATURED_MODELS[number]) => {
    const group = 'sources' in model ? model : groups.find(group => group.id === model.id);
    const isCurrent = group?.sources.some(source => source.provider === current?.provider && source.model.id === current.model) ?? false;
    const starred = prefs.starred.includes(model.id);
    return <div className={`vsp-model-row${!group ? ' vsp-model-unavailable' : ''}`} key={`${model.company}/${model.id}`}>
      <button type="button" className="vsp-model-choice" data-choice data-preferred={isCurrent} onClick={() => group && choose(group)} disabled={!group || loading} aria-label={`${model.name}${!group ? ` · ${t('unavailable')}` : ''}`}>
        <span className="vsp-model-monogram" aria-hidden="true">{model.company.slice(0, 1)}</span>
        <span className="vsp-model-copy"><strong>{model.name}</strong><small>{group ? `${model.company} · ${group.sources.length} ${t('sources')}` : loading ? t('loading') : t('unavailable')}</small></span>
        {isCurrent && <span className="vsp-model-tag">{t('current')}</span>}<span aria-hidden="true">›</span>
      </button>
      {onPreferencesChange && <button type="button" className="vsp-model-star" disabled={busy || preferencesBusy} aria-label={`${t(starred ? 'unstar' : 'star')} ${model.name}`} aria-pressed={starred} onClick={() => onPreferencesChange({ ...prefs, starred: starred ? prefs.starred.filter(id => id !== model.id) : [...prefs.starred, model.id] })}><Star filled={starred} /></button>}
    </div>;
  };

  return <dialog className="vsp-model-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={helpId} onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }} onClick={event => { if (event.target === event.currentTarget && !busy) { const bounds = event.currentTarget.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onCancel(); } }}>
    <div className="vsp-model-shell">
      <header className="vsp-model-header">
        <div><h2 id={titleId}>{title ?? t('title')}</h2><p id={helpId}>{t('subtitle')}</p></div>
        <button type="button" className="vsp-model-close" aria-label={t('close')} disabled={busy} onClick={onCancel}>×</button>
      </header>
      <nav className="vsp-model-steps" aria-label={t('title')}>
        {(['models', 'providers', 'effort'] as const).map((step, index) => <span key={step} aria-current={phase === step ? 'step' : undefined}><b>{index + 1}</b>{t(step)}</span>)}
      </nav>
      <div className="vsp-model-toolbar">
        {(draft || company) && <button type="button" className="vsp-model-back" disabled={busy} onClick={back}>← {t('back')}</button>}
        {phase === 'models' ? <label className="vsp-model-search"><span className="vsp-model-sr-only">{t('search')}</span><input ref={search} type="search" placeholder={t('search')} value={query} onChange={event => setQuery(event.target.value)} /></label> : <div className="vsp-model-trail"><strong>{selected?.name ?? t('modelUnavailable')}</strong>{source && <small>{source.providerName}</small>}</div>}
      </div>
      <div className="vsp-model-body" ref={content} aria-busy={loading || busy} onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-choice]:not(:disabled)')];
        if (!choices.length) return;
        event.preventDefault();
        const index = choices.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : event.key === 'ArrowDown' ? (index + 1) % choices.length : (index - 1 + choices.length) % choices.length;
        choices[next]?.focus();
      }}>
        {error && <div className="vsp-model-alert" role="status">{error}{onReload && <button type="button" onClick={onReload}>{t('retry')}</button>}</div>}
        {loading && <p className="vsp-model-note" role="status">{t('loading')}</p>}
        {phase === 'models' && <>
          {!query && !company && <section><h3>{t('featured')}</h3><div className="vsp-model-grid">{favorites.map(modelRow)}</div></section>}
          {!query && !company ? <section><h3>{t('companies')}</h3><div className="vsp-company-grid">{COMPANY_ORDER.map(company => ({ company, count: groups.filter(group => group.company === company).length })).filter(group => group.count).map(group => <button key={group.company} type="button" className="vsp-company" onClick={() => setCompany(group.company)}><strong>{group.company === 'Other' ? t('other') : group.company}</strong><small>{group.count} {t('available')} <span aria-hidden="true">›</span></small></button>)}</div></section> : <section><h3>{company ?? t('all')}</h3><div className="vsp-model-list">{byCompany.map(modelRow)}</div>{!byCompany.length && !loading && <p className="vsp-model-note">{t('empty')}</p>}</section>}
        </>}
        {phase === 'providers' && <>
          <p className="vsp-model-note">{t('healthNote')}</p>
          <div className="vsp-model-list">{selected?.sources.map(item => <button key={item.key} type="button" data-choice data-preferred={preferredSource(selected, prefs, current)?.key === item.key} className="vsp-source" onClick={() => setDraft(chooseModelSource(draft!, selected, item.key, prefs, current))}>
            <span className="vsp-model-copy"><strong>{item.providerName}</strong><code>{modelDisplayName(item.model.id, item.model)}</code><small>{item.model.context?.contextWindow ? `${Math.round(item.model.context.contextWindow / 1000)}K ${t('context')} · ` : ''}{t('notTested')}</small></span>
            <span className="vsp-source-end">{preferredSource(selected, prefs, current)?.key === item.key && <span className="vsp-model-tag">{t('recommended')}</span>}<span aria-hidden="true">›</span></span>
          </button>)}</div>
          {!selected && <p className="vsp-model-alert">{t('modelUnavailable')}</p>}
        </>}
        {phase === 'effort' && <>
          <p className="vsp-model-note">{defaultEffortOnly ? t('providerDefault') : choices.length ? t('effortNote') : t('noEffort')}</p>
          {!defaultEffortOnly && <div className="vsp-effort-grid" role="group" aria-label={t('effort')}>{choices.map(choice => <button key={choice.id} type="button" data-choice data-preferred={choice.id === draft?.effort} aria-pressed={choice.id === draft?.effort} disabled={busy} onClick={() => setDraft(previous => previous ? { ...previous, effort: choice.id } : null)}>{choice.name}<span aria-hidden="true">{choice.id === draft?.effort ? '✓' : ''}</span></button>)}</div>}
          {!source && <p className="vsp-model-alert">{t('sourceUnavailable')}</p>}
          <div className="vsp-model-summary"><small>{t('selected')}</small><strong>{selected?.name}</strong><span>{source?.providerName} · {defaultEffortOnly ? t('providerDefault') : choices.find(choice => choice.id === draft?.effort)?.name ?? t('providerDefault')}</span></div>
        </>}
        {failure && <div className="vsp-model-alert" role="alert">{failure}</div>}
      </div>
      <footer className="vsp-model-footer"><small>{t('keepCurrent')}</small><div><button type="button" className="vsp-model-button" disabled={busy} onClick={onCancel}>{t('cancel')}</button>{phase === 'effort' && <button type="button" className="vsp-model-button vsp-model-primary" disabled={busy || !source || !defaultEffortOnly && !!choices.length && !choices.some(choice => choice.id === draft?.effort)} onClick={() => void save()}>{t(busy ? 'confirming' : 'confirm')}</button>}</div></footer>
    </div>
  </dialog>;
}

interface DirectorySnapshot { current: ModelSelection | null; groups: readonly ModelProviderGroup[]; failures: readonly { id: string; name: string; message: string }[]; status: string; pending: ModelSelection | null; error: string | null; routable: boolean | null }
interface DirectoryStore { subscribe(listener: () => void): () => void; getSnapshot(): DirectorySnapshot }
interface NativeDirectory { store: DirectoryStore; load(): Promise<unknown>; select(selection: ModelSelection): Promise<{ ok: boolean; error?: { code?: string; message?: string } }> }
/** Selection and lock readback the picker shares with every other surface of the same Session (spec §2.5a). */
export interface RouteReadback {
  constraints: {
    revision: string;
    locks: readonly { axis: 'provider' | 'model' | 'summaryModel'; reasonCode: 'local' | 'inherited' | 'impliedByProvider'; inheritedFromSessionId?: string; fixedSourceId?: string; fixedModelId?: string }[];
    canChangeModel: boolean;
    canChangeProvider: boolean;
    candidates?: readonly { provider: string; model: string; available: boolean; reasonCode?: 'locked' | 'route-unavailable'; lock?: { axis: string; reasonCode: string } }[];
  } | null;
  selection: { selectionRevision: number; constraintRevision: string; selection: { next: ModelSelection | null }; pendingActivation: boolean } | null;
  status: string;
  notice: unknown;
}
/** Settled outcome of a picker write, as the Session's RouteControl reports it. */
export type RouteNotice =
  | { kind: 'applied' } | { kind: 'conflict' } | { kind: 'choice-required' }
  | { kind: 'route-locked'; lock: RouteLock; code: string; message: string }
  | { kind: 'unconfirmed'; code: string; message: string }
  | { kind: 'read-failed'; message: string }
  | { kind: 'failed'; code: string; message: string };
/** One lock row from the Host readback. */
export interface RouteLock { axis: 'provider' | 'model' | 'summaryModel'; reasonCode: 'local' | 'inherited' | 'impliedByProvider'; inheritedFromSessionId?: string }
/** Revisioned request the RouteControl asks this plugin to transmit. */
interface RouteSelectionRequest { sessionId: string; selection: ModelSelection; ifSelectionRevision: number; ifConstraintRevision: string; requestId: string }
export interface RouteControlFace {
  store: DirectoryStoreOf<RouteReadback>;
  refresh(candidates?: readonly { provider: string; model: string }[]): Promise<RouteReadback>;
  adopt(readback: { selection?: unknown; constraints?: unknown }): void;
  selectModel(selection: ModelSelection, send: (request: RouteSelectionRequest) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } }>): Promise<RouteNotice>;
}
interface DirectoryStoreOf<T> { subscribe(listener: () => void): () => void; getSnapshot(): T }
type IntentResult = { ok: true } | { ok: false; notice: RouteNotice };
/** A localized picker failure: readable text, the raw Host record for the copyable details, and the lock owner when inherited. */
export class PickerFailure extends Error {
  override readonly name = 'PickerFailure';
  constructor(readonly text: string, readonly details: string, readonly parentSessionId?: string) { super(text); }
}
/**
 * Turn a rejected write into localized text; raw codes only reach the details (H-5, P1-11).
 * @param notice - the RouteControl outcome.
 * @param t - picker translations.
 * @returns the failure to show.
 */
export function pickerFailureOf(notice: Exclude<RouteNotice, { kind: 'applied' } | { kind: 'conflict' }>, t: ModelPickerTranslate): PickerFailure {
  switch (notice.kind) {
    case 'route-locked': {
      const { lock } = notice;
      const axis = lock.axis === 'provider' ? t('lockedProvider') : t('lockedModel');
      const reason = lock.reasonCode === 'inherited' ? t('reasonInherited') : lock.reasonCode === 'impliedByProvider' ? t('reasonImplied') : t('reasonLocal');
      const details = [notice.code, notice.message, `axis: ${lock.axis}`, `reasonCode: ${lock.reasonCode}`, ...(lock.inheritedFromSessionId ? [`inheritedFromSessionId: ${lock.inheritedFromSessionId}`] : [])].filter(Boolean).join('\n');
      return new PickerFailure(`${t('routeLocked')} · ${axis} · ${reason}`, details, lock.reasonCode === 'inherited' ? lock.inheritedFromSessionId : undefined);
    }
    case 'unconfirmed': return new PickerFailure(t('selectionUnconfirmed'), [notice.code, notice.message].filter(Boolean).join('\n'));
    case 'read-failed': return new PickerFailure(t('routeReadFailed'), notice.message);
    case 'choice-required': return new PickerFailure(t('choiceRequired'), 'session/provider-lock-choice-required');
    case 'failed': return new PickerFailure(t('selectionError'), [notice.code, notice.message].filter(Boolean).join('\n'));
  }
}
/**
 * Write the selection through the VSP intent RPC (same Host writer as
 * session/selectModel, canonical identity recorded). The Session's shared
 * RouteControl owns the transaction: it reads both revisions first and sends
 * nothing when that read fails, keeps one request id and CAS pair for a
 * repeated change, reads back after any failure, and resends the identical
 * request only on session/persistence-uncertain (IB-2, H-9). The VSP client
 * half ships with its Host half, so the native channel is never a fallback.
 */
async function selectThroughIntent(rpc: PreferenceRpc, selection: ModelSelection, route: RouteControlFace): Promise<IntentResult> {
  const notice = await route.selectModel(selection, async ({ sessionId, selection: intent, ifSelectionRevision, ifConstraintRevision, requestId }) => {
    const response = await rpc.call('/api', 'vsp-providers.selectModelIntent', {
      sessionId, provider: intent.provider, model: intent.model,
      ...(intent.reasoningEffort === undefined ? {} : { reasoningEffort: intent.reasoningEffort }),
      ...(intent.explicitProvider ? { explicitProvider: true } : {}),
      ifSelectionRevision, ifConstraintRevision, requestId,
    });
    return response.ok
      ? { ok: true as const, value: response.value }
      : { ok: false as const, error: { code: response.error?.code ?? 'unknown', message: (response.error as { message?: string } | undefined)?.message ?? '', details: (response.error as { details?: unknown } | undefined)?.details } };
  });
  return notice.kind === 'applied' ? { ok: true } : { ok: false, notice };
}
/** Which kind of Session the composer belongs to, for route editing (backend B-2 answer). */
export type RouteChangeSupport = 'main' | 'native-child' | 'external-child';
interface SubagentCatalogRow { id: string; mode?: string }
/**
 * Decide whether this Session's route may be changed here. A native child is
 * edited through its own sessionId (locks inherit along the parent chain); an
 * external (ACP) child has no local writer, so the picker is disabled up front.
 * Kept as the single decision point so a later backend change edits one place.
 * @param sessionId - the composer's Session.
 * @param address - its subagent address, absent for a main Session.
 * @param catalogOf - the parent's subagent catalog rows.
 * @returns the support class.
 */
export function routeChangeSupport(sessionId: string, address: { parentSessionId?: string } | undefined, catalogOf: (parentId: string) => readonly SubagentCatalogRow[] | undefined): RouteChangeSupport {
  if (address === undefined) return 'main';
  const row = address.parentSessionId === undefined ? undefined : catalogOf(address.parentSessionId)?.find(child => child.id === sessionId);
  return row?.mode === 'external' ? 'external-child' : 'native-child';
}
interface ModelPickerInjected {
  available: boolean;
  support: RouteChangeSupport;
  hooks: { directory: DirectoryStore; preferences: ModelPreferenceStore; route: DirectoryStoreOf<RouteReadback> };
  load(onProjection?: (frame: SelectionFrame) => boolean): void;
  refreshRoute(candidates: readonly { provider: string; model: string }[]): void;
  select(selection: ModelSelection, markAccepted: (selection: ModelSelection) => number, onProjection: (generation: number, frame: SelectionFrame) => boolean, afterAccepted?: () => Promise<void>): Promise<IntentResult>;
  loadPreferences(): void;
  changeStars(next: readonly string[], previous: readonly string[]): void;
  remember(groupId: string, selection: ModelSelection): Promise<void>;
  registerOpen(handler: () => void): () => void;
  openParentSettings(sessionId: string): void;
  t: ModelPickerTranslate;
}
interface ModelPickerScope {
  modelDirectories: { directoryFor(sessionId: string): NativeDirectory; routeControlFor(sessionId: string): RouteControlFace; openSettings(sessionId: string): void };
  sessions: { subagentAddress(sessionId: string): { parentSessionId?: string } | undefined; handleControlFrame(frame: SelectionFrame): void; list: { getSnapshot(): { projectionsBySession: Readonly<Record<string, { values?: { subagentCatalog?: readonly SubagentCatalogRow[] } }>> } } };
  remote: { session: { projections(request: { sessionId: string }): Promise<SelectionProjectionReply> } };
  slots: { inject(name: string, register: () => unknown): unknown; register(options: { name: string; priority: number; inject(sessionId: string): ModelPickerInjected }, component: React.ComponentType<ModelPickerProps>): unknown };
}
export interface ModelPickerContext {
  effect(setup: () => (() => void), label?: string): unknown;
  get(key: string): unknown;
  inject(dependencies: string[], callback: (scope: ModelPickerScope) => void): unknown;
  reflect: { provide(name: string, service: { open(sessionId: string): void }): () => void };
}
interface ModelPickerProps extends Omit<ModelPickerInjected, 'hooks'> {
  locked?: boolean;
  useDirectory: SnapshotSelectorHook<DirectorySnapshot>;
  usePreferences: SnapshotSelectorHook<PreferenceSnapshot>;
  useRoute: SnapshotSelectorHook<RouteReadback>;
}
function LockGlyph() {
  return <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><rect x="3" y="7" width="10" height="7.5" rx="2" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" strokeLinecap="round" /></svg>;
}

function ModelPicker({ openParentSettings, locked, available, support, useDirectory, usePreferences, useRoute, load, refreshRoute, select, loadPreferences, changeStars, remember, registerOpen, t }: ModelPickerProps) {
  const state = useDirectory(value => value);
  const route = useRoute(value => value);
  const preferenceState = usePreferences(value => value);
  const preferences = preferenceState.value;
  const groups = useMemo(() => buildCanonicalGroups(state.groups), [state.groups]);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<'conflict' | null>(null);
  const [, setSelectionRevision] = useState(0);
  const reconcilerRef = useRef<ModelSelectionReconciler | null>(null);
  if (!reconcilerRef.current) reconcilerRef.current = new ModelSelectionReconciler();
  const reconciler = reconcilerRef.current;
  // A CPA card route (`cpaN/<alias>`) recorded by the last request reads as its pool alias.
  // If `state.current` still carries a historical provider ID before projection refresh, prefer the canonicalized route readback.
  const hasCatalogSource = (selection: ModelSelection | null | undefined) => !!selection && groups.some(group => group.sources.some(source => source.provider === selection.provider && source.model.id === selection.model));
  const reconciled = reconciler.current(state.current);
  const primary = catalogSelection(groups, reconciled);
  const routeNext = route.selection?.selection.next ?? null;
  const fallback = routeNext && (!reconciled || cpaBaseModel(routeNext.model) === cpaBaseModel(reconciled.model))
    ? catalogSelection(groups, reconciled ? { ...reconciled, provider: routeNext.provider } : routeNext)
    : null;
  const current = !hasCatalogSource(primary) && hasCatalogSource(fallback) ? fallback : primary;
  const trigger = useRef<HTMLButtonElement>(null);
  const group = displayGroupForSelection(groups, current);
  // Account details remain in the actual-route label.
  const effort = displayEffortForSelection(groups, current, preferences);
  const name = group?.name ?? (current ? displayIdentity(current.provider, current.model).name : t('title'));
  // Lock glyph and "next request" label come straight from the Host readback (spec 13b, G-2).
  const routeLocked = route.constraints?.locks.some(lock => lock.axis !== 'summaryModel') ?? false;
  const pending = route.selection?.pendingActivation === true;
  const external = support === 'external-child';
  const candidates = useMemo(() => groups.flatMap(item => item.sources.map(source => ({ provider: source.provider, model: source.model.id }))).slice(0, 128), [groups]);
  const applyProjection = useCallback((generation: number, frame: SelectionFrame) => {
    const applied = reconciler.applyProjection(generation, frame);
    if (applied) setSelectionRevision(value => value + 1);
    return applied;
  }, [reconciler]);
  const reload = useCallback(() => {
    const generation = reconciler.currentGeneration();
    load(frame => applyProjection(generation, frame));
  }, [load, applyProjection, reconciler]);
  useEffect(() => { if (open && !external) refreshRoute(candidates); }, [open, external, candidates, refreshRoute]);
  const openChooser = useCallback(() => { if (locked || !available || external || state.pending !== null) return; setNotice(null); setOpen(true); reload(); loadPreferences(); }, [locked, available, external, state.pending, reload, loadPreferences]);
  useEffect(() => available ? registerOpen(openChooser) : undefined, [available, registerOpen, openChooser]);
  const cancel = () => { setOpen(false); trigger.current?.focus(); };
  if (!available) return null;
  const effortText = effort && !['off', 'none', 'disabled'].includes(effort.toLowerCase()) ? effort : undefined;
  const label = `${pending ? t('nextFrom') : ''}${name}${effortText ? ` · ${effortText}` : ''}`;
  return <div className="vsp-model-seat">
    <button ref={trigger} type="button" className="vsp-model-trigger" disabled={locked || external || state.pending !== null} title={external ? t('externalAgent') : label} aria-label={external ? `${label} · ${t('externalAgent')}` : routeLocked ? `${t('lockAria')} · ${label}` : label} aria-haspopup="dialog" aria-expanded={open} data-route-locked={routeLocked || undefined} data-pending-activation={pending || undefined} onClick={open ? cancel : openChooser}>{routeLocked && <span className="vsp-model-lock"><LockGlyph /></span>}<span className="vsp-model-trigger-name">{pending ? `${t('nextFrom')}${name}` : name}</span>{effortText && <small> · {effortText}</small>}<span aria-hidden="true">⌄</span></button>
    {preferenceState.error && !open && <span className="vsp-model-memory" role="status">{t(preferenceState.error)}</span>}
    {notice === 'conflict' && !open && <span className="vsp-model-memory" role="status">{t('conflictRefreshed')}</span>}
    {open && <InstantModelPicker anchorRef={trigger} groups={groups} current={current} route={route} preferences={preferences} preferencesBusy={['loading', 'saving'].includes(preferenceState.status)} onPreferencesChange={next => changeStars(next.starred, preferences.starred)} t={t} onCancel={cancel} onOpenParentSettings={id => { setOpen(false); openParentSettings(id); }} loading={state.status === 'loading' && !groups.length} error={state.error ?? (preferenceState.error ? t(preferenceState.error) : state.failures.length ? `${t('catalogError')} · ${state.failures.map(failure => failure.name).join(', ')}` : undefined)} onReload={() => { reload(); loadPreferences(); }} onConfirm={async selection => {
       const selected = groups.find(group => group.sources.some(source => source.provider === selection.provider && source.model.id === selection.model));
       const result = await select(selection, accepted => {
         const generation = reconciler.accept(accepted);
         setSelectionRevision(value => value + 1);
         return generation;
       }, applyProjection, selected ? () => remember(selected.id, selection) : undefined);
       if (!result.ok) {
         if (result.notice.kind === 'conflict') { setNotice('conflict'); setOpen(false); return; }
         if (result.notice.kind !== 'applied') throw pickerFailureOf(result.notice, t);
       }
    }} />}
  </div>;
}

/** Lower slot priority shadows the native control; unloading restores it automatically. */
export function installModelPicker(ctx: ModelPickerContext, persistence?: ModelPreferencesPersistence): void {
  const locale = ctx.get('locale') as { register(namespace: string, values: unknown): () => void; bind(namespace: string): ModelPickerTranslate };
  ctx.effect(() => locale.register('vsp.model-picker', { zh: modelPickerZh, en: modelPickerEn }), 'VSP: model picker translations');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-model-picker'; style.textContent = styles + '\n' + instantStyles; document.head.append(style); return () => style.remove(); }, 'VSP: model picker styles');
  const t = locale.bind('vsp.model-picker');
  const connection = ctx.get('connection') as { rpc: PreferenceRpc };
  const preferences = new ModelPreferenceStore(persistence ?? rpcModelPreferences(connection.rpc), readPickerPreferences());
  const openers = new Map<string, () => void>();
  ctx.effect(() => {
    const commands = ctx.get('commandUi') as { dismiss(name: string): void } | undefined;
    commands?.dismiss('model');
    return ctx.reflect.provide('modelSelectionPresenter', { open(sessionId) { const open = openers.get(sessionId); if (!open) throw new Error(t('modelUnavailable')); open(); } });
  }, 'VSP: native model command presenter');
  ctx.effect(() => () => { openers.clear(); preferences.dispose(); }, 'VSP: model picker preferences and sessions');
  void preferences.load().catch(() => { /* the preference source exposes the failure */ });
  ctx.inject(['slots', 'modelDirectories', 'sessions', 'remote', 'remote.session'], scope => {
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model', priority: -20,
      inject: sessionId => {
        const support = routeChangeSupport(sessionId, scope.sessions.subagentAddress(sessionId), parentId => scope.sessions.list.getSnapshot().projectionsBySession[parentId]?.values?.subagentCatalog);
        const directory = scope.modelDirectories.directoryFor(sessionId);
        const route = scope.modelDirectories.routeControlFor(sessionId);
        const refresh = (onProjection?: (frame: SelectionFrame) => boolean) => refreshModelSelection(sessionId, () => scope.remote.session.projections({ sessionId }), frame => {
           if (!onProjection || onProjection(frame)) scope.sessions.handleControlFrame(frame);
         });
        // Lock state is read on mount so the composer label can show the lock glyph and "next request" label.
        if (support !== 'external-child') void route.refresh();
        return {
          available: true, support, hooks: { directory: directory.store, preferences, route: route.store }, t,
          load: onProjection => { void Promise.all([support === 'main' ? directory.load() : Promise.resolve(), refresh(onProjection)]).catch(() => { /* confirmation reports failures; opening never changes the selection */ }); },
          refreshRoute: candidates => { void route.refresh(candidates); },
          select: (selection, markAccepted, onProjection, afterAccepted) => selectWithReadback(
             () => selectThroughIntent(connection.rpc, selection, route),
             generation => refresh(frame => onProjection(generation, frame)),
             afterAccepted,
             () => markAccepted(selection),
           ),
          loadPreferences: () => { void preferences.load().catch(() => { /* the preference source exposes the failure */ }); },
          changeStars: (next, previous) => { void preferences.changeStars(next, previous).catch(() => { /* the preference source exposes the failure */ }); },
          remember: (groupId, selection) => preferences.remember(groupId, selection),
          openParentSettings: id => { scope.modelDirectories.openSettings(id); },
          registerOpen: handler => { openers.set(sessionId, handler); return () => { if (openers.get(sessionId) === handler) openers.delete(sessionId); }; },
        };
      },
    }, ModelPicker));
  });
}
