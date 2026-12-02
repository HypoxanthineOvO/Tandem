/** Private recent-attempt projection for the authenticated source-health drill-down. */
import { renamedProvider, type ProviderIdMap } from './provider-ids.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ATTEMPT_ERROR_CODES, type AttemptErrorCode, type DispatchReceipt } from './dispatch-receipts.js';

export const attemptWindows = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 } as const;
type Window = keyof typeof attemptWindows;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CURSOR_TTL = 15 * 60_000;
const phases = ['planned', 'queued', 'admitted', 'dispatch', 'firstOutput', 'terminal'] as const;

type Route = Pick<DispatchReceipt['route'], 'provider' | 'model' | 'reasoningEffort'>;
export interface AttemptIdentity { sourceId: string; canonicalModelId: string }
export interface SourceHealthAttempt {
  attemptId: string;
  logicalRequestId: string;
  sessionId: string;
  at: number;
  phases: Partial<Record<DispatchReceipt['phase'], number>>;
  configured?: Route;
  prepared?: Route;
  dispatched?: Route;
  actual?: Route;
  outcome?: NonNullable<DispatchReceipt['outcome']>;
  errorCode?: AttemptErrorCode;
}
interface DetailOperation extends AttemptIdentity { receipt: SourceHealthAttempt }
interface AttemptRequest extends AttemptIdentity { window: Window; limit: number; cursor?: string }
interface Cut { at: number; highWater: number; beforeAt: number; beforeId: string }

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const id = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max
  && /^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]*$/.test(value) && !value.includes('//') && !/(?:^|[/.:])(?:sk-[a-zA-Z0-9_-]{12,}|eyJ[a-zA-Z0-9_-]{12,})/.test(value);
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function route(value: unknown): Route | undefined {
  const { provider, model, reasoningEffort } = object(value);
  if (!id(provider, 128) || !id(model, 256)) return undefined;
  return { provider, model, ...(id(reasoningEffort, 64) ? { reasoningEffort } : {}) };
}

/** Copy only validated execution metadata into the private write queue. */
export function projectAttempt(receipt: DispatchReceipt, identity: AttemptIdentity): DetailOperation | undefined {
  const { attemptId, logicalRequestId, sessionId, at, phase } = receipt;
  if (!id(attemptId, 128) || !id(logicalRequestId, 384) || !id(sessionId, 256) || !time(at) || !phases.includes(phase)) return undefined;
  const configured = route(receipt.configured), prepared = route(receipt.route);
  if (!prepared) return undefined;
  const evidence = receipt.evidence === 'transport' || receipt.evidence === 'response';
  const sent = evidence && receipt.dispatched === true && (phase === 'dispatch' || phase === 'firstOutput' || phase === 'terminal');
  const actual = sent ? route(receipt.actual) : undefined;
  const outcome = phase === 'terminal' && ['success', 'error', 'cancelled', 'unknown'].includes(receipt.outcome ?? '') ? receipt.outcome : undefined;
  const errorCode = (outcome === 'error' || outcome === 'cancelled') && receipt.errorCode !== undefined && ATTEMPT_ERROR_CODES.includes(receipt.errorCode)
    ? receipt.errorCode : undefined;
  return { sourceId: identity.sourceId, canonicalModelId: identity.canonicalModelId, receipt: {
    attemptId, logicalRequestId, sessionId, at, phases: { [phase]: at },
    ...(configured && { configured }), prepared, ...(sent && { dispatched: prepared }), ...(actual && { actual }),
    ...(outcome && { outcome }), ...(errorCode && { errorCode }),
  } };
}

function requestOf(value: unknown): AttemptRequest | undefined {
  const { sourceId, canonicalModelId, window, limit = DEFAULT_LIMIT, cursor } = object(value);
  if (typeof sourceId !== 'string' || !sourceId.length || sourceId.length > 256
    || typeof canonicalModelId !== 'string' || !canonicalModelId.length || canonicalModelId.length > 256
    || window !== '1h' && window !== '24h' && window !== '7d' || !time(limit) || limit < 1 || limit > MAX_LIMIT
    || cursor !== undefined && (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 2048)) return undefined;
  return { sourceId, canonicalModelId, window, limit, cursor };
}

