/**
 * Settings › Models (spec 04-modules §4.2), self-built over the same VSP data
 * the Status page reads. Provider tab: sources grouped by vendor, enable
 * switch, abnormal badges only (H-6), and a pushed detail page with display
 * name, credentials or sign-in, the three-state network control (X-NT-001),
 * pool accounts, models (catalog editing links to Status › Models), and the
 * delete action. Subagent and Quota tabs are registered by later stages.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Button, ConfirmPopover, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, createReadbackWrite, ErrorState, Input, SegmentedControl, Skeleton, SkeletonGate, StatusBadge,
  Switch, Tabs, Toast, useToastSlot, type StatusBadgeState, type WriteOutcome,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConsoleSourceView, ConsoleV3View, ModelRouting } from '../../console-v3-contract.js';
import type { QuotaCardView } from '../../quota-types.js';
import { displayIdentity } from '../model-catalog.js';
import { modelDisplayName, providerDisplayName } from '../../model-display-name.js';
import { neutralFailure } from '../status-board/quota-view.js';
import type { ModelsKey } from './locales.js';
import { SubagentTab, type SectionsEdit } from './SubagentTab.js';
import { QuotaTab } from './QuotaTab.js';
import {
  accountAction, ModelsError, networkApplied, patchModels, patchRouting, readAccounts, readModels, readNetwork, readSourceAccounts, writeNetwork,
  type AccountStatus, type ModelsRpc, type NetworkChoice, type NetworkView, type SettingsRemote, type SourceAccounts,
} from './rpc.js';

/** Translator of the `vsp.settings-models` namespace. */
export type ModelsTranslate = (key: ModelsKey) => string;

/** Props supplied by the plugin's registration. */
export interface ModelsPageProps {
  rpc: ModelsRpc;
  settings: SettingsRemote;
  t: ModelsTranslate;
  /** Open Status › Models filtered to one source (catalog editing lives there). */
  openCatalog: (sourceId: string) => void;
  /** Open the Status page (quota tab header link). */
  openStatus: () => void;
  /** The Status page's catalog operations (VSP-031 four operations) for one source. */
  renderCatalog?: ((source: { id: string; name: string }, onApplied: () => void) => ReactNode) | undefined;
}

function fmt(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : match));
}

type SourceType = 'official' | 'gateway' | 'relay';

/** One source as the Provider tab shows it. */
interface SourceRow {
  id: string;
  accessSourceIds: string[];
  name: string;
  type: SourceType;
  vendor: string;
  enabled: boolean;
  providerId: string | undefined;
  external: boolean;
  models: string[];
  account: AccountStatus | undefined;
  quotaFailed: boolean;
}

function cardHasQuotaFailure(card: QuotaCardView): boolean {
  if (card.configured === false || card.state === 'not-configured') return false;
  const failures = [
    ...(card.readings?.failures ?? []),
    ...(card.failure ? [{ reason: card.failure }] : []),
  ];
  if (failures.length > 0) return failures.some(f => !neutralFailure(f));
  return card.state === 'unavailable' && card.checkedAt !== undefined;
}

function sourceType(source: ConsoleSourceView): SourceType {
  if (source.sourceKind === 'official') return 'official';
  if (source.sourceKind === 'gateway') return 'gateway';
  if (source.sourceKind === 'relay') return 'relay';
  if (source.kind === 'official') return 'official';
  if (source.kind === 'pool') return 'gateway';
  return 'relay';
}

function buildRows(view: ConsoleV3View, accounts: readonly AccountStatus[], t: ModelsTranslate): SourceRow[] {
  return view.sources.map((source) => {
    const impls = view.models.flatMap(model => (model.implementations[source.id] ? [{ model, impl: model.implementations[source.id]! }] : []));
    const companies = new Set(impls.map(({ impl }) => displayIdentity(impl.provider, impl.model).company));
    const providerId = impls[0]?.impl.provider;
    const account = accounts.find(item => item.id === source.id) ?? accounts.find(item => item.provider === source.id)
      ?? (providerId === undefined ? undefined : accounts.find(item => item.provider === providerId));
    const accessSourceIds = [...new Set([
      ...(source.sourceId ? [source.sourceId] : []),
      ...(source.cards ?? []).map(card => card.sourceId).filter((id): id is string => typeof id === 'string' && id.length > 0),
      ...(source.quotaSourceIds ?? []),
    ])];
    return {
      id: source.id,
      accessSourceIds,
      name: source.displayName ?? (source.name !== source.id ? source.name : providerDisplayName(source.id)),
      type: sourceType(source),
      vendor: companies.size > 1 ? t('vendor.multi') : [...companies][0] ?? t('vendor.other'),
      enabled: source.enabled,
      providerId,
      external: impls.length > 0 && impls.every(({ impl }) => impl.execution === 'external'),
      models: impls.map(({ model, impl }) => modelDisplayName(impl.model, model)),
      account,
      quotaFailed: (source.cards ?? []).some(cardHasQuotaFailure),
    };
  });
}

