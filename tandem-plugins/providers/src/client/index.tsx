import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PortalReturnLink } from './portal-return.js';
import { zh, en, type TextKey } from './locales.js';
import type { QuotaCardView } from '../quota-types.js';
import { useQuotaStore } from './use-quota-store.js';
import { getQuotaStore } from './quota-store.js';
import { QuotaReadings } from './console-quotas.js';
import { QuotaBindingForm } from './quota-binding.js';
import styles from './styles.css';
import { installModelPicker, type ModelPickerContext } from './model-picker.js';
import { installRouteVisibility } from './route-visibility.js';
import { installTechnicalResults } from './technical-result.js';
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { StatusBoard } from './status-board/status-board.js';
import { createStatusT, statusEn, statusZh } from './status-board/locales.js';
import statusBoardCss from './status-board/status-board.css';
import { readViewCache, writeViewCache } from './view-cache.js';
import { ModelsPage } from './settings-models/ModelsPage.js';
import { CatalogOperations } from './status-board/catalog-ops.js';
import type { SettingsRemote } from './settings-models/rpc.js';
import { modelsZh, modelsEn, type ModelsKey } from './settings-models/locales.js';
import modelsCss from './settings-models/models-page.css';
import type { RelayGroup } from '../relay-directory.js';
import { modelDisplayName, providerDisplayName } from '../model-display-name.js';
declare const __VSP_NATIVE_TOOL_CSS__: string;

interface Login { id: string; state: string; notice?: { message: string; url?: string; code?: string }; prompt?: { kind: string; message: string; options?: { id: string; label: string }[] }; detail?: string }
interface Account { id?: string; label?: string; provider: string; method: 'oauth' | 'api-key' | 'external'; revision: number; connected: boolean; connectionState?: 'configured' | 'unconfigured' | 'unknown'; configured?: boolean; usageAvailable?: boolean; baseURL?: string; channels?: string[]; services?: { id: string; label: string }[]; capabilities?: { model: string; name?: string; displayName?: string; efforts: string[] }[]; managementAvailable?: boolean; managementConfigured?: boolean; source?: string; detail?: string; localAvailable?: boolean; login?: Login; catalogError?: string }
interface Rpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> }
type Translate = (key: TextKey) => string;
interface Props { rpc: Rpc; t: Translate; openConfiguration?: () => Promise<void> }
async function call<T>(rpc: Rpc, method: string, payload: unknown): Promise<T> {
  const response = await rpc.call('/api', `vsp-providers.${method}`, payload);
  if (!response.ok) throw new Error(response.error?.code ?? 'operationFailed');
  return response.value as T;
}
function translateError(t: Translate, error: unknown): string {
  const key = error instanceof Error ? error.message : 'operationFailed';
  return Object.hasOwn(zh, key) ? t(key as TextKey) : t('operationFailed');
}
function time(value: number): string { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value); }
const ACCOUNTS_CACHE_KEY = 'accounts';
const ACCOUNTS_CACHE_MS = 2 * 60_000;
type Tone = 'ok' | 'off' | 'error';
function methodText(account: Account, t: Translate): string {
  return t(account.source === 'local-cli' ? 'local' : account.method === 'external' ? 'externalAccount' : account.method === 'api-key' ? 'apiKey' : 'subscription');
}
type AccountGroup = { provider: string; name: string; baseURL?: string; services?: { id: string; label: string }[]; accounts: Account[] };
function groupByRelay(directory: readonly RelayGroup[], accounts: readonly Account[]): AccountGroup[] {
  if (!directory.length) return groupByProvider(accounts);
  return directory.map(relay => ({
    provider: relay.id,
    name: providerDisplayName(relay.id, relay.name),
    baseURL: relay.baseURL,
    services: [...new Map(relay.accounts.flatMap(account => account.services).map(service => [service.id, service])).values()],
    accounts: relay.accounts.map(item => {
      const current = accounts.find(account => account.id === item.id) ?? accounts.find(account => item.providerIds.includes(account.provider) && account.id === account.provider);
      return { ...item, ...current, id: current?.id ?? item.id, provider: current?.provider ?? item.provider, label: item.label, baseURL: item.baseURL, channels: item.channels, services: item.services, capabilities: item.capabilities, method: current?.method ?? 'external', revision: current?.revision ?? 0, connected: current?.connected ?? false, connectionState: current?.connectionState ?? (current ? undefined : 'unknown'), usageAvailable: current?.usageAvailable ?? false } as Account;
    }),
  }));
}
function groupByProvider(accounts: readonly Account[]) {
  const groups: { provider: string; name: string; accounts: Account[] }[] = [];
  for (const account of accounts) {
    let group = groups.find(item => item.provider === account.provider);
    if (!group) { group = { provider: account.provider, name: providerDisplayName(account.provider), accounts: [] }; groups.push(group); }
    group.accounts.push(account);
  }
  return groups;
}

