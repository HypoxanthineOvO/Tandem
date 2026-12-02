/**
 * Settings › Models footer (`settings.models.footer`): external sources the
 * Models page does not configure — accounts and routing sources whose
 * provider is absent from `llm.listConfigurableProviders()`, such as an ACP
 * agent or an OAuth-only service — and, folded, the quota readings with a link
 * to the Status page. The external card renders only when that list is
 * non-empty, so a fresh install shows no external-source chrome.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { Button, ErrorState, StatusBadge } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConsoleV3View } from '../../console-v3-contract.js';
import { modelDisplayName, providerDisplayName } from '../../model-display-name.js';
import { accountAction, ModelsError, readAccounts, readModels, type AccountStatus, type ModelsRpc } from './rpc.js';
import { fmt, NoticeLine, type ModelsTranslate, type Notice } from './shared.js';
import { QuotaTab } from './QuotaTab.js';

/** Dependencies the plugin supplies from its apply closure. */
export interface ModelsFooterDeps {
  rpc: ModelsRpc;
  t: ModelsTranslate;
  /** Provider route ids the Models page configures (`llm.listConfigurableProviders`). */
  listConfigurable: () => Promise<readonly string[]>;
  /** Open the Status page. */
  openStatus: () => void;
  /** Open Status › Models filtered to one source. */
  openCatalog: (sourceId: string) => void;
  /** Subscribe to Host invalidations; returns the unsubscribe. */
  subscribe?: ((reload: () => void) => () => void) | undefined;
}

/** One external source as the footer lists it. */
export interface ExternalSource {
  id: string;
  name: string;
  account: AccountStatus | undefined;
  models: string[];
}

/**
 * Select the sources the Models page cannot configure. A routing source is listed only with runtime evidence:
 * at least one model the catalog serves through it (`available` with the source in `effectiveSources`);
 * template sources from the bundled routing defaults have none on a clean install.
 * @param accounts - `vsp-providers.status` rows.
 * @param view - routing view, when it could be read.
 * @param configurable - provider route ids the Models page configures.
 * @returns configured or connected accounts, then runtime-served routing sources, outside that list.
 */
export function externalSources(accounts: readonly AccountStatus[], view: ConsoleV3View | undefined, configurable: ReadonlySet<string>): ExternalSource[] {
  const outside = (id: string | undefined) => id === undefined || !configurable.has(id);
  const served = (view?.models ?? []).filter(model => model.available);
  const modelsOf = (sourceId: string, providers: readonly string[]) => served.flatMap(model => model.effectiveSources.some(source => source === sourceId
    || (model.implementations[source] !== undefined && providers.includes(model.implementations[source]!.provider))) ? [modelDisplayName(model.id, model)] : []);
  const result: ExternalSource[] = [];
  const seen = new Set<string>();
  for (const account of accounts) {
    const id = account.id ?? account.provider;
    if (!outside(account.provider) || !outside(account.id) || seen.has(id)) continue;
    if (account.configured === false && !account.connected && account.login?.state !== 'pending') continue;
    seen.add(id); seen.add(account.provider);
    result.push({ id, name: providerDisplayName(account.provider, account.label), account, models: modelsOf(id, [account.provider]) });
  }
  for (const source of view?.sources ?? []) {
    if (!source.enabled || seen.has(source.id)) continue;
    const runtime = served.filter(model => model.effectiveSources.includes(source.id) && model.implementations[source.id] !== undefined);
    const providers = [...new Set(runtime.map(model => model.implementations[source.id]!.provider))];
    if (!providers.length || providers.some(provider => !outside(provider)) || providers.some(provider => seen.has(provider))) continue;
    seen.add(source.id);
    result.push({ id: source.id, name: source.displayName ?? (source.name !== source.id ? source.name : providerDisplayName(source.id)), account: undefined, models: modelsOf(source.id, providers) });
  }
  return result;
}

/**
 * Render the Models footer.
 * @param props - the plugin's dependencies.
 * @returns the footer content.
 */
