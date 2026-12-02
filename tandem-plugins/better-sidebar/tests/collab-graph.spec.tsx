/** Tasks graph lanes: one column per level, curved edges coloured by child state, shared and idle folding, immediate local details. */
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { CollabPanel } from '../src/client/collab/CollabPanel.tsx'
import { CollabSettings, readCollabPreferences, saveCollabPreferences } from '../src/client/collab/preferences.tsx'
import { attachLocale } from '../src/client/locales.ts'
import type { CollabNode, CollabSnapshot } from '../src/client/collab/collab-snapshot.ts'
setupReactAct()
beforeEach(() => { localStorage.clear(); attachLocale({ getSnapshot: () => ({ active: 'zh' }) }) })
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); attachLocale(undefined) })
const node = (id: string, parentId: string | undefined, state: CollabNode['state']): CollabNode => ({ id, parentId, kind: parentId ? 'worker' : 'main', label: `${id} [explore/hard:12345678-1234]`, state, startedAt: 0, backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: false, interrupt: false } })
function snapshot(): CollabSnapshot {
  return { revision: 1, at: 1, rootId: 'root', currentSessionId: 'root', source: 'host', questions: [], nodes: Object.fromEntries([
    node('root', undefined, 'running'), { ...node('mgr', 'root', 'waiting-children'), kind: 'manager' as const }, node('old', 'mgr', 'done'), node('active', 'mgr', 'running'), node('failed', 'mgr', 'error'),
  ].map(item => [item.id, item])) }
}
async function mount(width = 360) {
  vi.stubGlobal('ResizeObserver', class { constructor(private listener: (entries: unknown[]) => void) {} observe() { this.listener([{ contentRect: { width } }]) } disconnect() {} })
  return renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: undefined, active: false, view: 'graph' }))
}
it('renders lanes in a horizontally scrolling canvas without the old canvas controls', async () => {
  const view = await mount()
  expect(view.container.querySelector('[data-graph-mode="lanes"]')).not.toBeNull()
  expect(view.container.querySelector('[data-graph-scroll]')).not.toBeNull()
  expect(view.container.querySelector('[data-graph-canvas]')).toBeNull()
  expect([...view.container.querySelectorAll('[data-graph-mode] > span')].map(item => item.textContent)).toEqual(['主线', '直属子代理 · 1', '第 2 级'])
  view.unmount()
})
it('keeps delegated parentage and clean display names', async () => { const view = await mount(); const root = view.container.querySelector('[role="tree"]')!; expect(root.textContent).not.toContain('explore/hard'); expect(root.querySelector('[data-node-anchor="active"]')?.getAttribute('aria-level')).toBe('3'); view.unmount() })
it('running precedes failed and completed folds; edges follow the child state', async () => {
  const view = await mount()
  const ids = [...view.container.querySelectorAll('[data-node-anchor]')].map(item => item.getAttribute('data-node-anchor'))
  expect(ids).toEqual(['root', 'mgr', 'active', 'failed'])
  expect(view.container.querySelector('[data-collab-fold]')?.textContent).toContain('1 个已完成')
  const edges = Object.fromEntries([...view.container.querySelectorAll('path[data-edge]')].map(item => [item.getAttribute('data-to'), item.getAttribute('data-edge')]))
  expect(edges).toEqual({ mgr: 'active', active: 'active', failed: 'error', [view.container.querySelector('[data-collab-fold]')!.getAttribute('data-collab-fold')!]: 'neutral' })
  view.unmount()
})
it('opens the card locally, and toggles it closed', async () => { const view = await mount(); const row = view.container.querySelector('[data-node-anchor="active"]') as HTMLElement; await act(async () => row.click()); expect(document.querySelector('[data-collab-detail="active"]')).not.toBeNull(); await act(async () => row.click()); expect(document.querySelector('[data-collab-detail="active"]')).toBeNull(); view.unmount() })
it('expands and collapses the shared finished group', async () => { const view = await mount(); const fold = view.container.querySelector('[data-collab-fold]') as HTMLElement; await act(async () => fold.click()); expect(view.container.querySelector('[data-node-anchor="old"]')).not.toBeNull(); await act(async () => fold.click()); expect(view.container.querySelector('[data-node-anchor="old"]')).toBeNull(); view.unmount() })
it('groups three or more idle leaf siblings until opened', async () => {
  const base = snapshot()
  const idle = ['p1', 'p2', 'p3'].map(id => node(id, 'root', 'idle'))
  vi.stubGlobal('ResizeObserver', class { constructor(private listener: (entries: unknown[]) => void) {} observe() { this.listener([{ contentRect: { width: 360 } }]) } disconnect() {} })
  const view = renderRoot(createElement(CollabPanel, { snapshot: { ...base, nodes: { ...base.nodes, ...Object.fromEntries(idle.map(item => [item.id, item])) } }, actions: undefined, active: false, view: 'graph' }))
  const group = view.container.querySelector('[data-collab-idle-group]') as HTMLElement
  expect(group.textContent).toContain('3 个待命：')
  expect(view.container.querySelector('[data-node-anchor="p1"]')).toBeNull()
  await act(async () => group.click())
  expect(['p1', 'p2', 'p3'].every(id => view.container.querySelector(`[data-node-anchor="${id}"]`))).toBe(true)
  view.unmount()
})
it('persists graph default and auto-fold off, and exposes them again after remount', async () => {
  saveCollabPreferences({ view: 'graph', autoFold: false });
  expect(readCollabPreferences()).toEqual({ view: 'graph', autoFold: false });
  const view = renderRoot(createElement(CollabSettings));
  expect(view.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^(Graph|图)$/);
  expect(view.container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  view.unmount();
  const panel = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: undefined, active: false, view: 'tree' }));
  expect(panel.container.querySelector('[data-node-anchor="old"]')).not.toBeNull();
  panel.unmount();
})
it('places each sibling below the previous sibling subtree so trunks never overlap', async () => {
  const { LANE_COL_GAP, LANE_COL_W, layoutLanes } = await import('../src/client/collab/collab-lanes.ts')
  expect([LANE_COL_W, LANE_COL_GAP]).toEqual([184, 28])
  const { buildCollabTree } = await import('../src/client/collab/collab-model.ts')
  const nodes = [node('root', undefined, 'running'),
    { ...node('m1', 'root', 'running'), kind: 'manager' as const }, node('a', 'm1', 'running'), node('b', 'm1', 'running'), node('c', 'm1', 'running'),
    { ...node('m2', 'root', 'running'), kind: 'manager' as const }, node('d', 'm2', 'running')]
  const tree = buildCollabTree({ revision: 1, at: 1, rootId: 'root', currentSessionId: 'root', source: 'host', questions: [], nodes: Object.fromEntries(nodes.map(item => [item.id, item])) }, { expandedFolds: new Set() })!
  const layout = layoutLanes(tree, new Set())
  const y = (id: string) => layout.entries.find(entry => entry.id === id)!.y
  expect(y('m2')).toBeGreaterThan(y('c'))
  expect(y('d')).toBe(y('m2'))
})

