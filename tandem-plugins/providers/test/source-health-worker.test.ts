import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { DispatchReceipt } from '../src/dispatch-receipts.js';
import { SourceHealthWorkerClient, UNAVAILABLE } from '../src/source-health-worker-client.js';

const visible = ['fixture-source'];
const identity = { sourceId: visible[0]!, canonicalModelId: 'canonical' };
const query = { scope: 'host-outbound', groupBy: 'source-model', window: '1h' };
function receipt(id: string, phase: DispatchReceipt['phase'], at: number): DispatchReceipt {
  return { version: 1, sessionId: 'fixture-session', logicalRequestId: 'fixture-logical',
    attemptId: id, route: { provider: 'fixture-provider', model: 'wire' }, at, phase,
    dispatched: phase === 'dispatch' || phase === 'terminal', ...(phase === 'terminal' && { outcome: 'success' }) };
}

async function withDb(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-health-worker-'));
  try { await run(join(dir, 'ledger.sqlite')); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('ordered worker reads see active state and graceful close drains the same SQLite projection', async () => {
  await withDb(async path => {
    const faults: string[] = [];
    const worker = new SourceHealthWorkerClient(path, event => faults.push(event));
    const at = Math.floor(Date.now() / 300_000) * 300_000 - 2_000;
    try {
      worker.observe(receipt('one', 'dispatch', at), identity);
      const active = await worker.read('read', query, visible);
      assert.ok(active.ok && 'active' in active);
      assert.equal(active.active[0]?.dispatchedCount, 1);
      worker.observe(receipt('one', 'terminal', at + 500), identity);
      worker.observe(receipt('one', 'dispatch', at), identity);
      worker.disposeSession('fixture-session');
      await worker.close();
      assert.deepEqual(await worker.read('read', query, visible), UNAVAILABLE);
    } finally { await worker.close(); }

    const next = new SourceHealthWorkerClient(path, event => faults.push(event));
    try {
      const result = await next.read('read', query, visible);
      assert.ok(result.ok && 'active' in result);
      assert.deepEqual(result.active, []);
      const row = result.rows[0];
      assert.ok(row);
      assert.deepEqual([row.startedCount, row.successCount, row.latencyMsP50], [1, 1, 511]);
      const hidden = await next.read('read', query, []);
      assert.ok(hidden.ok && 'active' in hidden);
      assert.deepEqual(hidden.rows, []);
      const attempts = await next.read('attempts', { window: '1h', sourceId: identity.sourceId, canonicalModelId: identity.canonicalModelId }, visible);
      assert.ok(attempts.ok && 'rows' in attempts);
      assert.equal(attempts.rows.length, 1);
    } finally { await next.close(); }
    assert.deepEqual(faults, []);
  });
});

test('mailbox overflow reports every dropped receipt and marks active state partial', async () => {
  await withDb(async path => {
    const faults: string[] = [];
    const worker = new SourceHealthWorkerClient(path, event => faults.push(event));
    try {
      for (let i = 0; i < 4100; i++) worker.observe(receipt(`pressure-${i}`, 'planned', Date.now()), undefined);
      const result = await worker.read('read', query, visible);
      assert.ok(result.ok && 'active' in result && 'droppedReceipts' in result.coverage);
      assert.equal(result.activeCoverage, 'partial');
      assert.equal(result.coverage.droppedReceipts, 4);
      assert.deepEqual(faults, ['lost-receipts']);
    } finally { await worker.close(); }
  });
});

test('unsupported database reports unavailable without publishing old or partial rows', async () => {
  await withDb(async path => {
    const db = new DatabaseSync(path);
    try { db.exec('PRAGMA user_version=999'); } finally { db.close(); }
    const faults: string[] = [];
    const worker = new SourceHealthWorkerClient(path, event => faults.push(event));
    try { assert.deepEqual(await worker.read('read', query, visible), UNAVAILABLE); }
    finally { await worker.close(); }
    assert.deepEqual(faults, ['unavailable']);
  });
});
