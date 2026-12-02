/**
 * On-demand detail of one stopped model request: the redacted provider error text from the
 * Session's own attempt or turn record, its HTTP status and cause, and whether the Session later
 * completed a turn or a request. Route records shared with a parent carry only the category; this
 * read answers from the failing Session itself.
 */
import { failureCause, failureStatus, redactRouteText, type FailureCause } from './route-events-contract.js';
import type { VisibilityQuery } from './route-visibility.js';

export interface FailureDetailRequest { sessionId: string; turn: number; step: number }
export interface FailureDetail { message?: string; status?: number; cause?: FailureCause; recovered: boolean }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** @param value - RPC payload. @returns the validated request. @throws on any other field or value. */
export function parseFailureDetailRequest(value: unknown): FailureDetailRequest {
  const data = object(value);
  if (Object.keys(data).some(key => !['sessionId', 'turn', 'step'].includes(key)) || typeof data.sessionId !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(data.sessionId) || !count(data.turn) || !count(data.step)) throw new Error('failureDetailInvalidInput');
  return { sessionId: data.sessionId, turn: data.turn, step: data.step };
}

/**
 * @param events - the Session's own events in log order. @param turn - failing turn. @param step - failing step.
 * @returns the failure text found for that step (attempt finish, else the turn's error end) and the recovery fact.
 */
export function foldFailureDetail(events: readonly { type: string; data?: unknown }[], turn: number, step: number): FailureDetail {
  let message: string | undefined, failedAt = -1, recovered = false;
  events.forEach((event, index) => {
    const data = object(event.data);
    if (event.type === 'assistant/attempt' && data.turn === turn && data.step === step && Array.isArray(data.stream)) {
      for (const record of data.stream) {
        const reason = object(object(object(record).chunk).reason);
        const text = object(reason.failure).message;
        if (reason.kind === 'error' && typeof text === 'string') { message = text; failedAt = index; }
      }
    } else if (event.type === 'turn/end' && data.turn === turn) {
      const reason = object(data.reason), text = object(reason.error).message;
      if (reason.kind === 'error' && typeof text === 'string') { message ??= text; failedAt = Math.max(failedAt, index); }
    }
    if (failedAt >= 0 && index > failedAt) {
      if (event.type === 'turn/end' && object(data.reason).kind === 'completed') recovered = true;
      if (event.type === 'plugin:vsp/request-execution' && data.phase === 'terminal' && data.outcome === 'success') recovered = true;
    }
  });
  if (message === undefined) return { recovered };
  const redacted = redactRouteText(message, 4096), status = failureStatus(redacted), cause = failureCause(redacted, status);
  return { message: redacted, ...(status === undefined ? {} : { status }), ...(cause ? { cause } : {}), recovered };
}

/** @param query - Session reader. @returns the RPC handler. */
export function createFailureDetailReader(query: VisibilityQuery) {
  return async (input: unknown, signal?: AbortSignal): Promise<FailureDetail> => {
    const { sessionId, turn, step } = parseFailureDetailRequest(input);
    const observed = await query.observeSession(sessionId, { projectionMode: 'none', signal });
    try { return foldFailureDetail(observed.events.slice(observed.inheritedEventCount ?? 0), turn, step); }
    finally { observed[Symbol.dispose](); }
  };
}
