/** Independent Session snapshots and passive event subscriptions. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  DEFAULT_MAX_MESSAGES, paginate, pageRecords, entryFor, addressId,
  validateHistoryWindow, validateAddress, rejectNotFound,
} from '../history.ts'
import { EventListener, ProjectionListener } from './listener.ts'
import { SessionAssistantStreamsListener } from './assistant-stream.ts'
import type {
  SessionEventFrame, SessionEventsPage, SessionPageRequest,
  SessionObserveEventRequest, SessionProjectionsRequest, SessionProjectionFrame,
  SessionAddress, SessionProjectionBaseline, SessionProjectionValues, SessionProjectionsValue, SessionWaitOutput, SessionHistoryRecord,
} from '../types.ts'


/** Session snapshots do not share lifetime with passive subscriptions. */
export class HistoryController {

  /** Reconnect state for this controller's assistant subscriptions. */
  readonly streamsListener: SessionAssistantStreamsListener
  private readonly liveHistoryIdentities = new WeakMap<Session, string>()

  /** @param ctx - Host context carrying Session reads and projections. */
  constructor(private readonly ctx: Context) {
    this.streamsListener = new SessionAssistantStreamsListener(this.ctx)
  }

  /**
   * Read a passive page of Session events at an exact cut.
   * @param request - Session identity and optional cut and page window.
   * @param signal - read cancellation.
   * @returns a page at the supplied cut, or the observed log end when omitted.
   */
  async events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const spec = resolveHistoryRequest(request)
    const bounded = await this.boundedHistory(spec, signal)
    if (bounded !== undefined) return bounded.page
    try {
      return await this.usingObservation({ sessionId: addressId(request.address), projection: request.address.kind === 'subagent' }, signal, (observation) => {
        validateObservationAddress(request.address, observation)
        return this.observedHistory(observation, spec)
      })
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    }
  }

  /** Read a verified cold history window without opening an Agent or materializing the full log.
   * @param request - caller address and optional window and previous prefix.
   * @param signal - read cancellation.
   * @returns Indexed history and the exact projection view when available.
   */
  async boundedHistory(request: SessionPageRequest, signal: AbortSignal): Promise<{
    header: SessionObservation['header']
    page: SessionEventsPage
    projections?: SessionProjectionBaseline
  } | undefined> {
    if (request.historyWindow === undefined) return undefined
    const id = addressId(request.address)
    if (request.historyCursor?.startsWith('live:') === true) {
      if (this.ctx.sessions.get(id) === undefined) throw historyRebase()
      return undefined
    }
    if (this.ctx.sessions.get(id) !== undefined && request.historyCursor === undefined) return undefined
    const result = await this.ctx.sessionQuery.readHistoryWindow(id, {
      latestTurns: request.historyWindow.latestTurns,
      ...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq }),
      ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
      ...(request.historyCursor === undefined ? {} : { prefix: request.historyCursor }),
    }, signal)
    if (result.kind === 'indexing' && request.historyCursor !== undefined) {
      throw new RemoteError('session/history-indexing', 'The Session history index is preparing.', { status: 'indexing', retryAfterMs: 100 })
    }
    if (result.kind !== 'ready') {
      if (request.historyCursor !== undefined) throw new RemoteError('session/history-rebase', 'The stored history cut changed. Reopen the Session.', {})
      return undefined
    }
    if (result.header.cwd === undefined) rejectNotFound(request.address)
    if (request.address.kind === 'subagent' && result.projections === undefined) return undefined
    validateAddress(request.address, result.header, result.inheritedEventCount, result.projections)
    const projection = result.projections === undefined ? undefined
      : { asOfSeq: result.projections.asOfSeq, values: result.projections.values as SessionProjectionValues }
    return {
      header: result.header,
      page: {
        cursor: result.throughSeq,
        throughSeq: result.throughSeq,
        firstSeq: result.firstSeq,
        beforeSeq: result.firstSeq,
        historyCursor: result.prefix,
        records: pageRecords(result.events),
        hasMore: result.firstSeq > 0,
        ...(result.torn ? { torn: true } : {}),
        ...(!result.projectionsComplete
          ? { historyProjectionState: projection === undefined ? 'unavailable' : 'partial' } as const
          : {}),
      },
      ...(projection === undefined ? {} : { projections: projection }),
    }
  }

  /** Slice a locally observed cut and fence subsequent pages to the same live Session.
   * @param observation - borrowed exact observation.
   * @param request - page coordinates and optional bounded window.
   * @returns Current window at the original cut, or a rebase failure for a different owner.
   */
  observedHistory(observation: SessionObservation, request: SessionPageRequest & { readonly maxMessages: number }): SessionEventsPage {
    if (request.historyWindow === undefined) return history(observation, request)
    const cursor = request.throughSeq ?? observation.cursor
    if (cursor > observation.cursor) throw historyRebase()
    const session = observation.source === 'live' ? this.ctx.sessions.get(observation.header.id) : undefined
    let historyCursor: string | undefined
    if (session !== undefined) {
      const identity = this.liveHistoryIdentities.get(session) ?? randomUUID()
      this.liveHistoryIdentities.set(session, identity)
      historyCursor = `live:${identity}:${cursor}`
    }
    if (request.historyCursor !== undefined && request.historyCursor !== historyCursor) throw historyRebase()
    const end = Math.min(request.beforeSeq ?? cursor + 1, cursor + 1)
    let first = end
    let turns = request.historyWindow.latestTurns
    while (first > 0) {
      const event = observation.events[--first]
      if (event?.type === 'turn/start' && --turns === 0) break
    }
    const records = pageRecords(observation.events.slice(first, end))
    return {
      cursor: cursor === -1 ? -1 : SessionSeq(cursor),
      throughSeq: cursor, firstSeq: first, beforeSeq: first, records, hasMore: first > 0,
      ...(historyCursor === undefined ? {} : { historyCursor }),
    }
  }

  /**
   * Subscribe to Session events without reading or activating the Session.
   * @param request - Session address to subscribe.
   * @param signal - stream cancellation.
   * @returns subscription readiness followed by event frames; readiness does not establish existence.
   */
  async *observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    using listener = new EventListener(this.ctx, addressId(request.address), signal)
    yield { type: 'ready' }
    yield* listener.events()
  }

  /**
   * Read exact projections or migration cache hints without activating the Session.
   * @param request - Session identity whose exact projection baseline is required.
   * @param signal - read cancellation.
   * @returns exact sequenced values, migration cache hints, or null when absent.
   */
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const snapshot = this.ctx.sessionProjections.snapshot(live)
        return { kind: 'sequenced', asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
      } else {
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (stored?.formatStatus === 'migration-required') {
          const cached = this.ctx.get('sessionProjectionCache')?.cachedSnapshot(stored.header)
          return { kind: 'migration-required', values: { ...cached?.values } as SessionProjectionValues }
        }
        if (stored?.formatStatus === 'current') {
          const window = await this.ctx.sessionQuery.readHistoryWindow(sessionId, { latestTurns: 1 }, signal)
          if (window.kind === 'ready' && window.projectionsComplete && window.projections !== undefined && !window.torn
            && window.events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')?.type !== 'turn/start') {
            return { kind: 'sequenced', asOfSeq: window.projections.asOfSeq, values: window.projections.values as SessionProjectionValues }
          }
        }
        return await this.usingObservation({ sessionId: request.sessionId, projection: true }, signal, observation => ({
          kind: 'sequenced' as const,
          ...projections(observation),
        }))
      }
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
        return null
      }
      if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
      }
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
    }
  }

  /**
   * Subscribe to projection changes without reading a baseline.
   * @param request - Session identity to subscribe without reading a baseline.
   * @param signal - stream cancellation.
   * @returns readiness followed by one change frame per committed event, listing every key it changed.
   */
  async *observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    using listener = new ProjectionListener(this.ctx, request.sessionId, signal)
    yield { type: 'ready' }
    yield* listener.changes()
  }

  /**
   * Read bounded committed assistant messages through a stopping cursor.
   * @param sessionId - Session whose committed assistant messages are requested.
   * @param afterSeq - exclusive lower bound.
   * @param throughSeq - inclusive stopping-state cursor.
   * @param maxMessages - positive assistant record limit.
   * @param signal - caller cancellation, independent of a completed wait deadline.
   * @returns newest-first assistant messages and whether further matching records were omitted.
   */
  async assistantOutput(
    sessionId: SessionId, afterSeq: number, throughSeq: number, maxMessages: number, signal: AbortSignal,
  ): Promise<SessionWaitOutput> {
    return this.usingObservation({ sessionId, projection: false }, signal, (observation) => {
      if (throughSeq > observation.cursor) {
        throw new RemoteError('gateway/internal', 'Session history no longer covers the wait cursor', {})
      }
      const records: SessionHistoryRecord[] = []
      const events = observation.events
      for (let index = throughSeq; index > afterSeq; index--) {
        const event = events[index] as SessionEvent
        if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
        if (records.length === maxMessages) return { records, truncated: true }
        records.push(entryFor(event))
      }
      return { records, truncated: false }
    })
  }

  /**
   * Acquire a read without activating a Session; projections are opt-in.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - omitted to transfer lease ownership to the caller.
   * @returns a lease the caller must dispose.
   */
  usingObservation(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal, callback?: undefined,
  ): Promise<SessionObservation>
  /**
   * Keep the borrowed lease alive until the callback settles, then dispose it.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - synchronous or asynchronous computation; retain a separate lease if it must escape.
   * @returns the callback result; read and callback failures propagate.
   */
  usingObservation<T>(
    request: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback: (observation: SessionObservation) => T,
  ): Promise<Awaited<T>>
  async usingObservation<T>(
    { sessionId, projection }: { readonly sessionId: SessionId; readonly projection: boolean }, signal: AbortSignal,
    callback?: (observation: SessionObservation) => T,
  ): Promise<SessionObservation | Awaited<T>> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: projection ? 'all' : 'none' })
    } catch (error: unknown) {
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      if (code === 'SESSION_QUERY_ABORTED') {
        // Keep the query's own message: cancellation detail was visible before this mapping.
        throw new RemoteError('gateway/cancelled',
          error instanceof Error ? error.message : 'Session read was cancelled', {}, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    if (callback === undefined) return observation
    using ownedObservation = observation
    return await callback(ownedObservation)
  }
}

/**
 * Validate an Address against the exact read used by a Controller.
 * @param address - caller-supplied Session address.
 * @param observation - borrowed read; subagent addresses require projections.
 */
export function validateObservationAddress(address: SessionAddress, observation: SessionObservation): void {
  if (observation.header.cwd === undefined) rejectNotFound(address)
  validateAddress(address, observation.header, observation.inheritedEventCount, observation.projections)
}

/**
 * Convert a borrowed observation to one page without acquiring or retaining it.
 * @param observation - exact read cut owned by the caller.
 * @param request - validated page window and optional inclusive cut.
 * @returns a chronological page at the requested cut.
 */
export function history(observation: SessionObservation, request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number }): SessionEventsPage {
  const cursor = request.throughSeq === undefined ? observation.cursor
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  if (cursor > observation.cursor) {
    throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`, {})
  }
  const page = paginate(
    observation.events,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
  )
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Convert the projection baseline without acquiring or retaining its observation.
 * @param observation - projected read cut owned by the caller.
 * @returns the exact baseline; missing projection support fails explicitly.
 */
export function projections(observation: SessionObservation): SessionProjectionBaseline {
  const snapshot = observation.projections
  if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
  return { asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
}

/**
 * Validate and resolve the history page window.
 * @param request - external history window.
 * @returns the validated request with an explicit message budget.
 */
export function resolveHistoryRequest(request: SessionPageRequest): SessionPageRequest & { readonly maxMessages: number } {
  if (request.throughSeq !== undefined
    && (!Number.isSafeInteger(request.throughSeq) || request.throughSeq < -1 || Object.is(request.throughSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0 || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  const window = request.historyWindow
  if (window !== undefined && window.latestTurns !== 1 && window.latestTurns !== 2) {
    throw new RemoteError('gateway/bad-request', 'A bounded history read takes one or two turns.', {})
  }
  if (request.historyCursor !== undefined && (window === undefined || request.throughSeq === undefined || request.historyCursor.length > 256)) {
    throw new RemoteError('gateway/bad-request', 'A history cursor requires a bounded window and an explicit cut.', {})
  }
  validateHistoryWindow(request)
  return { ...request, maxMessages: request.maxMessages ?? DEFAULT_MAX_MESSAGES }
}

function historyRebase(): RemoteError<'session/history-rebase'> {
  return new RemoteError('session/history-rebase', 'The observed history cut changed. Reopen the Session.', {})
}
