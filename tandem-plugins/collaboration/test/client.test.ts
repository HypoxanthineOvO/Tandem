import { test } from 'node:test'
import assert from 'node:assert/strict'
import { snapshotDelta, type CollabDelta } from '../src/snapshot-delta.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import { CollaborationClient } from '../src/client/index.ts'
import type { CollabSnapshot, CollabActionResult, CollabNode } from '../src/collab-snapshot.ts'
import { TreeSource, type TreeReadError, type TreeTransport } from '../src/client/tree-source.ts'
import type { CollabChildren as ParentRead, CollabChildrenInput as ParentRequest, CollabFirst as FirstRead } from '../src/tree-wire.ts'
const snapshot: CollabSnapshot={revision:1,at:1,rootId:'main',currentSessionId:'main',source:'host',nodes:{main:{id:'main',kind:'main',label:'Main',state:'idle',backend:{kind:'native'},activity:[],capabilities:{open:true,send:true,interrupt:false},startedAt:1},child:{id:'child',parentId:'main',kind:'worker',label:'Child',state:'idle',backend:{kind:'native'},activity:[],capabilities:{open:true,send:true,interrupt:true},startedAt:1,childAddress:{parentSessionId:'main',childSessionId:'child',mode:'continuable'}}},questions:[]}
class Connection extends Service {
  readonly calls:{method:string;payload:unknown}[]=[]
  receipt:CollabActionResult={ok:true}
  snapshotReply: CollabSnapshot | CollabDelta = snapshot
  failSnapshots = false
  startingSnapshots = false
  badgeReply = { revision: 1, total: 1, running: 1, decisions: 0, partial: false }
  readonly rpc={call:async(_channel:string,method:string,payload:unknown)=>{this.calls.push({method,payload});if(method==='collab.snapshot' && this.failSnapshots) throw new TypeError('offline');if(method==='collab.snapshot' && this.startingSnapshots) return {ok:false,error:{code:'gateway/starting',message:'not dispatched',details:{}}};return {ok:true,value:method==='collab.config'?{pollMs:1000}:method==='collab.snapshot'?this.snapshotReply:method==='collab.badge'?this.badgeReply:this.receipt}}}
  constructor(ctx:Context){super(ctx,'connection')}
}
class Workspace extends Service {
  opened:unknown[]=[]
  constructor(ctx:Context){super(ctx,'uiWorkspace')}
  openSession(target:unknown){this.opened.push(target)}
}
test('browser service matches BS source/actions, shares visible polling and disposes subscriptions',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const ctx=new Context()
  try {
    await ctx.plugin(Connection);await ctx.plugin(Workspace);await ctx.plugin(CollaborationClient)
    const client=ctx.get('hypoCollaboration') as CollaborationClient
    const connection=ctx.get('connection') as Connection
    await Promise.resolve();await Promise.resolve()
    assert.equal(client.pollMs,10_000,'the Host interval is raised to the 10 s floor')
    client.minPollMs=1000;client.pollMs=1000
    const source=client.source('main')
    assert.equal(source,client.source('main'))
    assert.equal((await source.getSnapshot()).revision,1)
    let updates=0
    const a=source.subscribe(()=>updates++),b=source.subscribe(()=>updates++)
    assert.equal(updates,0,'subscribe does not replay the current snapshot')
    const before=connection.calls.filter(c=>c.method==='collab.snapshot').length
    t.mock.timers.tick(1000)
    for(let i=0;i<8;i++)await Promise.resolve()
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,before+1)
    assert.equal(updates,2,'two listeners share one request')
    a();b();t.mock.timers.tick(5000);await Promise.resolve()
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,before+1)
    const actions=client.actions('main')
    const snapshotsBeforeOpen=connection.calls.filter(c=>c.method==='collab.snapshot').length
    assert.equal((await actions.openSession('child')).ok,true)
    assert.equal(connection.calls.filter(c=>c.method==='collab.snapshot').length,snapshotsBeforeOpen,'navigation does not wait for another full-tree read')
    assert.deepEqual((ctx.get('uiWorkspace') as Workspace).opened,[{parentSessionId:'main',childSessionId:'child',mode:'continuable'}])
    await actions.sendMessage('child','hello');await actions.stop('child')
    await actions.stageAnswer({sessionId:'main',targetId:'child',callId:'call',questionId:'q',selected:[],skipped:true,expectedRevision:8})
    await actions.answerQuestions({sessionId:'child',callId:'call',expectedRevision:9,answers:[{questionId:'q',selected:[],skipped:true}]})
    assert.deepEqual(connection.calls.slice(-4).map(c=>c.method),['collab.sendMessage','collab.interrupt','collab.stageAnswer','collab.answerQuestion'])
    assert.deepEqual(connection.calls.at(-2)?.payload,{sessionId:'main',targetId:'child',callId:'call',questionId:'q',selected:[],skipped:true,expectedRevision:8})
    assert.deepEqual(connection.calls.at(-1)?.payload,{sessionId:'main',targetId:'child',callId:'call',answers:[{questionId:'q',selected:[],skipped:true}],expectedRevision:9})
    assert.equal((await actions.stageAnswer({sessionId:'wrong-viewer',targetId:'child',callId:'call',questionId:'q',selected:['A'],expectedRevision:8})).ok,false)
    connection.receipt={ok:true,message:'already-submitted',revision:10,questions:[{id:'child:call:q',sessionId:'child',callId:'call',questionId:'q',askerId:'child',text:'Q',options:[],multiSelect:false,allowCustom:true,createdAt:1,revision:10,status:'answered',answer:{selected:['A'],at:2}}]}
    const repeated=await actions.answerQuestions({sessionId:'child',callId:'call',expectedRevision:9,answers:[{questionId:'q',selected:['B']}]})
    assert.equal(repeated.message,'already-submitted');assert.deepEqual(repeated.questions?.[0].answer?.selected,['A'])
    await ctx.fiber.dispose();t.mock.timers.tick(5000)
  } finally {await ctx.fiber.dispose()}
})


