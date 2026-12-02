import { defaultModelPreferences, normalizeModelPreferences, rememberModelChoice, type ModelPreferences, type ModelSelection } from './model-catalog.js';

export interface ModelPreferencesDocument { revision: number; value: ModelPreferences }
export interface ModelPreferencesPersistence {
  load(): Promise<ModelPreferencesDocument>;
  save(document: ModelPreferencesDocument): Promise<ModelPreferencesDocument>;
}
export interface PreferenceRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> }
export interface PreferenceSnapshot { value: ModelPreferences; revision: number | null; status: 'loading' | 'ready' | 'saving' | 'error'; error: 'preferencesUnavailable' | 'preferencesConflict' | null }

export class PreferenceConflict extends Error {}

function documentOf(value: unknown): ModelPreferencesDocument {
  const document = value as Partial<ModelPreferencesDocument> | null;
  const pairs = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).length <= 1000 && Object.entries(value).every(([key, item]) => key.length < 500 && typeof item === 'string' && item.length < 500);
  if (!document || !Number.isSafeInteger(document.revision) || (document.revision ?? -1) < 0 || !document.value || document.value.version !== 1 || !Array.isArray(document.value.starred) || document.value.starred.length > 200 || !document.value.starred.every(id => typeof id === 'string' && id.length < 300) || !pairs(document.value.sources) || !pairs(document.value.efforts)) throw new Error('Invalid model preferences');
  return { revision: document.revision!, value: normalizeModelPreferences(document.value) };
}

export function rpcModelPreferences(rpc: PreferenceRpc): ModelPreferencesPersistence {
  const request = async (method: string, payload: unknown): Promise<ModelPreferencesDocument> => {
    const result = await rpc.call('/api', `vsp-providers.${method}`, payload);
    if (!result.ok) {
      if (result.error?.code === 'modelPreferencesConflict') throw new PreferenceConflict();
      throw new Error('Model preferences are unavailable');
    }
    return documentOf(result.value);
  };
  return { load: () => request('modelPreferences', {}), save: document => request('saveModelPreferences', document) };
}

/** One Host-backed preference source shared by the mounted session selectors. */
export class ModelPreferenceStore {
  private state: PreferenceSnapshot;
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  constructor(private persistence: ModelPreferencesPersistence, legacy: ModelPreferences = defaultModelPreferences()) {
    this.state = { value: normalizeModelPreferences(legacy), revision: null, status: 'loading', error: null };
  }
  getSnapshot = (): PreferenceSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  dispose(): void { this.disposed = true; this.listeners.clear(); }
  private publish(state: PreferenceSnapshot): void { if (this.disposed) return; this.state = state; for (const listener of this.listeners) listener(); }
  private enqueue<T>(action: () => Promise<T>): Promise<T> { const operation = this.queue.then(action); this.queue = operation.catch(() => {}); return operation; }
  private async read(): Promise<void> {
    if (this.disposed) return;
    this.publish({ ...this.state, status: 'loading', error: null });
    try { const document = await this.persistence.load(); this.publish({ ...document, status: 'ready', error: null }); }
    catch (error) { this.publish({ ...this.state, status: 'error', error: 'preferencesUnavailable' }); throw error; }
  }
  load(): Promise<void> { return this.enqueue(() => this.read()); }
  private update(change: (value: ModelPreferences) => ModelPreferences): Promise<void> {
    return this.enqueue(async () => {
      if (this.state.revision === null) await this.read();
      if (this.disposed) return;
      const value = change(this.state.value), revision = this.state.revision!;
      this.publish({ ...this.state, status: 'saving', error: null });
      try {
        const document = await this.persistence.save({ revision, value });
        this.publish({ ...document, status: 'ready', error: null });
      } catch (error) {
        if (error instanceof PreferenceConflict) {
          try { const document = await this.persistence.load(); this.publish({ ...document, status: 'error', error: 'preferencesConflict' }); }
          catch { this.publish({ ...this.state, status: 'error', error: 'preferencesConflict' }); }
        } else this.publish({ ...this.state, status: 'error', error: 'preferencesUnavailable' });
        throw error;
      }
    });
  }
  changeStars(next: readonly string[], previous: readonly string[]): Promise<void> {
    const added = next.filter(id => !previous.includes(id)), removed = previous.filter(id => !next.includes(id));
    return this.update(value => ({ ...value, starred: [...new Set([...value.starred.filter(id => !removed.includes(id)), ...added])] }));
  }
  remember(groupId: string, selection: ModelSelection): Promise<void> { return this.update(value => rememberModelChoice(value, groupId, selection)); }
}
