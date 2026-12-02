import { fireEvent } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { VaultSettingsPage } from '../src/client/settings-page.tsx'
import { VaultProvider } from '../src/client/react.ts'
import { VaultController } from '../src/client/controller.ts'
import { I18n } from '../src/client/text.ts'
import { formatRef } from '../src/contract/common.ts'
import { TypedCreateSchema, TypedUpdateSchema } from '../src/contract/entries.ts'
import type { PolicyTarget } from '../src/contract/config-schema.ts'
import type { UserEntryMetadata } from '../src/contract/public.ts'

const requireUI = createRequire(import.meta.url)
const { JSDOM } = requireUI('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
let dom: InstanceType<typeof JSDOM>
let container: HTMLDivElement
let root: { render(node: ReactNode): void; unmount(): void }
let controller: VaultController
let i18n: I18n
const descriptors = new Map<string, PropertyDescriptor | undefined>()
beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>')
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  container = document.createElement('div'); document.body.append(container)
  const { createRoot } = requireUI('react-dom/client') as { createRoot(element: Element): typeof root }
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  controller?.dispose(); i18n?.dispose(); dom.window.close()
  for (const [key, value] of descriptors) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key) }
  descriptors.clear()
})

type Handler = (method: string, payload: Record<string, unknown>) => unknown
const status = (state: string, reason = 'OK') => ({ configured: state !== 'notConfigured', available: state === 'ready', ready: state === 'ready', status: state === 'ready' ? 'READY' : 'NOT_READY', revision: 'v1', externalEdit: false, writingPaused: false, state, reason, redaction: { ready: true, reason: 'OK' } })
const apiEntry = (allow: boolean) => ({ entryId: '11111111-1111-4111-8111-111111111111', alias: 'syn', category: 'api', audience: 'ai-and-program', publicName: 'Synthetic key', revision: 'e1', fields: [],
  typed: { kind: 'api', entryId: '11111111-1111-4111-8111-111111111111', revision: 'e1', name: 'Synthetic key', description: '', level: 'self', updatedAt: '2026-11-20T00:00:00.000Z', baseUrl: 'https://127.0.0.1:9/v1', allowPrivateOrigin: allow, keys: [{ keyId: '22222222-2222-4222-8222-222222222222', label: 'main', present: true }] } })

async function mount(handler: Handler) {
  const calls: string[] = []
  controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
    calls.push(method)
    try { return { ok: true, value: await handler(method.slice(6), (payload ?? {}) as Record<string, unknown>) } } catch (error) { return { ok: false, error: { code: (error as Error).message } } }
  } } })
  i18n = new I18n(undefined)
  await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage))) })
  await act(async () => { await controller.load() })
  return calls
}

const reads: Handler = (method) => {
  if (method === 'entries.list') return { items: [], revision: 'c1' }
  if (method === 'grants.list' || method === 'audit.query' || method === 'policy.changes') return { items: [], revision: 'g1' }
  if (method === 'policy.read') return { policy: { entries: {} }, revision: 'p1' }
  throw new Error('UNKNOWN')
}

describe('Settings › Vault states', () => {
  it.each([
    ['notConfigured', 'settingsCreateVault'],
    ['unbound', 'settingsBind'],
    ['locked', 'settingsUnlock'],
  ])('shows the %s state with its one action', async (state, action) => {
    await mount((method, payload) => method === 'status' ? status(state) : reads(method, payload))
    expect(container.textContent).toContain(i18n.t(action))
    expect(container.querySelector('[role=table]')).toBeNull()
  })

  it('keeps the recovery button in place but disabled until VLT-107', async () => {
    await mount((method, payload) => method === 'status' ? status('recovering', 'RECOVERY_REQUIRED') : reads(method, payload))
    const button = [...container.querySelectorAll('button')].find(element => element.textContent === i18n.t('settingsStartRecovery'))
    expect(button?.disabled).toBe(true)
  })
})

