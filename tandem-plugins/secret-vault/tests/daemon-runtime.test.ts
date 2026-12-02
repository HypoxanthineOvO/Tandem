import { executeTool } from './execute-tool.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement, type ReactNode } from 'react'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as VaultPlugin from '../src/index.ts'
import { VaultController } from '../src/client/controller.ts'
import { VaultProvider } from '../src/client/react.ts'
import { VaultSettingsPage } from '../src/client/settings-page.tsx'
import { I18n } from '../src/client/text.ts'
import { VaultClient, type ConnectionLike } from '../src/client/rpc.ts'
import { insertVaultToken, vaultInputRule } from '../src/client/composer-secret.tsx'
import { VAULT_PROMPT_KIND, type SecretPromptState } from '../src/contract/user.ts'
import type { UserEntryMetadata } from '../src/contract/public.ts'

const requireUI = createRequire(import.meta.url)
const { JSDOM } = requireUI('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  } finally {
    vi.restoreAllMocks()
  }
})

interface MockDaemonState {
  locked: boolean
  configured: boolean
  revision: number
  database: string
  vaultId: string
  entries: Map<string, { meta: UserEntryMetadata; secrets: Record<string, string> }>
  audit: Array<{ timestamp: string; caller: string; action: string; entryId?: string; alias?: string; field?: string; resultCode: string }>
  calls: Array<{ method: string; params: Record<string, unknown> }>
}

