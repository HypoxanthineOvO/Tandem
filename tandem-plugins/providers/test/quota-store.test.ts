import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQuotaStore, elapsedQuotaCards, getQuotaStore, type QuotaEnvironment, type QuotaRpc } from '../src/client/quota-store.js';
import { writeViewCache } from '../src/client/view-cache.js';
import { formatAmount, metricStatus, thresholdCrossed, thresholdMatches, validMetric } from '../src/client/quota-presentation.js';
import type { QuotaCardView, QuotaCardsResponse, QuotaMetricView } from '../src/quota-types.js';
const start = 1_800_000_000_000;
function metric(overrides: Partial<QuotaMetricView> = {}): QuotaMetricView { return { id: 'm', metricId: 'ratio', bindingId: 'b', connectorId: 'c', scope: { kind: 'account' }, sourceKind: 'upstream-subscription', updatedAt: start, fetchedAt: start, stale: false, provenance: 'reported', kind: 'ratio', denomination: { unit: 'percent' }, remainingPercent: 42, window: { id: 'five', label: '5h' }, ...overrides } as QuotaMetricView; }
function card(metrics = [metric()]): QuotaCardView { return { id: 'a', bindingId: 'b', provider: 'p', name: 'A', sourceName: 'P', hidden: false, notificationsEnabled: true, state: 'ready', metrics, unbounded: [] }; }
function response(now = start, cards = [card()], quotaRevision = 1): QuotaCardsResponse { return { revision: 1, quotaRevision, preferences: {}, cards, now }; }
function clock() {
  let now = start, visible = true, timer: (() => void) | undefined;
  const events = new Map<string, () => void>();
  const env: QuotaEnvironment = { now: () => now, visible: () => visible, every: cb => { timer = cb; return 1; }, cancel: () => { timer = undefined; }, listen: (event, cb) => { events.set(event, cb); return () => { events.delete(event); }; } };
  return { env, now: () => now, advance: async (minutes: number) => { for (let i = 0; i < minutes; i++) { now += 60_000; timer?.(); await Promise.resolve(); await Promise.resolve(); } }, visible: (value: boolean) => { visible = value; events.get('visibilitychange')?.(); }, emit: (event: string) => events.get(event)?.(), hasTimer: () => !!timer };
}
test('20 minute fake clock keeps a single poll across two panels; hidden/visible and reconnect resume', async () => {
  const c = clock(); let calls = 0;
  const rpc: QuotaRpc = { call: async () => { calls++; return { ok: true, value: response(c.now(), [card([metric({ updatedAt: c.now() })])], calls) }; } };
  const store = createQuotaStore(rpc, c.env);
  const off1 = store.subscribe(() => {}), off2 = store.subscribe(() => {}); await store.read();
  assert.equal(calls, 1); await c.advance(20); assert.equal(calls, 21);
  assert.equal(store.getSnapshot().view?.cards[0].metrics[0].updatedAt, start + 20 * 60_000);
  c.visible(false); assert.equal(c.hasTimer(), false); await c.advance(5); assert.equal(calls, 21);
  c.visible(true); await store.read(); assert.equal(calls, 22);
  c.emit('online'); await store.read(); assert.equal(calls, 23);
  store.reconnect(); await store.read(); assert.equal(calls, 24);
  off1(); assert.equal(c.hasTimer(), true); off2(); assert.equal(c.hasTimer(), false);
  assert.equal(getQuotaStore(rpc), getQuotaStore(rpc));
});
test('concurrent manual refresh coalesces and uses refreshQuota/cardId, never force', async () => {
  const calls: Array<[string, unknown]> = []; let release!: (value: { ok: boolean; value: unknown }) => void;
  const store = createQuotaStore({ call: async (_channel, method, payload) => { calls.push([method, payload]); return new Promise(resolve => { release = resolve; }); } }, clock().env);
  const a = store.refresh('a'), b = store.refresh('a'); assert.equal(a, b); assert.deepEqual(calls, [['vsp-providers.refreshQuota', { cardId: 'a' }]]);
  release({ ok: true, value: response() }); await a; assert.equal(store.getSnapshot().refreshing, false);
});
test('host stale, missing sample time, elapsed reset and failed refresh never become fresh or zero', async () => {
  const c = clock(); let fail = false;
  const store = createQuotaStore({ call: async () => fail ? { ok: false, error: { code: 'network' } } : { ok: true, value: response(start, [card([metric({ resetAt: start + 60_000 })])]) } }, c.env);
  const off = store.subscribe(() => {}); await store.read(); fail = true; await c.advance(1);
  const value = store.getSnapshot().view!.cards[0].metrics[0]; assert.equal(value.stale, true); assert.equal(value.updatedAt, start); assert.equal(value.staleReason, 'window-ended');
  assert.equal(value.kind === 'ratio' && value.remainingPercent, 42); assert.ok(store.getSnapshot().error);
  assert.match(metricStatus(metric({ updatedAt: null, stale: true }), key => key), /quotaSampleUnknown/);
  assert.match(metricStatus(metric({ stale: true, staleReason: 'refresh-failed' }), key => key), /quotaUpdateFailed/);
  off();
});
test('browser keeps the Host sample time and marks its displayed snapshot stale when offline', async () => {
  const c = clock();
  const at = start - 120_000;
  let fail = false;
  const store = createQuotaStore({ call: async () => fail ? { ok: false, error: { code: 'network' } } : { ok: true, value: {
    ...response(c.now(), [card([metric({ updatedAt: at })])]), snapshotUpdatedAt: at, snapshotStale: false,
  } } }, c.env);
  await store.read();
  assert.equal(store.getSnapshot().view?.snapshotUpdatedAt, at);
  assert.equal(store.getSnapshot().view?.snapshotStale, false);
  fail = true;
  await store.read();
  assert.equal(store.getSnapshot().view?.snapshotUpdatedAt, at);
  assert.equal(store.getSnapshot().view?.snapshotStale, true);
});

