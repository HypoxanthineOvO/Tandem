import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { type RawData } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Remote, TypertRemoteService, type RemoteStream } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import HostStateService from '../../remotes/src/host-state.ts'
import type { HostStateFrame } from '../../remotes/src/host-state-types.ts'
import type { HostStateCommand } from '@deepseek-ai/dsh-typert-protocol'
import { browserCookie, provideBrowserCredentials } from './browser-credentials.ts'
import { ownerPeer } from './peer.ts'

/** The smallest Remote stream that reads its uplink: every carrier has to serve it alike. */
class EchoService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'echo', { namespace: 'echo' })
  }

  @Remote({ mode: 'stream' })
  async *echo(prefix: string, signal: AbortSignal): RemoteStream<string, string> {
    const invocation = this.ctx.invocation
    if (invocation === undefined) throw new Error('echo ran outside a Remote call')
    for await (const item of invocation.uplink<string>()) {
      signal.throwIfAborted()
      yield `${prefix}${item}`
    }
  }
}

const roots: Context[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

describe('the echo stream on each carrier', () => {
  it('echoes uplink items through the in-process carrier', async () => {
    const ctx = await setup(false)
    const replies = await ctx.typertGateway.stream({
      peer: ownerPeer(ctx),
      namespace: 'echo', method: 'echo', args: { prefix: '> ' }, uplink: items(['a', 'b']),
    })
    await expect(collect(replies)).resolves.toEqual(['> a', '> b'])
  })

  it('echoes uplink frames through the WebSocket carrier', async () => {
    const ctx = await setup(true)
    const socket = new WebSocket(`ws://127.0.0.1:${String(ctx.webServer.port)}/api/remote.mux`, {
      headers: { cookie: await browserCookie(ctx) },
    })
    await once(socket, 'open')
    const frames: unknown[] = []
    socket.on('message', (data) => { frames.push(JSON.parse(rawText(data))) })
    socket.send(JSON.stringify({ type: 'open', streamId: 'echo', endpoint: 'echo/echo', payload: { args: { prefix: '> ' } } }))
    socket.send(JSON.stringify({ type: 'item', streamId: 'echo', value: 'a' }))
    socket.send(JSON.stringify({ type: 'item', streamId: 'echo', value: 'b' }))
    socket.send(JSON.stringify({ type: 'end', streamId: 'echo' }))
    await vi.waitFor(() => {
      expect(frames).toEqual([
        { type: 'item', streamId: 'echo', value: '> a' },
        { type: 'item', streamId: 'echo', value: '> b' },
        { type: 'end', streamId: 'echo' },
      ])
    })
    socket.close()
    await once(socket, 'close')
  })
})

describe('scoped application status on the authenticated mux', () => {
  it('status-multiplex-30s: one mux per tab and no repeated status reads while idle', async () => {
    const ctx = await setup(true)
    await ctx.plugin(HostStateService)
    const keys = [
      { kind: 'vault.status', scope: 'profile' },
      { kind: 'continuity.status', scope: 'viewer' },
      { kind: 'privateBrowser.health', scope: 'profile' },
    ]
    const legacy = new Map([['/api/vault/status', 0], ['/api/continuityStatus', 0], ['/api/private-browser/status', 0]])
    for (const [path] of legacy) ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler(_req, res) {
      legacy.set(path, (legacy.get(path) ?? 0) + 1)
      res.writeHead(200).end('{}')
    } }))
    const reads = new Map<string, number>()
    const disposers = keys.map(key => ctx.hostState.register({ kind: key.kind, authorize: scope => scope === key.scope,
      read: () => { reads.set(key.kind, (reads.get(key.kind) ?? 0) + 1); return { state: { ready: true } } }, observe: () => () => {} }))
    const sockets: WebSocket[] = []
    const counts = [0, 0]
    try {
      for (const [index] of counts.entries()) {
        const socket = new WebSocket(`ws://127.0.0.1:${String(ctx.webServer.port)}/api/remote.mux`, {
          headers: { cookie: await browserCookie(ctx) },
        })
        sockets.push(socket)
        socket.on('message', (data) => {
          const wire = JSON.parse(rawText(data)) as { type: string; value?: HostStateFrame }
          if (wire.type === 'item' && wire.value?.type === 'baseline') counts[index] = (counts[index] ?? 0) + 1
        })
        await once(socket, 'open')
        socket.send(JSON.stringify({ type: 'open', streamId: 'status', endpoint: 'hostState/follow', payload: { args: {} } }))
        socket.send(JSON.stringify({ type: 'item', streamId: 'status', value: { type: 'subscribe', keys } }))
      }
      await vi.waitFor(() => expect(counts).toEqual([3, 3]))
      const windowMs = process.env.DSH_STATUS_MEASURE_30S === '1' ? 30_000 : 100
      const start = performance.now()
      await new Promise<void>(resolve => setTimeout(resolve, windowMs))
      expect([...reads.values()]).toEqual([1, 1, 1])
      expect([...legacy.values()]).toEqual([0, 0, 0])
      if (windowMs === 30_000) console.log(JSON.stringify({ windowMs: Math.round(performance.now() - start),
        perKeyOwnerReads: [...reads], legacyRequests: [...legacy], baselines: counts }))
    } finally {
      for (const socket of sockets) socket.terminate()
      for (const dispose of disposers) dispose()
    }
  }, 45_000)

  it('status-post-commit: isolates keys, shares prepared facts and releases disconnected leases', async () => {
    const ctx = await setup(true)
    await ctx.plugin(HostStateService)
    let allowed = true
    let reads = 0
    let value = 'first'
    const owners = new Map<string, () => void>()
    const remove = ctx.hostState.register({ kind: 'continuity.status', authorize: scope => allowed || scope !== 'a',
      read: (scope) => { reads++; return { state: { scope, value } } },
      observe: (scope, changed) => { owners.set(scope, changed); return () => { owners.delete(scope) } } })
    const sessions = await Promise.all([subscribe('a'), subscribe('a'), subscribe('b')])
    try {
      await vi.waitFor(() => expect(sessions.map(item => item.frames[0]?.type)).toEqual(['baseline', 'baseline', 'baseline']))
      expect(reads).toBe(2)
      value = 'changed but not committed'
      expect(sessions.map(item => item.frames.length)).toEqual([1, 1, 1])
      owners.get('a')?.()
      await vi.waitFor(() => expect(sessions.slice(0, 2).map(item => item.frames[1]?.type)).toEqual(['patch', 'patch']))
      expect(sessions[0]?.frames[1]).toMatchObject({ state: { scope: 'a', value }, baseRevision: 1, revision: 2 })
      expect(sessions[2]?.frames).toHaveLength(1)
      expect(reads).toBe(3)
      sessions[0]?.send({ type: 'unsubscribe', keys: [{ kind: 'continuity.status', scope: 'a' }] })
      sessions[0]?.socket.close()
      await once(sessions[0]!.socket, 'close')
      expect(owners.has('a')).toBe(true)
      const reconnect = await subscribe('a')
      sessions.push(reconnect)
      await vi.waitFor(() => expect(reconnect.frames[0]).toMatchObject({ type: 'baseline', revision: 2 }))
      expect(reads).toBe(3)
      allowed = false
      owners.get('a')?.()
      await vi.waitFor(() => expect(reconnect.frames[1]).toMatchObject({ type: 'reset', code: 'forbidden' }))
      expect(sessions[2]?.frames).toHaveLength(1)
      expect(owners.has('a')).toBe(false)
    } finally {
      remove()
      for (const { socket } of sessions) socket.terminate()
    }

    async function subscribe(scope: string) {
      const socket = new WebSocket(`ws://127.0.0.1:${String(ctx.webServer.port)}/api/remote.mux`, {
        headers: { cookie: await browserCookie(ctx) },
      })
      const frames: HostStateFrame[] = []
      socket.on('message', (data) => {
        const frame = JSON.parse(rawText(data)) as { type: string; value: HostStateFrame }
        if (frame.type === 'item') frames.push(frame.value)
      })
      await once(socket, 'open')
      socket.send(JSON.stringify({ type: 'open', streamId: 'status', endpoint: 'hostState/follow', payload: { args: {} } }))
      const send = (value: HostStateCommand) => socket.send(JSON.stringify({ type: 'item', streamId: 'status', value }))
      send({ type: 'subscribe', keys: [{ kind: 'continuity.status', scope }] })
      return { socket, frames, send }
    }
  })
})

async function setup(transport: boolean): Promise<Context> {
  const ctx = new Context()
  roots.push(ctx)
  if (transport) {
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    provideBrowserCredentials(ctx)
  }
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService, {})
  if (transport) await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(EchoService)
  return ctx
}

async function *items<T>(values: readonly T[]): AsyncIterable<T> {
  for (const value of values) yield value
}

async function collect(source: AsyncIterable<unknown>): Promise<unknown[]> {
  const values: unknown[] = []
  for await (const value of source) values.push(value)
  return values
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}
