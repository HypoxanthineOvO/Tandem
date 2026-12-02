/**
 * Quota tab: QuotaTable (list) and quota cards, source detail with per-account cards.
 * QuotaTable/QuotaCards/SourceDetail are also reused by Settings › Models › Quota.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button, Disclosure, ErrorState, GlyphButton, IconChevronRightOutlineRegular, IconChevronsUpDownOutlineRegular,
  IconPinFillRegular, IconPinOutlineRegular, Menu, SegmentedControl, StatusBadge, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { QuotaAccountReadings } from '../../quota-types.js';
import { invalidateAccountsCache, peekAccountsCache, readSourceAccounts, type SourceAccountView, type SourceAccountsView, type StatusRpc } from './data-sources.js';
import { formatAmount, formatDuration, formatHour } from './format.js';
import type { StatusKey, StatusT } from './locales.js';
import {
  arrangeQuotaCards, arrangeQuotaRows, CPA_QUOTA_SECTIONS, neutralFailure, readingColumns, usedTone,
  type BalanceCell, type FailureCell, type QuotaOrderPreference, type QuotaSection, type QuotaSort, type QuotaSourceRow, type SourceKind, type StatusQuotaRows, type WindowCell, type WindowColumns,
} from './quota-view.js';

const KIND_KEY: Record<SourceKind, StatusKey> = { official: 'kindOfficial', gateway: 'kindGateway', relay: 'kindRelay' };
const SECTION_KEY: Record<QuotaSection, StatusKey> = { ...KIND_KEY, pinned: 'groupPinned', cpaClaude: 'cpaClaude', cpaCodex: 'cpaCodex' };
const ORDER_KEY = 'vsp-providers.status.quota-order.v1';
const VIEW_KEY = 'vsp-providers.status.quota-view.v1';

/** Read a JSON preference; unavailable or malformed storage yields the fallback. */
function readPref<T>(storage: 'local' | 'session', key: string, fallback: T): T {
  try {
    const store = storage === 'local' ? localStorage : sessionStorage;
    const raw = store.getItem(key);
    return raw === null ? fallback : { ...fallback, ...JSON.parse(raw) as T };
  } catch { return fallback; }
}
function writePref(storage: 'local' | 'session', key: string, value: unknown): void {
  try { (storage === 'local' ? localStorage : sessionStorage).setItem(key, JSON.stringify(value)); }
  catch { /* A full or blocked storage keeps the in-memory preference for this visit. */ }
}

/** Kind label tag shown after a source name. */
export function KindTag({ kind, t }: { kind: SourceKind; t: StatusT }) {
  return <Tag tone="neutral" className="vst-kind">{t(KIND_KEY[kind])}</Tag>;
}

const LABEL_BY_DURATION: Record<number, StatusKey> = { 18_000: 'colFiveHour', 604_800: 'colSevenDay', 86_400: 'windowDaily' };
const LABEL_BY_KEY: Record<string, StatusKey> = { fiveHour: 'colFiveHour', weekly: 'colSevenDay', daily: 'windowDaily', monthly: 'windowMonthly' };
/** Localized window name: known durations and Host label keys are translated, other labels kept verbatim. */
export function windowLabel(cell: WindowCell, t: StatusT): string {
  const key = (cell.durationSeconds !== undefined ? LABEL_BY_DURATION[cell.durationSeconds] : undefined) ?? LABEL_BY_KEY[cell.label];
  return key ? t(key) : cell.label;
}