/** Abnormal badges of one source; normal sources show none (H-6). */
function badgesOf(row: SourceRow, network: NetworkView | undefined, t: ModelsTranslate): Array<{ state: StatusBadgeState; label: string }> {
  const badges: Array<{ state: StatusBadgeState; label: string }> = [];
  if (row.account?.login?.state === 'failed') badges.push({ state: 'failed', label: t('badge.loginFailed') });
  else if (row.account?.method === 'oauth' && !row.account.connected && row.enabled) badges.push({ state: 'locked', label: t('badge.loginRequired') });
  if (row.providerId !== undefined && network?.providerNetwork[row.providerId]?.effectiveNetwork.mode === 'unverified') badges.push({ state: 'warning', label: t('badge.networkUnverified') });
  if (row.quotaFailed && row.enabled) badges.push({ state: 'failed', label: t('badge.quotaFailed') });
  return badges;
}

function networkSummary(row: SourceRow, network: NetworkView | undefined, t: ModelsTranslate): string | undefined {
  if (row.providerId === undefined || network === undefined) return undefined;
  const configured = network.providerNetwork[row.providerId]?.configuredNetwork;
  const effective = network.providerNetwork[row.providerId]?.effectiveNetwork;
  if (effective?.mode === 'unverified') return t('list.networkUnverified');
  if (configured === undefined || configured.mode === 'inherit') return t('list.networkInherit');
  if (configured.mode === 'direct') return t('list.networkDirect');
  if (configured.proxyPort !== undefined) return fmt(t('list.networkPort'), { port: configured.proxyPort });
  return fmt(t('list.networkGroup'), { group: configured.groupId ?? '' });
}

// ---- routing edits (single VSP writer) ---------------------------------------

function renamed(routing: ModelRouting, id: string, name: string): ModelRouting {
  const next = structuredClone(routing);
  if (next.sources[id]) next.sources[id] = { ...next.sources[id]!, name };
  return next;
}

function toggled(routing: ModelRouting, id: string, enabled: boolean): ModelRouting {
  const next = structuredClone(routing);
  if (next.sources[id]) next.sources[id] = { ...next.sources[id]!, enabled };
  return next;
}

/** Remove a source the same way the console save does: drop its implementations and policy steps, and record the removal. */
function removed(routing: ModelRouting, id: string): ModelRouting {
  const next = structuredClone(routing);
  delete next.sources[id];
  for (const model of Object.values(next.models)) delete model.implementations[id];
  const keep = (policy: { steps: Array<{ source: string }> }) => { policy.steps = policy.steps.filter(step => step.source !== id); };
  for (const family of Object.values(next.families)) keep(family.policy);
  for (const [key, policy] of Object.entries(next.overrides)) { keep(policy); if (!policy.steps.length) delete next.overrides[key]; }
  next.removed = { ...next.removed, sources: [...new Set([...(next.removed?.sources ?? []), id])] };
  if (next.sourceCatalogs) delete next.sourceCatalogs[id];
  return next;
}

const INVALID_CODES = new Set(['consoleInvalidInput', 'consoleInconsistent', 'consoleApplyFailed', 'consoleModelMissing', 'consoleRoleAccess', 'consoleEffortUnsupported', 'consolePoolMissing']);

type Notice = { tone: 'error' | 'warn'; text: string; detail?: string | undefined; unconfirmed?: boolean };

function routingNotice(outcome: WriteOutcome<ConsoleV3View, ConsoleV3View>, t: ModelsTranslate): Notice | undefined {
  if (outcome.kind === 'applied') return undefined;
  if (outcome.kind === 'conflict') return { tone: 'warn', text: t('error.conflict') };
  const error = outcome.error;
  const code = error instanceof ModelsError ? error.code : '';
  const detail = error instanceof ModelsError ? error.detail : String(error);
  if (outcome.kind === 'unknown') return { tone: 'error', text: t('error.unconfirmed'), detail, unconfirmed: true };
  if (INVALID_CODES.has(code)) return { tone: 'error', text: t('error.invalid'), detail };
  return { tone: 'error', text: t('error.notApplied'), detail };
}

function networkNotice(error: unknown, t: ModelsTranslate): Notice {
  const code = error instanceof ModelsError ? error.code : '';
  const detail = error instanceof ModelsError ? error.detail : String(error);
  if (code === 'NETWORK_CONFIG_INVALID') return { tone: 'error', text: t('error.networkInvalid'), detail };
  if (code === 'NETWORK_LEGACY_UNVERIFIED') return { tone: 'error', text: t('error.networkLegacy'), detail };
  if (code === 'NETWORK_AUTH_UNSUPPORTED' || code === 'NETWORK_TRANSPORT_UNSUPPORTED') return { tone: 'error', text: t('error.networkUnsupported'), detail };
  if (code === 'NETWORK_GROUP_COOLDOWN') return { tone: 'error', text: t('error.networkCooldown'), detail };
  if (code === 'SETTINGS_CONFLICT' || code === 'NETWORK_REVISION_RETIRED') return { tone: 'warn', text: t('error.conflict') };
  if (code.startsWith('NETWORK_')) return { tone: 'error', text: t('error.networkMismatch'), detail };
  return { tone: 'error', text: t('error.generic'), detail };
}

