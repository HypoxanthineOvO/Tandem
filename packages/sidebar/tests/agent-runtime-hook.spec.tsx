// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createElement, Profiler } from 'react'
import { act } from 'react-dom/test-utils'
import { useAgentRuntime } from '../src/client/use-agent-runtime.ts'
import type { RuntimeRpc } from '../src/client/agent-runtime.ts'
import { renderRoot, setupReactAct } from './test-utils.ts'
setupReactAct()
function Probe({ rpc, id }: { rpc: RuntimeRpc; id: string }) {
  const rows = useAgentRuntime(rpc, [id], true)
  return createElement('span', {}, rows[id]?.actual?.model ?? 'pending')
}
it('navigation discards delayed answers for the previous topology', async () => {
  const pending = new Map<string, (answer: { ok: boolean; value: unknown }) => void>()
  const rpc: RuntimeRpc = { call: (_channel, _method, payload) => new Promise(resolve => {
    pending.set((payload as { sessionIds: string[] }).sessionIds[0]!, resolve)
  }) }
  const view = renderRoot(createElement(Probe, { rpc, id: 'old' }))
  view.rerender(createElement(Probe, { rpc, id: 'new' }))
  await act(async () => { pending.get('new')!({ ok: true, value: { version: 1, sessions: [{ sessionId: 'new', history: [], actual: { provider: 'openai-codex', model: 'current-model' } }] } }) })
  expect(view.container.textContent).toBe('current-model')
  await act(async () => { pending.get('old')!({ ok: true, value: { version: 1, sessions: [{ sessionId: 'old', history: [], actual: { provider: 'devin', model: 'obsolete-model' } }] } }) })
  expect(view.container.textContent).toBe('current-model'); view.unmount()
})
it('identical runtime polls do not commit another render and unavailable clears actual', async () => {
  vi.useFakeTimers()
  let failure = false
  const rpc: RuntimeRpc = { call: async () => failure ? { ok: false } : { ok: true, value: { version: 1, sessions: [{ sessionId: 'node', history: [], actual: { provider: 'openai-codex', model: 'current-model' } }] } } }
  const commit = vi.fn()
  const view = renderRoot(createElement(Profiler, { id: 'probe', onRender: commit }, createElement(Probe, { rpc, id: 'node' })))
  try {
    await act(async () => { await Promise.resolve() })
    const count = commit.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(commit.mock.calls).toHaveLength(count)
    failure = true
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(view.container.textContent).toBe('pending')
  } finally { view.unmount(); vi.useRealTimers() }
})
