/** Success-rate tab (04-modules §5.3) over CONS-102 `sourceHealth.read`. No demo data. */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, EmptyState, ErrorState, IconChevronRightOutlineRegular, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives';
import { healthDisabled, peekHealthMemCache, readSourceHealth, type HealthActive, type HealthRow, type HealthTotals, type SourceHealthView, type StatusRpc } from './data-sources.js';
import { formatCount, formatHour, formatRate } from './format.js';
import type { StatusT } from './locales.js';
import type { ModelRow } from './model-view.js';
import { readViewCache, writeViewCache } from '../view-cache.js';
import { VendorMark } from './models.js';

/** Display names for health identities, taken from the console projection. */
export interface HealthNames { source(id: string): string; model(id: string): string }

export interface ChannelRow {
  key: string; sourceId: string; canonicalModelId: string;
  hour?: HealthRow; day?: HealthRow; active?: HealthActive;
}

const key = (sourceId: string, model: string | undefined) => JSON.stringify([sourceId, model ?? '']);

/** Merge 1 h rows, 24 h rows and live activity by source × model. */
export function mergeChannels(hour: readonly HealthRow[], day: readonly HealthRow[], active: readonly HealthActive[]): ChannelRow[] {
  const rows = new Map<string, ChannelRow>();
  const get = (sourceId: string, model: string | undefined) => {
    const id = key(sourceId, model);
    let row = rows.get(id);
    if (!row) { row = { key: id, sourceId, canonicalModelId: model ?? '' }; rows.set(id, row); }
    return row;
  };
  for (const row of day) get(row.sourceId, row.canonicalModelId).day = row;
  for (const row of hour) get(row.sourceId, row.canonicalModelId).hour = row;
  for (const row of active) get(row.sourceId, row.canonicalModelId).active = row;
  return [...rows.values()];
}

/** Health tone; low samples and missing rates never get a health color (CONS-102). */
export function rateTone(totals: HealthTotals | undefined): 'error' | 'warning' | 'normal' | 'none' {
  if (!totals || totals.successRate === undefined || totals.lowSample) return 'none';
  return totals.successRate < 0.9 ? 'error' : totals.successRate < 0.98 ? 'warning' : 'normal';
}

/**
 * Sum the outcome counts of several channels into one model-level total. Rates
 * and the low-sample state follow the Host's formula (success over known
 * outcomes); latency cannot be summed from per-channel percentiles, so the
 * aggregate leaves `latencyMsP50` undefined and only the source rows show it.
 * @param rows - the per-source totals of one model.
 * @returns counts, a weighted rate and the low-sample flag.
 */
export function aggregateTotals(rows: readonly (HealthTotals | undefined)[]): HealthTotals | undefined {
  const present = rows.filter((row): row is HealthTotals => row !== undefined);
  if (!present.length) return undefined;
  // One channel keeps the Host's own totals, including its rate and latency.
  if (present.length === 1) return present[0];
  const sum = (pick: (row: HealthTotals) => number) => present.reduce((total, row) => total + pick(row), 0);
  const successCount = sum(row => row.successCount), failureCount = sum(row => row.failureCount);
  const knownOutcomeCount = successCount + failureCount;
  const bucketStart = Math.min(...present.map(row => row.bucketStart));
  const bucketEnd = Math.max(...present.map(row => row.bucketEnd));
  return {
    startedCount: sum(row => row.startedCount), successCount, failureCount,
    cancelledCount: sum(row => row.cancelledCount), inFlightCount: sum(row => row.inFlightCount), unknownCount: sum(row => row.unknownCount),
    knownOutcomeCount, lowSample: knownOutcomeCount > 0 && knownOutcomeCount < 20, latencySampleCount: sum(row => row.latencySampleCount),
    bucketStart, bucketEnd, complete: present.every(row => row.complete),
    ...(knownOutcomeCount > 0 ? { successRate: successCount / knownOutcomeCount } : {}),
  };
}

