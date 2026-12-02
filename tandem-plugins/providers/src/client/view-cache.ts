/** Page-level read caches for full Web reloads. Values never contain credentials. */
export interface CacheStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
export interface CachedView<T> { value: T; savedAt: number }
const PREFIX = 'vsp-providers.view.v1';

function storage(): CacheStorage | undefined {
  try { return typeof sessionStorage === 'object' && sessionStorage !== null ? sessionStorage : undefined; }
  catch { return undefined; }
}
/** Read a cached page view; expired or malformed entries are removed, never thrown. */
export function readViewCache<T>(key: string, maxAgeMs: number, now: number = Date.now()): CachedView<T> | undefined {
  const store = storage(); if (!store) return undefined;
  try {
    const raw = store.getItem(`${PREFIX}:${key}`);
    if (raw === null) return undefined;
    const entry = JSON.parse(raw) as { value?: unknown; savedAt?: unknown };
    if (!entry || typeof entry.savedAt !== 'number' || !Number.isSafeInteger(entry.savedAt) || now - entry.savedAt >= maxAgeMs) {
      store.removeItem(`${PREFIX}:${key}`); return undefined;
    }
    return { value: entry.value as T, savedAt: entry.savedAt };
  } catch {
    try { store.removeItem(`${PREFIX}:${key}`); } catch { /* an unavailable cache must not affect the page */ }
    return undefined;
  }
}
/** Persist a page view. Storage failure is ignored; the fresh RPC remains authoritative. */
export function writeViewCache<T>(key: string, value: T, now: number = Date.now()): void {
  const store = storage(); if (!store) return;
  try { store.setItem(`${PREFIX}:${key}`, JSON.stringify({ value, savedAt: now })); }
  catch { /* a full or unavailable cache must not affect the page */ }
}
/** Drop a cached view after an action invalidates it. */
export function clearViewCache(key: string): void {
  const store = storage(); if (!store) return;
  try { store.removeItem(`${PREFIX}:${key}`); } catch { /* nothing to release */ }
}
