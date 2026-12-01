/**
 * Maintenance pause controller (spec 04-modules §5.6, 06-acceptance E): one
 * owner of the Host maintenance status for the flow dialog, the Run page
 * entry, the global banner, and the admission fact other packages read
 * (composer placeholder). Status arrives from the `lifecycle/status-changed`
 * push (CORE-229) merged by `hostEpoch` and `revision`, with one GET baseline
 * per `$events` generation. Until that push exists on the Host, a bounded
 * visible-page poll stands in while a batch is active (`fallbackPoll`). Writes
 * follow H-9: a failed prepare or withdraw reads the status back and never
 * sends a second request with a new request id.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createReadbackWrite, type WriteOutcome } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  isPausedState, MaintenanceRequestError, type MaintenanceApi, type MaintenanceStatus,
} from './maintenance-client.ts'

/** Which screen of the flow dialog is showing. */
export type MaintenanceFlowView = 'closed' | 'confirm' | 'progress' | 'results'

/** A failure the dialog shows as a short sentence plus copyable details. */
export interface MaintenanceFailure {
  code: string
  /** HTTP status, 0 for a transport failure. */
  status: number
  detail: string
}

/** Snapshot consumed by the flow, entry, and banner. */
export interface MaintenanceSnapshot {
  /** Last status read from the Host; undefined before the first read or on an old Host. */
  status: MaintenanceStatus | undefined
  /** The Host does not serve the maintenance routes (older Host, not mounted). */
  unsupported: boolean
  /** Last read failure, kept until a read succeeds. */
  readError: MaintenanceFailure | undefined
  flow: MaintenanceFlowView
  busy: 'prepare' | 'withdraw' | undefined
  /** One-line result notice after a write (H-9 readback outcomes). */
  notice: 'conflict' | 'unconfirmed' | 'not-applied' | undefined
  actionError: MaintenanceFailure | undefined
}

/** Admission fact for other surfaces (composer placeholder, send button). */
export interface MaintenanceAdmission {
  /** New turns are not admitted for the addressed scope. */
  paused: boolean
  /** Batch scope; `tree` addresses one root session and its descendants. */
  scope: MaintenanceStatus['scope']
}

/** Scheduling and persistence hooks; tests substitute them. */
export interface MaintenanceEnvironment {
  setTimeout: (callback: () => void, ms: number) => number
  clearTimeout: (handle: number) => void
  visible: () => boolean
  /** Operation ids whose resume results were already shown once. */
  reportedOperations: { has: (id: string) => boolean; add: (id: string) => void }
}

const POLL_MS = 3_000
const POLL_MAX_MS = 15_000

function failureOf(error: unknown): MaintenanceFailure {
  if (error instanceof MaintenanceRequestError) return { code: error.code, status: error.status, detail: `${error.code} (${error.status}) ${error.detail}` }
  return { code: 'maintenance/unknown', status: 0, detail: error instanceof Error ? error.message : String(error) }
}

/**
 * Write failure classes (H-9). A lost reply or timeout (status 0) is only
 * read back, never resent: the lifecycle protocol names no
 * persistence-uncertain outcome, so no automatic resend is allowed.
 */
function classify(error: unknown): 'conflict' | 'failed' {
  if (error instanceof MaintenanceRequestError && error.status === 409) return 'conflict'
  return 'failed'
}

/** Owner of maintenance status, flow state, and the two writes. */
export class MaintenanceController {
  /** Flow, entry, and banner snapshot. */
  readonly store: SnapshotStore<MaintenanceSnapshot> = createSnapshotStore<MaintenanceSnapshot>({
    status: undefined, unsupported: false, readError: undefined, flow: 'closed', busy: undefined, notice: undefined, actionError: undefined,
  })

  private admissionValue: MaintenanceAdmission = { paused: false, scope: null }
  private readonly admissionListeners = new Set<() => void>()
  /** Admission projection; the snapshot identity changes only when the fact changes. */
  readonly admission: HostObservable<MaintenanceAdmission> = {
    getSnapshot: () => this.admissionValue,
    subscribe: (listener) => {
      this.admissionListeners.add(listener)
      return () => { this.admissionListeners.delete(listener) }
    },
  }

