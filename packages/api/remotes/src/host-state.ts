/** Share authorized status reads without placing domain rules in the mux. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type { HostStateFrame } from './host-state-types.ts'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { Remote, TypertRemoteService, type RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import type { HostStateAdapter, HostStateCommand, HostStateCursor, HostStateKey, HostStateRegistry, HostStateSubscription } from '@deepseek-ai/dsh-typert-protocol/types'

const MAX_KEYS = 32
const MAX_FRAME_BYTES = 128 * 1024
const READ_DEADLINE_MS = 15_000

interface Snapshot extends HostStateCursor {
  readonly observedAt: number
  readonly state: JsonValue
}

interface Watch {
  readonly key: HostStateKey
  readonly adapter: HostStateAdapter
  readonly life: AbortController
  readonly notify: Set<(frame?: Terminal) => void>
  readonly epoch: string
  stop?: () => void
  pending?: Promise<Snapshot>
  current?: Snapshot
  serialized?: string
  dirty: boolean
  authorityRevision: number
  reauthorizing?: Promise<void>
}

type Terminal = 'forbidden' | 'unavailable'
type ReadFailure = 'read-failed' | 'read-timeout' | 'invalid-json-state' | 'frame-too-large'
type Failure = Terminal | ReadFailure | 'authorize-failed' | 'authorize-timeout' | 'observe-failed'
class StateReadError extends Error {
  constructor(readonly code: ReadFailure) { super(code) }
}
interface Prepared {
  readonly snapshot?: Snapshot
  readonly watch?: Watch
  readonly authorityRevision?: number
  readonly failure?: Failure
}

interface FollowLease {
  readonly key: HostStateKey
  readonly life: AbortController
  release?: () => void
  cursor?: HostStateCursor
  delivered: boolean
  terminal?: Terminal
  preparing: boolean
}

/** The authorization and read options are /scope only; no wire caller can select another principal. */
export default class HostStateService extends TypertRemoteService implements HostStateRegistry {
  private readonly adapters = new Map<string, HostStateAdapter>()
  private readonly watches = new Map<string, Watch>()

  constructor(ctx: Context) {
    super(ctx, 'hostState', { namespace: 'hostState' })
    ctx.on('session/visibility-changed', sessionId => this.reauthorize(sessionId))
    ctx.on('session/disposed', session => this.reauthorize(session.id))
    ctx.on('session/created', session => this.reauthorize(session.id))
  }

  register(adapter: HostStateAdapter): () => void {
    if (this.adapters.has(adapter.kind)) throw new Error(`hostState: duplicate provider ${adapter.kind}`)
    this.adapters.set(adapter.kind, adapter)
    return () => {
      if (this.adapters.get(adapter.kind) !== adapter) return
      this.adapters.delete(adapter.kind)
      for (const watch of this.watches.values()) {
        if (watch.adapter !== adapter) continue
        for (const notify of watch.notify) notify('unavailable')
        this.drop(watch)
      }
    }
  }

  private reauthorize(sessionId: string): void {
    for (const watch of this.watches.values()) {
      const sessions = watch.adapter.sessionAuthority?.(watch.key.scope)
      if (sessions !== 'any' && !sessions?.includes(sessionId)) continue
      const revision = ++watch.authorityRevision
      const leases = [...watch.notify]
      const check = this.checkAuthority(watch)
      watch.reauthorizing = check.then((allowed) => {
        if (watch.life.signal.aborted) return
        if (allowed === false) {
          // A later restore must not resurrect leases that crossed the revoked generation.
          for (const notify of leases) if (watch.notify.has(notify)) notify('forbidden')
        } else if (watch.authorityRevision === revision) {
          for (const notify of watch.notify) notify()
        }
      }).finally(() => {
        if (watch.authorityRevision === revision) delete watch.reauthorizing
      })
    }
  }

  private async checkAuthority(watch: Watch): Promise<boolean | undefined> {
    const signal = AbortSignal.any([watch.life.signal, AbortSignal.timeout(READ_DEADLINE_MS)])
    try { return await abortable(watch.adapter.authorize(watch.key.scope, signal), signal) }
    catch { return undefined }
  }

