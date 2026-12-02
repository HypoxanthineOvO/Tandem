import type { DelegationCatalog, DelegationModel } from './delegation.js';

/** Instance-owned synchronous projection of the registered native catalog. */
export function createNativeCatalogSnapshot(load: (signal: AbortSignal) => Promise<DelegationCatalog>) {
  let models: DelegationModel[] = [], generation = 0, disposed = false;
  const abort = new AbortController();
  return {
    read(providers: ReadonlySet<string>): readonly DelegationModel[] {
      return models.filter(model => providers.has(model.provider) && model.execution !== 'external');
    },
    async refresh(): Promise<void> {
      const requested = ++generation;
      try {
        const catalog = await load(abort.signal);
        if (disposed || requested !== generation) return;
        const unavailable = new Set(catalog.unavailableProviders);
        // A failed provider read cannot introduce new routes; retain only its prior snapshot.
        models = [...models.filter(model => unavailable.has(model.provider)), ...catalog.models.filter(model => !unavailable.has(model.provider) && model.execution !== 'external')];
      } catch (_catalogUnavailable) {
        // The static directory and last successful snapshot remain authoritative.
      }
    },
    dispose(): void { disposed = true; generation++; models = []; abort.abort(); },
  };
}
