import { symbols } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTreeCatalogCache } from '../src/tree-catalog-cache.ts'
import { buildSubagentLiveApi } from '../src/subagent-live-route.ts'
import { buildWorkflowsApi } from '../src/workflow-routes.ts'
import type { Context, SidebarSessionEvent } from '../src/context-types.ts'

afterEach(() => vi.useRealTimers())
function fixture() {
  let handler: ((session: unknown, event: SidebarSessionEvent) => void) | undefined
  let options: unknown
  const live = new Set<string>()
  const session = { header: {}, snapshotEvents: () => [] }
  const ctx = { sessions: { get: (id: string) => live.has(id) ? session : undefined }, get: () => undefined,
    on: (_name: string, callback: typeof handler, opts: unknown) => { handler = callback; options = opts; return () => { handler = undefined } },
    effect: (setup: () => () => void) => setup() } as unknown as Context
  const emit = (id: string, data: Record<string, unknown>) => handler?.({ id }, { type: 'subagent/catalog', seq: 0, time: 0, data })
  return { ctx, live, emit, options: () => options }
}
const row = (id: string, activity: 'running' | 'inactive' = 'inactive') => ({ kind: 'child' as const, id, parentId: 'root', depth: 1, mode: 'one-shot' as const, activity, hasChildren: false })

describe('shared descendant catalog cache', () => {
  it('reuses topology across traceable wrappers and reloads for a replacement provider', async () => {
    const cache = createTreeCatalogCache(fixture().ctx)
    const service = { listDescendants: vi.fn(), listChildren: vi.fn(async () => []) }
    const wrap = () => new Proxy(service, {
      get: (target, key) => key === symbols.original ? target : Reflect.get(target, key),
    })
    await cache.inspect('root', wrap())
    await cache.inspect('root', wrap())
    expect(service.listChildren).toHaveBeenCalledTimes(1)
    await cache.inspect('root', { ...service })
    expect(service.listChildren).toHaveBeenCalledTimes(2)
  })
  it('merges overlapping callers and patches committed child events without another full scan', async () => {
    const f = fixture(); let release!: (rows: ReturnType<typeof row>[]) => void
    const service = { listDescendants: vi.fn(() => new Promise<ReturnType<typeof row>[]>(resolve => { release = resolve })) }
    const cache = createTreeCatalogCache(f.ctx)
    const one = cache.read('root', service), two = cache.read('root', service)
    await vi.waitFor(() => expect(service.listDescendants).toHaveBeenCalledTimes(1))
    release([row('a')]); expect(await one).toHaveLength(1); expect(await two).toHaveLength(1)
    expect(f.options()).toEqual({ global: true })
    f.live.add('a'); f.emit('root', { childId: 'b', mode: 'continuable', label: 'B' })
    const result = await cache.read('root', service)
    expect(result.map(v => v.id)).toEqual(['a', 'b']); expect(result[0]).toMatchObject({ activity: 'inactive' })
    expect(service.listDescendants).toHaveBeenCalledTimes(1)
  })
  it('marks an event during the initial scan dirty and retries; external and unknown are revalidated', async () => {
    const f = fixture(); let release!: (rows: ReturnType<typeof row>[]) => void
    const service = { listDescendants: vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve })).mockResolvedValue([row('a'), row('b')]) }
    const cache = createTreeCatalogCache(f.ctx), pending = cache.read('root', service)
    await vi.waitFor(() => expect(service.listDescendants).toHaveBeenCalledTimes(1))
    f.emit('root', { childId: 'b', mode: 'external' }); release([row('a')]); await pending
    await cache.read('root', service)
    await vi.waitFor(() => expect(service.listDescendants).toHaveBeenCalledTimes(2))
    await vi.waitFor(async () => expect((await cache.read('root', service)).map(v => v.id)).toEqual(['a', 'b']))
    f.emit('root', { childId: 'c', mode: 'unknown' }); await cache.read('root', service)
    await vi.waitFor(() => expect(service.listDescendants).toHaveBeenCalledTimes(3))
  })
  it('labels cached topology stale, preserves its success time, and retries after the failure backoff', async () => {
    vi.useFakeTimers(); const f = fixture(), service = { listDescendants: vi.fn()
      .mockResolvedValueOnce([row('a')]).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue([row('b')]) }
    const cache = createTreeCatalogCache(f.ctx)
    const initial = await cache.inspect('root', service)
    expect(initial.catalog).toMatchObject({ status: 'ready', partial: [] })
    await vi.advanceTimersByTimeAsync(300_001)
    const validating = await cache.inspect('root', service)
    expect(validating.catalog).toMatchObject({ status: 'stale', lastSuccessAt: initial.catalog.lastSuccessAt })
    await vi.advanceTimersByTimeAsync(1)
    const failed = await cache.inspect('root', service)
    expect(failed.rows.map(item => item.id)).toEqual(['a'])
    expect(failed.catalog).toMatchObject({ status: 'stale', lastSuccessAt: initial.catalog.lastSuccessAt, lastError: 'catalog-unavailable' })
    await vi.advanceTimersByTimeAsync(failed.catalog.retryAt! - Date.now() - 1)
    await cache.inspect('root', service)
    expect(service.listDescendants).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await cache.inspect('root', service); await vi.advanceTimersByTimeAsync(1)
    const recovered = await cache.inspect('root', service)
    expect(service.listDescendants).toHaveBeenCalledTimes(3)
    expect(recovered.rows.map(item => item.id)).toEqual(['b'])
    expect(recovered.catalog).toMatchObject({ status: 'ready', partial: [] })
    expect(recovered.catalog.lastSuccessAt).toBeGreaterThan(initial.catalog.lastSuccessAt!)
    expect(recovered.catalog.lastError).toBeUndefined()
  })
  it('live and workflow routes share one scan and preserve root-only fallback', async () => {
    const f = fixture(), service = { listDescendants: vi.fn(async () => [row('a')]) }
    const ctx = { ...f.ctx, get: (name: string) => name === 'subagents' ? service : undefined } as Context
    const cache = createTreeCatalogCache(ctx), live = buildSubagentLiveApi(ctx, cache), workflows = buildWorkflowsApi(ctx, cache)
    await Promise.all([live.live({ rootSessionId: 'root' }), workflows.list({ rootSessionId: 'root' })])
    expect(service.listDescendants).toHaveBeenCalledTimes(1)
  })
  it('caps distinct queued roots even when the first scan cannot finish', async () => {
    const f = fixture(), service = { listDescendants: vi.fn(() => new Promise<ReturnType<typeof row>[]>(() => {})) }
    const cache = createTreeCatalogCache(f.ctx)
    for (let i = 0; i < 64; i++) void cache.read(`root${i}`, service)
    await expect(cache.read('overflow', service)).rejects.toThrow('capacity reached')
  })
})

