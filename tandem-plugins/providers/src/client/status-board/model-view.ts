/** Pure model-list presentation model for the status board (04-modules §5.4). */
import type { ConsoleModelView, ConsoleSourceView } from '../../console-v3-contract.js';
import { modelDisplayName } from '../../model-display-name.js';
import { modelCompanyAssets } from '../model-picker-brand-assets.js';
import { sourceKind, type SourceKind } from './quota-view.js';
import { sourceLabel } from './source-name.js';

export interface ModelRowSource { id: string; name: string; kind: SourceKind; available: boolean; enabled: boolean; inPolicy: boolean }
export interface ModelRow {
  id: string; name: string;
  /** Canonical ids this row covers; several when the catalog isolates per-source aliases of one model. */
  ids: string[];
  vendorId: string; vendorName: string; vendorLogo?: { url: string; monochrome: boolean };
  /** ISO date, or null when no trusted source exists (B-6): shown as "date unknown", sorted last. */
  releaseDate: string | null;
  efforts: string[];
  sources: ModelRowSource[];
  /** Sources real dispatches are using now (`currentSources`, R5 item 1); never queued state. */
  currentSourceNames: string[];
  description?: string;
  replacedByModelId?: string; replacesModelId?: string; replacementState?: string;
}

function vendorBrand(vendor: string): { name: string; logo?: { url: string; monochrome: boolean } } {
  const key = Object.keys(modelCompanyAssets).find(name => name.toLowerCase() === vendor.toLowerCase());
  if (key) return { name: key, logo: modelCompanyAssets[key]! };
  return { name: vendor ? vendor[0]!.toUpperCase() + vendor.slice(1) : vendor };
}

/**
 * Join models with their sources' display names and kinds.
 * @param models - console models.
 * @param sources - console sources for names and kinds.
 * @returns rows in input order.
 */
export function buildModelRows(models: readonly ConsoleModelView[], sources: readonly ConsoleSourceView[]): ModelRow[] {
  const byId = new Map(sources.map(source => [source.id, source]));
  const sourceName = (id: string) => { const source = byId.get(id); return sourceLabel(source ?? { id }); };
  return models.map(model => {
    const brand = vendorBrand(model.vendor);
    const release = model.releaseDate !== undefined ? model.releaseDate : model.release?.releaseDate ?? null;
    return {
      id: model.id, ids: [model.id], name: modelDisplayName(model.id, { name: model.name }),
      vendorId: brand.name.toLowerCase(), vendorName: brand.name, ...(brand.logo ? { vendorLogo: brand.logo } : {}),
      releaseDate: typeof release === 'string' && release ? release : null,
      efforts: model.efforts,
      sources: model.sources.filter(source => byId.get(source.id)?.hidden !== true).map(source => {
        const known = byId.get(source.id);
        return { id: source.id, name: sourceName(source.id), kind: known ? sourceKind(known) : 'relay', available: source.available, enabled: source.enabled, inPolicy: source.inPolicy };
      }),
      currentSourceNames: [...new Set(model.currentSources.map(current => sourceName(current.source)))],
      ...(model.description ? { description: model.description } : {}),
      ...(model.replacedByModelId ? { replacedByModelId: model.replacedByModelId } : {}),
      ...(model.replacesModelId ? { replacesModelId: model.replacesModelId } : {}),
      ...(model.replacementState ? { replacementState: model.replacementState } : {}),
    };
  });
}

export type ModelSortColumn = 'release' | 'name' | 'vendor' | 'sources' | 'efforts';
export interface ModelSort { column: ModelSortColumn; descending: boolean }
export const DEFAULT_MODEL_SORT: ModelSort = { column: 'release', descending: true };

/**
 * Sort rows. Release date sorts new→old by default with unknown dates always last; ties fall
 * back to display name then stable id (K-02).
 */
