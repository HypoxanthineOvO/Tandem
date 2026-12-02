import { executeTool } from './execute-tool.ts'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as VaultPlugin from '../src/index.ts'
import { VaultController } from '../src/client/controller.ts'
import { VaultClient } from '../src/client/rpc.ts'
import { EntryIdSchema } from '../src/contract/common.ts'
import { VaultPolicySchema, type VaultPolicy } from '../src/contract/config-schema.ts'
import { defaultPassbridgeSocketPath } from '../src/daemon/passbridge.ts'
import { callUnixJsonRpc, DaemonRpcError } from '../src/daemon/rpc.ts'
import type { TypedEntry } from '../src/contract/entries.ts'
import { AuditEventSchema, type AuditEvent, type UserEntryMetadata } from '../src/contract/public.ts'
import { VAULT_PROMPT_KIND } from '../src/contract/user.ts'

const repo = process.env.PASSBRIDGE_ROOT
const daemonEntry = join(repo ?? '', 'packages', 'passbridge', 'dist', 'cli.js')
const upstreamIndex = join(repo ?? '', 'packages', 'passbridge', 'dist', 'index.js')
const keepass = '/usr/bin/keepassxc-cli'
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  const errors: unknown[] = []
  try {
    for (const dispose of cleanups.splice(0).reverse()) {
      try { await dispose() } catch (error) { errors.push(error) }
    }
  } finally {
    vi.unstubAllEnvs()
  }
  if (errors.length) throw new AggregateError(errors, 'PassBridge fixture cleanup failed')
})

async function startPassBridge({ auditEnabled = true, idleLockSeconds = 300 } = {}) {
  const dir = mkdtempSync('/tmp/pb-dsh-')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const configHome = join(dir, 'config')
  const stateHome = join(dir, 'state')
  const runtimeDir = join(dir, 'run')
  for (const path of [configHome, stateHome, runtimeDir, join(configHome, 'passbridge')]) mkdirSync(path, { mode: 0o700 })
  const database = join(dir, 'test.kdbx')
  const config = join(configHome, 'passbridge', 'config.json')
  const socketPath = join(runtimeDir, 'passbridge', 'api.sock')
  const master = 'synthetic-test-master-' + randomUUID()
  const created = spawnSync(keepass, ['db-create', '-q', '-p', '-t', '100', database], {
    input: `${master}\n${master}\n`, stdio: ['pipe', 'ignore', 'ignore'], timeout: 10_000,
  })
  if (created.status !== 0) throw new Error(`KeePassXC fixture creation exited with ${created.status ?? created.signal ?? 'spawn error'}`)
  chmodSync(database, 0o600)
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1, database: { path: database, autoUnlock: false, idleLockSeconds }, keyring: 'none',
    audit: { enabled: auditEnabled, maxBytes: 1024 * 1024 },
  }), { mode: 0o600 })
  vi.stubEnv('XDG_CONFIG_HOME', configHome)
  vi.stubEnv('XDG_STATE_HOME', stateHome)
  vi.stubEnv('XDG_RUNTIME_DIR', runtimeDir)
  vi.stubEnv('PASSBRIDGE_CONFIG', undefined)
  vi.stubEnv('PASSBRIDGE_SOCKET', socketPath)
  const child = spawn(process.execPath, [daemonEntry, 'daemon'], {
    cwd: repo, stdio: 'ignore', env: { ...process.env, PASSBRIDGE_KEEPASSXC_CLI: keepass },
  })
  let childResult: string | undefined
  const exited = new Promise<void>(resolve => {
    child.once('error', error => { childResult = (error as NodeJS.ErrnoException).code ?? 'spawn error'; resolve() })
    child.once('close', (code, signal) => { childResult = String(code ?? signal); resolve() })
  })
  cleanups.push(async () => {
    child.kill('SIGTERM')
    const kill = setTimeout(() => child.kill('SIGKILL'), 2_000)
    try { await exited } finally { clearTimeout(kill) }
  })
  const client = new VaultPlugin.PassBridgeCompatClient({ socketPath, timeoutMs: 10_000 })
  cleanups.push(() => client.dispose())
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (childResult !== undefined) throw new Error(`PassBridge startup exited with ${childResult}`)
    if (existsSync(socketPath) && (statSync(socketPath).mode & 0o777) === 0o600) {
      try {
        await client.status(AbortSignal.timeout(750))
        return { database, socketPath, client, master, config }
      } catch (error) {
        if (!(error instanceof DaemonRpcError) || !['VAULT_UNAVAILABLE', 'OPERATION_CANCELLED'].includes(error.code)) throw error
      }
    }
    await delay(25)
  }
  throw new Error('PassBridge did not become ready')
}