describe('paced authoritative catalog walk', () => {
  it('uses live projections, paces cold nodes, preserves traversal, diagnostics and fair interleaving', async () => {
    vi.useFakeTimers()
    const liveSession = { header: {}, snapshotEvents: () => [] }, coldCalls: string[] = []
    const children: Record<string, Array<{ id: string; mode: string; label?: string }>> = {
      root: [{ id: 'live', mode: 'one-shot' }, { id: 'ext', mode: 'external' }, { id: 'unknown', mode: 'unknown' }, { id: 'bad', mode: 'one-shot' }],
      live: [{ id: 'leaf', mode: 'one-shot' }], leaf: [{ id: 'root', mode: 'one-shot' }],
      unknown: [{ id: 'after-unknown', mode: 'one-shot' }], 'after-unknown': [],
    }
    const sessions = { get: (id: string) => ['root', 'live'].includes(id) ? liveSession : undefined }
    const projections = { snapshot: (value: unknown) => ({ values: { subagentCatalog: value === liveSession ? children.root : undefined } }) }
    // Give each live session its own identity for projection lookup.
    const get = (id: string) => id === 'root' ? { ...liveSession, id } : id === 'live' ? { ...liveSession, id } : undefined
    const ctx = { sessions: { ...sessions, get }, get: (name: string) => name === 'sessionProjections' ? { snapshot: (session: { id: string }) => ({ values: { subagentCatalog: children[session.id] } }) } : undefined } as unknown as Context
    void projections
    const service = { listDescendants: vi.fn(), listChildren: vi.fn(async (id: string) => { coldCalls.push(id); if (id === 'bad') throw Object.assign(new Error('bad'), { code: 'SESSION_QUERY_CORRUPT_SESSION' }); return children[id] ?? [] }) }
    const cache = createTreeCatalogCache(ctx), first = cache.read('root', service)
    const second = cache.read('root2', service)
    await vi.advanceTimersByTimeAsync(1000)
    const rows = await first; await second
    expect(rows.map(item => item.id)).toEqual(['live', 'leaf', 'ext', 'unknown', 'after-unknown', 'bad'])
    expect(rows.find(item => item.id === 'unknown')).toMatchObject({ kind: 'diagnostic', reason: 'unsupported' })
    expect(rows.find(item => item.id === 'bad')).toMatchObject({ kind: 'diagnostic', reason: 'corrupt' })
    expect(coldCalls).not.toContain('root'); expect(coldCalls).not.toContain('live'); expect(coldCalls).not.toContain('ext')
    expect(coldCalls.indexOf('root2')).toBeLessThan(coldCalls.indexOf('bad'))
    expect(service.listDescendants).not.toHaveBeenCalled()
  })
  it('propagates service errors rather than treating them as cold-session diagnostics', async () => {
    vi.useFakeTimers()
    const f = fixture(); const service = { listDescendants: vi.fn(), listChildren: vi.fn(async (id: string) => {
      if (id === 'root') return [{ id: 'child', mode: 'one-shot' }]
      throw Object.assign(new Error('missing service'), { name: 'SubagentError', code: 'ANY_CODE' })
    }) }
    const result = createTreeCatalogCache(f.ctx).read('root', service)
    const assertion = expect(result).rejects.toThrow('missing service')
    await vi.advanceTimersByTimeAsync(100); await assertion
  })
})