test('two detail consumers retain independent leases until both release', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient, connection = ctx.get('connection') as Connection
    const a = client.actions('main'), b = client.actions('main')
    const holdA = a.acquireDetail!('child'), holdB = b.acquireDetail!('child')
    await Promise.all([holdA.ready, holdB.ready])
    holdA.release(); holdA.release()
    await client.source('main').getSnapshot()
    assert.deepEqual((connection.calls.at(-1)?.payload as { detailIds: string[] }).detailIds, ['child'])
    holdB.release(); holdB.release()
    await client.source('main').getSnapshot()
    assert.deepEqual((connection.calls.at(-1)?.payload as { detailIds: string[] }).detailIds, [])
  } finally { await ctx.fiber.dispose() }
})


test('browser merges revision node deltas and badge subscriptions never request tree snapshots', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient, connection = ctx.get('connection') as Connection
    client.minPollMs = 1000; client.pollMs = 1000
    const source = client.source('main')
    const first = await source.getSnapshot(), next: CollabSnapshot = { ...first, revision: 2, nodes: { ...first.nodes, child: { ...first.nodes.child, state: 'running' } } }
    connection.snapshotReply = snapshotDelta(first, next)
    assert.equal((await source.getSnapshot()).nodes.child.state, 'running')
    assert.equal((connection.calls.at(-1)?.payload as { afterRevision: number }).afterRevision, 1)
    const before = connection.calls.filter(call => call.method === 'collab.snapshot').length
    const counts = client.badgeSource('main')
    assert.equal((await counts.getSnapshot()).running, 1)
    let updates = 0
    const release = counts.subscribe(value => { updates++; assert.equal(value.total, 1) })
    t.mock.timers.tick(3000)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(updates, 1)
    assert.equal(connection.calls.filter(call => call.method === 'collab.snapshot').length, before)
    release()
  } finally { await ctx.fiber.dispose() }
})


test('failed consumer A cannot release B and open failed details retry after network recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient, connection = ctx.get('connection') as Connection
    client.minPollMs = 1000; client.pollMs = 1000
    const source = client.source('main'), actions = client.actions('main')
    let updates = 0
    const unsubscribe = source.subscribe(() => { updates++ })
    connection.failSnapshots = true
    const a = actions.acquireDetail!('child')
    await assert.rejects(a.ready, /offline/)
    connection.failSnapshots = false
    t.mock.timers.tick(1000)
    for (let n = 0; n < 12; n++) await Promise.resolve()
    assert.equal(updates, 1, 'the still-open failed hold is retried by the existing visible poll')
    assert.deepEqual((connection.calls.at(-1)?.payload as { detailIds: string[] }).detailIds, ['child'])
    const b = actions.acquireDetail!('child'); await b.ready
    a.release(); a.release()
    await source.getSnapshot()
    assert.deepEqual((connection.calls.at(-1)?.payload as { detailIds: string[] }).detailIds, ['child'], 'closing A twice cannot remove successful B')
    b.release(); b.release()
    await source.getSnapshot()
    assert.deepEqual((connection.calls.at(-1)?.payload as { detailIds: string[] }).detailIds, [])
    unsubscribe()
  } finally { await ctx.fiber.dispose() }
})

