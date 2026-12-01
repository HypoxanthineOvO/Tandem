/**
 * Per-session route control: the one readback of the
 * Session's model selection and conversation locks that every surface shares
 * (composer model label, model pickers, session settings, task-node menus).
 * Locks, disabled reasons and the pending-activation label are read from the
 * Host; nothing is inferred here. Writes follow H-9:
 * - a new write starts only after a fresh, successful read of both the lock
 *   revision and the selection revision; a failed read sends nothing;
 * - one logical operation keeps one request id and CAS pair, including a
 *   manual retry of the same change after `not-applied` or `unknown`;
 * - every write failure is followed by an independent readback; a readback
 *   failure is reported as unconfirmed, never answered from the cache;
 * - only the protocol's `session/persistence-uncertain` resends the identical
 *   request once automatically.
 */
import type {
  ConversationConstraintPolicy, ConversationConstraintsView, ConversationLock, SessionModelSelectionView,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteFailure, RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  createInFlightDedupe, createReadbackWrite, type ReadbackWrite, type WriteFailureClass,
} from '@deepseek-ai/dsh-client-ui-primitives/client'

/** One exact route a picker asks the Host to explain. */
export interface RouteCandidate {
  readonly provider: string
  readonly model: string
}

/** Last write outcome a surface shows once (spec 02 §13b). */
export type RouteControlNotice =
  | { readonly kind: 'applied' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'choice-required' }
  | { readonly kind: 'route-locked'; readonly lock: ConversationLock; readonly code: string; readonly message: string }
  | { readonly kind: 'unconfirmed'; readonly code: string; readonly message: string }
  /** The pre-write read failed; nothing was sent. */
  | { readonly kind: 'read-failed'; readonly message: string }
  | { readonly kind: 'failed'; readonly code: string; readonly message: string }

/** Shared readback snapshot. */
export interface RouteControlState {
  /** Locks readback; null until the first successful read. */
  readonly constraints: ConversationConstraintsView | null
  /** Selection readback; null until the first successful read. */
  readonly selection: SessionModelSelectionView | null
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** Read failure, raw (shown only inside a details disclosure). */
  readonly error: string | null
  /** Latest write outcome; consumers clear it with {@link RouteControl.clearNotice}. */
  readonly notice: RouteControlNotice | null
  /** Whether a lock write is in flight. */
  readonly writing: boolean
}

type SessionRemote = Pick<
  TypertClientRemote['session'], 'getConversationConstraints' | 'getModelSelection' | 'setConversationConstraints' | 'selectModel'
>

/** A complete model choice written through {@link RouteControl.selectModel}. */
export interface RouteSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  /** True when the user picked an exact source rather than a canonical model. */
  readonly explicitProvider?: boolean
}

/** The revisioned request a selection sender must transmit unchanged. */
export interface RouteSelectionRequest {
  readonly sessionId: SessionId
  readonly selection: RouteSelection
  readonly ifSelectionRevision: number
  readonly ifConstraintRevision: string
  readonly requestId: string
}

/**
 * Transmit one selection request through another Host entry (the VSP intent
 * RPC). It must send exactly the given request and return the Remote result.
 */
export type RouteSelectionSender = (request: RouteSelectionRequest) => Promise<RemoteResult<unknown>>

/** Fresh readback of both revisions. */
export interface RouteReadback {
  readonly constraints: ConversationConstraintsView
  readonly selection: SessionModelSelectionView
}

/** Error thrown inside the readback helper so the Remote failure keeps its code and details. */
class RouteRemoteError extends Error {
  constructor(readonly failure: RemoteFailure) {
    super(`${failure.code}: ${failure.message}`)
  }
}

/** A read failure: the cache is kept for display but never stands in for a readback. */
export class RouteReadError extends Error {
  override readonly name = 'RouteReadError'
}

function unwrap<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw new RouteRemoteError(result.error)
  return result.value
}

function failureOf(error: unknown): RemoteFailure | undefined {
  return error instanceof RouteRemoteError ? error.failure : undefined
}

/**
 * Classify a route-control write failure for the readback helper.
 * @param error - thrown failure.
 * @returns conflict for CAS rejections, uncertain for unconfirmed persistence, failed otherwise.
 */
export function classifyRouteFailure(error: unknown): WriteFailureClass {
  const code = failureOf(error)?.code
  if (code === 'session/constraints-conflict' || code === 'session/selection-conflict') return 'conflict'
  if (code === 'session/persistence-uncertain') return 'uncertain'
  return 'failed'
}

/**
 * Whether a lock axis prevents changing the logical source or canonical model.
 * Pure projection of the Host readback for the composer lock glyph: the summary
 * axis never shows on the model label.
 * @param constraints - Host readback.
 * @returns whether any provider or model lock is effective.
 */
