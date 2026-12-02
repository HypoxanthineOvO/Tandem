import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EXPERT_ROLES, ROLE_INFO } from '../role-identity.js';
import type { DelegationView, ExpertRouting, Route } from '../delegation.js';
import { ModelChoiceDialog, buildCanonicalGroups, type ModelProviderGroup, type ModelSelection } from './model-picker.js';
import { workbenchZh, workbenchEn, type WorkbenchKey } from './workbench-locales.js';
import styles from './workbench.css';
import css from './console.module.css';
import { consoleFallbacks } from './console-policy.js';
import { ConsoleRoleEditor } from './console-role.js';
import { getQuotaStore } from './quota-store.js';
import { ConsoleQuotas } from './console-quotas.js';
import type { ModelPickerTranslate } from './model-picker-locales.js';
import { readViewCache, writeViewCache } from './view-cache.js';
import { modelDisplayName, providerDisplayName } from '../model-display-name.js';

type Translate = (key: WorkbenchKey) => string;
interface Rpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> }
interface WorkbenchContext {
  effect(setup: () => (() => void), label?: string): void;
  get(key: string): unknown;
  slots: { inject(name: string, factory: () => unknown): void; register(config: unknown, component: React.ComponentType<any>): unknown };
}
type RoleId = keyof ExpertRouting['roles'];
interface EditorCache { view?: DelegationView; draft?: ExpertRouting }
const ROLES: RoleId[] = [...EXPERT_ROLES];
const ROLE_DESCRIPTION: Record<RoleId, WorkbenchKey> = {
  'executor-light': 'exploreDescription', executor: 'coderDescription', mentor: 'planDescription',
  reviewer: 'reviewerDescription', consultant: 'consultantDescription', writer: 'writingDescription',
  frontend: 'frontendDescription', media: 'mediaDescription', computer: 'computerDescription',
};
function Icon({ kind, size = 18 }: { kind: 'usage' | 'experts'; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{kind === 'usage' ? <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M3 10h18M7 15h4" /></> : <><circle cx="12" cy="5" r="2.5" /><circle cx="5" cy="18" r="2.5" /><circle cx="19" cy="18" r="2.5" /><path d="M12 8v4M5 15v-3h14v3" /></>}</svg>;
}
function errorLabel(error: unknown, t: Translate, saving = false) {
  const code = error instanceof Error ? error.message : '';
  if (/busy|activeTeams/i.test(code)) return t('busyMembers');
  if (/conflict|stale.?revision/i.test(code)) return t('conflict');
  if (/inconsistent|rollback|out.?of.?sync/i.test(code)) return t('inconsistent');
  if (/invalid|unknown.?model|effort|modelMissing/i.test(code)) return t('invalidConfig');
  return t(saving ? 'saveFailed' : 'requestFailed');
}
async function request<T>(rpc: Rpc, method: 'delegation' | 'saveDelegation', payload: unknown): Promise<T> {
  const result = await rpc.call('/api', `vsp-providers.${method}`, payload);
  if (!result.ok) throw new Error(result.error?.code ?? 'DELEGATION_FAILED');
  return result.value as T;
}
function groupModels(view: DelegationView): ModelProviderGroup[] {
  const groups = new Map<string, { id: string; name: string; models: ModelProviderGroup["models"][number][] }>();
  for (const model of view.models) {
    let group = groups.get(model.provider);
    if (!group) { group = { id: model.provider, name: providerDisplayName(model.provider), models: [] }; groups.set(model.provider, group); }
    group.models.push({ id: model.model, name: model.name, displayName: model.displayName, reasoning: model.efforts.length ? { efforts: model.efforts.map(id => ({ id, name: id })) } : undefined });
  }
  return [...groups.values()];
}
function clone(config: ExpertRouting) { return structuredClone(config); }
function time(value: number): string { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value); }
const EXPERT_CACHE_KEY = 'experts';
const EXPERT_CACHE_MS = 10 * 60_000;
function cachedView(): DelegationView | undefined { const value = readViewCache<DelegationView>(EXPERT_CACHE_KEY, EXPERT_CACHE_MS)?.value; return value?.config?.version === 2 ? value : undefined; }

export function ExpertPanel({ rpc, t, modelT, cache }: { rpc: Rpc; t: Translate; modelT: ModelPickerTranslate; cache: EditorCache }) {
  const [view, setView] = useState<DelegationView | undefined>(() => cache.view ?? cachedView());
  const [draft, setDraft] = useState<ExpertRouting | undefined>(() => cache.draft ?? (cache.view ? undefined : cachedView()?.config));
  const [cachedAt, setCachedAt] = useState<number | undefined>(() => cache.view ? undefined : readViewCache<DelegationView>(EXPERT_CACHE_KEY, EXPERT_CACHE_MS)?.savedAt);
  const lastView = useRef<DelegationView | undefined>(undefined);
  const lastGoodAt = useRef<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingRole, setEditingRole] = useState<RoleId>();
  const [addingPool, setAddingPool] = useState(false);
  const dirty = !!draft && !!view && JSON.stringify(draft) !== JSON.stringify(view.config);
  const load = useCallback(async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await request<DelegationView>(rpc, 'delegation', {});
      const catalogFailed = !next.models.length && next.issues.some(issue => issue.code === 'delegationCatalogUnavailable');
      if (catalogFailed && lastView.current?.models.length) {
        // A degraded catalog response keeps the last successful model list and
        // its timestamp visible; saving still revalidates against the host.
        const at = lastGoodAt.current ?? Date.now();
        const retained = { ...next, models: lastView.current.models };
        writeViewCache(EXPERT_CACHE_KEY, retained, at); setCachedAt(at); setError(t('catalogUnavailable'));
        setView(retained); setDraft(clone(next.config));
      }
      else {
        const at = Date.now(); lastGoodAt.current = at;
        writeViewCache(EXPERT_CACHE_KEY, next, at); setCachedAt(undefined);
        setView(next); setDraft(clone(next.config));
      }
    }
    catch (error) { setError(errorLabel(error, t)); setCachedAt(current => current ?? lastGoodAt.current); }
    finally { setBusy(false); }
  }, [rpc, t]);
  useEffect(() => { if (!cache.view || !cache.draft || JSON.stringify(cache.view.config) === JSON.stringify(cache.draft)) void load(); }, [load, cache]);
  useEffect(() => { cache.view = view; cache.draft = draft; lastView.current = view; if (cachedAt !== undefined && lastGoodAt.current === undefined) lastGoodAt.current = cachedAt; }, [view, draft, cache, cachedAt]);
  const catalog = useMemo(() => view ? buildCanonicalGroups(groupModels(view)) : [], [view]);
  function update(role: RoleId, change: (route: Route) => Route) {
    setDraft(current => {
      if (!current) return current;
      const next = clone(current), route = next.roles[role];
      if (route) next.roles[role] = change(route);
      return next;
    });
    setNotice('');
  }
  async function save() {
    if (!draft || !view) return;
    setBusy(true); setError(''); setNotice('');
    try { const next = await request<DelegationView>(rpc, 'saveDelegation', { revision: view.revision, config: draft }); const at = Date.now(); lastGoodAt.current = at; writeViewCache(EXPERT_CACHE_KEY, next, at); setCachedAt(undefined); setView(next); setDraft(clone(next.config)); setNotice(t('saved')); }
    catch (error) { setError(errorLabel(error, t, true)); setCachedAt(current => current ?? lastGoodAt.current); }
    finally { setBusy(false); }
  }
  const modelName = (target: { provider: string; model: string }) => modelDisplayName(target.model, view?.models.find(model => model.provider === target.provider && model.model === target.model));
  const effortName = (effort: string | null) => effort && Object.hasOwn(workbenchZh, effort) ? t(effort as WorkbenchKey) : effort ?? t('modelDefault');
  const pool = draft ? [...new Map(ROLES.flatMap(role => (draft.roles[role] ? [draft.roles[role], ...(draft.roles[role].fallback ? [draft.roles[role].fallback!] : [])] : [])).map(route => [`${route.provider}/${route.model}`, route])).values()] : [];
  // The bar appears for unsaved edits and for a pending host sync; either way it is the only save entry.
  const pendingSync = view?.sync.state === 'needs-save';
  const showBar = dirty || pendingSync;
  return <>
    {busy && !view && <div className="vsp-expert-loading" role="status">{t('loading')}</div>}
    {view && <div className="vsp-console-bar"><button className="vsp-button" disabled={busy} onClick={() => { void load(); void getQuotaStore(rpc).refresh(); }}>{t('refresh')}</button></div>}
    {view && cachedAt !== undefined && <div className="vsp-expert-feedback" role="status">{t('showingCache')} · {t('updated')} {time(cachedAt)}</div>}
    {error && <div className="vsp-expert-feedback vsp-expert-error" role="alert">{error} {!view && <button className="vsp-button" onClick={() => void load()} disabled={busy}>{t('retry')}</button>}</div>}
    {view?.issues.some(issue => issue.code === 'delegationManualAccessMismatch') && <div className="vsp-expert-feedback" role="status">{t('manualAccessMismatch')}</div>}
    {notice && <div className="vsp-expert-feedback vsp-expert-success" role="status">{notice}</div>}
    {view && view.sync.state === 'blocked' && <div className="vsp-expert-feedback" role="status">{t('blocked')}</div>}
    {view && draft && <>
      <section className={css.section} id="vsp-console-roles"><div className={css.sectionHead}><h2>{t('rolesTitle')}</h2></div><div className={css.roleGrid}>
        {ROLES.map(role => {
          const route = draft.roles[role];
          if (!route) return null;
          const changed = JSON.stringify(route) !== JSON.stringify(view.config.roles[role]);
          const fallbacks = consoleFallbacks(route, role, view.fallbackPolicy);
          const stop = fallbacks.length === 0;
          return <article className={`${css.roleCard} ${changed ? css.cardChanged : ''}`} key={role} role="button" tabIndex={0} aria-label={`${t('editRole')} ${ROLE_INFO[role].label}`} onClick={() => setEditingRole(role)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setEditingRole(role); } }}>
            <header className={css.roleHead}><h3>{ROLE_INFO[role].label}</h3>{changed && <span className={css.changedDot}>{t('changed')}</span>}<span className={css.tag}>{t(ROLE_INFO[role].access === 'read' ? 'readOnly' : 'writable')}</span></header>
            <p className={css.roleWhen}>{t(ROLE_DESCRIPTION[role])}</p>
            <div className={css.primary}><span className={css.primaryLabel}>{t('primary')}</span><span className={css.primaryModel}>{modelName(route)}</span><span className={css.effort}>{t('effort')} · {effortName(route.effort)}</span></div>
            <div className={css.chain}><span className={css.primaryLabel}>{t('fallback')}</span><span className={css.chainList}>{stop ? t('stopAndWait') : fallbacks.map(modelName).join(' → ')}</span></div>
            <footer className={css.roleFoot}><span className={css.roleProvider}>{providerDisplayName(route.provider)}</span></footer>
          </article>;
        })}
      </div></section>
      <ConsoleQuotas rpc={rpc} t={t} />
      <section className="vsp-expert-pool"><h2>{t('availablePool')}</h2><p>{t('poolNote')}</p><div className="vsp-expert-chips">{pool.map(route => <span className="vsp-expert-chip" key={`${route.provider}/${route.model}`}>{modelName(route)} · {providerDisplayName(route.provider)}</span>)}{draft.extraModels?.map(route => <span className="vsp-expert-chip" key={`extra-${route.provider}/${route.model}`}>{modelName(route)} · {providerDisplayName(route.provider)} <button type="button" className="vsp-expert-link" aria-label={`${t('removePoolModel')} ${modelName(route)}`} onClick={() => { const next = clone(draft); next.extraModels = next.extraModels?.filter(item => item.provider !== route.provider || item.model !== route.model); setDraft(next); }}>×</button></span>)}</div><button type="button" className="vsp-button" disabled={busy} onClick={() => setAddingPool(true)}>{t('addPoolModel')}</button></section>
      <p className={`vsp-expert-note${showBar ? ' vsp-console-pad' : ''}`}>{t('newSessions')}</p>
      {showBar && <div className="vsp-expert-toolbar"><div className="vsp-actions">{dirty && <button className="vsp-button" disabled={busy} onClick={() => { setDraft(clone(view.config)); setError(''); setNotice(''); }}>{t('discard')}</button>}<button className="vsp-button vsp-primary" disabled={busy || !dirty && view.sync.state === 'ready' || view.sync.state === 'blocked'} onClick={() => void save()}>{t(busy ? 'saving' : 'save')}</button></div></div>}
    </>}
    {addingPool && <ModelChoiceDialog t={modelT} groups={catalog} current={null} title={t('addPoolModel')} defaultEffortOnly onCancel={() => setAddingPool(false)} onConfirm={selection => { if (draft) { const next = clone(draft); const item = {provider: selection.provider, model: selection.model}; if (!(next.extraModels ?? []).some(row => row.provider === item.provider && row.model === item.model)) next.extraModels = [...(next.extraModels ?? []), item]; setDraft(next); } setAddingPool(false); }} />}
    {editingRole && view && draft && <ConsoleRoleEditor role={editingRole} key={editingRole} label={ROLE_INFO[editingRole].label} description={t(ROLE_DESCRIPTION[editingRole])} route={draft.roles[editingRole]} view={view} t={t} onCancel={() => setEditingRole(undefined)} onApply={route => { update(editingRole, () => route); setEditingRole(undefined); }} />}
  </>;
}

