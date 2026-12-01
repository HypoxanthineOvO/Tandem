import { ReadableStream } from 'node:stream/web'
import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import type { HostStateCommand, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { HostStateAdapter, HostStateKey } from '@deepseek-ai/dsh-typert-protocol/types'
import { expect, it, vi } from 'vitest'
import HostStateService from '../src/host-state.ts'

it('does not serve an old baseline to another owner connection after a shared read fails', async () => {
  const ctx = new Context()
  const key = { kind: 'example.status', scope: 'profile' }
  let invalidate: () => void = () => { throw new Error('fixture watch is not active') }
  const read = vi.fn(() => ({ state: { value: 'previous' } }))
  await ctx.plugin(HostStateService)
  const unregister = ctx.hostState.register({
    kind: key.kind,
    authorize: scope => scope === key.scope,
    read,
    observe(_scope, changed) {
      invalidate = changed
      return () => {}
    },
  })
  const a = connect(ctx, key)
  const b = connect(ctx, key)
  try {
    a.subscribe()
    await expect(a.frames.next()).resolves.toMatchObject({
      done: false, value: { type: 'baseline', revision: 1, state: { value: 'previous' } },
    })

    read.mockImplementation(() => { throw new Error('read failed') })
    invalidate()
    await expect(a.frames.next()).resolves.toMatchObject({
      done: false, value: { type: 'resourceError', code: 'read-failed' },
    })
    expect(read).toHaveBeenCalledTimes(2)

    // A holds the shared watch while B subscribes to the same key.
    b.subscribe()
    await expect(b.frames.next()).resolves.toMatchObject({
      done: false, value: { type: 'resourceError', code: 'read-failed' },
    })
    expect(read).toHaveBeenCalledTimes(3)

    read.mockReturnValue({ state: { value: 'recovered' } })
    b.subscribe()
    await expect(b.frames.next()).resolves.toMatchObject({
      done: false, value: { type: 'baseline', revision: 2, state: { value: 'recovered' } },
    })
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    await Promise.all([a.close(), b.close()])
    unregister()
    await ctx.fiber.dispose()
  }

})

it('explicit retry re-reads even when another connection retains a successful baseline', async () => {
  const ctx = new Context(), key = { kind: 'example.status', scope: 'profile' }
  await ctx.plugin(HostStateService)
  const read = vi.fn(() => ({ state: { stale: true } }))
  const unregister = ctx.hostState.register({ kind: key.kind, authorize: () => true, observe: () => () => {}, read })
  const a = connect(ctx, key), b = connect(ctx, key)
  try {
    a.subscribe()
    await expect(a.frames.next()).resolves.toMatchObject({ value: { type: 'baseline', state: { stale: true } } })
    b.subscribe()
    await expect(b.frames.next()).resolves.toMatchObject({ value: { type: 'baseline', state: { stale: true } } })
    expect(read).toHaveBeenCalledTimes(1)
    read.mockReturnValue({ state: { stale: false } })
    b.subscribe()
    await expect(b.frames.next()).resolves.toMatchObject({ value: { type: 'baseline', revision: 2, state: { stale: false } } })
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    await Promise.all([a.close(), b.close()])
    unregister()
    await ctx.fiber.dispose()
  }
})

const failures = [
  { code: 'authorize-failed', overrides: { authorize: () => { throw new Error('authorization unavailable') } } },
  { code: 'authorize-timeout', overrides: { authorize: () => { throw new DOMException('deadline', 'TimeoutError') } } },
  { code: 'read-timeout', overrides: { read: () => { throw new DOMException('deadline', 'TimeoutError') } } },
  { code: 'frame-too-large', overrides: { read: () => ({ state: 'x'.repeat(128 * 1024) }) } },
] satisfies { code: string; overrides: Partial<HostStateAdapter> }[]

it.each(failures)('reports $code without delivering state or a provider exception', async ({ code, overrides }) => {
  const ctx = new Context(), key = { kind: 'example.status', scope: 'profile' }
  await ctx.plugin(HostStateService)
  const unregister = ctx.hostState.register({ kind: key.kind, authorize: () => true, observe: () => () => {}, read: () => ({ state: true }), ...overrides })
  const connection = connect(ctx, key)
  try {
    connection.subscribe()
    const frame = await connection.frames.next()
    expect(frame).toMatchObject({ done: false, value: { type: 'resourceError', code } })
    expect(frame.value).not.toHaveProperty('state')
  } finally {
    await connection.close()
    unregister()
    await ctx.fiber.dispose()
  }
})

function connect(ctx: Context, key: HostStateKey) {
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const abort = new AbortController()
  let send: (command: HostStateCommand) => void
  let end: () => void
  const uplink = new ReadableStream<HostStateCommand>({
    start(controller) {
      send = command => controller.enqueue(command)
      end = () => controller.close()
    },
  })
  const invocation: RemoteInvocation = {
    request: { namespace: 'hostState', method: 'follow', args: {} },
    service: 'hostState', peer, signal: abort.signal,
    uplink: <In>() => uplink as AsyncIterable<In>,
  }
  const service = ctx.extend({ invocation }).get('hostState')
  if (!(service instanceof HostStateService)) throw new Error('fixture Host state service is missing')
  const frames = service.follow(abort.signal)[Symbol.asyncIterator]()
  return {
    subscribe: () => send({ type: 'subscribe', keys: [key] }),
    frames,
    async close() {
      abort.abort()
      end()
      await frames.return?.()
      await peer.dispose()
    },
  }
}
