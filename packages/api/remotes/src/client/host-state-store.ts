/** Owns one logical Host state stream and each local resource subscription. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { HostStateCommand, HostStateKey, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'

export interface HostStateSnapshot<T = unknown> {
  readonly value?: T
  readonly epoch?: string
  readonly revision?: number
  readonly observedAt?: number
  readonly fetchedAt?: number
  readonly state: 'loading' | 'ready' | 'stale' | 'error' | 'forbidden'
  readonly code?: string
}
export interface HostStateObserver<T> {
  getSnapshot(): HostStateSnapshot<T>
  subscribe(listener: () => void): () => void
}
export interface ClientHostStateStore {
  observe<T = unknown>(key: HostStateKey): HostStateObserver<T>
  retry(key: HostStateKey): void
}

declare module '@deepseek-ai/cordis' {
  interface Context { hostStateStore: ClientHostStateStore }
}

type HostStateFrame = import('../host-state-types.ts').HostStateFrame

type Handle = RemoteStreamHandle<HostStateFrame, HostStateCommand>
interface Entry {
  readonly key: HostStateKey
  readonly listeners: Set<() => void>
  snapshot: HostStateSnapshot
}
const loading: HostStateSnapshot<never> = { state: 'loading' }
function keyId(key: HostStateKey) { return JSON.stringify([key.kind, key.scope]) }

export class HostStateStore extends Service implements ClientHostStateStore {
  private readonly entries = new Map<string, Entry>()
  private handle?: Handle
  private retryTimer?: ReturnType<typeof setTimeout>
  private attempts = 0
  private stopped = false

  constructor(ctx: Context, private readonly open: () => Handle) {
    super(ctx, 'hostStateStore')
    ctx.effect(() => () => {
      this.stopped = true
      this.disconnect()
      this.entries.clear()
    })
  }

  observe<T>(key: HostStateKey): HostStateObserver<T> {
    const id = keyId(key)
    return {
      getSnapshot: () => (this.entries.get(id)?.snapshot ?? loading) as HostStateSnapshot<T>,
      subscribe: (listener) => {
        if (this.stopped) return () => {}
        const current = this.entries.get(id)
        const entry = current ?? { key, listeners: new Set<() => void>(), snapshot: loading }
        if (current === undefined) this.entries.set(id, entry)
        entry.listeners.add(listener)
        if (current === undefined && this.handle !== undefined) this.send({ type: 'subscribe', keys: [key] })
        this.connect()
        return () => {
          if (this.entries.get(id) !== entry) return
          entry.listeners.delete(listener)
          if (entry.listeners.size > 0) return
          this.entries.delete(id)
          if (this.entries.size === 0) this.disconnect()
          else this.send({ type: 'unsubscribe', keys: [key] })
        }
      },
    }
  }

  retry(key: HostStateKey) {
    const entry = this.entries.get(keyId(key))
    if (entry === undefined || entry.snapshot.state === 'forbidden') return
    if (this.handle === undefined) this.connect()
    else this.send({ type: 'subscribe', keys: [key] })
  }

  private send(command: HostStateCommand) {
    try { this.handle?.send(command) }
    catch { this.handle?.dispose() }
  }

  private connect() {
    if (this.stopped || this.handle !== undefined || this.retryTimer !== undefined) return
    const keys = [...this.entries.values()].flatMap((entry) => {
      const { state, epoch, revision } = entry.snapshot
      if (state === 'forbidden') return []
      const cursor = epoch !== undefined && revision !== undefined ? { epoch, revision } : undefined
      return [{ ...entry.key, ...(cursor === undefined ? {} : { cursor }) }]
    })
    if (keys.length === 0) return
    try {
      const handle = this.open()
      this.handle = handle
      for (let offset = 0; offset < keys.length; offset += 32) this.send({ type: 'subscribe', keys: keys.slice(offset, offset + 32) })
      void this.consume(handle)
    } catch (error) { this.failed(error) }
  }

  private async consume(handle: Handle): Promise<void> {
    let failure: unknown
    try {
      for await (const frame of handle) {
        if (this.handle !== handle) return
        this.attempts = 0
        const entry = this.entries.get(keyId(frame.resourceKey))
        if (entry === undefined) continue
        if (frame.type === 'reset') {
          const state = frame.code === 'forbidden' ? 'forbidden' : frame.code === 'baseline-required' ? 'loading' : 'error'
          this.publish(entry, { state, ...(frame.code === undefined ? {} : { code: frame.code }) })
        } else if (frame.type === 'resourceError') {
          this.publish(entry, { ...entry.snapshot, state: 'error', ...(frame.code === undefined ? {} : { code: frame.code }) })
        } else if (frame.type === 'patch' && (entry.snapshot.epoch !== frame.epoch || entry.snapshot.revision !== frame.baseRevision)) {
          this.publish(entry, loading)
          this.retry(entry.key)
        } else if (frame.revision !== undefined) {
          this.publish(entry, { state: 'ready', value: frame.state, epoch: frame.epoch, revision: frame.revision, observedAt: frame.observedAt, fetchedAt: Date.now() })
        }
      }
    } catch (error) { failure = error }
    if (this.handle === handle) {
      delete this.handle
      this.failed(failure)
    }
  }

  private failed(error: unknown) {
    if (this.stopped || this.entries.size === 0) return
    const reason = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    const unauthorized = reason === 'connection/unauthorized' || reason === 'auth/unauthorized' || reason === 401 || reason === 403
    for (const entry of this.entries.values()) {
      if (entry.snapshot.state === 'forbidden') continue
      this.publish(entry, unauthorized ? { state: 'forbidden', code: 'forbidden' }
        : { ...entry.snapshot, state: entry.snapshot.value === undefined ? 'error' : 'stale', code: 'disconnected' })
    }
    if (!unauthorized) {
      const delay = Math.min(8000, 250 * 2 ** Math.min(5, this.attempts++)) * (0.75 + Math.random() * 0.5)
      this.retryTimer = setTimeout(() => { delete this.retryTimer; this.connect() }, delay)
    }
  }

  private disconnect() {
    clearTimeout(this.retryTimer)
    delete this.retryTimer
    const handle = this.handle
    delete this.handle
    handle?.dispose()
    this.attempts = 0
  }

  private publish(entry: Entry, snapshot: HostStateSnapshot) {
    entry.snapshot = snapshot
    for (const listener of entry.listeners) listener()
  }
}
