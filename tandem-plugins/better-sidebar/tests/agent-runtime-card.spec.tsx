// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { AgentRuntimeCard } from '../src/client/AgentRuntimeCard.tsx'
import { AgentModelLine, AgentRuntimeDetails } from '../src/client/AgentModelLine.tsx'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { withLiveRoutes } from '../src/client/use-agent-runtime.ts'
import type { CollabSnapshot } from '../src/client/collab/collab-snapshot.ts'
import type { TasksAgentNode } from '../src/client/tasks-model.ts'
setupReactAct()
const node: TasksAgentNode = { kind: 'agent', id: 'child', parentId: 'parent', label: 'Implement verification', state: 'running', activity: 'running', current: false, depth: 1,
  runtime: { sessionId: 'child', history: [], assigned: { provider: 'devin', model: 'gemini-4-argon' }, configured: { provider: 'devin', model: 'unused-model' }, actual: { provider: 'openai-codex', model: 'gpt-6-1-sol', reasoningEffort: 'medium' }, dispatched: { provider: 'openai-codex', model: 'gpt-6-1-sol', reasoningEffort: 'medium' }, role: { id: 'tester', label: '测试实现', source: 'agent-preset/selected' }, lastTool: { name: 'Shell', status: 'running' }, lastUpdate: 'Running contract tests', requestCount: 3 } }
it('keeps assignment and current route distinct while progress opens details', () => {
  const open = vi.fn(), info = vi.fn()
  const view = renderRoot(createElement(AgentRuntimeCard, { node, onOpen: open, onInfo: info, onOpenTask: vi.fn() }))
  expect(view.container.querySelector('[data-assigned-model]')?.textContent).toBe('Gemini 4 Argon')
  expect(view.container.textContent).toMatch(/Assigned model|分配模型/)
  expect(view.container.textContent).toMatch(/Assigned|分配/)
  const badge = view.container.querySelector('[data-current-model]')!
  expect(badge.textContent).toBe('GPT 6.1 Sol')
  expect(badge.getAttribute('aria-label')).toContain('Codex · medium')
  expect(view.container.textContent).not.toContain('unused-model')
  expect(view.container.textContent).not.toContain('3 requests')
  const progress = view.container.querySelector('button[aria-label]') as HTMLButtonElement
  expect(progress.textContent).toContain('Shell · Running contract tests')
  progress.click(); expect(info).toHaveBeenCalledOnce(); expect(open).not.toHaveBeenCalled()
  view.container.querySelectorAll('button')[1]!.click(); expect(open).toHaveBeenCalledOnce()
  view.unmount()
})
it('keeps completed root distinct from still-running descendants and clears missing models', () => {
  const root = { ...node, parentId: undefined, state: 'done' as const, runningDescendants: 2, runtime: { sessionId: 'child', history: [], unavailable: true as const } }
  const view = renderRoot(createElement(AgentRuntimeCard, { node: root, onOpen: vi.fn(), onInfo: vi.fn(), onOpenTask: vi.fn() }))
  expect(view.container.textContent).toMatch(/2/)
  expect(view.container.querySelector('[data-current-model]')).toBeNull()
  expect(view.container.querySelector('[data-running="true"]')).not.toBeNull(); view.unmount()
})
it('does not infer assignment from configured or actual routes', () => {
  const view = renderRoot(createElement(AgentModelLine, { runtime: { ...node.runtime!, assigned: undefined } }))
  expect(view.container.querySelector('[data-assigned-model]')?.textContent).toMatch(/unknown|未知/)
  expect(view.container.textContent).not.toContain('unused-model')
  expect(view.container.querySelector('[data-current-model]')?.textContent).toBe('GPT 6.1 Sol')
  view.unmount()
})
it('shows assignment before the first request without inventing a current model', () => {
  const view = renderRoot(createElement(AgentModelLine, { runtime: { sessionId: 'child', assigned: node.runtime!.assigned, history: [] } }))
  expect(view.container.querySelector('[data-assigned-model]')?.textContent).toBe('Gemini 4 Argon')
  expect(view.container.textContent).toMatch(/Assigned|分配/)
  expect(view.container.querySelector('[data-current-model]')).toBeNull(); view.unmount()
})
it('keeps channel history collapsed in details and out of the compact card', () => {
  const runtime = { ...node.runtime!, history: [
    { sessionId: 'child', at: 1, reasonCode: 'QUOTA_EXHAUSTED', previous: { provider: 'kimi-coding', model: 'k3.1-pro' }, actual: { provider: 'example-relay', model: 'k3.1-pro' } },
    { sessionId: 'child', kind: 'retry', at: 2, reasonCode: 'NETWORK_UNAVAILABLE', previous: { provider: 'openai-codex', model: 'hidden-retry-model' }, actual: { provider: 'openai-codex', model: 'hidden-retry-model' } },
    { sessionId: 'parent', at: 2, reasonCode: 'PROVIDER_FAILURE', previous: { provider: 'devin', model: 'foreign-model' }, actual: node.runtime!.actual! },
  ] }
  const card = renderRoot(createElement(AgentRuntimeCard, { node: { ...node, runtime }, onOpen: vi.fn(), onInfo: vi.fn(), onOpenTask: vi.fn() }))
  expect(card.container.textContent).not.toContain('Example Relay'); card.unmount()
  const details = renderRoot(createElement(AgentRuntimeDetails, { runtime }))
  // H-7: the unified fold control, collapsed by default; opening reveals the list.
  expect(details.container.querySelector('details')).toBeNull()
  const fold = details.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(fold.getAttribute('aria-expanded')).toBe('false')
  act(() => { fold.click() })
  expect(details.container.querySelector('ol')?.textContent).toContain('Moonshot · Kimi Coding')
  expect(details.container.querySelector('ol')?.textContent).toContain('Example Relay')
  expect(details.container.querySelector('ol')?.textContent).toMatch(/Quota exhausted|额度用尽/)
  expect(details.container.textContent).not.toContain('foreign-model'); expect(details.container.textContent).not.toContain('hidden-retry-model'); details.unmount()
})