/** One window: "已用 x%" + reset time + 4px bar; unknown shows "未知" over a dashed empty track. */
export function WindowCellView({ cell, t, now, showLabel = false }: { cell: WindowCell | undefined; t: StatusT; now: number; showLabel?: boolean }) {
  if (!cell) return <span className="vst-cell vst-cell-empty" aria-hidden="true">—</span>;
  const locale = t('localeTag');
  const label = showLabel ? <span className="vst-cell-label">{windowLabel(cell, t)}</span> : null;
  if (cell.usedPercent === undefined) {
    return <span className="vst-cell" data-state="unknown">
      <span className="vst-cell-text">{label}<span className="vst-muted">{t('unknown')}</span></span>
      <span className="vst-bar" data-unknown="true" aria-hidden="true" />
    </span>;
  }
  const used = Math.round(cell.usedPercent);
  const reset = cell.resetAt !== undefined && cell.resetAt > now ? t('resetIn', { t: formatDuration(cell.resetAt - now, locale) }) : '';
  return <span className="vst-cell" data-tone={usedTone(cell.usedPercent)} data-stale={cell.stale || undefined} title={cell.stale ? t('quotaPreviousReading') : undefined}>
    <span className="vst-cell-text">
      {label}
      {cell.highest && <span className="vst-muted">{t('highestUsed')}</span>}
      <strong className="vst-used">{used >= 100 ? t('usedUp') : t('used', { p: used })}</strong>
      {reset && <span className="vst-muted vst-reset">{reset}</span>}
    </span>
    <span className="vst-bar" aria-hidden="true"><span className="vst-fill" style={{ width: `${String(Math.max(used, 1))}%` }} /></span>
  </span>;
}

function BalanceView({ balance, t }: { balance: BalanceCell; t: StatusT }) {
  return <span className="vst-cell" data-state="balance" data-stale={balance.stale || undefined} title={balance.stale ? t('quotaPreviousReading') : undefined}><span className="vst-cell-text"><strong className="vst-used">{t('balanceLeft', { v: formatAmount(balance.remaining, balance.unit, t('localeTag')) })}</strong></span></span>;
}

/** Other windows and balances stacked in the fourth column. */
function OtherCell({ columns, t, now }: { columns: WindowColumns; t: StatusT; now: number }) {
  if (!columns.other.length && !columns.balances.length) return <span className="vst-cell vst-cell-empty" aria-hidden="true">—</span>;
  return <span className="vst-other">
    {columns.other.map(cell => <WindowCellView key={cell.id} cell={cell} t={t} now={now} showLabel />)}
    {columns.balances.map(balance => <BalanceView key={balance.id} balance={balance} t={t} />)}
  </span>;
}

/** Windows as labeled stacked bars (cards, detail panel, phone rows). */
export function WindowStack({ columns, t, now }: { columns: WindowColumns; t: StatusT; now: number }) {
  const cells = [columns.fiveHour, columns.sevenDay, ...columns.other].filter((cell): cell is WindowCell => cell !== undefined);
  if (!cells.length && !columns.balances.length) return <p className="vst-muted vst-small">{t('detailNoWindows')}</p>;
  return <div className="vst-stack">
    {cells.map(cell => <WindowCellView key={cell.id} cell={cell} t={t} now={now} showLabel />)}
    {columns.balances.map(balance => <BalanceView key={balance.id} balance={balance} t={t} />)}
  </div>;
}

function failureText(failure: FailureCell, t: StatusT): string {
  return t(`fail_${failure.reason.replaceAll('-', '_')}` as StatusKey);
}

/** Neutral label of a row or card whose only failures say it has no quota query. */
function neutralLabel(failures: readonly FailureCell[], t: StatusT): string {
  return t(failures.some(failure => failure.reason === 'unsupported') ? 'queryUnsupported' : 'queryNotConfigured');
}

/** Short failure summary: the distinct reasons of the failures that are real read failures. */
function failedSummary(failures: readonly FailureCell[], t: StatusT): string {
  const reasons = [...new Set(failures.filter(failure => !neutralFailure(failure)).map(failure => failureText(failure, t)))];
  return reasons.length ? t('queryFailedReason', { reason: reasons.join(' · ') }) : t('queryFailed');
}

/** The no-query state: a neutral tag, never the failure badge. */
function NeutralState({ failures, t }: { failures: readonly FailureCell[]; t: StatusT }) {
  return <Tag tone="quiet" className="vst-neutral">{neutralLabel(failures, t)}</Tag>;
}