describe('Settings › Vault AI key private addresses', () => {
  it('saves without a master password and maps a refused write to a short sentence after reading back', async () => {
    let allow = true
    const sent: Record<string, unknown>[] = []
    await mount((method, payload) => {
      if (method === 'status') return status('ready')
      if (method === 'entries.list') return { items: [apiEntry(allow)], revision: 'c1' }
      if (method === 'entries.update.private') { sent.push(payload); throw new Error('TARGET_NOT_ALLOWED') }
      return reads(method, payload)
    })
    const tab = [...container.querySelectorAll('[role=tab]')].find(element => element.textContent?.startsWith(i18n.t('settingsAiKeys'))) as HTMLButtonElement
    await act(async () => { tab.click() })
    const toggle = container.querySelector('[role=switch]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ allowPrivateOrigin: false, expectedRevision: 'e1' })
    expect(sent[0]).not.toHaveProperty('privateOriginMasterPassword')
    expect(container.textContent).toContain(i18n.t('settingsPrivateErrorTarget'))
    expect(container.querySelector('[role=switch]')?.getAttribute('aria-checked')).toBe('true')
    allow = false
  })
})

const targetA = { kind: 'network', scheme: 'https', host: 'api.example.com', port: 443 } satisfies PolicyTarget
const targetB = { kind: 'network', scheme: 'http', host: '127.0.0.1', port: 18080 } satisfies PolicyTarget
const scopedSlots = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
const originA = 'https://api.example.com'
const fixture = 'FAKE-SETTINGS-KEY'

async function clickText(label: string, parent: ParentNode = container) {
  const button = [...parent.querySelectorAll('button')].find(element => element.textContent === label)
  expect(button, label).toBeDefined()
  await act(async () => { button!.click() })
}

function dialog(): HTMLElement {
  const element = container.querySelector<HTMLElement>('[role=dialog]')
  expect(element).not.toBeNull()
  return element!
}

async function fill(input: HTMLInputElement | null, value: string) {
  expect(input).not.toBeNull()

  await act(async () => {
    fireEvent.change(input!, { target: { value } })
  })
  expect(input!.value).toBe(value)
}

const textInput = (label: string, parent: ParentNode = dialog()) => [...parent.querySelectorAll('label')].find(el => el.firstChild?.textContent === i18n.t(label))?.querySelector('input') ?? null

async function openApiEditor(method: 'entries.create' | 'entries.update', entry?: UserEntryMetadata) {
  const sent: Record<string, unknown>[] = []
  const calls = await mount((name, payload) => {
    if (name === 'status') return status('ready')
    if (name === 'entries.list') return { items: entry ? [entry] : [], revision: 'c1' }
    if (name === method) { sent.push(payload); return entry?.typed }
    return reads(name, payload)
  })
  await clickText(`${i18n.t('settingsAiKeys')} ${entry ? 1 : 0}`)
  await clickText(entry?.publicName ?? i18n.t('settingsAdd'))
  return { sent, calls }
}

async function addSyntheticSlot() {
  await clickText(i18n.t('typedAddKey'), dialog())
  const field = [...dialog().querySelectorAll('fieldset')].at(-1)!
  await fill(textInput('typedKeyLabel', field), 'new slot')
  await fill(field.querySelector('input[type=password]'), fixture)
}

function savedApi(missing: readonly string[] = []): UserEntryMetadata {
  const { entryId, alias, publicName, revision } = apiEntry(true)
  return { entryId, alias, category: 'api', audience: 'ai-and-program', publicName, revision,
    typed: { kind: 'api', entryId, revision, name: publicName, description: '', level: 'self', updatedAt: '2026-11-20T00:00:00.000Z', baseUrl: `${originA}/`, allowPrivateOrigin: true,
      keys: scopedSlots.map((keyId, index) => ({ keyId, label: `slot ${index}`, present: true })) },
    fields: scopedSlots.map(keyId => {
      const fieldId = `slot-${keyId}_key`
      return { fieldId, ref: formatRef(entryId, fieldId), level: 'self', programAccess: {}, targets: missing.includes(keyId) ? [] : [{ kind: 'network', origin: originA }] }
    }) }
}

describe('Settings › Vault AI key network targets', () => {
  it.each([
    ['https://api.example.com', targetA],
    ['http://127.0.0.1:18080', targetB],
    ['http://127.0.0.1/', { ...targetB, port: 80 }],
    ['https://[0:0:0:0:0:0:0:1]:18443/v1', { kind: 'network', scheme: 'https', host: '[::1]', port: 18443 }],
  ])('sends the exact scope for every new key at %s', async (baseUrl, target) => {
    const { sent, calls } = await openApiEditor('entries.create')
    await fill(textInput('editorName'), 'Synthetic key')
    await fill(textInput('typedBaseUrl'), baseUrl)
    await fill(dialog().querySelector('input[type=password]'), fixture)
    await addSyntheticSlot()
    await fill(textInput('typedKeyLabel'), 'first slot')
    await clickText(i18n.t('editorSave'), dialog())
    expect(sent).toHaveLength(1)
    const input = TypedCreateSchema.parse(sent[0])
    expect(input.kind === 'api' && input.keys.map(key => key.targets)).toEqual([[target], [target]])
    expect(calls).not.toContain('vault.policy.update')
  })

  it('replaces the old scope on retained keys and scopes the added key when Base URL changes', async () => {
    const { sent, calls } = await openApiEditor('entries.update', savedApi())
    await fill(textInput('typedBaseUrl'), 'http://127.0.0.1:18080/v1')
    await clickText(i18n.t('typedRemove'), dialog().querySelectorAll('fieldset')[1]!)
    await addSyntheticSlot()
    await clickText(i18n.t('editorSave'), dialog())
    expect(sent).toHaveLength(1)
    const input = TypedUpdateSchema.parse(sent[0])
    if (input.kind !== 'api') throw new Error('Expected an API update')
    expect(input.ops).toEqual([
      { op: 'remove', keyId: scopedSlots[1] },
      { op: 'edit', keyId: scopedSlots[0], targets: [targetB] },
      { op: 'edit', keyId: scopedSlots[2], targets: [targetB] },
      { op: 'reorder', keyIds: [scopedSlots[0], scopedSlots[2]] },
      { op: 'add', label: 'new slot', value: fixture, targets: [targetB] },
      { op: 'default', keyId: null },
    ])
    expect(calls).not.toContain('vault.policy.update')
  })

  it('repairs only the empty existing target when the stored Base URL is unchanged', async () => {
    const { sent } = await openApiEditor('entries.update', savedApi([scopedSlots[1]!]))
    // Equivalent spelling must not cause target replacement on the other slots.
    await fill(textInput('typedBaseUrl'), `${originA}:443`)
    await clickText(i18n.t('editorSave'), dialog())
    const input = TypedUpdateSchema.parse(sent[0])
    if (input.kind !== 'api') throw new Error('Expected an API update')
    expect(input.ops.filter(op => op.op === 'edit')).toEqual([{ op: 'edit', keyId: scopedSlots[1], targets: [targetA] }])
  })

  it.each(['https', 'http'])('stores the %s loopback target as one network scope', async scheme => {
    const { sent } = await openApiEditor('entries.create')
    const baseUrl = `${scheme}://127.0.0.1:18080/v1`
    await fill(textInput('editorName'), 'Synthetic key')
    await fill(textInput('typedBaseUrl'), baseUrl)
    expect(textInput('typedKeyLabel')).toBeNull()
    await fill(dialog().querySelector('input[type=password]'), fixture)
    await clickText(i18n.t('editorSave'), dialog())
    const input = TypedCreateSchema.parse(sent[0])
    if (input.kind !== 'api') throw new Error('Expected an API create')
    expect(input.keys.map(key => key.targets)).toEqual([[{ ...targetB, scheme }]])
  })

  it('saves a standalone token, derives an alias, and reads the saved key from Settings', async () => {
    const before = Promise.withResolvers<void>()
    let saved: UserEntryMetadata | undefined
    let waitingForRefresh = false
    const sent: Record<string, unknown>[] = []
    await mount((method, payload) => {
      if (method === 'status') return { ...status('ready'), mode: 'daemon' }
      if (method === 'entries.list') {
        if (saved && !waitingForRefresh) {
          waitingForRefresh = true
          return before.promise.then(() => ({ items: [saved], revision: 'c2' }))
        }
        return { items: saved ? [saved] : [], revision: 'c1' }
      }
      if (method === 'entries.create') {
        const { returnMetadata, ...wire } = payload
        sent.push(wire)
        expect(returnMetadata).toBe(true)
        const input = TypedCreateSchema.parse(wire)
        if (input.kind !== 'api') throw new Error('Expected a token entry')
        const entryId = '11111111-1111-4111-8111-111111111111', keyId = '22222222-2222-4222-8222-222222222222'
        const fields = [{ fieldId: 'api_key', ref: formatRef(entryId, 'api_key'), level: 'self' as const, targets: [], programAccess: {} }]
        saved = { entryId, alias: input.alias!, category: 'api', audience: 'ai-and-program', revision: 'e2',
          publicName: input.name, fields, typed: { kind: 'api', name: input.name, description: input.description, level: input.level, updatedAt: '2026-11-20T00:00:00.000Z',
            site: input.site ?? undefined, username: input.username ?? undefined, entryId, revision: 'e2', allowPrivateOrigin: false,
            keys: [{ keyId, fieldId: 'api_key', label: 'default', present: true }] } }
        return saved
      }
      if (method === 'fields.reveal') return { value: fixture }
      return reads(method, payload)
    })
    try {
      await clickText(`${i18n.t('settingsAiKeys')} 0`)
      await clickText(i18n.t('settingsAdd'))
      await fill(textInput('editorName'), 'Example Admin')
      const site = textInput('typedKeySite')
      await fill(site, 'https://www.console.example.invalid/personal?tab=token')

      await act(async () => { fireEvent.focusOut(site!) })
      expect(site?.value).toBe('console.example.invalid')
      await fill(textInput('typedUserId'), '12345')
      await fill(dialog().querySelector('input[type=password]'), fixture)
      await clickText(i18n.t('editorSave'), dialog())

      expect(sent).toEqual([expect.objectContaining({ kind: 'api', alias: 'example-admin', site: 'console.example.invalid', username: '12345',
        baseUrl: null, keys: [{ label: 'default', value: fixture, targets: [] }] })])
      expect(waitingForRefresh).toBe(true)
      expect(container.querySelector('[role=dialog]')).toBeNull()
      expect(container.textContent).toContain('console.example.invalid')
      expect(container.textContent).toContain('12345 · 1')
      expect(container.querySelector('[role=switch]')).toBeNull()
      await clickText('Example Admin')
      await clickText(i18n.t('editorReveal', { seconds: 10 }), dialog())
      expect(dialog().querySelector('.sv-reveal')?.textContent).toBe(fixture)
    } finally { await act(async () => { before.resolve() }) }
  })

  it('does not send a typed write for an invalid Base URL', async () => {
    const { sent } = await openApiEditor('entries.create')
    await fill(textInput('typedBaseUrl'), 'https://api.example.com/v1?query=invalid')
    await clickText(i18n.t('editorSave'), dialog())
    expect(sent).toEqual([])
    expect(dialog().querySelector('[role=alert]')?.textContent).toBe(i18n.t('errorINVALID_REQUEST'))
  })
})