it('keeps automatic retry and sticky continuation out of routing details', () => {
  const route = node.runtime!.actual!
  const view = renderRoot(createElement(AgentRuntimeDetails, { runtime: {
    sessionId: 'child', assigned: route, actual: route,
    history: [
      { sessionId: 'child', kind: 'retry', at: 1, reasonCode: 'NETWORK_UNAVAILABLE', previous: route, actual: route },
      { sessionId: 'child', kind: 'sticky', at: 2, reasonCode: 'STICKY_FALLBACK', previous: route, actual: route },
    ],
  } }))
  expect(view.container.querySelector('details')).toBeNull()
  view.unmount()
})


it('COL-009: legacy snapshot actual is prepared; current source requires dispatch', () => {
  const route = { provider: 'openai-codex', model: 'gpt-6-1-sol' }
  const old: CollabSnapshot = { revision: 1, at: 100, rootId: 'child', currentSessionId: 'child', source: 'host', questions: [], nodes: {
    child: { id: 'child', kind: 'main', label: 'Child', state: 'running', backend: { kind: 'native' }, startedAt: 1,
      activity: [], capabilities: { open: true, send: false, interrupt: false }, runtime: { sessionId: 'child', history: [], actual: route } },
  } }
  const runtime = withLiveRoutes(old, {})?.nodes.child?.runtime
  expect(runtime?.prepared).toEqual(route)
  expect(runtime?.actual).toBeUndefined()
  expect(old.nodes.child?.runtime?.actual).toEqual(route)
  const oldCard = renderRoot(createElement(AgentModelLine, { runtime }))
  expect(oldCard.container.querySelector('[data-current-model]')).toBeNull(); oldCard.unmount()
  const dispatched = { ...runtime!, dispatched: route, execution: { phase: 'dispatch' as const, dispatched: true, route } }
  const sentCard = renderRoot(createElement(AgentModelLine, { runtime: dispatched }))
  expect(sentCard.container.querySelector('[data-current-model]')?.getAttribute('aria-label')).toMatch(/dispatched|已发出/); sentCard.unmount()
  const actual = { ...dispatched, actual: { provider: 'devin', model: 'gemini-4-argon' } }
  const verifiedCard = renderRoot(createElement(AgentModelLine, { runtime: actual }))
  expect(verifiedCard.container.querySelector('[data-current-model]')?.textContent).toBe('Gemini 4 Argon'); verifiedCard.unmount()
})
