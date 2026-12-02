import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ProviderCatalogDiscovery, ProviderCatalogResult } from '@deepseek-ai/dsh-llm/types';
import type { ModelRouting } from './console-v3-contract.js';
import { projectSeriesCatalog } from './series-catalog.js';

export type CatalogEntry = { providerId: string; wireModelId: string; displayName?: string };
export interface SourceCatalogState {
  upstream: CatalogEntry[];
  manual: CatalogEntry[];
  suppressed: string[];
  managed?: true;
}
export interface CatalogSnapshot {
  revision: string;
  routing: ModelRouting;
}
interface Gateway {
  read(signal?: AbortSignal): Promise<CatalogSnapshot>;
  apply(snapshot: CatalogSnapshot, routing: ModelRouting, signal: AbortSignal): Promise<CatalogSnapshot>;
  discovery?(): ProviderCatalogDiscovery | undefined;
  registered?(providerId: string): boolean;
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._%:/-]*$/u.test(value) && !['constructor', 'prototype', '__proto__'].includes(value);
export const catalogImplementationId = (provider: string, model: string) => JSON.stringify([provider, model]);
const identity = (entry: CatalogEntry) => catalogImplementationId(entry.providerId, entry.wireModelId);
const empty = (): SourceCatalogState => ({ upstream: [], manual: [], suppressed: [] });
const maxEntries = 512;

export class CatalogOperationError extends Error {
  constructor(readonly code: string) { super(code); }
}
const invalid = (): never => { throw new CatalogOperationError('CATALOG_INVALID_PATCH'); };
function entry(value: unknown, onlyProvider?: string): CatalogEntry {
  const row = record(value);
  if (!id(row.providerId) || !id(row.wireModelId) || onlyProvider !== undefined && onlyProvider !== row.providerId || Object.keys(row).some(key => !['providerId', 'wireModelId', 'displayName'].includes(key))) return invalid();
  if (row.displayName !== undefined && (typeof row.displayName !== 'string' || row.displayName.length > 256 || /[\p{Cc}\p{Cf}]/u.test(row.displayName))) return invalid();
  return { providerId: row.providerId, wireModelId: row.wireModelId, ...(typeof row.displayName === 'string' ? { displayName: row.displayName } : {}) };
}
function entries(value: unknown): CatalogEntry[] {
  if (!Array.isArray(value) || value.length > maxEntries) return invalid();
  const rows = value.map(item => entry(item));
  if (new Set(rows.map(identity)).size !== rows.length) return invalid();
  return rows;
}
/** Validate the profile-owned edit layer, without treating its contents as adapter capability. */
export function validateSourceCatalogs(routing: ModelRouting): void {
  if (routing.sourceCatalogs === undefined) return;
  const sources = Object.entries(record(routing.sourceCatalogs));
  if (!sources.length && !isDeepStrictEqual(routing.sourceCatalogs, {})) invalid();
  if (sources.length > 64) invalid();
  for (const [sourceId, value] of sources) {
    if (!id(sourceId) || !Object.hasOwn(routing.sources, sourceId)) invalid();
    const state = record(value);
    if (Object.keys(state).some(key => !['manual', 'upstream', 'suppressed', 'managed'].includes(key)) || state.managed !== undefined && state.managed !== true) invalid();
    entries(state.upstream); entries(state.manual);
    if (!Array.isArray(state.suppressed) || state.suppressed.length > maxEntries || state.suppressed.some(key => typeof key !== 'string' || key.length > 520)) invalid();
  }
}

/** A removed catalog entry cannot regain inference eligibility from live adapter rediscovery. */
export function sourceCatalogAllows(routing: ModelRouting, sourceId: string, provider: string, model: string): boolean {
  const state = routing.sourceCatalogs?.[sourceId];
  if (!state) return true;
  const key = catalogImplementationId(provider, model);
  return !state.suppressed.includes(key) && (!state.managed || state.manual.some(row => identity(row) === key) || state.upstream.some(row => identity(row) === key));
}

