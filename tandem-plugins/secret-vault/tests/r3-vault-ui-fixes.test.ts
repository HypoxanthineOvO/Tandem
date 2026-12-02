import { fireEvent } from '@testing-library/dom'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { act, createElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ClientPlugin from '../src/client/index.tsx'
import { VaultController } from '../src/client/controller.ts'
import { VaultPanel } from '../src/client/panel.tsx'
import { SecretField } from '../src/client/primitives.tsx'
import { SecretToolbar, VaultInputPill, vaultInputRule } from '../src/client/composer-secret.tsx'
import { observeVaultPrompts, PendingVaultPrompt, VaultPromptComposer } from '../src/client/prompt-card.tsx'
import type { PendingSecretPrompt, SecretPromptState } from '../src/contract/user.ts'
import { VaultProvider } from '../src/client/react.ts'
import { VaultClient, type ConnectionLike, type VaultHostStatus } from '../src/client/rpc.ts'
import { VaultSettingsPage } from '../src/client/settings-page.tsx'
import { I18n } from '../src/client/text.ts'
import { TypedEntryEditor } from '../src/client/typed-editor.tsx'
import { formatRef } from '../src/contract/common.ts'
import type { TypedUpdate } from '../src/contract/entries.ts'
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

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const container = document.createElement('div')
  document.body.append(container)
  const { createRoot } = requireUI('react-dom/client') as { createRoot(el: Element): { render(node: ReactNode): void; unmount(): void } }
  const root = createRoot(container)
  const i18n = new I18n(undefined)
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} })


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

const ENTRY_API = '11111111-1111-4111-8111-111111111111'
const KEY_1 = '22222222-2222-4222-8222-222222222222'
const KEY_2 = '33333333-3333-4333-8333-333333333333'
const ENTRY_GENERIC = '44444444-4444-4444-8444-444444444444'

function makeTypedApiEntry(revision: string, keyIds: readonly string[]): UserEntryMetadata {
  return {
    entryId: ENTRY_API,
    alias: 'openai-main',
    category: 'api',
    audience: 'ai-and-program',
    publicName: 'OpenAI Main',
    revision,
    fields: keyIds.map(keyId => {
      const fieldId = `slot-${keyId}_key`
      return {
        fieldId,
        ref: formatRef(ENTRY_API, fieldId),
        level: 'self',
        targets: [{ kind: 'network', origin: 'https://api.example.com' }],
        programAccess: {},
      }
    }),
    typed: {
      kind: 'api',
      entryId: ENTRY_API,
      revision,
      name: 'OpenAI Main',
      description: '',
      level: 'self',
      updatedAt: '2026-11-23T00:00:00.000Z',
      baseUrl: 'https://api.example.com/v1',
      allowPrivateOrigin: false,
      keys: keyIds.map((keyId, index) => ({ keyId, label: `key-${index + 1}`, present: true })),
    },
  }
}

function readyStatus(revision: string, extra: Partial<VaultHostStatus> = {}): VaultHostStatus {
  return {
    configured: true,
    available: true,
    ready: true,
    status: 'READY',
    revision,
    externalEdit: false,
    writingPaused: false,
    state: 'ready',
    reason: 'READY',
    redaction: { ready: true, reason: 'READY' },
    mode: 'daemon',
    capabilities: { externalEdit: false, customDatabasePath: true, attachExisting: true, atomicEntryUpdate: true },
    ...extra,
  }
}