export function hasRouteLock(constraints: ConversationConstraintsView | null): boolean {
  return constraints?.locks.some(lock => lock.axis !== 'summaryModel') ?? false
}

/** Owner of one Session's route-control readback and writes. */
export class RouteControl {
  /** Shared readback snapshot. */
  readonly store: SnapshotStore<RouteControlState> = createSnapshotStore<RouteControlState>({
    constraints: null, selection: null, status: 'idle', error: null, notice: null, writing: false,
  })

  private readonly dedupe = createInFlightDedupe()
  private readonly writes = createInFlightDedupe()
  private writeTail = Promise.resolve()
  /** The last unsettled logical write, reused when the user repeats the same change. */
  private pending: { readonly key: string; readonly handle: ReadbackWrite<unknown, unknown> } | null = null
  private disposed = false

  /**
   * @param remote - the Session wire face.
   * @param sessionId - the Session whose route is controlled (a native child uses its own id).
   */
  constructor(private readonly remote: SessionRemote, private readonly sessionId: SessionId) {}

  /**
   * Read both revisions, optionally explaining up to 128 exact candidates.
   * Concurrent calls with the same candidate set share one request pair.
   * @param candidates - exact routes the caller is about to show.
   * @returns the fresh readback.
   * @throws {RouteReadError} when either read fails; the store keeps its last good values with status `error`.
   */
  readFresh(candidates?: readonly RouteCandidate[]): Promise<RouteReadback> {
    const bounded = candidates?.slice(0, 128)
    const key = bounded === undefined ? '' : JSON.stringify(bounded)
    return this.dedupe(key, async () => {
      if (this.store.getSnapshot().constraints === null) this.update({ status: 'loading' })
      try {
        const [constraints, selection] = await Promise.all([
          this.remote.getConversationConstraints({
            sessionId: this.sessionId, ...bounded === undefined ? {} : { candidates: bounded },
          }).then(unwrap),
          this.remote.getModelSelection({ sessionId: this.sessionId }).then(unwrap),
        ])
        this.update({ constraints, selection, status: 'ready', error: null })
        return { constraints, selection }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        this.update({ status: 'error', error: message })
        throw new RouteReadError(message, { cause: error })
      }
    })
  }

  /**
   * Refresh the display readback; read failures stay on the store.
   * @param candidates - exact routes the caller is about to show.
   * @returns the store snapshot after the read settles.
   */
  async refresh(candidates?: readonly RouteCandidate[]): Promise<RouteControlState> {
    try {
      await this.readFresh(candidates)
    } catch (_error: unknown) {
      // The failure is already on the store (status `error`); display callers read it there.
    }
    return this.store.getSnapshot()
  }

  /**
   * Adopt a readback carried by a write response or a conflict's details.
   * @param readback - fresh constraints and/or selection.
   */
  adopt(readback: { constraints?: ConversationConstraintsView; selection?: SessionModelSelectionView }): void {
    this.update({
      ...readback.constraints === undefined ? {} : { constraints: readback.constraints },
      ...readback.selection === undefined ? {} : { selection: readback.selection },
      status: 'ready',
      error: null,
    })
  }

  /**
   * Edit the Session's local locks under CAS. Enabling the provider lock must
   * carry an explicit `allowModelChangeWithinProvider`; the caller withholds
   * the write until the user has chosen.
   * @param patch - partial local policy.
   * @returns the settled notice.
   */
  setConstraints(patch: Partial<ConversationConstraintPolicy>): Promise<RouteControlNotice> {
    return this.write(`constraints:${JSON.stringify(patch)}`, base => createReadbackWrite<ConversationConstraintsView, ConversationConstraintsView>({
      expectedRevision: base.constraints.revision,
      write: async ({ requestId }) => unwrap(await this.remote.setConversationConstraints({
        sessionId: this.sessionId,
        ifRevision: base.constraints.revision,
        ifSelectionRevision: base.selection.selectionRevision,
        patch,
        requestId,
      })),
      readback: async () => unwrap(await this.remote.getConversationConstraints({ sessionId: this.sessionId })),
      applied: state => (Object.keys(patch) as (keyof ConversationConstraintPolicy)[])
        .every(key => state.local[key] === patch[key]),
      classify: classifyRouteFailure,
      maxUncertainResends: 1,
    }), outcome => outcome === undefined ? {} : { constraints: outcome })
  }