/** Per-source account inventory, read on demand and kept for the board's lifetime. */
export interface AccountsState { status: 'loading' | 'ready' | 'error'; value?: SourceAccountsView; code?: string }
export function useAccountsCache(rpc: StatusRpc) {
  const [entries, setEntries] = useState<Record<string, AccountsState>>(() => {
    const initial: Record<string, AccountsState> = {};
    for (const [id, item] of Object.entries(peekAccountsCache(rpc))) {
      initial[id] = { status: 'ready', value: item.value };
    }
    return initial;
  });
  const requested = useRef(new Set<string>());
  const ensure = useCallback(async (sourceId: string, force = false): Promise<void> => {
    if (!force) {
      const warm = peekAccountsCache(rpc)[sourceId];
      if (warm?.fresh) {
        requested.current.add(sourceId);
        setEntries(current => current[sourceId]?.value === warm.value ? current : { ...current, [sourceId]: { status: 'ready', value: warm.value } });
        return;
      }
      if (requested.current.has(sourceId)) return;
    }
    requested.current.add(sourceId);
    setEntries(current => ({ ...current, [sourceId]: { ...current[sourceId], status: current[sourceId]?.value ? 'ready' : 'loading' } }));
    const result = await readSourceAccounts(rpc, sourceId, force);
    setEntries(current => ({ ...current, [sourceId]: result.ok ? { status: 'ready', value: result.value } : { status: 'error', code: result.code, ...(current[sourceId]?.value ? { value: current[sourceId]!.value } : {}) } }));
  }, [rpc]);
  const invalidate = useCallback(async () => {
    invalidateAccountsCache(rpc);
    const ids = [...requested.current];
    requested.current.clear();
    await Promise.all(ids.map(id => ensure(id, true)));
  }, [rpc, ensure]);
  return { entries, ensure: (sourceId: string, force = false) => { void ensure(sourceId, force); }, invalidate };
}
export type AccountsCache = ReturnType<typeof useAccountsCache>;

function membershipTag(account: SourceAccountView, t: StatusT) {
  if (account.membership === 'in-pool') return <Tag tone="neutral">{t('membershipIn')}</Tag>;
  if (account.membership === 'outside-pool') return <Tag tone="outline" className="vst-warn-tag">{t('membershipOut')}</Tag>;
  return <Tag tone="quiet">{t('membershipUnknown')}</Tag>;
}

/** One account sub-card: label, membership, its own readings; never the pool reading (MF-20). */
export function AccountCard({ account, t, now }: { account: SourceAccountView; t: StatusT; now: number }) {
  const allFailures: FailureCell[] = account.readings.flatMap(reading => reading.failures.map(failure => ({ accountId: account.accountId, reason: failure.reason })));
  const failures = allFailures.filter(failure => !neutralFailure(failure));
  const values = account.readings.filter(reading => reading.windows.length || reading.balances.length);
  return <div className="vst-account" data-failed={failures.length > 0 && !values.length || undefined}>
    <div className="vst-account-head">
      <span className="vst-account-name">{account.label}</span>
      <span className="vst-account-tags">
        {membershipTag(account, t)}
        <StatusBadge state={failures.length ? 'failed' : null} label={t('queryFailed')} title={failures.map(failure => failureText(failure, t)).join(' · ')} />
      </span>
    </div>
    {values.length
      ? values.map((reading, index) => <WindowStack key={`${reading.scope}-${String(index)}`} columns={readingColumns(reading)} t={t} now={now} />)
      : allFailures.length
        ? <p className="vst-muted vst-small">{[...new Set(allFailures.map(failure => failureText(failure, t)))].join(' · ')}</p>
        : <p className="vst-muted vst-small">{t('accountReadingsUnknown')}</p>}
  </div>;
}

function GroupReadings({ readings, t, now }: { readings: QuotaAccountReadings[]; t: StatusT; now: number }) {
  const shown = readings.filter(reading => reading.windows.length || reading.balances.length);
  if (!shown.length) return null;
  return <div className="vst-group-readings">
    <p className="vst-muted vst-small">{t('groupReadings')}</p>
    {shown.map((reading, index) => <WindowStack key={String(index)} columns={readingColumns(reading)} t={t} now={now} />)}
  </div>;
}

/** Account cards of a source (detail panel and quota cards). */
export function AccountCards({ state, t, now }: { state: AccountsState | undefined; t: StatusT; now: number }) {
  if (!state || state.status === 'loading' && !state.value) return <p className="vst-muted vst-small" aria-busy="true">{t('detailAccountsLoading')}</p>;
  if (!state.value) return <ErrorState layout="inline" message={t('readFailedSection')} details={state.code} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />;
  return <div className="vst-accounts">
    <GroupReadings readings={state.value.unscopedReadings} t={t} now={now} />
    {state.value.accounts.map(account => <AccountCard key={account.accountId} account={account} t={t} now={now} />)}
  </div>;
}

