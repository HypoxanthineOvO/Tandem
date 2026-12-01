/** Browser subscription for the addressed Session's continuity state. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ContinuityPendingItem, ContinuityStatus } from '@deepseek-ai/dsh-subagent/continuity-types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
interface StateLease<T> {
  getSnapshot(): { value?: T; state: string }
  subscribe(listener: () => void): () => void
}
export interface ContinuityStateStore {
  observe<T>(key: { kind: string; scope: string }): StateLease<T>
}

/** One pending row as the dock renders it. */
export interface PendingRow {
  readonly id: string
  readonly summary: string
  readonly state: 'delivering' | 'wake' | 'defer' | 'proposal'
}

/** Which side of the continuity ledger the addressed Session is. */
export type ContinuityRole = 'main' | 'branch' | 'none'

/** Immutable snapshot published to the continuity surfaces. */
export interface PendingSnapshot {
  /** Main Session this answer belongs to; undefined while disabled or unread. */
  readonly mainSessionId: string | undefined
  /** Whether the addressed Session is the main line, a managed branch, or neither. */
  readonly role: ContinuityRole
  /** Unacknowledged items, including ones already delivered but not yet confirmed. */
  readonly count: number
  readonly rows: readonly PendingRow[]
}

const EMPTY: PendingSnapshot = {
  mainSessionId: undefined, role: 'none', count: 0, rows: [],
}

function rowOf(item: ContinuityPendingItem): PendingRow {
  const state = item.deliveredAt !== undefined ? 'delivering'
    : item.kind === 'proposal' ? 'proposal'
      : item.mode
  return { id: item.id, summary: item.summary, state }
}

/**
 * Live, Session-addressed continuity projection with an explicit lifetime: the
 * first subscriber starts reading, the last one stops it, and `dispose` ends it
 * for good.
 */
export class ContinuityPendingSource {
  private snapshot: PendingSnapshot = EMPTY
  private readonly listeners = new Set<() => void>()
  private statusRelease?: () => void
  private pendingRelease?: () => void

  /** The observable face bound to a continuity surface's hook. */
  readonly state: HostObservable<PendingSnapshot> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      if (this.listeners.size === 1) this.start()
      return () => {
        this.listeners.delete(listener)
        if (this.listeners.size === 0) this.stop()
      }
    },
  }

  /**
   * @param remote - the `subagents` Remote namespace.
   * @param sessionId - the addressed Session whose status and pending answer this source owns.
   * @param requestId - mints one idempotency key per user request.
   */
  constructor(private readonly sessionId: SessionId, private readonly hostStateStore: ContinuityStateStore) {}

  /** Stop reading and release every resource subscription. */
  dispose(): void {
    this.stop()
    this.listeners.clear()
  }

  private start(): void {
    const store = this.hostStateStore
    const scope = this.sessionId
    const status = store.observe<ContinuityStatus>({ kind: 'continuity.status', scope })
    const pending = store.observe<readonly ContinuityPendingItem[]>({ kind: 'continuity.pending', scope })
    const receivePending = () => {
      const frame = pending.getSnapshot()
      if (frame.value === undefined) this.publish({ ...this.snapshot, rows: [] })
      else if (frame.value !== undefined) this.publish({ ...this.snapshot, rows: frame.value.map(rowOf) })
    }
    const receiveStatus = () => {
      const frame = status.getSnapshot()
      const value = frame.value
      if (value === undefined) {
        this.closePending()
        this.publish(EMPTY)
        return
      }
      const role: ContinuityRole = !value.enabled ? 'none' : value.branchSessionId === scope ? 'branch'
        : value.mainSessionId === scope ? 'main' : 'none'
      const count = role === 'main' ? value.pendingCount : 0
      if (count === 0) this.closePending()
      this.publish({ ...this.snapshot, mainSessionId: value.mainSessionId, role, count,
        rows: count === 0 ? [] : this.snapshot.rows })
      if (count > 0 && this.pendingRelease === undefined) {
        this.pendingRelease = pending.subscribe(receivePending)
        receivePending()
      }
    }
    this.statusRelease = status.subscribe(receiveStatus)
    receiveStatus()
  }

  private closePending(): void {
    this.pendingRelease?.()
    delete this.pendingRelease
  }

  private stop(): void {
    this.statusRelease?.()
    delete this.statusRelease
    this.closePending()
  }

  private publish(next: PendingSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }
}
