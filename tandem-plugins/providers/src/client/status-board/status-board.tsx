/**
 * Read-only status board (04-modules §5, formerly the VSP console): Quota (default) · Success rate ·
 * Models. The page body is the only main scroll container (H-3); the detail panel is the side
 * panel exception. Configuration lives in Settings; this page links there.
 *
 * Requests: the console projection and the maintenance status are read on entry, on manual refresh
 * and once when the page returns to the foreground. Quota polling stays in the shared quota store
 * (visible-only, 60 s). Source health is read when its tab (or the models tab) is shown.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button, ErrorState, GlyphButton, IconChevronLeftOutlineRegular, IconCloseOutlineRegular, IconEllipsisOutlineRegular, IconRefreshOutlineRegular,
  Menu, PushPage, Skeleton, SkeletonGate, Tabs, useIsPhoneLayout,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { SourceHealthAttempt } from '../../source-health-attempts.js';
import { ChannelAttempts } from './attempts.js';
import type { ConsoleV3View } from '../../console-v3-contract.js';
import { modelDisplayName, providerDisplayName } from '../../model-display-name.js';
import { useQuotaStore } from '../use-quota-store.js';
import {
  maintenanceOpener, maintenanceStatusSeat, normalizeLifecycle, peekConsoleCache, peekLifecycleCache,
  readConsole, readLifecycleStatus, type LifecycleStatus, type StatusRpc,
} from './data-sources.js';
import type { StatusT } from './locales.js';
import { buildModelRows, groupModelRows } from './model-view.js';
import { sourceLabel } from './source-name.js';
import { activityByModel, ModelDetail, ModelsTab, rowActivity } from './models.js';
import { QuotaTab, SourceDetail, useAccountsCache } from './quota.js';
import { buildStatusQuotaRows, type StatusQuotaRows } from './quota-view.js';
import { ChannelSummary, SuccessTab, useSourceHealth, type ChannelRow, type HealthNames } from './success.js';

export type StatusTab = 'quota' | 'success' | 'models';
const TAB_KEY = 'vsp-providers.status.tab.v1';
const EMPTY_QUOTA: StatusQuotaRows = { mode: 'legacy', rows: [], unconfigured: [] };
/** Settings routes owned by fe-settings (`#/settings/<page>`). */
export const SETTINGS_MODELS_HASH = '#/settings/models';
export const SETTINGS_RUN_HASH = '#/settings/run';
/** Hash prefix Settings writes to open Status › Models on one source's catalog (`#models/source:<encoded id>`). */
export const CATALOG_HASH_PREFIX = '#models/source:';
/** DOM event fired by Settings extensions so an already-mounted StatusBoard reloads console and quota data. */
export const STATUS_REFRESH_EVENT = 'vsp-providers:status-refresh';

type Detail = { kind: 'source'; id: string } | { kind: 'channel'; row: ChannelRow; attempt?: SourceHealthAttempt } | { kind: 'model'; id: string };

/** One request to open a source's catalog; `revision` changes on every request, even for the same source. */
export interface CatalogTarget { sourceId: string; revision: number }

/**
 * Parse a catalog navigation hash.
 * @param hash - `location.hash`, with or without the leading `#`.
 * @returns the decoded source id, or undefined when the hash is not a catalog target.
 */
export function parseCatalogHash(hash: string): string | undefined {
  const value = hash.startsWith('#') ? hash : `#${hash}`;
  if (!value.startsWith(CATALOG_HASH_PREFIX)) return undefined;
  try {
    const id = decodeURIComponent(value.slice(CATALOG_HASH_PREFIX.length));
    return id === '' ? undefined : id;
  } catch { return undefined; }
}

/** Read the catalog target from the current hash and remove it so a later mount or tab change is not redirected again. */
function consumeCatalogHash(): string | undefined {
  const sourceId = parseCatalogHash(location.hash);
  if (sourceId === undefined) return undefined;
  try { history.replaceState(history.state, '', `${location.pathname}${location.search}`); } catch { /* history blocked: the target is still applied once per hash change */ }
  return sourceId;
}

function readTab(): StatusTab {
  try { const value = sessionStorage.getItem(TAB_KEY); return value === 'success' || value === 'models' ? value : 'quota'; } catch { return 'quota'; }
}

function updatedText(at: number | undefined, now: number, t: StatusT): string {
  if (at === undefined) return '';
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  return minutes < 1 ? t('updatedJust') : minutes < 60 ? t('updatedMinutes', { n: minutes }) : t('updatedHours', { n: Math.floor(minutes / 60) });
}

