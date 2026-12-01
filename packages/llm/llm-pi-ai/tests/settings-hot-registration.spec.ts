/** Settings-service provider-route additions must register live without a restart. */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { initProfile, mountRootInclude, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import Hmr from '@deepseek-ai/dsh-hmr'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '../../../settings/settings/src/index.ts'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  await closeMockServers()
  vi.unstubAllEnvs()
})

/**
 * Boot the shipped dormant posture — a base `llm-pi-ai` row plus a real
 * profile patch layer — so a Settings edit composes through the same Loader,
 * ConfigEditor, and HMR machinery the web Models page drives.
 * @param profilePatch - optional rows for the profile's own patch file.
 * @returns the booted root Context with `settings` live.
 */
async function bootProfile(profilePatch?: string): Promise<Context> {
  const profileRoot = root
  assert.ok(profileRoot)
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(profileRoot).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['test-llm-service', LlmRuntime],
    ['@deepseek-ai/dsh-credentials-local', LocalCredentialProvider],
    ['@deepseek-ai/dsh-llm-pi-ai', LlmPiAi],
  ])
  const internal: ModuleLoaderV2 = {
    version: 'v2',
    loadCache: new Map(),
    import: (specifier: string) => {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return Promise.resolve(modules.get(specifier))
    },
    register(): never { throw new Error('unexpected module hook registration') },
    getOrCreateModuleJob(): never { throw new Error('unexpected module job creation') },
    resolveSync(): never { throw new Error('unexpected synchronous module resolution') },
    load(): never { throw new Error('unexpected module load') },
  }
  ctx.loader.internal = internal
  const dir = join(profileRoot, 'profile')
  initProfile(dir, ['test-profile-bundle'])
  const bundle = join(dir, 'node_modules', 'test-profile-bundle')
  await mkdir(bundle, { recursive: true })
  await writeFile(join(profileRoot, 'package.json'), '{"name":"test-installation"}\n')
  await writeFile(join(bundle, 'package.json'), JSON.stringify({ name: 'test-profile-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  const baseRows = [
    { id: 'llm', name: 'test-llm-service' },
    { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { path: join(profileRoot, '.credentials.yaml'), debounceMs: 10 } },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' },
  ] satisfies EntryOptions[]
  await writeFile(join(bundle, 'cordis.patch.yml'), yaml.dump([{ insert: baseRows }]))
  await writeFile(join(dir, 'cordis.yml'), '[]\n')
  if (profilePatch !== undefined) await writeFile(join(dir, 'cordis.patch.yml'), profilePatch)
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-profile-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(profileRoot, 'package.json'), cwd: profileRoot, home: profileRoot, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  ctx.provide('profileContext', profile)
  ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
  await ctx.plugin(ConfigEditor)
  await ctx.plugin(Settings)
  await mountRootInclude(ctx, join(dir, 'cordis.yml'), readProfilePatches('test', profile))
  await ctx.loader.await()
  await ctx.plugin(Timer)
  const hmr = ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await hmr.await()
  await ctx.hmr.runExclusive(async () => {})
  return ctx
}

/** The exact route shape the 0.2.9 hot-update acceptance adds through Settings. */
const smokeRoute = (baseURL: string) => ({
  apiKeyEnv: 'PI_HOT_KEY',
  api: 'openai-completions',
  baseURL,
  compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
  displayName: 'Candidate 0.2.9 hot-update smoke',
  models: [{
    id: 'qwen3.8-flash',
    name: 'Qwen 3.8 Flash',
    contextWindow: 800000,
    maxTokens: 65536,
    input: [],
    compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
  }],
})

describe('llm-pi-ai settings hot registration', () => {
  it('registers a Settings-added route for every existing reader and resolves its call config', async () => {
    vi.stubEnv('PI_HOT_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    root = await mkdtemp(join(tmpdir(), 'dsh-pi-hot-'))
    await writeFile(join(root, '.credentials.yaml'), 'version: 1\nrefs:\n  PI_HOT_KEY: key-from-store\n', { mode: 0o600 })
    const ctx = await bootProfile()

    expect(ctx.llm.listProviders()).toEqual([])
    await ctx.settings.update('llm-pi-ai', { providers: { 'smoke-029-provider': smokeRoute(server.url) } })

    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['smoke-029-provider'])
    expect((await ctx.llm.listModels('smoke-029-provider')).map(model => model.id)).toEqual(['qwen3.8-flash'])
    expect(await ctx.llm.resolveCallConfig({ provider: 'smoke-029-provider', model: 'qwen3.8-flash' }))
      .toMatchObject({ provider: 'smoke-029-provider', model: 'qwen3.8-flash' })
  })

  it('re-registers over a stacked profile patch whose later nameless row owns the effective config', async () => {
    vi.stubEnv('PI_HOT_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    root = await mkdtemp(join(tmpdir(), 'dsh-pi-stack-'))
    await writeFile(join(root, '.credentials.yaml'), 'version: 1\nrefs:\n  PI_HOT_KEY: key-from-store\n', { mode: 0o600 })
    const earlyRoute = { apiKeyEnv: 'PI_HOT_KEY', api: 'openai-completions', baseURL: server.url, models: [{ id: 'early-model' }] }
    const early = {
      id: 'llm-pi-ai',
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: { providers: { 'early-route': earlyRoute } },
    }
    const late = {
      id: 'llm-pi-ai',
      config: { providers: {
        'early-route': earlyRoute,
        'late-route': { apiKeyEnv: 'PI_HOT_KEY', api: 'openai-completions', baseURL: server.url, models: [{ id: 'late-model' }] },
      } },
    }
    const ctx = await bootProfile(yaml.dump([early, late]))

    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual(['early-route', 'late-route'])
    await ctx.settings.update('llm-pi-ai', { providers: { 'smoke-029-provider': smokeRoute(server.url) } })

    expect(ctx.llm.listProviders().map(provider => provider.id).sort())
      .toEqual(['early-route', 'late-route', 'smoke-029-provider'])
    expect(await ctx.llm.resolveCallConfig({ provider: 'smoke-029-provider', model: 'qwen3.8-flash' }))
      .toMatchObject({ provider: 'smoke-029-provider', model: 'qwen3.8-flash' })
  })
})
