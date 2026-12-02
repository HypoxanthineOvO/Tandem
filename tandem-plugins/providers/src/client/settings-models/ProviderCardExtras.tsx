/**
 * Saved provider card extension for Settings › Models (`settings.models.provider-card`):
 * one collapsed summary line with live badges (network, usage binding) and,
 * expanded, the provider's network proxy, its usage/gateway binding
 * (`vsp-providers.providerBindingRead/Save`), and a link to the model
 * catalog. The add-provider draft card (`configured === false`) renders
 * nothing. Owner props are typed inline: this bundle never imports another
 * client plugin's runtime code.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { Button, createReadbackWrite, Input, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ProviderBindingPatch, ProviderBindingView } from '../../console-v3-contract.js';
import {
  ModelsError, networkApplied, readBinding, readNetwork, readProviderBaseURL, saveBinding, writeNetwork,
  type ModelsRpc, type NetworkChoice, type NetworkView, type SettingsRemote,
} from './rpc.js';
import { fmt, networkNotice, NoticeLine, type ModelsTranslate, type Notice } from './shared.js';

/** Owner share of one provider-card occurrence (mirrors `ProviderCardExtrasOwnerProps`). */
export interface ProviderCardOwner {
  provider: {
    provider: string; displayName: string; settingsNs: string; settingsPath: readonly string[];
    active: boolean; declared?: boolean; defaultBaseURL?: string;
  };
  configured: boolean;
  keyConfigured: boolean;
}

/** Dependencies the plugin supplies from its apply closure. */
export interface ProviderCardDeps {
  rpc: ModelsRpc;
  settings: SettingsRemote;
  t: ModelsTranslate;
  /** Open Status › Models filtered to one source. */
  openCatalog: (sourceId: string) => void;
  /** Subscribe to Host invalidations; returns the unsubscribe. */
  subscribe?: ((reload: () => void) => () => void) | undefined;
}

type NetworkMode = 'inherit' | 'direct' | 'port' | 'group';

function networkMode(view: NetworkView | undefined, providerId: string): NetworkMode {
  const configured = view?.providerNetwork[providerId]?.configuredNetwork;
  if (configured === undefined || configured.mode === 'inherit' || configured.mode === 'unverified') return 'inherit';
  if (configured.mode === 'direct') return 'direct';
  return configured.groupId === `provider:${providerId}` || configured.proxyPort !== undefined ? 'port' : 'group';
}

/** The at-a-glance badge texts of one card. */
export function cardBadges(view: NetworkView | undefined, binding: ProviderBindingView | undefined, providerId: string, t: ModelsTranslate): string[] {
  const badges: string[] = [];
  if (view !== undefined) {
    const configured = view.providerNetwork[providerId]?.configuredNetwork;
    const mode = networkMode(view, providerId);
    badges.push(mode === 'inherit' ? t('card.badge.networkInherit')
      : mode === 'direct' ? t('card.badge.networkDirect')
        : mode === 'port' ? fmt(t('card.badge.networkPort'), { port: configured?.proxyPort ?? '' })
          : fmt(t('card.badge.networkGroup'), { group: configured?.groupId ?? '' }));
  }
  if (binding?.kind === 'newapi') badges.push(t('card.badge.newapi'));
  if (binding?.kind === 'cpa-pool') badges.push(t('card.badge.cpa'));
  return badges;
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).origin; } catch { return undefined; }
}

/**
 * Origins the provider's own proxy group must admit.
 * @param inferenceURL - the saved inference `baseURL` (or the adapter default when none is saved); undefined when unknown.
 * @param binding - the provider's usage binding; a New API binding on another origin adds that origin.
 * @returns the inference origin first, then a distinct New API origin; empty while the inference origin is unknown,
 * so a port is never saved without it.
 */
export function proxyOrigins(inferenceURL: string | undefined, binding: ProviderBindingView | undefined): string[] {
  const inference = originOf(inferenceURL);
  if (inference === undefined) return [];
  const quota = binding?.kind === 'newapi' ? originOf(binding.newapi?.baseUrl) : undefined;
  return quota === undefined || quota === inference ? [inference] : [inference, quota];
}

/**
 * Render the provider card extension.
 * @param props - owner props from the Models section plus the plugin's dependencies.
 * @returns the extension, or null on the add-provider draft card.
 */
