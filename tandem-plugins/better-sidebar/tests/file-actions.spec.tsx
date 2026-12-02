/** Downloads in plugin chrome and host extension slots preserve host viewers. */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { FileDownloadButton, registerFileActions } from '../src/client/file-actions.tsx'
import { setupReactAct } from './test-utils.ts'
setupReactAct()
const url = vi.hoisted(() => vi.fn((_scope: unknown, path: string) => `/sidebar/file?download=1&path=${encodeURIComponent(path)}`))
vi.mock('../src/client/api.ts', () => ({ downloadUrl: url, api: { fsInspect: async () => ({ path: '/outside/a.md', parent: '/outside', isDir: false }) } }))
let saved: string[] = []
beforeEach(() => {
  saved = []; url.mockClear()
  Object.defineProperty(navigator, 'language', { value: 'en-US', configurable: true })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.href) })
})
afterEach(() => vi.restoreAllMocks())
function mount<P extends object>(Component: ComponentType<P>, props: P) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(createElement(Component, props)))
  return { container, close: () => { act(() => root.unmount()); container.remove() } }
}
describe('file download actions', () => {
  it.each(['a.md', 'image.png', 'manual.pdf', 'view.html', 'code.ts', 'data.bin'])('downloads %s from the editor toolbar, including external files', name => {
    const view = mount(FileDownloadButton, { scope: { sessionId: 's' }, path: `/outside/${name}` })
    act(() => view.container.querySelector('button')!.click())
    expect(url).toHaveBeenLastCalledWith({ sessionId: 's' }, `/outside/${name}`)
    expect(saved[0]).toContain('download=1'); expect(view.container.querySelector('button')?.title).toBe('Download')
    view.close()
  })
  it('adds native document toolbar and menu contributions, using the clicked file session', async () => {
    const register = vi.fn((_options: object, _component: Parameters<typeof createElement>[0]) => () => {})
    const slots = { inject: (_name: string, fn: () => unknown) => fn(), register }
    const openTab = vi.fn()
    registerFileActions({ slots } as never, { openTab } as never, { get: () => undefined } as never)
    expect(register.mock.calls.map(call => (call[0] as { name: string }).name)).toEqual(['sidebar.right.tab.document.actions', 'sidebar.right.tab.menu.item'])
    const toolbar = mount(register.mock.calls[0]![1] as never, { sessionId: 'seat', absolutePath: '/outside/image.png' })
    act(() => toolbar.container.querySelector('button')!.click()); expect(saved).toHaveLength(1); toolbar.close()
    const dismiss = vi.fn()
    const menu = mount(register.mock.calls[1]![1] as never, { sessionId: 'seat', tab: { id: 'tab1', contentId: 'dsh-resource://file/session/content//outside/a.md' }, dismiss })
    act(() => menu.container.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click())
    expect(dismiss).toHaveBeenCalledOnce(); expect(url).toHaveBeenLastCalledWith({ sessionId: 'content' }, '/outside/a.md')
    await act(async () => menu.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!.click())
    expect(openTab).toHaveBeenCalledWith({ type: 'editor', meta: { treeRoot: '/outside' } }, { sessionId: 'content' }); menu.close()
  })
})
