/**
 * Collaboration UI (jsdom): the decision queue (several questions in one
 * call, multi-select, custom text, explicit skip, 已提交 → 已送达), the node
 * menu's permission gating (stop only for the direct parent), click-to-open,
 * the drawer's Escape / mask dismissal, and the Tasks page defaulting to the
 * collaboration tree with the graph still one click away.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { attachLocale } from '../src/client/locales.ts'
import { DecisionQueue } from '../src/client/collab/DecisionQueue.tsx'
import { CollabPanel } from '../src/client/collab/CollabPanel.tsx'
import { ModelTag } from '../src/client/collab/bits.tsx'
import { CollabDrawer, CollabRunBadge, RunBadgeButton } from '../src/client/collab/CollabBadge.tsx'
import { useHostCollab } from '../src/client/collab/collab-source.ts'
import type { CollabDataSource, HypoCollaborationService } from '../src/client/collab/collab-snapshot.ts'
import { SubagentView } from '../src/client/SubagentView.tsx'
import type {
  CollabActions, CollabNode, CollabQuestion, CollabSnapshot,
} from '../src/client/collab/collab-snapshot.ts'
import type { Context, SidebarSessionList } from '../src/context-types.ts'

setupReactAct()

const zhLocale = { getSnapshot: () => ({ active: 'zh' }), subscribe: () => () => {}, register: () => () => {} }
beforeEach(() => { attachLocale(zhLocale); localStorage.clear(); vi.stubGlobal('ResizeObserver', class { constructor(private readonly listener: (entries: unknown[]) => void) {} observe() { this.listener([{ contentRect: { width: 360 } }]) } disconnect() {} }) })
afterEach(() => { attachLocale(undefined); document.body.innerHTML = '' })

function node(id: string, over: Partial<CollabNode> = {}): CollabNode {
  return {
    id, kind: 'worker', label: id, state: 'running', backend: { kind: 'native' }, activity: [],
    capabilities: { open: true, send: true, interrupt: false }, startedAt: 0, ...over,
  }
}

function question(questionId: string, over: Partial<CollabQuestion> = {}): CollabQuestion {
  return {
    id: `mgr:call-1:${questionId}`, sessionId: 'mgr', callId: 'call-1', questionId, askerId: 'mgr',
    text: `问题 ${questionId}`, options: [{ id: 'a', label: '选项 A' }, { id: 'b', label: '选项 B' }],
    multiSelect: false, allowCustom: true, createdAt: 1, status: 'open', revision: 1, ...over,
  }
}

function snapshot(over: Partial<CollabSnapshot> = {}): CollabSnapshot {
  const nodes = [
    node('root', { kind: 'main', capabilities: { open: true, send: false, interrupt: false } }),
    node('mgr', { parentId: 'root', kind: 'manager', label: '插件系统设计', state: 'waiting-user' }),
    node('exec', { parentId: 'mgr', label: 'ACP 接入', role: { id: 'executor', label: 'Executor' } }),
  ]
  return {
    revision: 1, at: 1000, rootId: 'root', currentSessionId: 'root', source: 'host',
    nodes: Object.fromEntries(nodes.map(item => [item.id, item])),
    questions: [], ...over,
  }
}

function actionsSpy(): CollabActions & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    calls,
    openSession: vi.fn(async (id: string) => { calls.push(['open', id]); return { ok: true } }),
    sendMessage: vi.fn(async (id: string, text: string) => { calls.push(['send', id, text]); return { ok: true } }),
    stop: vi.fn(async (id: string) => { calls.push(['stop', id]); return { ok: true } }),
    stageAnswer: vi.fn(async (input) => { calls.push(['stage', input]); return { ok: true } }),
    answerQuestions: vi.fn(async (batch) => { calls.push(['answer', batch]); return { ok: true } }),
  }
}

function button(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find(item => item.textContent?.includes(text))
  if (!found) throw new Error(`no button "${text}"`)
  return found as HTMLButtonElement
}

it('shows friendly model names and marks a real fallback but not a pool account allocation', () => {
  const assigned = { provider: 'anthropic', model: 'claude-opus-5-5' }
  const actual = { provider: 'anthropic', model: 'claude-opus-5-5', account: 'pool-b' }
  const view = renderRoot(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned, actual } }) }))
  expect(view.container.textContent).toBe('claude-opus-5-5')
  expect(view.container.querySelector('[data-collab-model]')?.getAttribute('title')).toContain('pool-b')
  view.rerender(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned: { provider: 'openai-codex', model: 'gpt-6.1-sol' }, actual: { provider: 'kimi-coding', model: 'k3.1-pro' } } }) }))
  expect(view.container.textContent).toContain('k3.1-pro')
  expect(view.container.textContent).toContain('备用')
  view.rerender(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned: { provider: 'custom-source', model: 'gemini-4-argon-medium' }, actual: { provider: 'custom-source', model: 'gemini-4-argon-medium' } } }) }))
  expect(view.container.textContent).toBe('gemini-4-argon-medium')
  expect(view.container.querySelector('[data-collab-model]')?.getAttribute('title')).toContain('custom-source')
  view.unmount()
})

/** Type into a controlled input. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function itemOf(root: ParentNode, questionId: string): HTMLElement {
  return root.querySelector(`[data-collab-question="${questionId}"]`) as HTMLElement
}

describe('decision queue', () => {
  it('saves per question, re-fills after reopening, and submits the call once', async () => {
    const actions = actionsSpy()
    // The Host answers a stage with the call's real rows (q1 staged, revision 2).
    actions.stageAnswer = vi.fn(async (input) => {
      actions.calls.push(['stage', input])
      return { ok: true, revision: 2, questions: [
        question('q1', { multiSelect: true, revision: 2, status: 'partial', staged: { selected: ['a', 'b'] } }),
        question('q2', { revision: 2, status: 'partial' }),
      ] }
    })
    const questions = [question('q1', { multiSelect: true }), question('q2')]
    const first = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions }), now: 2000, actions }))
    expect(button(first.container, '提交答复').disabled).toBe(true)
    const q1 = itemOf(first.container, 'q1')
    await act(async () => { button(q1, '选项 A').click() })
    await act(async () => { button(q1, '选项 B').click() })
    expect([...q1.querySelectorAll('[role="checkbox"][aria-checked="true"]')]).toHaveLength(2)
    await act(async () => { (q1.querySelector('[data-collab-save]') as HTMLButtonElement).click() })
    expect(actions.calls).toEqual([['stage', {
      sessionId: 'root', targetId: 'mgr', callId: 'call-1', questionId: 'q1', selected: ['a', 'b'], expectedRevision: 1,
    }]])
    expect(itemOf(first.container, 'q1').querySelector('[data-collab-staged]')?.textContent).toContain('已保存：选项 A、选项 B')
    first.unmount()

    // Reopen from a snapshot that carries the staged row: q1 stays saved and
    // is not editable; only q2 is.
    const reopened = [
      question('q1', { multiSelect: true, revision: 2, status: 'partial', staged: { selected: ['a', 'b'] } }),
      question('q2', { revision: 2, status: 'partial' }),
    ]
    actions.stageAnswer = vi.fn(async (input) => {
      actions.calls.push(['stage', input])
      return { ok: true, revision: 3, questions: [reopened[0]!, { ...reopened[1]!, revision: 3, staged: { selected: [], skipped: true } }].map(row => ({ ...row, revision: 3 })) }
    })
    const second = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions: reopened }), now: 3000, actions }))
    const q1Again = itemOf(second.container, 'q1')
    expect(q1Again.getAttribute('data-saved')).toBe('true')
    expect(q1Again.querySelector('[role="checkbox"]')).toBeNull()
    expect(button(second.container, '提交答复').disabled).toBe(true)
    await act(async () => { (itemOf(second.container, 'q2').querySelector('[data-collab-skip]') as HTMLButtonElement).click() })
    expect(actions.calls[1]).toEqual(['stage', {
      sessionId: 'root', targetId: 'mgr', callId: 'call-1', questionId: 'q2', selected: [], skipped: true, expectedRevision: 2,
    }])
    expect(itemOf(second.container, 'q2').textContent).toContain('已保存：跳过')
    const submit = button(second.container, '提交答复')
    expect(submit.disabled).toBe(false)
    await act(async () => { submit.click() })
    const answers = actions.calls.filter(call => call[0] === 'answer')
    expect(answers).toEqual([['answer', {
      sessionId: 'mgr', callId: 'call-1', expectedRevision: 3,
      answers: [{ questionId: 'q1', selected: ['a', 'b'] }, { questionId: 'q2', selected: [], skipped: true }],
    }]])
    expect(second.container.textContent).toContain('已提交')
    // Delivery arrives with the next snapshot.
    second.rerender(createElement(DecisionQueue, {
      snapshot: snapshot({ questions: [
        question('q1', { multiSelect: true, revision: 5, status: 'answered', answer: { selected: ['a', 'b'], at: 4000 } }),
        question('q2', { revision: 5, status: 'skipped' }),
      ] }),
      now: 5000, actions,
    }))
    expect(second.container.textContent).toContain('已送达')
    expect(second.container.textContent).toContain('答复：选项 A、选项 B')
    second.unmount()
  })

  it('saves a custom answer on a single-choice question', async () => {
    const actions = actionsSpy()
    const view = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions: [question('q1')] }), now: 2000, actions }))
    await act(async () => { button(view.container, '选项 A').click() })
    await act(async () => { button(view.container, '选项 B').click() })
    expect([...view.container.querySelectorAll('[role="radio"][aria-checked="true"]')].map(item => item.textContent)).toEqual(['选项 B'])
    await typeInto(view.container.querySelector('input') as HTMLInputElement, '都要，但先做 B')
    await act(async () => { (view.container.querySelector('[data-collab-save]') as HTMLButtonElement).click() })
    expect(actions.calls[0]).toEqual(['stage', {
      sessionId: 'root', targetId: 'mgr', callId: 'call-1', questionId: 'q1', selected: ['b'], custom: '都要，但先做 B', expectedRevision: 1,
    }])
    // A Host that returns no rows still shows the save locally.
    expect(view.container.textContent).toContain('已保存：选项 B、都要，但先做 B')
    view.unmount()
  })

  it('shows the ACCEPTED answers on a conflict, not the local draft', async () => {
    const actions = actionsSpy()
    actions.answerQuestions = vi.fn(async (batch) => {
      actions.calls.push(['answer', batch])
      return { ok: false, message: 'revision conflict', revision: 9, questions: [
        question('q1', { revision: 9, status: 'answer-queued', answer: { selected: ['a'], at: 2500 } }),
      ] }
    })
    const view = renderRoot(createElement(DecisionQueue, {
      snapshot: snapshot({ questions: [question('q1', { revision: 4, status: 'partial', staged: { selected: ['b'] } })] }), now: 2000, actions,
    }))
    expect(view.container.textContent).toContain('已保存：选项 B')
    await act(async () => { button(view.container, '提交答复').click() })
    expect((actions.calls[0]![1] as { expectedRevision: number }).expectedRevision).toBe(4)
    expect(view.container.querySelector('[data-collab-conflict]')).not.toBeNull()
    expect(view.container.textContent).toContain('答复：选项 A')
    expect(view.container.textContent).toContain('已提交')
    expect(view.container.textContent).not.toContain('已保存：选项 B')
    view.unmount()
  })

  it('stage refused as already submitted: shows the persisted A, not the requested B', async () => {
    const actions = actionsSpy()
    actions.stageAnswer = vi.fn(async (input) => {
      actions.calls.push(['stage', input])
      return { ok: false, message: 'already-submitted', revision: 7, questions: [
        question('q1', { revision: 7, status: 'answer-queued', answer: { selected: ['a'], at: 2500 } }),
      ] }
    })
    const view = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions: [question('q1', { revision: 6 })] }), now: 2000, actions }))
    await act(async () => { button(view.container, '选项 B').click() })
    await act(async () => { (view.container.querySelector('[data-collab-save]') as HTMLButtonElement).click() })
    expect((actions.calls[0]![1] as { expectedRevision: number }).expectedRevision).toBe(6)
    expect(view.container.textContent).toContain('答复：选项 A')
    expect(view.container.querySelector('[data-collab-conflict]')).not.toBeNull()
    expect(view.container.querySelector('[role="radio"]')).toBeNull()
    expect(view.container.textContent).not.toContain('选项 B')
    view.unmount()
  })

  it('saving one question keeps an unsaved edit of another question in the same call', async () => {
    const actions = actionsSpy()
    // Every per-question save returns the whole call; q1 still carries its old staged A.
    actions.stageAnswer = vi.fn(async (input) => {
      actions.calls.push(['stage', input])
      return { ok: true, revision: 3, questions: [
        question('q1', { revision: 3, status: 'partial', staged: { selected: ['a'] } }),
        question('q2', { revision: 3, status: 'partial', staged: { selected: [], skipped: true } }),
      ] }
    })
    const view = renderRoot(createElement(DecisionQueue, {
      snapshot: snapshot({ questions: [question('q1', { revision: 2, status: 'partial', staged: { selected: ['a'] } }), question('q2', { revision: 2, status: 'partial' })] }),
      now: 2000, actions,
    }))
    const q1 = itemOf(view.container, 'q1')
    await act(async () => { button(q1, '修改').click() })
    await act(async () => { button(itemOf(view.container, 'q1'), '选项 B').click() })
    await act(async () => { (itemOf(view.container, 'q2').querySelector('[data-collab-skip]') as HTMLButtonElement).click() })
    // q1 is still being edited with the unsaved B; the batch cannot be submitted yet.
    const q1After = itemOf(view.container, 'q1')
    expect(q1After.getAttribute('data-saved')).not.toBe('true')
    expect([...q1After.querySelectorAll('[role="radio"][aria-checked="true"]')].map(item => item.textContent)).toEqual(['选项 B'])
    expect(button(view.container, '提交答复').disabled).toBe(true)
    view.unmount()
  })

  it('reports a failed save and keeps the question editable', async () => {
    const actions = actionsSpy()
    actions.stageAnswer = vi.fn(async () => ({ ok: false, message: 'offline' }))
    const view = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions: [question('q1', { allowCustom: false })] }), now: 2000, actions }))
    expect(view.container.querySelector('input')).toBeNull()
    await act(async () => { button(view.container, '选项 A').click() })
    await act(async () => { (view.container.querySelector('[data-collab-save]') as HTMLButtonElement).click() })
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('offline')
    expect(view.container.querySelector('[role="radio"]')).not.toBeNull()
    expect(button(view.container, '提交答复').disabled).toBe(true)
    view.unmount()
  })
})

describe('collaboration panel', () => {
  it('shows the inspection line, the decision badge and the tree; click immediately opens details without navigation', async () => {
    const actions = actionsSpy()
    const view = renderRoot(createElement(CollabPanel, {
      snapshot: snapshot({ questions: [question('q1')], inspection: { at: new Date(2026, 10, 7, 14, 30).getTime() } }),
      actions, active: true, now: 2000,
    }))
    expect(view.container.querySelector('[data-collab-health]')?.textContent).toContain('14:30 巡检')
    expect(view.container.querySelector('[data-collab-decisions]')?.getAttribute('data-collab-decisions')).toBe('1')
    expect(view.container.textContent).toContain('Manager · 插件系统设计')
    expect(view.container.querySelector('[data-node-anchor="exec"] [data-collab-model]')?.textContent).toBe('模型未知')
    await act(async () => { (view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement).click() })
    expect(actions.calls).toEqual([])
    const detail = document.querySelector('[data-collab-detail="exec"]')!
    expect(detail).not.toBeNull()
    await act(async () => { button(detail, '进入对话').click() })
    expect(actions.calls).toEqual([['open', 'exec']])
    // The queue opens from the badge.
    await act(async () => { (view.container.querySelector('[data-collab-decisions]') as HTMLButtonElement).click() })
    expect(view.container.querySelector('[data-collab-queue]')).not.toBeNull()
    view.unmount()
  })

  it('shows the node summary as one plain line and keeps no guidance footer', () => {
    const actions = actionsSpy()
    const base = snapshot()
    const view = renderRoot(createElement(CollabPanel, {
      snapshot: snapshot({ nodes: { ...base.nodes, exec: node('exec', { parentId: 'mgr', lastAction: { at: 1000, kind: 'text', text: '已核对正式环境：切换成功\n| 项目 | 实际状态 |\n| --- | --- |' } }) } }),
      actions, active: true, now: 3000,
    }))
    const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    expect(row.textContent).toContain('已核对正式环境：切换成功')
    expect(row.textContent).not.toContain('|')
    const action = [...row.querySelectorAll('[title]')].find(element => element.getAttribute('title')?.includes('已核对正式环境'))
    expect(action?.getAttribute('title')).not.toContain('|')
    expect(view.container.textContent).not.toContain('点节点看详情')
    view.unmount()
  })

  it('disables stop for anyone but the direct parent, with the reason', async () => {
    const actions = actionsSpy()
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000 }))
    const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })) })
    const stop = document.querySelector('[data-collab-menu="exec"] [data-collab-stop]') as HTMLButtonElement
    expect(stop.disabled).toBe(true)
    expect(stop.textContent).toContain('只有上级能停止')
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(document.querySelector('[data-collab-menu]')).toBeNull()
    view.unmount()

    const parentView = snapshot({ currentSessionId: 'mgr' })
    const exec = parentView.nodes.exec!
    const allowed = { ...parentView, nodes: { ...parentView.nodes, exec: { ...exec, capabilities: { ...exec.capabilities, interrupt: true } } } }
    const second = renderRoot(createElement(CollabPanel, { snapshot: allowed, actions, active: true, now: 2000 }))
    const row2 = second.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    await act(async () => { row2.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })) })
    const stop2 = document.querySelector('[data-collab-menu="exec"] [data-collab-stop]') as HTMLButtonElement
    expect(stop2.disabled).toBe(false)
    await act(async () => { stop2.click() })
    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement
    expect(dialog.textContent).toContain('停止「ACP 接入」？')
    await act(async () => { button(dialog, '停止').click() })
    expect(actions.calls).toContainEqual(['stop', 'exec'])
    second.unmount()
  })
})

describe('"● N" entry and drawer', () => {
  it('labels the running count and the decisions', () => {
    const view = renderRoot(createElement(RunBadgeButton, { running: 3, decisions: 2, open: false, onClick: () => {} }))
    const badge = view.container.querySelector('[data-collab-badge]') as HTMLButtonElement
    expect(badge.textContent).toBe('32')
    expect(badge.getAttribute('aria-label')).toBe('协作情况：3 个在运行, 2 个等你决定')
    view.unmount()
  })

  it('closes on Escape and on the mask, and restores focus', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const onClose = vi.fn()
    const view = renderRoot(createElement(CollabDrawer, { placement: 'bottom', onClose }, createElement('button', null, 'inside')))
    const drawer = document.querySelector('[data-collab-drawer="bottom"]') as HTMLElement
    expect(document.activeElement).toBe(drawer)
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(async () => { (document.querySelector('[data-collab-mask]') as HTMLElement).click() })
    expect(onClose).toHaveBeenCalledTimes(2)
    view.unmount()
    expect(document.activeElement).toBe(opener)
  })
})

describe('Tasks page default view', () => {
  it('opens on the collaboration tree and keeps the graph one click away', async () => {
    let list: SidebarSessionList = {
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        child: { id: 'child', displayTitle: 'Worker', origin: 'subagent', parentId: 'root', running: false },
      },
      projectionsBySession: {
        root: { state: 'ready', values: { subagentCatalog: [{ id: 'child', createdAt: 1, mode: 'continuable', label: 'Worker' }] }, error: null },
        child: { state: 'ready', values: { subagentCatalog: [] }, error: null },
      },
    } as unknown as SidebarSessionList
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ live: {}, runs: [] }), { status: 200 }))
    const ctx = {
      sessions: { list: { getSnapshot: () => list, subscribe: () => () => {} } },
      get: () => undefined,
    } as unknown as Context
    const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx }))
    await act(async () => { await Promise.resolve() })
    expect(view.container.querySelector('[data-collab-tree]')).not.toBeNull()
    // The resident child without a terminal record is idle, not done.
    expect(view.container.querySelector('[data-node-anchor="child"]')?.getAttribute('data-state')).toBe('idle')
    await act(async () => { (view.container.querySelector('[data-collab-view="legacy"]') as HTMLButtonElement).click() })
    expect(view.container.querySelector('[data-collab-tree]')).toBeNull()
    expect(view.container.querySelector('[data-graph-mode="branch"]')).not.toBeNull()
    view.unmount()
    list = { byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList
    vi.unstubAllGlobals()
  })
})

function allowedStop(): CollabSnapshot {
  const base = snapshot({ currentSessionId: 'mgr' })
  const exec = base.nodes.exec!
  return { ...base, nodes: { ...base.nodes, exec: { ...exec, capabilities: { ...exec.capabilities, interrupt: true } } } }
}

function pressKey(key: string, shiftKey = false): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }))
}

describe('opening a child conversation', () => {
  async function openMenu(view: { container: HTMLElement }, id: string): Promise<HTMLElement> {
    const row = view.container.querySelector(`[data-node-anchor="${id}"]`) as HTMLElement
    await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })) })
    return document.querySelector(`[data-collab-menu="${id}"]`) as HTMLElement
  }

  it('hands the child to the right column and leaves the main view alone', async () => {
    const actions = actionsSpy()
    const openAside = vi.fn((_node: CollabNode) => true)
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000, openAside }))
    const menu = await openMenu(view, 'exec')
    await act(async () => { button(menu, '进入对话').click() })
    expect(openAside).toHaveBeenCalledTimes(1)
    expect(openAside.mock.calls[0]![0].id).toBe('exec')
    expect(actions.calls).toEqual([])
    view.unmount()
  })

  it('keeps the explicit main-area entry as the second way to open a child', async () => {
    const actions = actionsSpy()
    const openAside = vi.fn((_node: CollabNode) => true)
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000, openAside }))
    const menu = await openMenu(view, 'exec')
    await act(async () => { (menu.querySelector('[data-collab-open-main]') as HTMLButtonElement).click() })
    expect(actions.calls).toEqual([['open', 'exec']])
    expect(openAside).not.toHaveBeenCalled()
    view.unmount()
  })

  it('falls back to the main view when the deployment cannot host a transcript tab', async () => {
    const actions = actionsSpy()
    const openAside = vi.fn((_node: CollabNode) => false)
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000, openAside }))
    const menu = await openMenu(view, 'exec')
    await act(async () => { button(menu, '进入对话').click() })
    expect(actions.calls).toEqual([['open', 'exec']])
    view.unmount()
  })

  it('offers the main-area entry from the node card too, and Main has no second entry', async () => {
    const actions = actionsSpy()
    const openAside = vi.fn((_node: CollabNode) => true)
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000, openAside }))
    const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    await act(async () => { row.click() })
    const detail = document.querySelector('[data-collab-detail="exec"]') as HTMLElement
    await act(async () => { (detail.querySelector('[data-collab-open-main]') as HTMLButtonElement).click() })
    expect(actions.calls).toEqual([['open', 'exec']])
    // The root opens in the main area by definition; a second identical entry would be noise.
    await act(async () => { (view.container.querySelector('[data-node-anchor="root"]') as HTMLElement).click() })
    expect((document.querySelector('[data-collab-detail="root"]') as HTMLElement).querySelector('[data-collab-open-main]')).toBeNull()
    view.unmount()
  })
})

describe('nested focus: dialog inside the drawer', () => {
  it('traps Tab inside the stop dialog and lets Escape close only the dialog', async () => {
    const actions = actionsSpy()
    const onClose = vi.fn()
    const view = renderRoot(createElement(CollabDrawer, { placement: 'side', onClose },
      createElement(CollabPanel, { snapshot: allowedStop(), actions, active: true, now: 2000 })))
    const row = document.querySelector('[data-node-anchor="exec"]') as HTMLElement
    await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })) })
    await act(async () => { (document.querySelector('[data-collab-stop]') as HTMLButtonElement).click() })
    const dialog = document.querySelector('[data-collab-action-dialog="stop"]') as HTMLElement
    const buttons = [...dialog.querySelectorAll('button')]
    expect(dialog.contains(document.activeElement)).toBe(true)
    buttons[buttons.length - 1]!.focus()
    await act(async () => { pressKey('Tab') })
    expect(document.activeElement).toBe(buttons[0])
    await act(async () => { pressKey('Tab', true) })
    expect(document.activeElement).toBe(buttons[buttons.length - 1])
    await act(async () => { pressKey('Escape') })
    expect(document.querySelector('[data-collab-action-dialog]')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    // With the dialog gone, Escape closes the drawer.
    await act(async () => { pressKey('Escape') })
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('does not open the node when Enter is pressed on its ⋯ button', async () => {
    const actions = actionsSpy()
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true, now: 2000 }))
    const more = view.container.querySelector('[data-node-anchor="exec"] button') as HTMLButtonElement
    await act(async () => { more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(actions.calls).toEqual([])
    const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    await act(async () => { row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(actions.calls).toEqual([])
    expect(document.querySelector('[data-collab-detail="exec"]')).not.toBeNull()
    view.unmount()
  })
})

/** A ctx double with a late-registering Host service and cordis-style `internal/service` events. */
function serviceCtx(list: SidebarSessionList) {
  let service: HypoCollaborationService | undefined
  const listeners = new Set<(name: string) => void>()
  const ctx = {
    sessions: { list: { getSnapshot: () => list, subscribe: () => () => {} } },
    get: (name: string) => (name === 'hypoCollaboration' ? service : undefined),
    on: (event: string, listener: (name: string) => void) => {
      if (event !== 'internal/service') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as Context
  return {
    ctx,
    register(next: HypoCollaborationService | undefined) {
      service = next
      for (const listener of [...listeners]) listener('hypoCollaboration')
    },
  }
}

function staticSource(snap: CollabSnapshot): CollabDataSource {
  return { getSnapshot: async () => snap, subscribe: () => () => {} }
}

describe('Host service binding', () => {
  it('re-binds when the Host service registers late (and unbinds when it goes away)', async () => {
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList)
    const seen: Array<boolean> = []
    function Probe() {
      seen.push(useHostCollab(harness.ctx, 'root') !== undefined)
      return null
    }
    const view = renderRoot(createElement(Probe))
    expect(seen.at(-1)).toBe(false)
    const actions = actionsSpy()
    await act(async () => { harness.register({ source: () => staticSource(snapshot()), actions: () => actions }) })
    expect(seen.at(-1)).toBe(true)
    await act(async () => { harness.register(undefined) })
    expect(seen.at(-1)).toBe(false)
    view.unmount()
  })

  it('shows the "● N" entry for pending questions even without any child', async () => {
    const list = { byId: { root: { id: 'root', displayTitle: 'Main' } }, projectionsBySession: {} } as unknown as SidebarSessionList
    const harness = serviceCtx(list)
    const onlyMain = snapshot({ questions: [question('q1', { sessionId: 'root', askerId: 'root' })] })
    const lone = { ...onlyMain, nodes: { root: onlyMain.nodes.root! } }
    harness.register({ source: () => staticSource(lone), actions: () => actionsSpy() })
    const view = renderRoot(createElement(CollabRunBadge, { ctx: harness.ctx, sessionId: 'root' }))
    await act(async () => { await Promise.resolve() })
    const badge = view.container.querySelector('[data-collab-badge]') as HTMLButtonElement
    expect(badge).not.toBeNull()
    expect(badge.textContent).toBe('01')
    view.unmount()
  })
})

for (const viewMode of ['tree', 'graph'] as const) it(`${viewMode}: decision origin expands ancestors, scrolls and highlights the asker`, async () => {
  const original = HTMLElement.prototype.scrollIntoView, scroll = vi.fn();
  HTMLElement.prototype.scrollIntoView = scroll;
  const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot({ questions: [question('q')] }), actions: actionsSpy(), active: false, initialQueueOpen: true, view: viewMode }));
  await act(async () => (view.container.querySelector('[data-node-anchor="root"] button[aria-expanded="true"]') as HTMLElement).click());
  expect(view.container.querySelector('[data-node-anchor="mgr"]')).toBeNull();
  await act(async () => button(view.container.querySelector('[data-collab-queue]')!, '插件系统设计').click());
  const asker = view.container.querySelector('[data-node-anchor="mgr"]');
  expect(asker).not.toBeNull(); expect(asker?.getAttribute('aria-selected')).toBe('true'); expect(document.activeElement).toBe(asker); expect(scroll).toHaveBeenCalled();
  view.unmount(); HTMLElement.prototype.scrollIntoView = original;
});