test('zero is valid; missing/null/NaN, invalid ratio and mismatched currency cannot warn', () => {
  assert.equal(validMetric(metric({ remainingPercent: 0 })), true);
  for (const remainingPercent of [null, undefined, NaN, -1, 101]) assert.equal(validMetric(metric({ remainingPercent } as unknown as Partial<QuotaMetricView>)), false);
  const usd: QuotaMetricView = { ...metric(), kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: -2 };
  const a = card([usd]); a.threshold = { kind: 'balance', below: 10, denomination: { unit: 'money', currency: 'CNY' } };
  assert.equal(thresholdMatches(usd, a.threshold), false); assert.equal(thresholdCrossed(usd, a), false);
  a.threshold.denomination = { unit: 'money', currency: 'USD' }; assert.equal(thresholdCrossed(usd, a), true);
  assert.equal(thresholdCrossed({ ...usd, stale: true }, a), false); assert.equal(thresholdCrossed({ ...usd, updatedAt: null }, a), false);
  a.pairing = 'pending'; assert.equal(thresholdCrossed(usd, a), false);
  assert.match(formatAmount(12_000, { unit: 'points', label: 'points' }), /12,000 points/);
  assert.match(formatAmount(5, { unit: 'money', currency: 'unknown' }), /5 unknown/);
});
test('ratio threshold applies only to its window; usage threshold is above the same unit', () => {
  const r = metric(), a = card([r]); a.threshold = { kind: 'ratio', belowPercent: 50, windowId: 'weekly' }; assert.equal(thresholdCrossed(r, a), false);
  a.threshold.windowId = 'five'; assert.equal(thresholdCrossed(r, a), true);
  const u: QuotaMetricView = { ...metric(), kind: 'usage', denomination: { unit: 'tokens' }, used: 2400, coverage: 'gateway-only' };
  a.threshold = { kind: 'usage', above: 2000, denomination: { unit: 'tokens' } }; assert.equal(thresholdCrossed(u, a), true);
});

