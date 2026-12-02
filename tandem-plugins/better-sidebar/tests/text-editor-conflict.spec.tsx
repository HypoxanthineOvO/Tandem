/**
 * The text editor's save-conflict surface: a save whose baseline version no
 * longer matches the file on disk is refused by the host (`fs-conflict`) and
 * the editor must (a) keep the draft, (b) explain why, (c) offer the host's
 * reload. Rendered with the REAL CodeMirror viewer (the dirty draft only
 * exists there), against a mocked api module.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { EditorView } from '@codemirror/view'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { SidebarApiError } from '../src/client/api.ts'
import { TextEditor } from '../src/client/TextEditor.tsx'
import { createSidebarStore } from '../src/client/state.ts'
import type { FileViewerProps } from '../src/client/service.ts'

setupReactAct()

const fsWrite = vi.fn()
vi.mock('../src/client/api.ts', async (importOriginal) => {
  // The real error class: TextEditor narrows the failure with instanceof.
  const actual = await importOriginal<typeof import('../src/client/api.ts')>()
  return {
    ...actual,
    // The real api object with only the save call replaced: TextEditor also
    // reads the shared git status store in the code viewer.
    api: { ...actual.api, fsWrite: (...args: unknown[]) => fsWrite(...args) },
  }
})

function viewerProps(overrides: Partial<FileViewerProps> = {}): FileViewerProps {
  return {
    ctx: {} as FileViewerProps['ctx'],
    store: createSidebarStore(),
    scope: { sessionId: 's1', cwd: '/p' },
    path: '/p/a.ts',
    title: 'a.ts',
    viewerId: 'code',
    content: 'const a = 1\n',
    version: 'loaded-version',
    absolutePath: '/loaded/a.ts',
    ...overrides,
  }
}

/** The save button of the viewer's own toolbar (no host hoisting here). */
function saveButton(container: HTMLDivElement): HTMLButtonElement {
  const button = container.querySelector('button[aria-label="Save"], button[aria-label="保存"]')
  if (button === null) throw new Error('save button not found')
  return button as HTMLButtonElement
}

function click(element: HTMLElement): void {
  act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

beforeEach(() => {
  fsWrite.mockReset()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('TextEditor save conflict', () => {
  it('sends the loaded version and resolved file path', async () => {
    fsWrite.mockResolvedValue({ ok: true, version: 'saved-version' })
    const mounted = renderRoot(createElement(TextEditor, viewerProps()))
    try {
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      expect(fsWrite).toHaveBeenCalledTimes(1)
      expect(fsWrite.mock.calls[0]![1]).toBe('/loaded/a.ts')
      expect(fsWrite.mock.calls[0]![3]).toBe('loaded-version')
    } finally {
      mounted.unmount()
    }
  })

  it('keeps the draft and offers a reload when the host refuses with fs-conflict', async () => {
    fsWrite.mockRejectedValue(new SidebarApiError('fs-conflict', 'changed on disk'))
    const onReload = vi.fn()
    const mounted = renderRoot(createElement(TextEditor, viewerProps({ onReload })))
    try {
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      const text = mounted.container.textContent ?? ''
      expect(text).toContain('changed on disk since it was loaded')
      const reload = Array.from(mounted.container.querySelectorAll('button'))
        .find(button => button.textContent === 'Reload from disk')
      expect(reload).toBeDefined()
      click(reload!)
      expect(onReload).toHaveBeenCalledTimes(1)
    } finally {
      mounted.unmount()
    }
  })

  it('does not show the conflict banner for an ordinary save failure', async () => {
    fsWrite.mockRejectedValue(new SidebarApiError('fs-error', 'disk full'))
    const mounted = renderRoot(createElement(TextEditor, viewerProps()))
    try {
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      expect(mounted.container.textContent ?? '').not.toContain('changed on disk')
    } finally {
      mounted.unmount()
    }
  })

  it('keeps changes typed while a save was in flight', async () => {
    let resolve!: (value: { ok: true; version: string }) => void
    fsWrite.mockReturnValueOnce(new Promise(done => { resolve = done }))
    fsWrite.mockResolvedValueOnce({ ok: true, version: 'next-version' })
    const mounted = renderRoot(createElement(TextEditor, viewerProps()))
    try {
      const node = mounted.container.querySelector<HTMLElement>('.cm-editor')!
      const view = EditorView.findFromDOM(node)!
      click(saveButton(mounted.container))
      act(() => { view.dispatch({ changes: { from: view.state.doc.length, insert: '\n// new draft' } }) })
      await act(async () => { resolve({ ok: true, version: 'saved-version' }) })
      expect(mounted.container.querySelector('[title="Unsaved"], [title="未保存"]')).not.toBeNull()
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      expect(fsWrite.mock.calls[1]?.slice(2)).toEqual([expect.stringContaining('// new draft'), 'saved-version'])
    } finally {
      mounted.unmount()
    }
  })

  it('does not risk a blind save when loading from an older host', () => {
    const mounted = renderRoot(createElement(TextEditor, viewerProps({ version: undefined })))
    try {
      click(saveButton(mounted.container))
      expect(fsWrite).not.toHaveBeenCalled()
    } finally {
      mounted.unmount()
    }
  })

  it('adopts the baseline the host reports after a successful save', async () => {
    fsWrite.mockResolvedValue({ ok: true, version: 'saved-version' })
    const mounted = renderRoot(createElement(TextEditor, viewerProps()))
    try {
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      click(saveButton(mounted.container))
      await act(async () => { await Promise.resolve() })
      expect(fsWrite).toHaveBeenCalledTimes(2)
      expect(fsWrite.mock.calls[0]![3]).toBe('loaded-version')
      expect(fsWrite.mock.calls[1]![3]).toBe('saved-version')
    } finally {
      mounted.unmount()
    }
  })
})