async function mount(fixture: { socketPath: string }, withAgents = false, auto = false) {
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  if (withAgents) {
    const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('@deepseek-ai/dsh-agent-loop-testkit')
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
  }
  const routes = new Map<string, (request: Request, peer: object) => Promise<Response>>()
  const peer = {}
  ctx.provide('connection', { browserPeer: peer, fetch: {
    register(route: { path: string; fetch: (request: Request, peer: object) => Promise<Response> }) {
      routes.set(route.path, route.fetch)
      return () => { routes.delete(route.path) }
    },
  } })
  interface PromptObserver {
    kind: string
    observe(scope: string, changed: () => void): () => void
  }
  let prompts: PromptObserver | undefined
  ctx.provide('hostState', {
    register(candidate: PromptObserver) {
      if (candidate.kind === VAULT_PROMPT_KIND) prompts = candidate
      return () => { if (prompts === candidate) prompts = undefined }
    },
  })
  if (auto) await VaultPlugin.apply(ctx, { mode: 'daemon' })
  else await VaultPlugin.apply(ctx, { mode: 'daemon', socketPath: fixture.socketPath,
    vault: { backend: { database: '/legacy/backend.kdbx', vaultId: randomUUID() } },
  })

  const browserCall = async (method: string, payload: unknown) => {
    const route = routes.get('/api/' + method)
    if (!route) throw new Error('Missing Vault RPC route ' + method)
    const response = await route(new Request('http://127.0.0.1/api/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
    }), peer)
    return (await response.json() as { result: { ok: boolean; value?: unknown; error?: { code: string } } }).result
  }
  const connection = { rpc: { call: (_channel: string, method: string, payload: unknown) => browserCall(method, payload) } }
  const controller = new VaultController(connection)
  cleanups.push(() => controller.dispose())
  const host = ctx.get('secretVault')!
  const browser = VaultClient.forSession(connection)
  const call = async <T>(method: string, payload: unknown): Promise<T> => {
    const reply = await browserCall('vault.' + method, payload)
    if (!reply.ok) throw Object.assign(new Error(reply.error?.code), { code: reply.error?.code })
    return reply.value as T
  }
  return { ctx, call, controller, browser, getField: host.getField!, status: host.status,
    observePrompt: (scope: string, changed: () => void) => prompts!.observe(scope, changed) }
}

function api(entry: UserEntryMetadata): Extract<TypedEntry, { kind: 'api' }> {
  if (entry.typed?.kind !== 'api') throw new Error('Missing typed API metadata')
  return entry.typed
}

