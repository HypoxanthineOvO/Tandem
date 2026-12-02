import { executeTool } from './execute-tool.ts'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import * as VaultPlugin from '../src/index.ts'
import { VaultController } from '../src/client/controller.ts'
import { VaultClient } from '../src/client/rpc.ts'
import { uniqueDerivedAlias } from '../src/contract/site.ts'
import { VAULT_PROMPT_KIND, type SecretPromptState } from '../src/contract/user.ts'

const hypoVaultRoot = process.env.HYPO_VAULT_ROOT
const daemonEntry = join(hypoVaultRoot ?? '', 'src', 'daemon.ts')
const workerEntry = join(hypoVaultRoot ?? '', 'src', 'worker.ts')
const keepassCli = '/usr/bin/keepassxc-cli'
const canRunRealDaemon = Boolean(hypoVaultRoot) && existsSync(daemonEntry)
  && existsSync(workerEntry)
  && existsSync(keepassCli)
  && readFileSync(workerEntry, 'utf8').includes('secrets.stage')

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startRealHypoVaultDaemon() {
  const dir = mkdtempSync('/tmp/hv-dsh-e2e-')
  chmodSync(dir, 0o700)
  const vaultId = randomUUID()
  const master = 'e2e-synthetic-master-' + randomUUID()
  const database = join(dir, 'vault.kdbx')
  const vaultDir = join(dir, vaultId)
  const mappingPath = join(vaultDir, 'mapping.json')
  const policyPath = join(dir, 'secret-vault.policy.yml')
  const configPath = join(dir, 'config.json')
  const runtimeDir = join(dir, 'rt')
  const stateDir = join(dir, 'state')
  mkdirSync(vaultDir, { mode: 0o700 })
  mkdirSync(runtimeDir, { mode: 0o700 })
  mkdirSync(stateDir, { mode: 0o700 })

  const created = spawnSync(keepassCli, ['db-create', '-q', '-p', '-t', '100', database], {
    input: `${master}\n${master}\n`,
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (created.status !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error('keepassxc-cli db-create failed: ' + created.stderr)
  }
  chmodSync(database, 0o600)
  const stat = statSync(database)
  const digest = createHash('sha256').update(readFileSync(database)).digest('hex')
  writeFileSync(
    mappingPath,
    JSON.stringify({
      version: 1,
      vaultId,
      revision: randomUUID(),
      fingerprint: `${stat.ino}:${stat.size}:${stat.mtimeMs}:${digest}`,
      entries: {},
    }),
    { mode: 0o600 },
  )
  writeFileSync(
    policyPath,
    'schemaVersion: 1\nrevision: 1\nentries: {}\n',
    { mode: 0o600 },
  )
  writeFileSync(
    configPath,
    JSON.stringify({ schemaVersion: 1, database: { path: database, vaultId } }),
    { mode: 0o600 },
  )

  const socketPath = join(runtimeDir, 'hypo-vault', 'api.sock')
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    HYPO_VAULT_CONFIG: configPath,
    HYPO_VAULT_STATE_DIR: stateDir,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(dir, 'missing-bus'),
  }
  const child: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', daemonEntry], {
    cwd: hypoVaultRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = new Promise<number | null>(resolve => child.once('close', resolve))
  await new Promise<void>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', chunk => {
      stdout += String(chunk)
      if (stdout.includes('hypo-vaultd ready')) resolve()
    })
    child.stderr!.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    void exited.then(code => reject(new Error(`hypo-vaultd exited early (${code}): ${stderr}`)))
  })

  cleanups.push(async () => {
    try {
      child.kill('SIGTERM')
      await exited
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  return { socketPath, master, dir, database, vaultId, vaultDir, policyPath }
}

describe.skipIf(!canRunRealDaemon)('Real Hypo-Vault daemon <-> DSH secret-vault end-to-end integration', () => {
  it('handles userless keys, URL domain matching, fresh reveals after edit, secret staging, metadata upsert, and interactive prompts', async () => {
    const daemon = await startRealHypoVaultDaemon()
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)

    const routes = new Map<string, (request: Request, peer: object) => Promise<Response>>()
    const browserPeer = {}
    ctx.provide('connection', {
      browserPeer,
      fetch: {
        register(route: { path: string; fetch: (request: Request, peer: object) => Promise<Response> }) {
          routes.set(route.path, route.fetch)
          return () => { routes.delete(route.path) }
        },
      },
    })

    interface PromptAdapter {
      kind: string
      authorize(scope: string, signal?: AbortSignal): boolean | Promise<boolean>
      read(scope: string): Promise<{ state: SecretPromptState }>
      observe(scope: string, invalidate: () => void): () => void
    }
    let promptAdapter: PromptAdapter | undefined
    ctx.provide('hostState', {
      register(candidate: PromptAdapter) {
        if (candidate.kind === VAULT_PROMPT_KIND) promptAdapter = candidate
        return () => { if (promptAdapter === candidate) promptAdapter = undefined }
      },
    })

    await VaultPlugin.apply(ctx, { protocol: 'hypo-vault', socketPath: daemon.socketPath })

    const callRpc = async (method: string, payload: unknown, peer = browserPeer) => {
      const route = routes.get('/api/' + method)
      if (!route) throw new Error('Missing RPC route: ' + method)
      const res = await route(
        new Request('http://127.0.0.1/api/' + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
        }),
        peer,
      )
      return (await res.json() as { result: { ok: boolean; value?: unknown; error?: { code: string } } }).result
    }
    const connection = { rpc: { call: (_ch: string, method: string, payload: unknown) => callRpc(method, payload) } }
    const controller = new VaultController(connection)
    cleanups.push(() => controller.dispose())
    const sessionClient = VaultClient.forSession(connection)

    await controller.load()
    expect(controller.getSnapshot().status?.status).toBe('VAULT_LOCKED')
    expect(await controller.unlock(daemon.master)).toBe(true)
    expect(controller.getSnapshot().phase).toBe('ready')

    const agents = ctx.get('agents')!
    const tools = ctx.get('tools')!
    const parent = (await agents.create({ sessionId: SessionId('e2e-root-session') })).agent
    const child = (await agents.create({
      sessionId: SessionId('e2e-subagent-session'),
      meta: { origin: 'subagent', parentSession: parent.id },
    })).agent
    const otherRoot = (await agents.create({ sessionId: SessionId('e2e-other-session') })).agent
    // Reads run as the subagent; prompting and metadata writes are main-session only.
    const mainOnly = (name: string) => name === 'vault_save_metadata' || name === 'vault_request_secret'
    const execTool = (name: string, args: Record<string, string | boolean>, signal = new AbortController().signal, agent = mainOnly(name) ? parent : child) =>
      executeTool(tools, { name, agent, arguments: args, callId: ToolCallId(randomUUID()), signal })

    // 1. Userless management Key + URL normalization + subdomain matching + immediate fresh reveal after edit
    const oldChineseSecret = '神秘旧中文内容-测试覆盖前'
    const updatedFixtureKey = 'FAKE-ADMIN-API-KEY-998877'
    const alias1 = uniqueDerivedAlias(
      controller.getSnapshot().entries.map(e => e.alias),
      'Example Admin',
      'https://console.example.invalid/admin/keys?tab=1',
    )
    expect(alias1).toBe('example-admin')

    await controller.submitTypedEntry({
      kind: 'api',
      name: 'Example Admin',
      alias: alias1,
      description: 'Management token without baseUrl or username',
      level: 'self',
      site: 'https://console.example.invalid/admin/keys?tab=1',
      keys: [{ label: 'default', value: oldChineseSecret }],
      requestId: randomUUID(),
      expectedRevision: controller.getSnapshot().vaultRevision,
    })

    const createdEntry = controller.getSnapshot().entries.find(e => e.alias === 'example-admin')!
    expect(createdEntry).toBeDefined()
    expect(createdEntry.typed).toMatchObject({
      kind: 'api',
      name: 'Example Admin',
      site: 'console.example.invalid',
    })
    expect(createdEntry.typed?.kind === 'api' ? createdEntry.typed.baseUrl : undefined).toBeUndefined()
    const keySlotId = createdEntry.typed?.kind === 'api' ? createdEntry.typed.keys[0]!.keyId : ''
    expect(keySlotId).toBeTruthy()

    // Bidirectional domain / subdomain matching in vault_list
    const rootDomainSearch = await execTool('vault_list', { query: 'example.invalid' })
    expect(rootDomainSearch.isError).toBe(false)
    expect(rootDomainSearch.value).toMatchObject({
      entries: [expect.objectContaining({ alias: 'example-admin', site: 'console.example.invalid' })],
    })
    const subDomainSearch = await execTool('vault_list', { query: 'api.console.example.invalid' })
    expect(subDomainSearch.value).toMatchObject({
      entries: [expect.objectContaining({ alias: 'example-admin' })],
    })

    const fieldRef = createdEntry.fields[0]!.ref
    expect(await controller.fetchPlaintext(fieldRef, 'reveal')).toBe(oldChineseSecret)

    await controller.submitTypedEntry({
      kind: 'api',
      entryId: createdEntry.entryId,
      name: 'Example Admin',
      alias: 'example-admin',
      description: 'Management token without baseUrl or username',
      level: 'self',
      site: 'console.example.invalid',
      ops: [{ op: 'edit', keyId: keySlotId, value: updatedFixtureKey }],
      requestId: randomUUID(),
      expectedRevision: createdEntry.revision,
    })

    const editedEntry = controller.getSnapshot().entries.find(e => e.entryId === createdEntry.entryId)!
    expect(editedEntry.revision).not.toBe(createdEntry.revision)
    expect(await controller.fetchPlaintext(fieldRef, 'reveal')).toBe(updatedFixtureKey)

    // Duplicate name derives distinct alias cleanly without REVISION_CONFLICT / ALIAS_EXISTS
    const alias2 = uniqueDerivedAlias(
      controller.getSnapshot().entries.map(e => e.alias),
      'Example Admin',
      'console.example.invalid',
    )
    expect(alias2).toBe('example-admin-2')

    // 2. Composer secret staging (persist: true) + vault_save_metadata (0-KeePassXC metadata upsert)
    const stagedSecretValue = 'cf-dns-SUPER-SECRET-111'
    const staged = await sessionClient.stageSecret({
      value: stagedSecretValue,
      persist: true,
      sessionId: parent.id,
    })
    expect(staged.persisted).toBe(true)
    expect(staged.secretId).toMatch(/^sec_[0-9a-f]{12}$/)
    expect(JSON.stringify(staged)).not.toContain(stagedSecretValue)

    const metaRes = await execTool('vault_save_metadata', {
      target: staged.secretId,
      name: 'Cloudflare DNS',
      alias: 'cloudflare-dns',
      category: 'api',
      site: 'https://dash.cloudflare.com/profile/api-tokens',
      description: 'DNS ACME token',
    })
    expect(metaRes.isError).toBe(false)
    expect(JSON.stringify(metaRes)).not.toContain(stagedSecretValue)
    expect(metaRes.value).toMatchObject({
      savedToVault: true,
      entryId: staged.entryId,
      alias: 'cloudflare-dns',
      name: 'Cloudflare DNS',
      category: 'api',
      site: 'dash.cloudflare.com',
      macro: '{{vault:cloudflare-dns}}',
    })

    const getField = ctx.get('secretVault')!.getField!
    expect((await getField('cloudflare-dns')).value).toBe(stagedSecretValue)
    expect((await getField(staged.secretId)).value).toBe(stagedSecretValue)
    // Verify real private-browser macro parser resolves tool-returned {{vault:cloudflare-dns}} on API entries
    const browserMacroMod = await import(new URL('../../private-browser/src/vault-fill.ts', import.meta.url).href) as {
      parseVaultMacro(v: unknown): { name: string; field?: string } | undefined
      resolveVaultMacro(m: { name: string; field?: string }, r: typeof getField, c?: string): Promise<string>
    }
    const cfMacro = browserMacroMod.parseVaultMacro((metaRes.value as { macro: string }).macro)!
    expect(cfMacro).toEqual({ name: 'cloudflare-dns' })
    expect(await browserMacroMod.resolveVaultMacro(cfMacro, getField, `dsh-browser:${child.id}`)).toBe(stagedSecretValue)

    // 3. Composer secret staging (persist: false ephemeral) -> session-scoped, single-field username never leaks password
    const ephemeralValue = 'ephemeral-ONE-SHOT-222'
    const ephemeral = await sessionClient.stageSecret({
      value: ephemeralValue,
      persist: false,
      sessionId: parent.id,
      username: 'temp-user-01',
    })
    expect(ephemeral.persisted).toBe(false)
    expect(JSON.stringify(ephemeral)).not.toContain(ephemeralValue)

    const listCheck = await execTool('vault_list', { query: ephemeral.secretId })
    expect(listCheck.value).toMatchObject({ entries: [] })

    const ephemeralMeta = await execTool('vault_save_metadata', {
      target: ephemeral.secretId,
      name: 'Should Stay Ephemeral',
      alias: 'should-not-save',
    })
    expect(ephemeralMeta.isError).toBe(false)
    expect(ephemeralMeta.value).toMatchObject({
      savedToVault: false,
      alias: ephemeral.secretId,
      macro: `{{vault:${ephemeral.secretId}}}`,
    })
    // Same root session & child subagent can read; username field read does NOT leak password
    const userOnlyRead = await execTool('vault_get', { name: ephemeral.secretId, field: 'username' })
    expect(userOnlyRead.isError).toBe(false)
    expect(userOnlyRead.value).toMatchObject({ field: 'username', value: 'temp-user-01', fields: { username: 'temp-user-01' } })
    expect(JSON.stringify(userOnlyRead)).not.toContain(ephemeralValue)
    expect((await getField(ephemeral.secretId, undefined, `dsh-browser:${child.id}`)).value).toBe(ephemeralValue)

    // Child subagent composer staging (persist: false) normalizes sessionId to root session so child vault_get succeeds
    const childEphemeralVal = 'child-COMPOSER-SECRET-233'
    const childStaged = await sessionClient.stageSecret({
      value: childEphemeralVal,
      persist: false,
      sessionId: child.id,
    })
    const childRead = await execTool('vault_get', { name: childStaged.secretId })
    expect(childRead.isError).toBe(false)
    expect(childRead.value).toMatchObject({ value: childEphemeralVal })

    // Unrelated session is denied access to session-scoped ephemeral secret
    const otherSessionRead = await execTool('vault_get', { name: ephemeral.secretId }, new AbortController().signal, otherRoot)
    expect(otherSessionRead.isError).toBe(true)
    await expect(getField(ephemeral.secretId, undefined, `dsh-browser:${otherRoot.id}`)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })

    // 4. Interactive AI vault_request_secret (save new -> rotate existing -> temporary one-shot -> lock wipe)
    let promptChanged = Promise.withResolvers<void>()
    const unobserve = promptAdapter!.observe(parent.id, () => promptChanged.resolve())
    cleanups.push(unobserve)

    const runPrompt = async (name: string, extra: Record<string, string | boolean>) => {
      promptChanged = Promise.withResolvers<void>()
      const pendingTool = execTool('vault_request_secret', { name, ...extra })
      await Promise.race([
        promptChanged.promise,
        pendingTool.then(res => { throw new Error('Prompt settled before publishing: ' + JSON.stringify(res)) }),
      ])
      const state = await sessionClient.readPrompt(parent.id)
      expect(state.prompt).toMatchObject({ sessionId: parent.id, name })
      return { prompt: state.prompt!, pendingTool }
    }

    const s2aSecret1 = 's2a-ADMIN-TOKEN-333'
    const { prompt: createPrompt, pendingTool: createTool } = await runPrompt('Example Console Admin', {
      alias: 'example-console-admin',
      category: 'api',
      site: 'https://keys.example.invalid/console',
      askUsername: true,
      usernameLabel: '数字用户 ID',
      secretLabel: '系统访问令牌',
    })
    expect(createPrompt.saveByDefault).toBe(true)
    const createSubmit = await sessionClient.submitPrompt({
      promptId: createPrompt.promptId,
      secretValue: s2aSecret1,
      saveToVault: true,
      username: '10001',
    })
    expect(createSubmit).toMatchObject({
      status: 'saved',
      savedToVault: true,
      alias: 'example-console-admin',
      site: 'keys.example.invalid',
      username: '10001',
      macro: '{{vault:example-console-admin}}',
    })
    const createToolOut = await createTool
    expect(createToolOut.isError).toBe(false)
    expect(JSON.stringify(createToolOut)).not.toContain(s2aSecret1)
    expect((await getField('example-console-admin')).value).toBe(s2aSecret1)
    expect((await getField('example-console-admin', 'username')).value).toBe('10001')

    // Rotate existing Example Console Admin token via vault_request_secret
    const s2aSecret2 = 's2a-ROTATED-TOKEN-444'
    const { prompt: rotatePrompt, pendingTool: rotateTool } = await runPrompt('Example Console Admin', {
      alias: 'example-console-admin',
      category: 'api',
    })
    const rotateSubmit = await sessionClient.submitPrompt({
      promptId: rotatePrompt.promptId,
      secretValue: s2aSecret2,
      saveToVault: true,
      username: '10001',
    })
    expect(rotateSubmit).toMatchObject({
      status: 'saved',
      entryId: createSubmit.status === 'saved' ? createSubmit.entryId : '',
      alias: 'example-console-admin',
    })
    expect(JSON.stringify(await rotateTool)).not.toContain(s2aSecret2)
    expect((await getField('example-console-admin')).value).toBe(s2aSecret2)
    // Browser macro returned by vault_request_secret resolves API key directly
    const s2aMacro = browserMacroMod.parseVaultMacro(rotateSubmit.status === 'saved' ? rotateSubmit.macro : '')!
    expect(await browserMacroMod.resolveVaultMacro(s2aMacro, getField, `dsh-browser:${parent.id}`)).toBe(s2aSecret2)

    // Requesting a new alias with the same display name creates a distinct entry instead of overwriting example-console-admin
    const stagingSecret = 's2a-STAGING-NEW-666'
    const { prompt: stagingPrompt, pendingTool: stagingTool } = await runPrompt('Example Console Admin', {
      alias: 'example-console-staging',
      category: 'api',
    })
    expect(stagingPrompt.existingEntryId).toBeUndefined()
    const stagingSubmit = await sessionClient.submitPrompt({
      promptId: stagingPrompt.promptId,
      secretValue: stagingSecret,
      saveToVault: true,
    })
    expect(stagingSubmit).toMatchObject({ status: 'saved', alias: 'example-console-staging' })
    await stagingTool
    expect((await getField('example-console-admin')).value).toBe(s2aSecret2)
    expect((await getField('example-console-staging')).value).toBe(stagingSecret)

    // Name-only prompt where user enters a different username creates a new entry instead of overwriting user-a
    const portalASecret = 'portal-USER-A-SECRET-676'
    const { prompt: portalAPrompt, pendingTool: portalATool } = await runPrompt('Portal Shared Name', {
      alias: 'portal-user-a',
      category: 'account',
      username: 'user-a',
    })
    await sessionClient.submitPrompt({
      promptId: portalAPrompt.promptId,
      secretValue: portalASecret,
      saveToVault: true,
    })
    await portalATool

    const userBSecret = 'portal-USER-B-SECRET-677'
    const { prompt: nameOnlyPrompt, pendingTool: nameOnlyTool } = await runPrompt('Portal Shared Name', {
      category: 'account',
      askUsername: true,
    })
    const nameOnlySubmit = await sessionClient.submitPrompt({
      promptId: nameOnlyPrompt.promptId,
      secretValue: userBSecret,
      saveToVault: true,
      username: 'user-b',
    })
    expect(nameOnlySubmit).toMatchObject({ status: 'saved', username: 'user-b' })
    if (nameOnlySubmit.status === 'saved') {
      expect(nameOnlySubmit.alias).not.toBe('portal-user-a')
      expect((await getField(nameOnlySubmit.alias)).value).toBe(userBSecret)
    }
    await nameOnlyTool
    expect((await getField('portal-user-a')).value).toBe(portalASecret)
    expect((await getField('portal-user-a', 'username')).value).toBe('user-a')

    // Concurrent alias creation while createOnly prompt is open rejects with REVISION_CONFLICT instead of overwriting
    const { prompt: racePrompt, pendingTool: raceTool } = await runPrompt('Race Entry', {
      alias: 'race-only-alias',
      category: 'api',
    })
    await sessionClient.stageSecret({
      value: 'race-FIRST-WINNER',
      persist: true,
      alias: 'race-only-alias',
      name: 'Race Entry',
      sessionId: parent.id,
    })
    await expect(sessionClient.submitPrompt({
      promptId: racePrompt.promptId,
      secretValue: 'race-SECOND-LOSER',
      saveToVault: true,
    })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
    await sessionClient.cancelPrompt(racePrompt.promptId)
    await raceTool
    expect((await getField('race-only-alias')).value).toBe('race-FIRST-WINNER')

    // Legacy user-only untyped account: vault_request_secret writes password slot, never leaking secret into username
    const userOnlyCreated = await callRpc('vault.entries.create', {
      alias: 'legacy-user-only',
      category: 'account',
      name: 'Legacy User Only',
      fields: { username: 'public-account-id' },
      expectedRevision: (await callRpc('vault.status', {})).value && ((await callRpc('vault.status', {})).value as { revision: string }).revision,
    })
    expect(userOnlyCreated.ok).toBe(true)
    const userOnlySecret = 'LEGACY-ACCOUNT-PASS-777'
    const { prompt: legacyPrompt, pendingTool: legacyTool } = await runPrompt('Legacy User Only', {
      alias: 'legacy-user-only',
      category: 'account',
    })
    await sessionClient.submitPrompt({
      promptId: legacyPrompt.promptId,
      secretValue: userOnlySecret,
      saveToVault: true,
    })
    await legacyTool
    const legacyList = await execTool('vault_list', { query: 'legacy-user-only' })
    expect(JSON.stringify(legacyList)).not.toContain(userOnlySecret)
    expect(legacyList.value).toMatchObject({
      entries: [expect.objectContaining({ alias: 'legacy-user-only', username: 'public-account-id' })],
    })
    expect((await getField('legacy-user-only', 'password')).value).toBe(userOnlySecret)

    // Converting a legacy dual-locator entry account -> api through the main session succeeds
    const convertedLegacy = await execTool('vault_save_metadata', {
      target: 'legacy-user-only',
      category: 'api',
    })
    expect(convertedLegacy.isError).toBe(false)

    // Temporary one-shot submission via vault_request_secret (saveToVault: false)
    const tempPromptSecret = 'FAKE-TEMP-PROMPT-CREDENTIAL'
    const { prompt: tempPrompt, pendingTool: tempTool } = await runPrompt('One-off Token', {
      category: 'api',
    })
    const tempSubmit = await sessionClient.submitPrompt({
      promptId: tempPrompt.promptId,
      secretValue: tempPromptSecret,
      saveToVault: false,
    })
    expect(tempSubmit).toMatchObject({
      status: 'temporary',
      savedToVault: false,
      macro: expect.stringMatching(/^\{\{vault:sec_[0-9a-f]{12}\}\}$/),
    })
    expect(JSON.stringify(await tempTool)).not.toContain(tempPromptSecret)
    const tempId = tempSubmit.status === 'temporary' ? tempSubmit.secretId : ''
    expect((await getField(tempId, undefined, `dsh-browser:${parent.id}`)).value).toBe(tempPromptSecret)

    // Locking the vault wipes ephemeral secrets immediately
    await controller.lock()
    expect(await controller.unlock(daemon.master)).toBe(true)
    await expect(getField(tempId, undefined, `dsh-browser:${parent.id}`)).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
    expect((await getField('example-console-admin')).value).toBe(s2aSecret2)
  }, 45_000)
})