  /**
   * Follow bounded sets of independently authorized application resources on one logical stream.
   * @param signal - lifetime of this authenticated Remote stream.
   * @returns baseline and replacement frames, or failures isolated to one key.
   * A failed shared read requires another read before serving a snapshot for that key.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): RemoteStream<HostStateFrame, HostStateCommand> {
    const invocation = this.ctx.invocation
    if (invocation?.peer.principal.kind !== 'owner') return
    const life = new AbortController()
    const stream = AbortSignal.any([signal, life.signal])
    const active = new Map<string, FollowLease>()
    const ready = new Set<FollowLease>()
    const prepared = new Map<FollowLease, Prepared>()
    let tasks = 0
    let wake = Promise.withResolvers<void>()
    const notify = (lease: FollowLease, terminal?: Terminal) => {
      if (lease.life.signal.aborted) return
      if (terminal !== undefined) {
        lease.terminal = terminal
        prepared.set(lease, { failure: terminal })
      } else ready.add(lease)
      wake.resolve()
    }
    const stop = (lease: FollowLease) => {
      lease.life.abort()
      lease.release?.()
      active.delete(keyId(lease.key))
      ready.delete(lease)
      prepared.delete(lease)
    }
    const begin = (key: HostStateSubscription): void => {
      const id = keyId(key)
      const previous = active.get(id)
      if (previous !== undefined) {
        stop(previous)
        // An explicit retry omits the cursor. Another connection may keep the
        // shared cache alive, but it must not satisfy this read from cache.
        const shared = this.watches.get(id)
        if (shared !== undefined && key.cursor === undefined) shared.dirty = true
      }
      if (active.size >= MAX_KEYS) return
      const lease: FollowLease = { key: { kind: key.kind, scope: key.scope }, life: new AbortController(),
        delivered: false, preparing: false,
        ...(key.cursor === undefined ? {} : { cursor: key.cursor }) }
      active.set(id, lease)
      notify(lease)
    }
    const commands = invocation.uplink<HostStateCommand>()
    let ending = false
    const pump = async () => {
      try {
        for await (const command of commands) {
          if (stream.aborted) return
          for (const key of command.keys.slice(0, MAX_KEYS)) {
            if (!validKey(key)) continue
            if (command.type === 'subscribe') begin(key)
            else {
              const lease = active.get(keyId(key))
              if (lease !== undefined) stop(lease)
            }
          }
        }
      } finally { ending = true; wake.resolve() }
    }
    const abort = () => wake.resolve()
    stream.addEventListener('abort', abort, { once: true })
    void pump().catch(() => life.abort())
    const prepare = async (lease: FollowLease): Promise<Prepared> => {
      const key = lease.key
      const adapter = this.adapters.get(key.kind)
      const deadline = AbortSignal.timeout(READ_DEADLINE_MS)
      const leaseSignal = AbortSignal.any([stream, lease.life.signal, deadline])
      const started = performance.now()
      let stage: 'authorize-before' | 'observe' | 'reauthorize' | 'read' | 'authorize-after' = 'authorize-before'
      try {
        if (lease.terminal !== undefined) return { failure: lease.terminal }
        if (adapter === undefined) return { failure: 'unavailable' }
        if (!await abortable(adapter.authorize(key.scope, leaseSignal), leaseSignal)) return { failure: 'forbidden' }
        if (leaseSignal.aborted || this.adapters.get(key.kind) !== adapter) return { failure: 'unavailable' }
        stage = 'observe'
        const watch = this.watch(adapter, key)
        if (lease.release === undefined) {
          const update = (terminal?: Terminal) => notify(lease, terminal)
          watch.notify.add(update)
          lease.release = () => {
            watch.notify.delete(update)
            if (watch.notify.size === 0) this.drop(watch)
          }
        }
        stage = 'reauthorize'
        if (watch.reauthorizing !== undefined) await abortable(watch.reauthorizing, leaseSignal)
        const authorityRevision = watch.authorityRevision
        stage = 'read'
        const snapshot = await abortable(this.read(watch), leaseSignal)
        stage = 'authorize-after'
        return await abortable(adapter.authorize(key.scope, leaseSignal), leaseSignal)
          ? { snapshot, watch, authorityRevision } : { failure: 'forbidden' }
      } catch (error) {
        if (stream.aborted || lease.life.signal.aborted) return { failure: 'unavailable' }
        const timedOut = deadline.aborted || (error instanceof DOMException && error.name === 'TimeoutError')
        const failure: Failure = stage === 'read' ? error instanceof StateReadError ? error.code : timedOut ? 'read-timeout' : 'read-failed'
          : stage === 'observe' ? 'observe-failed' : timedOut ? 'authorize-timeout' : 'authorize-failed'
        this.ctx.logger.debug('host-state resource failure kind=%s stage=%s code=%s elapsedMs=%s', key.kind, stage, failure, (performance.now() - started).toFixed(2))
        return { failure }
      }
    }
    try {
      while (!stream.aborted) {
        for (const lease of ready) {
          if (lease.preparing || prepared.has(lease)) continue
          ready.delete(lease)
          lease.preparing = true
          tasks++
          void prepare(lease).then((result) => {
            tasks--
            lease.preparing = false
            if (!lease.life.signal.aborted && lease.terminal === undefined) prepared.set(lease, result)
            wake.resolve()
          })
        }
        const next = prepared.entries().next()
        if (next.done) {
          if (ending && tasks === 0) return
          await wake.promise
          wake = Promise.withResolvers<void>()
          continue
        }
        const [lease, result] = next.value
        prepared.delete(lease)
        if (stream.aborted || lease.life.signal.aborted) continue
        const { key } = lease
        const { snapshot } = result
        const failure = lease.terminal ?? result.failure
        if (failure === undefined && result.watch !== undefined
          && (result.watch.reauthorizing !== undefined || result.watch.authorityRevision !== result.authorityRevision)) {
          notify(lease)
          continue
        }
        const epoch = snapshot?.epoch ?? lease.cursor?.epoch ?? ''
        if (failure !== undefined || snapshot === undefined) {
          const terminal = failure === 'forbidden' || failure === 'unavailable'
          if (terminal) stop(lease)
          yield { type: terminal ? 'reset' : 'resourceError', resourceKey: key, epoch, observedAt: Date.now(), code: failure ?? 'read-failed' }
          continue
        }
        if (lease.cursor !== undefined && (lease.cursor.epoch !== snapshot.epoch || lease.cursor.revision > snapshot.revision)) {
          delete lease.cursor
          lease.delivered = false
          notify(lease)
          yield { type: 'reset', resourceKey: key, epoch, observedAt: snapshot.observedAt, code: 'baseline-required' }
          continue
        }
        if (lease.delivered && lease.cursor?.revision === snapshot.revision) continue
        const baseRevision = lease.delivered ? lease.cursor?.revision : undefined
        lease.cursor = { epoch, revision: snapshot.revision }
        lease.delivered = true
        yield { type: baseRevision === undefined ? 'baseline' : 'patch', resourceKey: key, ...snapshot,
          ...(baseRevision === undefined ? {} : { baseRevision }) }
      }
    } finally {
      life.abort()
      stream.removeEventListener('abort', abort)
      for (const lease of active.values()) stop(lease)
    }
  }

  private watch(adapter: HostStateAdapter, key: HostStateKey): Watch {
    const id = keyId(key)
    const previous = this.watches.get(id)
    if (previous !== undefined) return previous
    const watch: Watch = { key, adapter, epoch: randomUUID(), life: new AbortController(),
      notify: new Set(), dirty: true, authorityRevision: 0 }
    watch.stop = adapter.observe(key.scope, () => {
      watch.dirty = true
      for (const notify of watch.notify) notify()
    })
    this.watches.set(id, watch)
    return watch
  }

  private drop(watch: Watch): void {
    if (this.watches.get(keyId(watch.key)) !== watch) return
    this.watches.delete(keyId(watch.key))
    watch.life.abort()
    watch.stop?.()
  }

  private read(watch: Watch): Promise<Snapshot> {
    if (watch.pending !== undefined) return watch.pending
    if (!watch.dirty && watch.current !== undefined) return Promise.resolve(watch.current)
    watch.pending = Promise.resolve().then(async () => {
      do {
        watch.dirty = false
        const deadline = AbortSignal.timeout(READ_DEADLINE_MS)
        const signal = AbortSignal.any([watch.life.signal, deadline])
        const value = await abortable(watch.adapter.read(watch.key.scope, signal), signal).catch((error: unknown) => {
          if (deadline.aborted && !watch.life.signal.aborted) throw new StateReadError('read-timeout')
          throw error
        })
        if (!isJsonValue(value.state)) throw new StateReadError('invalid-json-state')
        const serialized = JSON.stringify(value.state)
        const epoch = value.epoch ?? watch.epoch
        const current = watch.current
        const revision = value.revision ?? (current === undefined ? 1 : current.revision + (watch.serialized === serialized ? 0 : 1))
        if (current?.epoch === epoch && current.revision >= revision && !watch.dirty) return current
        const snapshot: Snapshot = { state: value.state as JsonValue, epoch, revision, observedAt: Date.now() }
        if (Buffer.byteLength(JSON.stringify({ type: 'patch', resourceKey: watch.key, baseRevision: revision, ...snapshot })) > MAX_FRAME_BYTES) {
          throw new StateReadError('frame-too-large')
        }
        if (!watch.dirty) {
          watch.serialized = serialized
          watch.current = snapshot
          return snapshot
        }
      } while (!watch.life.signal.aborted)
      throw watch.life.signal.reason
    }).catch((error: unknown) => {
      watch.dirty = true
      throw error
    }).finally(() => { delete watch.pending })
    return watch.pending
  }
}

function keyId(key: HostStateKey): string { return JSON.stringify([key.kind, key.scope]) }

function validKey(key: HostStateKey): boolean {
  return typeof key.kind === 'string' && /^[a-z][a-zA-Z0-9.]{0,63}$/u.test(key.kind)
    && typeof key.scope === 'string' && key.scope.length > 0 && key.scope.length <= 1024
}

async function abortable<T>(value: T | Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const cancel = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([value, aborted.promise]) }
  finally { signal.removeEventListener('abort', cancel) }
}
