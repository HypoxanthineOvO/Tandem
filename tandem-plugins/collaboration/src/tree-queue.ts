/** Bounded, fair I/O admission. A caller cancels only its own wait unless no work remains. */
import { CollabReadError } from './tree-wire.ts'

type Priority = 'foreground' | 'background'
export interface TreeBuildRequest { rootId: string; parentId: string; priority: Priority; signal?: AbortSignal; retain?: boolean }
export interface BuildTiming { rootId: string; parentId: string; queueMs: number; executeMs: number; joined: number; result: 'ok' | 'cancelled' | 'timeout' | 'failed' }
interface QueueOptions { deadlineMs: number; buildMs: number; timing?: (timing: BuildTiming) => void }
interface Waiter { fulfill(value: unknown): void; fail(error: unknown): void }
interface Build {
  key: string; root: string; parent: string; priority: Priority; retained: boolean
  controller: AbortController; waiters: Set<Waiter>; joined: number; enqueued: number
  execute(signal: AbortSignal): Promise<unknown>
}

/** Round-robin roots within priority and at most one background slot globally. */
export class TreeBuildQueue {
  private readonly waiting: Build[] = []
  private readonly active = new Set<Build>()
  private readonly byRoot = new Map<string, number>()
  private readonly pending = new Map<string, Build>()
  private readonly completions = new Set<Promise<void>>()
  private readonly lastServed = new Map<string, number>()
  private turn = 0
  private background = 0
  private closed = false

  constructor(private readonly max: number, private readonly perRoot: number, private readonly maxWaiting: number,
    private readonly options: QueueOptions = { deadlineMs: 10000, buildMs: 30000 }) {}

  /** Join a build. The waiter signal never becomes the underlying read signal. */
  request<T>(request: TreeBuildRequest, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed || request.signal?.aborted) return Promise.reject(this.cancelled(request.signal))
    const key = JSON.stringify([request.rootId, request.parentId])
    let build = this.pending.get(key)
    if (!build) {
      if (this.waiting.length >= this.maxWaiting) return Promise.reject(new CollabReadError('collab-read-failed'))
      build = { key, root: request.rootId, parent: request.parentId, priority: request.priority, retained: false, controller: new AbortController(),
        waiters: new Set(), joined: 0, enqueued: performance.now(), execute: read }
      this.pending.set(key, build)
      this.waiting.push(build)
    } else if (request.priority === 'foreground' && this.waiting.includes(build)) build.priority = 'foreground'
    const entry = build
    const ownsWork = request.priority === 'background' || request.retain === true
    entry.retained ||= ownsWork
    entry.joined++
    const promise = new Promise<T>((resolve, reject) => {
      const clean = () => {
        if (timer !== undefined) clearTimeout(timer)
        request.signal?.removeEventListener('abort', abort)
        entry.waiters.delete(waiter)
      }
      const remove = (error: CollabReadError) => {
        clean(); reject(error)
        if (!entry.waiters.size && !entry.retained) this.stop(entry, error)
      }
      const waiter: Waiter = {
        // A root/parent/operation key identifies one result type for this owner.
        fulfill: value => { clean(); resolve(value as T) }, fail: error => { clean(); reject(error) },
      }
      const abort = () => remove(this.cancelled(request.signal))
      const timer = ownsWork ? undefined : setTimeout(() => remove(new CollabReadError('collab-timeout')), this.options.deadlineMs)
      entry.waiters.add(waiter)
      request.signal?.addEventListener('abort', abort, { once: true })
    })
    this.dispatch()
    return promise
  }

  private cancelled(signal?: AbortSignal) {
    return signal?.reason instanceof CollabReadError ? signal.reason : new CollabReadError('collab-cancelled')
  }

  private stop(build: Build, error: CollabReadError) {
    if (this.pending.get(build.key) === build) this.pending.delete(build.key)
    const position = this.waiting.indexOf(build)
    if (position !== -1) this.waiting.splice(position, 1)
    build.controller.abort(error)
    for (const waiter of build.waiters) waiter.fail(error)
    if (position !== -1) this.dispatch()
  }

  private dispatch() {
    while (this.active.size < this.max && !this.closed) {
      const activeKeys = new Set([...this.active].map(build => build.key))
      const admitted = (task: Build, priority: Priority) => task.priority === priority && !activeKeys.has(task.key)
        && (this.byRoot.get(task.root) ?? 0) < this.perRoot && (priority === 'foreground' || this.background === 0)
      const pick = (priority: Priority) => {
        let next: Build | undefined, oldest = Infinity
        for (const task of this.waiting) {
          const score = this.lastServed.get(task.root) ?? 0
          if (admitted(task, priority) && score < oldest) { oldest = score; next = task }
        }
        return next
      }
      const build = pick('foreground') ?? pick('background')
      if (!build) return
      this.waiting.splice(this.waiting.indexOf(build), 1)
      const { root, parent } = build
      this.lastServed.set(root, ++this.turn)
      this.byRoot.set(root, (this.byRoot.get(root) ?? 0) + 1)
      const background = build.priority === 'background'
      if (background) this.background++
      this.active.add(build)
      const started = performance.now()
      const timer = setTimeout(() => this.stop(build, new CollabReadError('collab-timeout')), this.options.buildMs)
      const completion = this.run(build).then(result => {
        this.options.timing?.({ rootId: root, parentId: parent, queueMs: started - build.enqueued,
          executeMs: performance.now() - started, joined: build.joined, result })
      }).finally(() => {
        clearTimeout(timer)
        this.active.delete(build)
        if (background) this.background--
        const count = this.byRoot.get(root) ?? 0
        if (count <= 1) {
          this.byRoot.delete(root)
          if (!this.waiting.some(candidate => candidate.root === root)) this.lastServed.delete(root)
        } else this.byRoot.set(root, count - 1)
        this.completions.delete(completion)
        this.dispatch()
      })
      this.completions.add(completion)
    }
  }

  private async run(build: Build): Promise<BuildTiming['result']> {
    const { signal } = build.controller
    try {
      const value = await build.execute(signal)
      signal.throwIfAborted()
      if (this.pending.get(build.key) === build) this.pending.delete(build.key)
      for (const waiter of build.waiters) waiter.fulfill(value)
      return 'ok'
    } catch (error) {
      if (this.pending.get(build.key) === build) this.pending.delete(build.key)
      for (const waiter of build.waiters) waiter.fail(signal.aborted ? signal.reason : error)
      if (!signal.aborted) return 'failed'
      return signal.reason instanceof CollabReadError && signal.reason.code === 'collab-timeout' ? 'timeout' : 'cancelled'
    }
  }

  stats() { return { waiting: this.waiting.length, active: this.active.size, waiters: [...this.pending.values()].reduce((n, build) => n + build.waiters.size, 0), background: this.background } }
  async whenIdle() { while (this.completions.size) await Promise.all(this.completions) }
  async close() {
    this.closed = true
    for (const build of new Set([...this.pending.values(), ...this.active])) this.stop(build, new CollabReadError('collab-cancelled'))
    await this.whenIdle()
  }
}