/** One account: the row carries the quota data, the folded part the account's own operations. */
function AccountRow({ account, rpc, t, openConfiguration, reload, quota }: Props & { account: Account; reload: () => Promise<void>; quota?: QuotaCardView }) {
  const [pairing, setPairing] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [answer, setAnswer] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const [managementKey, setManagementKey] = useState(false);
  const [open, setOpen] = useState(false);
  const pending = account.login?.state === 'pending';
  const failed = account.login?.state === 'failed';
  const forced = pending || failed || !!error || !!notice || editingKey;
  useEffect(() => { if (forced) setOpen(true); }, [forced]);
  async function action(operation: string, value?: string) {
    setBusy(operation); setError(''); setNotice('');
    try {
      await call(rpc, operation, { provider: account.provider, accountId: account.id, attempt: account.login?.id, value });
      setAnswer(''); setConfirm(false); setEditingKey(false);
      if (operation === 'catalog') setNotice(t('catalogDone'));
      await reload();
    } catch (error) { setError(translateError(t, error)); }
    finally { setBusy(''); }
  }
  const name = providerDisplayName(account.provider, account.label);
  const tone: Tone = account.connected ? failed ? 'error' : 'ok' : 'off';
  const state = t(account.connectionState === 'unknown' ? 'connectionUnknown' : account.connectionState === 'configured' ? 'configured' : account.connectionState === 'unconfigured' ? 'unconfigured' : account.connected ? account.method === 'api-key' ? 'configured' : 'connected' : 'disconnected');
  const connect = !account.connected && !pending
    ? account.method === 'oauth'
      ? <button className="vsp-button vsp-primary" disabled={!!busy} onClick={() => void action('login')}>{t('login')}</button>
      : account.method === 'api-key'
        ? <button className="vsp-button vsp-primary" disabled={!!busy} onClick={() => { setManagementKey(false); setEditingKey(true); }}>{t('configure')}</button>
        : null
    : null;
  return <li className="vsp-row" data-state={tone}>
    <span className="vsp-row-label" title={name}>{name}</span>
    <span className={`vsp-row-state vsp-row-state-${tone}`}>{state}</span>
    <div className="vsp-row-data">
      {account.services?.map(service => <span className="vsp-service-tag" key={`service-${service.id}`}>{service.label}</span>)}
      {quota ? <QuotaReadings card={quota} t={key => t(key as TextKey)} /> : account.connected ? <span className="vsp-row-note">{t('quotaNotConfigured')}</span> : account.detail && Object.hasOwn(zh, account.detail) ? <span className="vsp-row-note">{t(account.detail as TextKey)}</span> : null}
      {quota?.pairing === 'pending' && <button className="vsp-button" onClick={() => setPairing(value => !value)}>{t('quotaPair')}</button>}
      {pairing && quota && <QuotaBindingForm rpc={rpc} cardId={quota.id} t={key => t(key as TextKey)} onClose={() => setPairing(false)} />}
    </div>
    <div className="vsp-row-actions">
      {openConfiguration && <button type="button" className="vsp-button" onClick={() => { void openConfiguration().catch(error => setError(translateError(t, error))); }}>{t('providerSettings')}</button>}
      {quota && <button className="vsp-button" onClick={() => void getQuotaStore(rpc).refresh(quota.id)}>{t('quotaRefresh')}</button>}
      {connect}
      <button type="button" className="vsp-row-toggle" aria-expanded={open} aria-label={`${t('rowActions')} ${name}`} onClick={() => setOpen(value => !value)}>⋯</button>
    </div>
    {open && <div className="vsp-row-detail">
      <div className="vsp-row-meta">
        <span>{methodText(account, t)}</span>
        {account.baseURL && <span>{account.baseURL}</span>}
        {account.channels?.map(channel => <span key={`channel-${channel}`}>{channel}</span>)}
        {account.services?.map(service => <span key={`service-${service.id}`}>{service.label}</span>)}
        {account.capabilities?.map(capability => <span key={`model-${capability.model}`}>{modelDisplayName(capability.model, capability)}{capability.efforts.length ? ` · ${capability.efforts.join('/')}` : ''}</span>)}
        {notice && <span role="status">{notice}</span>}
        {account.catalogError && <span>{t(account.catalogError === 'catalogStale' ? 'catalogStale' : 'catalogUnavailable')}</span>}
        {account.method === 'external' && !account.connected && <span>{t('cpaNote')}</span>}
        {account.provider === 'xiaomi-token-plan-cn' && <a className="vsp-console" href="https://platform.xiaomimimo.com/token-plan" target="_blank" rel="noreferrer">{t('openConsole')} ↗</a>}
      </div>
      {error && <div className="vsp-message vsp-error" role="alert">{error}</div>}
      {failed && <div className="vsp-message vsp-error" role="alert">{t('loginFailed')}</div>}
      <div className="vsp-actions">
        {account.localAvailable && !pending && !account.connected && <button className="vsp-button" disabled={!!busy} onClick={() => void action('reuse')}>{t('reuse')}</button>}
        {account.managementAvailable && !editingKey && <button className="vsp-button" disabled={!!busy} onClick={() => { setManagementKey(true); setEditingKey(true); }}>{t(account.managementConfigured ? 'relayUpdateManagement' : 'relayConfigureManagement')}</button>}
        {account.method === 'api-key' && !editingKey && <button className="vsp-button" disabled={!!busy} onClick={() => { setManagementKey(false); setEditingKey(true); }}>{t(account.connected ? 'updateKey' : 'configure')}</button>}
        {account.connected && account.provider === 'devin' && <button className="vsp-button" disabled={!!busy} onClick={() => void action('catalog')}>{t('catalog')}</button>}
        {account.connected && account.method === 'oauth' && !pending && <button className="vsp-button vsp-subtle" disabled={!!busy} onClick={() => void action('login')}>{t('relogin')}</button>}
        {account.connected && account.method === 'oauth' && !confirm && <button className="vsp-button vsp-subtle" onClick={() => setConfirm(true)}>{t('logout')}</button>}
        {confirm && <><button className="vsp-button vsp-danger" disabled={!!busy} onClick={() => void action('logout')}>{t('confirmLogout')}</button><button className="vsp-button" onClick={() => setConfirm(false)}>{t('cancel')}</button></>}
      </div>
      {editingKey && <form className="vsp-login" onSubmit={event => { event.preventDefault(); void action(managementKey ? 'setManagementKey' : 'setKey', answer); }}><label htmlFor={`vsp-key-${account.id ?? account.provider}`}>{t(managementKey ? 'relayManagementKey' : 'keyPlaceholder')}</label><input id={`vsp-key-${account.id ?? account.provider}`} type="password" autoComplete="off" value={answer} onChange={event => setAnswer(event.target.value)} /><div className="vsp-actions"><button className="vsp-button vsp-primary" disabled={!answer.trim() || !!busy}>{t('save')}</button><button className="vsp-button" type="button" onClick={() => { setEditingKey(false); setAnswer(''); }}>{t('cancel')}</button></div></form>}
      {pending && <form className="vsp-login" onSubmit={event => { event.preventDefault(); void action('answer', answer); }}>
        <strong>{t('awaiting')}</strong>
        {account.login?.notice?.url && <a href={account.login.notice.url} target="_blank" rel="noreferrer">{t('openAuth')} ↗</a>}
        {account.login?.notice?.code && <code>{account.login.notice.code}</code>}
        {account.login?.prompt && <>
          <label htmlFor={`vsp-code-${account.id ?? account.provider}`}>{account.login.prompt.message || t('code')}</label>
          {account.login.prompt.kind === 'select' ? <select id={`vsp-code-${account.id ?? account.provider}`} value={answer} onChange={event => setAnswer(event.target.value)}><option value="">—</option>{account.login.prompt.options?.map(option => <option value={option.id} key={option.id}>{option.label}</option>)}</select> : <input id={`vsp-code-${account.id ?? account.provider}`} type={account.login.prompt.kind === 'secret' ? 'password' : 'text'} autoComplete="off" value={answer} onChange={event => setAnswer(event.target.value)} />}
          <button className="vsp-button vsp-primary" type="submit" disabled={!answer || !!busy}>{t('submit')}</button>
        </>}
        <button className="vsp-button" type="button" onClick={() => void action('cancel')} disabled={!!busy}>{t('cancel')}</button>
      </form>}
    </div>}
  </li>;
}