/** Store per-attempt metadata on the same transaction schedule as the aggregate. */
export class RecentAttempts {
  private readonly key = randomBytes(32);
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS recent_attempt (
      ordinal INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
      model TEXT NOT NULL, first_at INTEGER NOT NULL, detail TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS recent_attempt_channel ON recent_attempt(source, model, first_at DESC, attempt_id DESC);
    CREATE INDEX IF NOT EXISTS recent_attempt_expiry ON recent_attempt(first_at);`);
  }

  /** Fold a bounded, sanitized phase into its attempt; replay must not move its list position. */
  record(op: DetailOperation, floor: number): void {
    const next = op.receipt;
    if (next.at < floor) return;
    const prior = this.db.prepare('SELECT detail FROM recent_attempt WHERE attempt_id=?').get(next.attemptId)?.detail;
    if (typeof prior !== 'string') {
      this.db.prepare('INSERT INTO recent_attempt(attempt_id,source,model,first_at,detail) VALUES (?,?,?,?,?)')
        .run(next.attemptId, op.sourceId, op.canonicalModelId, next.at, JSON.stringify(next));
      return;
    }
    const row = JSON.parse(prior) as SourceHealthAttempt;
    if (row.sessionId !== next.sessionId || row.logicalRequestId !== next.logicalRequestId) return;
    const phase = phases.find(name => next.phases[name] !== undefined);
    if (!phase) return;
    if (row.phases[phase] !== undefined) return;
    row.phases[phase] = next.at;
    row.configured ??= next.configured;
    row.prepared ??= next.prepared;
    row.dispatched ??= next.dispatched;
    row.actual ??= next.actual;
    row.outcome ??= next.outcome;
    row.errorCode ??= next.errorCode;
    this.db.prepare('UPDATE recent_attempt SET detail=? WHERE attempt_id=?').run(JSON.stringify(row), row.attemptId);
  }

  /** Remove details outside the shared retention period. */
  prune(floor: number): void {
    this.db.prepare('DELETE FROM recent_attempt WHERE first_at<?').run(floor);
  }

  private mac(encoded: string, query: AttemptRequest): Buffer {
    return createHmac('sha256', this.key).update(JSON.stringify([query.sourceId, query.canonicalModelId, query.window, encoded])).digest();
  }

  private cursor(query: AttemptRequest, cut: Cut): string {
    const encoded = Buffer.from(JSON.stringify(cut)).toString('base64url');
    return `${encoded}.${this.mac(encoded, query).toString('base64url')}`;
  }

  private resume(query: AttemptRequest, now: number): Cut | undefined {
    const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(query.cursor ?? '');
    if (!match) return undefined;
    const data = match[1]!, signature = Buffer.from(match[2]!, 'base64url');
    if (signature.length !== 32 || !timingSafeEqual(signature, this.mac(data, query))) return undefined;
    const cut = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as Cut;
    return now - cut.at > CURSOR_TTL || now < cut.at ? undefined : cut;
  }

  /** Stable newest-first pagination, limited by the channel, horizon and insertion watermark. */
  read(
    value: unknown, visible: ReadonlySet<string>, now: number, since: number, lossAt: number | undefined, pending: number, aliases: ProviderIdMap = {},
  ) {
    const parsed = requestOf(value);
    if (!parsed) return { ok: false as const, code: 'SOURCE_HEALTH_INVALID_INPUT' };
    const query = { ...parsed, sourceId: renamedProvider(parsed.sourceId, aliases) };
    if (!visible.has(query.sourceId)) return { ok: false as const, code: 'SOURCE_HEALTH_UNAVAILABLE' };
    const cut = query.cursor ? this.resume(query, now) : { at: now, highWater: Number(this.db.prepare('SELECT coalesce(max(ordinal),0) AS n FROM recent_attempt').get()?.n ?? 0), beforeAt: now + 1, beforeId: '' };
    if (!cut) return { ok: false as const, code: 'SOURCE_HEALTH_STALE_CURSOR' };
    const windowStart = cut.at - attemptWindows[query.window];
    const page = this.db.prepare(`SELECT first_at,attempt_id,detail FROM recent_attempt
      WHERE source IN (SELECT value FROM json_each(?)) AND model=? AND first_at>=? AND (first_at,attempt_id)<(?,?) AND ordinal<=?
      ORDER BY first_at DESC,attempt_id DESC LIMIT ?`).all(JSON.stringify([query.sourceId, ...Object.keys(aliases).filter(id => aliases[id] === query.sourceId)]), query.canonicalModelId, windowStart, cut.beforeAt, cut.beforeId, cut.highWater, query.limit + 1).map(({ first_at, attempt_id, detail }) => {
      if (typeof first_at !== 'number' || typeof attempt_id !== 'string' || typeof detail !== 'string') throw new TypeError('Invalid attempt row');
      return { first_at, attempt_id, detail };
    });
    const selected = page.slice(0, query.limit), last = selected.at(-1);
    const nextCursor = page.length > query.limit && last && this.cursor(query, { ...cut, beforeAt: last.first_at, beforeId: last.attempt_id });
    return { ok: true as const, asOf: cut.at, windowStart, windowEnd: cut.at, rows: selected.map(row => JSON.parse(row.detail) as SourceHealthAttempt),
      coverage: windowStart < since || (lossAt !== undefined && lossAt >= windowStart) ? 'partial' as const : pending > 0 ? 'lagging' as const : 'observed' as const,
      ...(nextCursor && { nextCursor }) };
  }
}
