/**
 * Collaboration tree contract: the native adapter (idle vs done, real
 * lineage, unknown model, capabilities), the pure tree derivation (strict
 * parent/child order, active-first stable sort, fold of done/cancelled
 * leaves that never hides a branch with live work, dependency text), the
 * question batches and the inspection one-liner.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { attachLocale } from '../src/client/locales.ts'
import { nativeSnapshotFrom } from '../src/client/collab/native-adapter.ts'
import {
  buildCollabTree, canStop, collabCounts, healthSummary, openQuestions, questionBatches, visibleItems,
  snapshotStale, COLLAB_STALE_MS,
  type CollabAgentItem, type CollabItem,
} from '../src/client/collab/collab-model.ts'
import { clockTimeSeconds, dependencyText, healthLine } from '../src/client/collab/labels.ts'
import type { CollabNode, CollabQuestion, CollabSnapshot } from '../src/client/collab/collab-snapshot.ts'
import type { SidebarSubagentCatalogEntry } from '../src/context-types.ts'
import type { SubagentCatalogView } from '../src/client/subagent-catalog.ts'

const zhLocale = { getSnapshot: () => ({ active: 'zh' }), subscribe: () => () => {}, register: () => () => {} }
afterEach(() => { attachLocale(undefined) })

function entry(id: string, mode: SidebarSubagentCatalogEntry['mode'], createdAt = 0, label?: string): SidebarSubagentCatalogEntry {
  return { id, mode, createdAt, ...(label === undefined ? {} : { label }) }
}
function catalog(entries: SidebarSubagentCatalogEntry[]): SubagentCatalogView {
  return { entries, state: 'ready', error: null }
}

function native(over: Partial<Parameters<typeof nativeSnapshotFrom>[0]> = {}): CollabSnapshot {
  return nativeSnapshotFrom({
    byId: {
      root: { id: 'root', displayTitle: 'Main', running: false },
      once: { id: 'once', displayTitle: 'once', origin: 'subagent', parentId: 'root', running: false },
      resident: { id: 'resident', displayTitle: 'resident', origin: 'subagent', parentId: 'root', running: false },
      live: { id: 'live', displayTitle: 'live', origin: 'subagent', parentId: 'resident', running: true },
    },
    catalogs: {
      root: catalog([entry('once', 'one-shot', 1), entry('resident', 'continuable', 2, 'Resident')]),
      resident: catalog([entry('live', 'one-shot', 3)]),
      once: catalog([]),
      live: catalog([]),
    },
    rootId: 'root',
    currentSessionId: 'root',
    live: {},
    runs: [],
    teamMembers: [],
    runtime: {},
    now: 10_000,
    canSend: false,
    canInterrupt: true,
    ...over,
  })
}

describe('native adapter', () => {
  it('keeps external catalog leaves unknown without parent receipts and never offers local Session actions', () => {
    const snapshot = native({ catalogs: { root: catalog([entry('external', 'external', 1, 'External')]) }, canSend: true })
    expect(snapshot.nodes.external?.state).toBe('unknown')
    expect(snapshot.nodes.external?.backend.kind).toBe('external')
    expect(snapshot.nodes.external?.capabilities).toEqual({ open: false, send: false, interrupt: false })
    expect(snapshot.nodes.external?.childAddress).toBeUndefined()
  })
  it('keeps a stopped child idle without terminal evidence — one-shot included', () => {
    const snapshot = native()
    // A one-shot that stopped has no delivery record in the native feeds: an
    // interrupted child must not read as finished.
    expect(snapshot.nodes.once?.state).toBe('idle')
    // A resident child with a running child below reads as waiting on children.
    expect(snapshot.nodes.resident?.state).toBe('waiting-children')
    expect(snapshot.nodes.live?.state).toBe('running')
    // The main session between turns is idle, never done.
    const quiet = native({ byId: { root: { id: 'root', displayTitle: 'Main' }, resident: { id: 'resident', displayTitle: 'r', origin: 'subagent', parentId: 'root' } },
      catalogs: { root: catalog([entry('resident', 'continuable')]), resident: catalog([]) } })
    expect(quiet.nodes.resident?.state).toBe('unknown')
    expect(quiet.nodes.root?.state).toBe('idle')
    expect(quiet.nodes.root?.kind).toBe('main')
  })

  it('settles catalog children from trusted workflow outcomes and keeps the real parent', () => {
    const ids = ['ok', 'bad', 'stopped', 'open']
    const snapshot = native({
      byId: {
        root: { id: 'root', displayTitle: 'Main' },
        ...Object.fromEntries(ids.map(id => [id, { id, displayTitle: id, origin: 'subagent' as const, parentId: 'root', running: false }])),
      },
      catalogs: { root: catalog(ids.map((id, index) => entry(id, 'one-shot', index))), ...Object.fromEntries(ids.map(id => [id, catalog([])])) },
      runs: [{
        runId: 'run-1', name: 'audit', originSessionId: 'root', status: 'completed', startedSeq: 1, startedAt: 0,
        phases: [{ title: 'p', members: [
          { seq: 1, label: 'ok', childId: 'ok', outcome: 'completed' },
          { seq: 2, label: 'bad', childId: 'bad', outcome: 'failed' },
          { seq: 3, label: 'stopped', childId: 'stopped', outcome: 'cancelled' },
          { seq: 4, label: 'open', childId: 'open' },
        ] }],
      }],
    })
    expect(snapshot.nodes.ok?.state).toBe('done')
    expect(snapshot.nodes.bad?.state).toBe('error')
    expect(snapshot.nodes.stopped?.state).toBe('cancelled')
    // A member without a recorded outcome that is not running: no evidence → idle.
    expect(snapshot.nodes.open?.state).toBe('idle')
    // Re-parented under the run visually, but the real parent stays.
    for (const id of ids) expect(snapshot.nodes[id]?.parentId).toBe('root')
  })

  it('does not treat VSP route status as lifecycle; typed stop receipts are independent', () => {
    const withStatus = (status: string): CollabSnapshot => native({
      byId: {
        root: { id: 'root', displayTitle: 'Main' },
        resident: { id: 'resident', displayTitle: 'resident', origin: 'subagent', parentId: 'root', running: false },
      },
      catalogs: { root: catalog([entry('resident', 'continuable', 1, 'Resident')]), resident: catalog([]) },
      runtime: { resident: { sessionId: 'resident', history: [], status } },
    })
    expect(withStatus('completed').nodes.resident?.state).toBe('idle')
    expect(withStatus('completed').nodes.resident?.state).not.toBe('done')
    expect(withStatus('error').nodes.resident?.state).toBe('idle')
    expect(withStatus('cancelled').nodes.resident?.state).toBe('idle')
    expect(native({ live: { once: { lifecycle: { status: 'cancelled', source: 'turn/end' } } } }).nodes.once?.state).toBe('cancelled')
    expect(native({ live: { once: { lifecycle: { status: 'unknown', source: 'unverified' } } } }).nodes.once?.state).toBe('unknown')
  })

  it('keeps the real lineage and the source marker', () => {
    const snapshot = native()
    expect(snapshot.source).toBe('native')
    expect(snapshot.nodes.live?.parentId).toBe('resident')
    expect(snapshot.nodes.root?.parentId).toBeUndefined()
    expect(snapshot.questions).toEqual([])
  })

  it('never fills a missing actual model from configured/assigned routes', () => {
    const snapshot = native({
      runtime: {
        once: { sessionId: 'once', history: [], configured: { provider: 'devin', model: 'swe-2' }, assigned: { provider: 'openai-codex', model: 'gpt-6-astra' } },
        live: { sessionId: 'live', history: [], actual: { provider: 'anthropic', model: 'claude-opus-5-5' } },
        resident: { sessionId: 'resident', history: [], unavailable: true },
      },
    })
    expect(snapshot.nodes.once?.runtime?.actual).toBeUndefined()
    expect(snapshot.nodes.live?.runtime?.actual?.model).toBe('claude-opus-5-5')
    expect(snapshot.nodes.resident?.partial).toEqual(['runtime'])
  })

  it('grants interrupt only to the direct parent', () => {
    const snapshot = native({ currentSessionId: 'resident' })
    expect(snapshot.nodes.live?.capabilities.interrupt).toBe(true)
    expect(snapshot.nodes.once?.capabilities.interrupt).toBe(false)
    expect(snapshot.nodes.root?.capabilities.interrupt).toBe(false)
    expect(snapshot.nodes.live?.capabilities.send).toBe(false)
    // …and never when the actions in use cannot interrupt at all.
    expect(native({ currentSessionId: 'resident', canInterrupt: false }).nodes.live?.capabilities.interrupt).toBe(false)
  })

  it('marks running and waiting nodes for the inspection line, nothing else', () => {
    const snapshot = native()
    expect(snapshot.nodes.live?.health?.state).toBe('working')
    expect(snapshot.nodes.resident?.health?.state).toBe('waiting')
    expect(snapshot.nodes.once?.health).toBeUndefined()
    // Main waits on its running grandchild too.
    expect(snapshot.nodes.root?.state).toBe('waiting-children')
    expect(healthSummary(snapshot)).toMatchObject({ working: 1, waiting: 2 })
    expect(healthSummary(snapshot).at).toBeUndefined()
  })
})

function node(id: string, over: Partial<CollabNode> = {}): CollabNode {
  return {
    id, kind: 'worker', label: id, state: 'idle', backend: { kind: 'native' }, activity: [],
    capabilities: { open: true, send: true, interrupt: false }, startedAt: 0, ...over,
  }
}

function snapshot(nodes: CollabNode[], over: Partial<CollabSnapshot> = {}): CollabSnapshot {
  return {
    revision: 1, at: 0, rootId: 'root', currentSessionId: 'root', source: 'host', questions: [],
    nodes: Object.fromEntries(nodes.map(item => [item.id, item])), ...over,
  }
}

function ids(items: CollabItem[]): string[] {
  return items.map(item => (item.kind === 'agent' ? item.node.id : item.id))
}

describe('collab tree', () => {
  const root = node('root', { kind: 'main' })

  it('orders strictly by parent, active first, stable within a rank', () => {
    const tree = buildCollabTree(snapshot([
      root,
      node('b-idle', { parentId: 'root', startedAt: 1 }),
      node('c-run', { parentId: 'root', state: 'running', startedAt: 2 }),
      node('a-run', { parentId: 'root', state: 'running', startedAt: 3 }),
      node('d-ask', { parentId: 'root', state: 'asking-parent', startedAt: 4 }),
      node('kid', { parentId: 'b-idle', state: 'running', startedAt: 5 }),
    ]), { expandedFolds: new Set() })!
    expect(ids(tree.children)).toEqual(['d-ask', 'c-run', 'a-run', 'b-idle'])
    const idle = tree.children[3] as CollabAgentItem
    expect(ids(idle.children)).toEqual(['kid'])
    expect(tree.askingChildren).toBe(1)
    expect(tree.runningDescendants).toBe(3)
  })

  it('folds done/cancelled leaves, keeps idle/error, and never hides a branch with live work', () => {
    const tree = buildCollabTree(snapshot([
      root,
      node('done-1', { parentId: 'root', state: 'done', startedAt: 1 }),
      node('gone', { parentId: 'root', state: 'cancelled', startedAt: 2 }),
      node('failed', { parentId: 'root', state: 'error', startedAt: 3 }),
      node('rest', { parentId: 'root', state: 'idle', startedAt: 4 }),
      node('done-parent', { parentId: 'root', state: 'done', startedAt: 5 }),
      node('still', { parentId: 'done-parent', state: 'running', startedAt: 6 }),
    ]), { expandedFolds: new Set() })!
    expect(ids(tree.children)).toEqual(['rest', 'failed', 'done-parent', 'fold:root'])
    const fold = tree.children[3]!
    expect(fold).toMatchObject({ kind: 'fold', doneCount: 1, cancelledCount: 1, memberIds: ['done-1', 'gone'] })
    const opened = buildCollabTree(snapshot([root, node('done-1', { parentId: 'root', state: 'done' })]), { expandedFolds: new Set(['fold:root']) })!
    expect(ids(opened.children)).toEqual(['done-1', 'fold:root'])
  })

  it('never folds the current session', () => {
    const tree = buildCollabTree(snapshot([root, node('me', { parentId: 'root', state: 'done' })], { currentSessionId: 'me' }), { expandedFolds: new Set() })!
    expect(ids(tree.children)).toEqual(['me'])
  })

  it('writes unmet sibling dependencies as text', () => {
    attachLocale(zhLocale)
    const tree = buildCollabTree(snapshot([
      root,
      node('a', { parentId: 'root', state: 'running', startedAt: 1 }),
      node('b', { parentId: 'root', state: 'running', startedAt: 2 }),
      node('review', { parentId: 'root', state: 'queued', startedAt: 3, dependsOn: ['a', 'b'] }),
      node('late', { parentId: 'root', state: 'queued', startedAt: 4, dependsOn: ['a'] }),
    ]), { expandedFolds: new Set() })!
    const byId = new Map(visibleItems(tree).flatMap(item => (item.kind === 'agent' ? [[item.node.id, item] as const] : [])))
    expect(dependencyText(byId.get('review')!.dependency!)).toBe('等上面2个')
    expect(dependencyText(byId.get('late')!.dependency!)).toBe('等 a')
  })

  it('shows a worker that reports waiting-user as asking its parent', () => {
    const tree = buildCollabTree(snapshot([root, node('w', { parentId: 'root', state: 'waiting-user' })]), { expandedFolds: new Set() })!
    expect((tree.children[0] as CollabAgentItem).node.state).toBe('asking-parent')
  })

  it('enables stop only for the direct parent and only while there is work', () => {
    expect(canStop(node('x', { parentId: 'root', state: 'running', capabilities: { open: true, send: true, interrupt: false } }))).toBe(false)
    expect(canStop(node('x', { parentId: 'root', state: 'running', capabilities: { open: true, send: true, interrupt: true } }))).toBe(true)
    expect(canStop(node('x', { parentId: 'root', state: 'idle', capabilities: { open: true, send: true, interrupt: true } }))).toBe(false)
  })
})

function question(over: Partial<CollabQuestion> & Pick<CollabQuestion, 'questionId'>): CollabQuestion {
  return {
    id: `mgr:call-1:${over.questionId}`, sessionId: 'mgr', callId: 'call-1', askerId: 'mgr', text: over.questionId,
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], multiSelect: false, allowCustom: true,
    createdAt: 1, status: 'open', revision: 1, ...over,
  }
}

describe('decision queue model', () => {
  it('groups one call into one batch and counts every pending question', () => {
    const questions = [
      question({ questionId: 'q1' }),
      question({ questionId: 'q2', status: 'partial' }),
      question({ questionId: 'q3', callId: 'call-0', id: 'x', status: 'answered', answer: { selected: ['a'], at: 5 } }),
      question({ questionId: 'q4', callId: 'call-2', id: 'y', status: 'continued', createdAt: 0 }),
    ]
    const snap = snapshot([node('root', { kind: 'main' }), node('mgr', { parentId: 'root', kind: 'manager', state: 'waiting-user' })], { questions })
    expect(openQuestions(snap).map(item => item.questionId)).toEqual(['q4', 'q1', 'q2'])
    expect(collabCounts(snap)).toMatchObject({ decisions: 3, total: 1 })
    const batches = questionBatches(questions)
    expect(batches.map(batch => [batch.callId, batch.pending, batch.questions.length])).toEqual([
      ['call-2', true, 1], ['call-1', true, 2], ['call-0', false, 1],
    ])
  })
})

describe('inspection one-liner', () => {
  it('reads like the design: working · retrying · inspected at', () => {
    attachLocale(zhLocale)
    const at = new Date(2026, 10, 7, 14, 30).getTime()
    const snap = snapshot([
      node('root', { kind: 'main', state: 'running', health: { state: 'working' } }),
      ...['a', 'b', 'c'].map(id => node(id, { parentId: 'root', state: 'running', health: { state: 'working' } })),
      node('r', { parentId: 'root', state: 'running', health: { state: 'retrying', retry: { attempt: 2 } } }),
      node('d', { parentId: 'root', state: 'done', health: { state: 'abnormal' } }),
      node('quiet', { parentId: 'root', state: 'idle', health: { state: 'working' } }),
    ], { inspection: { at } })
    expect(healthLine(healthSummary(snap))).toBe('4 个节点正常工作 · 1 个等重试 · 14:30 巡检')
    // An idle node the inspection flags as stalled / recovering still counts.
    const flagged = { ...snap, nodes: { ...snap.nodes,
      s1: node('s1', { parentId: 'root', state: 'idle', health: { state: 'abnormal' } }),
      s2: node('s2', { parentId: 'root', state: 'idle', health: { state: 'recovering' } }) } }
    expect(healthSummary(flagged)).toMatchObject({ abnormal: 1, recovering: 0, working: 4 })
  })

  it('never claims "no work" from zero inspection counts: real activity or neutral copy', () => {
    attachLocale(zhLocale)
    // Before the first inspection pass, running/waiting nodes exist without health rows.
    const active = snapshot([
      node('root', { kind: 'main', state: 'running' }),
      node('run', { parentId: 'root', state: 'running' }),
      node('wait', { parentId: 'root', state: 'waiting-children' }),
    ])
    expect(healthSummary(active).active).toBe(3)
    expect(healthLine(healthSummary(active))).toBe('2 个运行中 · 1 个等待中 · 巡检未接入')
    // 0 running + 2 waiting never contradicts "0 running" in header.
    const waitingOnly = snapshot([
      node('root', { kind: 'main', state: 'waiting-children' }),
      node('mgr', { parentId: 'root', kind: 'manager', state: 'asking-parent' }),
    ])
    expect(healthLine(healthSummary(waitingOnly))).toBe('2 个等待中 · 巡检未接入')
    attachLocale({ getSnapshot: () => ({ active: 'en' }) })
    expect(healthLine(healthSummary(waitingOnly))).toBe('2 waiting · Inspection not connected')
    attachLocale(zhLocale)
    // Nothing active and no inspection source: neutral data wording, never "no work".
    const bare = snapshot([node('root', { kind: 'main', state: 'idle' })])
    expect(healthLine(healthSummary(bare))).toBe('暂无巡检数据')
    // Inspection ran with zero findings: stays an inspection claim.
    const quiet = snapshot([node('root', { kind: 'main', state: 'idle' })], { inspection: { at: new Date(2026, 10, 7, 9, 5).getTime() } })
    expect(healthLine(healthSummary(quiet))).toMatch(/^巡检无异常 · 09:05 巡检$/)
  })
})

describe('data freshness', () => {
  it('marks snapshots older than the stale threshold and keeps fresh ones clean', () => {
    const now = new Date(2026, 10, 7, 14, 30, 12).getTime()
    expect(snapshotStale(undefined, now)).toBeUndefined()
    expect(snapshotStale(snapshot([node('root', { kind: 'main' })], { at: now }), now)).toBeUndefined()
    const at = now - COLLAB_STALE_MS - 1
    expect(snapshotStale(snapshot([node('root', { kind: 'main' })], { at }), now)).toBe(at)
    expect(clockTimeSeconds(at)).toBe('14:29:56')
  })
})
