import { fireEvent } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { VaultSettingsPage } from '../src/client/settings-page.tsx'
import { VaultPanel } from '../src/client/panel.tsx'
import { VaultProvider } from '../src/client/react.ts'
import { VaultController } from '../src/client/controller.ts'
import { I18n } from '../src/client/text.ts'
import { apiKeyFieldId } from '../src/client/typed-editor.tsx'
import { formatRef } from '../src/contract/common.ts'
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
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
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

const READY = { configured: true, available: true, ready: true, status: 'READY', revision: 'v1', externalEdit: false, writingPaused: false, state: 'ready', reason: 'READY', redaction: { ready: true, reason: 'READY' }, mode: 'daemon' }
const field = (entryId: string, fieldId: string) => ({ fieldId, ref: formatRef(entryId, fieldId), level: 'self' as const, targets: [], programAccess: {} })

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const GENERIC_ID = '22222222-2222-4222-8222-222222222222'
const ADMIN_ID = '33333333-3333-4333-8333-333333333333'
const ADMIN_KEY = '44444444-4444-4444-8444-444444444444'

const untypedAccount: UserEntryMetadata = {
  entryId: ACCOUNT_ID, alias: 'example-host-root', category: 'account', audience: 'ai-and-program', publicName: 'Example Root', publicPurpose: 'root shell',
  revision: 'ra1', site: 'example-host.example.invalid', username: 'root', fields: [field(ACCOUNT_ID, 'username'), field(ACCOUNT_ID, 'password')],
}
const genericEntry: UserEntryMetadata = {
  entryId: GENERIC_ID, alias: 'cli-token', category: 'generic', audience: 'ai-and-program', publicName: '', revision: 'rg1',
  baseUrl: 'https://cli.example.invalid/', username: 'cli-user', fields: [field(GENERIC_ID, 'token')],
}
const exampleRelayAdmin: UserEntryMetadata = {
  entryId: ADMIN_ID, alias: 'example-relay-admin', category: 'api', audience: 'ai-and-program', publicName: 'Example Relay Admin', revision: 'rv1',
  fields: [field(ADMIN_ID, 'api_key')],
  typed: { kind: 'api', entryId: ADMIN_ID, revision: 'rv1', name: 'Example Relay Admin', description: '', level: 'self', updatedAt: '2026-11-20T00:00:00.000Z',
    allowPrivateOrigin: false, keys: [{ keyId: ADMIN_KEY, label: 'example-user (admin)', fieldId: 'api_key', present: true }] },
}

async function mount(view: 'settings' | 'panel', entries: UserEntryMetadata[]) {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = []
  controller = new VaultController({ rpc: { call: async (_channel, method, raw) => {
    const payload = (raw ?? {}) as Record<string, unknown>
    calls.push({ method, payload })
    if (method === 'vault.status') return { ok: true, value: READY }
    if (method === 'vault.entries.list') return { ok: true, value: { items: entries, revision: 'c1' } }
    if (method === 'vault.audit.query') return { ok: true, value: { items: [], revision: 'a1' } }
    if (method === 'vault.entries.delete') return { ok: true, value: { entryId: payload.entryId, deleted: true, revision: 'c2' } }
    if (method === 'vault.entries.update') {
      const prior = entries.find(entry => entry.entryId === payload.entryId)!
      return { ok: true, value: { ...prior, revision: 'next', alias: payload.alias ?? prior.alias } }
    }
    return { ok: false, error: { code: 'NOT_IMPLEMENTED' } }
  } } })
  i18n = new I18n(undefined)
  await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(view === 'settings' ? VaultSettingsPage : VaultPanel))) })
  await act(async () => { await controller.load() })
  return calls
}
async function clickText(label: string, parent: ParentNode = container) {
  const button = [...parent.querySelectorAll('button')].find(element => element.textContent === label || element.textContent?.startsWith(label))
  expect(button, label).toBeDefined()
  await act(async () => { button!.click() })
}
const dialog = () => container.querySelector<HTMLElement>('[role=dialog]')!
const textInput = (label: string) => [...dialog().querySelectorAll('label')].find(el => el.firstChild?.textContent === i18n.t(label))?.querySelector('input') ?? null
async function fill(input: HTMLInputElement | null, value: string) {
  expect(input).not.toBeNull()
  await act(async () => { fireEvent.change(input!, { target: { value } }) })
}