/**
 * Sum the per-row hourly counts of 24 h rows into stability cells on the response's hour frame.
 * @param rows - 24 h rows of one channel or one model group.
 * @param frame - the response `buckets`, which supply each hour's start and end.
 * @returns 24 cells, or undefined when no row carries hourly counts (older Hosts).
 */
export function hourlyTrend(rows: readonly (HealthRow | undefined)[], frame: readonly HealthTotals[]): HealthTotals[] | undefined {
  const present = rows.filter((row): row is HealthRow & { hourly: Array<[number, number, number]> } => Array.isArray(row?.hourly));
  if (!present.length || frame.length !== 24) return undefined;
  return frame.map((hour, index) => {
    let startedCount = 0, successCount = 0, failureCount = 0;
    for (const row of present) {
      const cell = row.hourly[index];
      if (!cell) continue;
      startedCount += cell[0]; successCount += cell[1]; failureCount += cell[2];
    }
    const knownOutcomeCount = successCount + failureCount;
    return {
      startedCount, successCount, failureCount, knownOutcomeCount,
      cancelledCount: 0, inFlightCount: 0, unknownCount: Math.max(0, startedCount - knownOutcomeCount),
      // One channel-hour is a small sample by nature; its cell shows the actual rate and the tooltip the counts.
      lowSample: false, latencySampleCount: 0,
      bucketStart: hour.bucketStart, bucketEnd: hour.bucketEnd, complete: hour.complete,
      ...(knownOutcomeCount > 0 ? { successRate: successCount / knownOutcomeCount } : {}),
    };
  });
}

/** One canonical model with every source channel that served it. */
export interface ModelGroup {
  key: string; name: string; vendorName: string; vendorLogo?: { url: string; monochrome: boolean };
  channels: ChannelRow[]; hour?: HealthTotals; day?: HealthTotals; active: HealthActive[];
}

/**
 * Group source × model channels by the model they belong to, so a model shows
 * once and its providers become the rows underneath it.
 * @param rows - merged channels.
 * @param names - display names for sources and models.
 * @param models - model rows, used for the vendor mark of each group.
 * @returns one group per grouped model row (or per display name for models outside the
 *   catalog), first-seen order kept.
 */
export function groupChannels(rows: readonly ChannelRow[], names: HealthNames, models: readonly ModelRow[]): ModelGroup[] {
  const byModelId = new Map(models.flatMap(row => row.ids.map(id => [id, row] as const)));
  const groups = new Map<string, ModelGroup>();
  for (const row of rows) {
    const known = byModelId.get(row.canonicalModelId);
    const name = known?.name ?? names.model(row.canonicalModelId);
    const groupKey = known ? `model:${known.id}` : `name:${name.toLocaleLowerCase()}`;
    const group = groups.get(groupKey) ?? (() => {
      const created: ModelGroup = {
        key: groupKey, name, vendorName: known?.vendorName ?? '', ...(known?.vendorLogo === undefined ? {} : { vendorLogo: known.vendorLogo }),
        channels: [], active: [],
      };
      groups.set(groupKey, created);
      return created;
    })();
    group.channels.push(row);
    if (row.active) group.active.push(row.active);
  }
  for (const group of groups.values()) {
    group.hour = aggregateTotals(group.channels.map(row => row.hour));
    group.day = aggregateTotals(group.channels.map(row => row.day));
  }
  return [...groups.values()];
}

function RateText({ totals, t }: { totals: HealthTotals | undefined; t: StatusT }) {
  if (!totals || totals.successRate === undefined) return <span className="vst-muted">{t('noRate')}</span>;
  return <span className="vst-rate" data-tone={rateTone(totals)}>
    {formatRate(totals.successRate, t('localeTag'))}
    {totals.lowSample && <span className="vst-muted vst-small"> · {t('lowSample')}</span>}
  </span>;
}

function latency(ms: number | undefined, t: StatusT): string {
  if (ms === undefined) return t('noRate');
  return ms >= 1000 ? t('latencySeconds', { v: (ms / 1000).toFixed(1) }) : t('latencyMs', { v: Math.round(ms) });
}