function BindingRows({ row, accounts, t, now }: { row: QuotaSourceRow; accounts?: AccountsState | undefined; t: StatusT; now: number }) {
  return <div className="vst-binding-rows">
    {row.bindings?.map(binding => {
      const account = accounts?.value?.accounts.find(item => item.accountId === binding.accountId);
      const label = binding.accountId ? account?.label ?? binding.cards[0]!.card.name : t('wholeSource');
      return <div key={binding.key} className="vst-binding-row">
        <div className="vst-account-head"><span className="vst-account-name" title={label}>{label}</span>{row.kind === 'gateway' && !row.cpaSection && account && membershipTag(account, t)}</div>
        {binding.cards.map(({ card, columns, failures }) => {
          const hasCols = Boolean(columns.fiveHour || columns.sevenDay || columns.other.length > 0 || columns.balances.length > 0);
          const sampledAt = Math.max(0, ...[...card.metrics, ...card.unbounded].map(value => value.updatedAt ?? 0));
          return <div key={card.id} className="vst-stack">
            {failures.length > 0 && <span className={failures.every(neutralFailure) ? 'vst-muted vst-small' : 'vst-binding-failure'}>{[...new Set(failures.map(failure => failureText(failure, t)))].join(' · ')}</span>}
            {row.state === 'loading' && !hasCols && failures.length === 0
              ? <p className="vst-muted vst-small" aria-busy="true">{t('loading')}</p>
              : (hasCols || failures.length === 0) && <WindowStack columns={columns} t={t} now={now} />}
            {sampledAt > 0 && <span className="vst-muted vst-small">{t('checkedAt', { time: formatHour(sampledAt, t('localeTag')) })}</span>}
          </div>;
        })}
      </div>;
    })}
  </div>;
}

function showsBindings(row: QuotaSourceRow) {
  return !!row.bindings && (row.bindings.length > 1 || row.bindings.some(group => group.cards.length > 1));
}

/** Right panel (phone: pushed page) body for one source. */
export function SourceDetail({ row, accounts, t, now }: { row: QuotaSourceRow; accounts: AccountsState | undefined; t: StatusT; now: number }) {
  const count = row.bindings ? row.accountCount : accounts?.value?.accounts.length ?? row.accountCount;
  return <div className="vst-detail-body">
    {row.kind === 'gateway' && !row.cpaSection && <div className="vst-kv">
      <span className="vst-muted">{t('detailActualAccount')}</span>
      {/* TODO(backend-09): the gateway does not report the account it used. */}
      <span>{t('gatewayAccountUnknown')}</span>
    </div>}
    {row.bindings ? <BindingRows row={row} accounts={accounts} t={t} now={now} /> : <>
    <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('detailWindows')}</h3>
      <WindowStack columns={row.columns} t={t} now={now} />
    </section>
    {row.failures.some(neutralFailure) && <p className="vst-muted vst-small">{[...new Set(row.failures.filter(neutralFailure).map(failure => failureText(failure, t)))].join(' · ')}</p>}
    {row.failures.some(failure => !neutralFailure(failure)) && <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('detailFailures')}</h3>
      {row.failures.filter(failure => !neutralFailure(failure)).map((failure, index) => <ErrorState key={`${failure.accountId ?? ''}-${String(index)}`} layout="inline" message={failureText(failure, t)}
        details={[failure.accountId, failure.reason].filter(Boolean).join(' · ')} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />)}
    </section>}
    {(row.kind === 'gateway' || count > 1) && <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('detailAccounts', { n: count })}</h3>
      <AccountCards state={accounts} t={t} now={now} />
    </section>}
    </>}
  </div>;
}

interface RowHandlers {
  t: StatusT; now: number;
  sort: QuotaSort;
  pinned: readonly string[];
  order: readonly string[];
  selectedId?: string | undefined;
  onOpen: (row: QuotaSourceRow) => void;
  onTogglePin: (id: string) => void;
  onMove: (id: string, groupIds: readonly string[], toIndex: number) => void;
  accounts: AccountsCache;
}