describe('Settings › 密钥 for untyped and generic entries', () => {
  it('shows alias, top-level site/username and a Delete action for an untyped account', async () => {
    const calls = await mount('settings', [untypedAccount, genericEntry])
    const row = container.querySelector(`[data-entry="${ACCOUNT_ID}"]`)!
    expect(row.textContent).toContain('Example Root')
    expect(row.querySelector('[data-alias]')?.textContent).toBe('example-host-root')
    expect(row.textContent).toContain('example-host.example.invalid')
    expect(row.textContent).toContain('root')
    await clickText(i18n.t('settingsDelete'), row)
    const confirm = [...document.body.querySelectorAll('button')].filter(button => button.textContent === i18n.t('settingsDelete')).at(-1)!
    expect(confirm.closest(`[data-entry="${ACCOUNT_ID}"]`)).toBeNull()
    await act(async () => { confirm.click() })
    const deletes = calls.filter(call => call.method === 'vault.entries.delete')
    expect(deletes).toEqual([expect.objectContaining({ payload: expect.objectContaining({ entryId: ACCOUNT_ID, expectedRevision: 'ra1' }) })])
  })

  it('lists generic entries under their own tab with baseUrl, username and Delete', async () => {
    await mount('settings', [untypedAccount, genericEntry])
    await clickText(`${i18n.t('settingsOther')} 1`)
    const row = container.querySelector(`[data-entry="${GENERIC_ID}"]`)!
    expect(row.textContent).toContain('cli-token')
    expect(row.textContent).toContain('https://cli.example.invalid/')
    expect(row.textContent).toContain('cli-user')
    expect([...row.querySelectorAll('button')].some(button => button.textContent === i18n.t('settingsDelete'))).toBe(true)
  })

  it('finds an untyped entry by its top-level username', async () => {
    await mount('settings', [untypedAccount, genericEntry])
    await fill(container.querySelector('input[type=search]'), 'root')
    expect(container.querySelector(`[data-entry="${ACCOUNT_ID}"]`)).not.toBeNull()
  })
})