describe('field previews', () => {
  it('uses one reveal per disclosure and forgets it on hide, revision change, or expiry', async () => {
    vi.useFakeTimers()
    let revision = 'v-1'
    let value = 'FAKE-PREVIEW-ONE'
    const reveal = vi.fn(() => value)
    const controller = new VaultController({ rpc: { call: async (_channel, method) => {
      if (method === 'vault.status') return { ok: true, value: readyStatus(revision) }
      if (method === 'vault.entries.list') return { ok: true, value: { items: [makeTypedApiEntry(revision, [KEY_1])], revision } }
      if (method === 'vault.policy.read') return { ok: true, value: { policy: { entries: {} }, revision } }
      if (method === 'vault.fields.reveal') return { ok: true, value: { value: reveal() } }
      return { ok: true, value: { items: [], revision } }
    } } })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, clickButton } = setupDom()
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultPanel)))
      await controller.load()
    })
    const row = container.querySelector<HTMLElement>('[data-entry]')!
    const show = i18n.t('editorReveal', { seconds: 10 })
    await clickButton('OpenAI Main', row)
    await clickButton(show, row)
    expect(row.querySelector('.sv-reveal')?.textContent).toBe(value)
    await act(async () => { row.querySelector<HTMLButtonElement>(`[aria-label="${i18n.t('editorHide')}"]`)!.click() })
    expect(row.textContent).not.toContain(value)
    await clickButton(show, row)

    revision = 'v-2'
    await act(async () => { await controller.refresh() })
    expect(row.textContent).not.toContain(value)
    value = 'FAKE-PREVIEW-TWO'
    await clickButton(show, row)
    expect(row.querySelector('.sv-reveal')?.textContent).toBe(value)
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(row.textContent).not.toContain(value)
    value = 'FAKE-PREVIEW-THREE'
    await clickButton(show, row)
    expect(row.querySelector('.sv-reveal')?.textContent).toBe(value)
    expect(reveal).toHaveBeenCalledTimes(4)
  })

  it('shows only codepoint count below 12 codepoints and adds edges plus Han/whitespace warnings at 12+', async () => {
    const { container, root, i18n } = setupDom()
    const controller = new VaultController(undefined)
    cleanups.push(() => controller.dispose())
    const render = async (value: string) => act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } },
        createElement(SecretField, { value, onChange: () => {} })))
    })
    // 11 codepoints (including emoji, Han, and trailing space): count only, zero extra warnings
    await render('A😀汉4567890 ')
    expect(container.querySelector('input')?.type).toBe('password')
    expect(container.querySelector('.sv-secret-shape')?.textContent).toBe(i18n.t('secretShapeCount', { count: 11 }))
    expect(container.querySelector('.sv-secret-warning')).toBeNull()
    expect(container.textContent).not.toContain(i18n.t('secretShapeHan', { count: 1 }))
    expect(container.textContent).not.toContain(i18n.t('secretShapeWhitespace'))
    // 12 codepoints: edges + Han + whitespace warnings
    await render(' A汉1234567\n ')
    expect(container.querySelector('.sv-secret-shape')?.textContent).toBe(i18n.t('secretShapeEdges', { count: 12, head: '␣A汉', tail: '7↵␣' }))
    expect(container.textContent).toContain(i18n.t('secretShapeHan', { count: 1 }))
    expect(container.textContent).toContain(i18n.t('secretShapeWhitespace'))
    expect(container.textContent).not.toContain('1234567')
  })

  it('unmounts open Settings editor plaintext preview immediately when the underlying entry is rotated or deleted', async () => {
    let revision = 'v-1'
    let present = true
    const oldSecret = 'FAKE-SETTINGS-OLD-SECRET'
    const controller = new VaultController({ rpc: { call: async (_channel, method) => {
      if (method === 'vault.status') return { ok: true, value: readyStatus(revision) }
      if (method === 'vault.entries.list') return { ok: true, value: { items: present ? [makeTypedApiEntry(revision, [KEY_1])] : [], revision } }
      if (method === 'vault.policy.read') return { ok: true, value: { policy: { entries: {} }, revision } }
      if (method === 'vault.fields.reveal') return { ok: true, value: { value: oldSecret } }
      return { ok: true, value: { items: [], revision } }
    } } })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, clickButton } = setupDom()
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
      await controller.load()
    })
    await clickButton(i18n.t('settingsAiKeys') + ' 1')
    await clickButton('OpenAI Main')
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
    expect(dialog).not.toBeNull()
    await clickButton(i18n.t('editorReveal', { seconds: 10 }), dialog)
    expect(dialog.textContent).toContain(oldSecret)

    // Another client rotates the entry while Settings TypedEntryEditor stays open
    revision = 'v-2'
    await act(async () => { await controller.refresh() })
    expect(dialog.textContent).not.toContain(oldSecret)

    // Reopen at v-2, reveal, then delete externally -> preview immediately unmounts too
    await clickButton(i18n.t('editorCancel'), dialog)
    await clickButton('OpenAI Main')
    const dialog2 = document.querySelector<HTMLElement>('[role=dialog]')!
    await clickButton(i18n.t('editorReveal', { seconds: 10 }), dialog2)
    expect(dialog2.textContent).toContain(oldSecret)
    present = false
    revision = 'v-3'
    await act(async () => { await controller.refresh() })
    expect(dialog2.textContent).not.toContain(oldSecret)
  })
})