function rowName(row: QuotaSourceRow, t: StatusT, badge = true, compact = false) {
  return <span className="vst-name">
    <span className="vst-name-text" title={row.name}>{row.name}</span>
    {!row.cpaSection && <Tag tone="neutral" className="vst-kind">{t(row.cpa ? 'kindCpa' : row.vendor === 'claude' && row.kind === 'official' ? 'kindClaudeOfficial' : KIND_KEY[row.kind])}</Tag>}
    {!compact && row.accountCount > 1 && <span className="vst-muted vst-small vst-nowrap">{t(row.kind === 'relay' && row.bindings ? 'keys' : 'accounts', { n: row.accountCount })}</span>}
    {badge && row.state === 'unsupported' ? <NeutralState failures={row.failures} t={t} /> : badge && <StatusBadge state={row.state === 'failed' ? 'failed' : null} label={t('queryFailed')} />}
  </span>;
}

/** Desktop drag through the row handle; Arrow Up/Down on the focused handle moves by one. */
function DragHandle({ row, index, groupIds, h }: { row: QuotaSourceRow; index: number; groupIds: readonly string[]; h: RowHandlers }) {
  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const finish = (up: PointerEvent) => {
      handle.removeEventListener('pointerup', finish);
      const target = document.elementFromPoint(up.clientX, up.clientY)?.closest<HTMLElement>('[data-quota-row]');
      const toId = target?.dataset.quotaRow;
      if (toId && toId !== row.id && groupIds.includes(toId)) h.onMove(row.id, groupIds, groupIds.indexOf(toId));
    };
    handle.addEventListener('pointerup', finish);
  };
  return <button type="button" className="vst-handle" aria-label={`${h.t('dragHandle')} · ${row.name}`} onPointerDown={onPointerDown}
    onKeyDown={event => {
      if (event.key === 'ArrowUp' && index > 0) { event.preventDefault(); h.onMove(row.id, groupIds, index - 1); }
      if (event.key === 'ArrowDown' && index < groupIds.length - 1) { event.preventDefault(); h.onMove(row.id, groupIds, index + 1); }
    }}>
    <IconChevronsUpDownOutlineRegular size={16} />
  </button>;
}

function TableRow({ row, index, groupIds, h }: { row: QuotaSourceRow; index: number; groupIds: readonly string[]; h: RowHandlers }) {
  const [expanded, setExpanded] = useState(false);
  const expandable = row.bindings ? showsBindings(row) : row.kind === 'gateway' && row.accountCount > 1;
  const accounts = h.accounts.entries[row.accessSourceId];
  const pinned = h.pinned.includes(row.id);
  return <>
    <div className="vst-row" role="row" data-quota-row={row.id} data-selected={h.selectedId === row.id || undefined}>
      <div className="vst-lead" role="cell">
        {h.sort === 'custom' && <DragHandle row={row} index={index} groupIds={groupIds} h={h} />}
        {h.sort === 'custom' && <GlyphButton label={pinned ? h.t('unpin') : h.t('pin')} icon={pinned ? <IconPinFillRegular size={16} /> : <IconPinOutlineRegular size={16} />} onClick={() => h.onTogglePin(row.id)} />}
        {expandable
          ? <button type="button" className="vst-expand" aria-expanded={expanded} aria-label={h.t('expandQuota', { name: row.name })}
            onClick={() => { if (!expanded && row.accountCount > 0) h.accounts.ensure(row.accessSourceId); setExpanded(open => !open); }}>
            <IconChevronRightOutlineRegular size={16} className="vst-chevron" />
          </button>
          : <span className="vst-expand-gap" aria-hidden="true" />}
        <button type="button" className="vst-row-open" onClick={() => h.onOpen(row)} aria-label={h.t('openDetail', { name: row.name })}>{rowName(row, h.t, false)}</button>
      </div>
      {row.state === 'loading'
        ? <div className="vst-failed-cells" role="cell"><span className="vst-muted vst-small" aria-busy="true">{h.t('loading')}</span></div>
        : row.state === 'failed'
          ? <div className="vst-failed-cells" role="cell"><button type="button" className="vst-link vst-failed-link" onClick={() => h.onOpen(row)}>{failedSummary(row.failures, h.t)}</button></div>
          : row.state === 'unsupported'
            ? <div className="vst-failed-cells" role="cell"><NeutralState failures={row.failures} t={h.t} /></div>
            : <>
            <div role="cell" className="vst-col"><WindowCellView cell={row.columns.fiveHour} t={h.t} now={h.now} showLabel /></div>
            <div role="cell" className="vst-col"><WindowCellView cell={row.columns.sevenDay} t={h.t} now={h.now} showLabel /></div>
            <div role="cell" className="vst-col"><OtherCell columns={row.columns} t={h.t} now={h.now} /></div>
          </>}
      <div role="cell" className="vst-trail"><button type="button" className="vst-trail-open" tabIndex={-1} aria-hidden="true" onClick={() => h.onOpen(row)}><IconChevronRightOutlineRegular size={16} /></button></div>
    </div>
    {expanded && <div className="vst-subrows" role="row"><div role="cell" className="vst-subrows-cell">{row.bindings ? <BindingRows row={row} accounts={accounts} t={h.t} now={h.now} /> : <AccountCards state={accounts} t={h.t} now={h.now} />}</div></div>}
  </>;
}

