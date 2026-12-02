/** Explorer path navigation, bounded history, and stale-request behavior. */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { TreePanel } from '../src/client/TreePanel.tsx'
import { parentDirectory, recentDirectories, rememberDirectory } from '../src/client/file-navigation.ts'
import { setupReactAct } from './test-utils.ts'
setupReactAct()
const { inspect, listed, git, createFile, removeFile } = vi.hoisted(() => ({ inspect: vi.fn(), listed: vi.fn(), git: vi.fn(async () => ({ isRepo: false, entries: [] })), createFile: vi.fn(async (_scope: unknown, dir: string, name: string) => ({ path: `${dir}/${name}` })), removeFile: vi.fn(async (_scope: unknown, path: string) => ({ path })) }))
vi.mock('../src/client/api.ts', () => ({
  api: {
    fsInspect: inspect,
    fsTrees: async (_scope: unknown, paths: string[]) => { listed(paths); return { levels: paths.map(path => ({ path, entries: [{ name: 'a.md', path: `${path}/a.md`, isDir: false }], truncated: false })) } },
    gitStatus: git,
    fsCreateFile: createFile,
    fsRemove: removeFile,
  },
  downloadUrl: () => '/sidebar/file',
}))
let root: Root
let container: HTMLDivElement
const opened = vi.fn()
beforeEach(() => {
  localStorage.clear(); inspect.mockReset(); listed.mockClear(); git.mockClear(); createFile.mockClear(); removeFile.mockClear(); opened.mockClear()
  Object.defineProperty(navigator, 'language', { value: 'en-US', configurable: true })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  act(() => root.render(createElement(TreePanel, { sessionId: 's', cwd: '/project', expanded: [], revealed: [], onToggle: () => {}, onOpenFile: opened, onReferenceFile: () => {} })))
})
afterEach(() => { act(() => root.unmount()); container.remove() })
async function navigate(path: string) {
  const input = container.querySelector<HTMLInputElement>('[aria-label="Folder or file path"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, path)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
}
function button(label: string) { return container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)! }
function pathValue() { return container.querySelector<HTMLInputElement>('[aria-label="Folder or file path"]')!.value }

describe('directory navigation', () => {
  it('switches to an external directory, goes up to /, and returns to project', async () => {
    inspect.mockImplementation(async (_scope, path) => ({ path, parent: parentDirectory(path), isDir: true }))
    await navigate('/outside/roles')
    expect(pathValue()).toBe('/outside/roles'); expect(listed).toHaveBeenLastCalledWith(['/outside/roles'])
    await act(async () => button('Parent directory').click()); expect(pathValue()).toBe('/outside')
    await act(async () => button('Parent directory').click()); expect(pathValue()).toBe('/')
    expect(button('Parent directory').disabled).toBe(true)
    await act(async () => button('Back to project').click()); expect(pathValue()).toBe('/project')
  })
  it('re-lists a cached directory after leaving and returning', async () => {
    inspect.mockImplementation(async (_scope, path) => ({ path, parent: parentDirectory(path), isDir: true }))
    await navigate('/outside')
    const before = listed.mock.calls.filter(([paths]) => paths.includes('/outside')).length
    await navigate('/elsewhere'); await navigate('/outside')
    expect(listed.mock.calls.filter(([paths]) => paths.includes('/outside'))).toHaveLength(before + 1)
  })
  it('shares one session Git poll across two panels and repeated root switches', async () => {
    const second = document.createElement('div'); document.body.append(second)
    const secondRoot = createRoot(second)
    await act(async () => secondRoot.render(createElement(TreePanel, { sessionId: 's', cwd: '/project', expanded: [], revealed: [], onToggle: () => {}, onOpenFile: () => {}, onReferenceFile: () => {} })))
    inspect.mockImplementation(async (_scope, path) => ({ path, parent: parentDirectory(path), isDir: true }))
    try {
      const count = git.mock.calls.length
      expect(count).toBe(1)
      for (const path of ['/project/sub', '/outside', '/project', '/elsewhere', '/project/sub']) await navigate(path)
      expect(git).toHaveBeenCalledTimes(count)
    } finally { act(() => secondRoot.unmount()); second.remove() }
  })
  it('expands home on the host, and opens files with their parent as the root', async () => {
    inspect.mockResolvedValueOnce({ path: '/home/me', parent: '/home', isDir: true })
    await navigate('~'); expect(inspect).toHaveBeenLastCalledWith({ sessionId: 's', cwd: '/project' }, '~'); expect(pathValue()).toBe('/home/me')
    inspect.mockResolvedValueOnce({ path: '/other/a.md', parent: '/other', isDir: false })
    await navigate('/other/a.md'); expect(opened).toHaveBeenCalledWith('/other/a.md', '/other'); expect(pathValue()).toBe('/other')
  })
  it('sends absolute external paths through the existing create and confirmed delete flows', async () => {
    inspect.mockResolvedValue({ path: '/outside', parent: '/', isDir: true })
    await navigate('/outside')
    const row = (name: string) => [...container.querySelectorAll<HTMLElement>('[class*="explorerRow"]')].find(el => el.querySelector('[class*="explorerName"]')?.textContent === name)!
    const menu = async (name: string, action: string) => {
      act(() => row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent === action)!.click())
    }
    await menu('outside', 'New file')
    const input = container.querySelector<HTMLInputElement>('input[class*="explorerRenameInput"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'new.md')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(createFile.mock.calls[0]?.slice(1)).toEqual(['/outside', 'new.md'])
    await menu('a.md', 'Delete')
    expect(removeFile).not.toHaveBeenCalled()
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(el => el.textContent === 'Delete')!
    await act(async () => confirm.click())
    expect(removeFile.mock.calls[0]?.[1]).toBe('/outside/a.md')
  })
  it('keeps the current root when a path fails and ignores a late navigation', async () => {
    inspect.mockRejectedValueOnce(new Error('permission denied'))
    await navigate('/denied'); expect(container.querySelector('[role="alert"]')?.textContent).toBe('permission denied')
    let settle!: (value: unknown) => void
    inspect.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    await navigate('/old')
    inspect.mockResolvedValueOnce({ path: '/new', parent: '/', isDir: true }); await navigate('/new')
    await act(async () => settle({ path: '/old', parent: '/', isDir: true })); expect(pathValue()).toBe('/new')
  })
})
describe('navigation helpers', () => {
  it('stops at POSIX, Windows drive and UNC roots', () => {
    expect(parentDirectory('/')).toBe('/'); expect(parentDirectory('/a')).toBe('/')
    expect(parentDirectory('C:/a')).toBe('C:/'); expect(parentDirectory('C:/')).toBe('C:/')
    expect(parentDirectory('\\\\server\\share\\a')).toBe('//server/share'); expect(parentDirectory('//server/share')).toBe('//server/share')
  })
  it('persists five most-recent distinct directories', () => {
    for (let index = 0; index < 8; index++) rememberDirectory(`/dir${index}`)
    rememberDirectory('/dir5')
    expect(recentDirectories()).toEqual(['/dir5', '/dir7', '/dir6', '/dir4', '/dir3'])
  })
})