/** 24 hourly cells, colored by success rate; hover/focus shows the hour's numbers. */
export function StabilityBar({ buckets, t, label }: { buckets: readonly HealthTotals[]; t: StatusT; label: string }) {
  const locale = t('localeTag');
  return <span className="vst-stability" role="img" aria-label={label}>
    {buckets.map(bucket => {
      const range = { start: formatHour(bucket.bucketStart, locale), end: formatHour(bucket.bucketEnd, locale) };
      const title = bucket.startedCount === 0 ? t('hourTitleNoData', range)
        : t('hourTitle', { ...range, rate: bucket.successRate === undefined ? t('noRate') : formatRate(bucket.successRate, locale), n: formatCount(bucket.startedCount, locale) });
      return <span key={bucket.bucketStart} className="vst-hour" data-tone={bucket.startedCount === 0 ? 'empty' : rateTone(bucket)} title={title} />;
    })}
  </span>;
}

function ActiveChips({ active, t }: { active: HealthActive | readonly HealthActive[] | undefined; t: StatusT }) {
  if (!active) return null;
  const rows = Array.isArray(active) ? active : [active as HealthActive];
  const total = (pick: (row: HealthActive) => number) => rows.reduce((sum, row) => sum + pick(row), 0);
  const chips = [
    total(row => row.plannedCount) > 0 && t('activePlanned', { n: total(row => row.plannedCount) }),
    total(row => row.queuedCount) > 0 && t('activeQueued', { n: total(row => row.queuedCount) }),
    total(row => row.admittedCount) > 0 && t('activeAdmitted', { n: total(row => row.admittedCount) }),
    total(row => row.dispatchedCount) > 0 && t('activeDispatched', { n: total(row => row.dispatchedCount) }),
  ].filter((chip): chip is string => typeof chip === 'string');
  return chips.length ? <span className="vst-chips">{chips.map(chip => <span key={chip} className="vst-chip">{chip}</span>)}</span> : null;
}

type Loaded = { hour: SourceHealthView; day: SourceHealthView };
type HealthState = { status: 'loading' } | { status: 'disabled' } | { status: 'error'; code: string } | { status: 'ready'; data: Loaded; refreshError?: string };

/** A tab switch reuses a read younger than this; a new refresh token always reads. */
const HEALTH_REUSE_MS = 30_000;
/** First-page health survives a panel switch or reload for this long, shown until the fresh read lands. */
const HEALTH_CACHE = 'status-health';
const HEALTH_CACHE_MS = 10 * 60_000;

/**
 * Load both windows' first pages; `reload` is the manual refresh and the foreground refresh.
 * The read starts when the board mounts (not when the tab is first shown), so switching to the
 * success-rate tab normally finds the data already present; the last first-page read is cached
 * for the page session and shown immediately on the next visit while a fresh read runs.
 * @param rpc - status RPC.
 * @param active - whether a tab that shows health is visible; activation re-reads stale data.
 * @param refreshToken - incremented by manual and foreground refreshes.
 */