export function ProviderCardExtras({ provider, configured, rpc, settings, t, openCatalog, subscribe }: ProviderCardOwner & ProviderCardDeps) {
  const providerId = provider.provider;
  const account = providerId === 'deepseek-account';
  const [open, setOpen] = useState(false);
  const [network, setNetwork] = useState<NetworkView | undefined>();
  const [networkError, setNetworkError] = useState<string | undefined>();
  const [binding, setBinding] = useState<ProviderBindingView | undefined>();
  const [bindingError, setBindingError] = useState<string | undefined>();
  // undefined: not read yet or the read failed; null: read, and the profile sets no `baseURL`.
  const [savedBaseURL, setSavedBaseURL] = useState<string | null | undefined>();
  const bodyId = useId();
  const { settingsNs, settingsPath } = provider;
  const pathKey = settingsPath.join('\n');

  const loadNetwork = useCallback(async () => {
    try { const view = await readNetwork(settings); setNetwork(view); setNetworkError(undefined); return view; }
    catch (error) { setNetworkError(error instanceof ModelsError ? error.detail : String(error)); throw error; }
  }, [settings]);
  const loadBinding = useCallback(async () => {
    try { setBinding(await readBinding(rpc, providerId)); setBindingError(undefined); }
    catch (error) { setBindingError(error instanceof ModelsError ? error.code : 'operationFailed'); }
  }, [rpc, providerId]);
  const loadBaseURL = useCallback(async () => {
    try { setSavedBaseURL((await readProviderBaseURL(settings, settingsNs, pathKey === '' ? [] : pathKey.split('\n'))) ?? null); }
    catch (_unreadable) { setSavedBaseURL(undefined); }
  }, [settings, settingsNs, pathKey]);
  const reload = useCallback(() => {
    if (!configured || account) return;
    void loadNetwork().catch(() => undefined);
    void loadBinding();
    void loadBaseURL();
  }, [configured, account, loadNetwork, loadBinding, loadBaseURL]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => (configured && !account ? subscribe?.(reload) : undefined), [configured, account, subscribe, reload]);

  if (!configured) return null;
  const badges = account ? [] : cardBadges(network, binding, providerId, t);
  const origins = proxyOrigins(savedBaseURL === undefined ? undefined : savedBaseURL ?? provider.defaultBaseURL, binding);
  return (
    <div className="vspm-slot-card">
      <div className="vspm-slot-summary">
        <span className="vspm-slot-badges">
          {badges.map(badge => <span key={badge} className="vspm-tag">{badge}</span>)}
        </span>
        <button type="button" className="vspm-disclosure" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}>
          <span className="vspm-disclosure-mark" aria-hidden="true">{open ? '▾' : '▸'}</span>
          {t('card.toggle')}
        </button>
      </div>
      {open && (
        <div id={bodyId} className="vspm-slot-body">
          {!account && (
            <NetworkPart key={network === undefined ? 'loading' : 'ready'} providerId={providerId} origins={origins}
              network={network} networkError={networkError} settings={settings} t={t} readback={loadNetwork} />
          )}
          {!account && (
            <BindingPart providerId={providerId} defaultBaseURL={provider.defaultBaseURL} binding={binding} bindingError={bindingError}
              rpc={rpc} t={t} reload={loadBinding} onSaved={setBinding} />
          )}
          <section className="vspm-slot-part">
            <h4 className="vspm-slot-title">{t('card.catalog')}</h4>
            <button type="button" className="vspm-link" onClick={() => openCatalog(providerId)}>{t('card.catalog.open')}</button>
          </section>
        </div>
      )}
    </div>
  );
}

