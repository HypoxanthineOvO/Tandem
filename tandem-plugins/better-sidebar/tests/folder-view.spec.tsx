/** Folder navigation, existing preview hand-off and friendly listing states. */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { FolderView, folderBreadcrumbs, folderTrail, visibleSegments } from '../src/client/FolderView.tsx'
import { api } from '../src/client/api.ts'
import { setupReactAct } from './test-utils.ts'
setupReactAct()
vi.mock('../src/client/api.ts', () => ({ api: { fsTree: vi.fn(), fsInspect: vi.fn(), gitStatus: async () => ({ isRepo: false, entries: [] }) } }))
afterEach(() => vi.resetAllMocks())
async function mount() {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  const onDirectory = vi.fn(), onFile = vi.fn(), onReveal = vi.fn()
  await act(async () => { root.render(createElement(FolderView, { path: '/work/src', scope: { sessionId: 's' }, exclude: ['**/node_modules'], onDirectory, onFile, onReveal })) })
  return { host, onDirectory, onFile, onReveal, close: () => { act(() => root.unmount()); host.remove() } }
}
describe('folder browser', () => {
  it('builds root-safe POSIX, drive and UNC breadcrumbs', () => {
    expect(folderBreadcrumbs('/work/src')).toEqual(['/', '/work', '/work/src'])
    expect(folderBreadcrumbs('C:/src')).toEqual(['C:/', 'C:/src'])
    expect(folderBreadcrumbs('//server/share/src')).toEqual(['//server/share', '//server/share/src'])
  })
  it('navigates breadcrumbs, parent, child folder and hands a file to preview', async () => {
    vi.mocked(api.fsTree).mockResolvedValue({ path: '/work/src', truncated: false, entries: [
      { path: '/work/src/a.ts', name: 'a.ts', isDir: false, hidden: false, isSymlink: false, broken: false },
      { path: '/work/src/sub', name: 'sub', isDir: true, hidden: false, isSymlink: false, broken: false },
    ] })
    const view = await mount()
    try {
      const click = (text: string) => act(() => { Array.from(view.host.querySelectorAll('button')).find(button => button.textContent === text)!.click() })
      expect(api.fsTree).toHaveBeenCalledWith({ sessionId: 's' }, '/work/src', ['**/node_modules'], expect.any(AbortSignal))
      expect(Array.from(view.host.querySelectorAll('button')).slice(-2).map(button => button.textContent)).toEqual(['sub', 'a.ts'])
      click('work'); expect(view.onDirectory).toHaveBeenLastCalledWith('/work')
      act(() => { view.host.querySelector<HTMLButtonElement>('button[aria-label="Go up one level"]')!.click() }); expect(view.onDirectory).toHaveBeenLastCalledWith('/work')
      click('sub'); expect(view.onDirectory).toHaveBeenLastCalledWith('/work/src/sub')
      click('a.ts'); expect(view.onFile).toHaveBeenCalledWith('/work/src/a.ts')
      act(() => { view.host.querySelector<HTMLButtonElement>('button[aria-label="Reveal in file tree"]')!.click() }); expect(view.onReveal).toHaveBeenCalled()
    } finally { view.close() }
  })
  it.each([
    ['ENOENT raw server detail', 'This path no longer exists.'],
    ['EACCES raw server detail', 'You do not have permission'],
    ['unknown raw server detail', 'Cannot open this path.'],
  ])('renders a friendly state for %s', async (error, expected) => {
    vi.mocked(api.fsTree).mockRejectedValue(new Error(error))
    const view = await mount()
    try { expect(view.host.textContent).toContain(expected); expect(view.host.textContent).not.toContain('raw server detail') } finally { view.close() }
  })
  it('retries a failed listing and refreshes via the current breadcrumb', async () => {
    vi.mocked(api.fsTree).mockRejectedValueOnce(new Error('EACCES'))
      .mockResolvedValue({ path: '/work/src', entries: [], truncated: false })
    const view = await mount()
    try {
      expect(view.host.querySelector('[role="alert"]')).not.toBeNull()
      await act(async () => { view.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click() })
      expect(view.host.querySelector('[role="alert"]')).toBeNull()
      expect(view.host.textContent).toContain('This folder is empty')
      await act(async () => { view.host.querySelector<HTMLButtonElement>('button[aria-current="location"]')!.click() })
      expect(api.fsTree).toHaveBeenCalledTimes(3)
    } finally { view.close() }
  })
  it('preserves hidden and broken symlink presentation from the tree', async () => {
    vi.mocked(api.fsTree).mockResolvedValue({ path: '/work/src', truncated: false, entries: [
      { path: '/work/src/.link', name: '.link', isDir: false, hidden: true, isSymlink: true, broken: true },
    ] })
    const view = await mount()
    try {
      const row = view.host.querySelector<HTMLButtonElement>('button[title*=".link"]')!
      expect(row.className).toContain('explorerHidden')
      expect(row.className).toContain('explorerBroken')
      expect(row.title).toContain('Broken symlink')
      expect(row.querySelector('[class*="explorerSymlink"]')).not.toBeNull()
    } finally { view.close() }
  })
  it('anchors the path bar at the workspace root, home or filesystem root', () => {
    expect(folderTrail('/home/u/ws/demo/sub', '/home/u/ws').map(s => [s.label, s.kind])).toEqual([['ws', 'workspace'], ['demo', 'dir'], ['sub', 'dir']])
    expect(folderTrail('/home/u/other', '/home/u/ws').map(s => s.label)).toEqual(['~', 'other'])
    expect(folderTrail('/srv/data', '/home/u/ws').map(s => s.label)).toEqual(['/', 'srv', 'data'])
    expect(folderTrail('C:/Users/me/proj/a', 'C:/Users/me/proj').map(s => s.path)).toEqual(['C:/Users/me/proj', 'C:/Users/me/proj/a'])
  })
  it('collapses middle segments behind the ellipsis when the bar is narrow', () => {
    expect(visibleSegments([40, 50, 50, 50], 400, 20)).toEqual({ head: [0, 1, 2, 3], hidden: [], tail: [] })
    expect(visibleSegments([40, 50, 50, 50, 60], 160, 20)).toEqual({ head: [0], hidden: [1, 2, 3], tail: [4] })
    expect(visibleSegments([40, 50, 50, 50, 60], 175, 20)).toEqual({ head: [0], hidden: [1, 2], tail: [3, 4] })
    expect(visibleSegments([40, 50, 50, 50, 60], 225, 20)).toEqual({ head: [0], hidden: [1], tail: [2, 3, 4] })
  })
  it('edits the path in place: Enter inspects and navigates, Escape cancels, errors stay friendly', async () => {
    vi.mocked(api.fsTree).mockResolvedValue({ path: '/work/src', entries: [], truncated: false })
    const view = await mount()
    try {
      const openEditor = () => act(() => { view.host.querySelector<HTMLButtonElement>('button[aria-label="Edit path"]')!.click() })
      const input = () => view.host.querySelector<HTMLInputElement>('input')
      const type = (value: string) => act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(input()!, value)
        input()!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const key = (k: string) => act(() => { input()!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })) })
      openEditor()
      expect(input()!.value).toBe('/work/src')
      key('Escape')
      expect(input()).toBeNull()
      vi.mocked(api.fsInspect).mockResolvedValueOnce({ path: '/work/lib', isDir: true, parent: '/work' })
      openEditor(); type('../lib')
      await act(async () => { key('Enter') })
      expect(api.fsInspect).toHaveBeenLastCalledWith({ sessionId: 's' }, '/work/src/../lib')
      expect(view.onDirectory).toHaveBeenLastCalledWith('/work/lib')
      expect(input()).toBeNull()
      vi.mocked(api.fsInspect).mockResolvedValueOnce({ path: '/work/src/a.ts', isDir: false, parent: '/work/src' })
      openEditor(); type('a.ts')
      await act(async () => { key('Enter') })
      expect(view.onFile).toHaveBeenLastCalledWith('/work/src/a.ts')
      vi.mocked(api.fsInspect).mockRejectedValueOnce(new Error('ENOENT raw server detail'))
      openEditor(); type('/nope')
      await act(async () => { key('Enter') })
      expect(input()).not.toBeNull()
      expect(view.host.textContent).toContain('This path no longer exists.')
      expect(view.host.textContent).not.toContain('raw server detail')
    } finally { view.close() }
  })
  it('lists folders first with a count footer', async () => {
    vi.mocked(api.fsTree).mockResolvedValue({ path: '/work/src', truncated: false, entries: [
      { path: '/work/src/b.ts', name: 'b.ts', isDir: false, hidden: false, isSymlink: false, broken: false },
      { path: '/work/src/z', name: 'z', isDir: true, hidden: false, isSymlink: false, broken: false },
      { path: '/work/src/a.ts', name: 'a.ts', isDir: false, hidden: false, isSymlink: false, broken: false },
    ] })
    const view = await mount()
    try {
      expect(Array.from(view.host.querySelectorAll('button[class*="folderRow"]')).map(row => row.textContent)).toEqual(['z', 'a.ts', 'b.ts'])
      expect(view.host.textContent).toContain('Folders 1 · Files 2')
    } finally { view.close() }
  })
  it('shows an empty directory', async () => {
    vi.mocked(api.fsTree).mockResolvedValue({ path: '/work/src', entries: [], truncated: false })
    const view = await mount()
    try { expect(view.host.textContent).toContain('This folder is empty') } finally { view.close() }
  })
})
