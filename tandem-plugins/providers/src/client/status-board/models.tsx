/** Models tab (04-modules §5.4): list / cards, release-date sort, filters, detail, catalog operations. */
import React, { useMemo, useState } from 'react';
import { Button, EmptyState, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconSearchOutlineRegular, Input, Menu, Pill, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { HealthActive, StatusRpc } from './data-sources.js';
import { CatalogOperations, type CatalogSourceOption } from './catalog-ops.js';
import { formatDate } from './format.js';
import type { StatusKey, StatusT } from './locales.js';
import { DEFAULT_MODEL_SORT, filterModelRows, sortModelRows, type ModelRow, type ModelSort, type ModelSortColumn } from './model-view.js';
import { SOURCE_KINDS, type SourceKind } from './quota-view.js';

const VIEW_KEY = 'vsp-providers.status.models-view.v1';
const KIND_KEY: Record<SourceKind, StatusKey> = { official: 'kindOfficial', gateway: 'kindGateway', relay: 'kindRelay' };

/** Vendor mark: the offline brand asset, or the vendor initial on a neutral tile. */
export function VendorMark({ row }: { row: Pick<ModelRow, 'vendorName' | 'vendorLogo'> }) {
  return row.vendorLogo
    ? <img className="vst-vendor" data-mono={row.vendorLogo.monochrome || undefined} src={row.vendorLogo.url} alt="" aria-hidden="true" />
    : <span className="vst-vendor vst-vendor-letter" aria-hidden="true">{row.vendorName.slice(0, 1)}</span>;
}

/** Live pre-dispatch activity per canonical model (planned/queued/admitted), from CONS-102 `active[]`. */
export function activityByModel(active: readonly HealthActive[]): Map<string, { preparing: number; queued: number }> {
  const result = new Map<string, { preparing: number; queued: number }>();
  for (const row of active) {
    const current = result.get(row.canonicalModelId) ?? { preparing: 0, queued: 0 };
    current.preparing += row.plannedCount; current.queued += row.queuedCount + row.admittedCount;
    result.set(row.canonicalModelId, current);
  }
  return result;
}

/**
 * Sum the activity of every canonical id a grouped model row covers.
 * @param activity - activity by canonical model id.
 * @param row - grouped model row.
 * @returns the summed activity, or undefined when none of its ids is active.
 */
export function rowActivity(activity: ReadonlyMap<string, { preparing: number; queued: number }>, row: Pick<ModelRow, 'ids'>): { preparing: number; queued: number } | undefined {
  const rows = row.ids.flatMap(id => activity.get(id) ?? []);
  return rows.length ? rows.reduce((sum, item) => ({ preparing: sum.preparing + item.preparing, queued: sum.queued + item.queued }), { preparing: 0, queued: 0 }) : undefined;
}

function releaseText(row: ModelRow, t: StatusT) {
  return row.releaseDate ? formatDate(row.releaseDate, t('localeTag')) : <span className="vst-muted">{t('dateUnknown')}</span>;
}
function effortsText(row: ModelRow, t: StatusT) {
  return row.efforts.length ? t('effortsCount', { n: row.efforts.length }) : t('effortsNone');
}
function CurrentSources({ row, activity, t }: { row: ModelRow; activity?: { preparing: number; queued: number } | undefined; t: StatusT }) {
  return <span className="vst-chips">
    {row.currentSourceNames.map(name => <span key={name} className="vst-chip" data-tone="active">{name}</span>)}
    {activity && activity.preparing > 0 && <span className="vst-chip">{t('activePlanned', { n: activity.preparing })}</span>}
    {activity && activity.queued > 0 && <span className="vst-chip">{t('activeQueued', { n: activity.queued })}</span>}
  </span>;
}

/** Model detail body for the right panel / pushed page. */
export function ModelDetail({ row, activity, t }: { row: ModelRow; activity?: { preparing: number; queued: number } | undefined; t: StatusT }) {
  return <div className="vst-detail-body">
    <div className="vst-kv"><span className="vst-muted">{t('colVendor')}</span><span className="vst-inline"><VendorMark row={row} />{row.vendorName}</span></div>
    <div className="vst-kv"><span className="vst-muted">{t('modelDetailRelease')}</span><span>{releaseText(row, t)}</span></div>
    <div className="vst-kv"><span className="vst-muted">{t('modelDetailEfforts')}</span><span>{row.efforts.length ? row.efforts.join(' · ') : t('effortsNone')}</span></div>
    {row.replacedByModelId && <p className="vst-small">{row.replacementState === 'restored'
      ? t('restoredFrom', { from: row.id, to: row.replacedByModelId }) : t('replacedBy', { from: row.id, to: row.replacedByModelId })}</p>}
    {row.description && <section className="vst-detail-section"><h3 className="vst-section-title">{t('modelDetailDescription')}</h3><p className="vst-small">{row.description}</p></section>}
    <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('colCurrent')}</h3>
      {row.currentSourceNames.length || activity?.preparing || activity?.queued
        ? <CurrentSources row={row} activity={activity} t={t} /> : <p className="vst-muted vst-small">{t('currentSourceNone')}</p>}
    </section>
    {row.ids.length > 1 && <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('modelDetailIds')}</h3>
      <ul className="vst-source-list">{row.ids.map(id => <li key={id}><code className="vst-code">{id}</code></li>)}</ul>
    </section>}
    <section className="vst-detail-section">
      <h3 className="vst-section-title">{t('modelDetailSources')}</h3>
      <ul className="vst-source-list">{row.sources.map(source => <li key={source.id}>
        <span>{source.name}</span><Tag tone="neutral" className="vst-kind">{t(KIND_KEY[source.kind])}</Tag>
        {!source.enabled ? <Tag tone="quiet">{t('sourceDisabled')}</Tag> : !source.available ? <Tag tone="outline" className="vst-warn-tag">{t('sourceUnavailable')}</Tag> : !source.inPolicy && <Tag tone="quiet">{t('sourceOutsidePolicy')}</Tag>}
      </li>)}</ul>
    </section>
  </div>;
}