function configured(routing: ModelRouting, sourceId: string): CatalogEntry[] {
  return Object.values(routing.models).flatMap(row => {
    const impl = row.implementations[sourceId];
    return !impl ? [] : [impl.model, ...(impl.aliases ?? [])].map(wireModelId => ({ providerId: impl.provider, wireModelId, displayName: row.name }));
  });
}
function discoveryProvider(routing: ModelRouting, sourceId: string): string | undefined {
  if (routing.sources[sourceId]?.enabled !== true) return undefined;
  const providers = new Set<string>();
  for (const model of Object.values(routing.models)) {
    const implementation = model.implementations[sourceId];
    if (!implementation) continue;
    if (implementation.execution === 'external') return undefined;
    providers.add(implementation.provider);
  }
  return providers.size === 1 ? providers.values().next().value : undefined;
}

const discoveryErrors: Record<Extract<ProviderCatalogResult, { ok: false }>['code'], string> = {
  UPSTREAM_AUTH: 'UPSTREAM_AUTH', RATE_LIMIT: 'UPSTREAM_RATE_LIMIT', TRANSPORT: 'UPSTREAM_TRANSPORT', INCOMPLETE: 'UPSTREAM_INCOMPLETE',
  SOURCE_NETWORK_DENIED: 'SOURCE_NETWORK_DENIED', CATALOG_DISCOVERY_UNSUPPORTED: 'CATALOG_DISCOVERY_UNSUPPORTED',
};
function rows(routing: ModelRouting, sourceId: string) {
  const state = routing.sourceCatalogs?.[sourceId] ?? empty();
  type Origin = 'configured' | 'upstream' | 'manual';
  const result = new Map<string, CatalogEntry & { implementationId: string; origin: Origin; suppressed: boolean }>();
  const put = (items: CatalogEntry[], origin: Origin) => {
    for (const row of items) {
      const key = identity(row);
      result.set(key, { ...result.get(key), ...row, implementationId: key, origin, suppressed: !sourceCatalogAllows(routing, sourceId, row.providerId, row.wireModelId) });
    }
  };
  put(configured(routing, sourceId), 'configured'); put(state.upstream, 'upstream'); put(state.manual, 'manual');
  return [...result.values()];
}
function changes(before: ReturnType<typeof rows>, after: ReturnType<typeof rows>) {
  const a = new Map(before.filter(row => !row.suppressed).map(row => [row.implementationId, row]));
  const b = new Map(after.filter(row => !row.suppressed).map(row => [row.implementationId, row]));
  const add = [...b.values()].filter(row => !a.has(row.implementationId));
  const remove = [...a.values()].filter(row => !b.has(row.implementationId));
  const update = [...b.values()].filter(row => a.has(row.implementationId) && !isDeepStrictEqual(a.get(row.implementationId), row));
  return { add, update, remove, unchangedCount: b.size - add.length - update.length };
}
function recommend(routing: ModelRouting, sourceId: string) {
  const projection = projectSeriesCatalog(routing);
  const available = new Set(rows(routing, sourceId).filter(row => !row.suppressed).map(row => row.implementationId));
  return Object.values(routing.models).flatMap(model => {
    const impl = model.implementations[sourceId];
    if (!impl || !available.has(catalogImplementationId(impl.provider, impl.model))) return [];
    const next = projection.row(model.id);
    const successor = next.replacedByModelId === undefined ? undefined : routing.models[next.replacedByModelId]?.implementations[sourceId];
    return !successor || !available.has(catalogImplementationId(successor.provider, successor.model)) ? [] : [{ canonicalModelId: model.id, ...next }];
  });
}

