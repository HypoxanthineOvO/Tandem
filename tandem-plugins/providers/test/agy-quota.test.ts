import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgyQuotaSnapshot, parseAgyCliUsage } from '../src/agy-quota.js';
import { buildStatusQuotaRows } from '../src/client/status-board/quota-view.js';

const reset = '2026-11-28T14:05:11Z';
const payload = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.580058, reset_time: reset }, { id: 'gemini-5h', window: '5h', remaining_fraction: 0.916985, reset_time: reset }] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.992184, reset_time: reset }, { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: reset }] },
] } } });

test('AGY parses separate pools and projects both quota windows', () => {
  const cards = parseAgyCliUsage(payload, 123);
  assert.deepEqual(cards.map(c => c.id), ['agy-acp:gemini', 'agy-acp:claude']);
  assert.deepEqual(cards.map(c => c.metrics.map(m => m.kind === 'ratio' && [m.remainingPercent, m.usedPercent, m.resetAt])), [[[58, 42, Date.parse(reset)], [91.7, 8.3, Date.parse(reset)]], [[99.2, 0.8, Date.parse(reset)], [100, 0, Date.parse(reset)]]]);
  const rows = buildStatusQuotaRows([], cards, []).rows;
  assert.deepEqual(rows.map(row => [row.name, row.columns.fiveHour?.usedPercent, row.columns.sevenDay?.usedPercent, row.columns.fiveHour?.resetAt]), [['Google · Antigravity · Gemini', 8.3, 42, Date.parse(reset)], ['Google · Antigravity · Claude / GPT', 0, 0.8, Date.parse(reset)]]);
});

test('AGY rejects malformed quota and flags an invalid reset per window', () => {
  assert.throws(() => parseAgyCliUsage('{}'));
  assert.throws(() => parseAgyCliUsage(payload.replace('0.580058', '1.5').replace('0.916985', '-1').replace('0.992184', '2').replace('"remaining_fraction":1,', '"remaining_fraction":-1,')));
  const [gemini] = parseAgyCliUsage(payload.replace(reset, 'invalid'), 123);
  assert.equal(gemini?.metrics.length, 1);
  assert.equal(gemini?.failure, 'schema-mismatch');
});

test('AGY reads never start or wait for a run; concurrent refreshes coalesce and failures retain the sample time', async () => {
  let calls = 0, now = 1, fail = false;
  let resolve!: (value: string) => void;
  const owner = new AbortController();
  const snapshot = createAgyQuotaSnapshot(60_000, { now: () => now, runner: async () => {
    calls++;
    if (fail) throw new Error('failure with private output');
    return new Promise<string>(done => { resolve = done; });
  } });
  assert.deepEqual(snapshot.peek()[0]!.metrics, []);
  assert.equal(calls, 0);
  const pending = snapshot.refresh(owner.signal);
  assert.equal(snapshot.refresh(owner.signal), pending);
  assert.equal(snapshot.refreshing, true);
  assert.equal(snapshot.peek()[0]!.detail, 'agyQuotaUnknown');
  await Promise.resolve();
  assert.equal(calls, 1);
  resolve(payload);
  await pending;
  assert.equal(snapshot.peek()[0]!.checkedAt, 1);
  assert.equal(snapshot.refresh(owner.signal), undefined);
  fail = true; now += 60_001;
  await snapshot.refresh(owner.signal);
  const stale = snapshot.peek()[0]!;
  assert.equal(calls, 2);
  assert.equal(stale.failure, 'network');
  assert.equal(stale.checkedAt, 1);
  assert.equal(stale.metrics[0]!.staleReason, 'refresh-failed');
  assert.equal(stale.readings!.windows[0]!.state, 'stale');
  assert.doesNotMatch(JSON.stringify(stale), /private output/);
  now += 140_000;
  assert.deepEqual(snapshot.peek()[0]!.metrics, []);
});

