/** V1 directory reads, durable revision binding and on-demand pagination without model calls. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import SessionStore, { SessionId, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, type SessionHeader } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionListIndex } from '../src/list-index.ts'
import { createSessionTestRemote, installSessionReadTestServices } from './test-remote.ts'
import { sessionDir, toHeaderLine, eventLines } from '../../../session/session-persistence-jsonl/src/format.ts'
import { SessionPersistenceRevision, type SessionHandle } from '@deepseek-ai/dsh-session-persistence'
const contexts: Context[] = []
afterEach(async () => { vi.useRealTimers(); await Promise.all(contexts.splice(0).reverse().map(ctx => ctx.fiber.dispose())) })
const config = { recentWindowMs: 172800000, refreshMs: 60000, rebuildDelayMs: 1, writeDelayMs: 1 }
const header = (id: string, cwd: string, at = 1): SessionHeader =>
  ({ id: SessionId(id), version: SESSION_FORMAT_VERSION, createdAt: at, isSeeded: false, cwd })
async function base() {
  const ctx = new Context(); contexts.push(ctx)
  await ctx.plugin(SessionStore); await ctx.plugin(AgentRegistry); await ctx.plugin(SessionProjections)
  await installSessionReadTestServices(ctx)
  return ctx
}
async function persisted(root: string) {
  const ctx = await base()
  await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(Storage); await ctx.plugin(StorageJson, { root: join(root, 'index') }); await ctx.plugin(StorageDomain, { backend: 'json' })
  return ctx
}

describe('V1 session list directory', () => {
  it('recent never enumerates or observes old logs, includes old pending/current roots, and separates child topology', async () => {
    const ctx = await base(), list = new SessionListIndex(ctx, { ...config, rebuildDelayMs: 100000, writeDelayMs: 100000 }, () => {})
    const enumerate = vi.spyOn(ctx.sessionQuery, 'listSessions'), observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const old = Date.now() - 864000000
    for (let i = 0; i < 1000; i++) ctx.sessions.create(SessionId(`old-${i}`), { meta: { cwd: '/fixtures', createdAt: old + i } })
    const current = ctx.sessions.create(SessionId('opened-history'), { meta: { cwd: '/fixtures', createdAt: old } })
    const pending = ctx.sessions.create(SessionId('old-pending'), { meta: { cwd: '/fixtures', createdAt: old } })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(old)
    pending.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [createUserMessage({ content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' } })] })
    vi.useRealTimers()
    ctx.sessions.create(SessionId('recent-main'), { meta: { cwd: '/fixtures' } })
    ctx.sessions.create(SessionId('child-only-topology'), { meta: { cwd: '/fixtures', origin: 'subagent', parentSession: SessionId('recent-main') } })
    const response = await list.page({ mode: 'recent', currentSessionIds: [current.id] }, () => true)
    expect(response.rows.map(row => row.header.id).sort()).toEqual(['old-pending','opened-history','recent-main'])
    expect(response.historyCount).toBe(1000)
    expect(enumerate).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled()
    const denied = await list.page({ mode: 'recent', currentSessionIds: [current.id] }, id => id !== pending.id)
    expect(denied.rows.some(row => row.header.id === pending.id)).toBe(false)
  })
  it('legacy empty requests retain the full baseline directory while recent is explicit', async () => {
    const ctx = await base(), old = Date.now() - 864000000
    const root = ctx.sessions.create(SessionId('legacy-root'), { meta: { cwd: '/fixtures', createdAt: old } })
    ctx.sessions.create(SessionId('legacy-child'), { meta: { cwd: '/fixtures', createdAt: old, origin: 'subagent', parentSession: root.id } })
    const remote = await createSessionTestRemote(ctx, { cwd: '/fixtures', listIndex: true, defaultModelSelection: () => ({ provider: 'unused', model: 'unused' }) })
    const legacy = await remote.list({})
    expect(legacy.ok && legacy.value.items.map(row => row.sessionId).sort()).toEqual(['legacy-child','legacy-root'])
    expect(legacy.ok && Object.keys(legacy.value)).toEqual(['items'])
    const enumerate = vi.spyOn(ctx.sessionQuery, 'listSessions'), observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const recent = await remote.list({ mode: 'recent' })
    expect(recent.ok && recent.value.items).toEqual([])
    expect(enumerate).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled()
  })

  it('history uses stable descending (activity,id) cursors, bounded pages and explicit current inclusion', async () => {
    const ctx = await base(), index = new SessionListIndex(ctx, { ...config, rebuildDelayMs: 100000, writeDelayMs: 100000 }, () => {})
    const at = Date.now() - 864000000
    for (let i = 0; i < 123; i++) ctx.sessions.create(SessionId(`h-${String(i).padStart(3, '0')}`), { meta: { createdAt: at + Math.floor(i / 2), cwd: '/fixtures' } })
    const all: string[] = []; let cursor: string | undefined
    do {
      const page = await index.page({ mode: 'history', limit: 50, ...(cursor ? { cursor } : {}) }, () => true)
      expect(page.rows.length).toBeLessThanOrEqual(50)
      all.push(...page.rows.map(row => row.header.id)); cursor = page.nextCursor
    } while (cursor)
    expect(all).toHaveLength(123); expect(new Set(all).size).toBe(123)
    expect(all.slice(0, 3)).toEqual(['h-122','h-120','h-121'])
    const direct = await index.page({ mode: 'recent', currentSessionIds: [SessionId('h-000')] }, () => true)
    expect(direct.rows.map(row => row.header.id)).toEqual(['h-000'])
    await expect(index.page({ mode: 'history', cursor: 'broken' }, () => true)).rejects.toThrow()
  })
  it('uses the same binary id order across tied history cursor boundaries', async () => {
    const ctx = await base(), index = new SessionListIndex(ctx, { ...config, rebuildDelayMs: 100000, writeDelayMs: 100000 }, () => {})
    const ids = ['a','A','b','B','x_','x-'], at = Date.now() - 864000000
    for (const id of ids) ctx.sessions.create(SessionId(id), { meta: { cwd: '/fixtures', createdAt: at } })
    const seen: string[] = []; let cursor: string | undefined
    do { const page = await index.page({ mode: 'history', limit: 2, ...(cursor ? { cursor } : {}) }, () => true); seen.push(...page.rows.map(row => row.header.id)); cursor = page.nextCursor } while (cursor)
    expect(seen).toEqual([...ids].sort())
  })

  it('list-window-keeps-current-and-active', async () => {
    const ctx = await base(), index = new SessionListIndex(ctx, config, () => {})
    const now = Date.now(), old = now - 864000000
    for (let i = 0; i < 5; i++) ctx.sessions.create(SessionId(`recent-${i}`), { meta: { createdAt: now - i, cwd: '/fixtures' } })
    const current = ctx.sessions.create(SessionId('opened-history'), { meta: { createdAt: old, cwd: '/fixtures' } })
    const active = ctx.sessions.create(SessionId('active-history'), { meta: { createdAt: old, cwd: '/fixtures' } })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(old)
    active.append('turn/start', { turn: 1 })
    vi.useRealTimers()
    const request = { mode: 'recent', limit: 1, currentSessionIds: [current.id] } as const
    const first = await index.page(request, () => true)
    expect(first.rows.map(row => row.header.id)).toEqual([active.id, current.id, 'recent-0'])
    expect(first.nextCursor).toBeDefined()
    const second = await index.page({ ...request, cursor: first.nextCursor! }, () => true)
    expect(second.rows.map(row => row.header.id)).toEqual(['recent-1'])
    const all = await index.page({ mode: 'all', limit: 1 }, () => true)
    expect(all.rows.map(row => row.header.id)).toEqual([active.id])
    expect(all.nextCursor).toBeDefined()
  })

  it('keeps the history membership and ordering across activity changes and backfill', async () => {
    const ctx = await base(), index = new SessionListIndex(ctx, config, () => {})
    const old = Date.now() - 864000000
    for (const id of ['a', 'b', 'c']) ctx.sessions.create(SessionId(id), { meta: { createdAt: old, cwd: '/fixtures' } })
    const first = await index.page({ mode: 'history', limit: 1 }, () => true)
    expect(first.rows.map(row => row.header.id)).toEqual(['a'])
    ctx.sessions.get(SessionId('b'))!.append('turn/start', { turn: 1 })
    ctx.sessions.create(SessionId('a-new'), { meta: { createdAt: old, cwd: '/fixtures' } })
    const request = { mode: 'history', limit: 2, cursor: first.nextCursor! } as const
    const next = await index.page(request, () => true)
    expect(next.rows.map(row => row.header.id)).toEqual(['b', 'c'])
    expect(next.historyCount).toBe(3)
    expect(next.nextCursor).toBeUndefined()
    await expect(index.page(request, id => id !== 'b')).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('point-includes an unindexed V3 current session without root encoding or corpus scans', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-list-v3-hint-')), cwd = join(root, 'workspace'), id = SessionId('unindexed-v3')
    const meta = header(id, cwd), directory = sessionDir(join(root, 'sessions'), cwd, id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.v3.jsonl'), JSON.stringify({ ...toHeaderLine(meta, SessionLogOffset(0)), version: 3 }) + '\n')
    const ctx = await persisted(root)
    const scan = vi.spyOn(ctx.sessionPersistence, 'list')
    const open = vi.spyOn(ctx.sessionPersistence, 'open')
    const index = new SessionListIndex(ctx, config, () => {})
    const page = await index.page({ mode: 'recent', currentSessionIds: [id] }, () => true)
    expect(page.rows.map(row => row.header.id)).toEqual([id])
    expect(page.rows[0]?.known).toBe(false)
    expect(scan).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('revalidates revision-bound index rows and repairs externally appended and duplicate records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-list-index-')), cwd = join(root, 'workspace'), id = SessionId('durable-history')
    const first = await persisted(root), meta = header(id, cwd)
    const writer = await first.sessionPersistence.create(meta)
    await writer.flush(); await writer.close()
    const firstIndex = new SessionListIndex(first, config, () => {})
    await firstIndex.reconcile()
    await vi.waitFor(async () => { expect((await firstIndex.page({ mode: 'history' }, () => true)).rows[0]?.known).toBe(true) })
    await firstIndex.flush(); await first.fiber.dispose()
    const second = await persisted(root), secondIndex = new SessionListIndex(second, config, () => {})
    const enumerate = vi.spyOn(second.sessionPersistence, 'list'), observe = vi.spyOn(second.sessionQuery, 'observeSession'), opens = vi.spyOn(second.sessionPersistence, 'open')
    await secondIndex.reconcile()
    const page = await secondIndex.page({ mode: 'history' }, () => true)
    expect(page.rows[0]?.header.id).toBe(id); expect(page.rows[0]?.known).toBe(true)
    expect(enumerate).toHaveBeenCalledOnce(); expect(observe).not.toHaveBeenCalled(); expect(opens).not.toHaveBeenCalled()
    secondIndex.start()
    // Install the external watcher and finish its initial inventory before the foreign mutation.
    await secondIndex.reconcile()
    const foreign = new Context(); contexts.push(foreign); await foreign.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    const foreignWriter = await foreign.sessionPersistence.open(id, 'write')
    await foreignWriter.append([{ type: 'turn/start', seq: SessionSeq(0), time: Date.now(), data: { turn: 1 } }, { type: 'turn/end', seq: SessionSeq(1), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } }])
    await foreignWriter.flush(); await foreignWriter.close()
    await secondIndex.reconcile()
    await vi.waitFor(async () => { expect((await secondIndex.page({ mode: 'recent' }, () => true)).rows.some(row => row.header.id === id)).toBe(true) })
    expect(opens).toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled()
    const other = { ...meta, cwd: join(root, 'other-workspace') }, directory = sessionDir(join(root, 'sessions'), other.cwd, id)
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'session.v4.jsonl'), JSON.stringify(toHeaderLine(other, SessionLogOffset(0))) + '\n' + eventLines([]))
    await vi.waitFor(async () => { await expect(secondIndex.reconcile()).rejects.toThrow(/duplicate/) })
  })

  it('retries a current-format row with backoff after transient read failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-list-index-current-retry-'))
    const ctx = await persisted(root)
    onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
    const persistence = ctx.sessionPersistence
    const meta = header('current-retry', '/fixtures')
    const created = await persistence.create(meta)
    await created.flush()
    await created.close()
    const close = async () => {}
    const handle: SessionHandle = {
      id: meta.id, header: meta, inheritedEventCount: SessionLogOffset(0), access: 'read',
      read: async () => ({ events: [], eventState: 'detached' }),
      append: async () => { throw new Error('read-only') },
      flush: async () => { throw new Error('read-only') },
      close, [Symbol.asyncDispose]: close,
    }
    const snapshot = { header: meta, revision: SessionPersistenceRevision('current'), formatStatus: 'current' as const }
    vi.spyOn(persistence, 'list').mockResolvedValue([snapshot])
    vi.spyOn(persistence, 'stat').mockResolvedValue(snapshot)
    const open = vi.spyOn(persistence, 'open').mockResolvedValue(handle)
      .mockRejectedValueOnce(new Error('read busy')).mockRejectedValueOnce(new Error('read busy again'))
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const index = new SessionListIndex(ctx, config, () => {})
    await index.reconcile()
    await vi.advanceTimersByTimeAsync(1)
    expect(open).toHaveBeenCalledTimes(1)
    expect((await index.page({ mode: 'history' }, () => true)).indexState).toBe('indexing')
    await vi.advanceTimersByTimeAsync(999)
    expect(open).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(open).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(open).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect((await index.page({ mode: 'history' }, () => true)).indexState).toBe('ready')
    expect(open).toHaveBeenCalledTimes(3)
  })

  it('retries contended historical rows only on reconciliation and honors their retry delay', async () => {
    const ctx = await base()
    const root = await mkdtemp(join(tmpdir(), 'dsh-list-index-retry-'))
    onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
    await ctx.plugin(Jsonl, { root, compression: 'none' })
    const persistence = ctx.sessionPersistence
    const id = SessionId('historical')
    let revision = 0, contended = true
    const snapshot = () => ({
      header: header(id, '/fixtures'), revision: SessionPersistenceRevision(String(revision)), formatStatus: 'migration-required' as const,
    })
    const close = async () => {}
    const handle: SessionHandle = {
      id, header: snapshot().header, inheritedEventCount: SessionLogOffset(0), access: 'read',
      read: async () => { if (contended) revision++; return { events: [], eventState: 'detached' } },
      append: async () => { throw new Error('read-only') },
      flush: async () => { throw new Error('read-only') },
      close, [Symbol.asyncDispose]: close,
    }
    vi.spyOn(persistence, 'list').mockImplementation(async () => [snapshot()])
    vi.spyOn(persistence, 'stat').mockImplementation(async requested => requested === id ? snapshot() : undefined)
    const open = vi.spyOn(persistence, 'open').mockResolvedValue(handle)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const index = new SessionListIndex(ctx, config, () => {})
    await index.reconcile()
    await vi.advanceTimersByTimeAsync(1)
    expect(open).toHaveBeenCalledTimes(1)

    expect((await index.page({ mode: 'all' }, () => true)).indexState).toBe('error')
    await vi.advanceTimersByTimeAsync(1100)
    expect(open).toHaveBeenCalledTimes(1)
    await index.reconcile()
    await vi.advanceTimersByTimeAsync(1)
    expect(open).toHaveBeenCalledTimes(2)

    contended = false
    await index.reconcile()
    await vi.advanceTimersByTimeAsync(1999)
    expect(open).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(open).toHaveBeenCalledTimes(3)
    expect((await index.page({ mode: 'history' }, () => true)).rows.find(row => row.header.id === id)?.known).toBe(true)
    expect((await index.page({ mode: 'all' }, () => true)).indexState).toBe('ready')
    revision++
    await vi.advanceTimersByTimeAsync(3000)
    expect(open).toHaveBeenCalledTimes(3)
  })
})