test('a Host still starting does not stop the visible poll', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient, connection = ctx.get('connection') as Connection
    client.minPollMs = 1000; client.pollMs = 1000
    const source = client.source('main')
    let updates = 0
    const unsubscribe = source.subscribe(() => { updates++ })
    connection.startingSnapshots = true
    await assert.rejects(source.getSnapshot(), { code: 'gateway/starting', retryable: true })
    connection.startingSnapshots = false
    t.mock.timers.tick(1000)
    for (let n = 0; n < 12; n++) await Promise.resolve()
    assert.equal(updates, 1, 'the poll resumes once the Host is ready')
    unsubscribe()
  } finally { await ctx.fiber.dispose() }
})

test('snapshot and badge requests own a deadline; freshness records the last successful refresh and failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  try {
    await ctx.plugin(StuckConnection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient
    client.minPollMs = 1000; client.pollMs = 1000
    const timeout = client.requestTimeoutMs
    assert.equal(timeout, 10_000, 'the deadline never drops below ten seconds')
    const source = client.source('main')
    const stuck = source.getSnapshot()
    t.mock.timers.tick(timeout)
    await assert.rejects(stuck, /timeout/)
    assert.deepEqual(source.freshness!(), { failures: 1, pollMs: 1000 }, 'an aborted request counts as a failed refresh')
    ;(ctx.get('connection') as StuckConnection).stuck = false
    const recovered = await source.getSnapshot()
    assert.equal(recovered.revision, 1)
    assert.equal(source.freshness!().failures, 0)
    assert.ok(typeof source.freshness!().lastSuccessAt === 'number')
    ;(ctx.get('connection') as StuckConnection).stuck = true
    const badge = client.badgeSource('main')
    const badgeStuck = badge.getSnapshot()
    t.mock.timers.tick(timeout + 1000)
    await assert.rejects(badgeStuck, /timeout/)
    assert.equal(badge.freshness!().failures, 1)
  } finally { await ctx.fiber.dispose() }
})

class StuckConnection extends Service {
  stuck = true
  readonly snapshot: CollabSnapshot = { revision: 1, at: 1, rootId: 'main', currentSessionId: 'main', source: 'host', nodes: { main: { id: 'main', kind: 'main', label: 'Main', state: 'idle', backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: true, interrupt: false }, startedAt: 1 } }, questions: [] }
  readonly rpc = { call: (_channel: string, method: string, _payload: unknown, signal?: AbortSignal) => new Promise<{ ok: boolean; value?: unknown }>((resolve, reject) => {
    const finish = () => { if (signal?.aborted) reject(new Error('timeout')); else resolve({ ok: true, value: method === 'collab.config' ? { pollMs: 1000 } : method === 'collab.badge' ? { revision: 1, total: 1, running: 0, decisions: 0, partial: false } : this.snapshot }) }
    if (!this.stuck) return finish()
    signal?.addEventListener('abort', () => finish(), { once: true })
  }) }
  constructor(ctx: Context) { super(ctx, 'connection') }
}

test('a new connection generation discards an in-flight response and accepts a lower baseline revision', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(GenerationConnection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient
    const connection = ctx.get('connection') as GenerationConnection
    const source = client.source('main')
    const seen: number[] = [], errors: unknown[] = []
    const stop = source.subscribe(next => seen.push(next.revision), error => errors.push(error))
    const first = source.getSnapshot()
    connection.reads[0].respond({ ...snapshot, revision: 90 })
    await first
    const old = source.getSnapshot()
    const rejected = assert.rejects(old, { code: 'collab-disconnected' })
    assert.deepEqual(connection.reads[1].payload, { sessionId: 'main', detailIds: [], afterRevision: 90 })
    connection.changeGeneration(undefined)
    assert.equal(connection.reads[1].signal?.aborted, true)
    assert.equal(errors.length, 1)
    connection.changeGeneration(2)
    assert.deepEqual(connection.reads[2].payload, { sessionId: 'main', detailIds: [] })
    const latest = source.getSnapshot()
    connection.reads[2].respond(snapshot)
    assert.equal((await latest).revision, 1)
    connection.reads[1].respond({ ...snapshot, revision: 91 })
    await rejected
    assert.deepEqual(seen, [1])
    assert.equal(source.freshness!().generation, 2)
    stop()
  } finally { await ctx.fiber.dispose() }
})

test('a mismatched delta requests one full baseline with the same signal', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(GenerationConnection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient
    const connection = ctx.get('connection') as GenerationConnection
    const source = client.source('main')
    const first = source.getSnapshot()
    connection.reads[0].respond(snapshot)
    await first
    const refresh = source.getSnapshot()
    const invalid = { ...snapshotDelta(snapshot, { ...snapshot, revision: 2 }), baseRevision: 99 }
    connection.reads[1].respond(invalid)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.equal(connection.reads.length, 3)
    assert.deepEqual(connection.reads[2].payload, { sessionId: 'main', detailIds: [] })
    assert.equal(connection.reads[2].signal, connection.reads[1].signal)
    connection.reads[2].respond(invalid)
    await assert.rejects(refresh, /Invalid collaboration snapshot baseline/)
    assert.equal(connection.reads.length, 3, 'a second invalid delta does not start another request')
  } finally { await ctx.fiber.dispose() }
})

