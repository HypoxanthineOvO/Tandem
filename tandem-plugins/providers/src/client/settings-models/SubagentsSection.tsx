/**
 * Settings › Subagents: a standalone settings section that owns the routing
 * read, the single readback write (H-9), and the live invalidation reloads,
 * and renders {@link SubagentTab} under a header that states the default —
 * every role inherits the main conversation model.
 */
import { useCallback, useEffect, useState } from 'react';
import { ErrorState, Skeleton, SkeletonGate, Toast, useToastSlot } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConsoleV3View } from '../../console-v3-contract.js';
import { ModelsError, readModels, type ModelsRpc } from './rpc.js';
import { NoticeLine, routingNotice, writeSectionsOnce, type ModelsTranslate, type Notice } from './shared.js';
import { SubagentTab, type SectionsEdit } from './SubagentTab.js';

/** Props supplied by the plugin's registration. */
export interface SubagentsSectionProps {
  rpc: ModelsRpc;
  t: ModelsTranslate;
  /** Subscribe to Host invalidations that can change roles or models; returns the unsubscribe. */
  subscribe?: ((reload: () => void) => () => void) | undefined;
}

/**
 * Render Settings › Subagents.
 * @param props - RPC face, translator, and the invalidation subscription.
 * @returns the section content.
 */
export function SubagentsSection({ rpc, t, subscribe }: SubagentsSectionProps) {
  const [view, setView] = useState<ConsoleV3View | undefined>();
  const [loadError, setLoadError] = useState<ModelsError | undefined>();
  const [notice, setNotice] = useState<Notice | undefined>();
  const toast = useToastSlot();

  const load = useCallback(async (): Promise<boolean> => {
    try {
      setView(await readModels(rpc));
      setLoadError(undefined);
      return true;
    } catch (error) {
      setLoadError(error instanceof ModelsError ? error : new ModelsError('operationFailed', String(error)));
      return false;
    }
  }, [rpc]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribe?.(() => { void load(); }), [subscribe, load]);

  const edit: SectionsEdit = async (next, applied) => {
    if (!view) return;
    setNotice(undefined);
    const { outcome, view: latest } = await writeSectionsOnce(rpc, view, next({ modelRouting: view.config.modelRouting, expertRouting: view.config.expertRouting }), applied);
    if (latest) setView(latest);
    if (outcome.kind === 'applied') toast.show({ text: t('saved') });
    setNotice(routingNotice(outcome, t));
  };
  const recheck = () => {
    setNotice(undefined);
    void load().then((ok) => { if (!ok) setNotice({ tone: 'error', text: t('error.unconfirmed'), unconfirmed: true }); });
  };

  return (
    <div className="vspm-page">
      <header className="vspm-section-header">
        <h2 className="vspm-title">{t('sub.title')}</h2>
        <p className="vspm-intro">{t('sub.subtitle')}</p>
      </header>
      <SkeletonGate loading={view === undefined && loadError === undefined} skeleton={<Skeleton shape="block" height={160} />} slowLabel="" busyLabel="">
        {view === undefined
          ? loadError && <ErrorState message={t('error.load')} details={loadError.detail} actions={[{ label: t('error.retry'), onClick: () => { void load(); } }]} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
          : (
            <>
              <NoticeLine notice={notice} t={t} recheck={recheck} />
              <SubagentTab view={view} t={t} edit={edit} />
            </>
          )}
      </SkeletonGate>
      {toast.toast && <Toast key={toast.toast.key} text={toast.toast.text} placement="corner" holdMs={toast.toast.holdMs} onDone={toast.dismiss} />}
    </div>
  );
}