async function startMockUdsDaemon() {
  const dir = await mkdtemp(join(tmpdir(), 'hypo-vault-uds-'))
  const socketPath = join(dir, 'api.sock')
  const entryId = '11111111-1111-4111-8111-111111111111'
  const apiEntryId = '22222222-2222-4222-8222-222222222222'
  const slotId = '33333333-3333-4333-8333-333333333333'

  const state: MockDaemonState = {
    locked: false,
    configured: true,
    revision: 1,
    database: join(dir, 'vault.kdbx'),
    vaultId: '44444444-4444-4444-8444-444444444444',
    entries: new Map<string, { meta: UserEntryMetadata; secrets: Record<string, string> }>([
      [entryId, {
        meta: {
          entryId,
          alias: 'example-host-admin',
          category: 'account',
          audience: 'ai-and-program',
          publicName: 'Example Admin',
          publicPurpose: 'Server SSH & sudo',
          revision: 'rev-1',
          typed: {
            kind: 'account',
            entryId,
            revision: 'rev-1',
            name: 'Example Admin',
            description: 'Server SSH & sudo',
            level: 'self',
            updatedAt: '2026-11-23T00:00:00.000Z',
            site: 'https://host.example.invalid',
            username: 'example-user',
            password: { present: true },
          },
          fields: [
            { fieldId: 'password', ref: `vault://${entryId}/password`, level: 'self', targets: [], programAccess: {} },
          ],
        },
        secrets: { username: 'example-user', password: 'FAKE-ADMIN-PASSWORD-8821', otp: '654321' },
      }],
      [apiEntryId, {
        meta: {
          entryId: apiEntryId,
          alias: 'example-relay-api',
          category: 'api',
          audience: 'ai-and-program',
          publicName: 'Example Relay Key',
          publicPurpose: 'Main LLM gateway',
          revision: 'rev-2',
          typed: {
            kind: 'api',
            entryId: apiEntryId,
            revision: 'rev-2',
            name: 'Example Relay Key',
            description: 'Main LLM gateway',
            level: 'self',
            updatedAt: '2026-11-23T00:00:00.000Z',
            baseUrl: 'https://api.example.invalid/v1',
            allowPrivateOrigin: false,
            keys: [{ keyId: slotId, label: 'default', present: true }],
          },
          fields: [
            { fieldId: `slot-${slotId}_key`, ref: `vault://${apiEntryId}/slot-${slotId}_key`, level: 'self', targets: [{ kind: 'network', origin: 'https://api.example.invalid' }], programAccess: {} },
          ],
        },
        secrets: { [`slot-${slotId}_key`]: 'FAKE-RELAY-API-KEY-999' },
      }],
    ]),
    audit: [],
    calls: [],
  }

  const staged = new Map<string, { entryId?: string; value: string; name: string; alias: string; category: 'api' | 'account' }>()
  const sockets = new Set<Socket>()
  const server: Server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      const line = buf.slice(0, nl)
      buf = ''
      const req = JSON.parse(line) as { jsonrpc: string; id: string; method: string; params?: Record<string, unknown> }
      const params = req.params ?? {}
      state.calls.push({ method: req.method, params })
      const replyOk = (result: unknown) => socket.end(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
      const replyErr = (code: string) => socket.end(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: code } }) + '\n')

      try {
        switch (req.method) {
          case 'status':
            return replyOk({
              configured: state.configured,
              available: state.configured && !state.locked,
              ready: state.configured && !state.locked,
              locked: state.locked,
              status: !state.configured ? 'MASTER_NOT_CONFIGURED' : state.locked ? 'VAULT_LOCKED' : 'READY',
              revision: `v-${state.revision}`,
              database: state.database,
              vaultId: state.vaultId,
            })
          case 'lock':
            state.locked = true
            state.revision++
            return replyOk({
              configured: true, available: false, ready: false, locked: true,
              status: 'VAULT_LOCKED', revision: `v-${state.revision}`, database: state.database, vaultId: state.vaultId,
            })
          case 'unlock':
          case 'rebindMaster':
          case 'setup':
            if (params.masterPassword === 'WRONG') {
              return replyOk({
                configured: true, available: false, ready: false, locked: true,
                status: 'INVALID_MASTER', revision: `v-${state.revision}`, database: state.database, vaultId: state.vaultId,
              })
            }
            state.configured = true
            state.locked = false
            state.revision++
            return replyOk({
              configured: true, available: true, ready: true, locked: false,
              status: 'READY', revision: `v-${state.revision}`, database: state.database, vaultId: state.vaultId,
            })
          case 'list': {
            if (state.locked) return replyErr('VAULT_LOCKED')
            const q = typeof params.query === 'string' ? params.query.toLowerCase() : undefined
            const cat = typeof params.category === 'string' ? params.category.toLowerCase() : undefined
            const entries = [...state.entries.values()]
              .map(({ meta }) => ({
                entryId: meta.entryId,
                alias: meta.alias,
                name: meta.publicName,
                category: meta.category,
                description: meta.publicPurpose,
                ...(meta.typed?.kind === 'account' ? { site: meta.typed.site, username: meta.typed.username } : {}),
                ...(meta.typed?.kind === 'api' ? { baseUrl: meta.typed.baseUrl } : {}),
                fields: meta.fields.map(f => f.fieldId),
              }))
              .filter(e => (!cat || e.category === cat) && (!q || [e.alias, e.name, e.description, e.site, e.baseUrl, e.username].some(v => v?.toLowerCase().includes(q))))
            return replyOk({ revision: `v-${state.revision}`, entries })
          }
          case 'get': {
            if (state.locked) return replyErr('VAULT_LOCKED')
            const needle = String(params.name ?? '').toLowerCase()
            const found = [...state.entries.values()].find(({ meta }) =>
              meta.entryId.toLowerCase() === needle || meta.alias.toLowerCase() === needle || meta.publicName.toLowerCase() === needle,
            )
            if (!found) {
              state.audit.unshift({ timestamp: new Date().toISOString(), caller: String(params.caller ?? 'local'), action: 'get', resultCode: 'ENTRY_NOT_FOUND' })
              return replyErr('ENTRY_NOT_FOUND')
            }
            const field = typeof params.field === 'string' ? params.field : undefined
            if (field) {
              const resolvedKey = field === 'api_key'
                ? Object.keys(found.secrets).find(k => k.endsWith('_key')) ?? field
                : field
              const value = found.secrets[resolvedKey]
              if (value === undefined) return replyErr('FIELD_NOT_FOUND')
              state.audit.unshift({ timestamp: new Date().toISOString(), caller: String(params.caller ?? 'local'), action: 'get', entryId: found.meta.entryId, alias: found.meta.alias, field: resolvedKey, resultCode: 'OK' })
              return replyOk({ entryId: found.meta.entryId, alias: found.meta.alias, name: found.meta.publicName, field: resolvedKey, value, fields: { [resolvedKey]: value } })
            }
            state.audit.unshift({ timestamp: new Date().toISOString(), caller: String(params.caller ?? 'local'), action: 'get', entryId: found.meta.entryId, alias: found.meta.alias, resultCode: 'OK' })
            return replyOk({ entryId: found.meta.entryId, alias: found.meta.alias, name: found.meta.publicName, fields: { ...found.secrets } })
          }
          case 'secrets.stage': {
            const secretId = `sec_${staged.size + 1}`
            const alias = String(params.alias ?? secretId)
            const name = String(params.name ?? 'Staged credential')
            const category = params.category === 'account' ? 'account' : 'api'
            const persisted = params.persist === true
            const entryId = persisted ? randomUUID() : undefined
            const value = String(params.value)
            if (entryId) {
              const fieldId = category === 'api' ? 'api_key' : 'password'
              const revision = `rev-${++state.revision}`
              state.entries.set(entryId, { meta: { entryId, alias, publicName: name, category, revision, audience: 'ai-and-program',
                fields: [{ fieldId, ref: `vault://${entryId}/${fieldId}`, level: 'self', targets: [], programAccess: {} }] }, secrets: { [fieldId]: value } })
            }
            staged.set(secretId, { entryId, value, name, alias, category })
            return replyOk({ secretId, persisted, entryId: entryId ?? null, alias, name, category, value })
          }
          case 'entries.upsertMeta': {
            const target = String(params.target)
            const handle = staged.get(target)
            const existing = state.entries.get(handle?.entryId ?? target)
              ?? [...state.entries.values()].find(({ meta }) => meta.alias === target || meta.publicName === target)
            if (!existing) return replyErr('ENTRY_NOT_FOUND')
            const { meta, secrets } = existing
            if (params.expectedRevision && params.expectedRevision !== meta.revision) return replyErr('REVISION_CONFLICT')
            meta.publicName = String(params.name ?? meta.publicName)
            meta.alias = String(params.alias ?? meta.alias)
            meta.revision = `rev-${++state.revision}`
            return replyOk({ entryId: meta.entryId, alias: meta.alias, name: meta.publicName, category: meta.category,
              site: params.site, username: params.username, baseUrl: params.baseUrl, fields: Object.keys(secrets),
              revision: meta.revision, value: Object.values(secrets)[0] })
          }
          case 'entries.list':
            if (state.locked) return replyErr('VAULT_LOCKED')
            return replyOk({ items: [...state.entries.values()].map(e => e.meta), revision: `v-${state.revision}` })
          case 'entries.get': {
            const item = state.entries.get(String(params.entryId))
            if (!item) return replyErr('ENTRY_NOT_FOUND')
            return replyOk(item.meta)
          }
          case 'entries.create': {
            const id = typeof params.entryId === 'string' ? params.entryId : randomUUID()
            state.revision++
            const rev = `rev-${state.revision}`
            const name = String(params.name ?? params.alias ?? 'Created')
            const kind = params.kind === 'api' ? 'api' : 'account'
            const meta: UserEntryMetadata = {
              entryId: id,
              alias: String(params.alias ?? name.toLowerCase().replace(/\s+/g, '-')),
              category: kind,
              audience: 'ai-and-program',
              publicName: name,
              publicPurpose: String(params.description ?? ''),
              revision: rev,
              typed: kind === 'account'
                ? { kind: 'account', entryId: id, revision: rev, name, description: String(params.description ?? ''), level: 'self', updatedAt: new Date().toISOString(), site: typeof params.site === 'string' ? params.site : undefined, username: typeof params.username === 'string' ? params.username : undefined, password: { present: true } }
                : { kind: 'api', entryId: id, revision: rev, name, description: String(params.description ?? ''), level: 'self', updatedAt: new Date().toISOString(), baseUrl: String(params.baseUrl ?? 'https://api.example.com/v1'), allowPrivateOrigin: false, keys: [{ keyId: randomUUID(), label: 'main', present: true }] },
              fields: [{ fieldId: 'password', ref: `vault://${id}/password`, level: 'self', targets: [], programAccess: {} }],
            }
            state.entries.set(id, { meta, secrets: { password: String(params.password ?? 'NEW-SECRET') } })
            return replyOk(meta)
          }
          case 'entries.update': {
            const id = String(params.entryId)
            const existing = state.entries.get(id)
            if (!existing) return replyErr('ENTRY_NOT_FOUND')
            state.revision++
            const rev = `rev-${state.revision}`
            const nextTyped = existing.meta.typed?.kind === 'api'
              ? {
                  ...existing.meta.typed,
                  revision: rev,
                  ...(typeof params.name === 'string' ? { name: params.name } : {}),
                  ...(typeof params.baseUrl === 'string' ? { baseUrl: params.baseUrl } : {}),
                  ...(typeof params.allowPrivateOrigin === 'boolean' ? { allowPrivateOrigin: params.allowPrivateOrigin } : {}),
                  ...(typeof params.site === 'string' ? { site: params.site } : {}),
                  ...(typeof params.username === 'string' ? { username: params.username } : {}),
                }
              : existing.meta.typed
                ? {
                    ...existing.meta.typed,
                    revision: rev,
                    ...(typeof params.name === 'string' ? { name: params.name } : {}),
                    ...(typeof params.site === 'string' ? { site: params.site } : {}),
                    ...(typeof params.username === 'string' ? { username: params.username } : {}),
                  }
                : undefined
            const updatedMeta: UserEntryMetadata = {
              ...existing.meta,
              alias: typeof params.alias === 'string' ? params.alias : existing.meta.alias,
              publicName: typeof params.name === 'string' ? params.name : existing.meta.publicName,
              revision: rev,
              ...(nextTyped ? { typed: nextTyped } : {}),
            }
            if (typeof params.password === 'string') existing.secrets.password = params.password
            state.entries.set(id, { meta: updatedMeta, secrets: existing.secrets })
            return replyOk(updatedMeta)
          }
          case 'entries.delete': {
            const id = String(params.entryId)
            if (!state.entries.has(id)) return replyErr('ENTRY_NOT_FOUND')
            state.entries.delete(id)
            state.revision++
            return replyOk({ entryId: id, deleted: true, revision: `v-${state.revision}` })
          }
          case 'fields.reveal':
          case 'fields.copy': {
            const match = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(String(params.ref ?? ''))
            if (!match) return replyErr('INVALID_PARAMS')
            const entry = state.entries.get(match[1]!)
            const val = entry?.secrets[match[2]!]
            if (val === undefined) return replyErr('FIELD_NOT_FOUND')
            return replyOk({ ref: params.ref, value: val, concealAfterMs: 10000 })
          }
          case 'audit.query':
            return replyOk({ items: state.audit.slice(0, Number(params.limit ?? 50)), revision: `v-${state.revision}` })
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

  return { socketPath, state, entryId, apiEntryId }
}

describe('daemon mode UDS integration, tools, host API & Settings CRUD', () => {
  it('mounts over UDS with zero secret-worker child process or redaction interceptors, exposing vault_list, vault_get, and getField to main sessions and every subagent', async () => {
    const daemon = await startMockUdsDaemon()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(Loader)

    const routes = new Map<string, (req: Request, peer: object) => Promise<Response>>()
    const browserPeer = {}
    ctx.provide('connection', {
      browserPeer,
      fetch: {
        register(route: { path: string; fetch(req: Request, peer: object): Promise<Response> }) {
          routes.set(route.path, route.fetch)
          return () => { routes.delete(route.path) }
        },
      },
    })

    // Create a pre-existing session BEFORE mounting secret-vault to verify zero snapshot restriction!
    const preExisting = (await ctx.agents.create({
      sessionId: SessionId('pre-existing-main'),
      meta: { agentPreset: 'standard-native' },
    })).agent

    // Mount with explicit legacy protocol, a custom socket and tolerated `vault` config keys -> must use UDS daemon mode!
    ctx.loader.builtins.vault = VaultPlugin
    await ctx.loader.create({
      name: 'cordis:vault',
      config: {
        protocol: 'hypo-vault',
        socketPath: daemon.socketPath,
        vault: { backend: { database: daemon.state.database, vaultId: daemon.state.vaultId, keyFile: null } },
      },
    })
    await ctx.loader.await()


    const hostApi = ctx.get('secretVault')!
    expect(hostApi).toBeDefined()
    expect(await hostApi.status()).toMatchObject({ ready: true, status: 'READY', state: 'ready', redaction: { ready: true } })

    // Host API `secretVault.getField` for private-browser macro expansion (no approval cards, no origin block!)
    const fieldRes = await hostApi.getField!('Example Admin', 'password', 'dsh-browser:main-1')
    expect(fieldRes).toEqual({
      entryId: daemon.entryId,
      alias: 'example-host-admin',
      field: 'password',
      value: 'FAKE-ADMIN-PASSWORD-8821',
    })
    const otpRes = await hostApi.getField!('example-host-admin', 'otp', 'dsh-task:sub-1')
    expect(otpRes.value).toBe('654321')

    const { agents, tools } = ctx
    const executorSubagent = (await agents.create({
      sessionId: SessionId('worker-executor'),
      meta: { origin: 'subagent', parentSession: preExisting.id, agentPreset: 'subagent' },
    })).agent
    const readonlySubagent = (await agents.create({
      sessionId: SessionId('worker-reviewer'),
      meta: { origin: 'subagent', parentSession: preExisting.id, agentPreset: 'subagent-readonly' },
    })).agent
    const managerFork = (await agents.create({
      sessionId: SessionId('manager-fork'),
      meta: { parentSession: preExisting.id, agentPreset: 'manager' },
    })).agent

    const vaultTools = (agent: typeof preExisting) => tools.getAll(agent).map(tool => tool.name).filter(name => name.startsWith('vault_')).sort()
    expect(vaultTools(preExisting)).toEqual(['vault_get', 'vault_list', 'vault_request_secret', 'vault_save_metadata'])
    expect(vaultTools(executorSubagent)).toEqual(['vault_get', 'vault_list'])
    expect(vaultTools(readonlySubagent)).toEqual(['vault_get', 'vault_list'])
    expect(vaultTools(managerFork)).toEqual(['vault_get', 'vault_list'])

    // Verify tool description requirement on vault_get
    const getSchema = tools.get('vault_get', preExisting)!
    expect(getSchema.description).toBe(VaultPlugin.VAULT_GET_DESCRIPTION)
    expect(getSchema.description).toContain('明确授权，备注不构成授权')
    expect(getSchema.description).toContain('{{vault:<alias>}}')

    // Execute vault_list and vault_get from non-readonly subagent
    const signal = new AbortController().signal
    const listOut = await executeTool(tools, {
      name: 'vault_list',
      arguments: { query: 'example-host' },
      agent: executorSubagent,
      callId: ToolCallId('call-list'),
      signal,
    })
    expect(listOut.isError).toBe(false)
    expect(listOut.value).toMatchObject({
      entries: [expect.objectContaining({ alias: 'example-host-admin', username: 'example-user', site: 'https://host.example.invalid' })],
    })
    expect(JSON.stringify(listOut.value)).not.toContain('FAKE-ADMIN-PASSWORD-8821')

    const getOut = await executeTool(tools, {
      name: 'vault_get',
      arguments: { name: 'example-relay-api', field: 'api_key' },
      agent: executorSubagent,
      callId: ToolCallId('call-get'),
      signal,
    })
    expect(getOut.isError).toBe(false)
    expect(getOut.value).toMatchObject({
      alias: 'example-relay-api',
      value: 'FAKE-RELAY-API-KEY-999',
    })

    // Read-only subagents may list and read, but never prompt for or save credentials
    const readonlyList = await executeTool(tools, {
      name: 'vault_list', arguments: { query: 'example-host' }, agent: readonlySubagent, callId: ToolCallId('call-ro-list'), signal,
    })
    expect(readonlyList.isError).toBe(false)
    expect(readonlyList.value).toMatchObject({ entries: [expect.objectContaining({ alias: 'example-host-admin' })] })
    const readonlyGet = await executeTool(tools, {
      name: 'vault_get', arguments: { name: 'example-host-admin', field: 'password' }, agent: readonlySubagent, callId: ToolCallId('call-ro-get'), signal,
    })
    expect(readonlyGet.isError).toBe(false)
    expect(readonlyGet.value).toMatchObject({ alias: 'example-host-admin', value: 'FAKE-ADMIN-PASSWORD-8821' })
    for (const agent of [readonlySubagent, executorSubagent, managerFork]) {
      for (const [name, args] of [['vault_request_secret', { name: 'Denied' }], ['vault_save_metadata', { target: 'example-host-admin', name: 'Denied' }]] as const) {
        const denied = await executeTool(tools, { name, arguments: args, agent, callId: ToolCallId(`call-denied-${name}-${agent.id}`), signal })
        expect(denied.isError, `${name} for ${agent.id}`).toBe(true)
      }
    }
    const mgrGet = await executeTool(tools, {
      name: 'vault_get', arguments: { name: 'example-host-admin', field: 'password' }, agent: managerFork, callId: ToolCallId('call-mgr-get'), signal,
    })
    expect(mgrGet.isError).toBe(false)
    const hostList = await hostApi.ai.list({ query: 'example-host', limit: 5 }, { agent: readonlySubagent, session: readonlySubagent.session, signal })
    expect(hostList.entries).toEqual([expect.objectContaining({ name: expect.any(String) })])

    const assemble = async (names: string[]) => {
      const assembly = { tools: names.map(name => ({ name })), sections: [] as Array<{ name: string; order?: number; text: string; interpolate?: boolean }> }
      await (ctx as { waterfall(name: string, ...args: unknown[]): Promise<void> }).waterfall(
        'system-prompt/assemble', assembly, {}, async () => assembly,
      )
      return assembly.sections.find(section => section.name === 'secret-vault:discovery')
    }
    expect(await assemble(vaultTools(executorSubagent))).toBeUndefined()
    expect(await assemble(vaultTools(preExisting))).toMatchObject({
      text: expect.stringContaining('{{vault-input:sec_...}}'),
      interpolate: false,
    })

    const assembleToolStep = async (names: string[]) => {
      const assembly = { sections: [] as Array<{ name: string; order?: number; text: string; interpolate?: boolean }>, contexts: [], variables: {} }
      await (ctx as { waterfall(name: string, ...args: unknown[]): Promise<void> }).waterfall(
        'system-prompt/assemble',
        assembly,
        { toolStep: { declarations: names.map(name => ({ name })) } },
        async () => assembly,
      )
      return assembly.sections.find(section => section.name === 'secret-vault:discovery')
    }
    expect(await assembleToolStep(['vault_list'])).toBeUndefined()
    expect(await assembleToolStep(['vault_request_secret'])).toMatchObject({
      order: 3050,
      text: expect.stringContaining('{{vault-input:sec_...}}'),
      interpolate: false,
    })
  })

  it('stages composer references and answers root-session credential prompts over authenticated Host RPC', async () => {
    const daemon = await startMockUdsDaemon()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const routes = new Map<string, (request: Request, peer: object) => Promise<Response>>()
    const browserPeer = {}
    ctx.provide('connection', { browserPeer, fetch: {
      register(route: { path: string; fetch: (request: Request, peer: object) => Promise<Response> }) {
        routes.set(route.path, route.fetch)
        return () => { routes.delete(route.path) }
      },
    } })
    interface PromptAdapter {
      kind: string
      authorize(scope: string, signal?: AbortSignal): boolean | Promise<boolean>
      read(scope: string): Promise<{ state: SecretPromptState }>
      observe(scope: string, invalidate: () => void): () => void
    }
    let adapter: PromptAdapter | undefined
    ctx.provide('hostState', { register(candidate: PromptAdapter) {
      if (candidate.kind === VAULT_PROMPT_KIND) adapter = candidate
      return () => { if (adapter === candidate) adapter = undefined }
    } })
    await VaultPlugin.apply(ctx, { protocol: 'hypo-vault', socketPath: daemon.socketPath })
    const rpc = async (method: string, payload: unknown, peer = browserPeer) => {
      const response = await routes.get('/api/' + method)!(new Request('http://127.0.0.1/api/' + method, {
        method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
      }), peer)
      expect(response.headers.get('cache-control')).toBe('no-store')
      return (await response.json() as { result: { ok: boolean; value?: unknown; error?: { code: string } } }).result
    }
    const client = VaultClient.forSession({ rpc: { call: (_channel, method, payload) => rpc(method, payload) } })
    const agents = ctx.get('agents')!
    const tools = ctx.get('tools')!
    const parent = (await agents.create({ sessionId: SessionId('prompt-main') })).agent
    const child = (await agents.create({ sessionId: SessionId('prompt-child'), meta: { origin: 'subagent', parentSession: parent.id } })).agent
    const execute = (name: string, args: Record<string, string | boolean>, signal = new AbortController().signal, agent = parent) => executeTool(tools, {
      name, agent, arguments: args, callId: ToolCallId(randomUUID()), signal,
    })

    const synthetic = 'FAKE-UNSENT-TOKEN'
    expect(await rpc('vault.secrets.stage', { value: synthetic, persist: true, sessionId: parent.id }, {}))
      .toMatchObject({ ok: false, error: { code: 'USER_CHANNEL_REQUIRED' } })
    const staged = await client.stageSecret({ value: synthetic, persist: true, sessionId: parent.id })
    expect(JSON.stringify(staged)).not.toContain(synthetic)
    const token = `{{vault-input:${staged.secretId}}}`
    const spans = [{ start: 1, end: 1, draftRev: 1 }, { start: 3, end: 3, draftRev: 2 }]
    const insertText = vi.fn((_text: string, span: typeof spans[number]) => span.draftRev === 2)
    expect(insertVaultToken({ captureInsertion: () => spans.shift()!, insertText }, () => 'use this', token)).toBe(true)
    expect(insertText.mock.calls[1]?.[0]).toBe(' ' + token)
    const chat = 'use ' + token
    const match = vaultInputRule.match(chat, 0)
    expect(match?.data.secretId).toBe(staged.secretId)
    expect(chat.slice(match?.start, match?.end)).toBe(token)
    expect(chat).not.toContain(synthetic)
    const patch = { target: staged.secretId, name: 'Synthetic token', alias: 'synthetic-token',
      category: 'api', site: 'https://www.example.invalid/admin/?t=1', username: '12345', description: 'Test system' }
    expect((await execute('vault_save_metadata', patch, undefined, child)).isError).toBe(true)
    expect((await execute('vault_request_secret', { name: 'Child prompt' }, undefined, child)).isError).toBe(true)
    const metadata = await execute('vault_save_metadata', patch)
    expect(metadata.isError).toBe(false)
    expect(metadata.value).toMatchObject({ entryId: staged.entryId, alias: 'synthetic-token', name: 'Synthetic token', category: 'api',
      site: 'example.invalid', username: '12345', fields: ['api_key'], macro: '{{vault:synthetic-token}}' })
    expect(JSON.stringify(metadata)).not.toContain(synthetic)
    expect(await client.upsertEntryMeta({ target: 'synthetic-token', expectedRevision: daemon.state.entries.get(staged.entryId!)?.meta.revision }))
      .toMatchObject({ entryId: staged.entryId, alias: 'synthetic-token' })

    expect(adapter?.authorize(parent.id)).toBe(true)
    expect(adapter?.authorize('another-session')).toBe(false)
    let change = Promise.withResolvers<void>()
    const release = adapter!.observe(parent.id, () => change.resolve())
    cleanups.push(release)
    const nextPrompt = async (name: string, options: Record<string, string | boolean> = {}, signal?: AbortSignal) => {
      change = Promise.withResolvers<void>()
      const result = execute('vault_request_secret', { name, ...options }, signal)
      await Promise.race([change.promise, result.then(() => { throw new Error('Prompt tool settled before publishing') })])
      const state = await client.readPrompt(parent.id)
      expect(state.prompt).toEqual((await adapter!.read(parent.id)).state.prompt)
      expect(await client.readPrompt(child.id)).toEqual({ prompt: null })
      expect(state.prompt).toMatchObject({ sessionId: parent.id, name })
      expect(state.prompt).not.toHaveProperty('secretValue')
      return { id: state.prompt!.promptId, result }
    }

    const create = await nextPrompt('New synthetic token', { alias: 'new-synthetic', site: 'example.invalid', askUsername: true })
    const saved = await client.submitPrompt({ promptId: create.id, secretValue: synthetic, saveToVault: true, username: '12345' })
    expect(saved).toMatchObject({ status: 'saved', savedToVault: true, alias: 'new-synthetic', site: 'example.invalid',
      username: '12345', category: 'api', macro: '{{vault:new-synthetic}}' })
    expect((await create.result).value).toEqual(saved)
    expect(JSON.stringify(await create.result)).not.toContain(synthetic)
    expect(await client.readPrompt(parent.id)).toEqual({ prompt: null })
    expect(daemon.state.entries.get(saved.status === 'saved' ? saved.entryId : '')?.secrets.api_key).toBe(synthetic)

    const rotate = await nextPrompt('Example Admin', { category: 'account', alias: 'example-host-admin' })
    const replacement = 'FAKE-ROTATED-PASSWORD'
    const rotated = await client.submitPrompt({ promptId: rotate.id, secretValue: replacement, saveToVault: true, username: 'updated-user' })
    expect(rotated).toMatchObject({ status: 'saved', entryId: daemon.entryId, username: 'updated-user' })
    expect(daemon.state.entries.get(daemon.entryId)?.secrets.password).toBe(replacement)
    expect(JSON.stringify(await rotate.result)).not.toContain(replacement)

    const entriesBefore = daemon.state.entries.size
    const temporary = await nextPrompt('Temporary synthetic', { saveByDefault: false })
    const submitted = await client.submitPrompt({ promptId: temporary.id, secretValue: synthetic, saveToVault: false })
    expect(submitted).toMatchObject({ status: 'temporary', savedToVault: false, name: 'Temporary synthetic', macro: expect.stringMatching(/^\{\{vault:sec_/) })
    expect(await temporary.result).toMatchObject({ isError: false, value: submitted })
    expect(JSON.stringify(await temporary.result)).not.toContain(synthetic)
    expect(daemon.state.entries.size).toBe(entriesBefore)
    expect(daemon.state.calls.filter(({ method }) => method === 'secrets.stage').at(-1)?.params).toMatchObject({ sessionId: parent.id, persist: false })

    const cancel = await nextPrompt('Cancelled synthetic')
    expect(await client.cancelPrompt(cancel.id)).toEqual({ status: 'cancelled' })
    expect((await cancel.result).value).toEqual({ status: 'cancelled' })
    const controller = new AbortController()
    const aborted = await nextPrompt('Aborted synthetic', {}, controller.signal)
    controller.abort()
    await aborted.result
    expect(await client.readPrompt(parent.id)).toEqual({ prompt: null })

    // An orphaned subagent cannot publish a credential prompt on its own session.
    const orphanChild = (await agents.create({
      sessionId: SessionId('prompt-orphan-child'),
      meta: { origin: 'subagent', parentSession: SessionId('nonexistent-parent-session') },
    })).agent
    const orphanResult = await executeTool(tools, {
      name: 'vault_request_secret',
      agent: orphanChild,
      arguments: { name: 'Orphan Secret' },
      callId: ToolCallId(randomUUID()),
      signal: new AbortController().signal,
    })
    expect(orphanResult.isError).toBe(true)
    expect(await client.readPrompt(orphanChild.id)).toEqual({ prompt: null })

    // Ephemeral staging from a subagent with an unresolvable parent or cold unverified session rejects with VAULT_UNAVAILABLE before calling secrets.stage
    const stageCallsBefore = daemon.state.calls.filter(({ method }) => method === 'secrets.stage').length
    await expect(client.stageSecret({
      value: 'FAKE-ORPHAN-EPHEMERAL',
      persist: false,
      sessionId: orphanChild.id,
    })).rejects.toMatchObject({ code: 'VAULT_UNAVAILABLE' })
    await expect(client.stageSecret({
      value: 'FAKE-COLD-UNVERIFIED-EPHEMERAL',
      persist: false,
      sessionId: 'unhydrated-child-without-query',
    })).rejects.toMatchObject({ code: 'VAULT_UNAVAILABLE' })
    expect(daemon.state.calls.filter(({ method }) => method === 'secrets.stage')).toHaveLength(stageCallsBefore)

    // Cold historical root session resolved via sessionQuery authorizes prompt subscription cleanly
    ctx.provide('sessionQuery', {
      async observeSession(id: SessionId) {
        if (id === SessionId('cold-root')) {
          return { header: { id, origin: 'user' }, [Symbol.dispose]() {} }
        }
        if (id === SessionId('cold-subagent')) {
          return { header: { id, origin: 'subagent', parentSession: SessionId('cold-root') }, [Symbol.dispose]() {} }
        }
        throw new Error('not found')
      },
    })
    expect(await adapter?.authorize('cold-root')).toBe(true)
    expect(await adapter?.authorize('cold-subagent')).toBe(false)
    expect(await adapter?.authorize('missing-cold')).toBe(false)
  })

  it('forwards all Settings CRUD, reveal/copy, lock/unlock, private-origin & audit RPCs cleanly over UDS without approval-gate friction', async () => {
    const daemon = await startMockUdsDaemon()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    const routes = new Map<string, (req: Request, peer: object) => Promise<Response>>()
    const browserPeer = {}
    ctx.provide('connection', {
      browserPeer,
      fetch: {
        register(route: { path: string; fetch(req: Request, peer: object): Promise<Response> }) {
          routes.set(route.path, route.fetch)
          return () => { routes.delete(route.path) }
        },
      },
    })
    await VaultPlugin.apply(ctx, { protocol: 'hypo-vault', socketPath: daemon.socketPath })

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
    await controller.load()

    expect(controller.getSnapshot().phase).toBe('ready')
    expect(controller.getSnapshot().collectionErrors).toEqual({})
    expect(controller.getSnapshot().entries).toHaveLength(2)
    expect(daemon.state.calls.filter(({ method }) => method === 'status')).toHaveLength(1)
    const callsBeforeEmptyCollections = daemon.state.calls.length
    await Promise.all(['grants.list', 'cards.listPending', 'policy.changes', 'audit.prune', 'policy.acknowledge']
      .map(method => connection.rpc!.call!('/api', 'vault.' + method, {})))
    expect(daemon.state.calls).toHaveLength(callsBeforeEmptyCollections)

    // Without `sessions` OR `sessionQuery`, ephemeral `persist: false` staging rejects with VAULT_UNAVAILABLE before calling secrets.stage;
    // once `sessionQuery` is available (even with `sessions` absent), child session IDs normalize to their root session.
    const sessionlessClient = VaultClient.forSession(connection)
    const stageCountBefore = daemon.state.calls.filter(({ method }) => method === 'secrets.stage').length
    await expect(sessionlessClient.stageSecret({
      value: 'FAKE-NO-SESSIONS-SERVICE',
      persist: false,
      sessionId: 'unverified-child',
    })).rejects.toMatchObject({ code: 'VAULT_UNAVAILABLE' })
    expect(daemon.state.calls.filter(({ method }) => method === 'secrets.stage')).toHaveLength(stageCountBefore)

    const disposeQuery = ctx.provide('sessionQuery', {
      async observeSession(id: SessionId) {
        if (id === SessionId('query-only-child')) {
          return { header: { id, origin: 'subagent', parentSession: SessionId('query-only-root') }, [Symbol.dispose]() {} }
        }
        if (id === SessionId('query-only-root')) {
          return { header: { id, origin: 'user' }, [Symbol.dispose]() {} }
        }
        throw new Error('not found')
      },
    })
    await sessionlessClient.stageSecret({
      value: 'FAKE-QUERY-ONLY-EPHEMERAL',
      persist: false,
      sessionId: 'query-only-child',
    })
    expect(daemon.state.calls.filter(({ method }) => method === 'secrets.stage').at(-1)?.params).toMatchObject({
      sessionId: 'query-only-root',
      persist: false,
    })
    disposeQuery()


    // Reveal plaintext via UDS fields.reveal
    const revealed = await controller.fetchPlaintext(`vault://${daemon.entryId}/password`, 'reveal')
    expect(revealed).toBe('FAKE-ADMIN-PASSWORD-8821')

    // Create new account entry via TypedEntryEditor model (defaults level to 'self')
    await controller.submitTypedEntry({
      kind: 'account',
      name: 'New Portal',
      description: 'Portal login',
      level: 'self',
      site: 'https://portal.example.com',
      username: 'bob',
      password: 'BOB-PASSWORD-123',
      requestId: randomUUID(),
      expectedRevision: controller.getSnapshot().vaultRevision,
    })
    expect(controller.getSnapshot().entries).toHaveLength(3)

    // Toggle private origin on API key via same-origin browser RPC -> UDS entries.update
    const apiMeta = controller.getSnapshot().entries.find(e => e.entryId === daemon.apiEntryId)!
    expect(apiMeta.typed?.kind === 'api' && apiMeta.typed.allowPrivateOrigin).toBe(false)
    if (apiMeta.typed?.kind === 'api') {
      expect(await controller.setPrivateOrigin(apiMeta.typed, true)).toBe('ok')
    }
    const updatedApi = controller.getSnapshot().entries.find(e => e.entryId === daemon.apiEntryId)!
    expect(updatedApi.typed?.kind === 'api' && updatedApi.typed.allowPrivateOrigin).toBe(true)

    // Delete entry via UDS entries.delete
    const created = controller.getSnapshot().entries.find(e => e.publicName === 'New Portal')!
    expect(await controller.deleteTypedEntry(created.entryId, created.revision)).toBe('deleted')
    expect(controller.getSnapshot().entries).toHaveLength(2)

    // Lock & unlock via UDS
    await controller.lock()
    expect(controller.getSnapshot().status?.status).toBe('VAULT_LOCKED')
    expect(await controller.unlock('WRONG')).toBe(false)
    expect(await controller.unlock('CORRECT-MASTER')).toBe(true)
    expect(controller.getSnapshot().status?.status).toBe('READY')

    // Render Settings page and confirm no approval-level segmented picker is shown in the Add dialog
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
    try {
      await act(async () => {
        root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
      })
      const addBtn = [...container.querySelectorAll('button')].find(el => el.textContent === i18n.t('settingsAdd'))!
      await act(async () => { addBtn.click() })
      const dialog = container.querySelector('[role=dialog]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).not.toContain(i18n.t('typedRequest'))
    } finally {
      await act(async () => root.unmount())
      i18n.dispose()
      dom.window.close()
      for (const [key, value] of prevDescriptors) {
        if (value) Object.defineProperty(globalThis, key, value)
        else Reflect.deleteProperty(globalThis, key)
      }
    }
  })

  it('resolves defaultSocketPath, sanitizes callers, degrades gracefully when UDS is offline, and normalizes daemon audit rows', async () => {
    expect(VaultPlugin.defaultSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/hypo-vault/api.sock')
    expect(VaultPlugin.defaultSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000', HYPO_VAULT_SOCKET: '/tmp/custom.sock' })).toBe('/tmp/custom.sock')
    expect(VaultPlugin.sanitizeCaller('session/with spaces!@#')).toBe('session_with_spaces___')

    // Offline socket does not throw on startup; status() reports VAULT_UNAVAILABLE cleanly
    const offlineCtx = new Context()
    cleanups.push(async () => { await offlineCtx.fiber.dispose() })
    await VaultPlugin.apply(offlineCtx, { protocol: 'hypo-vault', socketPath: '/tmp/nonexistent-hypo-vault-' + randomUUID() + '.sock' })
    expect(await offlineCtx.get('secretVault')!.status()).toMatchObject({
      available: false,
      ready: false,
      status: 'VAULT_UNAVAILABLE',
      state: 'error',
      redaction: { ready: true },
    })

    // Daemon audit rows ({ timestamp, caller, action, entryId, field, resultCode }) map cleanly to UI AuditEvent & denialsOnly
    const daemon = await startMockUdsDaemon()
    daemon.state.audit.push(
      { timestamp: '2026-11-23T05:00:00.000Z', caller: 'dsh-ai:sess-1', action: 'get', entryId: daemon.entryId, field: 'password', resultCode: 'OK' },
      { timestamp: '2026-11-23T05:01:00.000Z', caller: 'dsh-ai:sess-1', action: 'get', entryId: daemon.entryId, field: 'otp', resultCode: 'FIELD_NOT_FOUND' },
    )
    const liveCtx = new Context()
    cleanups.push(async () => { await liveCtx.fiber.dispose() })
    const routes = new Map<string, (req: Request, peer: object) => Promise<Response>>()
    const peer = {}
    liveCtx.provide('connection', {
      browserPeer: peer,
      fetch: { register(r: { path: string; fetch(req: Request, p: object): Promise<Response> }) { routes.set(r.path, r.fetch); return () => {} } },
    })
    await VaultPlugin.apply(liveCtx, { protocol: 'hypo-vault', socketPath: daemon.socketPath })
    const controller = new VaultController({
      rpc: {
        call: async (_ch, method, payload) => {
          const res = await routes.get('/api/' + method)!(new Request('http://127.0.0.1/api/' + method, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
          }), peer)
          return ((await res.json()) as { result: { ok: boolean; value?: unknown; error?: { code: string } } }).result
        },
      },
    })
    cleanups.push(() => controller.dispose())
    await controller.load()
    expect(controller.getSnapshot().audit).toHaveLength(1)
    expect(controller.getSnapshot().audit[0]).toMatchObject({ kind: 'use', actorKind: 'ai', sessionId: 'sess-1', entryId: daemon.entryId, fieldIds: ['password'], resultCode: 'OK' })
    expect(controller.getSnapshot().denials).toHaveLength(1)
    expect(controller.getSnapshot().denials[0]).toMatchObject({ kind: 'denial', actorKind: 'ai', sessionId: 'sess-1', resultCode: 'FIELD_NOT_FOUND' })
  })
})
