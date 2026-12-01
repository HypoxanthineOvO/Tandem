import type { SubagentCatalogState } from '../src/catalog.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { generationLogPath } from '../../../session/session-persistence-jsonl/src/format.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { startTestActivation } from './local-activation.ts'
import { seedStoredSession } from './persistence-helpers.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { resolveTreeTarget } from '../src/tree-routing.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

const roots: string[] = []
const persistenceDisposers: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(persistenceDisposers.splice(0).map(dispose => dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** Boot the continuable stack with real JSONL session persistence. */
async function setup(
  script: Script,
  options: { compression?: 'none' | 'zstd' } = {},
) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-list-'))
  roots.push(root)
  const persistence = await ctx.plugin(JsonlSessionPersistence, {
    root,
    ...options.compression === undefined ? {} : { compression: options.compression },
  })
  persistenceDisposers.push(() => persistence.dispose())
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  const loop = ctx.get('agentLoop')
  const parent = loop === undefined
    ? (() => {
      const session = ctx.sessions.create(SessionId('parent'))
      return { id: session.id, session } as Awaited<ReturnType<Context['agentLoop']['create']>>
    })()
    : await loop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent, root }
}

const testSignal = new AbortController().signal

/** Start one continuable child through the real service path and await Activation release. */
async function startChild(
  ctx: Context,
  parent: Agent,
  label: string,
): Promise<SessionId> {
  const started = await ctx.subagents.startActivation({ delivery: 'parent',
    provider: 'spawn',
    label,
    request: { prompt: [{ type: 'text', text: `task: ${label}` }], parent },
    signal: testSignal,
  })
  await vi.waitFor(() => {
    expect(ctx.agents.get(started.childId)).toBeUndefined()
  }, { timeout: 5_000 })
  return started.childId
}

