import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { DispatchReceipt } from '../src/dispatch-receipts.js';
import { SourceHealthLedger, type SourceHealthQuery } from '../src/source-health.js';

const HOUR = 3_600_000, SLOT = HOUR / 12;
const auth = new Set(['visible']);
const query: SourceHealthQuery = { scope: 'host-outbound', groupBy: 'source-model', window: '1h' };
function fixture(t: { after(fn: () => void): void }) {
  let now = 1770000000000;
  let losses = 0;
  const dir = mkdtempSync(join(tmpdir(), 'source-health-test-'));
  const path = join(dir, 'health.sqlite');
  let ledger = new SourceHealthLedger(path, () => now, () => { losses++; });
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    path, now: () => now, lost: () => losses, move: (ms: number) => { now += ms; },
    reopen: () => { ledger.close(); ledger = new SourceHealthLedger(path, () => now, () => { losses++; }); },
    write(id: string, phase: DispatchReceipt['phase'], options: Partial<DispatchReceipt> & { source?: string } = {}) {
      const { source = 'visible', ...fields } = options;
      ledger.observe({ version: 1, sessionId: 'fixture-A', route: { provider: 'provider', model: 'wire-model' },
        logicalRequestId: 'one-request', attemptId: id, at: now, phase,
        dispatched: phase === 'dispatch' || phase === 'terminal', ...fields },
      () => ({ sourceId: source, canonicalModelId: 'canonical' }));
    },
    flush() { ledger.flush(); },
    attempts(patch: Record<string, unknown> = {}, visible = auth, aliases = {}) { return ledger.attempts({ sourceId: 'visible', canonicalModelId: 'canonical', window: '1h', ...patch }, visible, aliases); },
    read(overrides?: Partial<SourceHealthQuery>, visible = auth, aliases = {}) { const result = ledger.read({ ...query, ...overrides }, visible, aliases); assert.ok(result.ok); return result; },
  };
}

test('a renamed source combines old and new counts while recent attempts retain their raw route', t => {
  const f = fixture(t);
  const aliases = { historical: 'visible' };
  for (const [id, source, outcome] of [['old', 'historical', 'success'], ['new', 'visible', 'error'], ['private', 'hidden', 'success']] as const) {
    const route = { provider: source, model: 'wire-model' };
    f.write(id, 'dispatch', { source, route, actual: route, evidence: 'transport' });
    f.write(id, 'terminal', { source, route, actual: route, outcome, evidence: 'transport' });
  }
  f.write('pending', 'planned', { source: 'historical' });
  f.flush();
  f.move(SLOT);
  for (const sourceId of ['historical', 'visible']) {
    const result = f.read({ sourceId, window: '24h' }, auth, aliases);
    assert.equal(result.rows.length, 1);
    const row = result.rows[0]!;
    assert.deepEqual([row.sourceId,row.startedCount,row.successCount,row.failureCount], ['visible',2,1,1]);
    assert.equal(row.hourly?.reduce((sum, [started]) => sum + started, 0), 2);
    assert.equal(result.active[0]?.sourceId, 'visible');
    const attempts = f.attempts({sourceId}, auth, aliases);
    assert.ok(attempts.ok);
    assert.deepEqual(attempts.rows.filter(r => r.outcome).map(r => r.prepared?.provider).sort(), ['historical','visible']);
  }
  assert.equal(f.read({ sourceId:'historical' }, new Set(), aliases).rows.length, 0);
});

