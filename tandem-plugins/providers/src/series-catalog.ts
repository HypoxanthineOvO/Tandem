import type { ModelRouting, RoutingModel } from './console-v3-contract.js';

export interface ModelSeries { modelSeriesId: string; vendorId: string; productLine: string; variant: string; compatibilityClass: string }
export interface ModelRelease {
  modelSeriesId: string; versionTuple: number[]; track: 'stable' | 'preview';
  metadataSource: 'bundled' | 'verified-catalog'; declaredReplacesModelId?: string; releaseDate?: string | null;
}
export type ReplacementOverride = { disabled: true } | { preferredSuccessor: string };
export type ModelDescription = { mode: 'override'; text: string } | { mode: 'clear' | 'inherit' | 'library' };
export interface CatalogMetadata {
  series?: Record<string, ModelSeries>;
  replacementOverrides?: Record<string, ReplacementOverride>;
  descriptionLibrary?: { revision: string; models: Record<string, string>; series: Record<string, string> };
}
export interface ModelCatalogMetadataView {
  modelSeriesId?: string; replacesModelId?: string; replacedByModelId?: string; changeId?: string;
  replacementState: 'active' | 'replaced' | 'restored' | 'ambiguous'; canRestore: boolean;
  description?: string; descriptionSource: 'user' | 'inherited' | 'library' | 'none'; canRestoreDefault: boolean;
  descriptionInheritedFromModelId?: string;
  releaseDate: string | null;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return Math.sign(delta);
  }
  return 0;
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const ts = Date.parse(value);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === value;
}

function metadataMatches(routing: ModelRouting, model: RoutingModel): boolean {
  const release = model.release;
  if (!release || !['bundled', 'verified-catalog'].includes(release.metadataSource)) return false;
  const series = routing.catalog?.series?.[release.modelSeriesId];
  return !!series && series.modelSeriesId === release.modelSeriesId && series.vendorId === model.vendor
    && !!series.productLine && !!series.variant && !!series.compatibilityClass
    && Array.isArray(release.versionTuple) && release.versionTuple.length >= 2 && release.versionTuple.length <= 4
    && release.versionTuple.every(part => Number.isSafeInteger(part) && part >= 0);
}

function validEdge(routing: ModelRouting, old: RoutingModel, successor: RoutingModel): boolean {
  return metadataMatches(routing, old) && metadataMatches(routing, successor)
    && old.release!.modelSeriesId === successor.release!.modelSeriesId
    && old.release!.track === 'stable' && successor.release!.track === 'stable'
    && old.release!.versionTuple[0] === successor.release!.versionTuple[0]
    && compare(successor.release!.versionTuple, old.release!.versionTuple) > 0;
}

/** Reject invalid preference writes without invalidating independent release declarations. */
export function invalidCatalogOverrides(routing: ModelRouting): string[] {
  return Object.entries(routing.catalog?.replacementOverrides ?? {}).flatMap(([oldId, override]) => {
    const old = routing.models[oldId];
    if (!old || !override || typeof override !== 'object') return [oldId];
    if ('disabled' in override && override.disabled === true && !('preferredSuccessor' in override)) return [];
    if (!('preferredSuccessor' in override) || typeof override.preferredSuccessor !== 'string') return [oldId];
    const successor = routing.models[override.preferredSuccessor];
    return successor && validEdge(routing, old, successor) ? [] : [oldId];
  });
}

/** Use trusted explicit edges, not display labels or inferred product versions. */
export function projectSeriesCatalog(routing: ModelRouting) {
  const candidates = new Map<string, RoutingModel[]>(), edges = new Map<string, string>(), inverse = new Map<string, string>(), ambiguous = new Set<string>();
  for (const successor of Object.values(routing.models)) {
    const oldId = successor.release?.declaredReplacesModelId;
    const old = oldId === undefined ? undefined : routing.models[oldId];
    if (!old || !validEdge(routing, old, successor)) continue;
    const eligible = candidates.get(old.id) ?? [];
    eligible.push(successor);
    candidates.set(old.id, eligible);
  }
  const restored = new Set<string>();
  for (const old of Object.values(routing.models)) {
    const override = routing.catalog?.replacementOverrides?.[old.id];
    if (override && 'disabled' in override && override.disabled) { restored.add(old.id); continue; }
    const preferred = override && 'preferredSuccessor' in override ? routing.models[override.preferredSuccessor] : undefined;
    const declared = candidates.get(old.id) ?? [];
    const successor = preferred && validEdge(routing, old, preferred) ? preferred : declared.length === 1 ? declared[0] : undefined;
    if (!successor) { if (declared.length > 1) ambiguous.add(old.id); continue; }
    if (ambiguous.has(successor.id)) { ambiguous.add(old.id); continue; }
    const previous = inverse.get(successor.id);
    if (previous) {
      ambiguous.add(previous); ambiguous.add(old.id); ambiguous.add(successor.id);
      edges.delete(previous); inverse.delete(successor.id);
      continue;
    }
    edges.set(old.id, successor.id);
    inverse.set(successor.id, old.id);
  }
  const library = routing.catalog?.descriptionLibrary;
  const descriptions = new Map<string, Pick<ModelCatalogMetadataView, 'description' | 'descriptionSource' | 'descriptionInheritedFromModelId'>>();
  type DescriptionView = Pick<ModelCatalogMetadataView, 'description' | 'descriptionSource' | 'descriptionInheritedFromModelId'>;
  const ordered = Object.values(routing.models).sort((a, b) => compare(a.release?.versionTuple ?? [], b.release?.versionTuple ?? []));
  for (const model of ordered) {
    const id = model.id;
    const declaration = model.description;
    const oldId = inverse.get(id);
    let projected: DescriptionView | undefined;
    if (declaration?.mode === 'override' && typeof declaration.text === 'string') projected = { description: declaration.text, descriptionSource: 'user' };
    else if (declaration?.mode === 'clear') projected = { descriptionSource: 'user' };
    else if (oldId && declaration?.mode !== 'library') {
      const predecessor = descriptions.get(oldId);
      if (predecessor && predecessor.descriptionSource !== 'none') projected = { ...(predecessor.description === undefined ? {} : { description: predecessor.description }), descriptionSource: 'inherited', descriptionInheritedFromModelId: oldId };
    }
    const fallback = library?.models?.[id] ?? (metadataMatches(routing, model) ? library?.series?.[model.release!.modelSeriesId] : undefined);
    projected ??= typeof fallback === 'string' ? { description: fallback, descriptionSource: 'library' } : { descriptionSource: 'none' };
    descriptions.set(id, projected);
  }
  return {
    successor: (id: string) => edges.get(id),
    row(id: string): ModelCatalogMetadataView {
      const model = routing.models[id]!, successor = edges.get(id), predecessor = inverse.get(id);
      return {
        ...(metadataMatches(routing, model) ? { modelSeriesId: model.release!.modelSeriesId } : {}),
        ...(successor ? { replacedByModelId: successor } : {}), ...(predecessor ? { replacesModelId: predecessor } : {}),
        ...(successor || predecessor ? { changeId: JSON.stringify([predecessor ?? id, successor ?? id]) } : {}),
        replacementState: successor ? 'replaced' : restored.has(id) ? 'restored' : ambiguous.has(id) ? 'ambiguous' : 'active',
        canRestore: successor !== undefined, ...descriptions.get(id)!, canRestoreDefault: model.description !== undefined && model.description.mode !== 'inherit',
        releaseDate: metadataMatches(routing, model) && isDate(model.release!.releaseDate) ? model.release!.releaseDate : null,
      };
    },
  };
}
