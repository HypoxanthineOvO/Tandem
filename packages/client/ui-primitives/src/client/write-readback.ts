/**
 * Write-then-readback for Client writes (frontend spec H-9, IB-2).
 *
 * Rule: after a write fails, read the real state back before deciding what
 * the UI shows; never resend the write on another channel or with a new
 * request id. A resend, when one is needed, reuses the same `requestId` and
 * the same CAS `expectedRevision`.
 *
 * Usage:
 *
 * ```ts
 * // One user gesture = one request; keep the handle while the outcome is open.
 * const request = createReadbackWrite({
 *   expectedRevision: snapshot.revision,
 *   write: ({ requestId, expectedRevision }) =>
 *     session.setLocks({ sessionId, locks, requestId, expectedRevision }),
 *   readback: () => session.readLocks({ sessionId }),
 *   applied: (state) => sameLocks(state.locks, locks),
 *   classify: (error) => error.code === 'session/selection-conflict' ? 'conflict'
 *     : error.code === 'session/persistence-uncertain' ? 'uncertain' : 'failed',
 * })
 * const outcome = await request.run()
 * switch (outcome.kind) {
 *   case 'applied':     show(outcome.state); break          // landed (directly or confirmed by readback)
 *   case 'not-applied': show(outcome.state); offerRetry(); break // retry() reuses requestId + revision
 *   case 'conflict':    show(outcome.state); notice('已被其他窗口修改，已更新为最新'); break
 *   case 'unknown':     notice('结果未确认'); offerRetry(); break // readback also failed
 * }
 * ```
 *
 * Failure semantics:
 * - Every failed attempt is followed by one readback. A readback that throws
 *   settles as `unknown`; the helper never resends after it.
 * - Timeouts, dropped connections and other transport failures are `failed`:
 *   the readback decides, and nothing is sent again automatically.
 * - `uncertain` is reserved for a protocol code that names an unconfirmed
 *   commit (for example `session/persistence-uncertain`). Only when the owner
 *   also passes `maxUncertainResends` (default 0) does the helper resend, and
 *   only with the identical request id and CAS revision.
 * - Any other resend is an explicit `retry()` (a user action), again with the
 *   identical identity.
 *
 * Request ids come from `@deepseek-ai/dsh-util-crypto` (`getRandomValues`),
 * so writes also work on pages served over plain HTTP on a LAN address, where
 * `crypto.randomUUID` is absent.
 * @module @deepseek-ai/dsh-client-ui-primitives/write-readback
 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'

/** Identity carried by every attempt of one logical write. */
export interface WriteRequestIdentity {
  /** Minted once per logical write; every resend repeats it. */
  readonly requestId: string
  /** CAS version the write was based on; every resend repeats it. */
  readonly expectedRevision: number | string | undefined
}

/** How the owner classifies a write failure. */
export type WriteFailureClass =
  /** The server rejected the base revision; the readback is the new truth. */
  | 'conflict'
  /** The outcome is unknown (timeout, persistence-uncertain); a same-id resend is safe. */
  | 'uncertain'
  /** Any other failure; the readback decides whether it landed. */
  | 'failed'

/** Settled result of {@link ReadbackWrite.run} or {@link ReadbackWrite.retry}. */
export type WriteOutcome<Result, State> =
  /** The write returned normally (`result`), or failed but the readback shows it applied (`state`). */
  | { kind: 'applied'; result?: Result; state?: State; error?: unknown }
  /** The readback shows the write did not apply; `retry()` may resend it. */
  | { kind: 'not-applied'; state: State; error: unknown }
  /** The server reported a revision conflict; `state` is the readback the UI must show. */
  | { kind: 'conflict'; state: State; error: unknown }
  /** Both the write and the readback failed; the UI states the result is unconfirmed. */
  | { kind: 'unknown'; error: unknown; readbackError: unknown }

/** Options for {@link createReadbackWrite}. */
export interface ReadbackWriteOptions<Result, State> {
  /** CAS revision of the state the user edited; omit for writes without CAS. */
  expectedRevision?: number | string | undefined
  /** Request id to reuse (e.g. restored after reload); minted from `crypto.getRandomValues` otherwise. */
  requestId?: string | undefined
  /** Perform one attempt. Must send exactly the given identity. */
  write: (identity: WriteRequestIdentity) => Promise<Result>
  /** Read the authoritative current state; called only after a failed attempt. */
  readback: () => Promise<State>
  /** Whether the read state shows this write as applied. */
  applied: (state: State) => boolean
  /**
   * Classify a write error; every error is `failed` when omitted. Return
   * `uncertain` only for a protocol code that names an unconfirmed commit,
   * never for a transport failure.
   */
  classify?: ((error: unknown) => WriteFailureClass) | undefined
  /** Automatic identical resends after an `uncertain` failure whose readback shows the write absent; default 0. */
  maxUncertainResends?: number | undefined
}

/** Handle for one logical write. */
export interface ReadbackWrite<Result, State> {
  /** The identity every attempt sends. */
  readonly identity: WriteRequestIdentity
  /** First attempt; concurrent calls share one in-flight promise. */
  run: () => Promise<WriteOutcome<Result, State>>
  /** Explicit resend after `not-applied` or `unknown`, with the same identity. Shares an in-flight attempt. */
  retry: () => Promise<WriteOutcome<Result, State>>
}


/**
 * Create the handle for one logical write that reads back on failure and
 * resends only with its original request id and CAS revision.
 * @param options - write and readback callbacks, CAS revision, and failure classification.
 * @returns the write handle; call `run()` once per user gesture.
 */
export function createReadbackWrite<Result, State>(options: ReadbackWriteOptions<Result, State>): ReadbackWrite<Result, State> {
  const identity: WriteRequestIdentity = Object.freeze({
    requestId: options.requestId ?? randomUUID(),
    expectedRevision: options.expectedRevision,
  })
  const classify = options.classify ?? (() => 'failed' as const)
  const maxResends = options.maxUncertainResends ?? 0
  let inFlight: Promise<WriteOutcome<Result, State>> | null = null

  const attempt = async (): Promise<WriteOutcome<Result, State>> => {
    let resends = 0
    for (;;) {
      let error: unknown
      try {
        return { kind: 'applied', result: await options.write(identity) }
      } catch (caught) {
        error = caught
      }
      const failure = classify(error)
      let state: State
      try {
        state = await options.readback()
      } catch (readbackError) {
        return { kind: 'unknown', error, readbackError }
      }
      if (options.applied(state)) return { kind: 'applied', state, error }
      if (failure === 'conflict') return { kind: 'conflict', state, error }
      if (failure === 'uncertain' && resends < maxResends) {
        resends += 1
        continue
      }
      return { kind: 'not-applied', state, error }
    }
  }

  const once = (): Promise<WriteOutcome<Result, State>> => {
    if (inFlight !== null) return inFlight
    const current = attempt().finally(() => { inFlight = null })
    inFlight = current
    return current
  }

  return { identity, run: once, retry: once }
}

/**
 * Share one in-flight promise per request key (03-interaction §8.4): a second
 * caller with the same key while the first is pending receives the same promise.
 * @returns a `dedupe(key, start)` function; settled keys are forgotten.
 */
export function createInFlightDedupe(): <T>(key: string, start: () => Promise<T>) => Promise<T> {
  const pending = new Map<string, Promise<unknown>>()
  return <T>(key: string, start: () => Promise<T>): Promise<T> => {
    const existing = pending.get(key)
    if (existing !== undefined) return existing as Promise<T>
    const promise = start().finally(() => { pending.delete(key) })
    pending.set(key, promise)
    return promise
  }
}