async function startPassBridgeSocket(dispatch: (method: string, params: Record<string, unknown>) => unknown) {
  const dir = mkdtempSync('/tmp/pb-dsh-')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'passbridge', 'api.sock')
  mkdirSync(join(dir, 'passbridge'), { mode: 0o700 })
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    let request = ''
    socket.on('error', () => { socket.destroy() })
    socket.on('data', (chunk: string) => {
      request += chunk
      if (!request.endsWith('\n')) return
      const { id, method, params } = JSON.parse(request) as { id: string; method: string; params: Record<string, unknown> }
      const reply = (body: object) => socket.end(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
      void Promise.resolve().then(() => dispatch(method, params)).then(
        result => reply({ result }),
        error => reply({ error: { code: -32000, message: error instanceof DaemonRpcError ? error.code : 'FIXTURE_ERROR' } }),
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  chmodSync(socketPath, 0o600)
  const client = new VaultPlugin.PassBridgeCompatClient({ socketPath, env: { TMPDIR: '/tmp' } })
  cleanups.push(() => client.dispose())
  return { runtimeDir: dir, socketPath, client }
}

const mockStatus = {
  configured: true, locked: false, keyring: 'none', idleLockSeconds: 300, revision: 'rev-0', lockEpoch: 'instance:0',
}

describe.skipIf(process.platform === 'win32')('PassBridge wire regressions', () => {
  it('discovers the standard PassBridge socket in daemon mode', async () => {
    const fixture = await startPassBridgeSocket(method => {
      expect(method).toBe('status')
      return mockStatus
    })
    vi.stubEnv('PASSBRIDGE_SOCKET', undefined)
    vi.stubEnv('XDG_RUNTIME_DIR', fixture.runtimeDir)
    const vault = await mount(fixture, false, true)
    expect(await vault.status()).toMatchObject({ available: true })
  })

  it('preserves protected fields on blank form saves and keeps non-UUID IDs stable across rename', async () => {
    const entry = {
      entryId: 'opaque-upstream-id', alias: 'profile', title: 'Original', path: '/Original',
      username: '', url: '', notes: '', category: 'account', totp: false,
      fields: { public: ['title'], protected: ['username', 'url', 'notes', 'password'] },
    }
    const edits: Array<Record<string, unknown>> = []
    let deleted = false
    const { client } = await startPassBridgeSocket((method, params) => {
      if (method === 'status') return { ...mockStatus, revision: 'rev-' + (edits.length + Number(deleted)) }
      if (method === 'list') return deleted ? [] : [entry]
      if (method === 'edit') {
        edits.push(params)
        if (typeof params.title === 'string') {
          entry.title = params.title
          entry.path = '/' + params.title
        }
        return { ...entry, revision: 'rev-' + edits.length }
      }
      if (method === 'delete') {
        if (params.expectedRevision !== 'rev-4' || params.expectedEntryId !== entry.entryId || params.name !== '/Profile') {
          throw new DaemonRpcError('REVISION_CONFLICT')
        }
        deleted = true
        return { deleted: true, entryId: entry.entryId, revision: 'rev-' + (edits.length + 1) }
      }
      throw new Error('Unexpected fixture RPC ' + method)
    })
    const { entryId } = (await client.entriesList()).items[0]!
    expect(EntryIdSchema.safeParse(entryId).success).toBe(true)
    const renamed = await client.entriesUpdate({
      entryId, name: 'Renamed', description: '', site: null, username: null,
    })
    expect(renamed).toMatchObject({ entryId, publicName: 'Renamed', revision: 'rev-1' })
    expect(await client.entriesGet({ entryId })).toMatchObject({ entryId, publicName: 'Renamed' })
    const cas = (revision: string) => ({ expectedEntryId: entry.entryId, expectedRevision: revision })
    expect(edits).toEqual([{ title: 'Renamed', name: '/Original', caller: 'dsh-ui', ...cas('rev-0') }])
    expect(await client.entriesUpsertMeta({ target: entryId, name: '- -Profile', description: '', site: '', username: '' }))
      .toMatchObject({ entryId, name: 'Profile', revision: 'rev-2' })
    expect(edits[1]).toEqual({ title: 'Profile', name: '/Renamed', caller: 'dsh-ai', ...cas('rev-1') })
    await client.entriesUpdate({
      entryId, expectedRevision: 'rev-2', description: '', patch: [{ op: 'set', fieldId: 'password', value: 'synthetic-rotation' }],
    })
    expect(edits[2]).toEqual({ patchFields: { password: 'synthetic-rotation' }, name: '/Profile', caller: 'dsh-ui', ...cas('rev-2') })
    for (const change of [
      { username: 'synthetic-user' }, { site: 'example.invalid' }, { baseUrl: 'https://example.invalid/' },
      { description: 'replacement' }, { alias: 'replacement' }, { category: 'api' },
      { patch: [{ op: 'set', fieldId: 'secondary', value: 'synthetic-secondary' }] },
    ]) {
      await expect(client.entriesUpdate({ entryId, ...change })).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    }
    await expect(client.entriesUpsertMeta({ target: entryId, description: 'replacement' }))
      .rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    expect(edits).toHaveLength(3)
    entry.category = 'api'
    await client.entriesUpdate({ kind: 'api', entryId, requestId: randomUUID(), baseUrl: '', description: '', ops: [] })
    expect(edits[3]).toEqual({ name: '/Profile', caller: 'dsh-ui', ...cas('rev-3') })
    expect(await client.entriesDelete({ entryId })).toEqual({ entryId, deleted: true, revision: 'rev-5' })
  })

  it('retries a catalog read across a lock transition with the same database revision', async () => {
    let epoch = 0
    let lists = 0
    let stable = false
    const { client } = await startPassBridgeSocket(method => {
      if (method === 'status') return { ...mockStatus, lockEpoch: 'instance:' + epoch }
      if (method === 'list') {
        lists++
        if (!stable) epoch++
        return []
      }
      throw new Error('Unexpected fixture RPC ' + method)
    })
    await expect(client.entriesList()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect(lists).toBe(2)
    stable = true
    expect(await client.entriesList()).toEqual({ items: [], revision: mockStatus.revision })
  })

  it('sanitizes public URL reads and audit field IDs and keeps secret results off the queue tail', async () => {
    const entry = {
      entryId: randomUUID(), alias: 'imported-api', title: 'Imported API', path: '/Imported API',
      username: '', url: 'https://user:pass@example.invalid/path?sig=secret', notes: '', category: 'api', totp: false,
      fields: { public: ['title', 'url'], protected: ['password'] },
    }
    const fixture = await startPassBridgeSocket(method => {
      if (method === 'status') return mockStatus
      if (method === 'list') return [entry]
      if (method === 'get') return { entryId: entry.entryId, path: entry.path, field: 'password', value: 'synthetic-queue-value' }
      if (method === 'audit') return [{ timestamp: new Date(0).toISOString(), operation: 'get', field: 'API Secret', result: 'OK' }]
      throw new Error('Unexpected fixture RPC ' + method)
    })
    const { client } = fixture
    await expect(client.get({ name: entry.alias, field: 'baseUrl', caller: 'dsh-test' })).rejects.toMatchObject({ code: 'FIELD_NOT_FOUND' })
    for (const field of ['url', 'site']) {
      expect((await client.get({ name: entry.alias, field, caller: 'dsh-test' })).value).toBe('example.invalid')
    }
    expect((await client.get({ name: entry.alias, caller: 'dsh-test' })).value).toBe('synthetic-queue-value')
    expect(await client['pending']).toBeUndefined()
    const metadata = await client.entriesGet({ entryId: entry.entryId })
    expect((await client.fieldsReveal({ ref: metadata.fields[0]!.ref })).value).toBe('synthetic-queue-value')
    expect(await client['pending']).toBeUndefined()
    const vault = await mount(fixture)
    const audit = await vault.call<{ items: AuditEvent[] }>('audit.query', {})
    expect(audit.items).toHaveLength(1)
    expect(audit.items[0]!.fieldIds).toEqual([])
    expect(AuditEventSchema.safeParse(audit.items[0]).success).toBe(true)
  })

  it('sends keyring binding and the expected revision in one unlock RPC', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const { client } = await startPassBridgeSocket((method, params) => {
      calls.push({ method, params: { ...params, password: params.password === 'synthetic-test-master' } })
      return { ...mockStatus, keyring: 'secret-service', database: '/daemon/example.kdbx' }
    })
    await expect(client.rebindMaster({ masterPassword: 'synthetic-test-master', expectedRevision: 0 }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    const status = await client.rebindMaster({ masterPassword: 'synthetic-test-master', expectedRevision: 'locked', caller: 'test ui' })
    expect(status).toMatchObject({ ready: true, database: '/daemon/example.kdbx', revision: mockStatus.revision })
    expect(calls).toEqual([{
      method: 'unlock', params: { password: true, expectedRevision: 'locked', saveToKeyring: true, caller: 'test_ui' },
    }])
  })
})

it.skipIf(!repo || !existsSync(upstreamIndex))('matches the upstream default socket path with only TMPDIR set', async () => {
  const upstream = await import(pathToFileURL(upstreamIndex).href) as { defaultSocketPath(env: NodeJS.ProcessEnv): string }
  expect(defaultPassbridgeSocketPath({ TMPDIR: '/tmp' })).toBe(upstream.defaultSocketPath({ TMPDIR: '/tmp' }))
})

describe.skipIf(!repo || !existsSync(daemonEntry) || !existsSync(keepass))('PassBridge daemon compatibility', () => {
  it('mounts in auto mode and projects the configured backend across unlock and lock', async () => {
    const fixture = await startPassBridge()
    const vault = await mount(fixture, false, true)
    await vault.controller.load()
    expect(vault.controller.getSnapshot().status).toMatchObject({
      status: 'VAULT_LOCKED', revision: 'locked', backend: { database: fixture.database },
      capabilities: { atomicEntryUpdate: true },
    })
    const locked = await fixture.client.status()
    expect(EntryIdSchema.safeParse(locked.vaultId).success).toBe(true)
    expect((await fixture.client.status()).vaultId).toBe(locked.vaultId)
    await expect(vault.call('setup', {})).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await expect(vault.call('rebindMaster', { masterPassword: fixture.master })).rejects.toMatchObject({ code: 'KEYRING_UNAVAILABLE' })
    expect((await fixture.client.status()).locked).toBe(true)
    await expect(fixture.client.unlock({ masterPassword: fixture.master, expectedRevision: 'stale' }))
      .rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await expect(fixture.client.rebindMaster({ masterPassword: fixture.master, expectedRevision: 'stale' }))
      .rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect(await vault.controller.unlock(fixture.master)).toBe(true)
    expect(vault.controller.getSnapshot().phase).toBe('ready')
    await expect(fixture.client.lock({ expectedRevision: 'stale' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect((await fixture.client.status()).locked).toBe(false)
    await expect(fixture.client.rebindMaster({ masterPassword: fixture.master })).rejects.toMatchObject({ code: 'KEYRING_UNAVAILABLE' })
    expect((await fixture.client.status()).locked).toBe(true)
    await fixture.client.unlock({ password: fixture.master })
    await vault.controller.lock()
    expect(vault.controller.getSnapshot().status?.status).toBe('VAULT_LOCKED')
    chmodSync(fixture.socketPath, 0o666)
    await expect(fixture.client.status()).rejects.toMatchObject({ code: 'INSECURE_SOCKET' })
    chmodSync(fixture.socketPath, 0o600)
    chmodSync(fixture.config, 0o644)
    await expect(fixture.client.status()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    chmodSync(fixture.config, 0o600)
  }, 30_000)

  it('reports daemon identity without listing entries when the custom socket uses different XDG paths', async () => {
    const fixture = await startPassBridge()
    const ready = await fixture.client.unlock({ password: fixture.master })
    vi.stubEnv('PASSBRIDGE_SOCKET', undefined)
    vi.stubEnv('XDG_CONFIG_HOME', join(fixture.database, 'unrelated-config'))
    vi.stubEnv('XDG_RUNTIME_DIR', join(fixture.database, 'unrelated-runtime'))
    const vault = await mount(fixture)
    expect(EntryIdSchema.safeParse(ready.vaultId).success).toBe(true)
    for (let poll = 0; poll < 3; poll++) {
      expect(await vault.status()).toMatchObject({
        revision: ready.revision, backend: { database: fixture.database, keyFile: null, vaultId: ready.vaultId },
      })
      expect(await vault.call('status', {})).toMatchObject({ revision: ready.revision })
    }
    expect((await fixture.client.auditQuery({ eventType: 'list' })).items).toEqual([])
  }, 30_000)

  it('rejects edits and deletes interleaved with another client write and rejects a replaced entry ID', async () => {
    const { client: winner, master, socketPath } = await startPassBridge()
    await winner.unlock({ password: master })
    const first = await winner.entriesCreate({ name: 'Shared Entry', fields: { password: 'synthetic-initial' } })
    let interleave: (() => Promise<unknown>) | undefined
    const { client: stale } = await startPassBridgeSocket(async (method, params) => {
      if (method === 'edit' || method === 'delete') {
        const write = interleave
        interleave = undefined
        // The stale adapter has finished its catalog read and the daemon has yet to receive its mutation.
        await write?.()
      }
      return callUnixJsonRpc(socketPath, method, params, 10_000)
    })
    const read = () => stale.entriesGet({ entryId: first.entryId })
    const patch = (value: string) => [{ op: 'set', fieldId: 'password', value }]
    for (const operation of ['edit', 'delete']) {
      const { revision, entryId } = await read()
      expect((await winner.entriesGet({ entryId })).revision).toBe(revision)
      interleave = () => winner.entriesUpdate({ entryId, expectedRevision: revision, patch: patch('synthetic-winner-' + operation) })
      const mutation = operation === 'edit'
        ? stale.entriesUpdate({ entryId, expectedRevision: revision, patch: patch('synthetic-stale-edit') })
        : stale.entriesDelete({ entryId, expectedRevision: revision })
      await expect(mutation).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      expect((await winner.get({ name: entryId })).value).toBe('synthetic-winner-' + operation)
    }
    const failures = await winner.auditQuery({ outcome: 'failure' })
    expect(failures.items).toEqual([
      expect.objectContaining({ eventType: 'entries.delete', resultCode: 'REVISION_CONFLICT' }),
      expect.objectContaining({ eventType: 'entries.update', resultCode: 'REVISION_CONFLICT' }),
    ])

    // KeePassXC's add command can match a live title against the recycle bin.
    await winner.entriesUpdate({ entryId: first.entryId, name: 'Retired Entry' })
    await expect(winner.entriesDelete({ entryId: first.entryId })).resolves.toMatchObject({ deleted: true })
    const replacement = await winner.entriesCreate({ name: 'Shared Entry', fields: { password: 'synthetic-replacement' } })
    expect(replacement.entryId).not.toBe(first.entryId)
    for (const method of ['edit', 'delete']) {
      await expect(callUnixJsonRpc(socketPath, method, {
        name: '/Shared Entry', expectedEntryId: first.entryId, expectedRevision: replacement.revision,
      })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    }
    expect((await winner.get({ name: replacement.entryId })).value).toBe('synthetic-replacement')
  }, 45_000)

  it('rejects batch policy.update when a concurrent client updates the second entry right after the first commits', async () => {
    const { client: winner, master, socketPath } = await startPassBridge()
    await winner.unlock({ password: master })
    const a = await winner.entriesCreate({ alias: 'batch-a', name: 'Batch A', fields: { password: 'synthetic-a' } })
    const b = await winner.entriesCreate({ alias: 'batch-b', name: 'Batch B', fields: { password: 'synthetic-b' } })
    let postFirstEdit: (() => Promise<unknown>) | undefined
    const proxy = await startPassBridgeSocket(async (method, params) => {
      const result = await callUnixJsonRpc(socketPath, method, params, 10_000)
      if (method === 'edit') {
        const inject = postFirstEdit
        postFirstEdit = undefined
        await inject?.()
      }
      return result
    })
    const vault = await mount(proxy)
    const current = await vault.call<{ policy: VaultPolicy; revision: string }>('policy.read', {})
    const next = structuredClone(current.policy)
    next.entries[a.entryId]!.publicName = 'Stale Batch A'
    next.entries[b.entryId]!.publicName = 'Stale Batch B'
    postFirstEdit = () => winner.entriesUpdate({ entryId: b.entryId, name: 'Winner B' })
    await expect(vault.call('policy.update', {
      requestId: randomUUID(), expectedRevision: current.revision, policy: next,
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect((await winner.entriesGet({ entryId: a.entryId })).publicName).toBe('Stale Batch A')
    expect((await winner.entriesGet({ entryId: b.entryId })).publicName).toBe('Winner B')
  }, 45_000)

  it('edits typed keys with compare-and-swap, stable key identities and fresh reveals', async () => {
    const fixture = await startPassBridge()
    const vault = await mount(fixture, true)
    const unlocked = await fixture.client.unlock({ password: fixture.master })
    const agent = (await vault.ctx.get('agents')!.create({ sessionId: SessionId('pb-search-root') })).agent
    const search = (query: string) => executeTool(vault.ctx.get('tools')!, {
      name: 'vault_list', agent, arguments: { query }, callId: ToolCallId(randomUUID()), signal: AbortSignal.timeout(10_000),
    })
    const create = (alias: string, revision: string, value: string) => vault.call<UserEntryMetadata>('entries.create', {
      kind: 'api', requestId: randomUUID(), expectedRevision: revision, returnMetadata: true,
      name: 'Example API', alias, description: 'Management key', level: 'self',
      site: 'console.example.invalid', username: null, keys: [{ value }],
    })
    const first = await create('example-api', unlocked.revision, 'synthetic-key-original')
    const primary = api(first).keys[0]!
    expect(EntryIdSchema.safeParse(primary.keyId).success).toBe(true)
    expect(api(first)).toMatchObject({ name: 'Example API', site: 'console.example.invalid' })
    expect(api(first).username).toBeUndefined()
    expect(api(first).baseUrl).toBeUndefined()
    for (const query of ['example.invalid', 'api.console.example.invalid']) {
      const found = await search(query)
      expect(found.isError, JSON.stringify(found.value)).toBe(false)
      expect(found.value).toMatchObject({ entries: [expect.objectContaining({ alias: 'example-api' })] })
    }
    const ref = first.fields[0]!.ref
    expect((await vault.call<{ value: string }>('fields.reveal', { ref })).value).toBe('synthetic-key-original')

    const update = (revision: string, ...ops: unknown[]) => vault.call<UserEntryMetadata>('entries.update', {
      kind: 'api', entryId: first.entryId, requestId: randomUUID(), expectedRevision: revision, ops, returnMetadata: true,
    })
    const rotated = await update(first.revision, { op: 'edit', keyId: primary.keyId, value: 'synthetic-key-rotated' })
    expect(rotated.revision).not.toBe(first.revision)
    await expect(update(first.revision, { op: 'remove', keyId: primary.keyId })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    expect((await vault.call<{ value: string }>('fields.copy', { ref })).value).toBe('synthetic-key-rotated')
    const second = await update(rotated.revision, { op: 'add', label: 'Secondary', value: 'synthetic-key-secondary' })
    const backup = api(second).keys[1]!
    const reordered = await update(second.revision,
      { op: 'edit', keyId: backup.keyId, label: 'Operations' },
      { op: 'reorder', keyIds: [backup.keyId, primary.keyId] }, { op: 'default', keyId: backup.keyId })
    const reader = new VaultPlugin.PassBridgeCompatClient()
    cleanups.push(() => reader.dispose())
    expect(api(await reader.entriesGet({ entryId: first.entryId }))).toMatchObject({
      keys: [{ keyId: backup.keyId, label: 'Operations' }, { keyId: primary.keyId }], defaultKeyId: backup.keyId,
    })
    expect((await vault.getField(first.entryId)).value).toBe('synthetic-key-secondary')
    const removed = await update(reordered.revision, { op: 'remove', keyId: backup.keyId })
    await expect(update(removed.revision, { op: 'remove', keyId: primary.keyId })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(vault.getField(first.entryId, backup.fieldId)).rejects.toMatchObject({ code: 'FIELD_NOT_FOUND' })
    const duplicate = await create('example-api-other', removed.revision, 'synthetic-key-duplicate')
    expect(duplicate.entryId).not.toBe(first.entryId)
    expect(duplicate.publicName).not.toBe(first.publicName)
    expect((await vault.getField(first.entryId)).value).toBe('synthetic-key-rotated')
    expect((await vault.getField(duplicate.entryId)).value).toBe('synthetic-key-duplicate')
    await vault.call('entries.delete', { entryId: duplicate.entryId, expectedRevision: duplicate.revision })
    await expect(vault.getField(duplicate.entryId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })

    const audit = await vault.call<{ items: Array<{ kind: string; entryId: string; purpose: string }> }>('audit.query', {
      limit: 10, entryId: first.entryId, eventType: 'entries.update', outcome: 'success',
    })
    expect(audit.items).toHaveLength(4)
    expect(audit.items[0]).toMatchObject({ kind: 'policy.changed', entryId: first.entryId, purpose: 'entries.update' })
    expect((await fixture.client.auditQuery({ eventType: 'entries.update', caller: 'dsh-ui', offset: 1, limit: 1 })).items)
      .toMatchObject([{ ok: true, entryId: first.entryId, eventType: 'entries.update' }])
  }, 45_000)

  it('stages with audit disabled while locked and invalidates handles on an external lock', async () => {
    const { client: other, master, socketPath } = await startPassBridge({ auditEnabled: false })
    const client = new VaultPlugin.PassBridgeCompatClient({ socketPath })
    cleanups.push(() => client.dispose())
    const stage = () => client.secretsStage({ sessionId: 'stage-session', persist: false, value: 'synthetic-ephemeral' })
    const get = (name: string) => client.get({ name, sessionId: 'stage-session', caller: 'dsh-test' })
    expect((await client.status()).status).toBe('VAULT_LOCKED')
    const locked = await stage()
    expect((await get(locked.secretId)).value).toBe('synthetic-ephemeral')
    await expect(client.get({ name: locked.secretId, sessionId: 'other-session' })).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    await other.lock()
    await expect(get(locked.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    const observed = await stage()
    const unobserved = await stage()
    await other.unlock({ password: master })
    for (let operation = 0; operation < 205; operation++) await other.list()
    expect((await other.auditQuery()).items).toEqual([])
    expect((await get(observed.secretId)).value).toBe('synthetic-ephemeral')
    await other.lock()
    await expect(get(observed.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    await other.unlock({ password: master })
    await expect(get(observed.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    await expect(get(unobserved.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    const betweenReads = await stage()
    await other.lock()
    await other.unlock({ password: master })
    await expect(get(betweenReads.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
  }, 30_000)

  it('invalidates ephemeral handles when the daemon idle timer expires', async () => {
    const { client: observer, master, socketPath } = await startPassBridge({ idleLockSeconds: 1 })
    const client = new VaultPlugin.PassBridgeCompatClient({ socketPath })
    cleanups.push(() => client.dispose())
    const stage = () => client.secretsStage({ sessionId: 'stage-session', persist: false, value: 'synthetic-ephemeral' })
    const get = (name: string) => client.get({ name, sessionId: 'stage-session', caller: 'dsh-test' })
    const idleLock = () => vi.waitFor(async () => expect((await observer.status()).locked).toBe(true), { timeout: 5_000 })
    await observer.unlock({ password: master })
    const first = await stage()
    expect((await get(first.secretId)).value).toBe('synthetic-ephemeral')
    await idleLock()
    await expect(get(first.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })

    await observer.unlock({ password: master })
    const second = await stage()
    await idleLock()
    await observer.unlock({ password: master })
    await expect(get(second.secretId)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
  }, 30_000)

  it('round-trips sites and targets and rejects unsupported policy changes before writing metadata', async () => {
    const fixture = await startPassBridge()
    const vault = await mount(fixture)
    await fixture.client.unlock({ password: fixture.master })
    const readPolicy = () => vault.call<{ policy: VaultPolicy; revision: string }>('policy.read', {})
    const create = (data: Record<string, unknown>) => vault.call<UserEntryMetadata>('entries.create', {
      requestId: randomUUID(), returnMetadata: true, ...data,
    })
    const update = (entryId: string, data: Record<string, unknown>) => vault.call<UserEntryMetadata>('entries.update', {
      entryId, requestId: randomUUID(), returnMetadata: true, ...data,
    })
    const userOnly = await create({ alias: 'bare', name: 'Bare Account', category: 'account', fields: { username: 'synthetic-user' } })
    const generic = await create({ alias: 'generic', name: 'Generic Entry', category: 'generic', fields: { password: 'synthetic-generic' } })
    const network = { kind: 'network', scheme: 'https', host: 'api.example.invalid', port: 443 } as const
    const local = { kind: 'local', hostId: 'fixture-host', use: 'sudo' } as const
    const entry = await create({
      kind: 'api', alias: 'site-and-key', name: 'API Entry', description: '', level: 'self',
      site: 'https://console.example.invalid/profile', baseUrl: 'https://api.example.invalid/v1',
      keys: [{ value: 'synthetic-default', targets: [network, local] }],
    })
    const read = () => vault.call<UserEntryMetadata>('entries.get', { entryId: entry.entryId })
    const first = await read()
    expect(first).toMatchObject({
      site: 'console.example.invalid', baseUrl: 'https://api.example.invalid/v1',
      fields: [{ targets: [{ kind: 'network', origin: 'https://api.example.invalid' }, local] }],
    })
    expect((await fixture.client.list({ query: 'console.example.invalid' })).entries).toMatchObject([{ entryId: entry.entryId }])
    expect((await vault.getField('console.example.invalid', 'baseUrl')).value).toBe('https://api.example.invalid/v1')
    expect((await vault.getField('api.example.invalid', 'site')).value).toBe('console.example.invalid')
    const firstPolicy = await readPolicy()
    expect(VaultPolicySchema.safeParse(firstPolicy.policy).success).toBe(true)
    expect(firstPolicy.policy.entries[userOnly.entryId]).toBeUndefined()
    expect(firstPolicy.policy.entries[generic.entryId]).toBeUndefined()
    expect(firstPolicy.policy.entries[entry.entryId]!.fields[first.fields[0]!.fieldId]!.targets).toEqual([network, local])

    const account = await create({
      kind: 'account', alias: 'policy-account', name: 'Policy Account', description: '', level: 'self',
      password: 'synthetic-account', targets: [local],
    })
    expect((await vault.call<UserEntryMetadata>('entries.get', { entryId: account.entryId })).fields[0]!.targets).toEqual([local])
    const alternate = { kind: 'network', scheme: 'http', host: 'backup.example.invalid', port: 8080 } as const
    await update(entry.entryId, {
      kind: 'api', site: null,
      ops: [
        { op: 'edit', keyId: api(first).keys[0]!.keyId, targets: [alternate] },
        { op: 'add', label: 'Backup', value: 'synthetic-backup', targets: [network] },
      ],
    })
    const cleared = await read()
    expect(cleared.site).toBeUndefined()
    expect(cleared.baseUrl).toBe('https://api.example.invalid/v1')
    expect(cleared.fields.map(field => field.targets)).toEqual([
      [{ kind: 'network', origin: 'http://backup.example.invalid:8080' }],
      [{ kind: 'network', origin: 'https://api.example.invalid' }],
    ])
    await update(entry.entryId, { kind: 'api', site: 'admin.example.invalid', baseUrl: null, ops: [] })
    const siteOnly = await read()
    expect(siteOnly.site).toBe('admin.example.invalid')
    expect(siteOnly.baseUrl).toBeUndefined()
    await update(account.entryId, { kind: 'account', targets: [alternate] })

    const current = await readPolicy()
    expect(VaultPolicySchema.safeParse(current.policy).success).toBe(true)
    const fieldId = first.fields[0]!.fieldId
    expect(current.policy.entries[entry.entryId]!.fields[fieldId]!.targets).toEqual([alternate])
    expect(current.policy.entries[account.entryId]!.fields.password!.targets).toEqual([alternate])
    const unsupported = [
      (policy: VaultPolicy) => { policy.entries[account.entryId]!.fields.password!.level = 'request' },
      (policy: VaultPolicy) => { policy.entries[account.entryId]!.fields.password!.targets = [local] },
      (policy: VaultPolicy) => { policy.entries[account.entryId]!.fields.password!.programAccess = { reader: ['read'] } },
      (policy: VaultPolicy) => { delete policy.entries[account.entryId] },
      (policy: VaultPolicy) => { policy.entries[randomUUID()] = policy.entries[account.entryId]! },
    ]
    const savePolicy = (policy: unknown) => vault.call('policy.update', { requestId: randomUUID(), expectedRevision: current.revision, policy })
    await expect(savePolicy({ entries: [] })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    for (const alter of unsupported) {
      const policy = structuredClone(current.policy)
      policy.entries[entry.entryId]!.publicName = 'Must remain unchanged'
      alter(policy)
      await expect(savePolicy(policy)).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    }
    expect(await readPolicy()).toEqual(current)
    current.policy.entries[entry.entryId]!.publicName = 'Updated through policy'
    await savePolicy(current.policy)
    expect((await read()).publicName).toBe('Updated through policy')
  }, 45_000)

  it('routes composer and interactive secrets through root sessions and browser macros', async () => {
    const fixture = await startPassBridge()
    const vault = await mount(fixture, true)
    await fixture.client.unlock({ masterPassword: fixture.master })
    const agents = vault.ctx.get('agents')!
    const tools = vault.ctx.get('tools')!
    const parent = (await agents.create({ sessionId: SessionId('pb-root') })).agent
    const child = (await agents.create({ sessionId: SessionId('pb-child'),
      meta: { origin: 'subagent', parentSession: parent.id } })).agent
    const other = (await agents.create({ sessionId: SessionId('pb-other-root') })).agent
    const tool = (name: string, args: Record<string, string | boolean>, agent = parent) => executeTool(tools, {
      name, agent, arguments: args, callId: ToolCallId(randomUUID()), signal: AbortSignal.timeout(15_000),
    })
    const { parseVaultMacro, resolveVaultMacro } = await import(new URL('../../private-browser/src/vault-fill.ts', import.meta.url).href) as {
      parseVaultMacro(value: unknown): { name: string; field?: string } | undefined
      resolveVaultMacro(macro: { name: string; field?: string }, getField: typeof vault.getField, caller: string): Promise<string>
    }
    const macro = (value: string) => resolveVaultMacro(parseVaultMacro(value)!, vault.getField, `dsh-browser:${child.id}`)
    const dotted = await vault.browser.stageSecret({
      sessionId: parent.id, alias: 'my_api.v1', persist: true, value: 'synthetic-dotted-alias',
    })
    expect((await vault.call<UserEntryMetadata>('entries.get', { entryId: dotted.entryId })).alias).toBe('my_api.v1')
    const hyphenated = await vault.call<UserEntryMetadata>('entries.create', {
      alias: 'my-api-v1', name: 'Hyphenated API', category: 'api', fields: { api_key: 'synthetic-hyphenated-alias' },
    })
    expect(hyphenated.alias).toBe('my-api-v1')
    for (const [name, value] of [['my_api.v1', 'synthetic-dotted-alias'], ['my-api-v1', 'synthetic-hyphenated-alias']]) {
      const found = await tool('vault_get', { name }, child)
      expect(found.isError).toBe(false)
      expect(found.value).toMatchObject({ alias: name, value })
      expect(await macro(`{{vault:${name}}}`)).toBe(value)
    }
    await expect(vault.call('entries.create', { alias: 'MY_API.v1' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await expect(fixture.client.entriesCreate({ alias: 'invalid alias' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    const staged = await vault.browser.stageSecret({ sessionId: parent.id, persist: true, value: 'synthetic-composer' })
    expect(staged.secretId).toMatch(/^sec_[a-f0-9]{12}$/)
    expect(staged).not.toHaveProperty('value')
    const saved = await tool('vault_save_metadata', {
      target: staged.secretId, name: 'Composer API', alias: 'composer-api', baseUrl: 'https://api.example.invalid/v1',
    })
    expect(saved.value).toMatchObject({ entryId: staged.entryId, macro: '{{vault:composer-api}}', site: 'api.example.invalid' })
    expect((await vault.getField(staged.secretId)).value).toBe('synthetic-composer')
    expect(await macro('{{vault:composer-api}}')).toBe('synthetic-composer')
    const locator = await tool('vault_get', { name: 'composer-api', field: 'base_url' }, child)
    expect(locator.value).toMatchObject({ fields: { baseUrl: 'https://api.example.invalid/v1' } })
    expect(JSON.stringify(locator.value)).not.toContain('synthetic-composer')

    const ephemeral = await vault.browser.stageSecret({
      sessionId: child.id, persist: false, username: 'temporary-user', value: 'synthetic-ephemeral',
    })
    const user = await tool('vault_get', { name: ephemeral.secretId, field: 'username' }, child)
    expect(user.value).toMatchObject({ field: 'username', value: 'temporary-user', fields: { username: 'temporary-user' } })
    expect(JSON.stringify(user.value)).not.toContain('synthetic-ephemeral')
    expect((await tool('vault_get', { name: ephemeral.secretId }, other)).isError).toBe(true)
    expect(await macro(`{{vault:${ephemeral.secretId}}}`)).toBe('synthetic-ephemeral')
    expect((await tool('vault_save_metadata', { target: ephemeral.secretId })).value).toMatchObject({ savedToVault: false })

    const openPrompt = async (name: string, args: Record<string, string | boolean>) => {
      const changed = Promise.withResolvers<void>()
      const dispose = vault.observePrompt(parent.id, changed.resolve)
      const task = tool('vault_request_secret', { name, ...args })
      try {
        await Promise.race([changed.promise, task.then(() => { throw new Error('Credential prompt did not open') })])
        const { prompt } = await vault.browser.readPrompt(parent.id)
        if (!prompt) throw new Error('Credential prompt is missing')
        return { prompt, task }
      } finally { dispose() }
    }
    const submit = async (
      name: string, args: Record<string, string | boolean>, input: Omit<Parameters<typeof vault.browser.submitPrompt>[0], 'promptId'>,
    ) => {
      const { prompt, task } = await openPrompt(name, args)
      const result = await vault.browser.submitPrompt({ ...input, promptId: prompt.promptId })
      expect((await task).isError).toBe(false)
      expect(result).not.toHaveProperty('secretValue')
      return result
    }

    const initial = await submit('Shared Portal', { alias: 'portal-one', category: 'account' },
      { secretValue: 'synthetic-portal-one', username: 'owner', saveToVault: true })
    const rotated = await submit('Shared Portal', { alias: 'portal-one', category: 'account' },
      { secretValue: 'synthetic-rotated', saveToVault: true })
    expect(rotated).toMatchObject({ status: 'saved', entryId: initial.status === 'saved' ? initial.entryId : '' })
    expect((await vault.getField('portal-one')).value).toBe('synthetic-rotated')
    const second = await submit('Shared Portal', { category: 'account', askUsername: true },
      { secretValue: 'synthetic-other-user', username: 'viewer', saveToVault: true })
    expect(second).toMatchObject({ status: 'saved', username: 'viewer' })
    expect((await vault.getField('portal-one', 'username')).value).toBe('owner')
    const third = await submit('Shared Portal', { alias: 'portal-distinct', category: 'account' },
      { secretValue: 'synthetic-distinct-portal', saveToVault: true })
    expect(third).toMatchObject({ status: 'saved', alias: 'portal-distinct' })
    expect((await vault.getField('portal-distinct')).value).toBe('synthetic-distinct-portal')

    const { prompt: race, task } = await openPrompt('Competing Key', { alias: 'competing-key' })
    await vault.browser.stageSecret({ sessionId: parent.id, alias: 'competing-key', persist: true, value: 'synthetic-winner' })
    await expect(vault.browser.submitPrompt({
      promptId: race.promptId, saveToVault: true, secretValue: 'synthetic-loser',
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await vault.browser.cancelPrompt(race.promptId)
    await task
    expect((await vault.getField('competing-key')).value).toBe('synthetic-winner')

    const userOnly = await vault.call<UserEntryMetadata>('entries.create', {
      alias: 'only-user', category: 'account', name: 'Public Username Only', fields: { username: 'public-user' },
    })
    expect(userOnly.fields).toEqual([])
    expect(userOnly.typed).toMatchObject({ password: { present: false } })
    await submit('Public Username Only', { alias: 'only-user', category: 'account' },
      { secretValue: 'synthetic-added-password', saveToVault: true })
    expect((await vault.getField('only-user', 'username')).value).toBe('public-user')
    const converted = await tool('vault_save_metadata', { target: 'only-user', category: 'api', baseUrl: 'https://keys.example.invalid/' })
    expect(converted.value).toMatchObject({ category: 'api', baseUrl: 'https://keys.example.invalid/' })
    expect((await vault.getField('only-user')).value).toBe('synthetic-added-password')

    const temporary = await submit('Temporary Key', {}, { secretValue: 'synthetic-temporary', saveToVault: false })
    if (temporary.status !== 'temporary') throw new Error('Expected temporary credential')
    expect(await macro(temporary.macro)).toBe('synthetic-temporary')
    await vault.call('lock', {})
    await fixture.client.unlock({ password: fixture.master })
    await expect(macro(temporary.macro)).rejects.toMatchObject({ code: 'browser-vault-ENTRY_NOT_FOUND' })
    await expect(macro(`{{vault:${ephemeral.secretId}}}`)).rejects.toMatchObject({ code: 'browser-vault-ENTRY_NOT_FOUND' })
    expect((await vault.getField(staged.secretId)).value).toBe('synthetic-composer')
  }, 45_000)
})