class GenerationConnection extends Service {
  readonly reads: { signal?: AbortSignal; payload: unknown; respond(value: CollabSnapshot | CollabDelta): void }[] = []
  private readonly listeners = new Set<() => void>()
  private version: number | undefined = 1
  readonly generation = {
    getSnapshot: () => this.version === undefined ? undefined : { id: this.version },
    subscribe: (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
  }
  readonly rpc = {
    call: async (_channel: string, method: string, payload: unknown, signal?: AbortSignal) => {
      if (method === 'collab.config') return { ok: true, value: { pollMs: 1000 } }
      return new Promise(resolve => this.reads.push({ payload, signal, respond: value => resolve({ ok: true, value }) }))
    },
  }
  constructor(ctx: Context) { super(ctx, 'connection') }
  changeGeneration(generation: number | undefined): void {
    this.version = generation
    for (const listener of this.listeners) listener()
  }
}

test('the visible poll backs off after unchanged reads and failures, capped at the ceiling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient, connection = ctx.get('connection') as Connection
    client.minPollMs = 1000; client.pollMs = 1000; client.maxPollMs = 4000
    const source = client.source('main') as unknown as { nextDelay(): number; getSnapshot(): Promise<CollabSnapshot> }
    await source.getSnapshot()
    assert.equal(source.nextDelay(), 1000)
    for (let n = 0; n < 3; n++) await source.getSnapshot()
    assert.equal(source.nextDelay(), 2000, 'three unchanged reads double the interval')
    for (let n = 0; n < 6; n++) await source.getSnapshot()
    assert.equal(source.nextDelay(), 4000, 'the interval never exceeds the ceiling')
    connection.failSnapshots = true
    await assert.rejects(source.getSnapshot())
    assert.equal(source.nextDelay(), 2000, 'one failure: base x2')
    connection.failSnapshots = false
    connection.startingSnapshots = true
    await assert.rejects(source.getSnapshot())
    assert.equal(source.nextDelay(), 1000, 'a Host still starting keeps the base interval')
  } finally { await ctx.fiber.dispose() }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

function scopedFixture() {
  const follows = new Map<string, { accept: (value: FirstRead) => void; reject: (error: TreeReadError, revoke?: boolean) => void }>()
  const calls: Array<{ kind: string; id: string; cursor?: string }> = []
  let nextPage: (request: ParentRequest, signal: AbortSignal) => Promise<ParentRead> = request => Promise.resolve(page(request))
  const transport: TreeTransport = {
    follow(viewer, accept, reject) {
      calls.push({ kind: 'first', id: viewer })
      const lease = { accept, reject }
      follows.set(viewer, lease)
      return () => { if (follows.get(viewer) === lease) follows.delete(viewer) }
    },
    async children(request, signal) {
      signal.throwIfAborted()
      calls.push({ kind: 'children', id: request.parentId, ...(request.cursor ? { cursor: request.cursor } : {}) })
      return await nextPage(request, signal)
    },
    async detail({ rootId, nodeId }, signal) {
      signal.throwIfAborted()
      calls.push({ kind: 'detail', id: nodeId })
      return { rootId, epoch: 'first-epoch', revision: 10, detailRevision: 2, node: treeNode(nodeId, rootId) }
    },
    async questions({ rootId }, signal) {
      signal.throwIfAborted()
      calls.push({ kind: 'questions', id: rootId })
      return { rootId, epoch: 'first-epoch', revision: 1, questions: [], partial: false }
    },
  }
  function page(request: ParentRequest, ids = [`${request.parentId}-1`], revision = 1, nextCursor?: string): ParentRead {
    return { rootId: request.rootId, epoch: request.epoch, revision: 10, state: 'ready', partial: false,
      ...descriptor(request.parentId, 50, revision), ...(nextCursor ? { hasMore: true, nextCursor } : {}),
      children: ids.map(id => descriptor(id, 0)), nodes: Object.fromEntries(ids.map(id => [id, treeNode(id, request.parentId)])) }
  }
  return { transport, calls, follows, page, onPage: (fn: typeof nextPage) => { nextPage = fn } }
}

function treeNode(id: string, parentId?: string): CollabNode {
  return { ...snapshot.nodes.main!, id, parentId, kind: parentId ? 'worker' : 'main', label: id }
}
function descriptor(parentId: string, count: number, parentRevision = 1) {
  return { parentId, parentRevision, knownChildCount: count, childCount: count, hasChildren: count > 0, hasMore: false }
}
function baseline(viewer = 'main', overrides: Partial<FirstRead> = {}): FirstRead {
  const managers = ['a', 'b', 'c']
  return { currentSessionId: viewer, at: 1, revision: 10, epoch: 'first-epoch', rootId: 'main', source: 'index', state: 'ready', partial: false,
    nodes: { main: treeNode('main'), ...Object.fromEntries(managers.map(id => [id, { ...treeNode(id, 'main'), current: id === viewer,
      capabilities: { open: true, send: true, interrupt: viewer === 'main' } }])) },
    children: [descriptor('main', managers.length), ...managers.map(id => descriptor(id, 50))],
    counts: { total: 153, running: 0, pendingDecisions: 0 }, questionRevision: 1, ...overrides }
}

function pagedBaseline(revision: number, nextCursor: string, knownChildCount: number): FirstRead {
  return baseline('main', { revision, partial: true, nodes: { main: treeNode('main'), a: treeNode('a', 'main') },
    children: [{ ...descriptor('main', knownChildCount), hasMore: true, nextCursor }, descriptor('a', 0)] })
}

test('a new first-layer revision cancels its predecessor’s pending continuation', async () => {
  const fixture = scopedFixture(), tree = new TreeSource('main', fixture.transport)
  const complete = Promise.withResolvers<void>()
  const close = tree.subscribe(() => { if (tree.getSnapshot().status === 'ready') complete.resolve() })
  const late = deferred<ParentRead>()
  let oldSignal: AbortSignal | undefined
  try {
    const feed = fixture.follows.get('main')!
    fixture.onPage(async (request, signal) => {
      if (request.firstRevision === 10) { oldSignal = signal; return late.promise }
      assert.deepEqual(request, { viewerSessionId: 'main', rootId: 'main', epoch: 'first-epoch', parentId: 'main', parentRevision: 1,
        firstRevision: 11, cursor: 'new' })
      return { ...fixture.page(request, ['fresh']), ...descriptor('main', 2) }
    })
    feed.accept(pagedBaseline(10, 'old', 2))
    assert.equal(tree.getSnapshot().status, 'partial')
    assert.equal(oldSignal?.aborted, false)
    feed.accept(pagedBaseline(11, 'new', 2))
    assert.equal(oldSignal?.aborted, true)
    late.resolve({ ...fixture.page({ viewerSessionId: 'main', rootId: 'main', epoch: 'first-epoch', parentId: 'main' }, ['obsolete']),
      ...descriptor('main', 2) })
    await complete.promise
    assert.deepEqual(Object.keys(tree.getSnapshot().snapshot!.nodes), ['main', 'a', 'fresh'])
    assert.equal(tree.getSnapshot().snapshot?.revision, 11)
  } finally { close(); tree.dispose() }
})

test('temporary continuation failure keeps accepted rows; the same first revision resumes at the failed cursor', async () => {
  const fixture = scopedFixture(), tree = new TreeSource('main', fixture.transport)
  const stale = Promise.withResolvers<void>(), complete = Promise.withResolvers<void>()
  const close = tree.subscribe(() => {
    const { status } = tree.getSnapshot()
    if (status === 'stale') stale.resolve()
    if (status === 'ready') complete.resolve()
  })
  const failing = Promise.withResolvers<ParentRead>()
  const entered = Promise.withResolvers<void>()
  let retry = false
  try {
    const feed = fixture.follows.get('main')!, first = pagedBaseline(10, 'second', 3)
    fixture.onPage(async request => {
      if (request.cursor === 'second') return { ...fixture.page(request, ['b']), ...descriptor('main', 3), hasMore: true, nextCursor: 'third' }
      assert.equal(request.cursor, 'third')
      entered.resolve()
      return retry ? { ...fixture.page(request, ['c']), ...descriptor('main', 3) } : failing.promise
    })
    feed.accept(first)
    await entered.promise
    const progress = tree.getSnapshot()
    assert.equal(progress.status, 'partial')
    assert.equal(progress.confirmedEmpty, false)
    assert.deepEqual(Object.keys(progress.snapshot!.nodes), ['main', 'a', 'b'])
    failing.reject(Object.assign(new Error('index changed'), { code: 'stale-parent', retryable: true }))
    await stale.promise
    assert.equal(tree.getSnapshot().lastError?.code, 'stale-parent')
    assert.deepEqual(Object.keys(tree.getSnapshot().snapshot!.nodes), ['main', 'a', 'b'])
    retry = true
    feed.accept({ ...first, state: 'stale', refreshState: 'failed' })
    assert.equal(tree.getSnapshot().refreshState, 'failed')
    assert.equal(tree.getSnapshot().snapshot?.nodes.b?.label, 'b')
    await new Promise<void>(resolve => setImmediate(resolve))
    const retained = tree.getSnapshot()
    assert.equal(retained.status, 'stale')
    assert.deepEqual(Object.keys(retained.snapshot!.nodes), ['main', 'a', 'b', 'c'])
    assert.ok(retained.snapshot?.partial?.includes('main'))
    feed.accept(first)
    await complete.promise
    assert.deepEqual(Object.keys(tree.getSnapshot().snapshot!.nodes), ['main', 'a', 'b', 'c'])
    assert.equal(tree.getSnapshot().snapshot?.partial, undefined)
    assert.deepEqual(fixture.calls.slice(1).map(call => call.cursor), ['second', 'third', 'third'])
    feed.reject({ code: 'collab-forbidden', retryable: false })
    assert.equal(tree.getSnapshot().snapshot, undefined)
  } finally { close(); tree.dispose() }
})

test('scope-and-epoch: a late parent page cannot cross the root epoch or viewer; stale cursor rereads only that parent', async () => {
  const fixture = scopedFixture()
  const root = new TreeSource('main', fixture.transport), child = new TreeSource('a', fixture.transport)
  const closeRoot = root.subscribe(() => {}), closeChild = child.subscribe(() => {})
  try {
    const first = fixture.follows.get('main')!, childFirst = fixture.follows.get('a')!
    first.accept(baseline()); childFirst.accept(baseline('a'))
    assert.equal(root.getSnapshot().snapshot?.nodes.b.capabilities.interrupt, true)
    assert.equal(child.getSnapshot().snapshot?.nodes.b.capabilities.interrupt, false)
    assert.equal(child.getSnapshot().snapshot?.nodes.a.current, true)
    childFirst.accept(baseline())
    assert.equal(child.getSnapshot().status, 'stale', 'a different viewer payload cannot replace its previous approved view')
    assert.equal(child.getSnapshot().snapshot?.currentSessionId, 'a')
    const firstSuccess = root.getSnapshot().lastSuccessAt
    fixture.onPage(async request => fixture.page(request, [request.parentId + ':old'], 1, 'old-a'))
    await root.loadChildren('a'); await root.loadChildren('b'); await root.loadChildren('outside-this-tree')
    assert.equal(root.getSnapshot().snapshot?.nodes['a:old']?.parentId, 'a')
    assert.equal(child.getSnapshot().snapshot?.nodes['a:old'], undefined)
    const before = fixture.calls.length
    const refresh = deferred<ParentRead>()
    fixture.onPage(async request => {
      if (request.cursor) throw Object.assign(new Error('updated'), { code: 'stale-parent', retryable: true })
      assert.equal(request.parentRevision, undefined, 'repair clears the obsolete parent revision too')
      return refresh.promise
    })
    const repairing = root.loadChildren('a', true)
    assert.equal(repairing, root.loadChildren('a', true), 'concurrent Tree and drawer actions share the page request')
    await Promise.resolve(); await Promise.resolve()
    assert.deepEqual(fixture.calls.slice(before), [{ kind: 'children', id: 'a', cursor: 'old-a' }, { kind: 'children', id: 'a' }])
    assert.equal(root.getSnapshot().parents?.get('a')?.status, 'stale')
    assert.equal(root.getSnapshot().parents?.get('b')?.status, 'ready')
    assert.equal(root.getSnapshot().snapshot?.nodes['b:old']?.parentId, 'b')
    refresh.resolve(fixture.page({ viewerSessionId: 'main', rootId: 'main', epoch: 'first-epoch', parentId: 'a' }, ['a:new'], 2))
    await repairing
    assert.equal(root.getSnapshot().snapshot?.nodes['a:old'], undefined)
    assert.equal(root.getSnapshot().snapshot?.nodes['a:new']?.parentId, 'a')
    assert.equal(root.getSnapshot().snapshot?.nodes['b:old']?.parentId, 'b')
    assert.equal(root.getSnapshot().lastSuccessAt, firstSuccess, 'a parent read is not a new first-layer observation')
    const late = deferred<ParentRead>()
    fixture.onPage(async () => late.promise)
    const pending = root.loadChildren('c')
    first.reject({ code: 'collab-disconnected', retryable: true })
    assert.equal(root.getSnapshot().status, 'stale')
    assert.ok(root.getSnapshot().snapshot?.nodes['b:old'])
    first.accept(baseline('main', { epoch: 'rebuilt-epoch', revision: 1 }))
    late.resolve(fixture.page({ viewerSessionId: 'main', rootId: 'main', epoch: 'first-epoch', parentId: 'c' }))
    await pending
    assert.equal(root.getSnapshot().snapshot?.revision, 1)
    assert.equal(root.getSnapshot().snapshot?.nodes['c-1'], undefined)
    assert.equal(root.getSnapshot().snapshot?.nodes['b:old'], undefined)
    first.reject({ code: 'collab-forbidden', retryable: false })
    assert.equal(root.getSnapshot().status, 'error')
    assert.equal(root.getSnapshot().snapshot, undefined, 'revocation clears the scope, including capabilities')
    first.accept(baseline())
    assert.equal(root.getSnapshot().snapshot, undefined, 'a closed subscription cannot republish')
    assert.equal(child.getSnapshot().snapshot?.currentSessionId, 'a')
  } finally { closeRoot(); closeChild(); root.dispose(); child.dispose() }
})

test('tree-graph-partial-is-not-empty and a 154-node view makes only explicitly scoped requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const fixture = scopedFixture(), source = new TreeSource('main', fixture.transport)
  const releaseTree = source.subscribe(() => {}), releaseDrawer = source.subscribe(() => {})
  try {
    const feed = fixture.follows.get('main')!
    feed.accept(baseline('main', { state: 'indexing', partial: true,
      nodes: { main: treeNode('main') }, children: [{ ...descriptor('main', 0), childCount: undefined, hasChildren: 'unknown' }] }))
    assert.equal(source.getSnapshot().status, 'partial')
    assert.equal(source.getSnapshot().confirmedEmpty, false)
    assert.equal(source.getSnapshot().snapshot?.nodes.main.id, 'main')
    feed.accept(baseline('main', { revision: 11 }))
    assert.equal(source.getSnapshot().status, 'ready')
    assert.equal(Object.keys(source.getSnapshot().snapshot!.nodes).length, 4)
    const view = source.getSnapshot()
    t.mock.timers.tick(30_000)
    assert.equal(source.getSnapshot(), view, 'Graph is another read of the same store, not a subscription mode')
    assert.deepEqual(fixture.calls, [{ kind: 'first', id: 'main' }])
    fixture.onPage(async request => fixture.page(request, Array.from({ length: 50 }, (_, i) => `${request.parentId}-${i}`)))
    for (const id of ['a', 'b', 'c']) await source.loadChildren(id)
    assert.equal(Object.keys(source.getSnapshot().snapshot!.nodes).length, 154)
    assert.equal((await source.readDetail('b', new AbortController().signal))?.detailRevision, 2)
    assert.equal((await source.readQuestions(new AbortController().signal))?.partial, false)
    const replacementDrawer = source.subscribe(() => {})
    releaseTree(); releaseDrawer(); t.mock.timers.tick(300_000)
    assert.deepEqual(fixture.calls, [{ kind: 'first', id: 'main' }, { kind: 'children', id: 'a' }, { kind: 'children', id: 'b' },
      { kind: 'children', id: 'c' }, { kind: 'detail', id: 'b' }, { kind: 'questions', id: 'main' }])
    feed.accept(baseline('main', { epoch: 'empty-rebuilt-epoch', revision: 1, nodes: { main: treeNode('main') }, children: [descriptor('main', 0)] }))
    assert.equal(source.getSnapshot().confirmedEmpty, true)
    feed.reject({ code: 'collab-disconnected', retryable: true })
    assert.equal(source.getSnapshot().confirmedEmpty, false, 'stale empty is not confirmed empty')
    replacementDrawer()
    assert.equal(fixture.follows.size, 0)
  } finally { releaseTree(); releaseDrawer(); source.dispose() }
})

