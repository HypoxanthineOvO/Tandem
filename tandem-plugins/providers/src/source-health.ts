/** Host-only outbound receipts and read-only source-health projections. */
import { renamedProvider, type ProviderIdMap } from './provider-ids.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DispatchReceipt } from './dispatch-receipts.js';
import { projectAttempt, RecentAttempts } from './source-health-attempts.js';

const SLOT = 300_000, HOUR = 12 * SLOT, DAY = 24 * HOUR, KEEP = 7 * DAY;
const SCHEMA_VERSION = 2;
const PAGE = 50, QUEUE_LIMIT = 4096, BATCH = 64;
const align = (at: number, width: number) => Math.floor(at / width) * width;
const widths = { '1h': HOUR, '24h': DAY, '7d': KEEP } as const;
const outcomes = ['pending', 'success', 'failure', 'cancelled', 'unknown'] as const;
type Outcome = typeof outcomes[number];
type Identity = { sourceId: string; canonicalModelId: string };
type Phase = 'planned' | 'queued' | 'admitted' | 'dispatched';
const phases = { planned: 0, queued: 1, admitted: 2, dispatched: 3 } as const;
type Active = Identity & { phase: Phase; sessionId: string; lastDispatchAt?: number };
type Detail = NonNullable<ReturnType<typeof projectAttempt>>;
type Operation = { attemptId: string; at: number; phase: 'dispatch' | 'terminal'; identity?: Identity; outcome: Outcome; detail?: Detail }
  | { phase: 'detail'; detail: Detail };
interface Attempt {
  started: number | null; terminal: number | null; outcome: Outcome | null;
  source: string | null; model: string | null; epoch: string | null;
}
interface Bucket {
  slot: number; source: string; model: string; outcome: Outcome; epoch: string; bin: number; count: number;
}

/** Read intervals use UTC milliseconds; unsupported strata never borrow Host counts. */
export interface SourceHealthQuery {
  scope: 'host-outbound' | 'host-logical' | 'gateway-upstream';
  groupBy: 'source' | 'source-model' | 'account';
  window: keyof typeof widths;
  sourceId?: string;
  canonicalModelId?: string;
  accountId?: string;
  cursor?: string;
}

function parseQuery(value: unknown): SourceHealthQuery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { scope, groupBy, window, sourceId, canonicalModelId, accountId, cursor } = value as Record<string, unknown>;
  if (scope !== 'host-outbound' && scope !== 'host-logical' && scope !== 'gateway-upstream') return undefined;
  if (groupBy !== 'source' && groupBy !== 'source-model' && groupBy !== 'account') return undefined;
  if (window !== '1h' && window !== '24h' && window !== '7d') return undefined;
  const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256;
  if (sourceId !== undefined && !str(sourceId) || canonicalModelId !== undefined && !str(canonicalModelId)
    || accountId !== undefined && !str(accountId) || cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 2048)) return undefined;
  return { scope, groupBy, window, sourceId, canonicalModelId, accountId, cursor };
}

