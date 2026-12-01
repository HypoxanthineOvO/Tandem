import Gateway from '@deepseek-ai/dsh-api-gateway'
/** Disabled list indexing retains the legacy directory without derived storage or background work. */
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentDefault from '@deepseek-ai/dsh-agent-default-model'
import AttachmentStore from '../../../attachment/attachment-local/src/index.ts'
import Commands from '@deepseek-ai/dsh-commands'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '../../../credentials/credentials-local/src/index.ts'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import Fs from '@deepseek-ai/dsh-fs-local'
import Llm from '@deepseek-ai/dsh-llm'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import Typert from '@deepseek-ai/dsh-typert-registry'
import Workspaces from '@deepseek-ai/dsh-workspace'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import SessionController from '../src/index.ts'
import { ApiSessionList } from '../src/list.ts'
import { SessionListIndex } from '../src/list-index.ts'
import { createSessionTestRemote, installSessionReadTestServices } from './test-remote.ts'

const contexts: Context[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await Promise.all(contexts.splice(0).reverse().map(ctx => ctx.fiber.dispose()))
})

async function base(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjections)
  await installSessionReadTestServices(ctx)
  return ctx
}

describe('listIndex deployment switch', () => {
  it('defaults off and accepts an explicit opt-in', () => {
    expect(SessionController.Config({}).listIndex).toBe(false)
    expect(SessionController.Config({ listIndex: false }).listIndex).toBe(false)
    expect(SessionController.Config({ listIndex: true }).listIndex).toBe(true)
  })

  it('creates no index or timers for live changes and legacy page requests', async () => {
    const ctx = await base()
    vi.useFakeTimers()
    const interval = vi.spyOn(globalThis, 'setInterval')
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const immediate = vi.spyOn(globalThis, 'setImmediate')
    const list = new ApiSessionList(ctx, 100000)
    const session = ctx.sessions.create(SessionId('old-live'), { meta: { cwd: '/fixtures', createdAt: 1 } })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const rows = await list.list()
    expect(rows.map(row => row.sessionId)).toEqual([session.id])
    expect(ctx.get('sessionListIndex')).toBeUndefined()
    expect(interval).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(immediate).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(300000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([undefined, false])('serves a first cold library without any index, watch or index timer (listIndex=%s)', async (listIndex) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-list-index-off-'))
    const ctx = await base()
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'derived') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    for (const [id, at, origin] of [['cold-old', 1, undefined], ['cold-recent', Date.now(), undefined], ['cold-child', 1, 'subagent']] as const) {
      const writer = await ctx.sessionPersistence.create({
        id: SessionId(id), version: SESSION_FORMAT_VERSION, isSeeded: false, createdAt: at, cwd: '/fixtures',
        ...(origin ? { origin, parentSession: SessionId('cold-old') } : {}),
      })
      await writer.flush()
      await writer.close()
    }
    const openDomain = vi.spyOn(ctx.storageDomain, 'open')
    const openBody = vi.spyOn(ctx.sessionPersistence, 'open')
    const initialize = vi.spyOn(SessionListIndex.prototype, 'initialize')
    const start = vi.spyOn(SessionListIndex.prototype, 'start')
    const reconcile = vi.spyOn(SessionListIndex.prototype, 'reconcile')
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate'] })
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const immediate = vi.spyOn(globalThis, 'setImmediate')
    const remote = await createSessionTestRemote(ctx, {
      cwd: '/fixtures', defaultModelSelection: () => ({ provider: 'unused', model: 'unused' }),
      ...(listIndex === undefined ? {} : { listIndex }),
    })
    const legacy = await remote.list({})
    const recent = await remote.list({ mode: 'recent', includeTopology: true })
    const history = await remote.list({ mode: 'history', limit: 50 })
    expect(legacy.ok && legacy.value.items).toHaveLength(3)
    expect(recent).toEqual(legacy)
    expect(history).toEqual(legacy)
    expect(recent.ok && Object.keys(recent.value)).toEqual(['items'])
    expect(ctx.sessions.list()).toHaveLength(0)
    expect(openBody).not.toHaveBeenCalled()
    expect(openDomain).not.toHaveBeenCalled()
    expect(initialize).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(reconcile).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(immediate).not.toHaveBeenCalled()
    // The independent idle-writer reclamation interval is unchanged; the list adds none.
    expect(interval).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('paginates cold Session rows through the Loader-mounted Session Controller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-list-loader-'))
  const ctx = new Context()
  const signal = new AbortController().signal
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include, credentials: LocalCredentials, agent: AgentRegistry, defaults: AgentDefault,
    attachments: AttachmentStore, connection: Connection,
    commands: Commands, uploads: FileUploads, fs: Fs, llm: Llm, access: RemoteAccess, typert: Typert,
    sessions: SessionStore, projections: SessionProjections, persistence: Jsonl, storage: Storage,
    'storage-json': StorageJson, domains: StorageDomain, workspaces: Workspaces, gateway: Gateway, controller: SessionController,
  })
  const rows = [
    ...['agent', 'connection', 'commands', 'uploads', 'fs', 'llm', 'access', 'typert', 'gateway', 'sessions', 'storage']
      .map(name => ({ name: `cordis:${name}` })),
    { name: 'cordis:attachments', config: { dshHome: root } },
    { name: 'cordis:credentials', config: { path: join(root, 'fixture-credentials.yaml'), watch: false } },
    { name: 'cordis:defaults', config: { provider: 'unused', model: 'unused' } },
    { name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
    { name: 'cordis:storage-json', config: { root: join(root, 'derived') } },
    { name: 'cordis:domains', config: { backend: 'json' } },
    { name: 'cordis:workspaces' },
    { name: 'cordis:controller', config: { listIndex: true } },
  ]
  const path = join(root, 'cordis.yml')
  await writeFile(path, rows.map(row => `- ${JSON.stringify(row)}`).join('\n') + '\n')
  await ctx.loader.create({ name: 'cordis:projections' })
  await installSessionReadTestServices(ctx)
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  for (const row of ctx.loader.entries()) await row.fiber?.await()
  expect([...ctx.loader.entries()].filter(row => !row.disabled && !row.fiber).map(row => row.options.name)).toEqual([])
  for (const id of ['first', 'second']) {
    await using writer = await ctx.sessionPersistence.create({
      id: SessionId(id), version: SESSION_FORMAT_VERSION, isSeeded: false, createdAt: 1, cwd: root,
    })
    await writer.flush()
  }
  const controller = await vi.waitFor(() => {
    const service = ctx.get('sessionController')
    if (!service) {
      const state = [...ctx.loader.entries()].map(row => [row.options.name, row.fiber?.state])
      throw new Error(`Session Controller failed to mount: ${JSON.stringify(state)}`)
    }
    return service
  })
  expect(ctx.get('sessionListIndex')).toBeInstanceOf(SessionListIndex)
  const initial = await controller.list({ mode: 'all', limit: 1 }, signal)
  expect(initial.items.map(row => row.sessionId)).toEqual(['first'])
  if (!initial.nextCursor) throw new Error('no cursor for a two-row directory')
  const second = await controller.list({ mode: 'all', limit: 1, cursor: initial.nextCursor }, signal)
  expect(second.items.map(row => row.sessionId)).toEqual(['second'])
  expect(second.nextCursor).toBeUndefined()
  expect(ctx.sessions.list()).toEqual([])
  expect(ctx.agents.get(SessionId('second'))).toBeUndefined()
})