test('offline ageing uses Host deadlines and hides values after maxStale without changing sampled time', async () => {
  const c = clock(); let fail = false;
  const store = createQuotaStore({ call: async () => fail ? { ok: false } : { ok: true, value: response(start, [card([metric({ freshUntil: start + 60_000, staleUntil: start + 180_000 })])]) } }, c.env);
  const off = store.subscribe(() => {}); await store.read(); fail = true;
  await c.advance(1); assert.equal(store.getSnapshot().view!.cards[0].metrics[0].stale, true);
  assert.equal(store.getSnapshot().view!.cards[0].metrics[0].updatedAt, start);
  await c.advance(2); assert.deepEqual(store.getSnapshot().view!.cards[0].metrics, []); assert.equal(store.getSnapshot().view!.cards[0].state, 'unavailable'); off();
});
test('manual refresh queued behind a cache read is not swallowed and multiple requests merge', async () => {
  let release!: () => void; const calls: string[] = [];
  const store = createQuotaStore({ call: async (_channel, method) => { calls.push(method); if (calls.length === 1) await new Promise<void>(resolve => { release = resolve; }); return { ok: true, value: response() }; } }, clock().env);
  const read = store.read(), a = store.refresh('a'), b = store.refresh('b'); assert.equal(a, b); release(); await Promise.all([read, a, b]);
  assert.deepEqual(calls, ['vsp-providers.quotaCards', 'vsp-providers.refreshQuota']);
});
test('30s reuse TTL skips focus/visibility/remount storms while Host refreshing:true schedules follow-up poll', async () => {
  let now = start, calls = 0, hostRefreshing = true;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let nextId = 1;
  const events = new Map<string, () => void>();
  const env: QuotaEnvironment = {
    now: () => now,
    visible: () => true,
    every: (cb, ms) => { const id = nextId++; timers.set(id, { cb, ms }); return id; },
    cancel: id => { timers.delete(id as number); },
    listen: (ev, cb) => { events.set(ev, cb); return () => events.delete(ev); },
  };
  const store = createQuotaStore({
    call: async () => {
      calls++;
      return { ok: true, value: { ...response(now), refreshing: hostRefreshing } };
    },
  }, env);
  const off = store.subscribe(() => {});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().refreshing, true, 'preserves Host refreshing:true flag');

  // Follow-up timer (1500ms) re-polls and settles once Host finishes background refresh.
  hostRefreshing = false;
  const followup = [...timers.values()].find(t => t.ms === 1_500);
  assert.ok(followup, 'schedules 1.5s follow-up poll while Host is refreshing');
  now += 1_500;
  followup.cb();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(store.getSnapshot().refreshing, false);

  // Within 30s reuse TTL, focus, visibilitychange, and remount fire 0 new RPCs.
  now += 5_000;
  events.get('focus')?.();
  events.get('visibilitychange')?.();
  off();
  const off2 = store.subscribe(() => {});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(calls, 2, 'no RPC storm on focus, visibilitychange, or remount within 30s');
  off2();
});