export function Accounts({ rpc, t, openConfiguration }: Props) {
  const [accounts, setAccounts] = useState<Account[]>(() => readViewCache<Account[]>(ACCOUNTS_CACHE_KEY, ACCOUNTS_CACHE_MS)?.value ?? []);
  const [directory, setDirectory] = useState<RelayGroup[]>([]);
  const [cachedAt, setCachedAt] = useState<number | undefined>(() => readViewCache<Account[]>(ACCOUNTS_CACHE_KEY, ACCOUNTS_CACHE_MS)?.savedAt);
  const lastSuccessfulAt = useRef<number | undefined>(undefined);
  const [error, setError] = useState('');
  const { store: quotaStore, view: quotas, refreshing: quotaRefreshing, error: quotaError } = useQuotaStore(rpc);
  const updatedAt = quotas?.now;
  const [refreshing, setRefreshing] = useState(false);
  const reload = useCallback(async () => {
    try {
      const next = await call<Account[]>(rpc, 'status', {});
      let topology: RelayGroup[] = [];
      try { topology = await call<RelayGroup[]>(rpc, 'relayDirectory', {}); } catch { /* Older hosts keep the provider-grouped account view. */ }
      const at = Date.now(); lastSuccessfulAt.current = at;
      writeViewCache(ACCOUNTS_CACHE_KEY, next, at); setAccounts(next); setDirectory(topology); setCachedAt(undefined); setError('');
    }
    catch (error) { setError(translateError(t, error)); setCachedAt(current => current ?? lastSuccessfulAt.current); }
  }, [rpc, t]);
  useEffect(() => { void reload(); }, [reload]);
  const pending = accounts.some(account => account.login?.state === 'pending');
  useEffect(() => { if (!pending) return; const timer = setInterval(() => void reload(), 1000); return () => clearInterval(timer); }, [pending, reload]);
  const groups = useMemo(() => groupByRelay(directory, accounts), [directory, accounts]);
  const [showUnconfigured, setShowUnconfigured] = useState(false);
  const visibleGroups = groups.map(group => ({ ...group, accounts: group.accounts.filter(account => account.configured !== false || account.connected || account.login?.state === 'pending') })).filter(group => group.accounts.length);
  const unconfiguredGroups = groups.map(group => ({ ...group, accounts: group.accounts.filter(account => account.configured === false && !account.connected && account.login?.state !== 'pending') })).filter(group => group.accounts.length);
  async function refreshAll() {
    setRefreshing(true);
    await Promise.all([reload(), quotaStore.refresh()]);
    setRefreshing(false);
  }
  return <section className="vsp-providers">
    <div className="vsp-list-head">
      {updatedAt !== undefined && <span className="vsp-list-updated">{t('updated')} {time(updatedAt)}</span>}
      <button className="vsp-button" disabled={refreshing || quotaRefreshing} onClick={() => void refreshAll()}>{refreshing ? t('refreshing') : t('refresh')}</button>
    </div>
    {cachedAt !== undefined && <p className="vsp-list-note" role="status">{t('showingCache')} · {t('updated')} {time(cachedAt)}</p>}
    {(error || quotaError) && <p className="vsp-message vsp-error" role="alert">{error || t('usageFailed')}</p>}
    {!accounts.length && !error && <p role="status">{t('loading')}</p>}
    {visibleGroups.map(group => <section className="vsp-group" key={group.provider}>
      <h3 className="vsp-group-title">{group.name}</h3>
      {group.baseURL && <div className="vsp-row-meta"><span>{group.baseURL}</span></div>}
      <ul className="vsp-rows">{group.accounts.map(account => <AccountRow key={`${account.id ?? account.provider}:${account.revision}`} account={account} rpc={rpc} t={t} openConfiguration={openConfiguration} reload={reload} quota={quotas?.cards.find(card => card.id === (account.id ?? account.provider))} />)}</ul>
    </section>)}
    {unconfiguredGroups.length > 0 && <section className="vsp-unconfigured">
      <button type="button" className="vsp-button" aria-expanded={showUnconfigured} aria-controls="vsp-unconfigured-accounts" onClick={() => setShowUnconfigured(open => !open)}>{t('unconfigured')}</button>
      {showUnconfigured && <div id="vsp-unconfigured-accounts">{openConfiguration && <button className="vsp-button" onClick={() => { void openConfiguration().catch(error => setError(translateError(t, error))); }}>{t('openProviderConfiguration')}</button>}{unconfiguredGroups.map(group => <section className="vsp-group" key={group.provider}>
        <h3 className="vsp-group-title">{group.name}</h3>
        {group.baseURL && <div className="vsp-row-meta"><span>{group.baseURL}</span></div>}
        <ul className="vsp-rows">{group.accounts.map(account => <AccountRow key={`${account.id ?? account.provider}:${account.revision}`} account={account} rpc={rpc} t={t} openConfiguration={openConfiguration} reload={reload} quota={quotas?.cards.find(card => card.id === (account.id ?? account.provider))} />)}</ul>
      </section>)}</div>}
    </section>}
  </section>;
}