function Fold({ label, rows, h }: { label: string; rows: QuotaSourceRow[]; h: RowHandlers }) {
  const [open, setOpen] = useState(false);
  if (!rows.length) return null;
  return <Disclosure open={open} onOpenChange={setOpen} label={label} className="vst-fold">
    <div className="vst-fold-list">{rows.map(row => <button type="button" key={row.id} className="vst-fold-row" onClick={() => h.onOpen(row)}>{rowName(row, h.t)}<IconChevronRightOutlineRegular size={16} /></button>)}</div>
  </Disclosure>;
}

/** Desktop compact table (phones: one card-like row per source with stacked bars). */
export function QuotaTable({ rows, h, locale, configured }: { rows: readonly QuotaSourceRow[]; h: RowHandlers; locale: string; configured: boolean }) {
  const arranged = arrangeQuotaRows(rows, h.sort, { pinned: [...h.pinned], order: [...h.order] }, locale, configured);
  return <div className="vst-table" role="table">
    <div className="vst-row vst-head" role="row">
      <div role="columnheader" className="vst-lead">{h.t('colSource')}</div>
      <div role="columnheader" className="vst-col">{h.t('colFiveHour')}</div>
      <div role="columnheader" className="vst-col">{h.t('colSevenDay')}</div>
      <div role="columnheader" className="vst-col">{h.t('colOther')}</div>
      <div role="columnheader" className="vst-trail" />
    </div>
    {arranged.groups.map(group => {
      const ids = group.rows.map(row => row.id);
      return <div key={group.key} role="rowgroup" className="vst-group">
        <div className="vst-group-title" role="row"><span role="rowheader">{h.t(SECTION_KEY[group.key])}</span></div>
        {group.rows.map((row, index) => <TableRow key={row.id} row={row} index={index} groupIds={ids} h={h} />)}
      </div>;
    })}
    <Fold label={h.t('noDataFold', { n: arranged.noData.length })} rows={arranged.noData} h={h} />
    <Fold label={h.t('disabledFold', { n: arranged.disabled.length })} rows={arranged.disabled} h={h} />
  </div>;
}