/** Non-blocking banner while a maintenance batch is pausing or ready (H-6: absent otherwise). */
export function MaintenanceBanner({ status, t, onOpen }: { status: LifecycleStatus | undefined; t: StatusT; onOpen: () => void }) {
  if (!status) return null;
  const draining = status.state === 'requested' || status.state === 'draining' || status.state === 'blocked';
  if (!draining && status.state !== 'ready') return null;
  return <div className="vst-banner" role="status">
    <span>{t(draining ? 'maintenanceDraining' : 'maintenanceReady', { safe: status.safe, total: status.total })}</span>
    {status.total > 0 && <span className="vst-bar vst-banner-bar" aria-hidden="true"><span className="vst-fill" style={{ width: `${String(Math.round(status.safe / status.total * 100))}%` }} /></span>}
    <Button variant="ghost" size="sm" onClick={onOpen}>{t('maintenanceOpen')}</Button>
  </div>;
}

function BoardSkeleton() {
  return <div className="vst-skeleton">{Array.from({ length: 6 }, (_, index) => <div key={index} className="vst-skeleton-row"><Skeleton width="28%" /><Skeleton width="18%" /><Skeleton width="18%" /><Skeleton width="18%" /></div>)}</div>;
}

/**
 * The status board page.
 * @param props.rpc - authenticated connection RPC.
 * @param props.t - status-namespace translator.
 * @param props.navigate - hash navigation into Settings (defaults to `location.hash`).
 * @param props.maintenance - returns the optional fe-settings maintenance service (COMMON item 19).
 */