test('outbound-denominator excludes local refusal and separates active attempts from persisted traffic', t => {
  const f = fixture(t);
  f.write('a', 'planned');
  f.write('b', 'queued', { sessionId: 'fixture-B' });
  f.write('c', 'admitted');
  f.write('d', 'dispatch');
  assert.deepEqual(f.read().active, [{ sourceId: 'visible', canonicalModelId: 'canonical', plannedCount: 1, queuedCount: 1, admittedCount: 1, dispatchedCount: 1, lastDispatchAt: f.now() }]);
  f.write('a', 'terminal', { dispatched: false, outcome: 'error' });
  f.write('b', 'terminal', { dispatched: false, outcome: 'cancelled' });
  f.write('c', 'terminal', { dispatched: false, outcome: 'error' });
  f.write('d', 'firstOutput');
  f.write('d', 'terminal', { outcome: 'error', at: f.now() + 5 });
  f.write('e', 'dispatch');
  f.write('e', 'terminal', { outcome: 'success', at: f.now() + 7 });
  f.write('f', 'dispatch');
  f.write('f', 'terminal', { outcome: 'cancelled' });
  f.flush();
  f.move(SLOT);
  const result = f.read();
  assert.deepEqual(result.active, []);
  const [row] = result.rows;
  assert.ok(row);
  assert.deepEqual([row.startedCount, row.knownOutcomeCount, row.successCount, row.failureCount, row.cancelledCount], [3, 2, 1, 1, 1]);
  assert.equal(row.successRate, 0.5);
  assert.equal(row.ttftSampleCount, 0);
  assert.equal(row.actualAccountUnknownCount, 3);
  assert.equal(row.lowSample, true);
  assert.equal(row.latencyMsP95, undefined);
  assert.equal(f.read({ scope: 'gateway-upstream' }).coverage.state, 'not-observable');
  assert.equal(f.read({ scope: 'host-logical' }).coverage.state, 'not-observable');
});

test('bucket-replay deduplicates after restart, joins out of order, and merges latency distributions', t => {
  const f = fixture(t);
  const start = f.now();
  f.write('pending-across-restart', 'dispatch');
  for (let i = 0; i < 120; i++) {
    const at = start + Math.floor(i / 20) * SLOT;
    const end = at + (i < 90 ? 12 : 60);
    f.move(at - f.now());
    f.write(`${i}`, 'terminal', { at: end, outcome: 'success' });
    f.write(`${i}`, 'dispatch', { at });
    f.write(`${i}`, 'terminal', { at: end, outcome: 'success' });
    f.flush();
  }
  f.move(SLOT);
  f.reopen();
  assert.equal(f.read().rows[0]?.unknownCount, 1);
  f.write('pending-across-restart', 'terminal', { at: start + 12, outcome: 'success' });
  f.write('0', 'dispatch', { at: start });
  f.write('0', 'terminal', { at: start + 12, outcome: 'error' });
  f.flush();
  const [row] = f.read().rows;
  assert.ok(row);
  assert.equal(row.startedCount, 121);
  assert.equal(row.successCount, 121);
  assert.deepEqual([row.latencyMsP50, row.latencyMsP95, row.latencyMsP99], [15, 63, 63]);
  assert.deepEqual(f.read().buckets.map(b => b.complete).slice(-2), [true, false]);
  f.move(8 * 24 * HOUR);
  f.reopen();
  f.write('0', 'dispatch', { at: start });
  f.flush();
  assert.deepEqual(f.read({ window: '7d' }).rows, []);
  const db = new DatabaseSync(f.path, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM attempt').get()?.n, 0); }
  finally { db.close(); }
});

test('24 h rows carry hourly started/success/failure counts aligned with the response buckets', t => {
  const f = fixture(t);
  f.write('ok', 'dispatch');
  f.write('ok', 'terminal', { outcome: 'success', at: f.now() + 5 });
  f.write('bad', 'dispatch');
  f.write('bad', 'terminal', { outcome: 'error', at: f.now() + 5 });
  f.write('other', 'dispatch', { source: 'hidden' });
  f.flush();
  f.move(SLOT);
  const day = f.read({ window: '24h' });
  const [row] = day.rows;
  assert.ok(row && 'hourly' in row && row.hourly);
  assert.equal(row.hourly.length, 24);
  const at = day.buckets.findIndex(bucket => bucket.startedCount > 0);
  assert.deepEqual(row.hourly[at], [2, 1, 1]);
  assert.equal(row.hourly.reduce((sum, cell) => sum + cell[0], 0), 2);
  assert.equal(day.rows.length, 1);
  assert.equal(f.read().rows.some(item => 'hourly' in item), false);
});

test('dashboard-read-only exposes no hidden data and never flushes or opens a session', t => {
  const f = fixture(t);
  f.write('x', 'dispatch');
  f.write('y', 'dispatch', { source: 'hidden' });
  f.write('y', 'terminal', { outcome: 'success' });
  f.move(SLOT);
  const db = new DatabaseSync(f.path, { readOnly: true });
  t.after(() => db.close());
  const dataVersion = () => db.prepare('PRAGMA data_version').get()?.data_version;
  const before = dataVersion(), walBefore = statSync(`${f.path}-wal`).size;
  for (const window of ['1h', '24h', '7d'] as const) {
    const result = f.read({ window });
    assert.ok('pendingReceipts' in result.coverage);
    assert.equal(result.coverage.pendingReceipts, 3);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.active.map(row => row.sourceId), ['visible']);
  }
  assert.equal(dataVersion(), before);
  assert.equal(statSync(`${f.path}-wal`).size, walBefore);
  f.flush();
  assert.deepEqual(f.read({ sourceId: 'hidden' }).rows, []);
  assert.equal(f.read().rows[0]?.inFlightCount, 1);
  assert.equal(f.read().rows[0]?.successRate, undefined);
});

