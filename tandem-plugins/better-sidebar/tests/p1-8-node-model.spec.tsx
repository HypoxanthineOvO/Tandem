// @vitest-environment jsdom
/**
 * Stage-1 review P1-8: a task node's "change model" is live for a local node,
 * reads locks from that node Session's own shared route control, opens that
 * Session's shared picker, and is disabled only for an external node without a
 * writer or a real Host lock.
 */
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { CollabPanel } from '../src/client/collab/CollabPanel.tsx'
import { NodeDetail } from '../src/client/collab/NodeDetail.tsx'
import { nodeRouteAccess, type NodeRouteAccess, type NodeRouteControl } from '../src/client/collab/node-route.ts'
import type { CollabNode, CollabSnapshot } from '../src/client/collab/collab-snapshot.ts'
import type { Context } from '../src/context-types.ts'
import { renderRoot, setupReactAct } from './test-utils.ts'
setupReactAct()

function node(id: string, over: Partial<CollabNode> = {}): CollabNode {
  return { id, kind: 'worker', label: id, state: 'running', backend: { kind: 'native' }, activity: [], capabilities: { open: true, send: true, interrupt: false }, startedAt: 0, ...over }
}
function snapshot(nodes: CollabNode[]): CollabSnapshot {
  return { revision: 1, at: 1, rootId: 'root', currentSessionId: 'root', nodes: Object.fromEntries(nodes.map(item => [item.id, item])), questions: [], source: 'host' }
}
function route(locked: 'none' | 'local' | 'inherited' | 'unread'): NodeRouteControl {
  const constraints = locked === 'unread' ? null : {
    locks: locked === 'none' ? [] : [{ axis: 'provider', reasonCode: locked }],
    canChangeModel: locked === 'none', canChangeProvider: locked === 'none',
  }
  const state = { constraints }
  return { store: { getSnapshot: () => state, subscribe: () => () => {} }, refresh: vi.fn(async () => state) }
}
function access(locks: Record<string, 'none' | 'local' | 'inherited' | 'unread'>) {
  const controls = Object.fromEntries(Object.entries(locks).map(([id, lock]) => [id, route(lock)]))
  const routeFor = vi.fn((id: string): NodeRouteControl | undefined => controls[id])
  const changeModel = vi.fn((_node: CollabNode): void => {})
  return { routeFor, changeModel } satisfies NodeRouteAccess
}
const item = (target: CollabNode) => ({ kind: 'agent' as const, node: target, depth: 1, children: [], runningDescendants: 0, activeDescendants: 0, askingChildren: 0 })
const modelButton = (root: ParentNode) => root.querySelector<HTMLButtonElement>('[data-collab-model-change]')!

describe('task node model change', () => {
  it('a local node is enabled, reads its own Session lock, and opens that Session\'s picker', async () => {
    const child = node('child', { parentId: 'root' })
    const routes = access({ child: 'none' })
    const onAction = vi.fn()
    const view = renderRoot(createElement(NodeDetail, { item: item(child), now: 1, snapshot: snapshot([node('root', { kind: 'main' }), child]), actions: undefined, onAction, routes }))
    try {
      expect(routes.routeFor).toHaveBeenCalledWith('child')
      expect(modelButton(view.container).disabled).toBe(false)
      await act(async () => modelButton(view.container).click())
      expect(onAction).toHaveBeenCalledWith('model', child)
    } finally { view.unmount() }
  })

  it('the panel forwards the action to the node route access', async () => {
    const child = node('child', { parentId: 'root' })
    const routes = access({ child: 'none' })
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot([node('root', { kind: 'main' }), child]), actions: undefined, active: true, view: 'tree', routes }))
    try {
      const row = view.container.querySelector<HTMLElement>('[data-node-anchor="child"]')!
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })) })
      const menuItem = document.querySelector<HTMLButtonElement>('[data-collab-menu="child"] [data-collab-model-change]')!
      expect(menuItem.disabled).toBe(false)
      await act(async () => menuItem.click())
      expect(routes.changeModel).toHaveBeenCalledWith(expect.objectContaining({ id: 'child' }))
    } finally { view.unmount() }
  })

  it('only an external node or a real lock disables it, each with its reason', () => {
    const external = node('ext', { parentId: 'root', backend: { kind: 'external', agent: 'pi-acp' } })
    const locked = node('locked', { parentId: 'root' })
    const inherited = node('inh', { parentId: 'root' })
    const unread = node('unread', { parentId: 'root' })
    const routes = access({ locked: 'local', inh: 'inherited', unread: 'unread' })
    const nodes = [node('root', { kind: 'main' }), external, locked, inherited, unread]
    const reason = (target: CollabNode) => {
      const view = renderRoot(createElement(NodeDetail, { item: item(target), now: 1, snapshot: snapshot(nodes), actions: undefined, onAction: vi.fn(), routes }))
      const button = modelButton(view.container)
      const result = { disabled: button.disabled, title: button.getAttribute('title') }
      view.unmount()
      return result
    }
    expect(reason(external)).toEqual({ disabled: true, title: "External agents can't change model here" })
    expect(reason(locked)).toEqual({ disabled: true, title: "This conversation's model is locked" })
    expect(reason(inherited)).toEqual({ disabled: true, title: 'The parent conversation locks the model' })
    // Locks not read yet: allowed — the shared picker re-checks on open.
    expect(reason(unread).disabled).toBe(false)
  })
})

describe('node route access from the client context', () => {
  it('uses the shared route control and picker of the node\'s own Session', () => {
    const routeControlFor = vi.fn(() => route('none'))
    const open = vi.fn()
    const ctx = { get: (name: string) => (name === 'modelDirectories' ? { routeControlFor } : name === 'modelSelectionPresenter' ? { open } : undefined) } as unknown as Context
    const openNode = vi.fn(() => true)
    const result = nodeRouteAccess(ctx, openNode)!
    result.routeFor('child')
    expect(routeControlFor).toHaveBeenCalledWith('child')
    result.changeModel(node('child'))
    expect(open).toHaveBeenCalledWith('child')
    expect(openNode).not.toHaveBeenCalled()
  })

  it('mounts the node conversation first when its picker is not registered yet', async () => {
    vi.useFakeTimers()
    try {
      let registered = false
      const open = vi.fn(() => { if (!registered) throw new Error('modelUnavailable') })
      const ctx = { get: (name: string) => (name === 'modelDirectories' ? { routeControlFor: () => { throw new Error('no scope') } } : name === 'modelSelectionPresenter' ? { open } : undefined) } as unknown as Context
      const openNode = vi.fn(() => { registered = true; return true })
      const result = nodeRouteAccess(ctx, openNode)!
      expect(result.routeFor('child')).toBeUndefined()
      result.changeModel(node('child'))
      expect(openNode).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(100)
      expect(open).toHaveBeenLastCalledWith('child')
      expect(open).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})
