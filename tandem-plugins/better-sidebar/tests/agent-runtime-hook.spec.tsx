// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { useAgentRuntimeDetail, useRuntimeRows } from '../src/client/use-agent-runtime.ts'
import type { AgentRuntime, RuntimeRpc } from '../src/client/agent-runtime.ts'
import { renderRoot, setupReactAct } from './test-utils.ts'
setupReactAct()

function Detail({ rpc, id }: { rpc: RuntimeRpc; id: string }) {
  return createElement('span', {}, useAgentRuntimeDetail(rpc, id, true)?.actual?.model ?? 'pending')
}
it('navigation discards delayed answers for the previous node detail', async () => {
  const pending = new Map<string, (answer: { ok: boolean; value: unknown }) => void>()
  const rpc: RuntimeRpc = { call: (_channel, _method, payload) => new Promise(resolve => {
    pending.set((payload as { sessionIds: string[] }).sessionIds[0]!, resolve)
  }) }
  const view = renderRoot(createElement(Detail, { rpc, id: 'old' }))
  try {
    view.rerender(createElement(Detail, { rpc, id: 'new' }))
    await act(async () => { pending.get('new')!({ ok: true, value: { sessions: [{ sessionId: 'new', history: [], actual: { provider: 'openai-codex', model: 'current-model' } }] } }) })
    expect(view.container.textContent).toBe('current-model')
    await act(async () => { pending.get('old')!({ ok: true, value: { sessions: [{ sessionId: 'old', history: [], actual: { provider: 'devin', model: 'obsolete-model' } }] } }) })
    expect(view.container.textContent).toBe('current-model')
  } finally { view.unmount() }
})
it('one scoped subscription receives dispatch, drops revoked state and schedules no periodic reads', async () => {
  vi.useFakeTimers()
  let snapshot: { state: 'ready' | 'forbidden'; value?: { sessions: AgentRuntime[] } } = { state: 'ready', value: { sessions: [] } }
  const listeners = new Set<() => void>()
  const read = vi.fn(() => snapshot)
  const observe = vi.fn(() => ({ getSnapshot: read, subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } } }))
  const store = { observe }
  function View({ active }: { active: boolean }) {
    const { rows } = useRuntimeRows(store, 'root', active)
    return createElement('span', {}, rows.child?.dispatched?.model ?? 'pending')
  }
  const view = renderRoot(createElement(View, { active: true }))
  try {
    expect(observe).toHaveBeenCalledExactlyOnceWith({ kind: 'vsp.routeVisibility', scope: 'root' })
    const startup = read.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(read).toHaveBeenCalledTimes(startup)
    await act(async () => { await vi.advanceTimersByTimeAsync(270_000) })
    expect(read).toHaveBeenCalledTimes(startup)
    act(() => { snapshot = { state: 'ready', value: { sessions: [{ sessionId: 'child', history: [], dispatched: { provider: 'fixture', model: 'sent' } }] } }; for (const update of listeners) update() })
    expect(view.container.textContent).toBe('sent')
    act(() => { snapshot = { state: 'forbidden' }; for (const update of listeners) update() })
    expect(view.container.textContent).toBe('pending')
    view.rerender(createElement(View, { active: false }))
    expect(listeners.size).toBe(0)
  } finally { view.unmount(); vi.useRealTimers() }
})