function NoticeLine({ notice, t, recheck }: { notice: Notice | undefined; t: ModelsTranslate; recheck?: (() => void) | undefined }) {
  if (notice === undefined) return null;
  if (notice.tone === 'warn') return <p className="vspm-notice-warn" role="status">{notice.text}</p>;
  // "Check again" reads the state once; it never resends the write.
  const actions = notice.unconfirmed && recheck ? [{ label: t('error.recheck'), onClick: recheck }] : undefined;
  return <ErrorState layout="inline" message={notice.text} details={notice.detail} actions={actions} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />;
}

function recheckWith(setNotice: (notice: Notice | undefined) => void, recheck: () => Promise<boolean>, t: ModelsTranslate): () => void {
  return () => {
    setNotice(undefined);
    void recheck().then((ok) => { if (!ok) setNotice({ tone: 'error', text: t('error.unconfirmed'), unconfirmed: true }); });
  };
}

// ---- page ------------------------------------------------------------------

interface Loaded { view: ConsoleV3View; accounts: AccountStatus[]; network: NetworkView | undefined; networkError?: string | undefined }

/**
 * Render Settings › Models.
 * @param props - RPC faces, translator, and the Status catalog link.
 * @returns the page content.
 */
export function ModelsPage({ rpc, settings, t, openCatalog, openStatus, renderCatalog }: ModelsPageProps) {
  const [data, setData] = useState<Loaded | undefined>();
  const [loadError, setLoadError] = useState<ModelsError | undefined>();
  const [selected, setSelected] = useState<string | undefined>();
  const [tab, setTab] = useState<'provider' | 'subagent' | 'quota'>('provider');
  const toast = useToastSlot();
  const tabsId = useId();

  const load = useCallback(async () => {
    try {
      let networkError: string | undefined;
      const [view, accounts, network] = await Promise.all([
        readModels(rpc),
        readAccounts(rpc).catch(() => [] as AccountStatus[]),
        readNetwork(settings).catch((error: unknown) => { networkError = error instanceof ModelsError ? error.detail : String(error); return undefined; }),
      ]);
      setData({ view, accounts, network, networkError });
      setLoadError(undefined);
    } catch (error) {
      setLoadError(error instanceof ModelsError ? error : new ModelsError('operationFailed', String(error)));
    }
  }, [rpc, settings]);
  useEffect(() => { void load(); }, [load]);

  // A pending browser sign-in is polled briefly (1s, at most 5 minutes) until it settles.
  const pending = data?.accounts.some(account => account.login?.state === 'pending') ?? false;
  useEffect(() => {
    if (!pending) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 300_000 || document.visibilityState === 'hidden') return;
      void readAccounts(rpc).then(accounts => setData(current => (current ? { ...current, accounts } : current))).catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [pending, rpc]);

  const rows = useMemo(() => (data ? buildRows(data.view, data.accounts, t) : []), [data, t]);
  const row = rows.find(item => item.id === selected);

  const updateView = (view: ConsoleV3View) => setData(current => (current ? { ...current, view } : current));
  const writeRouting = async (next: (routing: ModelRouting) => ModelRouting, applied: (view: ConsoleV3View) => boolean): Promise<Notice | undefined> => {
    if (!data) return undefined;
    const base = data.view;
    const write = createReadbackWrite<ConsoleV3View, ConsoleV3View>({
      expectedRevision: base.revision,
      write: ({ expectedRevision }) => patchRouting(rpc, String(expectedRevision), next(base.config.modelRouting)),
      readback: () => readModels(rpc),
      applied,
      // A lost reply or timeout is only read back, never resent (H-9): settings.models.patch names no persistence-uncertain outcome.
      classify: error => (error instanceof ModelsError && error.code === 'consoleConflict' ? 'conflict' : 'failed'),
      maxUncertainResends: 0,
    });
    const outcome = await write.run();
    const view = outcome.kind === 'unknown' ? undefined : outcome.kind === 'applied' ? (outcome.result ?? outcome.state) : outcome.state;
    if (view) updateView(view);
    if (outcome.kind === 'applied') toast.show({ text: t('saved') });
    return routingNotice(outcome, t);
  };

  const writeSections: SectionsEdit = async (next, applied) => {
    if (!data) return;
    const base = data.view;
    const write = createReadbackWrite<ConsoleV3View, ConsoleV3View>({
      expectedRevision: base.revision,
      write: ({ expectedRevision }) => patchModels(rpc, String(expectedRevision), next({ modelRouting: base.config.modelRouting, expertRouting: base.config.expertRouting })),
      readback: () => readModels(rpc),
      applied,
      // A lost reply or timeout is only read back, never resent (H-9): settings.models.patch names no persistence-uncertain outcome.
      classify: error => (error instanceof ModelsError && error.code === 'consoleConflict' ? 'conflict' : 'failed'),
      maxUncertainResends: 0,
    });
    const outcome = await write.run();
    const view = outcome.kind === 'unknown' ? undefined : outcome.kind === 'applied' ? (outcome.result ?? outcome.state) : outcome.state;
    if (view) updateView(view);
    if (outcome.kind === 'applied') toast.show({ text: t('saved') });
    setSectionNotice(routingNotice(outcome, t));
  };
  const [sectionNotice, setSectionNotice] = useState<Notice | undefined>();

  const reloadAccounts = async () => {
    const accounts = await readAccounts(rpc).catch(() => undefined);
    if (accounts) setData(current => (current ? { ...current, accounts } : current));
  };
  // "Check again" after an unconfirmed write: one read of models and network, never a resend.
  const recheck = async (): Promise<boolean> => {
    try {
      const [view, network] = await Promise.all([readModels(rpc), readNetwork(settings)]);
      setData(current => (current ? { ...current, view, network } : current));
      return true;
    } catch { return false; }
  };
  // Readback after a network write: a failed read rejects (the write stays unconfirmed),
  // it is never mistaken for "no explicit binding".
  const readbackNetwork = async () => {
    const network = await readNetwork(settings);
    setData(current => (current ? { ...current, network } : current));
    return network;
  };
  // Display refresh: a failed read keeps the last known projection.
  const reloadNetwork = async () => {
    try { return await readbackNetwork(); } catch { return data?.network; }
  };

  const providerBody = row && data
    ? <SourceDetail key={row.id} row={row} data={data} t={t} rpc={rpc} settings={settings}
      onBack={() => setSelected(undefined)} writeRouting={writeRouting} reloadAccounts={reloadAccounts} reloadNetwork={reloadNetwork} readbackNetwork={readbackNetwork}
      openCatalog={openCatalog} renderCatalog={renderCatalog} recheck={recheck} reloadModels={() => { void readModels(rpc).then(updateView).catch(() => {}); }} onDeleted={() => setSelected(undefined)} notifySaved={() => toast.show({ text: t('saved') })} />
    : <SourceList rows={rows} network={data?.network} t={t} recheck={recheck} onOpen={setSelected}
      onToggle={(item, enabled) => writeRouting(routing => toggled(routing, item.id, enabled), view => view.sources.find(s => s.id === item.id)?.enabled === enabled)} />;
  const body = tab === 'quota'
    ? <QuotaTab rpc={rpc} t={t} openStatus={openStatus} />
    : tab === 'subagent' && data
      ? <><NoticeLine notice={sectionNotice} t={t} recheck={() => { setSectionNotice(undefined); void recheck().then(ok => { if (!ok) setSectionNotice({ tone: 'error', text: t('error.unconfirmed'), unconfirmed: true }); }); }} /><SubagentTab view={data.view} t={t} edit={writeSections} /></>
      : providerBody;

  return (
    <div className="vspm-page">
      {!(row && tab === 'provider') && (
        <Tabs id={tabsId} sticky label={t('tabs.label')} value={tab} onChange={(next) => { setTab(next); setSelected(undefined); setSectionNotice(undefined); }}
          items={[{ value: 'provider', label: t('tab.provider') }, { value: 'subagent', label: t('tab.subagent') }, { value: 'quota', label: t('tab.quota') }]} />
      )}
      <SkeletonGate loading={tab !== 'quota' && data === undefined && loadError === undefined} skeleton={<ListSkeleton />} slowLabel="" busyLabel="">
        {loadError && !data && tab !== 'quota'
          ? <ErrorState message={t('error.load')} details={loadError.detail} actions={[{ label: t('error.retry'), onClick: () => { void load(); } }]} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
          : body}
      </SkeletonGate>
      {toast.toast && <Toast key={toast.toast.key} text={toast.toast.text} placement="corner" holdMs={toast.toast.holdMs} onDone={toast.dismiss} />}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="vspm-skeleton">
      {[0, 1, 2, 3].map(index => <Skeleton key={index} shape="block" height={56} />)}
    </div>
  );
}

