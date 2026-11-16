// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { AgentRuntimeCard } from '../src/client/AgentRuntimeCard.tsx'
import { AgentModelLine, AgentRuntimeDetails } from '../src/client/AgentModelLine.tsx'
import { renderRoot, setupReactAct } from './test-utils.ts'
import type { TasksAgentNode } from '../src/client/tasks-model.ts'
setupReactAct()
const node: TasksAgentNode = { kind: 'agent', id: 'child', parentId: 'parent', label: 'Implement verification', state: 'running', activity: 'running', current: false, depth: 1,
  runtime: { sessionId: 'child', history: [], assigned: { provider: 'devin', model: 'gemini-4-argon' }, configured: { provider: 'devin', model: 'unused-model' }, actual: { provider: 'openai-codex', model: 'gpt-6-1-sol', reasoningEffort: 'medium' }, role: { id: 'tester', label: '测试实现', source: 'agent-preset/selected' }, lastTool: { name: 'Shell', status: 'running' }, lastUpdate: 'Running contract tests', requestCount: 3 } }
it('keeps assignment and current route distinct while progress opens details', () => {
  const open = vi.fn(), info = vi.fn()
  const view = renderRoot(createElement(AgentRuntimeCard, { node, onOpen: open, onInfo: info, onOpenTask: vi.fn() }))
  expect(view.container.querySelector('[data-assigned-model]')?.textContent).toBe('gemini-4-argon')
  expect(view.container.textContent).toMatch(/Assigned model|分配模型/)
  expect(view.container.textContent).toMatch(/Assigned|分配/)
  const badge = view.container.querySelector('[data-current-model]')!
  expect(badge.textContent).toBe('gpt-6-1-sol')
  expect(badge.getAttribute('aria-label')).toContain('openai-codex · medium')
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
  expect(view.container.querySelector('[data-current-model]')?.textContent).toBe('gpt-6-1-sol')
  view.unmount()
})
it('shows assignment before the first request without inventing a current model', () => {
  const view = renderRoot(createElement(AgentModelLine, { runtime: { sessionId: 'child', assigned: node.runtime!.assigned, history: [] } }))
  expect(view.container.querySelector('[data-assigned-model]')?.textContent).toBe('gemini-4-argon')
  expect(view.container.textContent).toMatch(/Assigned|分配/)
  expect(view.container.querySelector('[data-current-model]')).toBeNull(); view.unmount()
})
it('keeps channel history collapsed in details and out of the compact card', () => {
  const runtime = { ...node.runtime!, history: [
    { sessionId: 'child', at: 1, reasonCode: 'QUOTA_EXHAUSTED', previous: { provider: 'kimi-coding', model: 'k3.1-pro' }, actual: { provider: 'vsplab', model: 'k3.1-pro' } },
    { sessionId: 'child', kind: 'retry', at: 2, reasonCode: 'NETWORK_UNAVAILABLE', previous: { provider: 'openai-codex', model: 'hidden-retry-model' }, actual: { provider: 'openai-codex', model: 'hidden-retry-model' } },
    { sessionId: 'parent', at: 2, reasonCode: 'PROVIDER_FAILURE', previous: { provider: 'devin', model: 'foreign-model' }, actual: node.runtime!.actual! },
  ] }
  const card = renderRoot(createElement(AgentRuntimeCard, { node: { ...node, runtime }, onOpen: vi.fn(), onInfo: vi.fn(), onOpenTask: vi.fn() }))
  expect(card.container.textContent).not.toContain('vsplab'); card.unmount()
  const details = renderRoot(createElement(AgentRuntimeDetails, { runtime }))
  expect(details.container.querySelector('details')?.open).toBe(false)
  expect(details.container.querySelector('ol')?.textContent).toContain('kimi-coding')
  expect(details.container.querySelector('ol')?.textContent).toContain('vsplab')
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