export function useSourceHealth(rpc: StatusRpc, active: boolean, refreshToken: number) {
  const initialMem = useMemo(() => peekHealthMemCache(rpc), [rpc]);
  const [state, setState] = useState<HealthState>(() => {
    if (initialMem) return { status: 'ready', data: { hour: initialMem.hour, day: initialMem.day } };
    const cached = readViewCache<Loaded>(HEALTH_CACHE, HEALTH_CACHE_MS);
    return cached ? { status: 'ready', data: cached.value } : { status: 'loading' };
  });
  const load = useCallback(async (force = false) => {
    const [hour, day] = await Promise.all([readSourceHealth(rpc, { window: '1h' }, force), readSourceHealth(rpc, { window: '24h' }, force)]);
    const failed = !hour.ok ? hour : !day.ok ? day : undefined;
    if (failed && !failed.ok) {
      setState(prev => healthDisabled(failed.code)
        ? { status: 'disabled' }
        : prev.status === 'ready'
          ? { status: 'ready', data: prev.data, refreshError: failed.code }
          : { status: 'error', code: failed.code });
    } else if (hour.ok && day.ok) {
      const data = { hour: hour.value, day: day.value };
      setState({ status: 'ready', data });
      writeViewCache(HEALTH_CACHE, data);
    }
  }, [rpc]);
  const loaded = useRef<{ at: number; token: number } | undefined>(initialMem?.fresh ? { at: Date.now(), token: refreshToken } : undefined);
  useEffect(() => {
    const last = loaded.current;
    // Mount reads once; later, only an activation with stale data or a new refresh token reads.
    if (last && (!active || last.token === refreshToken && Date.now() - last.at < HEALTH_REUSE_MS)) return;
    const force = Boolean(last && last.token !== refreshToken);
    loaded.current = { at: Date.now(), token: refreshToken };
    void load(force);
  }, [active, load, refreshToken]);
  const loadMore = useCallback(async () => {
    if (state.status !== 'ready') return;
    const { hour, day } = state.data;
    const [nextHour, nextDay] = await Promise.all([
      hour.nextCursor ? readSourceHealth(rpc, { window: '1h', cursor: hour.nextCursor }) : Promise.resolve(undefined),
      day.nextCursor ? readSourceHealth(rpc, { window: '24h', cursor: day.nextCursor }) : Promise.resolve(undefined),
    ]);
    // A stale cursor means the five-minute cut moved: start again from the first page.
    if (nextHour && !nextHour.ok || nextDay && !nextDay.ok) { void load(); return; }
    setState({ status: 'ready', data: {
      hour: nextHour?.ok ? { ...nextHour.value, rows: [...hour.rows, ...nextHour.value.rows] } : { ...hour, nextCursor: undefined },
      day: nextDay?.ok ? { ...nextDay.value, rows: [...day.rows, ...nextDay.value.rows] } : { ...day, nextCursor: undefined },
    } });
  }, [state, rpc, load]);
  return { state, loadMore, reload: load };
}