export function registerWorkbench(ctx: WorkbenchContext, rpc: Rpc, Accounts: React.ComponentType): void {
  const locale = ctx.get('locale') as { register(namespace: string, values: unknown): () => void; bind(namespace: string): Translate };
  ctx.effect(() => locale.register('vsp.workbench', { zh: workbenchZh, en: workbenchEn }), 'VSP: workbench translations');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-workbench'; style.textContent = styles; document.head.append(style); return () => style.remove(); }, 'VSP: workbench styles');
  const t = locale.bind('vsp.workbench');
  const modelT = (ctx.get('locale') as { bind(namespace: string): ModelPickerTranslate }).bind('vsp.model-picker');
  const cache: EditorCache = {};
  function Frame({ kind, children }: { kind: 'usage' | 'experts'; children: React.ReactNode }) {
    return <main className="vsp-workbench" aria-label={t(kind === 'usage' ? 'usageNav' : 'expertsNav')}><div className="vsp-workbench-inner"><header className="vsp-workbench-header"><h1>{t(kind === 'usage' ? 'usageTitle' : 'expertsTitle')}</h1></header>{children}</div></main>;
  }
  const UsagePanel = () => <Frame kind="usage"><Accounts /></Frame>;
  const ExpertsPanel = () => <Frame kind="experts"><ExpertPanel rpc={rpc} t={t} modelT={modelT} cache={cache} /></Frame>;
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'vsp-usage' }, UsagePanel));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'vsp-experts' }, ExpertsPanel));
  for (const [kind, id, order] of [['usage', 'vsp-usage', -20], ['experts', 'vsp-experts', -19]] as const) {
    const PanelIcon = ({ size }: { size: number }) => <Icon kind={kind} size={size} />;
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id, order, label: () => t(kind === 'usage' ? 'usageNav' : 'expertsNav') }, PanelIcon));
  }
}
