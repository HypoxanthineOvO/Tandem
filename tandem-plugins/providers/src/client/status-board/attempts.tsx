/** Recent requests and their independently observed routes, scoped to the selected channel. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, EmptyState, ErrorState, IconChevronRightOutlineRegular, Skeleton, SkeletonGate } from '@deepseek-ai/dsh-client-ui-primitives';
import type { SourceHealthAttempt } from '../../source-health-attempts.js';
import { cpaBaseModel, cpaModelAccount } from '../../cpa-account.js';
import { modelDisplayName, providerDisplayName } from '../../model-display-name.js';
import { loadAttemptPage, type AttemptPage, type StatusRpc } from './data-sources.js';
import type { StatusKey, StatusT } from './locales.js';
import type { HealthNames } from './success.js';

const ROUTE_ROWS = [
  ['configured', 'attemptConfigured'], ['prepared', 'attemptPrepared'], ['dispatched', 'attemptDispatched'], ['actual', 'attemptActual'],
] as const;
const OUTCOMES: Record<NonNullable<SourceHealthAttempt['outcome']>, StatusKey> = {
  success: 'attemptSuccess', error: 'attemptError', cancelled: 'attemptCancelled', unknown: 'unknown',
};

function attemptTime(at: number, t: StatusT): string {
  return new Intl.DateTimeFormat(t('localeTag'), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

function outcome(attempt: SourceHealthAttempt, t: StatusT): string {
  return t(attempt.outcome ? OUTCOMES[attempt.outcome] : 'noRate');
}

function formatAttemptRoute(route: NonNullable<SourceHealthAttempt['configured']>, names?: HealthNames): string {
  const provider = names ? names.source(route.provider) : providerDisplayName(route.provider);
  const account = cpaModelAccount(route.model)?.replace(/^cpa(?=\d)/, 'CPA ');
  const bare = cpaBaseModel(route.model);
  const model = names ? names.model(bare) : modelDisplayName(bare);
  return [provider, account, model, route.reasoningEffort].filter(Boolean).join(' · ');
}

function RequestDetail({ attempt, names, t }: { attempt: SourceHealthAttempt; names?: HealthNames | undefined; t: StatusT }) {
  const damaged = attempt.outcome === 'error';
  const labels = { details: t('details'), copy: t('copy'), copied: t('copied') };
  return <div className="vst-detail-body">
    <div className="vst-attempt-meta"><time dateTime={new Date(attempt.at).toISOString()}>{attemptTime(attempt.at, t)}</time>
      {!damaged && <span className="vst-muted">{outcome(attempt, t)}</span>}
    </div>
    <dl className="vst-attempt-routes">
      {ROUTE_ROWS.map(([field, key]) => {
        const route = attempt[field];
        return <div className="vst-kv" key={field}><dt className="vst-muted">{t(key)}</dt>
          <dd>{route ? formatAttemptRoute(route, names) : t('noRate')}</dd>
        </div>;
      })}
    </dl>
    {(damaged || attempt.errorCode) && <ErrorState layout="inline" message={outcome(attempt, t)} details={attempt.errorCode} labels={labels} />}
  </div>;
}

/**
 * Keeps a channel's pagination state while the user views a request and aborts on dismissal.
 * @param props - Exact channel identity, selection and the callback to open a request.
 * @returns The active recent-requests list or detail body.
 */
export function ChannelAttempts({ rpc, sourceId, canonicalModelId, channelName, names, t, selected, onOpen }: {
  rpc: StatusRpc; sourceId: string; canonicalModelId: string; channelName: string; names?: HealthNames | undefined; t: StatusT;
  selected: SourceHealthAttempt | undefined; onOpen: (attempt: SourceHealthAttempt) => void;
}) {
  const [page, setPage] = useState<AttemptPage>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<string>();
  const flight = useRef<AbortController | undefined>(undefined);
  const load = useCallback(async (previous?: AttemptPage) => {
    if (flight.current || !canonicalModelId) return;
    const controller = new AbortController();
    flight.current = controller;
    setPending(true);
    setError(undefined);
    const result = await loadAttemptPage(rpc, { sourceId, canonicalModelId, window: '24h' }, previous, controller.signal);
    if (flight.current !== controller) return;
    flight.current = undefined;
    setPending(false);
    if (result.ok) setPage(result.value);
    else setError(result.code);
  }, [rpc, sourceId, canonicalModelId]);
  useEffect(() => {
    void load();
    return () => { flight.current?.abort(); flight.current = undefined; };
  }, [load]);

  const labels = { details: t('details'), copy: t('copy'), copied: t('copied') };
  const latestSelected = page?.rows.find(row => row.attemptId === selected?.attemptId) ?? selected;
  if (latestSelected) return <RequestDetail attempt={latestSelected} names={names} t={t} />;
  return <div className="vst-detail-body">
    <p className="vst-muted vst-scope">{channelName}</p>
    {!canonicalModelId ? <EmptyState message={t('recentRequestsUnavailable')} /> : <>
      {page && page.coverage !== 'observed' && <p role="status" className="vst-notice">{t('attemptCoverage')}</p>}
      {error && <ErrorState layout="inline" message={t('recentRequestsUnavailable')} labels={labels}
        details={/^SOURCE_HEALTH_[A-Z_]+$/.test(error) ? error : undefined} actions={[{ label: t('retry'), onClick: () => { void load(page); } }]} />}
      <SkeletonGate loading={pending && !page} busyLabel={t('loading')} slowLabel={t('slow')} skeleton={<div className="vst-attempt-list"><Skeleton /><Skeleton /><Skeleton /></div>}>
        {page && (page.rows.length ? <ul className="vst-attempt-list">
          {page.rows.map(row => <li key={row.attemptId}>
            <button className="vst-attempt-row" type="button" onClick={() => onOpen(row)} aria-label={t('openRequest', { time: attemptTime(row.at, t), outcome: outcome(row, t) })}>
              <time dateTime={new Date(row.at).toISOString()}>{attemptTime(row.at, t)}</time>
              <span className="vst-attempt-outcome" data-error={row.outcome === 'error' || undefined}>{outcome(row, t)}</span>
              <IconChevronRightOutlineRegular size={16} aria-hidden="true" />
            </button>
          </li>)}
        </ul> : <EmptyState message={t('emptyAttempts')} />)}
        {page?.nextCursor && !error && <Button variant="outline" size="sm" disabled={pending} onClick={() => { void load(page); }}>{t('loadMore')}</Button>}
      </SkeletonGate>
    </>}
  </div>;
}