/** The tab body; a channel detail opens through `onOpen`. */
export function SuccessTab({ health, names, models, t, onOpen, selectedKey }: {
  health: ReturnType<typeof useSourceHealth>; names: HealthNames; models: readonly ModelRow[]; t: StatusT;
  onOpen: (row: ChannelRow) => void; selectedKey?: string | undefined;
}) {
  const [sort, setSort] = useState<'abnormal' | 'name'>('abnormal');
  // Every model starts expanded so each source × model channel is visible without a click.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const locale = t('localeTag');
  const { state } = health;
  const groups = useMemo(() => {
    if (state.status !== 'ready') return [];
    const merged = mergeChannels(state.data.hour.rows, state.data.day.rows, state.data.day.active);
    const collator = new Intl.Collator(locale, { numeric: true });
    return groupChannels(merged, names, models).sort(sort === 'name'
      ? (a, b) => collator.compare(a.name, b.name)
      : (a, b) => (a.day?.successRate ?? 2) - (b.day?.successRate ?? 2) || collator.compare(a.name, b.name));
  }, [state, sort, names, models, locale]);
  const toggle = useCallback((name: string) => {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  }, []);
  const labels = { details: t('details'), copy: t('copy'), copied: t('copied') };
  if (state.status === 'loading') return <div className="vst-tab" aria-busy="true" />;
  if (state.status === 'disabled') return <EmptyState message={t('boardDisabled')} />;
  if (state.status === 'error') return <ErrorState message={t('readFailedSection')} details={state.code} actions={[{ label: t('retry'), onClick: () => { void health.reload(); } }]} labels={labels} />;
  const { day } = state.data;
  if (day.coverage.state === 'not-observable') return <EmptyState message={t('notObservable')} />;
  return <div className="vst-tab">
    {state.refreshError && <ErrorState layout="inline" message={t('readFailedSection')} details={state.refreshError} actions={[{ label: t('retry'), onClick: () => { void health.reload(true); } }]} labels={labels} />}
    <div className="vst-toolbar">
      <SegmentedControl id="vst-success-sort" label={t('sortLabel')} value={sort} onChange={setSort}
        options={[{ value: 'abnormal', label: t('sortAbnormal') }, { value: 'name', label: t('sortName') }]} />
    </div>
    <p className="vst-muted vst-small vst-scope" id="vst-success-scope-panel" role="tabpanel" aria-labelledby={`vst-success-sort-${sort}`}>{t('successScope')}</p>
    {day.coverage.state === 'partial' && <p className="vst-muted vst-small">{t('partialCoverage')}</p>}
    {!groups.length ? <EmptyState message={t('emptySuccess')} /> : <div className="vst-table vst-health" role="table">
      <div className="vst-hrow vst-head" role="row">
        <div role="columnheader">{t('colChannel')}</div>
        <div role="columnheader">{t('colRate1h')}</div>
        <div role="columnheader">{t('colRate24h')}</div>
        <div role="columnheader">{t('colRequests')}</div>
        <div role="columnheader">{t('colP50')}</div>
        <div role="columnheader">{t('colStability')}</div>
        <div role="columnheader" />
      </div>
      <div className="vst-hrow vst-all" role="row">
        <div role="cell">{t('allChannels')}</div>
        <div role="cell" /><div role="cell" /><div role="cell" /><div role="cell" />
        <div role="cell"><StabilityBar buckets={day.buckets} t={t} label={`${t('allChannels')} · ${t('colStability')}`} /></div>
        <div role="cell" />
      </div>
      {groups.map(group => {
        const open = !collapsed.has(group.key);
        const multiple = group.channels.length > 1;
        const only = group.channels[0];
        const onlyName = only === undefined ? group.name : `${names.source(only.sourceId)} · ${names.model(only.canonicalModelId)}`;
        const groupTrend = hourlyTrend(group.channels.map(row => row.day), day.buckets);
        return <React.Fragment key={group.key}>
          <button type="button" className="vst-hrow vst-hrow-button vst-hgroup" role="row" data-open={open || undefined}
            data-selected={!multiple && only !== undefined && selectedKey === only.key || undefined}
            aria-expanded={multiple ? open : undefined}
            onClick={() => { if (!multiple) { if (only) onOpen(only); return; } toggle(group.key); }}
            aria-label={multiple ? t(open ? 'collapseGroup' : 'expandGroup', { name: group.name }) : t('openDetail', { name: onlyName })}>
            <span role="cell" className="vst-hname">
              <span className="vst-inline vst-gname">
                {multiple && <IconChevronRightOutlineRegular size={14} className="vst-group-chevron" aria-hidden="true" />}
                <VendorMark row={{ vendorName: group.vendorName || group.name.slice(0, 1), ...(group.vendorLogo === undefined ? {} : { vendorLogo: group.vendorLogo }) }} />
                <span className="vst-name-text">{group.name}</span>
                {multiple ? <span className="vst-chip">{t('groupSources', { n: group.channels.length })}</span>
                  : only && <span className="vst-chip" data-tone="source">{names.source(only.sourceId)}</span>}
                <ActiveChips active={group.active.length ? group.active : undefined} t={t} />
              </span>
            </span>
            <span role="cell"><RateText totals={group.hour} t={t} /></span>
            <span role="cell"><RateText totals={group.day} t={t} /></span>
            <span role="cell" className="vst-num">{group.day ? formatCount(group.day.startedCount, locale) : t('noRate')}</span>
            <span role="cell" className="vst-num">{multiple ? <span className="vst-muted">{t('noRate')}</span> : latency(only?.day?.latencyMsP50, t)}</span>
            <span role="cell">{groupTrend && <StabilityBar buckets={groupTrend} t={t} label={`${multiple ? group.name : onlyName} · ${t('colStability')}`} />}</span>
            <span role="cell" className="vst-hrow-chevron" aria-hidden="true">{!multiple && <IconChevronRightOutlineRegular size={16} />}</span>
          </button>
          {multiple && open && group.channels.map(row => {
            const name = `${names.source(row.sourceId)} · ${names.model(row.canonicalModelId)}`;
            const trend = hourlyTrend([row.day], day.buckets);
            return <button type="button" key={row.key} className="vst-hrow vst-hrow-button vst-hsource" role="row" data-selected={selectedKey === row.key || undefined} onClick={() => onOpen(row)} aria-label={t('openDetail', { name })}>
              <span role="cell" className="vst-hname"><span className="vst-name-text vst-indent">{names.source(row.sourceId)}</span><ActiveChips active={row.active} t={t} /></span>
              <span role="cell"><RateText totals={row.hour} t={t} /></span>
              <span role="cell"><RateText totals={row.day} t={t} /></span>
              <span role="cell" className="vst-num">{row.day ? formatCount(row.day.startedCount, locale) : t('noRate')}</span>
              <span role="cell" className="vst-num">{latency(row.day?.latencyMsP50, t)}</span>
              <span role="cell">{trend && <StabilityBar buckets={trend} t={t} label={`${name} · ${t('colStability')}`} />}</span>
              <span role="cell" className="vst-hrow-chevron" aria-hidden="true"><IconChevronRightOutlineRegular size={16} /></span>
            </button>;
          })}
        </React.Fragment>;
      })}
    </div>}
    {(state.data.day.nextCursor || state.data.hour.nextCursor) && <Button variant="outline" size="sm" onClick={() => { void health.loadMore(); }}>{t('loadMore')}</Button>}
  </div>;
}