  /**
   * Write the Session's next-request model choice with both CAS revisions and
   * one request id. Effort may change while the route is locked; the Host
   * decides every rejection.
   * @param selection - the complete choice.
   * @param send - optional other Host entry for the same atomic writer; defaults to `session.selectModel`.
   * @returns the settled notice.
   */
  selectModel(selection: RouteSelection, send?: RouteSelectionSender): Promise<RouteControlNotice> {
    const intent = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      ...selection.explicitProvider === true ? { explicitProvider: true } : {},
    }
    return this.write(`select:${JSON.stringify(intent)}`, base => createReadbackWrite<unknown, SessionModelSelectionView>({
      expectedRevision: base.selection.selectionRevision,
      write: async ({ requestId }) => {
        const request: RouteSelectionRequest = {
          sessionId: this.sessionId,
          selection: intent,
          ifSelectionRevision: base.selection.selectionRevision,
          ifConstraintRevision: base.constraints.revision,
          requestId,
        }
        return unwrap(await (send === undefined ? this.remote.selectModel(request) : send(request)))
      },
      readback: async () => unwrap(await this.remote.getModelSelection({ sessionId: this.sessionId })),
      applied: state => state.selection.next?.provider === intent.provider && state.selection.next.model === intent.model
        && (intent.reasoningEffort === undefined || state.selection.next.reasoningEffort === intent.reasoningEffort),
      classify: classifyRouteFailure,
      maxUncertainResends: 1,
    }), outcome => isSelectionView(outcome) ? { selection: outcome } : {})
  }

  /** Forget the shown write outcome. */
  clearNotice(): void {
    this.update({ notice: null })
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true
  }

  /**
   * Run one logical write. A repeated change reuses the unsettled handle (same
   * request id and CAS); a new change first needs a fresh read of both revisions.
   */
  private write<Result, State>(
    key: string,
    create: (base: RouteReadback) => ReadbackWrite<Result, State>,
    adoptState: (state: Result | State | undefined) => { constraints?: ConversationConstraintsView; selection?: SessionModelSelectionView },
  ): Promise<RouteControlNotice> {
    return this.writes(key, () => {
      const next = this.writeTail.then(() => this.runWrite(key, create, adoptState))
      this.writeTail = next.then(() => {}, () => {})
      return next
    })
  }

  private async runWrite<Result, State>(
    key: string,
    create: (base: RouteReadback) => ReadbackWrite<Result, State>,
    adoptState: (state: Result | State | undefined) => { constraints?: ConversationConstraintsView; selection?: SessionModelSelectionView },
  ): Promise<RouteControlNotice> {
    if (this.disposed) return { kind: 'read-failed', message: 'The session was closed.' }
    this.update({ writing: true })
    let handle: ReadbackWrite<Result, State>
    const pending = this.pending
    if (pending !== null && pending.key === key) {
      handle = pending.handle as ReadbackWrite<Result, State>
    } else {
      let base: RouteReadback
      try {
        base = await this.readFresh()
      } catch (error: unknown) {
        const notice: RouteControlNotice = { kind: 'read-failed', message: error instanceof Error ? error.message : String(error) }
        this.update({ notice, writing: false })
        return notice
      }
      if (this.disposed) return { kind: 'read-failed', message: 'The session was closed.' }
      handle = create(base)
      this.pending = { key, handle: handle as ReadbackWrite<unknown, unknown> }
    }
    const outcome = pending?.key === key ? await handle.retry() : await handle.run()
    let notice: RouteControlNotice
    switch (outcome.kind) {
      case 'applied':
        this.adopt(adoptState(outcome.result ?? outcome.state))
        notice = { kind: 'applied' }
        this.pending = null
        break
      case 'conflict':
        this.adopt(adoptState(outcome.state))
        notice = { kind: 'conflict' }
        this.pending = null
        break
      case 'not-applied': {
        this.adopt(adoptState(outcome.state))
        notice = rejectionNotice(outcome.error)
        break
      }
      case 'unknown': {
        const failure = failureOf(outcome.error)
        notice = { kind: 'unconfirmed', code: failure?.code ?? 'unknown', message: failure?.message ?? String(outcome.error) }
        break
      }
    }
    // Both revisions move with every write; refresh the display in the background.
    if (outcome.kind !== 'unknown') void this.refresh()
    this.update({ writing: false, notice })
    return notice
  }

  private update(patch: Partial<RouteControlState>): void {
    if (this.disposed) return
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }
}

function isSelectionView(value: unknown): value is SessionModelSelectionView {
  return typeof value === 'object' && value !== null && typeof (value as { selectionRevision?: unknown }).selectionRevision === 'number'
    && typeof (value as { selection?: unknown }).selection === 'object'
}

function rejectionNotice(error: unknown): RouteControlNotice {
  const failure = failureOf(error)
  if (failure?.code === 'session/provider-lock-choice-required') return { kind: 'choice-required' }
  if (failure?.code === 'session/route-locked') {
    return { kind: 'route-locked', lock: (failure.details as { lock: ConversationLock }).lock, code: failure.code, message: failure.message }
  }
  return { kind: 'failed', code: failure?.code ?? 'unknown', message: failure?.message ?? String(error) }
}