describe('composer credential UI', () => {
  it('stages a masked input with persistence checked and renders only its reference in sent text', async () => {
    const { container, root, i18n, fillInput, clickButton } = setupDom()
    const controller = new VaultController(undefined)
    cleanups.push(() => controller.dispose())
    const environment = { controller, i18n }
    const input = { draft: 'Please use', phase: 'plain' }
    const span = { start: input.draft.length, end: input.draft.length, draftRev: 1 }
    const insertText = vi.fn(() => true)
    const stage = vi.fn(async (payload: { value: string; persist: boolean; sessionId: string }) => ({
      secretId: 'sec_fixture', persisted: payload.persist, alias: 'sec_fixture', name: 'Fixture', category: 'api' as const,
    }))
    await act(async () => {
      root.render(createElement(SecretToolbar, {
        sessionId: 'fixture', inputActions: { captureInsertion: () => span, insertText },
        useInput: select => select(input), environment, stageSecret: stage,
      }))
    })
    await clickButton(i18n.t('secretInput'))
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
    expect(dialog.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(true)
    const field = dialog.querySelector<HTMLInputElement>('input[type=password]')
    expect(document.activeElement).toBe(field)
    await fillInput(field, 'FAKE-COMPOSER-TOKEN')
    await act(async () => { fireEvent.submit(dialog.querySelector('form')!) })
    expect(stage).toHaveBeenCalledTimes(1)
    expect(stage.mock.calls[0]?.[0]).toMatchObject({ value: '', persist: true, sessionId: 'fixture' })
    expect(document.querySelector('[role=dialog]')).toBeNull()
    const token = '{{vault-input:sec_fixture}}'
    expect(insertText).toHaveBeenCalledExactlyOnceWith(' ' + token, span)
    await act(async () => {
      root.render(createElement(VaultInputPill, { node: vaultInputRule.match(token, 0)!, environment }))
    })
    expect(container.textContent).toBe(i18n.t('secretInputToken', { id: 'sec_fixture' }))
  })

  it('shares the prompt subscription and submits edited metadata and the save choice', async () => {
    const { container, root, i18n, fillInput, clickButton } = setupDom()
    const controller = new VaultController(undefined)
    cleanups.push(() => controller.dispose())
    const prompt: PendingSecretPrompt = {
      promptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId: 'fixture', name: 'Fixture',
      category: 'api', askUsername: true, username: '42', usernameLabel: 'Fixture ID',
      secretLabel: 'Fixture token', saveByDefault: false,
    }
    let snapshot: { state: string; value?: SecretPromptState } = { state: 'ready', value: { prompt } }
    const listeners = new Set<() => void>()
    const subscribe = vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } })
    const withdraw = vi.fn()
    const publish = vi.fn((_prompt: PendingVaultPrompt) => withdraw)
    const read = vi.fn(async () => ({ prompt: null }))
    const observe = observeVaultPrompts(publish, read, () => ({ observe: () => ({ getSnapshot: () => snapshot, subscribe }) }))
    const first = observe(prompt.sessionId), second = observe(prompt.sessionId)
    try {
      expect(subscribe).toHaveBeenCalledTimes(1)
      expect(publish).toHaveBeenCalledTimes(1)
      expect(read).not.toHaveBeenCalled()
      const matched = publish.mock.calls[0]![0]
      const submit = vi.fn(async () => ({ status: 'cancelled' as const }))
      await act(async () => {
        root.render(createElement(VaultPromptComposer, {
          matched, environment: { controller, i18n }, actions: { submitPrompt: submit, cancelPrompt: submit },
        }))
      })
      expect(container.textContent).toContain(i18n.t('secretPromptTitle', { name: prompt.name }))
      expect(container.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(false)
      const label = [...container.querySelectorAll('label')].find(el => el.textContent === 'Fixture ID')
      await fillInput(label?.querySelector('input') ?? null, '43')
      await fillInput(container.querySelector('input[type=password]'), 'FAKE-FORM-TOKEN')
      await clickButton(i18n.t('secretPromptSubmit'))
      expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ username: '43', saveToVault: false, secretValue: '' }))
      snapshot = { state: 'ready', value: { prompt: null } }
      for (const listener of listeners) listener()
      expect(withdraw).toHaveBeenCalledTimes(1)
    } finally {
      first()
      second()
    }
    expect(listeners.size).toBe(0)
  })
})