function latencyBin(ms: number): number {
  return Math.min(53, Math.ceil(Math.log2(ms + 1)));
}
class Totals {
  readonly histogram = new Map<number, number>();
  readonly outcome = { pending: 0, success: 0, failure: 0, cancelled: 0, unknown: 0 };
  add(row: Bucket, epoch: string): void {
    const status = row.outcome === 'pending' && row.epoch !== epoch ? 'unknown' : row.outcome;
    this.outcome[status] += row.count;
    if (row.bin >= 0) this.histogram.set(row.bin, (this.histogram.get(row.bin) ?? 0) + row.count);
  }
  view() {
    const { pending: inFlightCount, success: successCount, failure: failureCount, cancelled: cancelledCount, unknown: unknownCount } = this.outcome;
    const knownOutcomeCount = successCount + failureCount;
    const startedCount = knownOutcomeCount + cancelledCount + unknownCount + inFlightCount;
    const histogram = [...this.histogram].sort(([a], [b]) => a - b);
    const latencySampleCount = histogram.reduce((total, [, count]) => total + count, 0);
    const percentile = (p: number) => {
      let rank = Math.ceil(latencySampleCount * p);
      for (const [bin, count] of histogram) {
        rank -= count;
        if (rank <= 0) return { upperMs: 2 ** bin - 1, lowerMs: bin === 0 ? 0 : 2 ** (bin - 1) };
      }
      return undefined;
    };
    const p50 = percentile(0.50), p95 = latencySampleCount >= 20 ? percentile(0.95) : undefined;
    const p99 = latencySampleCount >= 100 ? percentile(0.99) : undefined;
    return { startedCount, successCount, failureCount, cancelledCount, inFlightCount, unknownCount, knownOutcomeCount,
      actualAccountUnknownCount: startedCount, lowSample: knownOutcomeCount > 0 && knownOutcomeCount < 20,
      ...(knownOutcomeCount > 0 ? { successRate: successCount / knownOutcomeCount } : {}), latencySampleCount, ttftSampleCount: 0,
      ...(p50 && { latencyMsP50: p50.upperMs }), ...(p95 && { latencyMsP95: p95.upperMs }), ...(p99 && { latencyMsP99: p99.upperMs }),
      latencyBounds: { p50, p95, p99 } };
  }
}

/** Single writer for a private, disposable seven-day projection. */
export class SourceHealthLedger {
  private readonly db: DatabaseSync;
  private readonly recent: RecentAttempts;
  private readonly epoch = randomUUID();
  private readonly since: number;
  private readonly queue: Operation[] = [];
  private readonly active = new Map<string, Active>();
  private readonly ended = new Map<string, true>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly pruneTimer: ReturnType<typeof setInterval>;
  private lossAt: number | undefined;
  private activePartial = false;
  private dropped = 0;
  private savedAt: number | undefined;