export function sortModelRows(rows: readonly ModelRow[], sort: ModelSort, locale: string): ModelRow[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const tie = (a: ModelRow, b: ModelRow) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sign = sort.descending ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (sort.column === 'release') {
      if (a.releaseDate === null || b.releaseDate === null) return a.releaseDate === b.releaseDate ? tie(a, b) : a.releaseDate === null ? 1 : -1;
      return sign * a.releaseDate.localeCompare(b.releaseDate) || tie(a, b);
    }
    const value = sort.column === 'name' ? collator.compare(a.name, b.name)
      : sort.column === 'vendor' ? collator.compare(a.vendorName, b.vendorName)
        : sort.column === 'sources' ? a.sources.length - b.sources.length : a.efforts.length - b.efforts.length;
    return sign * value || tie(a, b);
  });
}

export interface ModelFilter { vendor?: string; kind?: SourceKind; query?: string }

/** Filter by vendor, source kind and a case-insensitive search over name, id and vendor. */
export function filterModelRows(rows: readonly ModelRow[], filter: ModelFilter): ModelRow[] {
  const query = filter.query?.trim().toLowerCase() ?? '';
  return rows.filter(row => (!filter.vendor || row.vendorId === filter.vendor)
    && (!filter.kind || row.sources.some(source => source.kind === filter.kind))
    && (!query || row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query) || row.vendorName.toLowerCase().includes(query)));
}

/**
 * Collapse catalog rows that only differ by their source-scoped alias into one
 * row per model. A model is one thing while providers ride on it, so rows that
 * share a display name become one row (an attributed vendor wins over "Other"): sources union, effort levels
 * union, newest known release date, and every canonical id kept for the detail.
 * @param rows - rows from `buildModelRows`, in input order.
 * @returns one row per display name, first-seen order kept.
 */
export function groupModelRows(rows: readonly ModelRow[]): ModelRow[] {
  const groups = new Map<string, ModelRow>();
  for (const row of rows) {
    const key = row.name.toLocaleLowerCase();
    const kept = groups.get(key);
    if (!kept) { groups.set(key, { ...row, ids: [...row.ids], sources: [...row.sources], efforts: [...row.efforts] }); continue; }
    // A per-source alias the catalog could not attribute carries the "other" vendor; the attributed row's brand wins.
    // The catalog id outranks a `local/<source>/…` alias as the row's primary id.
    if (kept.id.startsWith('local/') && !row.id.startsWith('local/')) kept.id = row.id;
    if (kept.vendorId === 'other' && row.vendorId !== 'other') {
      kept.vendorId = row.vendorId; kept.vendorName = row.vendorName;
      if (row.vendorLogo) kept.vendorLogo = row.vendorLogo; else delete kept.vendorLogo;
    }
    for (const id of row.ids) if (!kept.ids.includes(id)) kept.ids.push(id);
    const sources = new Map(kept.sources.map(source => [source.id, source]));
    for (const source of row.sources) if (!sources.has(source.id)) sources.set(source.id, source);
    kept.sources = [...sources.values()];
    const current = new Set([...kept.currentSourceNames, ...row.currentSourceNames]);
    kept.currentSourceNames = [...current];
    for (const effort of row.efforts) if (!kept.efforts.includes(effort)) kept.efforts.push(effort);
    if (row.releaseDate !== null && (kept.releaseDate === null || row.releaseDate > kept.releaseDate)) kept.releaseDate = row.releaseDate;
    if (kept.description === undefined && row.description !== undefined) kept.description = row.description;
    if (kept.replacedByModelId === undefined && row.replacedByModelId !== undefined) kept.replacedByModelId = row.replacedByModelId;
    if (kept.replacesModelId === undefined && row.replacesModelId !== undefined) kept.replacesModelId = row.replacesModelId;
    if (kept.replacementState === undefined && row.replacementState !== undefined) kept.replacementState = row.replacementState;
  }
  return [...groups.values()];
}