describe('R3 Vault UI micro-patch fixes', () => {
  it('R3-1a: typed API editor freezes open-time keys and expectedRevision so concurrent key addition yields REVISION_CONFLICT instead of deleting K2', async () => {
    let vaultRevision = 'v-1'
    let currentEntry: UserEntryMetadata | undefined = makeTypedApiEntry('e-1', [KEY_1])
    const updatePayloads: TypedUpdate[] = []

    const controller = new VaultController({
      rpc: {
        call: async (_ch, method, raw) => {
          const payload = (raw ?? {}) as Record<string, unknown>
          if (method === 'vault.status') return { ok: true, value: readyStatus(vaultRevision) }
          if (method === 'vault.entries.list') return { ok: true, value: { items: currentEntry ? [structuredClone(currentEntry)] : [], revision: vaultRevision } }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: vaultRevision } }
          if (method === 'vault.entries.update') {
            const update = payload as TypedUpdate
            updatePayloads.push(update)
            if (!currentEntry || currentEntry.entryId !== update.entryId) return { ok: false, error: { code: 'ENTRY_NOT_FOUND' } }
            if (update.expectedRevision !== currentEntry.revision) return { ok: false, error: { code: 'REVISION_CONFLICT' } }
            return { ok: true, value: currentEntry.typed }
          }
          return { ok: true, value: { items: [], revision: vaultRevision } }
        },
      },
    })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, fillInput, clickButton } = setupDom()

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
      await controller.load()
    })

    // Open typed API entry editor when only KEY_1 exists at revision e-1.
    await clickButton(`${i18n.t('settingsAiKeys')} 1`)
    await clickButton('OpenAI Main')
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()

    // Another client concurrently adds KEY_2 and bumps revision to e-2; health refresh updates snapshot.
    currentEntry = makeTypedApiEntry('e-2', [KEY_1, KEY_2])
    vaultRevision = 'v-2'
    await act(async () => { await controller.refresh() })

    // User renames the entry in the already-open editor and clicks Save.
    const nameInput = [...dialog.querySelectorAll('label')].find(el => el.firstChild?.textContent === i18n.t('editorName'))?.querySelector('input') ?? null
    await fillInput(nameInput, 'OpenAI Renamed')
    await clickButton(i18n.t('editorSave'), dialog)

    expect(updatePayloads).toHaveLength(1)
    const sent = updatePayloads[0]!
    expect(sent.kind).toBe('api')
    expect(sent.expectedRevision).toBe('e-1')
    if (sent.kind === 'api') {
      expect(sent.ops).not.toContainEqual({ op: 'remove', keyId: KEY_2 })
    }
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('errorREVISION_CONFLICT'))
    const saveBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === i18n.t('editorSave'))!
    expect(saveBtn.disabled).toBe(true)
    expect(currentEntry.typed?.kind === 'api' && currentEntry.typed.keys.map(k => k.keyId)).toEqual([KEY_1, KEY_2])
  })

  it('R3-1b: direct TypedEntryEditor ignores live prop refreshes for diff/revision and keeps edit mode if entry disappears', async () => {
    const updatePayloads: TypedUpdate[] = []
    const createPayloads: unknown[] = []
    const controller = new VaultController({
      rpc: {
        call: async (_ch, method, raw) => {
          if (method === 'vault.status') return { ok: true, value: readyStatus('v-2') }
          if (method === 'vault.entries.update') {
            updatePayloads.push(raw as TypedUpdate)
            return { ok: false, error: { code: 'REVISION_CONFLICT' } }
          }
          if (method === 'vault.entries.create') {
            createPayloads.push(raw)
            return { ok: true, value: raw }
          }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: 'v-2' } }
          return { ok: true, value: { items: [], revision: 'v-2' } }
        },
      },
    })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, clickButton } = setupDom()

    // Mount with e-1 / [KEY_1], then re-render with live-refreshed e-2 / [KEY_1, KEY_2].
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } },
        createElement(TypedEntryEditor, { entry: makeTypedApiEntry('e-1', [KEY_1]), revision: 'v-1' })))
    })
    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } },
        createElement(TypedEntryEditor, { entry: makeTypedApiEntry('e-2', [KEY_1, KEY_2]), revision: 'v-2' })))
    })

    await clickButton(i18n.t('editorSave'))
    expect(createPayloads).toHaveLength(0)
    expect(updatePayloads).toHaveLength(1)
    expect(updatePayloads[0]!.expectedRevision).toBe('e-1')
    expect(updatePayloads[0]!.kind === 'api' && updatePayloads[0]!.ops.some(op => op.op === 'remove' && op.keyId === KEY_2)).toBe(false)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('errorREVISION_CONFLICT'))
  })

  it('R3-1c: typed entry deleted externally while open in Settings stays in TypedEntryEditor and fails cleanly with ENTRY_NOT_FOUND', async () => {
    let vaultRevision = 'v-1'
    let currentEntry: UserEntryMetadata | undefined = makeTypedApiEntry('e-1', [KEY_1])
    const updatePayloads: TypedUpdate[] = []
    const createPayloads: unknown[] = []

    const controller = new VaultController({
      rpc: {
        call: async (_ch, method, raw) => {
          if (method === 'vault.status') return { ok: true, value: readyStatus(vaultRevision) }
          if (method === 'vault.entries.list') return { ok: true, value: { items: currentEntry ? [structuredClone(currentEntry)] : [], revision: vaultRevision } }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: vaultRevision } }
          if (method === 'vault.entries.update') {
            updatePayloads.push(raw as TypedUpdate)
            return { ok: false, error: { code: 'ENTRY_NOT_FOUND' } }
          }
          if (method === 'vault.entries.create') {
            createPayloads.push(raw)
            return { ok: true, value: raw }
          }
          return { ok: true, value: { items: [], revision: vaultRevision } }
        },
      },
    })
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, clickButton } = setupDom()

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n } }, createElement(VaultSettingsPage)))
      await controller.load()
    })

    await clickButton(`${i18n.t('settingsAiKeys')} 1`)
    await clickButton('OpenAI Main')
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain(i18n.t('typedPrivateHint'))

    // Another client deletes the typed entry and health refresh removes it from snapshot.entries.
    currentEntry = undefined
    vaultRevision = 'v-2'
    await act(async () => { await controller.refresh() })

    // Must remain in TypedEntryEditor (never swap to generic EntryEditor or create mode).
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(i18n.t('typedPrivateHint'))
    await clickButton(i18n.t('editorSave'), container.querySelector('[role="dialog"]')!)

    expect(createPayloads).toHaveLength(0)
    expect(updatePayloads).toHaveLength(1)
    expect(updatePayloads[0]).toMatchObject({ kind: 'api', entryId: ENTRY_API, expectedRevision: 'e-1' })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('errorENTRY_NOT_FOUND'))
  })

  it('R3-2a: setup succeeds and closes dialog after initial status arrived via hostState (acceptHealth)', async () => {
    let configured = false
    let revision = 'uninitialized'
    const currentStatus = (): VaultHostStatus => configured
      ? readyStatus(revision, { backend: { database: '/tmp/new-vault.kdbx', vaultId: randomUUID(), keyFile: null } })
      : {
          configured: false,
          available: false,
          ready: false,
          status: 'MASTER_NOT_CONFIGURED',
          revision: 'uninitialized',
          externalEdit: false,
          writingPaused: true,
          state: 'notConfigured',
          reason: 'MASTER_NOT_CONFIGURED',
          redaction: { ready: false, reason: 'MASTER_NOT_CONFIGURED' },
          mode: 'daemon',
          capabilities: { externalEdit: false, customDatabasePath: true, attachExisting: true, atomicEntryUpdate: true },
        }

    const calls: string[] = []
    const connection: ConnectionLike = {
      rpc: {
        call: async (_ch, method, raw) => {
          calls.push(method)
          const payload = (raw ?? {}) as Record<string, unknown>
          if (method === 'vault.status') return { ok: true, value: currentStatus() }
          if (method === 'vault.setup') {
            expect(payload.path).toBe('/tmp/new-vault.kdbx')
            configured = true
            revision = 'v-2'
            return { ok: true, value: currentStatus() }
          }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision } }
          return { ok: true, value: { items: [], revision } }
        },
      },
    }

    const controller = new VaultController(connection)
    cleanups.push(() => controller.dispose())
    const { container, root, i18n, fillInput, clickButton } = setupDom()

    // First status arrives via hostState (observeHealth -> acceptHealth), NOT via load().
    const observeHealth = () => {
      controller.acceptHealth(currentStatus())
      return () => {}
    }

    await act(async () => {
      root.render(createElement(VaultProvider, { environment: { controller, i18n, observeHealth } }, createElement(VaultSettingsPage)))
    })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status?.status).toBe('MASTER_NOT_CONFIGURED')
    })

    // Open setup directly (and also via Settings button) and commit setup.
    await clickButton(i18n.t('settingsCreateVault'))
    await vi.waitFor(() => { expect(container.querySelector('[role="dialog"]')).not.toBeNull() })
    const dialog = container.querySelector('[role="dialog"]')!
    const dbLabel = [...dialog.querySelectorAll('label')].find(el => el.textContent?.includes(i18n.t('unlockDatabase')))!
    await fillInput(dbLabel.querySelector('input'), '/tmp/new-vault.kdbx')
    await fillInput(dialog.querySelector('input[type="password"]'), 'FAKE-MASTER-R3')
    await clickButton(i18n.t('setupSubmit'), dialog)

    await vi.waitFor(() => {
      expect(controller.getSnapshot().status?.status).toBe('READY')
      expect(controller.getSnapshot().dialog).toBe('none')
    })
    expect(controller.getSnapshot().notice).toBeUndefined()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(calls).toContain('vault.setup')

    // Also verify the direct acceptHealth -> openDialog('setup') -> setup() flow (no intervening readStatus).
    configured = false
    revision = 'uninitialized'
    const directController = new VaultController(connection)
    cleanups.push(() => directController.dispose())
    directController.acceptHealth(currentStatus())
    await vi.waitFor(() => { expect(directController.getSnapshot().status?.status).toBe('MASTER_NOT_CONFIGURED') })
    directController.openDialog('setup')
    expect(await directController.setup({ path: '/tmp/new-vault.kdbx', masterPassword: 'FAKE-MASTER-R3', create: true })).toBe(true)
    expect(directController.getSnapshot().status?.status).toBe('READY')
    expect(directController.getSnapshot().dialog).toBe('none')
    expect(directController.getSnapshot().notice).toBeUndefined()
  })

  it('R3-2b: VaultClient never replays observedHealth or pre-mutation initialHealth on readInitialHealth()', async () => {
    let statusCode: VaultHostStatus['status'] = 'MASTER_NOT_CONFIGURED'
    const makeStatus = (): VaultHostStatus => ({
      configured: statusCode === 'READY',
      available: statusCode === 'READY',
      ready: statusCode === 'READY',
      status: statusCode,
      revision: statusCode === 'READY' ? 'v-2' : 'uninitialized',
      externalEdit: false,
      writingPaused: statusCode !== 'READY',
    })
    const connection: ConnectionLike = {
      rpc: {
        call: async (_ch, method) => {
          if (method === 'vault.setup') { statusCode = 'READY'; return { ok: true, value: makeStatus() } }
          if (method === 'vault.status') return { ok: true, value: makeStatus() }
          return { ok: true, value: { items: [], revision: 'v-2' } }
        },
      },
    }

    // 1. Connecting with observedHealth must not leave stale frame cached in initialHealth.
    const observed = makeStatus()
    const clientFromObserved = await VaultClient.connect(connection, { observedHealth: observed })
    await clientFromObserved.setup({ requestId: randomUUID(), path: '/tmp/a.kdbx', masterPassword: 'FAKE', create: true })
    expect((await clientFromObserved.readInitialHealth()).status).toBe('READY')

    // 2. Connecting via status RPC and running a mutation before readInitialHealth must clear initialHealth.
    statusCode = 'MASTER_NOT_CONFIGURED'
    const clientFromRpc = await VaultClient.connect(connection)
    await clientFromRpc.setup({ requestId: randomUUID(), path: '/tmp/b.kdbx', masterPassword: 'FAKE', create: true })
    expect((await clientFromRpc.readInitialHealth()).status).toBe('READY')
  })

  it('R3-3: Settings registered via client apply(ctx) falls back to 4s polling when hostStateStore is absent at mount and cleans up on unmount', async () => {
    vi.useFakeTimers()
    let rev = 'v-1'
    let statusCalls = 0
    const entries: UserEntryMetadata[] = [{
      entryId: ENTRY_GENERIC,
      alias: 'initial',
      category: 'account',
      audience: 'ai-and-program',
      publicName: 'Initial Account',
      revision: 'e-1',
      fields: [],
    }]
    const connection: ConnectionLike = {
      rpc: {
        call: async (_ch, method) => {
          if (method === 'vault.status') {
            statusCalls++
            return { ok: true, value: readyStatus(rev) }
          }
          if (method === 'vault.entries.list') return { ok: true, value: { items: structuredClone(entries), revision: rev } }
          if (method === 'vault.policy.read') return { ok: true, value: { policy: { schemaVersion: 1, revision: 1, entries: {} }, revision: rev } }
          return { ok: true, value: { items: [], revision: rev } }
        },
      },
    }

    let settingsPageComponent: (() => ReactNode) | undefined
    const disposers: Array<() => void> = []
    let hostStateStore: {
      observe(key: { kind: string; scope: string }): { getSnapshot(): { state: string; value?: VaultHostStatus }; subscribe(listener: () => void): () => void }
    } | undefined

    const services: Record<string, unknown> = {
      connection,
      betterSidebar: { registerTab: () => () => {} },
      uiConversation: { events: { register: () => () => {} } },
      slots: {
        inject: (_name: string, cb: () => unknown) => { cb() },
        register: (opts: Record<string, unknown>, component: () => ReactNode) => {
          if (opts.name === 'settings.section' && opts.id === 'secret-vault') settingsPageComponent = component
          return () => {}
        },
      },
    }
    const mockCtx = {
      get: (key: string) => key === 'hostStateStore' ? hostStateStore : services[key],
      effect: (fn: () => (() => void)) => { disposers.push(fn()) },
      on: () => () => {},
      inject: () => {},
    }

    const { container, root } = setupDom()
    ClientPlugin.apply(mockCtx as never)
    cleanups.push(() => { for (const dispose of disposers.reverse()) dispose() })
    expect(settingsPageComponent).toBeDefined()

    // Mount Settings BEFORE optional hostStateStore exists.
    await act(async () => {
      root.render(createElement(settingsPageComponent!))
      await Promise.resolve()
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(container.textContent).toContain('Initial Account')

    // External CLI mutates the vault while Settings stays open without hostStateStore.
    entries.push({
      entryId: '55555555-5555-4555-8555-555555555555',
      alias: 'external-cli',
      category: 'account',
      audience: 'ai-and-program',
      publicName: 'External CLI Entry',
      revision: 'e-2',
      fields: [],
    })
    rev = 'v-2'

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(container.textContent).toContain('External CLI Entry')

    // Unmount Settings -> 4s timer must be cleared immediately.
    await act(async () => { root.unmount() })
    const afterUnmount = statusCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(statusCalls).toBe(afterUnmount)

    // Contrast: when hostStateStore becomes available before next mount, Settings subscribes to it without 4s polling.
    let subscribed = false
    let unsubscribed = false
    hostStateStore = {
      observe: () => ({
        getSnapshot: () => ({ state: 'ready', value: readyStatus(rev) }),
        subscribe: () => { subscribed = true; return () => { unsubscribed = true } },
      }),
    }
    const { createRoot } = requireUI('react-dom/client') as { createRoot(el: Element): { render(node: ReactNode): void; unmount(): void } }
    const nextRoot = createRoot(container)
    await act(async () => {
      nextRoot.render(createElement(settingsPageComponent!))
      await Promise.resolve()
    })
    expect(subscribed).toBe(true)
    const callsWithStore = statusCalls
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
    expect(statusCalls).toBe(callsWithStore)
    await act(async () => { nextRoot.unmount() })
    expect(unsubscribed).toBe(true)
  })

  it('recovers prompt subscription via fallback read and retry when an unhydrated session starts forbidden', async () => {
    vi.useFakeTimers()
    const prompt: PendingSecretPrompt = {
      promptId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', sessionId: 'cold-session', name: 'Cold Prompt',
      category: 'api', askUsername: false, saveByDefault: true,
    }
    let snapshot: { state: string; value?: SecretPromptState } = { state: 'forbidden' }
    let activePrompt: PendingSecretPrompt | null = null
    const retry = vi.fn(() => { snapshot = { state: 'ready', value: { prompt: activePrompt } } })
    const publish = vi.fn((_p: PendingVaultPrompt) => () => {})
    const read = vi.fn(async () => ({ prompt: activePrompt }))
    const observe = observeVaultPrompts(publish, read, () => ({
      observe: () => ({ getSnapshot: () => snapshot, subscribe: () => () => {} }),
      retry,
    }))
    const release = observe('cold-session')
    try {
      await vi.advanceTimersByTimeAsync(10)
      expect(publish).not.toHaveBeenCalled()
      activePrompt = prompt
      await vi.advanceTimersByTimeAsync(2000)
      expect(read).toHaveBeenCalled()
      expect(retry).toHaveBeenCalledWith({ kind: 'vault.prompt', scope: 'cold-session' })
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish.mock.calls[0]![0].prompt.promptId).toBe(prompt.promptId)
    } finally {
      release()
    }
  })
})
