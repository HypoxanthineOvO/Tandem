import { defaultModelPreferences, type ModelPreferences } from './client/model-catalog.js';

export class ModelPreferencesError extends Error {
  constructor(readonly code: 'modelPreferencesInvalid' | 'modelPreferencesConflict' | 'modelPreferencesUnavailable') { super(code); this.name = 'ModelPreferencesError'; }
}
export interface PreferenceSnapshot { revision: number; value: ModelPreferences }
export interface PreferenceSettings {
  describe(options: { redactSecrets: boolean }): readonly { ns: string; revision: number; value: unknown }[];
  mutate(ns: string, ops: { op: 'set'; path: string[]; value: unknown }[], revision: number): Promise<void>;
}
function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function identifier(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 500 && !/[\u0000-\u001f\u007f\s]/u.test(value); }
export function parseModelPreferences(input: unknown): ModelPreferences {
  if (!record(input) || input.version !== 1 || Object.keys(input).some(key => !['version', 'starred', 'sources', 'efforts'].includes(key))) throw new ModelPreferencesError('modelPreferencesInvalid');
  if (!Array.isArray(input.starred) || input.starred.length > 300 || !input.starred.every(identifier) || new Set(input.starred).size !== input.starred.length) throw new ModelPreferencesError('modelPreferencesInvalid');
  if (!record(input.sources) || !record(input.efforts) || Object.keys(input.sources).length > 1000 || Object.keys(input.efforts).length > 1000) throw new ModelPreferencesError('modelPreferencesInvalid');
  for (const [key, encoded] of Object.entries(input.sources)) {
    if (!identifier(key) || typeof encoded !== 'string' || encoded.length > 1100) throw new ModelPreferencesError('modelPreferencesInvalid');
    let address: unknown;
    try { address = JSON.parse(encoded); } catch { throw new ModelPreferencesError('modelPreferencesInvalid'); }
    if (!Array.isArray(address) || address.length !== 2 || !address.every(identifier)) throw new ModelPreferencesError('modelPreferencesInvalid');
  }
  for (const [key, value] of Object.entries(input.efforts)) if (!identifier(key) || !['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(String(value))) throw new ModelPreferencesError('modelPreferencesInvalid');
  return { version: 1, starred: [...input.starred] as string[], sources: Object.fromEntries(Object.entries(input.sources).map(([key, value]) => [key, String(value)])), efforts: Object.fromEntries(Object.entries(input.efforts).map(([key, value]) => [key, String(value)])) };
}
/** Keep the user's chosen source and effort when its provider id is renamed. A newer canonical key wins. */
export function canonicalModelPreferences(value: ModelPreferences, resolve: (id: string) => string): ModelPreferences {
  const key = (encoded: string) => {
    let pair: unknown;
    try { pair = JSON.parse(encoded); } catch { return encoded; }
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return encoded;
    const canonical = resolve(pair[0]);
    return canonical === pair[0] ? encoded : JSON.stringify([canonical, pair[1]]);
  };
  const efforts = new Map<string, string>();
  for (const [id, effort] of Object.entries(value.efforts)) if (key(id) !== id) efforts.set(key(id), effort);
  for (const [id, effort] of Object.entries(value.efforts)) if (key(id) === id) efforts.set(id, effort);
  return { ...value, sources: Object.fromEntries(Object.entries(value.sources).map(([model, id]) => [model, key(id)])), efforts: Object.fromEntries(efforts) };
}
export function createModelPreferencesController(settings: PreferenceSettings, ns = 'vsp-providers', resolve: (id: string) => string = id => id) {
  function read(): PreferenceSnapshot {
    const descriptor = settings.describe({ redactSecrets: true }).find(value => value.ns === ns);
    if (!descriptor || !record(descriptor.value)) throw new ModelPreferencesError('modelPreferencesUnavailable');
    return { revision: descriptor.revision, value: descriptor.value.modelPreferences === undefined ? defaultModelPreferences() : canonicalModelPreferences(parseModelPreferences(descriptor.value.modelPreferences), resolve) };
  }
  return {
    read,
    async save(input: unknown): Promise<PreferenceSnapshot> {
      if (!record(input) || Object.keys(input).some(key => !['revision', 'value'].includes(key)) || !Number.isSafeInteger(input.revision) || Number(input.revision) < 0) throw new ModelPreferencesError('modelPreferencesInvalid');
      const value = canonicalModelPreferences(parseModelPreferences(input.value), resolve);
      const current = read();
      if (input.revision !== current.revision) throw new ModelPreferencesError('modelPreferencesConflict');
      try { await settings.mutate(ns, [{ op: 'set', path: ['modelPreferences'], value }], current.revision); }
      catch (error) { throw new ModelPreferencesError((error as { code?: unknown } | null)?.code === 'SETTINGS_CONFLICT' ? 'modelPreferencesConflict' : 'modelPreferencesUnavailable'); }
      const next = read();
      if (JSON.stringify(next.value) !== JSON.stringify(value)) throw new ModelPreferencesError('modelPreferencesUnavailable');
      return next;
    },
  };
}
