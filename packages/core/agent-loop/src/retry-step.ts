/** Classify model-only failures and validate closed-turn retry tickets against the current Session log. */
import type { RetryStepTicket } from '@deepseek-ai/dsh-agent'
import { LlmError, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent, type SessionEventMap } from '@deepseek-ai/dsh-session'

export type RetryCheckpoint = SessionEventMap['retry/checkpoint']

/** The stream settled without committing a model message; tool dispatch has not begun. */
export class RetryableStepFailure extends Error {
  constructor(readonly failure: LlmFailure, readonly cursor: Omit<RetryCheckpoint,
    'retryId' | 'originalTurn' | 'originalStep' | 'inputMessageIds' | 'expectedRevision' | 'lastCommittedSeq'>) {
    super(failure.message)
  }
}

/** A preparation failure before any model input or request was dispatched. */
export class BeforeDispatchFailure extends Error {
  constructor(readonly failure: LlmFailure, readonly provider: string, readonly managed = false) {
    super(failure.message)
  }
}

const transientCodes = new Set(['TRANSPORT', 'TIMEOUT', 'SERVER', 'RATE_LIMIT', 'EMPTY_RESPONSE', 'SERVICE_UNAVAILABLE', 'STREAM_CLOSED'])
const transportCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET'])
const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

export function transientRequestFailure(failure: LlmFailure): boolean {
  return transientCodes.has(failure.code)
}

export function middlewareRequestFailure(error: unknown): LlmFailure | undefined {
  if (error instanceof LlmError) return transientRequestFailure(error.failure) ? error.failure : undefined
  // Native fetch wraps its system error in a TypeError. A TypeError alone is not a transport failure.
  const candidates = error instanceof TypeError ? [error, error.cause] : [error]
  for (const candidate of candidates) {
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string') {
      if (transportCodes.has(candidate.code)) return { code: 'TRANSPORT', message: 'Model request transport failed' }
      if (timeoutCodes.has(candidate.code)) return { code: 'TIMEOUT', message: 'Model request timed out' }
    }
  }
}

export function hasUnresolvedWork(session: Session): boolean {
  const questions = new Set<string>()
  const unresolved = new Set<string>()
  for (const event of session.snapshotEvents()) {
    const type: string = event.type
    if (type === 'user-question/batch') {
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || !('callId' in data) || typeof data.callId !== 'string'
        || !('status' in data) || typeof data.status !== 'string') return true
      if (['answered', 'skipped', 'cancelled'].includes(data.status)) questions.delete(data.callId)
      else questions.add(data.callId)
    }
    if (event.type === 'tool/call' && !event.data.notDispatched) unresolved.add(event.data.callId)
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const id = event.data.message.toolCallId
    if (event.data.recovery?.outcome === 'unknown' || event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN') unresolved.add(id)
    else unresolved.delete(id)
  }
  return unresolved.size !== 0 || questions.size !== 0
}

const invalidatingEvents = new Set([
  'turn/start', 'turn/end', 'agent/inbox/spliced', 'retry/claimed', 'retry/revoked', 'model/selection', 'working-directory/change',
  'request/header', 'permission/preset', 'user-question/batch', 'workspace/changes',
])

/** Resuming a reader, queueing input, or receiving non-model audit records does not consume a ticket. */
export function currentRetryCheckpoint(session: Session): SessionEvent<'retry/checkpoint'> | undefined {
  for (let cursor = session.seq - 1; cursor >= session.inheritedEventCount; cursor--) {
    const event = session.eventAt(SessionSeq(cursor))
    if (event === undefined) return
    if (event.type === 'retry/checkpoint') return event
    if (invalidatingEvents.has(event.type) || event.surfaceOp !== undefined) return
  }
}

export function retryClaim(session: Session, ticket: RetryStepTicket): SessionEvent<'retry/claimed'> | undefined {
  for (let cursor = session.seq - 1; cursor >= session.inheritedEventCount; cursor--) {
    const event = session.eventAt(SessionSeq(cursor))
    if (event?.type === 'retry/claimed' && event.data.requestId === ticket.requestId) return event
  }
}

/** Detect a conflicting change while the ticket's durable write was pending. */
export function retryPrefixUnchanged(session: Session, afterSeq: SessionSeq): boolean {
  for (let seq = afterSeq + 1; seq < session.seq; seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event && (event.surfaceOp !== undefined || invalidatingEvents.has(event.type))) return false
  }
  return true
}

// Protocol latency cap: the RPC never waits for an unrelated Agent activity.
const RETRY_SETTLE_TIMEOUT_MS = 5_000

/**
 * Wait only for the captured driver. Neither timeout nor cancellation cancels the driver's flush.
 * @param activity - Completion of the driver that wrote the checkpoint.
 * @param owner - Cancellation of that driver.
 * @param caller - RPC cancellation, or absent for direct Agent calls.
 * @returns Whether the driver finished within the wait budget and before cancellation.
 */
export async function waitForRetrySettlement(activity: Promise<void>, owner: AbortSignal, caller?: AbortSignal): Promise<boolean> {
  const signal = caller === undefined ? owner : AbortSignal.any([owner, caller])
  if (signal.aborted) return false
  const deadline = performance.now() + RETRY_SETTLE_TIMEOUT_MS
  const expired = Promise.withResolvers<false>()
  const stop = () => expired.resolve(false)
  const timer = setTimeout(stop, RETRY_SETTLE_TIMEOUT_MS)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([activity.then(() => performance.now() < deadline), expired.promise])
  } finally {
    signal.removeEventListener('abort', stop)
    clearTimeout(timer)
  }
}
