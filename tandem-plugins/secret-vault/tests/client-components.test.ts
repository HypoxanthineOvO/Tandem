import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { UnlockDialog } from '../src/client/unlock.tsx'
import { VaultPanel } from '../src/client/panel.tsx'
import { VaultProvider } from '../src/client/react.ts'
import { VaultController } from '../src/client/controller.ts'
import { DemoBackend, DEMO_IDS } from '../src/client/rpc.ts'
import { I18n } from '../src/client/text.ts'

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
async function setup() {
  const backend = new DemoBackend()
  controller = new VaultController({ rpc: { call: async (_channel, method, payload) => ({ ok: true, value: await backend.call(method.slice(6), payload) }) } })
  i18n = new I18n(undefined)
  await controller.load()
}
async function render(node: ReactNode) { await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, node)) }) }
async function click(text: string) {
  const button = [...container.querySelectorAll('button')].find(element => element.textContent === text)
  expect(button, text).toBeDefined()
  await act(async () => { button!.click() })
}

describe('entry editor wiring', () => {
  it('opens an untyped entry in the unified editor and saves metadata without kind or plaintext', async () => {
    await setup()
    await render(createElement(VaultPanel, { visible: true }))
    const row = container.querySelector(`[data-entry="${DEMO_IDS.sudo}"]`)!
    const edit = [...row.querySelectorAll('button')].find(b => b.textContent === i18n.t('editorEdit'))!
    await act(async () => { edit.click() })
    expect(controller.getSnapshot().editorEntryId).toBe(DEMO_IDS.sudo)
    expect(container.querySelector('[data-untyped-secret="password"]')).not.toBeNull()
    expect((container.querySelector('input[name="alias"]') as HTMLInputElement).value).toBe('operator@example')
    const save = vi.spyOn(controller, 'saveUntypedEntry').mockResolvedValue(controller.entry(DEMO_IDS.sudo)!)
    await click(i18n.t('editorSave'))
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0]![0]).toMatchObject({ entryId: DEMO_IDS.sudo, name: 'operator@example', description: 'Example sudo 密码' })
    expect(save.mock.calls[0]![0].secret).toBeUndefined()
    expect(save.mock.calls[0]![0].alias).toBeUndefined()
  })
})


describe('locked vault forms', () => {
  it('shows unlock after a locked status even when entries fail, and keeps INVALID_MASTER visible', async () => {
    const backend = new DemoBackend()
    const health = { configured: true, available: false, ready: false, status: 'VAULT_LOCKED' as const, revision: 'vault-lock', externalEdit: false, writingPaused: true, backend: { database: '/FAKE/configured.kdbx', vaultId: DEMO_IDS.root, keyFile: null } }
    const calls: Array<{ method: string; payload: unknown }> = []
    controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
      calls.push({ method, payload })
      if (method === 'vault.status') return { ok: true, value: health }
      if (method === 'vault.entries.list') return { ok: false, error: { code: 'VAULT_LOCKED' } }
      if (method === 'vault.unlock' || method === 'vault.setup') return { ok: true, value: { ...health, status: 'INVALID_MASTER' } }
      return { ok: true, value: await backend.call(method.slice(6), payload) }
    } } })
    i18n = new I18n(undefined)
    await controller.load()
    await render(createElement(VaultPanel, { visible: true }))
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await click(i18n.t('unlockTitle'))
    const input = container.querySelector('input[type="password"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'FAKE-bad-master')
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await click(i18n.t('unlockSubmit'))
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(container.textContent).toContain(i18n.t('errorINVALID_MASTER'))
    await act(async () => { controller.openDialog('setup') })
    expect(container.querySelector('input[readonly]')?.getAttribute('value')).toBe('/FAKE/configured.kdbx')
    const setupInput = container.querySelector('input[type="password"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(setupInput, 'FAKE-bad-master')
      setupInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await click(i18n.t('setupSubmit'))
    expect(calls.find(c => c.method === 'vault.setup')?.payload).toMatchObject({ database: '/FAKE/configured.kdbx', vaultId: DEMO_IDS.root, create: true })
  })

  it.each([['notConfigured', 'setupTitle'], ['unbound', 'rebindTitle'], ['locked', 'unlockTitle'], ['recovering', null], ['error', null], ['ready', null]] as const)('shows the appropriate action for %s', async (state, action) => {
    const backend = new DemoBackend()
    controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
      const value = await backend.call(method.slice(6), payload)
      return { ok: true, value: method === 'vault.status' ? { ...Object(value), state } : value }
    } } })
    i18n = new I18n(undefined)
    await controller.load()
    await render(createElement(VaultPanel, { visible: true }))
    const labels = [...container.querySelectorAll('button')].map(button => button.textContent)
    for (const key of ['setupTitle', 'rebindTitle', 'unlockTitle']) expect(labels.includes(i18n.t(key))).toBe(key === action)
    expect(container.textContent).not.toContain('/grant')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })
})