function SortHeader({ column, label, sort, onSort, t }: { column: ModelSortColumn; label: string; sort: ModelSort; onSort: (sort: ModelSort) => void; t: StatusT }) {
  const active = sort.column === column;
  return <div role="columnheader" aria-sort={active ? sort.descending ? 'descending' : 'ascending' : 'none'}>
    <button type="button" className="vst-sort" data-active={active || undefined} aria-label={t('sortBy', { col: label })}
      onClick={() => onSort({ column, descending: active ? !sort.descending : column === 'release' })}>
      {label}{active && (sort.descending ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronUpOutlineRegular size={14} />)}
    </button>
  </div>;
}

/**
 * The tab: filters, catalog operations, list or cards.
 * @param props.catalogTarget - a navigation request to select one source's catalog; each new revision selects it again, and the user can clear it afterwards.
 */
export function ModelsTab({ rpc, rows, sources, active, t, catalogTarget, selectedId, onOpen, onCatalogApplied }: {
  rpc: StatusRpc; rows: readonly ModelRow[]; sources: readonly CatalogSourceOption[]; active: readonly HealthActive[]; t: StatusT;
  catalogTarget?: { sourceId: string; revision: number } | undefined;
  selectedId?: string | undefined; onOpen: (row: ModelRow) => void; onCatalogApplied: () => void;
}) {
  const [view, setView] = useState<'list' | 'cards'>(() => { try { return sessionStorage.getItem(VIEW_KEY) === 'cards' ? 'cards' : 'list'; } catch { return 'list'; } });
  const [sort, setSort] = useState<ModelSort>(DEFAULT_MODEL_SORT);
  const [query, setQuery] = useState('');
  const [vendor, setVendor] = useState<string | undefined>();
  const [kind, setKind] = useState<SourceKind | undefined>();
  const [kindOpen, setKindOpen] = useState(false);
  const [catalogSource, setCatalogSource] = useState<string | undefined>(catalogTarget?.sourceId);
  const [appliedTarget, setAppliedTarget] = useState(catalogTarget?.revision);
  if (catalogTarget !== undefined && catalogTarget.revision !== appliedTarget) {
    setAppliedTarget(catalogTarget.revision);
    setCatalogSource(catalogTarget.sourceId);
  }
  const locale = t('localeTag');
  const vendors = useMemo(() => [...new Map(rows.map(row => [row.vendorId, row])).values()].sort((a, b) => a.vendorName.localeCompare(b.vendorName, locale)), [rows, locale]);
  const activity = useMemo(() => activityByModel(active), [active]);
  const shown = useMemo(() => {
    const scoped = catalogSource ? rows.filter(row => row.sources.some(source => source.id === catalogSource)) : rows;
    return sortModelRows(filterModelRows(scoped, { vendor, kind, query }), sort, locale);
  }, [rows, vendor, kind, query, sort, locale, catalogSource]);
  const changeView = (next: 'list' | 'cards') => { setView(next); try { sessionStorage.setItem(VIEW_KEY, next); } catch { /* storage blocked: keep the in-memory choice */ } };
  return <div className="vst-tab">
    <div className="vst-toolbar vst-filters">
      <label className="vst-search">
        <IconSearchOutlineRegular size={16} />
        <Input aria-label={t('searchModels')} placeholder={t('searchModels')} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="vst-pills" role="group" aria-label={t('vendorFilter')}>
        <Pill active={vendor === undefined} onClick={() => setVendor(undefined)}>{t('allVendors')}</Pill>
        {vendors.map(row => <Pill key={row.vendorId} active={vendor === row.vendorId} onClick={() => setVendor(current => current === row.vendorId ? undefined : row.vendorId)}>
          <span className="vst-inline"><VendorMark row={row} />{row.vendorName}</span>
        </Pill>)}
      </div>
      <Menu open={kindOpen} onClose={() => setKindOpen(false)} selectedId={kind ?? ''} onSelect={id => { setKind(id ? id as SourceKind : undefined); setKindOpen(false); }}
        items={[{ id: '', label: t('allSourceKinds') }, ...SOURCE_KINDS.map(item => ({ id: item, label: t(KIND_KEY[item]) }))]}
        anchor={<Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={kindOpen} onClick={() => setKindOpen(open => !open)}>
          {kind ? t(KIND_KEY[kind]) : t('allSourceKinds')}<IconChevronDownOutlineRegular size={16} /></Button>} />
    </div>
    <div className="vst-toolbar">
      <CatalogOperations rpc={rpc} t={t} sources={sources} sourceId={catalogSource} onSourceChange={setCatalogSource} onApplied={onCatalogApplied} />
      <span className="vst-toolbar-spacer" />
      <SegmentedControl id="vst-models-view" label={t('viewLabel')} value={view} onChange={changeView}
        options={[{ value: 'list', label: t('viewList') }, { value: 'cards', label: t('viewCards') }]} />
    </div>
    <div id={`vst-models-view-${view}-panel`} role="tabpanel" aria-labelledby={`vst-models-view-${view}`}>
      {!rows.length ? <EmptyState message={t('emptyModels')} />
        : !shown.length ? <EmptyState message={query ? t('noModelMatch', { q: query }) : t('emptyModels')} action={query ? { label: t('clearSearch'), onClick: () => setQuery('') } : undefined} />
          : view === 'list'
            ? <div className="vst-table vst-models" role="table">
              <div className="vst-mrow vst-head" role="row">
                <SortHeader column="name" label={t('colModel')} sort={sort} onSort={setSort} t={t} />
                <SortHeader column="vendor" label={t('colVendor')} sort={sort} onSort={setSort} t={t} />
                <SortHeader column="release" label={t('colRelease')} sort={sort} onSort={setSort} t={t} />
                <SortHeader column="efforts" label={t('colEfforts')} sort={sort} onSort={setSort} t={t} />
                <SortHeader column="sources" label={t('colSources')} sort={sort} onSort={setSort} t={t} />
              </div>
              {shown.map(row => <button type="button" key={row.id} role="row" className="vst-mrow vst-mrow-button" data-selected={selectedId === row.id || undefined} onClick={() => onOpen(row)} aria-label={t('openDetail', { name: row.name })}>
                <span role="cell" className="vst-inline vst-mname"><VendorMark row={row} /><span className="vst-name-text">{row.name}</span></span>
                <span role="cell" className="vst-muted">{row.vendorName}</span>
                <span role="cell">{releaseText(row, t)}</span>
                <span role="cell">{effortsText(row, t)}</span>
                <span role="cell" className="vst-chips">{row.sources.map(source => <span key={source.id} className="vst-chip">{source.name}</span>)}<CurrentSources row={{ ...row, currentSourceNames: [] }} activity={rowActivity(activity, row)} t={t} /></span>
              </button>)}
            </div>
            : <><div className="vst-mrow vst-head vst-model-cards-head"><span>{t('colModel')}</span></div><div className="vst-cards vst-model-cards">
              {shown.map(row => <button type="button" key={row.id} className="vst-card vst-model-card" data-selected={selectedId === row.id || undefined} onClick={() => onOpen(row)} aria-label={t('openDetail', { name: row.name })}>
                <span className="vst-inline vst-card-title"><VendorMark row={row} /><span className="vst-name-text">{row.name}</span></span>
                <span className="vst-muted vst-small">{row.vendorName} · {releaseText(row, t)}</span>
                <span className="vst-small">{effortsText(row, t)}</span>
                <span className="vst-chips">{row.sources.map(source => <span key={source.id} className="vst-chip">{source.name}</span>)}</span>
              </button>)}
            </div></>}
    </div>
  </div>;
}