it('shows expand toggle for unexpanded lazy managers and renders NodeHover on desktop hover in Graph', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver', class { constructor(private listener: (entries: unknown[]) => void) {} observe() { this.listener([{ contentRect: { width: 640 } }]) } disconnect() {} })
  const retainParent = vi.fn(() => () => {})
  const lazySnap: CollabSnapshot = {
    revision: 1, at: 1, rootId: 'root', currentSessionId: 'root', source: 'host', questions: [],
    nodes: {
      root: node('root', undefined, 'running'),
      lazyMgr: {
        ...node('lazyMgr', 'root', 'waiting-children'),
        kind: 'manager',
        lastAction: { kind: 'tool', text: 'Delegating verification tasks', at: 1 },
        runtime: { sessionId: 'lazyMgr', history: [], observedModel: { route: { provider: 'cpa-codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, evidence: 'dispatched' } },
      },
    },
  }
  const parents = new Map([['lazyMgr', { hasChildren: true as const, knownChildCount: 2 }]])
  const view = renderRoot(createElement(CollabPanel, { snapshot: lazySnap, parents, retainParent, actions: undefined, active: true, view: 'graph' }))
  const mgrCard = view.container.querySelector('[data-node-anchor="lazyMgr"]') as HTMLElement
  const toggle = mgrCard.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
  expect(toggle).not.toBeNull()
  expect(toggle.textContent).toBe('▸')
  expect(mgrCard.textContent).toContain('CPA · Codex · GPT 6.2 Sol · High')
  await act(async () => {
    mgrCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    vi.advanceTimersByTime(400)
  })
  const hover = document.querySelector('[data-collab-hover]')
  expect(hover?.textContent).toContain('Delegating verification tasks')
  await act(async () => { toggle.click() })
  expect(retainParent).toHaveBeenCalledWith('lazyMgr')
  view.unmount()
})