test('AGY times out a hung command and ignores its later answer', async () => {
  let resolve!: (value: string) => void;
  let commandSignal!: AbortSignal;
  const owner = new AbortController();
  const snapshot = createAgyQuotaSnapshot(60_000, { timeoutMs: 10, runner: (_binary, signal) => {
    commandSignal = signal;
    return new Promise(done => { resolve = done; });
  } });
  await snapshot.refresh(owner.signal);
  assert.equal(commandSignal.aborted, true);
  assert.equal(snapshot.peek()[0]!.failure, 'timeout');
  resolve(payload);
  await Promise.resolve();
  assert.deepEqual(snapshot.peek()[0]!.metrics, []);
});

test('AGY partial output keeps the other pool stale without merging or changing its sample', async () => {
  let now = 1;
  const owner = new AbortController();
  const snapshot = createAgyQuotaSnapshot(60_000, { now: () => now, runner: async () => {
    const reply = JSON.parse(payload);
    if (now !== 1) reply.command.data.groups.pop();
    return JSON.stringify(reply);
  } });
  await snapshot.refresh(owner.signal);
  now += 60_000;
  await snapshot.refresh(owner.signal);
  assert.deepEqual(snapshot.peek().map(card => [card.id, card.state, card.checkedAt, card.failure]), [
    ['agy-acp:gemini', 'ready', now, undefined], ['agy-acp:claude', 'partial', 1, 'not-reported'],
  ]);
});


test('AGY malformed weekly keeps its previous sample while five-hour refreshes independently until reset or retention', async () => {
  for (const expiry of ['reset', 'retention'] as const) {
    const initial = Date.parse('2026-11-27T00:00:00Z');
    let now = initial, degraded = false;
    const deadline = initial + (expiry === 'reset' ? 90_000 : 200_000);
    const owner = new AbortController();
    const snapshot = createAgyQuotaSnapshot(60_000, { now: () => now, runner: async () => {
      const reply = JSON.parse(payload);
      const [weekly, short] = reply.command.data.groups[0].buckets;
      weekly.reset_time = expiry === 'reset' ? new Date(deadline).toISOString() : reset;
      if (degraded) { weekly.remaining_fraction = 'malformed'; short.remaining_fraction = 0.8; }
      return JSON.stringify(reply);
    } });
    await snapshot.refresh(owner.signal);
    now += 60_000; degraded = true;
    await snapshot.refresh(owner.signal);
    const [gemini, claude] = snapshot.peek();
    assert.equal(gemini?.state, 'partial');
    assert.equal(gemini?.failure, 'schema-mismatch');
    assert.deepEqual(gemini?.readings?.failures, [{ metricId: 'gemini-weekly', reason: 'schema-mismatch' }]);
    assert.deepEqual(gemini?.metrics.map(m => [m.window?.id, m.updatedAt, m.stale, m.kind === 'ratio' && m.remainingPercent]), [
      ['fiveHour', now, false, 80], ['weekly', initial, true, 58],
    ]);
    assert.equal(claude?.state, 'ready');
    now = deadline;
    assert.deepEqual(snapshot.peek()[0]?.metrics.map(m => m.window?.id), ['fiveHour']);
    assert.deepEqual(snapshot.peek()[0]?.readings?.windows.map(w => w.id), ['fiveHour']);
  }
});

test('custom probe projects its declared provider and groups, with stable card identities', async () => {
  const snapshot = createAgyQuotaSnapshot(60_000, {
    probe: { provider: 'example-acp', label: 'Example ACP', command: 'example-quota', groups: [{ id: 'shared', name: 'Gemini Models', label: 'Shared' }] },
    now: () => 123,
    async runner(binary) { assert.equal(binary, 'example-quota'); return payload; },
  });
  assert.equal(snapshot.peek()[0]?.provider, 'example-acp');
  await snapshot.refresh(new AbortController().signal);
  const [card] = snapshot.peek();
  assert.equal(card?.id, 'example-acp:shared');
  assert.equal(card?.name, 'Example ACP · Shared');
  assert.equal(card?.metrics.length, 2);
});
