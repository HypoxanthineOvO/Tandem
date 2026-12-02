import type { QuotaCardsResponse, QuotaCardView } from '../quota-types.js';
import { readViewCache, writeViewCache } from './view-cache.js';

const QUOTA_CACHE = 'quota-cards';
const QUOTA_DISPLAY_MS = 10 * 60_000;
const QUOTA_REUSE_MS = 30_000;
const QUOTA_FOLLOWUP_MS = 1_500;

export interface QuotaRpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> }
export interface QuotaStoreState { view?: QuotaCardsResponse; refreshing: boolean; error?: string; now: number }
export interface QuotaEnvironment {
  now(): number;
  visible(): boolean;
  every(callback: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
  listen(event: 'visibilitychange' | 'online' | 'focus', callback: () => void): () => void;
}
const browserEnvironment: QuotaEnvironment = {
  now: () => Date.now(), visible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  every: (cb, ms) => setInterval(cb, ms), cancel: timer => clearInterval(timer as ReturnType<typeof setInterval>),
  listen(event, cb) { const target = event === 'visibilitychange' ? typeof document !== 'undefined' && document : typeof window !== 'undefined' && window; if (!target) return () => {}; target.addEventListener(event, cb); return () => target.removeEventListener(event, cb); },
};
/** Host deadlines retain connector-specific policies even while the browser is offline. */
export function elapsedQuotaCards(cards: readonly QuotaCardView[], now: number, failed = false): QuotaCardView[] {
  return cards.map(card => {
    const metrics = card.metrics
      .filter(metric => (metric.staleUntil === undefined || metric.staleUntil > now)
        && !(metric.kind === 'balance' && metric.expiresAt !== undefined && metric.expiresAt <= now))
      .map(metric => {
        const ended = metric.resetAt !== undefined && metric.resetAt <= now || metric.window?.endAt !== undefined && metric.window.endAt <= now;
        const aged = metric.updatedAt === null || metric.freshUntil !== undefined && metric.freshUntil <= now;
        return ended || failed || aged ? { ...metric, stale: true, staleReason: ended ? 'window-ended' as const : failed ? 'refresh-failed' as const : metric.staleReason ?? 'age' as const } : metric;
      });
    const unbounded = card.unbounded.filter(item => item.staleUntil === undefined || item.staleUntil > now)
      .map(item => failed || item.freshUntil !== undefined && item.freshUntil <= now ? { ...item, stale: true } : item);

    let readings = card.readings;
    if (readings) {
      const rawWindowMetrics = card.metrics.filter(metric => metric.kind === 'ratio' || Boolean(metric.window));
      const liveWindowMetrics = metrics.filter(metric => (metric.kind === 'ratio' || Boolean(metric.window)) && metric.staleReason !== 'window-ended');
      const rawBalanceMetrics = card.metrics.filter(metric => metric.kind === 'balance');
      const liveBalanceMetrics = metrics.filter(metric => metric.kind === 'balance');

      const windows = readings.windows.flatMap(window => {
        if (window.resetAt !== undefined && window.resetAt <= now) return [];
        const rawMatches = rawWindowMetrics.filter(metric => (metric.window?.id ?? metric.metricId) === window.id);
        if (rawMatches.length > 0) {
          const aliveMatches = liveWindowMetrics.filter(metric => (metric.window?.id ?? metric.metricId) === window.id);
          if (!aliveMatches.length) return [];
          if (window.state === 'unavailable') return [window];
          return [failed || aliveMatches.some(metric => metric.stale) ? { ...window, state: 'stale' as const } : window];
        }
        if (rawWindowMetrics.length > 0 && !liveWindowMetrics.length) return [];
        if (window.state === 'unavailable') return [window];
        return [failed ? { ...window, state: 'stale' as const } : window];
      });

      const balances = readings.balances.flatMap(balance => {
        if (balance.expiresAt !== undefined && balance.expiresAt <= now) return [];
        const rawMatches = rawBalanceMetrics.filter(metric => metric.id === balance.id);
        if (rawMatches.length > 0) {
          const aliveMatches = liveBalanceMetrics.filter(metric => metric.id === balance.id);
          if (!aliveMatches.length) return [];
          return [failed || aliveMatches.some(metric => metric.stale) ? { ...balance, stale: true } : balance];
        }
        if (rawBalanceMetrics.length > 0 && !liveBalanceMetrics.length) return [];
        return [failed ? { ...balance, stale: true } : balance];
      });

      readings = { ...readings, windows, balances };
    }

    const hadMetrics = card.metrics.length > 0;
    const hadReadings = Boolean(card.readings && (card.readings.windows.some(w => w.state !== 'unavailable') || card.readings.balances.length > 0));
    const hasReadings = Boolean(readings && (readings.windows.some(w => w.state !== 'unavailable') || readings.balances.length > 0));
    const allMetricsExpired = !metrics.length || (readings !== undefined && metrics.every(metric => metric.staleReason === 'window-ended'));
    const becameUnavailable = card.state !== 'not-configured' && (hadMetrics || hadReadings || card.unbounded.length > 0) && allMetricsExpired && !hasReadings && !unbounded.length;
    const becameStale = !becameUnavailable && card.state === 'ready' && (
      metrics.some(metric => metric.stale)
      || unbounded.some(item => item.stale)
      || Boolean(readings && (readings.windows.some(window => window.state === 'stale') || readings.balances.some(balance => balance.stale)))
    );
    const state = becameUnavailable ? 'unavailable' as const : becameStale ? 'partial' as const : card.state;

    return { ...card, state, metrics, ...(readings ? { readings } : {}), unbounded };
  });
}
function elapsedQuotaView(base: QuotaCardsResponse, now: number, failed = false): QuotaCardsResponse {
  const cards = elapsedQuotaCards(base.cards, now, failed);
  if (base.snapshotUpdatedAt === undefined) return { ...base, cards }; // Older Host during a rolling client update.
  const readings = cards.filter(card => !card.hidden && card.configured !== false).flatMap(card => [...card.metrics, ...card.unbounded]);
  return { ...base, cards, snapshotStale: base.snapshotStale === true || failed || !readings.length || readings.some(reading => reading.stale) };
}
export function createQuotaStore(rpc: QuotaRpc, env: QuotaEnvironment = browserEnvironment) {
  const useBrowserCache = env === browserEnvironment;
  const initialCached = useBrowserCache ? readViewCache<QuotaCardsResponse>(QUOTA_CACHE, QUOTA_DISPLAY_MS, env.now()) : undefined;
  let base: QuotaCardsResponse | undefined = initialCached?.value;
  let clockOffset = initialCached && Number.isFinite(initialCached.value.now) ? initialCached.value.now - initialCached.savedAt : 0;
  let state: QuotaStoreState = {
    refreshing: false,
    now: env.now() + clockOffset,
    ...(base ? { view: elapsedQuotaView(base, env.now() + clockOffset) } : {}),
  };
  let inflight: Promise<void> | undefined, timer: unknown, followup: unknown, unlisten: Array<() => void> = [];
  let activeManual = false, activeCard: string | undefined, queuedManual: Promise<void> | undefined;
  let fetchedAt: number | undefined, hostRefreshing = false, hasUnmounted = false;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const tick = () => {
    const now = env.now() + clockOffset;
    state = { ...state, refreshing: Boolean(inflight) || hostRefreshing, now, ...(base ? { view: elapsedQuotaView(base, now, !!state.error) } : {}) };
    emit();
  };
  function stopFollowup() { if (followup !== undefined) env.cancel(followup); followup = undefined; }
  function scheduleFollowup() {
    stopFollowup();
    if (!hostRefreshing || !listeners.size || !env.visible()) return;
    followup = env.every(() => {
      stopFollowup();
      if (listeners.size && env.visible()) void request(false);
    }, QUOTA_FOLLOWUP_MS);
  }
  function request(manual: boolean, cardId?: string): Promise<void> {
    // All panels share one flight. A manual request never bypasses Host rate limits.
    if (inflight) {
      if (!manual || activeManual && (!activeCard || activeCard === cardId)) return inflight;
      // A manual refresh behind a cache read, or another card refresh, must still run.
      if (!queuedManual) queuedManual = inflight.then(() => { queuedManual = undefined; return request(true); });
      return queuedManual;
    }
    stopFollowup();
    activeManual = manual; activeCard = cardId;
    state = { ...state, refreshing: true }; emit();
    inflight = (async () => {
      try {
        const result = await rpc.call('/api', `vsp-providers.${manual ? 'refreshQuota' : 'quotaCards'}`, cardId ? { cardId } : {});
        if (!result.ok) throw new Error(result.error?.code ?? 'quotaUnavailable');
        const raw = result.value as Partial<QuotaCardsResponse> & { refreshing?: unknown } | undefined;
        if (!raw || !Array.isArray(raw.cards)) throw new Error('quotaUnavailable');
        const at = env.now();
        const next: QuotaCardsResponse & { refreshing?: boolean } = {
          revision: Number.isSafeInteger(raw.revision) ? raw.revision! : 0,
          quotaRevision: Number.isSafeInteger(raw.quotaRevision) ? raw.quotaRevision! : 0,
          preferences: raw.preferences ?? {},
          cards: raw.cards,
          now: Number.isFinite(raw.now) ? raw.now! : at,
          ...(raw.snapshotUpdatedAt === null || typeof raw.snapshotUpdatedAt === 'number' && Number.isFinite(raw.snapshotUpdatedAt) && raw.snapshotUpdatedAt > 0 ? { snapshotUpdatedAt: raw.snapshotUpdatedAt } : {}),
          ...(typeof raw.snapshotStale === 'boolean' ? { snapshotStale: raw.snapshotStale } : {}),
          ...(raw.refreshing === true ? { refreshing: true } : {}),
        };
        // Requests are serialized; a restarted Host may legitimately reset quotaRevision.
        base = next; clockOffset = next.now - at; fetchedAt = at;
        hostRefreshing = raw.refreshing === true;
        if (useBrowserCache) writeViewCache(QUOTA_CACHE, next, at);
        state = { ...state, error: undefined };
      } catch (error) {
        hostRefreshing = false;
        state = { ...state, error: error instanceof Error ? error.message : 'quotaUnavailable' };
      } finally {
        inflight = undefined;
        tick();
        scheduleFollowup();
      }
    })();
    return inflight;
  }
  function startTimer() {
    if (timer !== undefined || !env.visible()) return;
    timer = env.every(() => { tick(); void request(false); }, 60_000);
  }
  function stopTimer() { stopFollowup(); if (timer !== undefined) env.cancel(timer); timer = undefined; }
  const isFresh = () => fetchedAt !== undefined && !hostRefreshing && env.now() - fetchedAt < QUOTA_REUSE_MS;
  const onVisibilityOrFocus = () => {
    tick();
    if (!listeners.size) return;
    if (env.visible()) { startTimer(); if (!isFresh()) void request(false); }
    else stopTimer();
  };
  const onReconnect = () => {
    tick();
    if (!listeners.size) return;
    if (env.visible()) { startTimer(); void request(false); }
    else stopTimer();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unlisten = [env.listen('visibilitychange', onVisibilityOrFocus), env.listen('online', onReconnect), env.listen('focus', onVisibilityOrFocus)];
        startTimer();
        if (env.visible() && !(hasUnmounted && isFresh())) void request(false);
        else if (hostRefreshing) scheduleFollowup();
      }
      return () => { listeners.delete(listener); if (!listeners.size) { hasUnmounted = true; stopTimer(); for (const dispose of unlisten) dispose(); unlisten = []; } };
    },
    read: () => request(false),
    refresh: (cardId?: string) => request(true, cardId),
    /** Connection clients may signal a WebSocket reconnect through this hook. */
    reconnect: onReconnect,
  };
}
export type QuotaStore = ReturnType<typeof createQuotaStore>;
const stores = new WeakMap<QuotaRpc, QuotaStore>();
export function getQuotaStore(rpc: QuotaRpc): QuotaStore { let store = stores.get(rpc); if (!store) { store = createQuotaStore(rpc); stores.set(rpc, store); } return store; }
