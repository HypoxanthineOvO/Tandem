import { addCatalogModels, canonicalModelId, expandModelPool, identifyModel, modelSources, type RoutingResolution } from './model-routing.js';
import type { DelegationModel } from './delegation.js';

/** Use the console's catalog derivation, restricted to registered native implementations of existing models. */
export function addNativeCatalogModels(resolution: RoutingResolution, nativeProviders: ReadonlySet<string>, catalog: readonly DelegationModel[]): void {
  const routing = resolution.modelRouting;
  addCatalogModels(resolution, catalog.filter(route => nativeProviders.has(route.provider) && route.execution !== 'external' && (identifyModel(routing, route) !== undefined || routing.models[canonicalModelId(routing, route.model)] !== undefined)));
}

/** Keep native and external admission separate while reading the live Host policy. */
export function currentHostModelPool(resolution: RoutingResolution, nativeProviders: ReadonlySet<string>, externalCatalog: readonly DelegationModel[], nativeCatalog?: readonly DelegationModel[], externalCatalogAdmission = false): { provider: string; model: string }[] {
  addNativeCatalogModels(resolution, nativeProviders, nativeCatalog ?? []);
  addCatalogModels(resolution, externalCatalog);
  const routing = resolution.modelRouting;
  const result = expandModelPool(routing, nativeCatalog).filter(route => nativeProviders.has(route.provider));
  const allowed = new Set(routing.subagentPool.models.map(model => canonicalModelId(routing, model)));
  for (const route of externalCatalog) {
    if (route.execution !== 'external') continue;
    const ref = identifyModel(routing, route);
    if (!ref || (!externalCatalogAdmission && !allowed.has(ref.model))) continue;
    const admitted = modelSources(routing, ref.model, { available: [route] }).some(candidate => candidate.source === ref.source && candidate.execution === 'external' && candidate.provider === route.provider && candidate.model === route.model);
    if (admitted && !result.some(item => item.provider === route.provider && item.model === route.model)) result.push({ provider: route.provider, model: route.model });
  }
  return result;
}
