/** Bind the source-health projection to this profile's live Session publications. */
import type { ProviderIdMap } from './provider-ids.js';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-app-boot';
import { pluginRecordOf } from '@deepseek-ai/dsh-session';
import { DISPATCH_RECEIPT, type DispatchReceipt } from './dispatch-receipts.js';
import { SourceHealthWorkerClient, UNAVAILABLE, type ReadMethod } from './source-health-worker-client.js';

/** The profile owns collection; attempt identifiers are served only through the owner route. */
export function registerSourceHealth(ctx: Context,
  identify: (route: DispatchReceipt['route']) => { sourceId: string; canonicalModelId: string } | undefined,
  visible: () => ReadonlySet<string>,
  aliases: () => ProviderIdMap = () => ({}),
) {
  let ledger: SourceHealthWorkerClient | undefined;
  ctx.inject(['profileContext'], scope => {
    scope.effect(() => {
      const profile = scope.get('profileContext');
      if (profile === undefined) return () => {};
      try {
        const instance = new SourceHealthWorkerClient(join(profile.dir, 'source-health', 'source-health-v1.sqlite'), event => {
          if (event === 'lost-receipts') ctx.logger.warn('VSP source health: receipts lost; coverage is partial');
          else ctx.logger.warn('VSP source health worker: %s', event);
        });
        ledger = instance;
        return async () => { if (ledger === instance) ledger = undefined; await instance.close(); };
      } catch (error) {
        ctx.logger.warn('VSP source health unavailable', error instanceof Error ? error.name : 'unknown');
        return () => {};
      }
    }, 'VSP: own source health ledger');
  });
  ctx.on('session/event', (session, event) => {
    if (ledger === undefined || (event.type as string) !== DISPATCH_RECEIPT) return;
    const record = pluginRecordOf(event);
    if (record?.type !== DISPATCH_RECEIPT) return;
    const value = record.data;
    if (!value || typeof value !== 'object' || !('route' in value) || !value.route || typeof value.route !== 'object'
      || !('provider' in value.route) || typeof value.route.provider !== 'string' || !('model' in value.route) || typeof value.route.model !== 'string'
      || !('sessionId' in value) || value.sessionId !== session.id) return;
    const receipt = value as DispatchReceipt;
    ledger.observe(receipt, identify(receipt.route));
  });
  ctx.on('session/disposed', (session) => { ledger?.disposeSession(session.id); });
  async function read(method: ReadMethod, payload: unknown) {
    const owner = ledger;
    if (!owner) return UNAVAILABLE;
    try {
      const sources = [...visible()];
      const renames = aliases();
      const result = await owner.read(method, payload, sources, renames);
      if (ledger !== owner) return UNAVAILABLE;
      const current = visible();
      return sources.every(source => current.has(source)) && JSON.stringify(renames) === JSON.stringify(aliases()) ? result : UNAVAILABLE;
    } catch (error) {
      ctx.logger.warn('VSP source health read failed', error instanceof Error ? error.name : 'unknown');
      return UNAVAILABLE;
    }
  }
  return { read: (payload: unknown) => read('read', payload), attempts: (payload: unknown) => read('attempts', payload) };
}