function NetworkPart({ providerId, origins, network, networkError, settings, t, readback }: {
  providerId: string; origins: readonly string[]; network: NetworkView | undefined; networkError: string | undefined;
  settings: SettingsRemote; t: ModelsTranslate; readback: () => Promise<NetworkView | undefined>;
}) {
  const id = useId();
  const configured = network?.providerNetwork[providerId]?.configuredNetwork;
  const sharedGroups = (network?.proxyGroups ?? []).filter(group => !group.groupId.startsWith('provider:'));
  const [mode, setMode] = useState<NetworkMode>(() => networkMode(network, providerId));
  const [port, setPort] = useState(configured?.proxyPort ? String(configured.proxyPort) : '');
  const [groupId, setGroupId] = useState(configured?.groupId && !configured.groupId.startsWith('provider:') ? configured.groupId : sharedGroups[0]?.groupId ?? '');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [saved, setSaved] = useState(false);
  const save = async (choice: NetworkChoice) => {
    if (!network) return;
    setBusy(true); setNotice(undefined); setSaved(false);
    const outcome = await createReadbackWrite<void, NetworkView | undefined>({
      expectedRevision: network.revision,
      write: () => writeNetwork(settings, network, providerId, choice),
      readback,
      applied: view => networkApplied(view, providerId, choice),
      classify: error => (error instanceof ModelsError && (error.code === 'SETTINGS_CONFLICT' || error.code === 'NETWORK_REVISION_RETIRED') ? 'conflict' : 'failed'),
      maxUncertainResends: 0,
    }).run();
    if (outcome.kind === 'applied') { await readback().catch(() => undefined); setSaved(true); }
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
  const unsupported = network === undefined;
  return (
    <section className="vspm-slot-part">
      <h4 className="vspm-slot-title">{t('card.network')}</h4>
      <SegmentedControl id={`${id}-mode`} label={t('card.network')} value={mode} disabled={busy || unsupported}
        options={[
          { value: 'inherit', label: t('card.network.inherit') },
          { value: 'direct', label: t('card.network.direct') },
          { value: 'port', label: t('card.network.port') },
          ...(sharedGroups.length > 0 ? [{ value: 'group' as const, label: t('card.network.group') }] : []),
        ]}
        onChange={choose} />
      {networkError !== undefined
        ? <NoticeLine notice={{ tone: 'error', text: t('error.networkRead'), detail: networkError }} t={t} />
        : unsupported && <p className="vspm-hint">{t('detail.network.unsupported')}</p>}
      {mode === 'port' && !unsupported && (
        <form className="vspm-inline" onSubmit={(event) => {
          event.preventDefault();
          if (!portValid) { setNotice({ tone: 'error', text: t('detail.network.portInvalid') }); return; }
          if (!origins.length) { setNotice({ tone: 'error', text: t('detail.network.noOrigin') }); return; }
          void save({ mode: 'port', port: portNumber, origins });
        }}>
          <Input inputMode="numeric" aria-label={t('detail.network.port')} placeholder="7890" value={port} onChange={event => setPort(event.target.value.replace(/\D/gu, ''))} />
          <Button type="submit" variant="outline" size="sm" disabled={busy || !port}>{t('detail.network.save')}</Button>
        </form>
      )}
      {mode === 'group' && !unsupported && (
        <span className="vspm-inline">
          <select className="vspm-select" aria-label={t('detail.network.group')} value={groupId} onChange={event => setGroupId(event.target.value)}>
            {sharedGroups.map(group => <option key={group.groupId} value={group.groupId}>{group.groupId}</option>)}
          </select>
          <Button variant="outline" size="sm" disabled={busy || !groupId} onClick={() => { void save({ mode: 'group', groupId }); }}>{t('detail.network.save')}</Button>
        </span>
      )}
      {saved && <p className="vspm-hint" role="status">{t('saved')}</p>}
      <NoticeLine notice={notice} t={t} recheck={() => { setNotice(undefined); void readback().catch(() => setNotice({ tone: 'error', text: t('error.unconfirmed'), unconfirmed: true })); }} />
    </section>
  );
}

const BINDING_ERRORS: Readonly<Record<string, Parameters<ModelsTranslate>[0]>> = {
  PROVIDER_BINDING_INVALID: 'card.binding.error.invalid',
  PROVIDER_BINDING_CONFLICT: 'card.binding.error.conflict',
  PROVIDER_BINDING_LOCKED: 'card.binding.error.locked',
  PROVIDER_BINDING_UNAVAILABLE: 'card.binding.error.unavailable',
  PROVIDER_BINDING_INCONSISTENT: 'card.binding.error.inconsistent',
};

function BindingPart({ providerId, defaultBaseURL, binding, bindingError, rpc, t, reload, onSaved }: {
  providerId: string; defaultBaseURL: string | undefined; binding: ProviderBindingView | undefined; bindingError: string | undefined;
  rpc: ModelsRpc; t: ModelsTranslate; reload: () => Promise<void>; onSaved: (view: ProviderBindingView) => void;
}) {
  // The form remounts on each read revision so its drafts restart from the saved binding; the save outcome lives here
  // so a conflict notice stays visible after the conflict reload brings the newer revision.
  const [notice, setNotice] = useState<Notice | undefined>();
  return (
    <section className="vspm-slot-part">
      <h4 className="vspm-slot-title">{t('card.binding')}</h4>
      {binding === undefined
        ? bindingError === undefined
          ? <p className="vspm-hint">{t('card.binding.loading')}</p>
          : <p className="vspm-hint">{t(BINDING_ERRORS[bindingError] ?? 'card.binding.error.unavailable')}</p>
        : <BindingForm key={`${binding.revision}:${binding.kind}`} providerId={providerId} defaultBaseURL={defaultBaseURL} binding={binding} rpc={rpc} t={t}
          reload={reload} onSaved={onSaved} notice={notice} onNotice={setNotice} />}
    </section>
  );
}

/**
 * Split route accounts typed as comma- or newline-separated ids.
 * @param text - the field text.
 * @returns distinct non-empty ids in input order.
 */
export function routeAccountsOf(text: string): string[] {
  return [...new Set(text.split(/[\n,]/u).map(item => item.trim()).filter(Boolean))];
}

function BindingForm({ providerId, defaultBaseURL, binding, rpc, t, reload, onSaved, notice, onNotice }: {
  providerId: string; defaultBaseURL: string | undefined; binding: ProviderBindingView;
  rpc: ModelsRpc; t: ModelsTranslate; reload: () => Promise<void>; onSaved: (view: ProviderBindingView) => void;
  notice: Notice | undefined; onNotice: (notice: Notice | undefined) => void;
}) {
  const id = useId();
  const [kind, setKind] = useState<ProviderBindingView['kind']>(binding.kind);
  const [baseUrl, setBaseUrl] = useState(binding.newapi?.baseUrl ?? defaultBaseURL ?? '');
  const [multiplier, setMultiplier] = useState(binding.newapi?.billingMultiplier === undefined ? '' : String(binding.newapi.billingMultiplier));
  const [userId, setUserId] = useState(binding.newapi?.managementUserId ?? '');
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [accounts, setAccounts] = useState((binding.cpaPool?.routeAccounts ?? []).join('\n'));
  const [snapshotPath, setSnapshotPath] = useState(binding.cpaPool?.snapshotPath ?? '');
  const [busy, setBusy] = useState(false);
  const readOnly = !binding.writable;
  const cpaPoolReadOnly = readOnly || binding.cpaPoolWritable === false;
  const snapshotReadOnly = readOnly || binding.snapshotWritable === false;
  const joiningCpa = kind === 'cpa-pool' && binding.kind !== 'cpa-pool';
  const leavingCpa = kind !== 'cpa-pool' && binding.kind === 'cpa-pool';
  const poolMembershipLocked = cpaPoolReadOnly && (joiningCpa || leavingCpa);
  const cpaFieldsLocked = readOnly || joiningCpa && cpaPoolReadOnly;

  const patchOf = (): ProviderBindingPatch | Notice => {
    const common = { providerId, expectedRevision: binding.revision };
    if (kind === 'none') return { ...common, kind };
    if (kind === 'cpa-pool') {
      const routeAccounts = routeAccountsOf(accounts);
      if (!routeAccounts.length) return { tone: 'error', text: t('card.binding.routeAccountsRequired') };
      return { ...common, kind, cpaPool: { routeAccounts, ...(!snapshotReadOnly && snapshotPath.trim() ? { snapshotPath: snapshotPath.trim() } : {}) } };
    }
    if (!baseUrl.trim()) return { tone: 'error', text: t('card.binding.baseUrlRequired') };
    const factor = multiplier.trim() === '' ? undefined : Number(multiplier);
    if (factor !== undefined && (!Number.isFinite(factor) || factor <= 0 || factor > 100)) return { tone: 'error', text: t('card.binding.multiplierInvalid') };
    return { ...common, kind, newapi: {
      baseUrl: baseUrl.trim(),
      ...(factor === undefined ? {} : { billingMultiplier: factor }),
      ...(userId.trim() ? { managementUserId: userId.trim() } : {}),
      ...(key.trim() ? { managementApiKey: key.trim() } : clearKey ? { clearManagementApiKey: true } : {}),
    } };
  };
  const save = async () => {
    const patch = patchOf();
    if ('tone' in patch) { onNotice(patch); return; }
    setBusy(true); onNotice(undefined);
    try {
      const saved = await saveBinding(rpc, patch);
      onNotice(undefined);
      onSaved(saved);
    } catch (error) {
      const code = error instanceof ModelsError ? error.code : '';
      if (code === 'PROVIDER_BINDING_CONFLICT') await reload();
      onNotice({ tone: code === 'PROVIDER_BINDING_CONFLICT' ? 'warn' : 'error', text: t(BINDING_ERRORS[code] ?? 'card.binding.error.failed'), detail: code || undefined });
    } finally { setBusy(false); }
  };
  return (
    <form className="vspm-form vspm-slot-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {(readOnly || poolMembershipLocked) && <p className="vspm-notice-warn" role="status">{t('card.binding.locked')}</p>}
      <SegmentedControl id={`${id}-kind`} label={t('card.binding.mode')} value={kind} disabled={busy || readOnly}
        options={[
          { value: 'none', label: t('card.binding.none'), disabled: binding.kind === 'cpa-pool' && cpaPoolReadOnly },
          { value: 'newapi', label: t('card.binding.newapi'), disabled: binding.kind === 'cpa-pool' && cpaPoolReadOnly },
          { value: 'cpa-pool', label: t('card.binding.cpa'), disabled: binding.kind !== 'cpa-pool' && cpaPoolReadOnly },
        ]}
        onChange={setKind} />
      {kind === 'newapi' && (
        <>
          <label className="vspm-field"><span className="vspm-label">{t('card.binding.baseUrl')}</span>
            <Input value={baseUrl} disabled={readOnly} placeholder={defaultBaseURL} onChange={event => setBaseUrl(event.target.value)} /></label>
          <div className="vspm-slot-grid">
            <label className="vspm-field"><span className="vspm-label">{t('card.binding.multiplier')}</span>
              <Input inputMode="decimal" value={multiplier} disabled={readOnly} placeholder="1.0" onChange={event => setMultiplier(event.target.value)} /></label>
            <label className="vspm-field"><span className="vspm-label">{t('card.binding.userId')}</span>
              <Input value={userId} disabled={readOnly} onChange={event => setUserId(event.target.value)} /></label>
          </div>
          <label className="vspm-field">
            <span className="vspm-label">{t('card.binding.key')}{binding.newapi?.managementKeyConfigured ? ` · ${t('card.binding.keyConfigured')}` : ''}</span>
            <Input type="password" autoComplete="off" value={key} disabled={readOnly || clearKey} placeholder={binding.newapi?.managementKeyConfigured ? t('card.binding.keyPlaceholder') : ''} onChange={event => setKey(event.target.value)} />
          </label>
          {binding.newapi?.managementKeyConfigured && (
            <label className="vspm-radio">
              <input type="checkbox" checked={clearKey} disabled={readOnly || key.trim() !== ''} onChange={event => setClearKey(event.target.checked)} />
              <span>{t('card.binding.clearKey')}</span>
            </label>
          )}
          <p className="vspm-hint">{t('card.binding.newapiHint')}</p>
        </>
      )}
      {kind === 'cpa-pool' && (
        <>
          <label className="vspm-field"><span className="vspm-label">{t('card.binding.routeAccounts')}</span>
            <textarea className="vspm-textarea" rows={3} value={accounts} disabled={cpaFieldsLocked} onChange={event => setAccounts(event.target.value)} /></label>
          <label className="vspm-field"><span className="vspm-label">{t('card.binding.snapshotPath')}</span>
            <Input value={snapshotPath} disabled={snapshotReadOnly || cpaFieldsLocked} onChange={event => setSnapshotPath(event.target.value)} /></label>
        </>
      )}
      <span><Button type="submit" variant="outline" size="sm" disabled={busy || readOnly || poolMembershipLocked}>{t('card.binding.save')}</Button></span>
      <NoticeLine notice={notice} t={t} />
    </form>
  );
}
