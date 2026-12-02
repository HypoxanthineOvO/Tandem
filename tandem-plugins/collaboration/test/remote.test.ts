import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { createWebConnectionRpc } from '../../../packages/client/connection/src/client/rpc.ts'
import { CollaborationClient } from '../src/client/index.ts'
import type { CollabSnapshot } from '../src/collab-snapshot.ts'
import { registerRemote } from '../src/remote.ts'

class OfflineConnection extends Service {
  private readonly routes = new Map<string, (request: Request) => Promise<Response>>()
  private finishRegistration!: () => void
  readonly ready = new Promise<void>(resolve => { this.finishRegistration = resolve })
  readonly fetch = {
    register: ({ path, fetch }: { path: string; fetch(request: Request): Promise<Response> }) => {
      this.routes.set(path, fetch)
      if (path === '/api/collab.config') this.finishRegistration()
      return () => { this.routes.delete(path) }
    },
  }
  readonly rpc = createWebConnectionRpc(async (input, init) => {
    const request = new Request(new URL(input, 'http://fixture.invalid/'), init)
    const route = this.routes.get(new URL(request.url).pathname)
    assert.ok(route)
    return route(request)
  })
  constructor(ctx: Context) { super(ctx, 'connection') }
}

test('bad-envelope-first-open preserves a public business code without exposing Host details', { timeout: 3000 }, async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(OfflineConnection)
    const publicFailure = Object.assign(new Error('fixture: failed to read /private-fixture/saved.json'), { code: 'SESSION_QUERY_PERSISTENCE_FAILED' })
    let failure: Error | undefined = publicFailure
    const snapshot: CollabSnapshot = { revision: 1, at: 1, currentSessionId: 'main', rootId: 'main', nodes: {}, questions: [], source: 'host' }
    registerRemote(ctx, {
      config: { clientPollMs: 1000 },
      async poll() { if (failure) throw failure; return snapshot },
      async badge() { throw new Error('not used') },
      async action() { throw new Error('not used') },
    })
    const connection = ctx.get('connection') as OfflineConnection
    await connection.ready
    const rpc = connection.rpc
    const reply = await rpc.call('/api', 'collab.snapshot', { sessionId: 'main' })
    assert.deepEqual(reply, { ok: false, error: { code: 'SESSION_QUERY_PERSISTENCE_FAILED', message: 'Stored session data could not be read.', details: { retryable: true } } })
    await ctx.plugin(CollaborationClient)
    const source = (ctx.get('hypoCollaboration') as CollaborationClient).source('main')
    await assert.rejects(source.getSnapshot(), { code: 'SESSION_QUERY_PERSISTENCE_FAILED', message: 'Stored session data could not be read.', retryable: true })
    failure = Object.assign(new Error('fixture: bad /private-fixture/value'), { code: 'PRIVATE_FIXTURE_ONLY' })
    assert.deepEqual(await rpc.call('/api', 'collab.snapshot', { sessionId: 'main' }), {
      ok: false, error: { code: 'collab-operation-failed', message: 'The operation failed. Check the host diagnostics before retrying.', details: { retryable: true } },
    })
    failure = Object.assign(new Error('fixture: missing private session ID'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    assert.deepEqual(await rpc.call('/api', 'collab.snapshot', { sessionId: 'main' }), {
      ok: false, error: { code: 'SESSION_QUERY_SESSION_NOT_FOUND', message: 'The session could not be found.', details: { retryable: false } },
    })
    failure = undefined
    assert.deepEqual(await source.getSnapshot(), snapshot)
  } finally { await ctx.fiber.dispose() }
})

test('snapshot-abort-propagates to the Host read entry for snapshot, poll and badge', { timeout: 3000 }, async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(OfflineConnection)
    let entered!: (signal: AbortSignal | undefined) => void
    let finish!: () => void
    const read = async (signal?: AbortSignal): Promise<never> => {
      entered(signal)
      await new Promise<void>(resolve => { finish = resolve })
      throw new Error('Fixture read ended')
    }
    registerRemote(ctx, {
      config: { clientPollMs: 1000 },
      poll: (_id, _details, _revision, signal?: AbortSignal) => read(signal),
      badge: (_id, signal?: AbortSignal) => read(signal),
      async action() { throw new Error('not used') },
    })
    const connection = ctx.get('connection') as OfflineConnection
    await connection.ready
    for (const endpoint of ['snapshot', 'poll', 'badge']) {
      const arrival = new Promise<AbortSignal | undefined>(resolve => { entered = resolve })
      const controller = new AbortController()
      const pending = connection.rpc.call('/api', `collab.${endpoint}`, { sessionId: 'main' }, controller.signal)
      const hostSignal = await arrival
      try {
        assert.ok(hostSignal, `${endpoint} must pass the request signal to the Host`)
        assert.equal(hostSignal.aborted, false)
        controller.abort(new DOMException('Fixture client disconnected', 'AbortError'))
        assert.equal(hostSignal.reason, controller.signal.reason)
      } finally {
        finish()
        await pending.catch(() => { /* The cancelled caller receives its abort reason. */ })
      }
    }
  } finally { await ctx.fiber.dispose() }
})