/** Channel totals, 24-hour stability and live activity. */
export function ChannelSummary({ rpc, row, dayBuckets, names, t }: { rpc: StatusRpc; row: ChannelRow; dayBuckets?: readonly HealthTotals[] | undefined; names: HealthNames; t: StatusT }) {
  const reused = useMemo(() => dayBuckets ? hourlyTrend([row.day], dayBuckets) : undefined, [row.day, dayBuckets]);
  const [fetchedBuckets, setFetchedBuckets] = useState<HealthTotals[] | undefined>();
  const [code, setCode] = useState<string | undefined>();
  useEffect(() => {
    if (reused) { setCode(undefined); return; }
    let active = true;
    void readSourceHealth(rpc, { window: '24h', sourceId: row.sourceId, ...(row.canonicalModelId ? { canonicalModelId: row.canonicalModelId } : {}) })
      .then(result => { if (active) { if (result.ok) setFetchedBuckets(result.value.buckets); else setCode(result.code); } });
    return () => { active = false; };
  }, [rpc, row.sourceId, row.canonicalModelId, reused]);
  const buckets = reused ?? fetchedBuckets;
  const locale = t('localeTag');
  const name = `${names.source(row.sourceId)} · ${names.model(row.canonicalModelId)}`;
  return <div className="vst-detail-body">
    <div className="vst-kv"><span className="vst-muted">{t('colRate1h')}</span><RateText totals={row.hour} t={t} /></div>
    <div className="vst-kv"><span className="vst-muted">{t('colRate24h')}</span><RateText totals={row.day} t={t} /></div>
    <div className="vst-kv"><span className="vst-muted">{t('colRequests')}</span><span className="vst-num">{row.day ? formatCount(row.day.startedCount, locale) : t('noRate')}</span></div>
    <div className="vst-kv"><span className="vst-muted">{t('colP50')}</span><span className="vst-num">{latency(row.day?.latencyMsP50, t)}</span></div>
    <ActiveChips active={row.active} t={t} />
    <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('colStability')}</h3>
      {buckets ? <StabilityBar buckets={buckets} t={t} label={`${name} · ${t('colStability')}`} />
        : code ? <ErrorState layout="inline" message={t('readFailedSection')} details={code} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />
          : <span className="vst-stability" aria-busy="true" />}
    </section>
  </div>;
}