describe('unified TypedEntryEditor', () => {
  it('opens an untyped entry with prefilled metadata, saved secret preview and editable alias, saving without kind', async () => {
    const calls = await mount('settings', [untypedAccount])
    await clickText('Example Root')
    expect(dialog()).not.toBeNull()
    expect(textInput('editorName')?.value).toBe('Example Root')
    expect(textInput('typedAlias')?.value).toBe('example-host-root')
    expect(textInput('typedSite')?.value).toBe('example-host.example.invalid')
    expect(textInput('typedUsername')?.value).toBe('root')
    expect(textInput('typedDescription')?.value).toBe('root shell')
    expect(dialog().querySelector('[data-untyped-secret="password"]')?.textContent).toContain(i18n.t('editorReveal', { seconds: 10 }))
    await fill(textInput('typedAlias'), 'example-host-root-2')
    await clickText(i18n.t('editorSave'), dialog())
    const update = calls.find(call => call.method === 'vault.entries.update')!
    expect(update.payload).toMatchObject({ entryId: ACCOUNT_ID, expectedRevision: 'ra1', alias: 'example-host-root-2', name: 'Example Root', description: 'root shell' })
    expect(update.payload).not.toHaveProperty('kind')
    expect(update.payload).not.toHaveProperty('patch')
    expect(update.payload).not.toHaveProperty('site')
    expect(update.payload).not.toHaveProperty('username')
    expect(update.payload).not.toHaveProperty('baseUrl')
  })

  it('omits username when renaming an entry without top-level username', async () => {
    const legacyNoTopUsername: UserEntryMetadata = {
      entryId: GENERIC_ID, alias: 'legacy-cli', category: 'generic', audience: 'ai-and-program', publicName: 'Legacy CLI',
      revision: 'rl1', fields: [field(GENERIC_ID, 'username'), field(GENERIC_ID, 'token')],
    }
    const calls = await mount('settings', [legacyNoTopUsername])
    await clickText(`${i18n.t('settingsOther')} 1`)
    await clickText('Legacy CLI')
    await fill(textInput('editorName'), 'Legacy CLI Renamed')
    await clickText(i18n.t('editorSave'), dialog())
    const renameUpdate = calls.find(call => call.method === 'vault.entries.update')!
    expect(renameUpdate.payload).toMatchObject({ entryId: GENERIC_ID, name: 'Legacy CLI Renamed' })
    expect(renameUpdate.payload).not.toHaveProperty('username')
    expect(renameUpdate.payload).not.toHaveProperty('site')
    expect(renameUpdate.payload).not.toHaveProperty('baseUrl')
  })

  it('sends null only when a top-level username is explicitly cleared', async () => {
    const calls = await mount('settings', [untypedAccount])
    await clickText('Example Root')
    await fill(textInput('typedUsername'), '')
    await clickText(i18n.t('editorSave'), dialog())
    const clearUpdate = calls.find(call => call.method === 'vault.entries.update')!
    expect(clearUpdate.payload).toMatchObject({ entryId: ACCOUNT_ID, username: null })
    expect(clearUpdate.payload).not.toHaveProperty('site')
  })

  it('edits multi-field generic secrets and top-level baseUrl without touching sibling fields', async () => {
    const multiGeneric: UserEntryMetadata = {
      entryId: GENERIC_ID, alias: 'oauth-cli', category: 'generic', audience: 'ai-and-program', publicName: 'OAuth CLI',
      revision: 'rm1', baseUrl: 'https://cli.example.invalid/', username: 'cli-user',
      fields: [field(GENERIC_ID, 'token'), field(GENERIC_ID, 'refresh_token')],
    }
    const calls = await mount('settings', [multiGeneric])
    await clickText(`${i18n.t('settingsOther')} 1`)
    await clickText('OAuth CLI')
    expect(dialog().querySelector('[data-untyped-secret="token"]')).not.toBeNull()
    const refreshSlot = dialog().querySelector('[data-untyped-secret="refresh_token"]')!
    expect(refreshSlot).not.toBeNull()
    expect(textInput('typedBaseUrl')?.value).toBe('https://cli.example.invalid/')
    await fill(refreshSlot.querySelector('input[type=password]'), 'NEW-REFRESH-TOKEN')
    await fill(textInput('typedBaseUrl'), 'https://api2.example.invalid/v2')
    await clickText(i18n.t('editorSave'), dialog())
    const update = calls.find(call => call.method === 'vault.entries.update')!
    expect(update.payload).toMatchObject({
      entryId: GENERIC_ID,
      baseUrl: 'https://api2.example.invalid/v2',
      patch: [{ op: 'set', fieldId: 'refresh_token', value: 'NEW-REFRESH-TOKEN' }],
    })
  })

  it('triggers reveal RPC on eye icon click for example-relay-admin api_key when draft is empty, and toggles locally when draft has text', async () => {
    const revealCalls: Array<{ ref: unknown }> = []
    controller = new VaultController({ rpc: { call: async (_channel, method, raw) => {
      const payload = (raw ?? {}) as Record<string, unknown>
      if (method === 'vault.status') return { ok: true, value: READY }
      if (method === 'vault.entries.list') return { ok: true, value: { items: [exampleRelayAdmin], revision: 'c1' } }
      if (method === 'vault.audit.query') return { ok: true, value: { items: [], revision: 'a1' } }
      if (method === 'vault.fields.reveal') { revealCalls.push({ ref: payload.ref }); return { ok: true, value: { value: 'FAKE-RELAY-KEY' } } }
      return { ok: false, error: { code: 'NOT_IMPLEMENTED' } }
    } } })
    i18n = new I18n(undefined)
    await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage))) })
    await act(async () => { await controller.load() })
    await clickText(`${i18n.t('settingsAiKeys')} 1`)
    await clickText('Example Relay Admin')
    const slot = dialog().querySelector('fieldset[data-key-field="api_key"]')!
    expect(slot).not.toBeNull()
    const eyeBtn = slot.querySelector<HTMLButtonElement>(`button.sv-iconbtn[aria-label="${i18n.t('editorReveal', { seconds: 10 })}"]`)!
    expect(eyeBtn).not.toBeNull()
    await act(async () => { eyeBtn.click() })
    expect(revealCalls).toEqual([{ ref: `vault://${ADMIN_ID}/api_key` }])
    expect(slot.querySelector('.sv-reveal')?.textContent).toBe('FAKE-RELAY-KEY')

    // Typing a replacement clears revealed preview and lets eye toggle local draft with zero reveal RPCs.
    await fill(slot.querySelector('input[type=password]'), 'NEW-DRAFT-KEY')
    expect(slot.querySelector('.sv-reveal')).toBeNull()
    const localEye = slot.querySelector<HTMLButtonElement>(`button.sv-iconbtn[aria-label="${i18n.t('editorReveal', { seconds: 10 })}"]`)!
    await act(async () => { localEye.click() })
    expect(revealCalls).toHaveLength(1)
    expect(slot.querySelector<HTMLInputElement>('input')?.type).toBe('text')
  })

  it('drops an in-flight reveal response if the user types a replacement draft before reveal resolves', async () => {
    let finishReveal!: (value: string) => void
    controller = new VaultController({ rpc: { call: async (_channel, method) => {
      if (method === 'vault.status') return { ok: true, value: READY }
      if (method === 'vault.entries.list') return { ok: true, value: { items: [exampleRelayAdmin], revision: 'c1' } }
      if (method === 'vault.audit.query') return { ok: true, value: { items: [], revision: 'a1' } }
      if (method === 'vault.fields.reveal') return new Promise(resolve => { finishReveal = secret => resolve({ ok: true, value: { value: secret } }) })
      return { ok: false, error: { code: 'NOT_IMPLEMENTED' } }
    } } })
    i18n = new I18n(undefined)
    await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage))) })
    await act(async () => { await controller.load() })
    await clickText(`${i18n.t('settingsAiKeys')} 1`)
    await clickText('Example Relay Admin')
    const slot = dialog().querySelector('fieldset[data-key-field="api_key"]')!
    const eyeBtn = slot.querySelector<HTMLButtonElement>(`button.sv-iconbtn[aria-label="${i18n.t('editorReveal', { seconds: 10 })}"]`)!
    await act(async () => { eyeBtn.click() })
    await fill(slot.querySelector('input[type=password]'), 'REPLACEMENT-KEY')
    await act(async () => { finishReveal('STALE-SAVED-SECRET'); await Promise.resolve() })
    expect(slot.querySelector('.sv-reveal')).toBeNull()
    expect(dialog().textContent).not.toContain('STALE-SAVED-SECRET')
  })

  it('rejects an invalid alias before sending anything', async () => {
    const calls = await mount('settings', [untypedAccount])
    await clickText('Example Root')
    await fill(textInput('typedAlias'), '-bad alias')
    await clickText(i18n.t('editorSave'), dialog())
    expect(dialog().querySelector('[role=alert]')?.textContent).toBe(i18n.t('typedAliasInvalid'))
    expect(calls.some(call => call.method === 'vault.entries.update')).toBe(false)
  })

  it('renders the saved key preview for example-relay-admin through key.fieldId', async () => {
    await mount('settings', [exampleRelayAdmin])
    await clickText(`${i18n.t('settingsAiKeys')} 1`)
    await clickText('Example Relay Admin')
    const slot = dialog().querySelector('fieldset[data-key-field="api_key"]')
    expect(slot).not.toBeNull()
    expect(slot!.textContent).toContain(i18n.t('editorReveal', { seconds: 10 }))
    expect(textInput('typedAlias')?.value).toBe('example-relay-admin')
  })

  it('opens the unified editor from the sidebar for an untyped entry', async () => {
    await mount('panel', [untypedAccount])
    const row = container.querySelector(`[data-entry="${ACCOUNT_ID}"]`)!
    expect(row.querySelector('[data-alias]')?.textContent).toBe('example-host-root')
    await clickText(i18n.t('editorEdit'), row)
    expect(dialog().querySelector('[data-untyped-secret="password"]')).not.toBeNull()
  })
})

describe('apiKeyFieldId', () => {
  const withoutFieldId = { ...exampleRelayAdmin, typed: { ...exampleRelayAdmin.typed!, keys: [{ keyId: ADMIN_KEY, label: 'example-user (admin)', present: true }] } } as UserEntryMetadata
  it('prefers fieldId, then slot-<keyId>_key, then the single secret field', () => {
    expect(apiKeyFieldId({ keyId: ADMIN_KEY, fieldId: 'custom' }, exampleRelayAdmin)).toBe('custom')
    const slotted = { ...withoutFieldId, fields: [field(ADMIN_ID, `slot-${ADMIN_KEY}_key`), field(ADMIN_ID, 'api_key')] }
    expect(apiKeyFieldId({ keyId: ADMIN_KEY }, slotted)).toBe(`slot-${ADMIN_KEY}_key`)
    expect(apiKeyFieldId({ keyId: ADMIN_KEY }, { ...withoutFieldId, fields: [field(ADMIN_ID, 'username'), field(ADMIN_ID, 'api_key')] })).toBe('api_key')
  })
})
