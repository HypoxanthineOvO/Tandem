/**
 * Settings › Models › Quota (spec 04-modules §4.2, S-10): a read-only list of
 * the VSP-018 quota readings. Used share is shown as "used x%"; a missing
 * value reads "unknown" and a failed card reads failed (COMMON 7: an explicit
 * unsupported network binding is a failure, never 0).
 * Cards follow the Status board rules (COMMON 22, VSP-036/037): only `configured === true`
 * cards show, grouped into one source card by the card's own `sourceId` with one row per
 * account; a card without these fields (older Host) shows on its own, unfiltered — a missing
 * field is not false.
 * TODO(fe-status): replace the rows with the exported QuotaTable once fe-status-2 lands.
 */
import { useMemo } from 'react';
import { ErrorState, Skeleton, SkeletonGate, StatusBadge } from '@deepseek-ai/dsh-client-ui-primitives';
import type { QuotaCardView, QueryFailure } from '../../quota-types.js';
import type { QuotaRpc } from '../quota-store.js';
import { neutralFailure } from '../status-board/quota-view.js';
import { useQuotaStore } from '../use-quota-store.js';
import type { ModelsKey } from './locales.js';
import type { ModelsRpc } from './rpc.js';

type T = (key: ModelsKey) => string;

function fmt(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : match));
}

const FAILURE_KEYS: Readonly<Record<QueryFailure, ModelsKey>> = {
  'not-configured': 'quota.failure.notConfigured',
  'unsupported': 'quota.failure.unsupported',
  'auth-required': 'quota.failure.auth',
  'forbidden': 'quota.failure.auth',
  'rate-limited': 'quota.failure.rateLimited',
  'network': 'quota.failure.network',
  'timeout': 'quota.failure.network',
  'schema-mismatch': 'quota.failure.other',
  'account-unmatched': 'quota.failure.other',
  'not-reported': 'quota.failure.notReported',
};

function resetText(at: number | undefined, t: T): string | undefined {
  if (at === undefined) return undefined;
  return fmt(t('quota.resets'), { time: new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(at) });
}

/**
 * Render the Quota tab.
 * @param props - RPC face, translator, and the optional Status link.
 * @returns the tab content.
 */
export function QuotaTab({ rpc, t, openStatus }: { rpc: ModelsRpc; t: T; openStatus?: (() => void) | undefined }) {
  const quota = useQuotaStore(rpc as unknown as QuotaRpc);
  const cards = useMemo(
    () => quota.view?.cards.filter(card => !card.hidden && card.configured !== false),
    [quota.view],
  );
  const retry = () => { void quota.store.refresh(); };
  return (
    <div className="vspm-list">
      {openStatus && (
        <div className="vspm-tab-head">
          <button type="button" className="vspm-link" onClick={openStatus}>{t('quota.openStatus')} ›</button>
        </div>
      )}
      <SkeletonGate loading={cards === undefined && quota.error === undefined} skeleton={<Skeleton shape="block" height={120} />} slowLabel="" busyLabel="">
        {quota.error && cards === undefined
          ? <ErrorState message={t('quota.loadError')} details={quota.error} actions={[{ label: t('error.retry'), onClick: retry }]} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
          : cards?.length === 0
            ? <p className="vspm-empty">{t('quota.empty')}</p>
            : (
              <>
                {quota.error && <ErrorState layout="inline" message={t('quota.loadError')} details={quota.error} actions={[{ label: t('error.retry'), onClick: retry }]} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />}
                {groupCards(cards ?? []).map(group => (
                  <section key={group.key} className="vspm-group">
                    <h3 className="vspm-group-title">{group.name}</h3>
                    <div className="vspm-card">
                      {group.cards.map(card => <QuotaRow key={card.id} card={card} t={t} />)}
                    </div>
                  </section>
                ))}
              </>
            )}
      </SkeletonGate>
    </div>
  );
}

/**
 * Group cards by their own `sourceId`; a card without one is its own group.
 * @param cards - visible cards.
 * @returns groups in first-seen order.
 */
export function groupCards(cards: readonly QuotaCardView[]): Array<{ key: string; name: string; cards: QuotaCardView[] }> {
  const groups = new Map<string, { key: string; name: string; cards: QuotaCardView[] }>();
  for (const card of cards) {
    const key = card.sourceId === undefined ? `card:${card.id}` : `source:${card.sourceId}`;
    const group = groups.get(key) ?? { key, name: card.sourceName, cards: [] };
    group.cards.push(card);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function QuotaRow({ card, t }: { card: QuotaCardView; t: T }) {
  const readings = card.readings;
  const failures = [...(readings?.failures ?? []), ...(card.failure ? [{ reason: card.failure }] : [])];
  const nonNeutral = failures.filter(f => !neutralFailure(f));
  const failed = card.configured !== false && card.state !== 'not-configured' && (nonNeutral.length > 0 || (failures.length === 0 && card.state === 'unavailable' && card.checkedAt !== undefined));
  return (
    <div className="vspm-quota">
      <div className="vspm-row-title">
        <span className="vspm-row-name">{card.name}</span>
        {failed && <StatusBadge state="failed" label={t('badge.quotaFailed')} title={nonNeutral.map(f => t(FAILURE_KEYS[f.reason] ?? 'quota.failure.other')).join(' · ')} />}
      </div>
      {(card.state === 'not-configured' || card.configured === false) && <span className="vspm-row-sub">{t('quota.failure.notConfigured')}</span>}
      {(readings?.windows ?? []).map(window => {
        const percent = window.state === 'unavailable' ? undefined : window.percent;
        return (
          <div key={window.id} className="vspm-quota-window">
            <span className="vspm-quota-label">{window.label}</span>
            <span className="vspm-quota-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }} data-unknown={percent === undefined || undefined} /></span>
            <span className="vspm-quota-value">{percent === undefined ? t('quota.unknown') : fmt(t('quota.used'), { percent: Math.round(percent) })}</span>
            <span className="vspm-row-meta">{resetText(window.resetAt, t)}</span>
          </div>
        );
      })}
      {(readings?.balances ?? []).map(balance => (
        <div key={balance.id} className="vspm-quota-window">
          <span className="vspm-quota-label">{t('quota.balance')}</span>
          <span className="vspm-quota-value">{balance.unit.unit === 'money' ? `${balance.remaining} ${balance.unit.currency}` : `${balance.remaining} ${balance.unit.unit === 'points' ? balance.unit.label : balance.unit.label ?? balance.unit.unit}`}</span>
        </div>
      ))}
      {failures.length > 0 && (
        <span className={nonNeutral.length > 0 ? 'vspm-row-sub vspm-failure' : 'vspm-row-sub'}>{failures.map(f => t(FAILURE_KEYS[f.reason] ?? 'quota.failure.other')).join(' · ')}</span>
      )}
    </div>
  );
}
