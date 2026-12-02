import { fireEvent } from '@testing-library/dom'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement, type ReactNode } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as VaultPlugin from '../src/index.ts'
import { callUnixJsonRpc, MAX_FRAME_BYTES, type DaemonAuditRow } from '../src/daemon/rpc.ts'
import { projectDaemonStatus } from '../src/daemon/runtime.ts'
import { VaultController } from '../src/client/controller.ts'
import { VaultPanel } from '../src/client/panel.tsx'
import { VaultProvider } from '../src/client/react.ts'
import { VaultSettingsPage } from '../src/client/settings-page.tsx'
import { I18n } from '../src/client/text.ts'
import type { ConnectionLike, VaultHostStatus } from '../src/client/rpc.ts'
import type { UserEntryMetadata } from '../src/contract/public.ts'

const requireUI = createRequire(import.meta.url)
const { JSDOM } = requireUI('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

interface StoredEntry {
  meta: UserEntryMetadata
  secrets: Record<string, string>
}

interface MockR2DaemonState {
  configured: boolean
  locked: boolean
  statusOverride?: string
  revision: number
  database?: string
  vaultId?: string
  keyFile?: string | null
  entries: Map<string, StoredEntry>
  audit: DaemonAuditRow[]
  calls: Array<{ method: string; params: Record<string, unknown> }>
}

async function startMockR2Daemon(initial?: Partial<MockR2DaemonState>) {
  const dir = await mkdtemp(join(tmpdir(), 'hypo-vault-r2-'))
  const socketPath = join(dir, 'api.sock')
  const entryA = '11111111-1111-4111-8111-111111111111'
  const entryB = '22222222-2222-4222-8222-222222222222'

  const state: MockR2DaemonState = {
    configured: initial?.configured ?? true,
    locked: initial?.locked ?? false,
    statusOverride: initial?.statusOverride,
    revision: initial?.revision ?? 1,
    database: initial && 'database' in initial ? initial.database : join(dir, 'vault.kdbx'),
    vaultId: initial && 'vaultId' in initial ? initial.vaultId : '44444444-4444-4444-8444-444444444444',
    keyFile: initial?.keyFile ?? null,
    entries: initial?.entries ?? new Map<string, StoredEntry>([
      [entryA, {
        meta: {
          entryId: entryA,
          alias: 'entry-a',
          category: 'account',
          audience: 'ai-and-program',
          publicName: 'Entry A',
          publicPurpose: 'Original A purpose',
          revision: 'rev-a-1',
          fields: [
            { fieldId: 'password', ref: `vault://${entryA}/password`, level: 'self', targets: [], programAccess: {} },
            { fieldId: 'old_field', ref: `vault://${entryA}/old_field`, level: 'self', targets: [], programAccess: {} },
          ],
        },
        secrets: { password: 'FAKE-A-PASSWORD', old_field: 'FAKE-OLD' },
      }],
      [entryB, {
        meta: {
          entryId: entryB,
          alias: 'entry-b',
          category: 'account',
          audience: 'ai-and-program',
          publicName: 'Entry B',
          publicPurpose: 'Original B purpose',
          revision: 'rev-b-1',
          fields: [
            { fieldId: 'password', ref: `vault://${entryB}/password`, level: 'self', targets: [], programAccess: {} },
          ],
        },
        secrets: { password: 'FAKE-B-PASSWORD' },
      }],
    ]),
    audit: initial?.audit ?? [],
    calls: [],
  }

  const sockets = new Set<Socket>()
  const server: Server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    let parts: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      const nl = chunk.indexOf(10)
      if (nl === -1) { parts.push(chunk); return }
      parts.push(chunk.subarray(0, nl))
      const line = Buffer.concat(parts).toString('utf8')
      parts = []
      const req = JSON.parse(line) as { jsonrpc: string; id: string; method: string; params?: Record<string, unknown> }
      const params = req.params ?? {}
      state.calls.push({ method: req.method, params })
      const replyOk = (result: unknown) => socket.end(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
      const replyErr = (code: string) => socket.end(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: code } }) + '\n')

      const currentStatus = () => {
        const statusCode = state.statusOverride
          ?? (!state.configured ? 'MASTER_NOT_CONFIGURED' : state.locked ? 'VAULT_LOCKED' : 'READY')
        const ready = state.configured && !state.locked && statusCode === 'READY'
        return {
          configured: state.configured,
          available: ready,
          ready,
          locked: !ready,
          status: statusCode,
          revision: state.configured ? `v-${state.revision}` : 'uninitialized',
          ...(state.configured && state.database ? { database: state.database, vaultId: state.vaultId, keyFile: state.keyFile ?? null } : {}),
          externalEdit: false,
          writingPaused: false,
        }
      }

      try {
        switch (req.method) {
          case 'status':
            return replyOk(currentStatus())
          case 'setup': {
            const path = typeof params.path === 'string' ? params.path : typeof params.database === 'string' ? params.database : ''
            if (!path.startsWith('/')) return replyErr('INVALID_CONFIG')
            const create = params.create === true
            if (create && params.expectedRevision !== undefined && params.expectedRevision !== 'uninitialized') {
              return replyErr('REVISION_CONFLICT')
            }
            if (!create && params.expectedRevision === 'uninitialized') {
              // Mirrors Hypo-Vault Store.setup(): attaching an existing DB loads its non-uninitialized mapping revision.
              return replyErr('REVISION_CONFLICT')
            }
            state.configured = true
            state.locked = false
            state.statusOverride = undefined
            state.database = path
            state.vaultId = typeof params.vaultId === 'string' ? params.vaultId : randomUUID()
            state.keyFile = params.keyFile === null || typeof params.keyFile === 'string' ? params.keyFile : null
            state.revision++
            return replyOk(currentStatus())
          }
          case 'rebindMaster': {
            if (!state.configured) return replyOk(currentStatus())
            state.locked = false
            state.statusOverride = undefined
            state.revision++
            return replyOk(currentStatus())
          }
          case 'entries.list':
            if (!state.configured || state.locked) return replyErr(state.configured ? 'VAULT_LOCKED' : 'MASTER_NOT_CONFIGURED')
            return replyOk({ items: [...state.entries.values()].map(item => item.meta), revision: `v-${state.revision}` })
          case 'entries.update': {
            const id = String(params.entryId ?? '')
            const existing = state.entries.get(id)
            if (!existing) return replyErr('ENTRY_NOT_FOUND')
            if (params.expectedRevision !== undefined && params.expectedRevision !== existing.meta.revision) {
              return replyErr('REVISION_CONFLICT')
            }
            if (Array.isArray(params.patch) && params.patch.length === 0) {
              return replyErr('INVALID_PARAMS')
            }
            state.revision++
            const nextRev = `rev-${id.slice(0, 4)}-${state.revision}`
            let fields = [...existing.meta.fields]
            const secrets = { ...existing.secrets }
            if (Array.isArray(params.patch)) {
              for (const op of params.patch as Array<{ op: string; fieldId: string; value?: string }>) {
                if (op.op === 'delete') {
                  fields = fields.filter(f => f.fieldId !== op.fieldId)
                  delete secrets[op.fieldId]
                } else if (op.op === 'set' && typeof op.value === 'string') {
                  secrets[op.fieldId] = op.value
                  if (!fields.some(f => f.fieldId === op.fieldId)) {
                    fields.push({ fieldId: op.fieldId, ref: `vault://${id}/${op.fieldId}`, level: 'self', targets: [], programAccess: {} })
                  }
                }
              }
            }
            const nextMeta: UserEntryMetadata = {
              ...existing.meta,
              alias: typeof params.alias === 'string' ? params.alias : existing.meta.alias,
              publicName: typeof params.name === 'string' ? params.name : existing.meta.publicName,
              publicPurpose: typeof params.description === 'string' ? params.description : existing.meta.publicPurpose,
              revision: nextRev,
              fields,
            }
            state.entries.set(id, { meta: nextMeta, secrets })
            return replyOk(nextMeta)
          }
          case 'audit.query': {
            const limit = typeof params.limit === 'number' ? params.limit : 50
            const offset = typeof params.offset === 'number' ? params.offset : 0
            const filtered = state.audit.filter(row => {
              if (typeof params.eventType === 'string' && (row.eventType ?? row.action) !== params.eventType) return false
              if (typeof params.outcome === 'string' && row.outcome !== params.outcome) return false
              if (typeof params.category === 'string' && row.category !== params.category) return false
              if (typeof params.entryId === 'string' && row.entryId !== params.entryId) return false
              return true
            })
            return replyOk({ items: filtered.slice(offset, offset + limit), revision: `v-${state.revision}` })
          }
          default:
            return replyErr('METHOD_NOT_FOUND')
        }
      } catch {
        return replyErr('VAULT_UNAVAILABLE')
      }
    })
  })

  server.listen(socketPath)
  await once(server, 'listening')
  cleanups.push(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, socketPath, state, entryA, entryB }
}