function QuotaCard({ row, index, ids, h }: { row: QuotaSourceRow; index: number; ids: readonly string[]; h: RowHandlers }) {
  const { t, now } = h;
  const checkedAt = row.bindings?.length === 1 ? row.bindings[0]?.cards[0]?.card.checkedAt : undefined;
  const pinned = h.pinned.includes(row.id);
  return <article className="vst-card" data-quota-row={row.id}>
    <div className="vst-quota-card-top">
      {h.sort === 'custom' && <><DragHandle row={row} index={index} groupIds={ids} h={h} /><GlyphButton label={pinned ? t('unpin') : t('pin')} icon={pinned ? <IconPinFillRegular size={16} /> : <IconPinOutlineRegular size={16} />} onClick={() => h.onTogglePin(row.id)} /></>}
      <button type="button" className="vst-card-head" onClick={() => h.onOpen(row)} aria-label={t('openDetail', { name: row.name })}>{rowName(row, t, false, true)}<IconChevronRightOutlineRegular size={16} /></button>
    </div>
    {showsBindings(row) ? <BindingRows row={row} accounts={h.accounts.entries[row.accessSourceId]} t={t} now={now} />
      : row.state === 'loading' ? <p className="vst-muted vst-small" aria-busy="true">{t('loading')}</p>
      : row.state === 'failed' ? <button type="button" className="vst-link vst-failed-link" onClick={() => h.onOpen(row)}>{failedSummary(row.failures, t)}</button>
        : row.state === 'unsupported' ? <NeutralState failures={row.failures} t={t} />
        : <WindowStack columns={row.columns} t={t} now={now} />}
    {!showsBindings(row) && checkedAt !== undefined && <span className="vst-muted vst-small">{t('checkedAt', { time: formatHour(checkedAt, t('localeTag')) })}</span>}
    {!row.bindings && row.kind === 'gateway' && row.accountCount > 1 && <AccountCards state={h.accounts.entries[row.accessSourceId]} t={t} now={now} />}
  </article>;
}

/** Configured cards use a dense vendor-ordered grid; legacy Hosts retain source-type sections. */
export function QuotaCards({ rows, h, locale, configured }: { rows: readonly QuotaSourceRow[]; h: RowHandlers; locale: string; configured: boolean }) {
  const preference = { pinned: [...h.pinned], order: [...h.order] };
  const arranged = arrangeQuotaRows(rows, h.sort, preference, locale);
  const shown = arranged.groups.flatMap(group => group.rows);
  const pools = shown.filter(row => row.kind === 'gateway' && row.accountCount > 1).map(row => row.accessSourceId);
  const poolKey = JSON.stringify(pools);
  const ensure = h.accounts.ensure;
  useEffect(() => { for (const id of JSON.parse(poolKey) as string[]) ensure(id); }, [poolKey, ensure]);
  const sorted = configured ? arrangeQuotaCards(shown, h.sort, preference, locale) : [];
  const others = sorted.filter(row => !row.cpaSection);
  const cards = (items: QuotaSourceRow[]) => {
    const ids = items.map(row => row.id);
    return items.map((row, index) => <QuotaCard key={row.id} row={row} index={index} ids={ids} h={h} />);
  };
  return <div className="vst-cards-wrap">
    <div className="vst-head vst-card-view-head">{h.t('colSource')}</div>
    {configured
      ? <>
        {others.length > 0 && <div className="vst-cards vst-quota-cards">{cards(others)}</div>}
        {CPA_QUOTA_SECTIONS.map(section => {
          const items = sorted.filter(row => row.cpaSection === section);
          return items.length > 0 && <section key={section} className="vst-group">
            <h3 className="vst-group-title">{h.t(SECTION_KEY[section])}</h3>
            <div className="vst-cards">{cards(items)}</div>
          </section>;
        })}
      </>
      : arranged.groups.map(group => <section key={group.key} className="vst-group">
        <h3 className="vst-group-title">{h.t(SECTION_KEY[group.key])}</h3>
        <div className="vst-cards">{cards(group.rows)}</div>
      </section>)}
    <Fold label={h.t('noDataFold', { n: arranged.noData.length })} rows={arranged.noData} h={h} />
    <Fold label={h.t('disabledFold', { n: arranged.disabled.length })} rows={arranged.disabled} h={h} />
  </div>;
}

const REASONS = {
  'source-disabled': 'quotaSourceDisabled', 'connector-disabled': 'quotaConnectorDisabled',
  'no-credential': 'quotaNoCredential', 'credential-pending': 'quotaCredentialPending', 'pairing-pending': 'quotaPairingPending',
} as const;

function UnconfiguredSources({ items, t }: { items: StatusQuotaRows['unconfigured']; t: StatusT }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name, t('localeTag')));
  return <Disclosure open={open} onOpenChange={setOpen} label={t('unconfiguredSources', { n: items.length })} className="vst-fold">
    <ul className="vst-unconfigured-list">{sorted.map(item => <li key={item.id}>
      <span>{item.name}</span><span className="vst-muted">{[...item.reasons].map(reason => t(reason ? REASONS[reason] : 'quotaNotConfigured')).join(' · ')}</span>
    </li>)}</ul>
  </Disclosure>;
}