function SourceList({ rows, network, t, recheck, onOpen, onToggle }: {
  recheck: () => Promise<boolean>;
  rows: SourceRow[]; network: NetworkView | undefined; t: ModelsTranslate;
  onOpen: (id: string) => void; onToggle: (row: SourceRow, enabled: boolean) => Promise<Notice | undefined>;
}) {
  const [notice, setNotice] = useState<Notice | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  if (!rows.length) return <p className="vspm-empty">{t('list.empty')}</p>;
  const groups = new Map<string, SourceRow[]>();
  for (const row of [...rows].sort((a, b) => a.vendor.localeCompare(b.vendor) || a.name.localeCompare(b.name))) {
    groups.set(row.vendor, [...(groups.get(row.vendor) ?? []), row]);
  }
  return (
    <div className="vspm-list">
      <NoticeLine notice={notice} t={t} recheck={recheckWith(setNotice, recheck, t)} />
      {[...groups].map(([vendor, items]) => (
        <section key={vendor} className="vspm-group">
          <h3 className="vspm-group-title">{vendor}</h3>
          <div className="vspm-card">
            {items.map((row) => {
              const summary = [fmt(t('list.models'), { count: row.models.length }), networkSummary(row, network, t)].filter(Boolean).join(' · ');
              return (
                <div key={row.id} className="vspm-row">
                  <button type="button" className="vspm-row-main" onClick={() => onOpen(row.id)}>
                    <span className="vspm-row-text">
                      <span className="vspm-row-title">
                        <span className="vspm-row-name">{row.name}</span>
                        <span className="vspm-tag">{t(`type.${row.type}`)}</span>
                        {badgesOf(row, network, t).map(badge => <StatusBadge key={badge.label} state={badge.state} label={badge.label} />)}
                      </span>
                      <span className="vspm-row-sub">{summary}</span>
                    </span>
                  </button>
                  <Switch checked={row.enabled} disabled={busy === row.id} label={fmt(t('list.enable'), { name: row.name })}
                    onChange={(enabled) => { setBusy(row.id); void onToggle(row, enabled).then((next) => { setNotice(next); setBusy(undefined); }); }} />
                  <span className="vspm-row-chevron" aria-hidden="true"><IconChevronRightOutlineRegular size={16} /></span>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function SourceDetail({ row, data, t, rpc, settings, onBack, writeRouting, reloadAccounts, reloadNetwork, readbackNetwork, openCatalog, renderCatalog, recheck, reloadModels, onDeleted, notifySaved }: {
  recheck: () => Promise<boolean>;
  row: SourceRow; data: Loaded; t: ModelsTranslate; rpc: ModelsRpc; settings: SettingsRemote;
  onBack: () => void;
  writeRouting: (next: (routing: ModelRouting) => ModelRouting, applied: (view: ConsoleV3View) => boolean) => Promise<Notice | undefined>;
  reloadAccounts: () => Promise<void>;
  reloadNetwork: () => Promise<NetworkView | undefined>;
  /** Strict readback: rejects when the projection cannot be read. */
  readbackNetwork: () => Promise<NetworkView | undefined>;
  openCatalog: (sourceId: string) => void;
  renderCatalog: ModelsPageProps['renderCatalog'];
  reloadModels: () => void;
  onDeleted: () => void;
  notifySaved: () => void;
}) {
  const [name, setName] = useState(row.name);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  // A typed but unsaved API key asks once before the page is left (A-12).
  const [keyDirty, setKeyDirty] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const back = () => { if (keyDirty) setLeaving(true); else onBack(); };
  const saveName = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === row.name) { setName(row.name); return; }
    setNotice(await writeRouting(routing => renamed(routing, row.id, trimmed), view => view.sources.find(s => s.id === row.id)?.name === trimmed));
  };
  return (
    <div className="vspm-detail">
      <div className="vspm-detail-head">
        <button type="button" className="vspm-back" onClick={back}><IconChevronLeftOutlineRegular size={16} />{t('detail.back')}</button>
        <nav className="vspm-crumbs" aria-label={t('detail.crumbModels')}>
          <button type="button" className="vspm-crumb-link" onClick={back}>{t('detail.crumbModels')}</button>
          <IconChevronRightOutlineRegular size={12} aria-hidden="true" />
          <button type="button" className="vspm-crumb-link" onClick={back}>{t('detail.crumbProvider')}</button>
          <IconChevronRightOutlineRegular size={12} aria-hidden="true" />
          <span className="vspm-crumb-current">{row.name}</span>
        </nav>
      </div>
      {leaving && (
        <div className="vspm-notice-warn vspm-leave" role="alertdialog" aria-label={t('detail.unsavedKey')}>
          <span>{t('detail.unsavedKey')}</span>
          <Button variant="ghost" size="sm" onClick={() => setLeaving(false)}>{t('detail.keepEditing')}</Button>
          <Button variant="danger" size="sm" onClick={() => { setLeaving(false); onBack(); }}>{t('detail.discardLeave')}</Button>
        </div>
      )}
      <NoticeLine notice={notice} t={t} recheck={recheckWith(setNotice, recheck, t)} />
      <section className="vspm-card vspm-form">
        <label className="vspm-field">
          <span className="vspm-label">{t('detail.name')}</span>
          <Input value={name} onChange={event => setName(event.target.value)} onBlur={() => { void saveName(); }}
            onKeyDown={(event) => { if (event.key === 'Enter') (event.target as HTMLInputElement).blur(); }} />
        </label>
        <div className="vspm-field-row">
          <span className="vspm-label">{t('detail.enabled')}</span>
          <span className="vspm-tag">{t(`type.${row.type}`)}</span>
          <Switch checked={row.enabled} label={t('detail.enabled')}
            onChange={(enabled) => { void writeRouting(routing => toggled(routing, row.id, enabled), view => view.sources.find(s => s.id === row.id)?.enabled === enabled).then(setNotice); }} />
        </div>
        <Connection row={row} t={t} rpc={rpc} reloadAccounts={reloadAccounts} notifySaved={notifySaved} onDirty={setKeyDirty} />
      </section>
      <NetworkSection row={row} network={data.network} networkError={data.networkError} t={t} settings={settings} reloadNetwork={reloadNetwork} readbackNetwork={readbackNetwork} recheck={recheck} notifySaved={notifySaved} />
      {row.type === 'gateway' && <AccountsSection row={row} rpc={rpc} t={t} />}
      <section className="vspm-section">
        <h3 className="vspm-group-title">{t('detail.models')}</h3>
        <div className="vspm-card">
          {row.models.length ? <ul className="vspm-models">{row.models.map(model => <li key={model}>{model}</li>)}</ul> : <p className="vspm-empty">{t('detail.modelsEmpty')}</p>}
          {renderCatalog
            ? <div className="vspm-catalog">{renderCatalog({ id: row.id, name: row.name }, reloadModels)}</div>
            : <button type="button" className="vspm-link" onClick={() => openCatalog(row.id)}>{t('detail.editCatalog')}<IconChevronRightOutlineRegular size={14} /></button>}
        </div>
      </section>
      <section className="vspm-section">
        <h3 className="vspm-group-title">{t('detail.danger')}</h3>
        <div className="vspm-card vspm-danger">
          <Button ref={deleteRef} variant="danger" onClick={() => setConfirmDelete(true)}>{t('detail.delete')}</Button>
        </div>
      </section>
      <ConfirmPopover open={confirmDelete} anchorRef={deleteRef}
        labels={{ question: fmt(t('detail.deleteQuestion'), { name: row.name }), impact: t('detail.deleteImpact'), confirm: t('detail.deleteConfirm'), cancel: t('detail.cancel'), dragHandle: t('detail.dragHandle') }}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          void writeRouting(routing => removed(routing, row.id), view => !view.sources.some(s => s.id === row.id)).then((next) => {
            if (next === undefined) onDeleted(); else setNotice(next);
          });
        }} />
    </div>
  );
}

function Connection({ row, t, rpc, reloadAccounts, notifySaved, onDirty }: {
  row: SourceRow; t: ModelsTranslate; rpc: ModelsRpc; reloadAccounts: () => Promise<void>; notifySaved: () => void;
  /** Reports an unsaved key draft so leaving the page can ask first (A-12). */
  onDirty: (dirty: boolean) => void;
}) {
  const [key, setKey] = useState('');
  const dirty = key.trim() !== '';
  useEffect(() => {
    onDirty(dirty);
    if (!dirty) return undefined;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, onDirty]);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const account = row.account;
  if (account === undefined) return null;
  const run = async (operation: 'login' | 'answer' | 'cancel' | 'setKey', value?: string) => {
    setBusy(true); setNotice(undefined);
    try {
      await accountAction(rpc, operation, account, value);
      if (operation === 'setKey') { setKey(''); notifySaved(); }
      setAnswer('');
    } catch (error) {
      const code = error instanceof ModelsError ? error.code : '';
      const detail = error instanceof ModelsError ? error.detail : String(error);
      setNotice({ tone: 'error', text: code === 'NETWORK_AUTH_UNSUPPORTED' ? t('error.authUnsupported') : operation === 'setKey' ? t('error.keyFailed') : t('error.loginFailed'), detail });
    } finally {
      // H-9: whatever happened, show the Host's state rather than an optimistic one.
      await reloadAccounts();
      setBusy(false);
    }
  };
  const login = account.login;
  return (
    <>
      {account.baseURL && (
        <div className="vspm-field">
          <span className="vspm-label">{t('detail.baseUrl')}</span>
          <span className="vspm-value">{account.baseURL}</span>
        </div>
      )}
      {account.method === 'api-key' && (
        <form className="vspm-field" onSubmit={(event) => { event.preventDefault(); if (key.trim()) void run('setKey', key.trim()); }}>
          <span className="vspm-label">{t('detail.apiKey')} · {account.connected ? t('detail.keyConfigured') : t('detail.keyMissing')}</span>
          <span className="vspm-inline">
            <Input type="password" autoComplete="off" value={key} placeholder={t('detail.keyPlaceholder')} onChange={event => setKey(event.target.value)} />
            <Button type="submit" variant="outline" disabled={busy || !key.trim()}>{t('detail.saveKey')}</Button>
          </span>
        </form>
      )}
      {account.method === 'oauth' && (
        <div className="vspm-field">
          <span className="vspm-label">{t('detail.loginTitle')}</span>
          {login?.state === 'pending'
            ? (
              <form className="vspm-login" onSubmit={(event) => { event.preventDefault(); void run('answer', answer); }}>
                <span className="vspm-value">{t('detail.loginPending')}</span>
                {login.notice?.url && <a className="vspm-link" href={login.notice.url} target="_blank" rel="noreferrer">{t('detail.openAuth')}</a>}
                {login.notice?.code && <code className="vspm-code">{login.notice.code}</code>}
                {login.prompt && (
                  <span className="vspm-inline">
                    <Input type={login.prompt.kind === 'secret' ? 'password' : 'text'} autoComplete="off" value={answer} aria-label={login.prompt.message} onChange={event => setAnswer(event.target.value)} />
                    <Button type="submit" variant="outline" disabled={busy || !answer}>{t('detail.submit')}</Button>
                  </span>
                )}
                <Button type="button" variant="ghost" disabled={busy} onClick={() => { void run('cancel'); }}>{t('detail.cancel')}</Button>
              </form>
            )
            : <span><Button variant="outline" size="sm" disabled={busy} onClick={() => { void run('login'); }}>{account.connected ? t('detail.relogin') : t('detail.login')}</Button></span>}
        </div>
      )}
      {account.method === 'external' && account.connectionState !== 'unknown' && <p className="vspm-hint">{t('detail.externalLogin')}</p>}
      <NoticeLine notice={notice} t={t} />
    </>
  );
}

type NetworkMode = 'inherit' | 'direct' | 'specified';

function NetworkSection({ row, network, networkError, t, settings, reloadNetwork, readbackNetwork, recheck, notifySaved }: {
  recheck: () => Promise<boolean>;
  row: SourceRow; network: NetworkView | undefined; networkError: string | undefined; t: ModelsTranslate; settings: SettingsRemote;
  reloadNetwork: () => Promise<NetworkView | undefined>; readbackNetwork: () => Promise<NetworkView | undefined>; notifySaved: () => void;
}) {
  const id = useId();
  const providerId = row.providerId;
  const entry = providerId === undefined ? undefined : network?.providerNetwork[providerId];
  const configured = entry?.configuredNetwork;
  const unverified = entry?.effectiveNetwork.mode === 'unverified';
  const initialMode: NetworkMode = configured === undefined || configured.mode === 'inherit' || configured.mode === 'unverified' ? 'inherit' : configured.mode === 'direct' ? 'direct' : 'specified';
  const sharedGroups = (network?.proxyGroups ?? []).filter(group => !group.groupId.startsWith('provider:'));
  const [mode, setMode] = useState<NetworkMode>(initialMode);
  const [kind, setKind] = useState<'port' | 'group'>(configured?.groupId && !configured.groupId.startsWith('provider:') ? 'group' : 'port');
  const [port, setPort] = useState(configured?.proxyPort ? String(configured.proxyPort) : '');
  const [groupId, setGroupId] = useState(configured?.groupId && !configured.groupId.startsWith('provider:') ? configured.groupId : sharedGroups[0]?.groupId ?? '');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const unsupported = providerId === undefined || network === undefined || row.external;
  const originOf = (): string | undefined => {
    try { return row.account?.baseURL ? new URL(row.account.baseURL).origin : undefined; } catch { return undefined; }
  };
  const save = async (choice: NetworkChoice) => {
    if (!network || providerId === undefined) return;
    setBusy(true); setNotice(undefined);
    const write = createReadbackWrite<void, NetworkView | undefined>({
      expectedRevision: network.revision,
      write: () => writeNetwork(settings, network, providerId, choice),
      readback: readbackNetwork,
      applied: view => networkApplied(view, providerId, choice),
      classify: error => (error instanceof ModelsError && (error.code === 'SETTINGS_CONFLICT' || error.code === 'NETWORK_REVISION_RETIRED') ? 'conflict' : 'failed'),
      maxUncertainResends: 0,
    });
    const outcome = await write.run();
    if (outcome.kind === 'applied') { await reloadNetwork(); notifySaved(); }
    else if (outcome.kind === 'unknown') setNotice({ tone: 'error', text: t('error.unconfirmed'), detail: String(outcome.error), unconfirmed: true });
    else setNotice(networkNotice(outcome.error, t));
    setBusy(false);
  };
  const choose = (next: NetworkMode) => {
    setMode(next);
    if (next === 'inherit' || next === 'direct') void save({ mode: next });
  };
  const portNumber = Number(port);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
  const effective = entry?.effectiveNetwork;
  const inheritText = effective?.mode === 'group' ? fmt(t('detail.network.effectiveGroup'), { group: effective.groupId ?? '' }) : effective?.mode === 'direct' ? t('detail.network.effectiveDirect') : t('detail.network.effectiveDefault');
  return (
    <section className="vspm-section">
      <h3 className="vspm-group-title">{t('detail.network')} {unverified && <span className="vspm-tag vspm-tag-warn">{t('detail.network.unverified')}</span>}</h3>
      <div className="vspm-card vspm-form">
        <SegmentedControl id={`${id}-network`} label={t('detail.network')} value={mode} disabled={busy}
          options={[
            { value: 'inherit', label: t('detail.network.inherit') },
            { value: 'direct', label: t('detail.network.direct'), disabled: unsupported, ...(unsupported ? { title: t('detail.network.unsupported') } : {}) },
            { value: 'specified', label: t('detail.network.specified'), disabled: unsupported, ...(unsupported ? { title: t('detail.network.unsupported') } : {}) },
          ]}
          onChange={choose} />
        {networkError !== undefined
          ? <ErrorState layout="inline" message={t('error.networkRead')} details={networkError} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
          : unsupported && <p className="vspm-hint">{t('detail.network.unsupported')}</p>}
        {unverified && <p className="vspm-hint">{t('detail.network.unverifiedHint')}</p>}
        {mode === 'inherit' && !unsupported && <p className="vspm-hint">{inheritText}</p>}
        {mode === 'specified' && !unsupported && (
          <div className="vspm-form">
            {sharedGroups.length > 0 && (
              <SegmentedControl id={`${id}-kind`} label={t('detail.network.specified')} value={kind} onChange={setKind}
                options={[{ value: 'port', label: t('detail.network.portOption') }, { value: 'group', label: t('detail.network.groupOption') }]} />
            )}
            {kind === 'port' || sharedGroups.length === 0
              ? (
                <form className="vspm-inline" onSubmit={(event) => {
                  event.preventDefault();
                  const origin = originOf();
                  if (!portValid) { setNotice({ tone: 'error', text: t('detail.network.portInvalid') }); return; }
                  if (!origin) { setNotice({ tone: 'error', text: t('detail.network.noOrigin') }); return; }
                  void save({ mode: 'port', port: portNumber, origin });
                }}>
                  <Input inputMode="numeric" aria-label={t('detail.network.port')} placeholder={t('detail.network.port')} value={port} onChange={event => setPort(event.target.value.replace(/\D/gu, ''))} />
                  <Button type="submit" variant="outline" disabled={busy || !port}>{t('detail.network.save')}</Button>
                </form>
              )
              : (
                <div className="vspm-groups" role="radiogroup" aria-label={t('detail.network.group')}>
                  {sharedGroups.map(group => (
                    <label key={group.groupId} className="vspm-radio">
                      <input type="radio" name={`${id}-group`} checked={groupId === group.groupId} onChange={() => setGroupId(group.groupId)} />
                      <span>{group.groupId}</span>
                      <span className="vspm-hint">{fmt(t('detail.network.groupMembers'), { count: group.memberIds.length, seconds: Math.round(group.connectTimeoutMs / 1000) })}</span>
                    </label>
                  ))}
                  <Button variant="outline" disabled={busy || !groupId} onClick={() => { void save({ mode: 'group', groupId }); }}>{t('detail.network.save')}</Button>
                </div>
              )}
            {row.account?.method === 'oauth' && <p className="vspm-hint">{t('detail.network.oauthHint')}</p>}
          </div>
        )}
        <NoticeLine notice={notice} t={t} recheck={recheckWith(setNotice, recheck, t)} />
      </div>
    </section>
  );
}

/**
 * Merge per-source `status.sources.accounts.read` responses for a gateway.
 * Coverage remains `'complete'` only when every requested source succeeds with `'complete'`.
 */
export function mergeSourceAccounts(results: readonly (SourceAccounts | undefined)[]): SourceAccounts | undefined {
  const valid = results.filter((item): item is SourceAccounts => item !== undefined);
  if (!valid.length) return undefined;
  const allComplete = valid.length === results.length && valid.every(item => item.coverage === 'complete');
  const coverage: SourceAccounts['coverage'] = allComplete
    ? 'complete'
    : results.length === 1
      ? valid[0]!.coverage
      : 'partial';
  const seen = new Set<string>();
  const accounts = valid.flatMap(item => item.accounts).filter(account => {
    if (seen.has(account.accountId)) return false;
    seen.add(account.accountId);
    return true;
  });
  return { ...valid[0]!, coverage, accounts };
}

function AccountsSection({ row, rpc, t }: { row: SourceRow; rpc: ModelsRpc; t: ModelsTranslate }) {
  const [accounts, setAccounts] = useState<SourceAccounts | undefined>();
  const targetKey = JSON.stringify(row.accessSourceIds);
  useEffect(() => {
    const ids = JSON.parse(targetKey) as string[];
    if (!ids.length) { setAccounts(undefined); return undefined; }
    let live = true;
    void Promise.all(ids.map(id => readSourceAccounts(rpc, id).catch(() => undefined))).then(results => {
      if (!live) return;
      setAccounts(mergeSourceAccounts(results));
    });
    return () => { live = false; };
  }, [rpc, targetKey]);
  if (!accounts || !accounts.accounts.length) return null;
  return (
    <section className="vspm-section">
      <h3 className="vspm-group-title">{t('detail.accounts')}</h3>
      <div className="vspm-card">
        {accounts.coverage !== 'complete' && <p className="vspm-hint">{t('detail.accountsPartial')}</p>}
        <ul className="vspm-models">
          {accounts.accounts.map(account => (
            <li key={account.accountId}>
              {account.label}
              <span className="vspm-tag">{t(account.membership === 'pool' ? 'detail.accounts.pool' : account.membership === 'outsidePool' ? 'detail.accounts.outside' : 'detail.accounts.unknown')}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