test('pressure exposes collection loss without changing the model receipt call path', t => {
  const f = fixture(t);
  for (let i = 0; i < 4100; i++) f.write(`${i}`, 'dispatch');
  const r = f.read();
  assert.equal(r.activeCoverage, 'partial');
  assert.ok('droppedReceipts' in r.coverage);
  assert.equal(r.coverage.droppedReceipts, 4);
  assert.equal(f.lost(), 1);
  assert.equal(r.coverage.state, 'partial');
});


test('attempt pages freeze membership across late arrivals and expire independently of duplicate receipts', t => {
  const f = fixture(t);
  const initial = f.now();
  f.write('oldest', 'planned');
  f.write('second', 'planned');
  f.move(1);
  f.write('latest', 'planned');
  f.flush();
  const first = f.attempts({ limit: 1 });
  assert.ok(first.ok && first.nextCursor);
  assert.deepEqual(first.rows.map(row => row.attemptId), ['latest']);
  f.write('late', 'terminal', { at: initial, dispatched: false, outcome: 'error' });
  f.write('latest', 'terminal', { dispatched: false, outcome: 'cancelled' });
  f.write('latest', 'terminal', { dispatched: false, outcome: 'error' });
  f.flush();
  const next = f.attempts({ cursor: first.nextCursor });
  assert.ok(next.ok);
  assert.equal(next.asOf, first.asOf);
  assert.deepEqual(next.rows.map(row => row.attemptId), ['second', 'oldest']);
  const current = f.attempts();
  assert.ok(current.ok);
  assert.equal(current.rows.length, 4);
  assert.equal(current.rows[0]?.outcome, 'cancelled');
  assert.deepEqual(f.attempts({ sourceId: 'hidden', cursor: first.nextCursor }), { ok: false, code: 'SOURCE_HEALTH_UNAVAILABLE' });
  assert.deepEqual(f.attempts({ canonicalModelId: 'another', cursor: first.nextCursor }), { ok: false, code: 'SOURCE_HEALTH_STALE_CURSOR' });
  assert.deepEqual(f.attempts({ cursor: first.nextCursor + 'x' }), { ok: false, code: 'SOURCE_HEALTH_STALE_CURSOR' });
  f.move(16 * 60_000);
  assert.deepEqual(f.attempts({ cursor: first.nextCursor }), { ok: false, code: 'SOURCE_HEALTH_STALE_CURSOR' });
  f.reopen();
  const persisted = f.attempts();
  assert.ok(persisted.ok);
  assert.equal(persisted.rows.length, 4);
  f.move(8 * 24 * HOUR);
  f.reopen();
  const expired = f.attempts({ window: '7d' });
  assert.ok(expired.ok);
  assert.deepEqual(expired.rows, []);
});

test('current 5-minute slot is included in rows[] immediately after flush across 1h, 24h, and 7d', t => {
  const f = fixture(t);
  f.write('current-slot-ok', 'dispatch');
  f.write('current-slot-ok', 'terminal', { outcome: 'success', at: f.now() + 25 });
  f.flush();
  for (const window of ['1h', '24h', '7d'] as const) {
    const res = f.read({ window });
    assert.equal(res.rows.length, 1, `expected current 5m slot in ${window}`);
    assert.equal(res.rows[0]?.startedCount, 1);
    assert.equal(res.rows[0]?.successCount, 1);
  }
});
