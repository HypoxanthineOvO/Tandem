/** Approved GRAPH-SPEC: branch/nest geometry selection, shared folding and immediate local details. */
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
for (const [width, mode] of [[360, 'branch'], [960, 'nest']] as const) {
  async function mount() {
    vi.stubGlobal('ResizeObserver', class { constructor(private listener: (entries: unknown[]) => void) {} observe() { this.listener([{ contentRect: { width } }]) } disconnect() {} })
    return renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: undefined, active: false, view: 'graph' }))
  }
  it(`${width}: selects ${mode} without the old canvas controls`, async () => { const view = await mount(); expect(view.container.querySelector(`[data-graph-mode="${mode}"]`)).not.toBeNull(); expect(view.container.querySelector('[data-graph-canvas]')).toBeNull(); view.unmount() })
  it(`${width}: keeps delegated parentage and clean display names`, async () => { const view = await mount(); const root = view.container.querySelector('[role="tree"]')!; expect(root.textContent).not.toContain('explore/hard'); expect(root.querySelector('[data-node-anchor="active"]')?.getAttribute('aria-level')).toBe('3'); view.unmount() })
  it(`${width}: running precedes failed and completed folds`, async () => { const view = await mount(); const ids = [...view.container.querySelectorAll('[data-node-anchor]')].map(item => item.getAttribute('data-node-anchor')); expect(ids).toEqual(['root', 'mgr', 'active', 'failed']); expect(view.container.querySelector('[data-collab-fold]')?.textContent).toContain('1 个已完成'); view.unmount() })
  it(`${width}: opens the card locally, and toggles it closed`, async () => { const view = await mount(); const row = view.container.querySelector('[data-node-anchor="active"]') as HTMLElement; await act(async () => row.click()); expect(document.querySelector('[data-collab-detail="active"]')).not.toBeNull(); await act(async () => row.click()); expect(document.querySelector('[data-collab-detail="active"]')).toBeNull(); view.unmount() })
  it(`${width}: expands and collapses the shared finished group`, async () => { const view = await mount(); const fold = view.container.querySelector('[data-collab-fold]') as HTMLElement; await act(async () => fold.click()); expect(view.container.querySelector('[data-node-anchor="old"]')).not.toBeNull(); await act(async () => fold.click()); expect(view.container.querySelector('[data-node-anchor="old"]')).toBeNull(); view.unmount() })
}
it('persists graph default and auto-fold off, and exposes them again after remount', async () => {
  saveCollabPreferences({ view: 'graph', autoFold: false });
  expect(readCollabPreferences()).toEqual({ view: 'graph', autoFold: false });
  const view = renderRoot(createElement(CollabSettings));
  expect((view.container.querySelector('select') as HTMLSelectElement).value).toBe('graph');
  expect((view.container.querySelector('input') as HTMLInputElement).checked).toBe(false);
  view.unmount();
  const panel = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: undefined, active: false, view: 'tree' }));
  expect(panel.container.querySelector('[data-node-anchor="old"]')).not.toBeNull();
  panel.unmount();
})

it('742px border-box stays nested when mode padding changes content width from 724px to 714px', async () => {
  let notify!: (entries: unknown[]) => void;
  vi.stubGlobal('ResizeObserver', class { constructor(listener: (entries: unknown[]) => void) { notify = listener } observe() { notify([{ contentRect: { width: 724 }, borderBoxSize: [{ inlineSize: 742 }] }]) } disconnect() {} });
  const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: undefined, active: false, view: 'graph' }));
  expect(view.container.querySelector('[data-graph-mode]')?.getAttribute('data-graph-mode')).toBe('nest');
  await act(async () => notify([{ contentRect: { width: 714 }, borderBoxSize: [{ inlineSize: 742 }] }]));
  expect(view.container.querySelector('[data-graph-mode]')?.getAttribute('data-graph-mode')).toBe('nest');
  await act(async () => notify([{ contentRect: { width: 714 }, borderBoxSize: [{ inlineSize: 742 }] }]));
  expect(view.container.querySelector('[data-graph-mode]')?.getAttribute('data-graph-mode')).toBe('nest');
  view.unmount();
});