/** Quota tab: toolbar (sort menu · updated/refresh · list/cards) and the chosen view. */
export function QuotaTab({ quotaRows, t, now, accounts, selectedId, onOpen, toolbarEnd }: {
  quotaRows: StatusQuotaRows; t: StatusT; now: number; accounts: AccountsCache;
  selectedId?: string | undefined; onOpen: (row: QuotaSourceRow) => void; toolbarEnd: React.ReactNode;
}) {
  const { rows, unconfigured } = quotaRows;
  const configured = quotaRows.mode === 'configured';
  const [view, setView] = useState<{ view: 'list' | 'cards'; sort: QuotaSort }>(() => readPref('session', VIEW_KEY, { view: 'list', sort: 'name' }));
  const [order, setOrder] = useState<QuotaOrderPreference>(() => readPref('local', ORDER_KEY, { pinned: [], order: [] }));
  const [sortOpen, setSortOpen] = useState(false);
  useEffect(() => { writePref('session', VIEW_KEY, view); }, [view]);
  useEffect(() => { writePref('local', ORDER_KEY, order); }, [order]);
  const locale = t('localeTag');
  const h: RowHandlers = {
    t, now, sort: view.sort, pinned: order.pinned, order: order.order, selectedId, onOpen, accounts,
    onTogglePin: id => setOrder(current => ({ ...current, pinned: current.pinned.includes(id) ? current.pinned.filter(item => item !== id) : [...current.pinned, id] })),
    onMove: (id, groupIds, toIndex) => setOrder(current => {
      const rank = (rowId: string) => { const at = current.order.indexOf(rowId); return at < 0 ? Number.MAX_SAFE_INTEGER : at; };
      const sequence = [...rows].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, locale)).map(row => row.id);
      const target = groupIds[toIndex];
      if (target === undefined || target === id) return current;
      sequence.splice(sequence.indexOf(id), 1);
      sequence.splice(sequence.indexOf(target) + (groupIds.indexOf(id) < toIndex ? 1 : 0), 0, id);
      return { ...current, order: sequence };
    }),
  };
  const defaultSort = configured && view.view === 'cards' ? 'sortVendor' : 'sortName';
  const sortLabel = t(view.sort === 'name' ? defaultSort : view.sort === 'least' ? 'sortLeast' : 'sortCustom');
  if (!rows.length && !unconfigured.length) return <p className="vst-empty">{t('emptyQuota')}</p>;
  return <div className="vst-tab">
    <div className="vst-toolbar">
      <Menu open={sortOpen} onClose={() => setSortOpen(false)} selectedId={view.sort} onSelect={id => { setView(current => ({ ...current, sort: id as QuotaSort })); setSortOpen(false); }}
        items={[{ id: 'name', label: t(defaultSort) }, { id: 'least', label: t('sortLeast') }, { id: 'custom', label: t('sortCustom') }]}
        anchor={<Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={sortOpen} aria-label={`${t('sortLabel')}: ${sortLabel}`} onClick={() => setSortOpen(open => !open)}
          icon={<IconChevronsUpDownOutlineRegular size={16} />}>{sortLabel}</Button>} />
      <span className="vst-toolbar-spacer" />
      {toolbarEnd}
      <SegmentedControl id="vst-quota-view" label={t('viewLabel')} value={view.view} onChange={next => setView(current => ({ ...current, view: next }))}
        options={[{ value: 'list', label: t('viewList') }, { value: 'cards', label: t('viewCards') }]} />
    </div>
    <div id={`vst-quota-view-${view.view}-panel`} role="tabpanel" aria-labelledby={`vst-quota-view-${view.view}`}>
      {!rows.length ? <p className="vst-empty">{t('emptyConfiguredQuota')}</p>
        : view.view === 'list' ? <QuotaTable rows={rows} h={h} locale={locale} configured={configured} /> : <QuotaCards rows={rows} h={h} locale={locale} configured={configured} />}
      <UnconfiguredSources items={unconfigured} t={t} />
    </div>
  </div>;
}