export function StatusBoard({ rpc, t, navigate = hash => { location.hash = hash; }, maintenance }: {
  rpc: StatusRpc; t: StatusT; navigate?: (hash: string) => void; maintenance?: () => unknown;
}) {
  const cached = useMemo(() => peekConsoleCache(rpc), [rpc]);
  const [view, setView] = useState<ConsoleV3View | undefined>(cached?.value);
  const [readAt, setReadAt] = useState<number | undefined>(cached?.fetchedAt);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [lifecycle, setLifecycle] = useState<LifecycleStatus | undefined>(() => peekLifecycleCache(rpc));
  const [initialTarget] = useState(() => parseCatalogHash(location.hash));
  const [catalogTarget, setCatalogTarget] = useState<CatalogTarget | undefined>(() => initialTarget === undefined ? undefined : { sourceId: initialTarget, revision: 1 });
  const [tab, setTabState] = useState<StatusTab>(() => initialTarget === undefined ? readTab() : 'models');
  const [detail, setDetail] = useState<Detail | undefined>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [healthToken, setHealthToken] = useState(0);
  const phone = useIsPhoneLayout();
  const quota = useQuotaStore(rpc, tab === 'quota' || detail?.kind === 'source');
  const accounts = useAccountsCache(rpc);
  const health = useSourceHealth(rpc, tab === 'success' || tab === 'models', healthToken);

  const loadConsole = useCallback(async (force = false) => {
    const result = await readConsole(rpc, force);
    if (result.ok) { const at = Date.now(); setView(result.value); setReadAt(at); setError(undefined); }
    else setError(result.code);
  }, [rpc]);
  const service = maintenance?.();
  const statusSeat = maintenanceStatusSeat(service);
  const openMaintenance = maintenanceOpener(service);
  useEffect(() => {
    if (!statusSeat) return;
    const update = () => setLifecycle(normalizeLifecycle(statusSeat.getSnapshot()));
    update();
    return statusSeat.subscribe(update);
  }, [statusSeat]);
  const loadLifecycle = useCallback(async (force = false) => {
    // The fe-settings service pushes status; the GET is only the fallback without it (TODO(fe-settings)).
    if (statusSeat) return;
    const result = await readLifecycleStatus(undefined, force, rpc);
    // A failed maintenance read hides the banner; it never blocks the board.
    setLifecycle(result.ok ? result.value : undefined);
  }, [statusSeat, rpc]);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        loadConsole(true),
        loadLifecycle(true),
        tab === 'quota' ? quota.store.refresh() : undefined,
        accounts.invalidate(),
        health.reload(true),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [loadConsole, loadLifecycle, quota.store, accounts, health, tab]);

  useEffect(() => {
    if (!peekConsoleCache(rpc)?.fresh) void loadConsole();
    if (!peekLifecycleCache(rpc)) void loadLifecycle();
  }, [rpc, loadConsole, loadLifecycle]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (!peekConsoleCache(rpc)?.fresh) {
        void loadConsole();
        void loadLifecycle();
        setHealthToken(token => token + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [rpc, loadConsole, loadLifecycle]);

  const setTab = (next: StatusTab) => { setTabState(next); setDetail(undefined); try { sessionStorage.setItem(TAB_KEY, next); } catch { /* storage blocked: keep the in-memory tab */ } };
  useEffect(() => {
    const open = () => {
      const sourceId = consumeCatalogHash();
      if (sourceId === undefined) return;
      setTabState('models'); setDetail(undefined);
      try { sessionStorage.setItem(TAB_KEY, 'models'); } catch { /* storage blocked: keep the in-memory tab */ }
      setCatalogTarget(current => ({ sourceId, revision: (current?.revision ?? 0) + 1 }));
      void loadConsole(true);
    };
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, [loadConsole]);
  useEffect(() => {
    const onRefresh = () => {
      void loadConsole(true);
      void quota.store.refresh();
    };
    window.addEventListener(STATUS_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(STATUS_REFRESH_EVENT, onRefresh);
  }, [loadConsole, quota.store]);
  const now = quota.now;
  const quotaPending = quota.refreshing;
  const quotaRows = useMemo(() => view ? buildStatusQuotaRows(view.sources, quota.view?.cards, view.models, quotaPending, quota.view?.snapshotUpdatedAt !== undefined) : EMPTY_QUOTA, [view, quota.view, quotaPending]);
  const modelRows = useMemo(() => view ? groupModelRows(buildModelRows(view.models, view.sources)) : [], [view]);
  const names: HealthNames = useMemo(() => {
    const sources = new Map(view?.sources.map(source => [source.id, sourceLabel(source)]));
    const models = new Map(view?.models.map(model => [model.id, modelDisplayName(model.id, { name: model.name })]));
    return { source: id => sources.get(id) ?? providerDisplayName(id), model: id => models.get(id) ?? modelDisplayName(id) };
  }, [view]);
  const catalogSources = useMemo(() => (view?.sources ?? []).filter(source => !source.hidden).map(source => ({ id: source.id, name: names.source(source.id) })), [view, names]);
  const active = health.state.status === 'ready' ? health.state.data.day.active : [];
  const activity = useMemo(() => activityByModel(active), [active]);

  const openSource = (id: string) => {
    const row = quotaRows.rows.find(item => item.id === id);
    if (row && !row.cpaSection && (row.kind === 'gateway' || (row.bindings ? row.accountCount > 0 : row.accountCount > 1))) accounts.ensure(row.accessSourceId);
    setDetail({ kind: 'source', id });
  };

  const quotaUpdatedAt = quota.view?.snapshotUpdatedAt === undefined ? quota.view?.now : quota.view.snapshotUpdatedAt ?? undefined;
  const updatedAt = tab === 'quota' ? quotaUpdatedAt : tab === 'success' && health.state.status === 'ready' ? health.state.data.day.asOf : readAt;
  const quotaStale = tab === 'quota' && quota.view?.snapshotStale;
  const busy = refreshing || tab === 'quota' && quota.refreshing;
  const labels = { details: t('details'), copy: t('copy'), copied: t('copied') };
  const toolbar = <span className="vst-updated">
    {updatedAt !== undefined && <span className="vst-muted vst-small">{updatedText(updatedAt, tab === 'quota' ? now : Date.now(), t)}{quotaStale ? ` · ${t('quotaSnapshotStale')}` : ''}</span>}
    <GlyphButton label={busy ? t('refreshing') : t('refresh')} icon={<IconRefreshOutlineRegular size={16} />} disabled={busy} onClick={() => { void refresh(); }} />
  </span>;

  const detailView = (() => {
    if (!detail || !view) return undefined;
    if (detail.kind === 'source') {
      const row = quotaRows.rows.find(item => item.id === detail.id);
      return row && { title: row.name, body: <SourceDetail row={row} accounts={accounts.entries[row.accessSourceId]} t={t} now={now} /> };
    }
    if (detail.kind === 'model') {
      const row = modelRows.find(item => item.ids.includes(detail.id));
      return row && { title: row.name, body: <ModelDetail row={row} activity={rowActivity(activity, row)} t={t} /> };
    }
    const { row, attempt } = detail;
    const channelName = `${names.source(row.sourceId)} · ${names.model(row.canonicalModelId)}`;
    const dayBuckets = health.state.status === 'ready' ? health.state.data.day.buckets : undefined;
    return { title: t(attempt ? 'requestDetail' : 'recentRequests'), body: <>
      <ChannelAttempts key={row.key} rpc={rpc} sourceId={row.sourceId} canonicalModelId={row.canonicalModelId} channelName={channelName} names={names} t={t}
        selected={attempt} onOpen={next => setDetail({ kind: 'channel', row, attempt: next })} />
      <div className="vst-channel-summary" hidden={!!attempt}><ChannelSummary key={row.key} rpc={rpc} row={row} dayBuckets={dayBuckets} names={names} t={t} /></div>
    </> };
  })();

  const channelBack = detail?.kind === 'channel' && detail.attempt ? () => setDetail({ kind: 'channel', row: detail.row }) : undefined;
  if (phone && detailView) {
    return <PushPage title={detailView.title} backLabel={t(channelBack ? 'recentRequests' : 'backToStatus')} onBack={channelBack ?? (() => setDetail(undefined))} edgeSwipe className="vst-push" bodyClassName="vst-push-body">{detailView.body}</PushPage>;
  }

  const tabs = [{ value: 'quota' as const, label: t('tabQuota') }, { value: 'success' as const, label: t('tabSuccess') }, { value: 'models' as const, label: t('tabModels') }];
  const selectedKey = detail?.kind === 'channel' ? detail.row.key : undefined;
  return <div className="vst-host" data-detail-open={detailView ? true : undefined}>
    <div className="vst-root" data-status-scroll>
      <div className="vst-page">
        <header className="vst-header">
          <h1 className="vst-title">{t('title')}</h1>
          <span className="vst-header-end">
            {toolbar}
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} align="end"
              onSelect={id => { setMenuOpen(false); if (id === 'maintenance') openMaintenance?.(); else navigate(SETTINGS_MODELS_HASH); }}
              items={[...openMaintenance ? [{ id: 'maintenance', label: t('menuMaintenance') }] : [], { id: 'settings', label: t('menuSettings') }]}
              anchor={<GlyphButton label={t('more')} icon={<IconEllipsisOutlineRegular size={16} />} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(open => !open)} />} />
          </span>
        </header>
        <MaintenanceBanner status={lifecycle} t={t} onOpen={openMaintenance ?? (() => navigate(SETTINGS_RUN_HASH))} />
        <Tabs id="vst-tabs" label={t('tabsLabel')} items={tabs} value={tab} onChange={setTab} sticky className="vst-tabs" />
        <div id={`vst-tabs-${tab}-panel`} role="tabpanel" aria-labelledby={`vst-tabs-${tab}`} className="vst-panel">
          {error && !view
            ? <ErrorState message={t('readFailed')} details={error} labels={labels} actions={[{ label: t('retry'), onClick: () => { void loadConsole(true); } }, { label: t('goSettings'), onClick: () => navigate(SETTINGS_MODELS_HASH) }]} />
            : <SkeletonGate loading={!view} skeleton={<BoardSkeleton />} slowLabel={t('slow')} busyLabel={t('loading')} timing={cached ? { delayMs: 300 } : undefined}>
              {(error || (tab === 'quota' && quota.error)) && <ErrorState layout="inline" message={t('readFailedSection')} details={error ?? quota.error} labels={labels} actions={[{ label: t('retry'), onClick: () => { void refresh(); } }]} />}
              {view && tab === 'quota' && <QuotaTab quotaRows={quotaRows} t={t} now={now} accounts={accounts} selectedId={detail?.kind === 'source' ? detail.id : undefined} onOpen={row => openSource(row.id)} toolbarEnd={null} />}
              {view && tab === 'success' && <SuccessTab health={health} names={names} models={modelRows} t={t} selectedKey={selectedKey} onOpen={row => setDetail({ kind: 'channel', row })} />}
              {view && tab === 'models' && <ModelsTab rpc={rpc} rows={modelRows} sources={catalogSources} active={active} t={t} catalogTarget={catalogTarget}
                selectedId={detail?.kind === 'model' ? detail.id : undefined} onOpen={row => setDetail({ kind: 'model', id: row.id })} onCatalogApplied={() => { void loadConsole(true); }} />}
            </SkeletonGate>}
        </div>
      </div>
    </div>
    {detailView && <aside className="vst-aside" aria-label={detailView.title}>
      <div className="vst-aside-head">
        {channelBack && <GlyphButton label={t('backToRequests')} icon={<IconChevronLeftOutlineRegular size={16} />} onClick={channelBack} />}
        <h2 className="vst-aside-title">{detailView.title}</h2>
        <GlyphButton label={t('close')} icon={<IconCloseOutlineRegular size={16} />} onClick={() => setDetail(undefined)} />
      </div>
      <div className="vst-aside-body">{detailView.body}</div>
    </aside>}
  </div>;
}
