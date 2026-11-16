/** Read-only navigation resolves external files, directories and home without changing write policy. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply } from '../src/index.ts'
import type { SidebarWebRoute } from '../src/context-types.ts'
import { removeTree } from './temp-tree.ts'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) removeTree(root) })
function mount(cwd: string) {
  const routes: SidebarWebRoute[] = []
  apply({
    connection: { requestRejection: () => undefined },
    webServer: { register: (route: SidebarWebRoute) => { routes.push(route); return () => {} }, registerUpgrade: () => () => {} },
    sessions: { get: () => ({ header: { cwd } }) },
    tools: { register: () => () => {} }, effect: (fn: () => unknown) => { fn() },
    inject: () => () => {}, on: () => () => {}, get: () => undefined,
  } as never, {})
  return routes.find(route => route.path === '/sidebar/api')!
}
async function call(route: SidebarWebRoute, method: string, fields: object) {
  const body = Buffer.from(JSON.stringify({ sessionId: 's', ...fields }))
  const out = { status: 200, body: '' }
  await route.handler({ method: 'POST', url: `/sidebar/api/${method}`, headers: { host: '127.0.0.1:3091' }, [Symbol.asyncIterator]: async function* () { yield body } } as never,
    { writeHead: (status: number) => { out.status = status }, end: (chunk: unknown) => { out.body += String(chunk ?? '') } } as never)
  return JSON.parse(out.body)
}
describe('navigation routes', () => {
  it('inspects absolute external files and directories and expands ~', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-files-nav-')); roots.push(root)
    const cwd = join(root, 'project'); const outside = join(root, 'outside'); mkdirSync(cwd); mkdirSync(outside)
    const file = join(outside, 'note.md'); writeFileSync(file, '# note')
    const route = mount(cwd)
    expect(await call(route, 'fs.inspect', { path: outside })).toMatchObject({ ok: true, value: { path: outside, isDir: true, parent: root } })
    expect(await call(route, 'fs.inspect', { path: file })).toMatchObject({ ok: true, value: { path: file, isDir: false, parent: outside } })
    expect(await call(route, 'fs.inspect', { path: '~' })).toMatchObject({ ok: true, value: { path: homedir(), isDir: true, parent: dirname(homedir()) } })
    expect(await call(route, 'fs.search', { root: outside, query: 'note' })).toMatchObject({ ok: true, value: { matches: ['note.md'] } })
    expect(await call(route, 'fs.inspect', { path: join(root, 'missing') })).toMatchObject({ ok: false })
  })
})