test('elapsedQuotaCards ages and expires readings.windows and readings.balances in lockstep with metrics', async () => {
  const resetAt = start + 120_000;
  const freshUntil = start + 60_000;
  const weeklyReset = start + 7 * 86_400_000;
  const fiveMetric = metric({
    id: 'm5', metricId: 'fiveHour', usedPercent: 83, remainingPercent: 17,
    window: { id: 'fiveHour', label: '5h', startAt: start - 17_880_000, endAt: resetAt },
    resetAt, freshUntil, staleUntil: resetAt,
  });
  const weeklyMetric = metric({
    id: 'm7', metricId: 'weekly', usedPercent: 25, remainingPercent: 75,
    window: { id: 'weekly', label: '7d', startAt: start - 86_400_000, endAt: weeklyReset },
    resetAt: weeklyReset, freshUntil: start + 300_000, staleUntil: start + 600_000,
  });
  const balanceMetric: QuotaMetricView = {
    ...metric({ id: 'bal-1', metricId: 'balance', freshUntil, staleUntil: resetAt }),
    kind: 'balance', denomination: { unit: 'money', currency: 'USD' }, remaining: 14.5, expiresAt: resetAt,
  };
  const baseCard: QuotaCardView = {
    ...card([fiveMetric, weeklyMetric, balanceMetric]),
    checkedAt: start,
    readings: {
      accountId: 'a', scope: 'account', billingKind: 'subscription',
      windows: [
        { id: 'fiveHour', label: '5h', percent: 83, resetAt, durationSeconds: 18_000, state: 'ready', unit: { unit: 'percent' } },
        { id: 'weekly', label: '7d', percent: 25, resetAt: weeklyReset, durationSeconds: 604_800, state: 'ready', unit: { unit: 'percent' } },
      ],
      balances: [{ id: 'bal-1', remaining: 14.5, unit: { unit: 'money', currency: 'USD' }, expiresAt: resetAt, stale: false }],
      failures: [],
    },
  };

  // At freshUntil (before reset): 5h window and balance transition from ready -> stale while 7d stays ready.
  const [aged] = elapsedQuotaCards([baseCard], freshUntil, false);
  assert.equal(aged!.state, 'partial');
  assert.equal(aged!.readings?.windows.find(w => w.id === 'fiveHour')?.state, 'stale');
  assert.equal(aged!.readings?.windows.find(w => w.id === 'weekly')?.state, 'ready');
  assert.equal(aged!.readings?.balances[0]?.stale, true);

  // At resetAt: expired 5h window (83%) and expired balance drop in lockstep with metrics, while 7d survives.
  const [postReset] = elapsedQuotaCards([baseCard], resetAt, false);
  assert.deepEqual(postReset!.metrics.map(m => m.id), ['m7']);
  assert.deepEqual(postReset!.readings?.windows.map(w => w.id), ['weekly']);
  assert.deepEqual(postReset!.readings?.balances, []);
  assert.equal(postReset!.state, 'ready');

  // Once the last remaining metric/window also expires (past staleUntil), readings empty and card becomes unavailable.
  const [allExpired] = elapsedQuotaCards([baseCard], start + 600_000, true);
  assert.deepEqual(allExpired!.metrics, []);
  assert.deepEqual(allExpired!.readings?.windows, []);
  assert.deepEqual(allExpired!.readings?.balances, []);
  assert.equal(allExpired!.state, 'unavailable');
});

test('offline cached sessionStorage quota view ages using savedAt elapsed time and drops post-reset readings', () => {
  const storeMap = new Map<string, string>();
  const prevStorage = globalThis.sessionStorage;
  const prevNow = Date.now;
  try {
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v); },
        removeItem: (k: string) => { storeMap.delete(k); },
      },
    });
    const resetAt = start + 60_000;
    const cachedCard: QuotaCardView = {
      ...card([metric({
        id: 'm5', metricId: 'fiveHour', usedPercent: 83, remainingPercent: 17,
        window: { id: 'fiveHour', label: '5h', endAt: resetAt },
        resetAt, freshUntil: resetAt, staleUntil: resetAt,
      })]),
      checkedAt: start,
      readings: {
        accountId: 'a', scope: 'account', billingKind: 'subscription',
        windows: [{ id: 'fiveHour', label: '5h', percent: 83, resetAt, durationSeconds: 18_000, state: 'ready' }],
        balances: [], failures: [],
      },
    };
    writeViewCache('quota-cards', response(start, [cachedCard]), start);

    // Reload browser offline 2 minutes after caching (1 minute past window reset).
    Date.now = () => start + 120_000;
    const store = createQuotaStore({ call: async () => ({ ok: false, error: { code: 'offline' } }) });
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.now, start + 120_000);
    assert.deepEqual(snapshot.view?.cards[0]?.metrics, []);
    assert.deepEqual(snapshot.view?.cards[0]?.readings?.windows, []);
    assert.equal(snapshot.view?.cards[0]?.state, 'unavailable');
  } finally {
    Date.now = prevNow;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: prevStorage });
  }
});


test('offline unlimited quota follows its original freshness and expiry like numeric quota', () => {
  const sample: QuotaCardView = { ...card([]), unbounded: [{ metricId: 'token.limit', scopeKind: 'token', updatedAt: start, stale: false, freshUntil: start + 100, staleUntil: start + 200 }] };
  assert.equal(elapsedQuotaCards([sample], start + 99)[0]?.state, 'ready');
  const stale = elapsedQuotaCards([sample], start + 100)[0]!;
  assert.equal(stale.state, 'partial');
  assert.equal(stale.unbounded[0]?.updatedAt, start);
  assert.equal(stale.unbounded[0]?.stale, true);
  const expired = elapsedQuotaCards([sample], start + 200)[0]!;
  assert.deepEqual(expired.unbounded, []);
  assert.equal(expired.state, 'unavailable');
});
