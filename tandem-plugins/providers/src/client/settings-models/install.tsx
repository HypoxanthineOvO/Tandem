/**
 * Register this plugin's Settings surfaces: the provider-card extension under
 * each built-in adapter namespace and the footer of the ui-settings-models
 * Models page, and the standalone Settings › Subagents section. The Models
 * page itself belongs to ui-settings-models; this plugin registers no second
 * Models section.
 */
import type React from 'react';
import { closeTopModal } from '@deepseek-ai/dsh-client-ui-primitives';
import { invalidateConsoleCache, type StatusRpc } from '../status-board/data-sources.js';
import { CATALOG_HASH_PREFIX, STATUS_REFRESH_EVENT } from '../status-board/status-board.js';
import { ModelsFooter } from './ModelsFooter.js';
import { ProviderCardExtras, type ProviderCardOwner } from './ProviderCardExtras.js';
import type { ModelsRpc, SettingsRemote } from './rpc.js';
import type { ModelsTranslate } from './shared.js';
import { SubagentsSection } from './SubagentsSection.js';

/** Adapter namespaces whose provider cards receive the extension. */
export const PROVIDER_CARD_KEYS = ['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account'] as const;

/** Host events after which provider, credential, or routing views are re-read. */
export const INVALIDATION_EVENTS = ['credentials/record-updated', 'settings/document-updated', 'llm/adapters-updated'] as const;

interface RemoteFace {
  settings: SettingsRemote;
  llm?: { listConfigurableProviders(): Promise<{ ok: boolean; value?: ReadonlyArray<{ provider: string }> }> };
  $on?(name: string, listener: () => void): () => void;
}

/** The apply-closure context this installer reads. */
export interface SettingsModelsContext {
  get(key: string): unknown;
  on(event: 'connection/reset', callback: () => void): () => void;
  slots: { inject(name: string, factory: () => unknown): void; register(config: unknown, component: React.ComponentType<any>): unknown };
}

/**
 * Install the Settings › Models extensions and Settings › Subagents.
 * @param ctx - the plugin's client context.
 * @param deps - the connection RPC face and the `vsp.settings-models` translator.
 */
export function installSettingsModels(ctx: SettingsModelsContext, deps: { rpc: ModelsRpc; t: ModelsTranslate }): void {
  const { rpc, t } = deps;
  const remote = () => ctx.get('remote') as RemoteFace;
  // `remote.settings` resolves only once the Settings remote is served; read it per call, never during apply.
  const settings: SettingsRemote = {
    describe: () => remote().settings.describe(),
    mutate: (ns, ops, expectedRevision) => remote().settings.mutate(ns, ops, expectedRevision),
  };
  const subscribe = (reload: () => void): (() => void) => {
    const offs = [...INVALIDATION_EVENTS.map(name => remote().$on?.(name, reload)), ctx.on('connection/reset', reload)];
    return () => { for (const off of offs) off?.(); };
  };
  const selectStatus = () => {
    if (typeof document !== 'undefined') closeTopModal(document);
    invalidateConsoleCache(rpc as unknown as StatusRpc);
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(STATUS_REFRESH_EVENT));
    (ctx.get('layout') as { selectPanel(id: string): void }).selectPanel('vsp-console');
  };
  const openCatalog = (sourceId: string) => { selectStatus(); window.location.hash = `${CATALOG_HASH_PREFIX}${encodeURIComponent(sourceId)}`; };
  const listConfigurable = async (): Promise<readonly string[]> => {
    const injectedLlm = ctx.get('remote.llm') as RemoteFace['llm'] | undefined;
    const llm = injectedLlm?.listConfigurableProviders ? injectedLlm : remote().llm;
    const response = await llm?.listConfigurableProviders();
    if (!response?.ok || !response.value) throw new Error('listConfigurableProviders');
    return response.value.map(entry => entry.provider);
  };

  const ProviderCard = (props: ProviderCardOwner) => (
    <ProviderCardExtras provider={props.provider} configured={props.configured} keyConfigured={props.keyConfigured}
      rpc={rpc} settings={settings} t={t} openCatalog={openCatalog} subscribe={subscribe} />
  );
  for (const key of PROVIDER_CARD_KEYS) {
    ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({ name: 'settings.models.provider-card', key }, ProviderCard));
  }
  const Footer = () => <ModelsFooter rpc={rpc} t={t} listConfigurable={listConfigurable} openStatus={selectStatus} openCatalog={openCatalog} subscribe={subscribe} />;
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({ name: 'settings.models.footer', id: 'vsp-models-footer', order: 10, label: () => t('footer.external') }, Footer));
  const Subagents = () => <SubagentsSection rpc={rpc} t={t} subscribe={subscribe} />;
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'vsp-subagents', order: 15, label: () => t('sub.nav') }, Subagents));
}
