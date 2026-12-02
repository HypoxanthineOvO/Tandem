import { afterEach, beforeEach, expect, test } from 'vitest'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { VaultPanel } from '../src/client/panel.tsx'
import { VaultProvider } from '../src/client/react.ts'
import { VaultController } from '../src/client/controller.ts'
import { DemoBackend } from '../src/client/rpc.ts'
import { I18n } from '../src/client/text.ts'

// Resolve the existing UI test dependencies through their package, not TS source.
const requireUI = createRequire(import.meta.url)
const { JSDOM } = requireUI('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
let dom: InstanceType<typeof JSDOM>, container: HTMLDivElement
let root: { render(node: ReactNode): void; unmount(): void }
let controller: VaultController, i18n: I18n
const descriptors = new Map<string, PropertyDescriptor | undefined>()
beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>')
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  container = document.createElement('div'); document.body.append(container)
  const { createRoot } = requireUI('react-dom/client') as { createRoot(element: Element): typeof root }
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  controller?.dispose(); i18n?.dispose(); dom.window.close()
  for (const [key, value] of descriptors) {
    if (value) Object.defineProperty(globalThis, key, value)
    else Reflect.deleteProperty(globalThis, key)
  }
  descriptors.clear()
})
async function render(node: ReactNode) {
  await act(async () => { root.render(createElement(VaultProvider, { environment: { controller, i18n } }, node)) })
}

test('panel prominently warns about incomplete coverage, including records view, and clears after preload', async () => {
  const backend = new DemoBackend()
  let ready = false
  controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
    if (method === 'vault.status') return { ok: true, value: {
      configured: true, available: ready, ready, status: ready ? 'READY' : 'VAULT_LOCKED', revision: 'vault', externalEdit: false, writingPaused: !ready,
      redaction: { ready, reason: ready ? 'READY' : 'VAULT_LOCKED' },
    } }
    return { ok: true, value: await backend.call(method.slice(6), payload) }
  } } })
  i18n = new I18n(undefined)
  await controller.load(); controller.closeDialog()
  await render(createElement(VaultPanel))
  const warning = container.querySelector('[data-redaction-warning]')
  expect(warning?.getAttribute('role')).toBe('alert')
  expect(warning?.textContent).toBe(i18n.t('redactionNotReady'))
  await act(async () => { controller.setView('records') })
  expect((container.querySelector('[data-redaction-warning]') as HTMLElement).hidden).toBe(false)
  expect(container.querySelector('[data-secret-vault]')?.children[1]).toBe(warning)
  await act(async () => { ready = true; await controller.refresh() })
  expect(container.querySelector('[data-redaction-warning]')).toBeNull()
})

test('panel differentiates the redaction banner by reason and retries a failed preload', async () => {
  const backend = new DemoBackend()
  let reason = 'PRELOAD_PENDING'
  const statusCalls: string[] = []
  controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
    if (method === 'vault.status') { statusCalls.push(method); return { ok: true, value: {
      configured: true, available: true, ready: false, status: 'READY', revision: 'vault', externalEdit: false, writingPaused: false,
      redaction: { ready: false, reason },
    } } }
    return { ok: true, value: await backend.call(method.slice(6), payload) }
  } } })
  i18n = new I18n(undefined)
  await controller.load(); controller.closeDialog()
  await render(createElement(VaultPanel))
  let warning = container.querySelector('[data-redaction-warning]') as HTMLElement
  expect(warning.getAttribute('data-redaction-reason')).toBe('PRELOAD_PENDING')
  expect(warning.className).toContain('soft')
  expect(warning.textContent).toBe(i18n.t('redactionPreparing'))
  await act(async () => { reason = 'PRELOAD_FAILED'; await controller.refresh() })
  warning = container.querySelector('[data-redaction-warning]') as HTMLElement
  expect(warning.className).not.toContain('soft')
  expect(warning.textContent).toContain(i18n.t('redactionPreloadFailed'))
  const retry = warning.querySelector('button')
  expect(retry?.textContent).toBe(i18n.t('redactionRetry'))
  const before = statusCalls.length
  await act(async () => { retry!.click() })
  expect(statusCalls.length).toBeGreaterThan(before)
  await act(async () => { reason = 'REDACTION_UNAVAILABLE'; await controller.refresh() })
  warning = container.querySelector('[data-redaction-warning]') as HTMLElement
  expect(warning.getAttribute('data-redaction-reason')).toBe('REDACTION_UNAVAILABLE')
  expect(warning.textContent).toBe(i18n.t('redactionUnavailable'))
  await act(async () => { reason = 'VAULT_LOCKED'; await controller.refresh() })
  warning = container.querySelector('[data-redaction-warning]') as HTMLElement
  expect(warning.textContent).toBe(i18n.t('redactionNotReady'))
})

test('unconfigured vault has distinct state, setup action and warning without repeated forced dialogs', async () => {
  const backend = new DemoBackend()
  const status = { state: 'notConfigured', configured: false, available: false, ready: false, status: 'MASTER_NOT_CONFIGURED' as const, revision: 'fresh', externalEdit: false, writingPaused: true, redaction: { ready: false, reason: 'MASTER_NOT_CONFIGURED' } }
  controller = new VaultController({ rpc: { call: async (_channel, method, payload) => method === 'vault.status'
    ? { ok: true, value: status } : { ok: true, value: await backend.call(method.slice(6), payload) } } })
  i18n = new I18n(undefined)
  await controller.load()
  expect(controller.getSnapshot().dialog).toBe('none')
  controller.closeDialog()
  await controller.refresh()
  expect(controller.getSnapshot().dialog).toBe('none')
  await render(createElement(VaultPanel))
  expect(container.querySelector('[data-redaction-warning]')?.textContent).toBe(i18n.t('entriesNotConfigured'))
  const setup = [...container.querySelectorAll('.sv-head button')].find(b => b.textContent === i18n.t('setupTitle'))
  expect(setup).toBeDefined()
  await act(async () => { (setup as HTMLButtonElement).click() })
  expect(container.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(i18n.t('setupTitle'))
})