describe('SubagentRuntime.listChildren', () => {
  it('lists historical children through a migrated parent while preserving V3 files', async () => {
    const { ctx, root } = await setup([], { compression: 'none' })
    const parent = SessionId('historical-parent')
    const child = SessionId('historical-child')
    const header = { type: 'session', version: 3, id: parent, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const source = [
      [header, []],
      [{ ...header, id: child, createdAt: 2, origin: 'subagent', parentSession: parent, delegationDepth: 1 }, [{
        type: 'subagent/descriptor', seq: 0, time: 2,
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'historical child' },
      }]],
    ] as const
    const originals = source.map(([meta, events]) => {
      const path = generationLogPath(root, undefined, meta.id, 3, 'none')
      const content = [meta, ...events].map(row => JSON.stringify(row)).join('\n') + '\n'
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
      return { path, content }
    })

    expect(await ctx.subagents.listChildren(parent)).toEqual([{
      id: child, createdAt: 2, mode: 'continuable', label: 'historical child',
    }])
    for (const { path, content } of originals) {
      expect(readFileSync(path, 'utf8')).toBe(content)
      expect(readdirSync(dirname(path))).toEqual(['session.v3.jsonl'])
    }
  })

  it('lists settled local children for both delivery modes without corpus or child reads', async () => {
    const { ctx, parent } = await setup([textResponse('once'), textResponse('again')])
    const callerOwned = await startTestActivation(ctx, 'spawn', {
      prompt: [{ type: 'text', text: 'finish once' }],
      agentOptions: { model: 'child-model' },
      parent,
      signal: testSignal,
    })
    expect(await ctx.subagents.listChildren(parent.id)).toMatchObject([
      { id: callerOwned.childId, label: 'spawn', mode: 'continuable' },
    ])
    await callerOwned.result
    await callerOwned.dispose()
    const continuableId = await startChild(ctx, parent, 'continuable child')
    const listSessions = vi.spyOn(ctx.sessionQuery, 'listSessions')
    const observeSession = vi.spyOn(ctx.sessionQuery, 'observeSession')

    const children = await ctx.subagents.listChildren(parent.id)
    expect(children.map(({ createdAt: _createdAt, ...child }) => child)).toMatchObject([
      { id: callerOwned.childId, label: 'spawn', mode: 'continuable' },
      { id: continuableId, label: 'continuable child', mode: 'continuable' },
    ])
    expect(children.every(child => Number.isFinite(child.createdAt))).toBe(true)
    expect(listSessions).not.toHaveBeenCalled()
    expect(observeSession).not.toHaveBeenCalled()
  })

  it('releases its observation after reading the catalog view', async () => {
    const { ctx, parent } = await setup([])
    const childId = SessionId('cold-state-child')
    parent.session.append('subagent/catalog', {
      version: 0,
      childId,
      childCreatedAt: 3,
      mode: 'one-shot',
      label: 'state child',
    })
    using observed = await ctx.sessionQuery.observeSession(parent.id)
    const dispose = vi.fn()
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockResolvedValue({
      ...observed,
      [Symbol.dispose]: dispose,
    })
    expect(await ctx.subagents.listChildren(SessionId('cold-parent'))).toEqual([{
      id: childId, createdAt: 3, label: 'state child', mode: 'one-shot',
    }])
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('releases the observation when its catalog projection is unavailable', async () => {
    const { ctx, parent } = await setup([])
    using observed = await ctx.sessionQuery.observeSession(parent.id, { projectionMode: 'none' })
    const dispose = vi.fn()
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockResolvedValue({ ...observed, [Symbol.dispose]: dispose })
    await expect(ctx.subagents.listChildren(SessionId('cold-parent'))).rejects.toMatchObject({
      code: 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE',
    })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('forwards cancellation and preserves query failures', async () => {
    const { ctx, parent } = await setup([])
    const controller = new AbortController()
    controller.abort(new Error('cancel catalog'))
    await expect(ctx.subagents.listChildren(parent.id, controller.signal)).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })
    const failure = new Error('parent read failed')
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(failure)
    await expect(ctx.subagents.listChildren(SessionId('cold-parent'))).rejects.toBe(failure)
  })

  it('reuses an exact cold catalog across traversals and projection-cache restarts', async () => {
    const { ctx, parent, root } = await setup([])
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'projection-cache') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    const config = { writeEveryEvents: 100, writeIntervalMs: 60_000 }
    let cache = await ctx.plugin(SessionProjectionCache, config)
    try {
      const id = SessionId('cold-catalog')
      const leaf = child('external-leaf', 'external')
      const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false,
        origin: 'subagent', parentSession: parent.id } as const
      catalog(parent.session, [child(id)])
      await seedStoredSession(ctx.sessionPersistence, header, [])
      const observe = vi.spyOn(ctx.sessionPersistence, 'open')
      expect((await ctx.subagents.listDescendants(parent.id)).map(row => row.id)).toEqual([id])
      expect(observe).toHaveBeenCalledOnce()
      observe.mockClear()
      expect(await ctx.subagents.listChildren(id)).toEqual([])
      expect((await ctx.subagents.listDescendants(parent.id)).map(row => row.id)).toEqual([id])
      expect(observe).not.toHaveBeenCalled()

      await cache.dispose()
      cache = await ctx.plugin(SessionProjectionCache, config)
      expect(await ctx.subagents.listChildren(id)).toEqual([])
      expect(observe).not.toHaveBeenCalled()

      const log = await ctx.sessionPersistence.open(id, 'write')
      try {
        await log.append([{ type: 'subagent/catalog', seq: SessionSeq(0), time: 1,
          data: { version: 2, mode: 'external', childId: leaf.id, childCreatedAt: leaf.createdAt, label: 'external-leaf' } }])
      } finally { await log.close() }
      observe.mockClear()
      expect(await ctx.subagents.listChildren(id)).toEqual([leaf])
      expect(observe).toHaveBeenCalledOnce()
    } finally { await cache.dispose() }
  })

  it('checkpoints only the stored prefix of an interrupted cold catalog', async () => {
    const { ctx, root } = await setup([])
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'projection-cache') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    const cache = await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    try {
      const id = SessionId('interrupted-catalog')
      const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false } as const
      await seedStoredSession(ctx.sessionPersistence, header, [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }])
      const snapshot = await ctx.sessionPersistence.stat(id)
      if (snapshot === undefined) throw new Error('Missing stored catalog')
      expect(await ctx.subagents.listChildren(id)).toEqual([])
      const keys = ['subagentCatalog'] as const
      expect(ctx.sessionProjectionCache.cachedSnapshot(snapshot.header, keys)).toBeUndefined()
      expect((await ctx.sessionPersistence.stat(id))?.revision).toBe(snapshot.revision)

      const leaf = child('real-append', 'external')
      const writer = await ctx.sessionPersistence.open(id, 'write')
      try {
        await writer.append([{ type: 'subagent/catalog', seq: SessionSeq(1), time: 2,
          data: { version: 2, mode: 'external', childId: leaf.id, childCreatedAt: leaf.createdAt, label: 'real-append' } }])
        await writer.flush()
      } finally { await writer.close() }
      expect(await ctx.subagents.listChildren(id)).toEqual([leaf])
    } finally { await cache.dispose() }
  })

  it('ignores inherited fork facts and accepts facts in the fork own suffix', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestSessionQuery)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const ancestor = ctx.sessions.create(SessionId('catalog-ancestor'))
    ancestor.append('turn/start', { turn: 1 })
    ancestor.append('subagent/catalog', {
      version: 0,
      childId: SessionId('inherited-child'),
      childCreatedAt: 1,
      mode: 'one-shot',
    })
    ancestor.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const fork = ctx.sessions.fork(ancestor, undefined, SessionId('catalog-fork'))
    fork.append('subagent/catalog', {
      version: 0,
      childId: SessionId('own-child'),
      childCreatedAt: 2,
      mode: 'continuable',
      label: 'own',
    })

    expect(await ctx.subagents.listChildren(fork.id)).toEqual([{
      id: SessionId('own-child'), createdAt: 2, mode: 'continuable', label: 'own',
    }])
  })

  it('bounds chunk growth and ignores more than 1,000 unrelated Sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestSessionQuery)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const parent = ctx.sessions.create(SessionId('chunk-parent'))
    for (let index = 0; index < 1_001; index += 1) {
      ctx.sessions.create(SessionId(`unrelated-${String(index).padStart(4, '0')}`))
    }
    for (let index = 0; index < 1_025; index += 1) {
      parent.append('subagent/catalog', {
        version: 0,
        childId: SessionId(`child-${String(index).padStart(3, '0')}`),
        childCreatedAt: index,
        mode: 'one-shot',
      })
    }
    const listSessions = vi.spyOn(ctx.sessionQuery, 'listSessions')
    const state = ctx.sessionProjections.stateOf(parent, 'subagentCatalog') as SubagentCatalogState | undefined
    const chunkLengths: number[] = []
    for (let chunk = state?.head; chunk !== undefined; chunk = chunk.previous) {
      chunkLengths.push(chunk.values.length)
    }
    expect(chunkLengths).toEqual([1, ...Array.from({ length: 16 }, () => 64)])
    const entries = await ctx.subagents.listChildren(parent.id)
    expect(listSessions).not.toHaveBeenCalled()
    expect(entries).toHaveLength(1_025)
    expect(entries.find(entry => entry.id === 'child-064')).toEqual({
      id: SessionId('child-064'), createdAt: 64, mode: 'one-shot',
    })
  })

  it('fails loud when the query service is unavailable', async () => {
    const withoutProjection = new Context()
    await withoutProjection.plugin(SessionStore)
    await mountWorkingDirectoryFixture(withoutProjection)
    await withoutProjection.plugin(SessionProjectionRegistry)
    await withoutProjection.plugin(SubagentRuntime)
    const parent = withoutProjection.sessions.create(SessionId('parent'))
    await expect(withoutProjection.subagents.listChildren(parent.id)).rejects.toMatchObject({
      code: 'SUBAGENT_CONTROL_QUERY_UNAVAILABLE',
    })
  })


})