  private reading: Promise<void> | undefined
  /** The Host pushes status changes; the fallback poll stops. */
  private pushed = false
  private timer: number | undefined
  private delay = POLL_MS
  private disposed = false

  /**
   * @param api - maintenance HTTP routes.
   * @param env - timers, visibility, and the shown-results memory.
   */
  constructor(private readonly api: MaintenanceApi, private readonly env: MaintenanceEnvironment) {}

  /**
   * Read the status once (in-flight reads are shared) and reschedule polling.
   * @returns settlement after the snapshot reflects the read.
   */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.reading ??= this.read().finally(() => { this.reading = undefined; this.schedule() })
    return this.reading
  }

  /**
   * Merge one pushed status (CORE-229). A newer Host epoch replaces the
   * status; within one epoch only a higher or equal revision is taken.
   * @param status - the pushed DTO, identical to the GET body.
   */
  accept(status: MaintenanceStatus): void {
    if (this.disposed) return
    const current = this.store.getSnapshot().status
    if (current !== undefined && current.hostEpoch === status.hostEpoch && status.revision < current.revision) return
    this.pushed = true
    this.apply(status)
    this.publishAdmission()
    this.schedule()
  }

  /** Page visibility changed: a visible page with an active batch reads at once. */
  visibilityChanged(): void {
    if (!this.env.visible()) { this.stopTimer(); return }
    if (this.active()) { this.delay = POLL_MS; void this.refresh() }
  }

  /** Open the flow: the progress view while a batch runs, otherwise the confirmation. */
  open(): void {
    this.store.update((draft) => {
      draft.flow = isPausedState(draft.status) ? 'progress' : 'confirm'
      draft.notice = undefined
      draft.actionError = undefined
    })
    void this.refresh()
  }

  /** Close the dialog; an active batch keeps running. Closing the results marks them shown. */
  close(): void {
    const { flow, status } = this.store.getSnapshot()
    if (flow === 'results' && status?.operationId) this.env.reportedOperations.add(status.operationId)
    this.store.update((draft) => { draft.flow = 'closed'; draft.notice = undefined; draft.actionError = undefined })
  }

  /** Start the Host batch (the one write the GUI makes to pause). */
  async prepare(): Promise<void> {
    const status = this.store.getSnapshot().status
    if (status === undefined || this.store.getSnapshot().busy !== undefined) return
    this.store.update((draft) => { draft.busy = 'prepare'; draft.notice = undefined; draft.actionError = undefined })
    const write = createReadbackWrite<MaintenanceStatus, MaintenanceStatus>({
      expectedRevision: status.revision,
      write: ({ requestId }) => this.api.prepare({ requestId, expectedHostEpoch: status.hostEpoch }),
      readback: () => this.api.status(),
      applied: state => state.operationId !== null && state.operationId !== status.operationId && isPausedState(state),
      classify,
      maxUncertainResends: 0,
    })
    this.settle(await write.run(), 'progress')
  }

  /** Withdraw the active batch: admission thaws at once; dispatched work is not cancelled. */
  async withdraw(): Promise<void> {
    const status = this.store.getSnapshot().status
    if (status?.operationId == null || this.store.getSnapshot().busy !== undefined) return
    const operationId = status.operationId
    this.store.update((draft) => { draft.busy = 'withdraw'; draft.notice = undefined; draft.actionError = undefined })
    const write = createReadbackWrite<MaintenanceStatus, MaintenanceStatus>({
      expectedRevision: status.revision,
      write: () => this.api.withdraw({ operationId, expectedRevision: status.revision }),
      readback: () => this.api.status(),
      applied: state => !isPausedState(state),
      classify,
      maxUncertainResends: 0,
    })
    this.settle(await write.run(), 'confirm')
  }

  /** "Check again" after an unconfirmed write: one status read, never a resend. */
  async recheck(): Promise<void> {
    if (this.disposed) return
    this.store.update((draft) => { draft.notice = undefined; draft.actionError = undefined })
    await this.read()
    const snapshot = this.store.getSnapshot()
    if (snapshot.readError !== undefined) this.store.update((draft) => { draft.notice = 'unconfirmed' })
    else this.store.update((draft) => {
      if (draft.flow === 'confirm' && isPausedState(draft.status)) draft.flow = 'progress'
      else if (draft.flow === 'progress' && !isPausedState(draft.status)) draft.flow = 'confirm'
    })
  }

  /** Stop timers and ignore later reads. */
  dispose(): void {
    this.disposed = true
    this.stopTimer()
  }

  private settle(outcome: WriteOutcome<MaintenanceStatus, MaintenanceStatus>, appliedView: MaintenanceFlowView): void {
    if (this.disposed) return
    const state = outcome.kind === 'unknown' ? undefined : outcome.kind === 'applied' ? (outcome.result ?? outcome.state) : outcome.state
    this.store.update((draft) => {
      draft.busy = undefined
      if (state !== undefined) draft.status = state
      if (outcome.kind === 'applied') draft.flow = draft.flow === 'closed' ? 'closed' : appliedView
      else if (outcome.kind === 'conflict') { draft.notice = 'conflict'; draft.flow = isPausedState(state) ? 'progress' : 'confirm' }
      else if (outcome.kind === 'not-applied') { draft.notice = 'not-applied'; draft.actionError = failureOf(outcome.error) }
      else { draft.notice = 'unconfirmed'; draft.actionError = failureOf(outcome.error) }
    })
    this.publishAdmission()
    this.delay = POLL_MS
    this.schedule()
  }

  private async read(): Promise<void> {
    try {
      const status = await this.api.status()
      if (this.disposed) return
      const current = this.store.getSnapshot().status
      // A push already delivered a newer revision of the same Host epoch.
      if (current !== undefined && current.hostEpoch === status.hostEpoch && status.revision < current.revision) return
      this.apply(status)
    } catch (error) {
      if (this.disposed) return
      const failure = failureOf(error)
      this.store.update((draft) => {
        // 404 and an unknown protocol mean this Host has no maintenance routes: no entry error, no banner.
        draft.unsupported = failure.code === 'maintenance/unsupported' || failure.code === 'maintenance/http-404'
        draft.readError = draft.unsupported ? undefined : failure
      })
      this.delay = Math.min(this.delay * 2, POLL_MAX_MS)
    }
    this.publishAdmission()
  }

  private apply(status: MaintenanceStatus): void {
    this.store.update((draft) => {
      draft.status = status
      draft.unsupported = false
      draft.readError = undefined
      // A batch another window started switches an open confirmation to progress.
      if (draft.flow === 'confirm' && isPausedState(status)) draft.flow = 'progress'
      if (draft.flow === 'progress' && !isPausedState(status) && status.state !== 'resuming') draft.flow = 'confirm'
      // After a restart the first open page shows the resume results once.
      if ((status.state === 'resumed' || status.state === 'resuming') && status.operationId !== null
        && !this.env.reportedOperations.has(status.operationId) && draft.flow === 'closed') draft.flow = 'results'
    })
  }

  private active(): boolean {
    const { status, flow } = this.store.getSnapshot()
    return isPausedState(status) || status?.state === 'resuming' || flow === 'progress'
  }

  /** TODO(PERF-006): remove once every Host pushes `lifecycle/status-changed`; then status reads happen only per `$events` generation. */
  private schedule(): void {
    this.stopTimer()
    if (this.disposed || this.pushed || !this.active() || !this.env.visible()) return
    this.timer = this.env.setTimeout(() => { this.timer = undefined; void this.refresh() }, this.delay)
  }

  private stopTimer(): void {
    if (this.timer !== undefined) this.env.clearTimeout(this.timer)
    this.timer = undefined
  }

  private publishAdmission(): void {
    const status = this.store.getSnapshot().status
    const next: MaintenanceAdmission = { paused: isPausedState(status), scope: status?.scope ?? null }
    if (next.paused === this.admissionValue.paused && JSON.stringify(next.scope) === JSON.stringify(this.admissionValue.scope)) return
    this.admissionValue = next
    for (const listener of [...this.admissionListeners]) listener()
  }
}