type Pending = { providerId?: string; sourceId: string; revision: string; expiresAt: number; routing: ModelRouting; diff: ReturnType<typeof changes>; restore: boolean };
/** Preview tokens are single-use and bound to the authenticated Host and profile revision. */
export function createCatalogOperations(host: Gateway, now = Date.now) {
  const pending = new Map<string, Pending>();
  const providerFor = (routing: ModelRouting, sourceId: string) => {
    const provider = discoveryProvider(routing, sourceId);
    return provider && host.registered?.(provider) === true ? provider : undefined;
  };
  const view = (snapshot: CatalogSnapshot, sourceId: string) => {
    const series = projectSeriesCatalog(snapshot.routing);
    const provider = providerFor(snapshot.routing, sourceId);
    const declared = new Map(Object.values(snapshot.routing.models).flatMap(model => {
      const impl = model.implementations[sourceId];
      return !impl ? [] : [impl.model, ...(impl.aliases ?? [])].map(wire => [catalogImplementationId(impl.provider, wire), model.id] as const);
    }));
    return { revision: snapshot.revision, sourceId,
      discoveryCapability: provider && host.discovery?.()?.supports(provider) ? 'readonly' : 'none',
      rows: rows(snapshot.routing, sourceId).map(row => {
        const canonicalModelId = declared.get(row.implementationId);
        const enabled = snapshot.routing.sources[sourceId]?.enabled === true && !row.suppressed;
        return { ...row, sourceId, enabled, ...(canonicalModelId ? { canonicalModelId, ...series.row(canonicalModelId) } : { releaseDate: null }) };
      }), suppression: snapshot.routing.sourceCatalogs?.[sourceId]?.suppressed ?? [] };
  };
  return async function run(operation: 'read' | 'preview' | 'apply', input: unknown, signal: AbortSignal) {
    const raw = record(input), source = raw.sourceId;
    let revision: string | undefined;
    try {
      if (!id(source)) return invalid();
      signal.throwIfAborted();
      const snapshot = await host.read(signal); revision = snapshot.revision;
      if (!Object.hasOwn(snapshot.routing.sources, source)) throw new CatalogOperationError('CATALOG_SOURCE_UNKNOWN');
      if (operation === 'read') return { ok: true, ...view(snapshot, source) };
      if (raw.expectedRevision !== revision) throw new CatalogOperationError('CATALOG_REVISION_CONFLICT');
      if (operation === 'apply') {
        const token = raw.previewId;
        if (typeof token !== 'string') return invalid();
        const preview = pending.get(token);
        if (!preview || preview.sourceId !== source || preview.revision !== revision || now() >= preview.expiresAt) throw new CatalogOperationError('CATALOG_PREVIEW_EXPIRED');
        pending.delete(token);
        if (preview.providerId && (providerFor(snapshot.routing, source) !== preview.providerId || !host.discovery?.()?.supports(preview.providerId))) {
          throw new CatalogOperationError('CATALOG_DISCOVERY_UNSUPPORTED');
        }
        signal.throwIfAborted();
        const saved = isDeepStrictEqual(snapshot.routing, preview.routing) ? await host.read(signal) : await host.apply(snapshot, preview.routing, signal);
        if (isDeepStrictEqual(snapshot.routing, preview.routing) && saved.revision !== revision) throw new CatalogOperationError('CATALOG_REVISION_CONFLICT');
        return { ok: true, revision: saved.revision, catalog: view(saved, source), applied: { added: preview.diff.add.length, updated: preview.diff.update.length, removed: preview.diff.remove.length }, ...(preview.restore ? { restorePreviewAvailable: true } : {}) };
      }
      const op = record(raw.op), routing = structuredClone(snapshot.routing), state = routing.sourceCatalogs?.[source] ?? empty();
      const before = rows(snapshot.routing, source);
      const permitted = new Set(before.map(row => row.providerId)); permitted.add(source);
      let restore = false, discoveredProvider: string | undefined;
      switch (op.kind) {
        case 'syncUpstream': {
          if (!routing.sources[source]!.enabled) throw new CatalogOperationError('SOURCE_DISABLED');
          const provider = providerFor(snapshot.routing, source), discovery = host.discovery?.();
          if (!provider || !discovery) throw new CatalogOperationError('CATALOG_DISCOVERY_UNSUPPORTED');
          const result = await discovery.read(provider, signal);
          if (!result.ok) throw new CatalogOperationError(discoveryErrors[result.code]);
          try {
            state.upstream = entries(result.models.map(row => ({ providerId: provider, wireModelId: row.id, displayName: row.name })));
          } catch (error) {
            if (!(error instanceof CatalogOperationError)) throw error;
            throw new CatalogOperationError('UPSTREAM_INCOMPLETE');
          }
          discoveredProvider = provider;
          state.managed = true;
          break;
        }
        case 'syncLatest': break;
        case 'edit': {
          if (!Array.isArray(op.changes) || !op.changes.length || op.changes.length > maxEntries) return invalid();
          const known = new Map(before.map(row => [row.implementationId, row]));
          for (const raw of op.changes) {
            const change = record(raw);
            const key = typeof change.implementationId === 'string' ? change.implementationId : '';
            if (change.action === 'upsert') {
              const patch = record(change.patch), original = known.get(key);
              const row = entry({ providerId: original?.providerId ?? patch.providerId ?? source, wireModelId: change.wireModelId, ...(typeof patch.displayName === 'string' ? { displayName: patch.displayName } : {}) });
              const rowId = identity(row);
              if (!permitted.has(row.providerId) || key && key !== rowId) throw new CatalogOperationError('CATALOG_IDENTITY_CONFLICT');
              state.manual = [...state.manual.filter(item => identity(item) !== rowId), row];
              state.suppressed = state.suppressed.filter(item => item !== rowId);
            } else if (change.action === 'remove' && known.has(key)) {
              state.suppressed = [...new Set([...state.suppressed, key])];
            } else if (change.action === 'unsuppress' && state.suppressed.includes(key)) {
              state.suppressed = state.suppressed.filter(item => item !== key);
            } else return invalid();
          }
          break;
        }
        case 'clear': {
          if (op.target !== 'all' && op.target !== 'manualOverrides') return invalid();
          state.manual = []; state.suppressed = [];
          if (op.target === 'all') { state.upstream = []; state.managed = true; restore = true; }
          break;
        }
        default: return invalid();
      }
      if (op.kind !== 'syncLatest') (routing.sourceCatalogs ??= {})[source] = state;
      validateSourceCatalogs(routing);
      signal.throwIfAborted();
      const current = await host.read(signal);
      if (current.revision !== revision) throw new CatalogOperationError('CATALOG_REVISION_CONFLICT');
      if (discoveredProvider && (providerFor(current.routing, source) !== discoveredProvider || !host.discovery?.()?.supports(discoveredProvider))) {
        throw new CatalogOperationError('CATALOG_DISCOVERY_UNSUPPORTED');
      }
      const previewId = randomUUID(), expiresAt = now() + 300_000;
      const diff = changes(before, rows(routing, source));
      while (pending.size >= 32) pending.delete(pending.keys().next().value!);
      pending.set(previewId, { ...(discoveredProvider ? { providerId: discoveredProvider } : {}), sourceId: source, revision, expiresAt, routing, diff, restore });
      return { ok: true, previewId, baseRevision: revision, expiresAt, changes: diff, recommendationChanges: recommend(routing, source), conflicts: [], warnings: [] };
    } catch (error) {
      const code = signal.aborted ? 'CANCELLED' : error instanceof CatalogOperationError ? error.code : operation === 'preview' ? 'UPSTREAM_TRANSPORT' : 'CATALOG_WRITE_FAILED';
      return { ok: false, code, step: operation, retryable: ['UPSTREAM_TRANSPORT', 'UPSTREAM_RATE_LIMIT', 'CATALOG_REVISION_CONFLICT', 'CATALOG_PREVIEW_EXPIRED'].includes(code), ...(revision === undefined ? {} : { currentRevision: revision }) };
    }
  };
}