  constructor(path: string, private readonly now: () => number, private readonly report: () => void, since = now()) {
    this.since = since;
    this.db = new DatabaseSync(path);
    try {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      if (version > SCHEMA_VERSION) throw new Error('Unsupported source health schema');
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS attempt (id TEXT PRIMARY KEY, started INTEGER, terminal INTEGER, outcome TEXT, source TEXT, model TEXT, epoch TEXT) STRICT;
        CREATE INDEX IF NOT EXISTS attempt_expiry ON attempt (coalesce(started, terminal));
        CREATE TABLE IF NOT EXISTS bucket (slot INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, outcome TEXT NOT NULL, epoch TEXT NOT NULL, bin INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(slot, source, model, outcome, epoch, bin)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS bucket_rows ON bucket (source, model, slot);
        `);
      this.recent = new RecentAttempts(this.db);
      if (version < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      this.prune();
    } catch (error) { this.db.close(); throw error; }
    this.pruneTimer = setInterval(() => { try { this.prune(); } catch { this.lose(); } }, SLOT);
    this.pruneTimer.unref();
  }

  /** Record only native VSP request-execution phases; this does no disk I/O. */
  observe(receipt: DispatchReceipt, identify: () => Identity | undefined): void {
    if (receipt.version !== 1 || !Number.isSafeInteger(receipt.at) || receipt.at < 0 || typeof receipt.attemptId !== 'string') return;
    const id = receipt.attemptId, prior = this.active.get(id);
    const identity = prior ?? identify();
    const detail = identity && projectAttempt(receipt, identity);
    if (receipt.phase === 'terminal') {
      this.active.delete(id);
      this.ended.set(id, true);
      if (this.ended.size > QUEUE_LIMIT) { const oldest = this.ended.keys().next(); if (!oldest.done) this.ended.delete(oldest.value); }
      if (receipt.dispatched === true) {
        const outcome = receipt.outcome === 'error' ? 'failure' : receipt.outcome === 'success' || receipt.outcome === 'cancelled' ? receipt.outcome : 'unknown';
        this.enqueue({ attemptId: id, phase: 'terminal', at: receipt.at, outcome, detail });
      } else if (detail) this.enqueue({ phase: 'detail', detail });
      return;
    }
    if (receipt.phase === 'firstOutput') {
      if (detail) this.enqueue({ phase: 'detail', detail });
      return;
    }
    const phase = receipt.phase === 'dispatch' ? 'dispatched' : receipt.phase;
    if (!(phase in phases)) return;
    if (!identity) { if (phase === 'dispatched') this.lose(); else this.activePartial = true; return; }
    if (!this.ended.has(id) && (!prior || phases[prior.phase] < phases[phase])) {
      if (!prior && this.active.size >= QUEUE_LIMIT) this.activePartial = true;
      else this.active.set(id, { sourceId: identity.sourceId, canonicalModelId: identity.canonicalModelId, sessionId: receipt.sessionId,
        phase, ...(phase === 'dispatched' && { lastDispatchAt: receipt.at }) });
    }
    if (phase === 'dispatched') this.enqueue({ attemptId: id, at: receipt.at, phase: 'dispatch', identity, outcome: 'pending', detail });
    else if (detail) this.enqueue({ phase: 'detail', detail });
  }

  /** A disposed Session no longer contributes live activity. */
  disposeSession(sessionId: string): void {
    for (const [id, attempt] of this.active) if (attempt.sessionId === sessionId) this.active.delete(id);
  }

  /** Mailbox overflow may omit terminal or disposal notifications, so the active roster is no longer complete. */
  markIngressLoss(receipts: number): void {
    this.activePartial = true;
    this.active.clear();
    if (receipts) this.lose(receipts);
  }

  private lose(count = 1): void {
    if (this.lossAt === undefined || this.now() - this.lossAt > SLOT) this.report();
    this.lossAt = this.now(); this.dropped += count;
  }

  private enqueue(op: Operation): void {
    if (this.queue.length >= QUEUE_LIMIT) { this.lose(); return; }
    this.queue.push(op);
    if (this.timer === undefined) this.schedule();
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
      if (this.queue.length) this.schedule();
    }, 10);
    this.timer.unref();
  }

  /** Commit one bounded group; the observer and read operation never flush. */
  flush(): void {
    const ops = this.queue.splice(0, BATCH);
    if (!ops.length) return;
    try {
      this.transaction(() => { for (const op of ops) this.apply(op); });
      this.savedAt = this.now();
    } catch { this.lose(ops.length); }
  }

  private transaction(operation: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try { operation(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private apply(op: Operation): void {
    const floor = this.now() - KEEP;
    if (op.detail) this.recent.record(op.detail, floor);
    if (op.phase === 'detail' || op.at < floor) return;
    const row = this.db.prepare('SELECT started, terminal, outcome, source, model, epoch FROM attempt WHERE id=?').get(op.attemptId) as Attempt | undefined;
    if (op.phase === 'dispatch') {
      if (row?.started != null || !op.identity) return;
      const { sourceId, canonicalModelId } = op.identity;
      const result = row?.outcome ?? 'pending', terminal = row?.terminal ?? null;
      this.db.prepare(`INSERT INTO attempt VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET started=excluded.started, source=excluded.source, model=excluded.model, epoch=excluded.epoch`).run(op.attemptId, op.at, terminal, row?.outcome ?? null, sourceId, canonicalModelId, this.epoch);
      this.adjust(op.at, sourceId, canonicalModelId, result, this.epoch, terminal, 1);
    } else {
      if (row?.terminal != null) return;
      this.db.prepare(`INSERT INTO attempt(id,terminal,outcome) VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET terminal=excluded.terminal, outcome=excluded.outcome`).run(op.attemptId, op.at, op.outcome);
      if (row?.started == null || row.source === null || row.model === null || row.epoch === null) return;
      this.adjust(row.started, row.source, row.model, 'pending', row.epoch, null, -1);
      this.adjust(row.started, row.source, row.model, op.outcome, row.epoch, op.at, 1);
    }
  }

  private adjust(started: number, source: string, model: string, outcome: Outcome, epoch: string, terminal: number | null, count: number): void {
    const slot = align(started, SLOT), group = outcome === 'pending' ? epoch : '';
    const bin = terminal === null || terminal < started ? -1 : latencyBin(terminal - started);
    this.db.prepare(`INSERT INTO bucket VALUES (?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET count=count+excluded.count`).run(slot, source, model, outcome, group, bin, count);
    if (count < 0) this.db.prepare('DELETE FROM bucket WHERE slot=? AND source=? AND model=? AND outcome=? AND epoch=? AND bin=? AND count=0').run(slot, source, model, outcome, group, bin);
  }

  private prune(): void {
    const floor = align(this.now(), SLOT) - KEEP;
    this.transaction(() => {
      this.db.prepare('DELETE FROM attempt WHERE coalesce(started, terminal) < ?').run(floor);
      this.db.prepare('DELETE FROM bucket WHERE slot < ?').run(floor);
      this.recent.prune(this.now() - KEEP);
    });
  }

  /** Return committed telemetry only; read does not wake sessions, flush or call a provider. */
  read(value: unknown, visible: ReadonlySet<string>, aliases: ProviderIdMap = {}) {
    const query = parseQuery(value);
    if (!query) return { ok: false as const, code: 'SOURCE_HEALTH_INVALID_INPUT' };
    const asOf = this.now(), windowEnd = align(asOf, SLOT) + SLOT, windowStart = windowEnd - widths[query.window];
    const base = { ok: true as const, asOf, windowStart, windowEnd, scope: query.scope, groupBy: query.groupBy };
    const activeCoverage = this.activePartial ? 'partial' as const : 'observed' as const;
    if (query.scope !== 'host-outbound' || query.groupBy === 'account' || query.accountId !== undefined) {
      return { ...base, coverage: { state: 'not-observable' as const }, rows: [], buckets: [], active: [], activeCoverage };
    }
    const target = query.sourceId === undefined ? undefined : renamedProvider(query.sourceId, aliases);
    const selected = new Set([...visible].filter(source => target === undefined || target === source));
    const sources = JSON.stringify([...selected, ...Object.keys(aliases).filter(source => selected.has(renamedProvider(source, aliases)))]);
    const model = query.canonicalModelId ?? null;
    const todayStart = align(asOf, HOUR) - 23 * HOUR;
    const readStart = Math.min(windowStart, todayStart);
    const where = 'slot BETWEEN ? AND ? AND source IN (SELECT value FROM json_each(?)) AND (? IS NULL OR model=?)';
    // Project only matching stored buckets. Raw attempts and durable receipts retain the address they used.
    const cte = `WITH canonical AS (SELECT slot, coalesce(rename.value, b.source) AS source,
      model, outcome, epoch, bin, count FROM (SELECT * FROM bucket WHERE ${where}) b
      LEFT JOIN json_each(?) rename ON rename.key=b.source)`;
    const params = [readStart, align(asOf, SLOT), sources, model, model, JSON.stringify(aliases)] as const;
    const allowedRows = this.db.prepare(`${cte} SELECT source, ${query.groupBy === 'source' ? "''" : 'model'} AS model FROM canonical
      WHERE slot>=? AND slot<? GROUP BY source, ${query.groupBy === 'source' ? 'source' : 'model'} ORDER BY source, model`).iterate(...params, windowStart, windowEnd);
    const key = (source: string, model: string): string => JSON.stringify([source, model]);
    let pageStart: string | undefined;
    if (query.cursor) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
        if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== windowEnd || typeof parsed[1] !== 'string') return { ok: false as const, code: 'SOURCE_HEALTH_STALE_CURSOR' };
        pageStart = parsed[1];
      } catch { return { ok: false as const, code: 'SOURCE_HEALTH_INVALID_INPUT' }; }
    }
    const totals = new Map<string, { sourceId: string; canonicalModelId?: string; totals: Totals }>();
    let nextCursor: string | undefined;
    for (const row of allowedRows as Iterable<{ source: string; model: string }>) {
      const id = key(row.source, row.model);
      if (pageStart !== undefined) { if (id === pageStart) pageStart = undefined; continue; }
      if (totals.size === PAGE) { nextCursor = Buffer.from(JSON.stringify([windowEnd, [...totals.keys()].at(-1)])).toString('base64url'); break; }
      totals.set(id, { sourceId: row.source, ...(query.groupBy !== 'source' && { canonicalModelId: row.model }), totals: new Totals() });
    }
    if (pageStart !== undefined) return { ok: false as const, code: 'SOURCE_HEALTH_STALE_CURSOR' };
    const hours = Array.from({ length: 24 }, () => new Totals());
    // 24 h reads also carry each row's hourly [started, success, failure] counts, aligned with `buckets`.
    const hourly = query.window === '24h' ? new Map<string, Array<[number, number, number]>>() : undefined;
    for (const row of this.db.prepare(`${cte} SELECT * FROM canonical`).iterate(...params) as Iterable<Bucket>) {
      const rowKey = key(row.source, query.groupBy === 'source' ? '' : row.model);
      if (row.slot >= windowStart && row.slot < windowEnd) totals.get(rowKey)?.totals.add(row, this.epoch);
      if (row.slot >= todayStart) {
        const index = Math.floor((row.slot - todayStart) / HOUR);
        hours[index]?.add(row, this.epoch);
        if (hourly && totals.has(rowKey) && index >= 0 && index < 24) {
          let cells = hourly.get(rowKey);
          if (!cells) { cells = Array.from({ length: 24 }, (): [number, number, number] => [0, 0, 0]); hourly.set(rowKey, cells); }
          const cell = cells[index]!;
          cell[0] += row.count;
          if (row.outcome === 'success') cell[1] += row.count;
          else if (row.outcome === 'failure') cell[2] += row.count;
        }
      }
    }
    const active = new Map<string, Identity & { plannedCount: number; queuedCount: number; admittedCount: number; dispatchedCount: number; lastDispatchAt?: number }>();
    for (const attempt of this.active.values()) {
      const sourceId = renamedProvider(attempt.sourceId, aliases);
      if (!selected.has(sourceId) || model !== null && model !== attempt.canonicalModelId) continue;
      const id = key(sourceId, attempt.canonicalModelId);
      const row = active.get(id) ?? { sourceId, canonicalModelId: attempt.canonicalModelId, plannedCount: 0, queuedCount: 0, admittedCount: 0, dispatchedCount: 0 };
      row[`${attempt.phase}Count`]++;
      if (attempt.lastDispatchAt !== undefined) row.lastDispatchAt = Math.max(row.lastDispatchAt ?? 0, attempt.lastDispatchAt);
      active.set(id, row);
    }
    const partial = windowStart < this.since || this.lossAt !== undefined && this.lossAt >= windowStart;
    const coverage = { state: partial ? 'partial' as const : this.queue.length ? 'lagging' as const : 'observed' as const,
      observedSince: this.since, savedAt: this.savedAt, droppedReceipts: this.dropped, pendingReceipts: this.queue.length,
      account: 'not-observable' as const, ttft: 'not-observable' as const };
    return { ...base, coverage, rows: [...totals.entries()].map(([rowKey, { totals, ...ids }]) => ({ ...ids, ...totals.view(), bucketStart: windowStart, bucketEnd: windowEnd, complete: !partial,
        ...(hourly && { hourly: hourly.get(rowKey) ?? Array.from({ length: 24 }, (): [number, number, number] => [0, 0, 0]) }) })),
      buckets: hours.map((totals, i) => ({ ...totals.view(), bucketStart: todayStart + i * HOUR, bucketEnd: todayStart + (i + 1) * HOUR, complete: i !== 23 })),
      ...(nextCursor && { nextCursor }), active: [...active.values()].slice(0, PAGE * 5), activeCoverage: active.size > PAGE * 5 ? 'partial' as const : activeCoverage };
  }

  /** Read committed recent attempts without writing, loading sessions or querying providers. */
  attempts(payload: unknown, visible: ReadonlySet<string>, aliases: ProviderIdMap = {}) {
    return this.recent.read(payload, visible, this.now(), this.since, this.lossAt, this.queue.length, aliases);
  }

  /** Stop scheduled writes and commit remaining receipts before releasing the database. */
  close(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    clearInterval(this.pruneTimer);
    while (this.queue.length) this.flush();
    this.db.close();
  }
}