async function mountDaemonWithConnection(
  socketPath: string,
  extraConfig: Omit<VaultPlugin.DaemonVaultConfig, 'socketPath'> = {},
) {
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  const routes = new Map<string, (req: Request, peer: object) => Promise<Response>>()
  const browserPeer = {}
  let hostStateAdapter: {
    kind: string
    authorize(scope: string): boolean
    read(scope: string): Promise<{ state: VaultHostStatus }>
    observe(scope: string, invalidate: () => void): () => void
  } | undefined

  ctx.provide('connection', {
    browserPeer,
    fetch: {
      register(route: { path: string; fetch(req: Request, peer: object): Promise<Response> }) {
        routes.set(route.path, route.fetch)
        return () => { routes.delete(route.path) }
      },
    },
  })
  ctx.provide('hostState', {
    register(adapter: NonNullable<typeof hostStateAdapter>) {
      if (adapter.kind === 'vault.status') hostStateAdapter = adapter
      return () => { if (hostStateAdapter === adapter) hostStateAdapter = undefined }
    },
  })

  await VaultPlugin.apply(ctx, { protocol: 'hypo-vault', socketPath, ...extraConfig })

  const connection: ConnectionLike = {
    rpc: {
      call: async (_channel, method, payload) => {
        const handler = routes.get('/api/' + method)!
        const res = await handler(
          new Request('http://127.0.0.1/api/' + method, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
            body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
          }),
          browserPeer,
        )
        const body = await res.json() as { result: { ok: boolean; value?: unknown; error?: { code: string } } }
        return body.result
      },
    },
  }
  const controller = new VaultController(connection)
  cleanups.push(() => controller.dispose())
  return { ctx, connection, controller, getHostState: () => hostStateAdapter }
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const container = document.createElement('div')
  document.body.append(container)
  const { createRoot } = requireUI('react-dom/client') as { createRoot(el: Element): { render(node: ReactNode): void; unmount(): void } }
  const root = createRoot(container)
  const i18n = new I18n(undefined)


  cleanups.push(async () => {
    await act(async () => root.unmount())
    i18n.dispose()
    dom.window.close()
    for (const [key, value] of prevDescriptors) {
      if (value) Object.defineProperty(globalThis, key, value)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const fillInput = async (input: HTMLInputElement | null, value: string) => {
    expect(input).not.toBeNull()
    await act(async () => {
      fireEvent.change(input!, { target: { value } })
    })
  }
  const clickButton = async (label: string, scope: ParentNode = container) => {
    const btn = [...scope.querySelectorAll('button')].find(el => el.textContent === label)
    expect(btn, label).toBeDefined()
    await act(async () => { btn!.click() })
  }

  return { dom, container, root, i18n, fillInput, clickButton }
}

describe('R2 Vault UI / Client fixes (P0-4, P0-5, P1-9, P1-10, P1-12, P1-14)', () => {
  it('P0-4a: allows creating a new vault from Settings on an unconfigured daemon without legacy backend', async () => {
    const daemon = await startMockR2Daemon({ configured: false, database: undefined, vaultId: undefined })
    const { controller } = await mountDaemonWithConnection(daemon.socketPath)
    const { container, root, i18n, fillInput, clickButton } = setupDom()

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
    })
    await act(async () => { await controller.load() })

    expect(container.textContent).toContain(i18n.t('settingsCreateVault'))
    expect(container.textContent).toContain(i18n.t('settingsAttachVault'))
    expect(container.textContent).not.toContain(i18n.t('settingsBind'))

    await clickButton(i18n.t('settingsCreateVault'))
    await vi.waitFor(() => { expect(container.querySelector('[role="dialog"]')).not.toBeNull() })
    const dialog = container.querySelector('[role="dialog"]')!

    const dbLabel = [...dialog.querySelectorAll('label')].find(el => el.textContent?.includes(i18n.t('unlockDatabase')))!
    const dbInput = dbLabel.querySelector('input')!
    expect(dbInput.readOnly).toBe(false)

    const targetPath = join(daemon.dir, 'brand-new.kdbx')
    await fillInput(dbInput, targetPath)
    await fillInput(dialog.querySelector('input[type="password"]'), 'FAKE-NEW-MASTER-123')
    await clickButton(i18n.t('setupSubmit'), dialog)

    await vi.waitFor(() => {
      expect(controller.getSnapshot().status?.status).toBe('READY')
      expect(controller.getSnapshot().dialog).toBe('none')
    })
    const setupCall = daemon.state.calls.find(c => c.method === 'setup')
    expect(setupCall?.params).toMatchObject({ path: targetPath, masterPassword: 'FAKE-NEW-MASTER-123', create: true, keyFile: null })
    expect(setupCall?.params).not.toHaveProperty('vaultId')
    expect(daemon.state.calls.some(c => c.method === 'rebindMaster')).toBe(false)
  })

  it('P0-4b: unconfigured daemon with existing KDBX uses Attach setup({ create: false }) instead of rebindMaster, keeping rebindMaster for configured unbound vaults', async () => {
    const daemon = await startMockR2Daemon({ configured: false, database: undefined, vaultId: undefined })
    const existingKdbx = join(daemon.dir, 'existing.kdbx')
    await writeFile(existingKdbx, 'FAKE-KDBX')
    const legacyVaultId = '55555555-5555-4555-8555-555555555555'

    // Even when a legacy fallbackBackend points at an existing KDBX file on disk, an unconfigured daemon
    // must project `notConfigured` (never `unbound`) so Settings offers Create/Attach instead of rebindMaster.
    const projected = await projectDaemonStatus(
      { configured: false, available: false, ready: false, status: 'MASTER_NOT_CONFIGURED', revision: 'uninitialized' },
      { database: existingKdbx, vaultId: legacyVaultId, keyFile: null },
    )
    expect(projected.state).toBe('notConfigured')
    expect(projected.configured).toBe(false)
    expect(projected.capabilities).toMatchObject({ customDatabasePath: true, attachExisting: true })

    const { controller } = await mountDaemonWithConnection(daemon.socketPath, {
      vault: { backend: { database: existingKdbx, vaultId: legacyVaultId, keyFile: null } },
    })
    const { container, root, i18n, fillInput, clickButton } = setupDom()

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
    })
    await act(async () => { await controller.load() })

    expect(container.textContent).toContain(i18n.t('settingsAttachVault'))
    expect(container.textContent).not.toContain(i18n.t('settingsBind'))

    await clickButton(i18n.t('settingsAttachVault'))
    await vi.waitFor(() => { expect(container.querySelector('[role="dialog"]')).not.toBeNull() })
    const dialog = container.querySelector('[role="dialog"]')!
    expect(dialog.getAttribute('aria-label')).toBe(i18n.t('attachTitle'))

    // Changing the database path clears the stale legacy vaultId so the daemon auto-discovers.
    const otherKdbx = join(daemon.dir, 'another-existing.kdbx')
    const dbLabel = [...dialog.querySelectorAll('label')].find(el => el.textContent?.includes(i18n.t('unlockDatabase')))!
    const dbInput = dbLabel.querySelector('input')!
    expect(dbInput.value).toBe(existingKdbx)
    await fillInput(dbInput, otherKdbx)
    await fillInput(dialog.querySelector('input[type="password"]'), 'FAKE-EXISTING-MASTER')
    await clickButton(i18n.t('attachSubmit'), dialog)

    await vi.waitFor(() => {
      expect(controller.getSnapshot().status?.status).toBe('READY')
      expect(controller.getSnapshot().dialog).toBe('none')
    })
    const attachCall = daemon.state.calls.find(c => c.method === 'setup')
    expect(attachCall?.params).toMatchObject({ path: otherKdbx, masterPassword: 'FAKE-EXISTING-MASTER', create: false })
    expect(attachCall?.params).not.toHaveProperty('expectedRevision')
    expect(attachCall?.params).not.toHaveProperty('vaultId')
    expect(daemon.state.calls.some(c => c.method === 'rebindMaster')).toBe(false)

    // Contrast: an ALREADY-configured daemon with KEYRING_UNAVAILABLE stays `unbound` and uses rebindMaster.
    const unboundProjected = await projectDaemonStatus({
      configured: true, available: false, ready: false, status: 'KEYRING_UNAVAILABLE',
      revision: 'v-3', database: otherKdbx, vaultId: legacyVaultId,
    })
    expect(unboundProjected.state).toBe('unbound')
    daemon.state.statusOverride = 'KEYRING_UNAVAILABLE'
    daemon.state.locked = true
    await act(async () => { await controller.refresh() })
    expect(container.textContent).toContain(i18n.t('settingsBind'))
    await clickButton(i18n.t('settingsBind'))
    await vi.waitFor(() => { expect(container.querySelector('[role="dialog"]')).not.toBeNull() })
    const rebindDialog = container.querySelector('[role="dialog"]')!
    await fillInput(rebindDialog.querySelector('input[type="password"]'), 'FAKE-REBIND-MASTER')
    await clickButton(i18n.t('rebindTitle'), rebindDialog)
    await vi.waitFor(() => {
      expect(daemon.state.calls.some(c => c.method === 'rebindMaster')).toBe(true)
      expect(controller.getSnapshot().status?.status).toBe('READY')
      expect(controller.getSnapshot().dialog).toBe('none')
    })
  })

  it('P0-5: saves an untyped entry in ONE entries.update RPC without kind, leaving unrelated entries untouched', async () => {
    const daemon = await startMockR2Daemon()
    const { controller } = await mountDaemonWithConnection(daemon.socketPath)
    await controller.load()

    const capturedARev = controller.entry(daemon.entryA)!.revision
    expect(capturedARev).toBe('rev-a-1')

    // Concurrently mutate unrelated entry B directly on the daemon (simulating CLI edit).
    const b = daemon.state.entries.get(daemon.entryB)!
    daemon.state.entries.set(daemon.entryB, {
      meta: { ...b.meta, alias: 'entry-b-cli-updated', publicName: 'Entry B CLI', revision: 'rev-b-99' },
      secrets: b.secrets,
    })
    daemon.state.revision++
    daemon.state.calls.length = 0

    await controller.saveUntypedEntry({
      entryId: daemon.entryA, expectedRevision: capturedARev, alias: 'entry-a-renamed',
      name: 'Entry A Renamed', description: 'Updated A note', site: 'example.invalid', username: 'a-user',
      secret: { fieldId: 'password', value: 'FAKE-NEW-A-PASSWORD' },
    })
    const updateCalls = daemon.state.calls.filter(c => c.method === 'entries.update')
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]!.params).toMatchObject({
      entryId: daemon.entryA, expectedRevision: 'rev-a-1', alias: 'entry-a-renamed',
      name: 'Entry A Renamed', description: 'Updated A note', site: 'example.invalid', username: 'a-user',
      patch: [{ op: 'set', fieldId: 'password', value: 'FAKE-NEW-A-PASSWORD' }],
    })
    expect(updateCalls[0]!.params).not.toHaveProperty('kind')
    expect(daemon.state.entries.get(daemon.entryB)!.meta).toMatchObject({ alias: 'entry-b-cli-updated', publicName: 'Entry B CLI', revision: 'rev-b-99' })
    expect(daemon.state.entries.get(daemon.entryA)!.meta).toMatchObject({ alias: 'entry-a-renamed', publicName: 'Entry A Renamed', publicPurpose: 'Updated A note' })
    expect(daemon.state.entries.get(daemon.entryA)!.secrets.password).toBe('FAKE-NEW-A-PASSWORD')

    // Metadata-only save omits `patch` (never sends `patch: []`).
    await vi.waitFor(() => { expect(controller.entry(daemon.entryA)!.revision).not.toBe('rev-a-1') })
    const freshARev = controller.entry(daemon.entryA)!.revision
    daemon.state.calls.length = 0
    await controller.saveUntypedEntry({ entryId: daemon.entryA, expectedRevision: freshARev, name: 'Entry A Meta', description: '', site: null, username: null })
    const metaUpdate = daemon.state.calls.find(c => c.method === 'entries.update')!
    expect(metaUpdate.params).not.toHaveProperty('patch')
    expect(metaUpdate.params).not.toHaveProperty('alias')

    // A stale revision is refused by the daemon CAS.
    await expect(controller.saveUntypedEntry({ entryId: daemon.entryA, expectedRevision: freshARev, name: 'Entry A Stale', description: '', site: null, username: null }))
      .rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
  })

  it('P1-9: observes external CLI mutations while Settings is subscribed and stops all polling immediately on unsubscribe', async () => {
    const daemon = await startMockR2Daemon()
    const { controller, getHostState } = await mountDaemonWithConnection(daemon.socketPath, { healthPollMs: 35 })
    const hostState = getHostState()!
    expect(hostState).toBeDefined()

    // ZERO status calls before any subscriber observes hostState.
    await new Promise(r => setTimeout(r, 80))
    expect(daemon.state.calls.filter(c => c.method === 'status')).toHaveLength(0)

    const { container, root, i18n } = setupDom()
    let invalidations = 0
    const observeHealth = () => {
      const pull = async () => {
        const frame = await hostState.read('profile')
        controller.acceptHealth(frame.state)
      }
      const dispose = hostState.observe('profile', () => {
        invalidations++
        void pull()
      })
      void pull()
      return dispose
    }

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n, observeHealth } }, createElement(VaultSettingsPage)))
    })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().entries).toHaveLength(2)
    }, { timeout: 2000 })

    // External CLI adds a new entry and advances daemon revision.
    const entryC = '33333333-3333-4333-8333-333333333333'
    daemon.state.entries.set(entryC, {
      meta: {
        entryId: entryC,
        alias: 'cli-added',
        category: 'account',
        audience: 'ai-and-program',
        publicName: 'CLI Added Account',
        revision: 'rev-c-1',
        fields: [{ fieldId: 'password', ref: `vault://${entryC}/password`, level: 'self', targets: [], programAccess: {} }],
      },
      secrets: { password: 'FAKE-CLI-PASSWORD' },
    })
    daemon.state.revision++

    await vi.waitFor(() => {
      expect(invalidations).toBeGreaterThanOrEqual(1)
      expect(controller.getSnapshot().entries.some(e => e.alias === 'cli-added')).toBe(true)
      expect(container.textContent).toContain('CLI Added Account')
    }, { timeout: 2000 })

    // Unmount Settings -> observeHealth disposes -> ZERO further status polls!
    await act(async () => { root.unmount() })
    await new Promise(r => setTimeout(r, 60))
    const statusCountAfterClose = daemon.state.calls.filter(c => c.method === 'status').length
    await new Promise(r => setTimeout(r, 150))
    expect(daemon.state.calls.filter(c => c.method === 'status').length).toBe(statusCountAfterClose)
  })

  it('P1-10: hides unsupported external-edit / pause-writes button in daemon mode and rejects externalEdit RPC', async () => {
    const daemon = await startMockR2Daemon()
    const { controller, connection } = await mountDaemonWithConnection(daemon.socketPath)
    await controller.load()
    expect(controller.getSnapshot().status?.mode).toBe('daemon')
    expect(controller.getSnapshot().status?.capabilities?.externalEdit).toBe(false)

    const { container, root, i18n } = setupDom()
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultPanel, { visible: true })))
    })
    const buttons = [...container.querySelectorAll('button')].map(b => b.textContent)
    expect(buttons).not.toContain(i18n.t('externalEditBegin'))
    expect(buttons).not.toContain(i18n.t('externalEditEnd'))

    const reply = await connection.rpc!.call!('/api', 'vault.externalEdit.begin', { requestId: randomUUID(), expectedRevision: 'v-1' })
    expect(reply).toMatchObject({ ok: false, error: { code: 'NOT_IMPLEMENTED' } })

    // Legacy-worker mode was removed: omitting capabilities still hides the external-edit button.
    const minimalStatusController = new VaultController({
      rpc: {
        call: async (_ch, method) => method === 'vault.status'
          ? { ok: true, value: { configured: true, available: true, ready: true, status: 'READY', revision: 'v-1', externalEdit: false, writingPaused: false, state: 'ready', reason: 'READY' } }
          : method === 'vault.policy.read'
            ? { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: 'p-1' } }
            : { ok: true, value: { items: [], revision: 'v-1' } },
      },
    })
    cleanups.push(() => minimalStatusController.dispose())
    await minimalStatusController.load()
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller: minimalStatusController, i18n } }, createElement(VaultPanel, { visible: true })))
    })
    expect([...container.querySelectorAll('button')].map(b => b.textContent)).not.toContain(i18n.t('externalEditBegin'))
  })

  it('P1-9b: standalone Settings page without hostState observes external mutations on 4s interval and clears timer on unmount', async () => {
    vi.useFakeTimers()
    let rev = 'v-1'
    let statusCalls = 0
    const entries: UserEntryMetadata[] = [{
      entryId: '11111111-1111-4111-8111-111111111111', alias: 'initial', category: 'account', audience: 'ai-and-program',
      publicName: 'Initial Account', revision: 'e1', fields: [],
    }]
    const controller = new VaultController({
      rpc: {
        call: async (_channel, method) => {
          if (method === 'vault.status') {
            statusCalls++
            return { ok: true, value: { configured: true, available: true, ready: true, status: 'READY', revision: rev, externalEdit: false, writingPaused: false, state: 'ready', reason: 'READY', redaction: { ready: true, reason: 'READY' }, mode: 'daemon' } }
          }
          if (method === 'vault.entries.list') return { ok: true, value: { items: [...entries], revision: rev } }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: rev } }
          return { ok: true, value: { items: [], revision: rev } }
        },
      },
    })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n } = setupDom()

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
      await controller.load()
    })
    expect(container.textContent).toContain('Initial Account')

    // External CLI mutates the vault.
    entries.push({
      entryId: '22222222-2222-4222-8222-222222222222', alias: 'cli-second', category: 'account', audience: 'ai-and-program',
      publicName: 'Second CLI Account', revision: 'e2', fields: [],
    })
    rev = 'v-2'

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(container.textContent).toContain('Second CLI Account')

    // Unmount Settings -> zero further polls even after 20s.
    await act(async () => { root.unmount() })
    const afterUnmount = statusCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(statusCalls).toBe(afterUnmount)
  })

  it('P0-5b: rejects stale direct policy.update snapshots with REVISION_CONFLICT without overwriting unrelated entries', async () => {
    const daemon = await startMockR2Daemon()
    const { connection } = await mountDaemonWithConnection(daemon.socketPath)
    const reply = await connection.rpc!.call!('/api', 'vault.policy.update', {
      requestId: randomUUID(),
      expectedRevision: 'v-stale',
      policy: {
        schemaVersion: 1,
        revision: 1,
        entries: {
          [daemon.entryB]: { alias: 'clobbered-b', category: 'account', publicName: 'Clobbered B', audience: 'ai-and-program', fields: {} },
        },
      },
    })
    expect(reply).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(daemon.state.entries.get(daemon.entryB)!.meta.alias).toBe('entry-b')
  })

  it('P1-12: forwards audit.query filters to daemon and preserves stable ledger IDs across new inserts', async () => {
    const daemon = await startMockR2Daemon()
    // Seed 140 newest OK events (id 11..150) + 10 older failure events (id 1..10) + 1 successful lock (id 151).
    const rows: DaemonAuditRow[] = [
      { id: 151, timestamp: '2026-11-23T06:00:00.000Z', caller: 'dsh-ui', action: 'lock', eventType: 'lock', outcome: 'success', ok: true, resultCode: 'OK' },
    ]
    for (let id = 150; id >= 11; id--) {
      rows.push({
        id, timestamp: '2026-11-23T05:30:00.000Z', caller: 'dsh-ai:sess-ok', action: 'get', eventType: 'get',
        outcome: 'success', ok: true, entryId: daemon.entryA, category: 'account', field: 'password', resultCode: 'OK',
      })
    }
    for (let id = 10; id >= 1; id--) {
      rows.push({
        id, timestamp: '2026-11-23T05:00:00.000Z', caller: 'dsh-ai:sess-deny', action: 'get', eventType: 'get',
        outcome: 'failure', ok: false, entryId: daemon.entryA, category: 'account', field: 'missing', resultCode: 'FIELD_NOT_FOUND',
      })
    }
    daemon.state.audit = rows

    const { connection } = await mountDaemonWithConnection(daemon.socketPath)

    // 1. Denials query forwards `outcome: 'failure'` so older denials beyond the newest 100 rows are returned!
    const denialsRes = await connection.rpc!.call!('/api', 'vault.audit.query', { denialsOnly: true, limit: 20 })
    expect(denialsRes.ok).toBe(true)
    const denialPage = denialsRes.value as { items: Array<{ eventId: string; kind: string; acknowledged?: boolean }> }
    expect(denialPage.items).toHaveLength(10)
    expect(denialPage.items[0]!.eventId).toBe('ledger:10')
    expect(denialPage.items[9]!.eventId).toBe('ledger:1')
    expect(daemon.state.calls.at(-1)).toEqual({
      method: 'audit.query',
      params: { limit: 20, outcome: 'failure' },
    })

    // 2. Explicit daemon filters (`eventType`, `outcome`, `category`, `entryId`, `offset`, `limit`) forward directly.
    const filteredRes = await connection.rpc!.call!('/api', 'vault.audit.query', {
      eventType: 'get', outcome: 'failure', category: 'account', entryId: daemon.entryA, limit: 3, offset: 2,
    })
    expect(filteredRes.ok).toBe(true)
    const filteredPage = filteredRes.value as { items: Array<{ eventId: string }> }
    expect(filteredPage.items.map(i => i.eventId)).toEqual(['ledger:8', 'ledger:7', 'ledger:6'])
    expect(daemon.state.calls.at(-1)).toEqual({
      method: 'audit.query',
      params: { limit: 3, offset: 2, eventType: 'get', outcome: 'failure', category: 'account', entryId: daemon.entryA },
    })

    // 3. Acknowledging ledger:10 stays stable even after 25 brand-new events are inserted at the head!
    const ackRes = await connection.rpc!.call!('/api', 'vault.audit.acknowledge', {
      requestId: randomUUID(), expectedRevision: 'v-1', eventIds: ['ledger:10'],
    })
    expect(ackRes.ok).toBe(true)
    for (let id = 152; id <= 176; id++) {
      daemon.state.audit.unshift({
        id, timestamp: '2026-11-23T06:10:00.000Z', caller: 'dsh-ai:sess-new', action: 'get', eventType: 'get',
        outcome: 'failure', ok: false, entryId: daemon.entryA, category: 'account', field: 'missing', resultCode: 'FIELD_NOT_FOUND',
      })
    }
    const afterInsert = await connection.rpc!.call!('/api', 'vault.audit.query', { denialsOnly: true, limit: 40 })
    const afterItems = (afterInsert.value as { items: Array<{ eventId: string; acknowledged?: boolean }> }).items
    const row10 = afterItems.find(i => i.eventId === 'ledger:10')
    expect(row10).toBeDefined()
    expect(row10!.acknowledged).toBe(true)

    // 4. Successful lock() event normalizes as vault.state (not denial).
    const lockRes = await connection.rpc!.call!('/api', 'vault.audit.query', { eventType: 'lock', outcome: 'success', limit: 5 })
    const lockItems = (lockRes.value as { items: Array<{ eventId: string; kind: string; resultCode: string }> }).items
    expect(lockItems).toEqual([expect.objectContaining({ eventId: 'ledger:151', kind: 'vault.state', resultCode: 'OK' })])
  })

  it('P1-14: aligns DSH RPC frame limit with daemon 2 MiB limit so valid 256 KiB fields succeed while >= 2 MiB frames fail', async () => {
    expect(MAX_FRAME_BYTES).toBe(2 * 1024 * 1024)
    const daemon = await startMockR2Daemon()

    // Valid 256 KiB field value + JSON escaping & envelope (~300 KiB > old 256 KiB cap) succeeds over real UDS.
    const bigValidField = 'A'.repeat(256 * 1024)
    const updated = await callUnixJsonRpc(daemon.socketPath, 'entries.update', {
      entryId: daemon.entryA,
      expectedRevision: 'rev-a-1',
      patch: [{ op: 'set', fieldId: 'large_note', value: bigValidField }],
    }) as UserEntryMetadata
    expect(updated.fields.some(f => f.fieldId === 'large_note')).toBe(true)
    expect(daemon.state.entries.get(daemon.entryA)!.secrets.large_note?.length).toBe(256 * 1024)

    // Payload >= 2 MiB is rejected cleanly before writing to the socket.
    const tooBig = 'B'.repeat(MAX_FRAME_BYTES)
    await expect(callUnixJsonRpc(daemon.socketPath, 'entries.update', {
      entryId: daemon.entryA,
      patch: [{ op: 'set', fieldId: 'too_big', value: tooBig }],
    })).rejects.toMatchObject({ code: 'FIELD_TOO_LARGE' })
  })
})