it('keeps only topology after a long initial walk completes', async () => {
  vi.useFakeTimers(); const f = fixture()
  const service = { listDescendants: vi.fn(), listChildren: vi.fn(async (id: string) => id === 'root' ? [{ id: 'child', mode: 'one-shot' }] : []) }
  const pending = createTreeCatalogCache(f.ctx).read('root', service)
  await vi.advanceTimersByTimeAsync(1); f.live.add('child')
  await vi.advanceTimersByTimeAsync(100)
  expect((await pending)[0]).toMatchObject({ id: 'child', activity: 'inactive' })
})

it('interleaves roots and coalesces concurrent reads of the same cold node', async () => {
  vi.useFakeTimers(); const f = fixture(), calls: string[] = []
  const service = { listDescendants: vi.fn(), listChildren: vi.fn(async (id: string) => {
    calls.push(id); return id === 'r1' || id === 'r2' ? [{ id: 'shared', mode: 'one-shot' }] : []
  }) }
  const cache = createTreeCatalogCache(f.ctx), first = cache.read('r1', service), second = cache.read('r2', service)
  await vi.advanceTimersByTimeAsync(1000)
  expect((await first).map(v => v.id)).toEqual(['shared']); expect((await second).map(v => v.id)).toEqual(['shared'])
  expect(calls).toEqual(['r1', 'r2', 'shared'])
})

it('keeps a later root moving when an earlier cold read fails', async () => {
  vi.useFakeTimers(); const f = fixture()
  const service = { listDescendants: vi.fn(), listChildren: vi.fn(async (id: string) => { if (id === 'bad') throw new Error('not found'); return [] }) }
  const cache = createTreeCatalogCache(f.ctx)
  const failed = expect(cache.read('bad', service)).rejects.toThrow('not found')
  const next = cache.read('good', service)
  await vi.advanceTimersByTimeAsync(200); await failed
  expect(await next).toEqual([]); expect(service.listChildren).toHaveBeenCalledTimes(2)
})

it('reads an all-live tree without waiting on cold I/O or its throttle', async () => {
  vi.useFakeTimers()
  const sessions = { root: { id: 'root', header: {}, snapshotEvents: () => [] }, child: { id: 'child', header: {}, snapshotEvents: () => [] } }
  const ctx = { sessions: { get: (id: string) => sessions[id as keyof typeof sessions] }, get: () => ({ snapshot: (session: { id: string }) => ({ values: { subagentCatalog: session.id === 'root' ? [{ id: 'child', mode: 'one-shot' }] : [] } }) }) } as unknown as Context
  const service = { listDescendants: vi.fn(), listChildren: vi.fn(async () => []) }
  const rows = await createTreeCatalogCache(ctx).read('root', service)
  expect(rows.map(row => row.id)).toEqual(['child']); expect(service.listChildren).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('parallelizes cold listChildren with bounded concurrency (cap 8) and zero artificial sleep floor', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const childIds = Array.from({ length: 16 }, (_, i) => `c${i}`)
  let inFlight = 0
  let maxInFlight = 0
  const pendingResolvers: Array<() => void> = []
  const service = {
    listDescendants: vi.fn(),
    listChildren: vi.fn((id: string) => {
      if (id === 'root') return Promise.resolve(childIds.map(cid => ({ id: cid, mode: 'one-shot' })))
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<Array<{ id: string; mode: string }>>(resolve => {
        pendingResolvers.push(() => {
          inFlight--
          resolve([])
        })
      })
    }),
  }
  const cache = createTreeCatalogCache(f.ctx)
  const walkPromise = cache.read('root', service)
  for (let i = 0; i < 10 && pendingResolvers.length < 8; i++) await Promise.resolve()
  expect(pendingResolvers.length).toBe(8)
  expect(maxInFlight).toBe(8)
  while (pendingResolvers.length > 0) {
    const batch = pendingResolvers.splice(0, pendingResolvers.length)
    for (const finish of batch) finish()
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  const rows = await walkPromise
  expect(rows.map(r => r.id)).toEqual(childIds)
  expect(maxInFlight).toBe(8)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds workflow event mirror session retention with LRU eviction', async () => {
  let listener: ((session: unknown, event: SidebarSessionEvent) => void) | undefined
  const ctx = {
    sessions: { get: () => undefined },
    get: (name: string) => name === 'subagents' ? { listDescendants: async () => [] } : undefined,
    on: (_name: string, cb: typeof listener) => { listener = cb; return () => {} },
    effect: () => {},
  } as unknown as Context
  const api = buildWorkflowsApi(ctx)
  for (let i = 0; i < 300; i++) {
    listener?.({ id: `s-${i}` }, {
      type: 'tool-workflow/run-start',
      seq: 1,
      time: i,
      data: { runId: `run-${i}`, name: `wf-${i}` },
    })
  }
  const evicted = await api.list({ rootSessionId: 's-0' })
  expect(evicted.runs).toEqual([])
  const retained = await api.list({ rootSessionId: 's-299' })
  expect(retained.runs).toHaveLength(1)
})