class StateFixture extends Service {
  readonly subscriptions: string[] = []
  readonly retries: string[] = []
  private readonly changes = new Map<string, () => void>()
  private readonly states = new Map<string, unknown>()
  constructor(ctx: Context) { super(ctx, 'hostStateStore') }
  observe(key: { kind: string; scope: string }) {
    const id = `${key.kind}|${key.scope}`
    return {
      getSnapshot: () => this.states.get(id) ?? { state: 'loading' },
      subscribe: (change: () => void) => {
        this.subscriptions.push(id); this.changes.set(id, change)
        return () => { this.changes.delete(id) }
      },
    }
  }
  retry(key: { kind: string; scope: string }) { this.retries.push(`${key.kind}|${key.scope}`) }
  publish(id: string, state: unknown) { this.states.set(id, state); this.changes.get(id)?.() }
}

test('browser tree service follows only the shared state owner, with badge and tree navigation independent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection); await ctx.plugin(StateFixture); await ctx.plugin(Workspace); await ctx.plugin(CollaborationClient)
    const client = ctx.get('hypoCollaboration') as CollaborationClient
    const state = ctx.get('hostStateStore')
    assert.ok(state instanceof StateFixture)
    const connection = ctx.get('connection') as Connection
    const badge = client.treeBadgeSource('main')!
    const stopBadge = badge.subscribe(() => {})
    assert.deepEqual(state.subscriptions, ['collab.badge|main'])
    state.publish('collab.badge|main', { state: 'ready', value: { epoch: 'a', revision: 2, total: 1, running: 1, decisions: 0, partial: false, state: 'ready' } })
    assert.equal(badge.getSnapshot().value?.running, 1)
    const taskTree = client.treeSource('main')!, taskGraph = client.treeSource('main')!, drawer = client.treeSource('main')!
    assert.equal(taskTree, taskGraph); assert.equal(taskTree, drawer)
    const closeTree = taskTree.subscribe(() => {}), closeDrawer = drawer.subscribe(() => {})
    const first = baseline('main', { nodes: snapshot.nodes, children: [descriptor('main', 1), descriptor('child', 0)] })
    state.publish('collab.first|main', { state: 'ready', value: first })
    await client.treeActions('main').openSession('child')
    assert.deepEqual((ctx.get('uiWorkspace') as Workspace).opened, [snapshot.nodes.child.childAddress])
    t.mock.timers.tick(300_000)
    assert.deepEqual(state.subscriptions, ['collab.badge|main', 'collab.first|main'])
    assert.deepEqual(connection.calls.map(call => call.method), [], 'no unary first, old tree, runtime, workflow, or detail requests')
    state.publish('collab.first|main', { state: 'stale', value: first })
    assert.equal(taskGraph.getSnapshot().status, 'stale')
    assert.equal((await client.treeActions('main').openSession('child')).ok, false)
    assert.equal(badge.getSnapshot().status, 'ready')
    taskTree.retry()
    assert.deepEqual(state.retries, ['collab.first|main'])
    state.publish('collab.first|main', { state: 'ready', value: first })
    assert.equal(drawer.getSnapshot().status, 'ready')
    state.publish('collab.first|main', { state: 'forbidden', value: first })
    assert.equal(drawer.getSnapshot().snapshot, undefined)
    closeTree(); closeDrawer(); stopBadge()
  } finally { await ctx.fiber.dispose() }
})