interface ClientContext extends ModelPickerContext {
  on(event: 'connection/reset', callback: () => void): () => void;
  effect(setup: () => (() => void), label?: string): void;
  get(key: string): unknown;
  locale: { register(namespace: string, values: unknown): () => void; bind(namespace: string): Translate };
  slots: { inject(name: string, factory: () => unknown): void; register(config: unknown, component: React.ComponentType<any>): unknown };
}
export const inject = ['slots', 'connection', 'locale', 'layout', 'remote', 'remote.session', 'remote.settings', 'sessions'];
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('vsp.providers', { zh, en }), 'VSP: account translations');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-providers'; style.textContent = styles; document.head.append(style); return () => style.remove(); }, 'VSP: account styles');
  const t = ctx.locale.bind('vsp.providers');
  ctx.effect(() => ctx.locale.register('vsp.status', { zh: statusZh, en: statusEn }), 'VSP: status board translations');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-providers-status'; style.textContent = statusBoardCss; document.head.append(style); return () => style.remove(); }, 'VSP: status board styles');
  const connection = ctx.get('connection') as { rpc: Rpc };
  ctx.on('connection/reset', () => getQuotaStore(connection.rpc).reconnect());
  const remote = ctx.get('remote') as { settings: SettingsRemote };
  // Settings › Models (spec 04-modules §4.2) replaces the old accounts page; login and key actions live in the source detail.
  ctx.effect(() => ctx.locale.register('vsp.settings-models', { zh: modelsZh, en: modelsEn }), 'VSP: settings models translations');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'vsp-providers-settings-models'; style.textContent = modelsCss; document.head.append(style); return () => style.remove(); }, 'VSP: settings models styles');
  const modelsT = (key: ModelsKey) => ctx.locale.bind('vsp.settings-models')(key as TextKey);
  // `remote.settings` resolves only once the Settings remote is served; read it per call, never during apply.
  const settingsRemote: SettingsRemote = {
    describe: () => remote.settings.describe(),
    mutate: (ns, ops, expectedRevision) => remote.settings.mutate(ns, ops, expectedRevision),
  };
  // Fallback link when the catalog component is unavailable: the Status page's models view.
  const openCatalog = (sourceId: string) => { (ctx.get('layout') as { selectPanel(id: string): void }).selectPanel('vsp-console'); window.location.hash = `models/source:${encodeURIComponent(sourceId)}`; };
  const openStatus = () => { (ctx.get('layout') as { selectPanel(id: string): void }).selectPanel('vsp-console'); };
  // Catalog editing is the Status page's component (VSP-031), embedded for the source being edited.
  const renderCatalog = (source: { id: string; name: string }, onApplied: () => void) => (
    <CatalogOperations rpc={connection.rpc} t={createStatusT(ctx.locale.bind('vsp.status') as (key: string) => string)} sources={[source]} sourceId={source.id} onApplied={onApplied} />
  );
  const ModelsSection = () => <ModelsPage rpc={connection.rpc} settings={settingsRemote} t={modelsT} openCatalog={openCatalog} openStatus={openStatus} renderCatalog={renderCatalog} />;
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'vsp-models', order: 10, label: () => modelsT('nav') }, ModelsSection));
  // The read-only status board replaces the v3 console in the same main slot; configuration lives in Settings.
  const statusLookup = ctx.locale.bind('vsp.status') as (key: string) => string;
  const statusT = createStatusT(statusLookup);
  const StatusPanel = () => <main className="vst-main-slot"><StatusBoard rpc={connection.rpc} t={statusT} maintenance={() => ctx.get('maintenance')} /></main>;
  const StatusIcon = ({ size }: { size: number }) => <IconGaugeOutlineRegular size={size} />;
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'vsp-console' }, StatusPanel));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'vsp-console', order: -20, label: () => statusLookup('nav') }, StatusIcon));
  installModelPicker(ctx);
  installRouteVisibility(ctx);
  installTechnicalResults(ctx, typeof __VSP_NATIVE_TOOL_CSS__ === 'string' ? __VSP_NATIVE_TOOL_CSS__ : '');
  const ReturnLink = ({ wide }: { wide: boolean }) => <PortalReturnLink wide={wide} rpc={connection.rpc} origin={location.origin} fallbackLabel={t('back')} />;
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'vsp-return', order: 90 }, ReturnLink));
}