/** Add discovery facts without requiring a child descriptor. */
function catalog(parent: Session, children: SubagentCatalogEntry[]): void {
  for (const { id, createdAt, ...identity } of children) {
    parent.append('subagent/catalog', identity.mode === 'external'
      ? { version: 2, childId: id, childCreatedAt: createdAt, ...identity }
      : { version: 1, childId: id, childCreatedAt: createdAt, ...identity })
  }
}

function child(id: string, mode: SubagentCatalogEntry['mode'] = 'continuable'): SubagentCatalogEntry {
  return { id: SessionId(id), createdAt: 1, mode, label: id }
}

describe('SubagentRuntime.listDescendants', () => {
  it('reads at most eight cold sibling catalogs concurrently while yielding pre-order results', async () => {
    const { ctx, parent } = await setup([])
    using empty = await ctx.sessionQuery.observeSession(parent.id)
    const entries = Array.from({ length: 12 }, (_, index) => child(`branch-${index}`))
    catalog(parent.session, entries)
    const release = Promise.withResolvers<undefined>()
    let active = 0, maximum = 0
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async () => {
      maximum = Math.max(maximum, ++active)
      try { await release.promise; return empty.retain() }
      finally { active-- }
    })
    const pending = ctx.subagents.listDescendants(parent.id)
    try {
      await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(8))
      expect(active).toBe(8)
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([pending])
    }
    expect((await pending).map(row => row.id)).toEqual(entries.map(entry => entry.id))
    expect(maximum).toBe(8)
  })

  it('skips exact disk probes for a label with whitespace and keeps same-label ambiguity', async () => {
    const { ctx, parent } = await setup([])
    const label = '检查 代码'
    const first = { ...child('external-first', 'external'), label }
    const second = { ...child('external-second', 'external'), label }
    catalog(parent.session, [first])
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    expect(await resolveTreeTarget(ctx, parent, label, testSignal)).toEqual({ kind: 'resolved', id: first.id })
    catalog(parent.session, [second])
    expect(await resolveTreeTarget(ctx, parent, label, testSignal)).toEqual({ kind: 'ambiguous', candidates: [
      { id: first.id, path: [parent.id, label] }, { id: second.id, path: [parent.id, label] },
    ] })
    expect(observe).not.toHaveBeenCalled()
  })

  it('lists external entries as leaves without observing a nonexistent child Session', async () => {
    const { ctx, parent } = await setup([])
    const local = ctx.sessions.create(SessionId('local-child'))
    catalog(parent.session, [child('external-child', 'external'), child('local-child')])
    catalog(local, [child('nested-external', 'external')])
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')

    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([
      { kind: 'child', id: SessionId('external-child'), mode: 'external', label: 'external-child',
        activity: 'inactive', hasChildren: false, parentId: parent.id, depth: 1 },
      { kind: 'child', id: local.id, mode: 'continuable', label: 'local-child',
        activity: 'running', hasChildren: true, parentId: parent.id, depth: 1 },
      { kind: 'child', id: SessionId('nested-external'), mode: 'external', label: 'nested-external',
        activity: 'inactive', hasChildren: false, parentId: local.id, depth: 2 },
    ])
    expect(observe).not.toHaveBeenCalled()
  })

  it('walks parent catalogs in event order without enumerating unrelated Sessions or reading descriptors', async () => {
    const { ctx, parent } = await setup([])
    const branch = ctx.sessions.create(SessionId('branch'))
    const leaf = ctx.sessions.create(SessionId('leaf'))
    const sibling = ctx.sessions.create(SessionId('sibling'))
    ctx.sessions.create(SessionId('unrelated'))
    catalog(parent.session, [{ ...child('branch'), createdAt: 20 }, { ...child('sibling', 'one-shot'), createdAt: 10 }])
    catalog(branch, [child('leaf')])
    const listSessions = vi.spyOn(ctx.sessionQuery, 'listSessions')
    const observeSession = vi.spyOn(ctx.sessionQuery, 'observeSession')

    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([
      { kind: 'child', id: branch.id, mode: 'continuable', label: 'branch', activity: 'running', hasChildren: true, parentId: parent.id, depth: 1 },
      { kind: 'child', id: leaf.id, mode: 'continuable', label: 'leaf', activity: 'running', hasChildren: false, parentId: branch.id, depth: 2 },
      { kind: 'child', id: sibling.id, mode: 'one-shot', label: 'sibling', activity: 'running', hasChildren: false, parentId: parent.id, depth: 1 },
    ])
    expect(listSessions).not.toHaveBeenCalled()
    expect(observeSession).not.toHaveBeenCalled()
  })

  it('reads a cold child catalog without loading an Agent or requiring a descriptor', async () => {
    const { ctx, parent } = await setup([])
    const id = SessionId('cold-child')
    await seedStoredSession(ctx.sessionPersistence, {
      version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false,
      origin: 'subagent', parentSession: parent.id,
    }, [])
    catalog(parent.session, [{ id, createdAt: 1, mode: 'one-shot' }])
    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([
      { kind: 'child', id, mode: 'one-shot', activity: 'inactive', hasChildren: false, parentId: parent.id, depth: 1 },
    ])
    expect(ctx.agents.get(id)).toBeUndefined()
    expect(ctx.sessions.get(id)).toBeUndefined()
  })

  it('traverses one-shot and unknown-mode catalog entries to reach continuable children', async () => {
    const { ctx, parent } = await setup([])
    const once = ctx.sessions.create(SessionId('once'))
    const unknown = ctx.sessions.create(SessionId('unknown'))
    const leaf = ctx.sessions.create(SessionId('leaf'))
    catalog(parent.session, [child('once', 'one-shot')])
    catalog(once, [child('unknown', 'unknown')])
    catalog(unknown, [child('leaf')])
    const rows = await ctx.subagents.listDescendants(parent.id)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({ kind: 'child', id: once.id, hasChildren: true })
    expect(rows[1]).toEqual({ kind: 'diagnostic', id: unknown.id, reason: 'unsupported', parentId: once.id, depth: 2 })
    expect(rows[2]).toMatchObject({ kind: 'child', id: leaf.id, parentId: unknown.id, depth: 3 })
  })

  it('visits each catalog once when persisted membership repeats or cycles', async () => {
    const { ctx, parent } = await setup([])
    const branch = ctx.sessions.create(SessionId('branch'))
    const leaf = ctx.sessions.create(SessionId('leaf'))
    catalog(parent.session, [child('branch'), child('leaf')])
    catalog(branch, [child('leaf')])
    catalog(leaf, [child('parent'), child('branch')])
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const rows = await ctx.subagents.listDescendants(parent.id)
    expect(rows.map(row => row.id)).toEqual([branch.id, leaf.id])
    expect(observe).not.toHaveBeenCalled()
  })

  it('returns no descendants from an empty root catalog', async () => {
    const { ctx, parent } = await setup([])
    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([])
  })

  it('omits an ordinary Session fork and its cataloged children from the source listing', async () => {
    const { ctx, parent } = await setup([])
    const fork = ctx.sessions.fork(parent.session, undefined, SessionId('ordinary-fork'))
    const leaf = ctx.sessions.create(SessionId('fork-child'))
    catalog(fork, [child('fork-child')])

    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([])
    expect(await ctx.subagents.listDescendants(fork.id)).toEqual([
      { kind: 'child', id: leaf.id, mode: 'continuable', label: 'fork-child',
        activity: 'running', hasChildren: false, parentId: fork.id, depth: 1 },
    ])
  })

  it.each([
    ['corrupt', Object.assign(new Error('corrupt branch'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })],
    ['corrupt', Object.assign(new Error('conflicting branch'), { code: 'SESSION_QUERY_SOURCE_CONFLICT' })],
    ['unavailable', new Error('unavailable branch')],
    ['unavailable', 'unavailable branch'],
  ] as const)('contains a %s branch read failure and continues with siblings', async (reason, failure) => {
    const { ctx, parent } = await setup([])
    const branch = SessionId('branch')
    const hidden = ctx.sessions.create(SessionId('hidden'))
    const sibling = ctx.sessions.create(SessionId('sibling'))
    catalog(parent.session, [child('branch'), child('sibling')])
    const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation((id, options) => {
      if (id === branch) {
        return Promise.reject(failure)
      }
      return observe(id, options)
    })
    const rows = await ctx.subagents.listDescendants(parent.id)
    expect(rows[0]).toEqual({ kind: 'diagnostic', id: branch, parentId: parent.id, depth: 1, reason })
    expect(rows[1]).toMatchObject({ kind: 'child', id: sibling.id })
    expect(rows.some(row => row.id === hidden.id)).toBe(false)
  })

  it('reports invalid live catalog data as corrupt and continues with siblings', async () => {
    const { ctx, parent } = await setup([])
    const branch = ctx.sessions.create(SessionId('branch'))
    const sibling = ctx.sessions.create(SessionId('sibling'))
    catalog(parent.session, [child('branch'), child('sibling')])
    catalog(branch, [{ ...child('invalid'), createdAt: -1 }])

    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([
      { kind: 'diagnostic', id: branch.id, parentId: parent.id, depth: 1, reason: 'corrupt' },
      { kind: 'child', id: sibling.id, mode: 'continuable', label: 'sibling',
        activity: 'running', hasChildren: false, parentId: parent.id, depth: 1 },
    ])
  })

  it('reports a missing child as unavailable', async () => {
    const { ctx, parent } = await setup([])
    catalog(parent.session, [child('missing')])
    expect(await ctx.subagents.listDescendants(parent.id)).toEqual([
      { kind: 'diagnostic', id: SessionId('missing'), parentId: parent.id, depth: 1, reason: 'unavailable' },
    ])
  })

  it('propagates root read failures and missing catalog projections', async () => {
    const { ctx, parent } = await setup([])
    using withoutCatalog = await ctx.sessionQuery.observeSession(parent.id, { projectionMode: 'none' })
    const failure = new Error('root unavailable')
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValueOnce(failure)
    await expect(ctx.subagents.listDescendants(SessionId('cold-root'))).rejects.toBe(failure)
    catalog(parent.session, [child('cold-branch')])
    observe.mockImplementation(() => Promise.resolve(withoutCatalog.retain()))
    await expect(ctx.subagents.listDescendants(parent.id)).rejects.toMatchObject({ code: 'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE' })
  })

  it('fails before reading when the Session store or query service is absent', async () => {
    const ctx = new Context()
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SubagentRuntime)
    await expect(ctx.subagents.listDescendants(SessionId('root'))).rejects.toMatchObject({ code: 'SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE' })
    await ctx.plugin(SessionStore)
    await expect(ctx.subagents.listDescendants(SessionId('root'))).rejects.toMatchObject({ code: 'SUBAGENT_CONTROL_QUERY_UNAVAILABLE' })
  })

  it('cancels before observing the root', async () => {
    const { ctx, parent } = await setup([])
    const controller = new AbortController()
    controller.abort()
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    await expect(ctx.subagents.listDescendants(parent.id, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(observe).not.toHaveBeenCalled()
  })

  it.each([false, true])('cancels the traversal when a branch read settles (failure: %s)', async (reject) => {
    const { ctx, parent } = await setup([])
    const branch = SessionId('branch')
    await seedStoredSession(ctx.sessionPersistence, {
      version: SESSION_FORMAT_VERSION, id: branch, createdAt: 1, isSeeded: false,
      origin: 'subagent', parentSession: parent.id,
    }, [])
    catalog(parent.session, [child('branch')])
    const controller = new AbortController()
    const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    const observed = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (id, options) => {
      if (id !== branch) return observe(id, options)
      const observation = await observe(id, options)
      controller.abort()
      if (reject) {
        observation[Symbol.dispose]()
        throw new Error('read failed during cancellation')
      }
      return observation
    })
    await expect(ctx.subagents.listDescendants(parent.id, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(observed.mock.calls.every(([, options]) => options?.signal === controller.signal)).toBe(true)
  })
})