test('a pushed parent revision reads only the held parent, once, across Task and drawer releases', async () => {
  const fixture = scopedFixture(), source = new TreeSource('main', fixture.transport)
  const unsubscribe = source.subscribe(() => {})
  try {
    const feed = fixture.follows.get('main')!
    feed.accept(baseline())
    const treeHold = source.retainParent('a'), drawerHold = source.retainParent('a')
    await source.loadChildren('a'); await source.loadChildren('b')
    treeHold(); treeHold()
    const changes = baseline('main', { revision: 11, children: [descriptor('main', 3), ...['a', 'b', 'c'].map(id => descriptor(id, 50, 2))] })
    const reading = deferred<ParentRead>()
    fixture.onPage(async () => reading.promise)
    const start = fixture.calls.length
    feed.accept(changes)
    feed.accept({ ...changes, revision: 12 })
    assert.equal(source.getSnapshot().parents?.get('a')?.status, 'stale')
    assert.equal(source.getSnapshot().parents?.get('b')?.status, 'stale')
    assert.deepEqual(fixture.calls.slice(start), [{ kind: 'children', id: 'a' }])
    reading.resolve(fixture.page({ viewerSessionId: 'main', rootId: 'main', epoch: 'first-epoch', parentId: 'a' }, ['a:new'], 2))
    await source.loadChildren('a')
    assert.equal(source.getSnapshot().parents?.get('a')?.status, 'ready')
    assert.equal(source.getSnapshot().snapshot?.nodes['a:new'].parentId, 'a')
    assert.equal(source.getSnapshot().parents?.get('b')?.status, 'stale')
    drawerHold()
    feed.accept({ ...changes, revision: 13, children: [descriptor('main', 3), ...['a', 'b', 'c'].map(id => descriptor(id, 50, 3))] })
    assert.deepEqual(fixture.calls.slice(start), [{ kind: 'children', id: 'a' }], 'last visible view released the parent')
  } finally { unsubscribe(); source.dispose() }
})

test('unretained parents become stale without network reads until explicitly reopened', async () => {
  const fixture = scopedFixture(), source = new TreeSource('main', fixture.transport)
  const unsubscribe = source.subscribe(() => {})
  try {
    const feed = fixture.follows.get('main')!
    feed.accept(baseline())
    await source.loadChildren('b')
    const start = fixture.calls.length
    feed.accept(baseline('main', { revision: 11, children: [descriptor('main', 3), descriptor('a', 50, 2), descriptor('b', 50, 2), descriptor('c', 50)] }))
    assert.equal(source.getSnapshot().parents?.get('b')?.status, 'stale')
    assert.deepEqual(fixture.calls.slice(start), [])
    fixture.onPage(async request => fixture.page(request, ['b:new'], 2))
    await source.loadChildren('b')
    assert.deepEqual(fixture.calls.slice(start), [{ kind: 'children', id: 'b' }])
    assert.equal(source.getSnapshot().parents?.get('b')?.status, 'ready')
    assert.equal(source.getSnapshot().snapshot?.nodes['b:new'].parentId, 'b')
  } finally { unsubscribe(); source.dispose() }
})