export function ModelsFooter({ rpc, t, listConfigurable, openStatus, openCatalog, subscribe }: ModelsFooterDeps) {
  const [sources, setSources] = useState<ExternalSource[]>([]);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [quotaOpen, setQuotaOpen] = useState(false);
  const quotaId = useId();
  const load = useCallback(async () => {
    const [accounts, view, configurable] = await Promise.allSettled([readAccounts(rpc), readModels(rpc), listConfigurable()]);
    // Any read failure leaves the external list undecided: keep the last good list and report the failure.
    const failed = [accounts, view, configurable].flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : []));
    if (failed.length > 0) {
      setLoadError(failed.map(error => (error instanceof ModelsError ? error.detail : error instanceof Error ? error.message : String(error))).join('\n'));
      return;
    }
    setSources(externalSources((accounts as PromiseFulfilledResult<AccountStatus[]>).value,
      (view as PromiseFulfilledResult<ConsoleV3View>).value,
      new Set((configurable as PromiseFulfilledResult<readonly string[]>).value)));
    setLoadError(undefined);
  }, [rpc, listConfigurable]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribe?.(() => { void load(); }), [subscribe, load]);
  const pending = sources.some(source => source.account?.login?.state === 'pending');
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => { void load(); }, 1000);
    return () => clearInterval(timer);
  }, [pending, load]);

  return (
    <div className="vspm-footer">
      {loadError !== undefined && (
        <ErrorState layout="inline" message={t('footer.loadError')} details={loadError}
          actions={[{ label: t('error.retry'), onClick: () => { void load(); } }]} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
      )}
      {sources.length > 0 && (
        <section className="vspm-group">
          <h3 className="vspm-group-title">{t('footer.external')}</h3>
          <p className="vspm-hint">{t('footer.externalHint')}</p>
          <div className="vspm-card">
            {sources.map(source => <ExternalRow key={source.id} source={source} rpc={rpc} t={t} reload={load} openCatalog={openCatalog} />)}
          </div>
        </section>
      )}
      <div className="vspm-footer-bar">
        <button type="button" className="vspm-disclosure" aria-expanded={quotaOpen} aria-controls={quotaId} onClick={() => setQuotaOpen(open => !open)}>
          <span className="vspm-disclosure-mark" aria-hidden="true">{quotaOpen ? '▾' : '▸'}</span>
          {t('footer.quota')}
        </button>
        <button type="button" className="vspm-link" onClick={openStatus}>{t('footer.openStatus')}</button>
      </div>
      {quotaOpen && <div id={quotaId}><QuotaTab rpc={rpc} t={t} /></div>}
    </div>
  );
}

function ExternalRow({ source, rpc, t, reload, openCatalog }: { source: ExternalSource; rpc: ModelsRpc; t: ModelsTranslate; reload: () => Promise<void>; openCatalog: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [done, setDone] = useState(false);
  const account = source.account;
  const run = async (operation: 'login' | 'reuse' | 'catalog') => {
    if (!account) return;
    setBusy(true); setNotice(undefined); setDone(false);
    try {
      await accountAction(rpc, operation, account);
      if (operation === 'catalog') setDone(true);
    } catch (error) {
      setNotice({ tone: 'error', text: t('footer.actionFailed'), detail: error instanceof ModelsError ? error.detail : String(error) });
    } finally {
      await reload();
      setBusy(false);
    }
  };
  const connected = account === undefined ? true : account.connected;
  const pending = account?.login?.state === 'pending';
  return (
    <div className="vspm-row vspm-row-tall">
      <div className="vspm-row-main vspm-row-static">
        <span className="vspm-row-text">
          <span className="vspm-row-title">
            <span className="vspm-row-name">{source.name}</span>
            {account !== undefined && (connected
              ? <span className="vspm-tag">{t('footer.connected')}</span>
              : <StatusBadge state={account.login?.state === 'failed' ? 'failed' : 'disconnected'} label={t(account.login?.state === 'failed' ? 'badge.loginFailed' : 'footer.disconnected')} />)}
          </span>
          <span className="vspm-row-sub">{[source.models.length ? fmt(t('footer.models'), { count: source.models.length }) : undefined, account?.baseURL].filter(Boolean).join(' · ')}</span>
          {pending && account?.login?.notice?.url && <a className="vspm-link" href={account.login.notice.url} target="_blank" rel="noreferrer">{t('detail.openAuth')}</a>}
          {pending && account?.login?.notice?.code && <code className="vspm-code">{account.login.notice.code}</code>}
          {done && <span className="vspm-row-sub" role="status">{t('footer.catalogDone')}</span>}
          <NoticeLine notice={notice} t={t} />
        </span>
      </div>
      <span className="vspm-row-actions">
        {account?.localAvailable && !connected && !pending && <Button variant="outline" size="sm" disabled={busy} onClick={() => { void run('reuse'); }}>{t('footer.reuse')}</Button>}
        {account?.method === 'oauth' && !connected && !pending && <Button variant="outline" size="sm" disabled={busy} onClick={() => { void run('login'); }}>{t('footer.login')}</Button>}
        {account !== undefined && connected && account.provider === 'devin' && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void run('catalog'); }}>{t('footer.catalog')}</Button>}
        <button type="button" className="vspm-link" onClick={() => openCatalog(source.id)}>{t('card.catalog.edit')}</button>
      </span>
    </div>
  );
}
