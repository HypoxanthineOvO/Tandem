/**
 * Collaboration UI (jsdom): the decision queue (several questions in one
 * call, multi-select, custom text, explicit skip, 已提交 → 已送达), the node
 * menu's permission gating (stop only for the direct parent), click-to-open,
 * the drawer's Escape / mask dismissal, and the Tasks page defaulting to the
 * collaboration tree with the graph still one click away.
 */
// @vitest-environment jsdom
import { deriveTreeRead, treeSourceOf, type TreeSourceFace } from '../src/client/collab/tree-read.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { closeTopOverlay, registerOverlay } from '@deepseek-ai/dsh-client-ui-primitives'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { attachLocale } from '../src/client/locales.ts'
import { DecisionQueue } from '../src/client/collab/DecisionQueue.tsx'
import { CollabPanel } from '../src/client/collab/CollabPanel.tsx'
import { ModelTag } from '../src/client/collab/bits.tsx'
import { NodeDetail } from '../src/client/collab/NodeDetail.tsx'
import { hoverFacts } from '../src/client/collab/NodeHover.tsx'
import { stateText } from '../src/client/collab/labels.ts'
import { healthSummary } from '../src/client/collab/collab-model.ts'
import { CollabDrawer, CollabRunBadge, RunBadgeButton } from '../src/client/collab/CollabBadge.tsx'
import { useHostCollab } from '../src/client/collab/collab-source.ts'
import type { CollabDataSource, CollabBadgeSnapshot, HypoCollaborationService } from '../src/client/collab/collab-snapshot.ts'
import { SubagentView } from '../src/client/SubagentView.tsx'
import type {
  CollabActionResult, CollabActions, CollabNode, CollabQuestion, CollabSnapshot,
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

it.each(['cpa1', 'cpa5', 'cpa9', 'cpa12', 'team.pro+west'])('shows friendly models and distinguishes account %s allocation from a real fallback', account => {
  const assigned = { provider: 'anthropic', model: 'claude-opus-5-5' }
  const actual = { provider: 'anthropic', model: `${account}/claude-opus-5-5`, account }
  const view = renderRoot(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned, actual, dispatched: actual } }) }))
  expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  // The account stays out of the row and is named on hover.
  expect(view.container.querySelector('[data-collab-model]')?.getAttribute('title')).toBe(`CPA · Claude · Opus 5.5 · ${account}`)
  view.rerender(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned: { provider: 'openai-codex', model: 'gpt-6.1-sol' }, actual: { provider: 'kimi-coding', model: 'k3.1-pro' }, execution: { phase: 'firstOutput', dispatched: true, actual: { provider: 'kimi-coding', model: 'k3.1-pro' } } } }) }))
  expect(view.container.textContent).toContain('Kimi K3.1 Pro')
  expect(view.container.textContent).toContain('备用')
  view.rerender(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned: { provider: 'relay-a', model: 'gemini-4-argon-medium' }, actual: { provider: 'relay-a', model: 'gemini-4-argon-medium' }, dispatched: { provider: 'relay-a', model: 'gemini-4-argon-medium' } } }) }))
  expect(view.container.textContent).toBe('Relay A · Gemini 4 Argon')
  expect(view.container.querySelector('[data-collab-model]')?.getAttribute('title')).toContain('Relay A')
  view.unmount()
})

it('names the model of an in-flight, failed or cancelled request and says preparing before dispatch', () => {
  const route = { provider: 'anthropic', model: 'claude-opus-5-5' }
  const previous = { route: { provider: 'openai-codex', model: 'gpt-6.1-sol' }, evidence: 'dispatched' as const }
  const render = (runtime: NonNullable<CollabNode['runtime']>) => createElement(ModelTag, { node: node('live', { detailLevel: 'summary', runtime }) })
  const execution = (phase: 'planned' | 'dispatch' | 'firstOutput' | 'terminal', dispatched: boolean, outcome?: 'error' | 'cancelled') =>
    ({ attemptId: 'a2', phase, route, dispatched, ...(outcome ? { outcome } : {}) })
  const view = renderRoot(render({ sessionId: 'live', history: [], observedModel: previous, execution: execution('dispatch', true) }))
  expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  view.rerender(render({ sessionId: 'live', history: [], execution: execution('firstOutput', true) }))
  expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  for (const outcome of ['error', 'cancelled'] as const) {
    view.rerender(render({ sessionId: 'live', history: [], execution: execution('terminal', true, outcome) }))
    expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  }
  // The second round before dispatch never shows the first round's model.
  view.rerender(render({ sessionId: 'live', history: [], observedModel: previous, execution: execution('planned', false) }))
  expect(view.container.textContent).toBe('准备中：CPA · Claude · Opus 5.5')
  view.rerender(render({ sessionId: 'live', history: [], prepared: route, execution: execution('terminal', false, 'error') }))
  expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  // No recorded route: the model line is left out instead of saying "unknown".
  view.rerender(render({ sessionId: 'live', history: [] }))
  expect(view.container.textContent).toBe('')
  view.unmount()
})

it('keeps the dispatched route distinct from a cold node’s committed next choice', () => {
  const dispatched = { provider: 'anthropic', model: 'claude-opus-5-5' }
  const nextModel = { provider: 'openai-codex', model: 'gpt-6.1-sol' }
  const routes = { routeFor: vi.fn(() => undefined), changeModel: vi.fn() }
  const render = (runtime: NonNullable<CollabNode['runtime']>) => createElement(ModelTag, { node: node('cold', { detailLevel: 'summary', runtime }), routes })
  const observedModel = { route: dispatched, evidence: 'dispatched' as const }
  const view = renderRoot(render({ sessionId: 'cold', history: [], observedModel }))
  expect(view.container.textContent).toBe('CPA · Claude · Opus 5.5')
  view.rerender(render({ sessionId: 'cold', history: [], observedModel, nextModel }))
  expect(view.container.querySelector('[data-collab-model-next]')?.textContent).toBe('下一条：ChatGPT · Codex · GPT 6.1 Sol')
  view.rerender(render({ sessionId: 'cold', history: [], observedModel: { route: nextModel, evidence: 'actual', dispatched } }))
  expect(view.container.textContent).toBe('ChatGPT · Codex · GPT 6.1 Sol')
  expect(view.container.querySelector('[data-collab-model-next]')).toBeNull()
  expect(routes.routeFor).not.toHaveBeenCalled()
  view.unmount()
})

it('a node shows "next: X" while its Session reports a pending activation, from the shared route control (P1-8)', async () => {
  const assigned = { provider: 'anthropic', model: 'claude-opus-5-5' }
  let state = { constraints: null, selection: { pendingActivation: false, selection: { next: null } } } as {
    constraints: null
    selection: { pendingActivation: boolean; selection: { next: { provider: string; model: string } | null } }
  }
  const listeners = new Set<() => void>()
  const store = { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
  const routes = { routeFor: vi.fn(() => ({ store, refresh: vi.fn(async () => state) })), changeModel: vi.fn() }
  const view = renderRoot(createElement(ModelTag, { node: node('exec', { runtime: { sessionId: 'exec', history: [], assigned, dispatched: assigned } }), routes }))
  expect(view.container.querySelector('[data-collab-model-next]')).toBeNull()
  await act(async () => {
    state = { constraints: null, selection: { pendingActivation: true, selection: { next: { provider: 'openai-codex', model: 'gpt-6.1-sol' } } } }
    for (const listener of listeners) listener()
  })
  expect(view.container.querySelector('[data-collab-model-next]')?.textContent).toMatch(/^下一条：/)
  expect(routes.routeFor).toHaveBeenCalledWith('exec')
  view.unmount()
})

it('tree rows keep workload out of the row; the hover card lists only measured values', () => {
  const root = node('root', { kind: 'main', workload: {
    v: 1, scope: 'own-session', asOfSeq: 231, asOfMs: 1795200000000, steps: 42,
    context: { usedTokens: 312400, windowTokens: 1000000, basis: 'usage-anchored-estimate' },
    compactions: 1, elapsedMs: 412000, elapsedKind: 'active-turn-wall', freshness: 'stale',
  }, workloadText: { zh: '42 步 · 上下文约 312K/1M · 压缩 1 次 · 回合内 6分52秒', en: '' },
  runtime: { sessionId: 'root', history: [], observedModel: { route: { provider: 'anthropic', model: 'cpa2/claude-opus-5-5', account: 'cpa2', reasoningEffort: 'medium' }, evidence: 'dispatched' } } })
  const tree = renderRoot(createElement(CollabPanel, { snapshot: snapshot({ nodes: { root } }), actions: actionsSpy(), active: true, now: 1795290000000, view: 'tree' }))
  expect(tree.container.querySelector('[data-collab-workload]')).toBeNull()
  expect(tree.container.querySelector('[data-context-meter]')?.getAttribute('title')).toContain('31%')
  expect(tree.container.querySelector('[data-node-anchor="root"]')?.textContent).not.toMatch(/步|缓存|cpa2/)
  expect(hoverFacts(root, 1795290000000)).toEqual([
    ['模型', 'CPA · Claude · Opus 5.5 · Medium'], ['账号', 'cpa2'], ['进度', '42 步 · 压缩 1 次'],
    ['上下文', '312K / 1M'], ['回合内', '6 分 52 秒']])
  // An ACP node without telemetry contributes no workload facts at all.
  const acp = node('acp', { backend: { kind: 'external', agent: 'agy-acp' }, runtime: { sessionId: 'acp', history: [], assigned: { provider: 'agy-acp', model: 'gemini-4-hydrogen' } } })
  expect(hoverFacts(acp, 0).map(([label]) => label)).toEqual(['模型'])
  // With agent telemetry the ACP node lists tool calls, tokens, context and time like a native node.
  const reported = { ...acp, workload: { v: 1 as const, scope: 'own-session' as const, asOfSeq: 1, asOfMs: 1, steps: null, compactions: null, freshness: 'fresh' as const,
    toolCalls: 36, tokens: { input: 11375, output: 29, total: 11404 }, context: { usedTokens: 11404, windowTokens: 1048576, basis: 'estimate' as const }, elapsedMs: 157000, elapsedKind: 'task-wall' as const } }
  expect(hoverFacts(reported, 0).slice(1)).toEqual([['进度', '工具调用 36 次'], ['Token', '输入 11K · 输出 29'], ['上下文', '11K / 1M'], ['用时', '2 分 37 秒']])
  tree.unmount()
})

it('external receipt nodes show the requested model without a verification caveat and disabled open/send', () => {
  const external = node('external', { parentId: 'root', backend: { kind: 'external', agent: 'pi-acp' }, state: 'done', external: { status: 'completed', actualVerified: false },
    runtime: { sessionId: 'external', history: [], configured: { provider: 'pi-acp', model: 'flash', reasoningEffort: 'low' } }, capabilities: { open: false, send: false, interrupt: false } })
  const model = renderRoot(createElement(ModelTag, { node: external }))
  // MF-36: an ACP node shows the requested model as is, without "unverified".
  expect(model.container.textContent).toContain('Flash')
  expect(model.container.textContent).not.toContain('未核验')
  expect(model.container.textContent).toContain('PI · Flash · Low')
  expect(model.container.querySelector('[data-collab-external]')?.textContent).toBe('ACP')
  model.unmount()
  for (const [state, label] of [['running', '运行中'], ['done', '完成'], ['error', '失败'], ['unknown', '外部状态未知/未载入']] as const) {
    const current = { ...external, state }
    expect(stateText(current, 0, 1000)).toBe(label)
    const detail = renderRoot(createElement(NodeDetail, { item: { kind: 'agent', node: current, depth: 1, children: [], runningDescendants: 0, activeDescendants: 0, askingChildren: 0 }, now: 1000, snapshot: snapshot(), actions: actionsSpy(), onAction: vi.fn() }))
    expect(detail.container.textContent).toContain(label)
    expect(button(detail.container, '进入对话').disabled).toBe(true)
    expect(button(detail.container, '发消息').disabled).toBe(true)
    detail.unmount()
  }
  const cleanup = { ...external, state: 'error' as const, stateDetail: '清理失败；进程静止状态未核验', external: { status: 'error', actualVerified: false, cleanup: { status: 'failed' as const, quiescence: 'unverified' as const } }, health: { state: 'abnormal' as const } }
  expect(stateText(cleanup, 0, 1000)).toContain('清理失败')
  attachLocale({ getSnapshot: () => ({ active: 'en' }) })
  expect(stateText(cleanup, 0, 1000)).toBe('Cleanup failed; process quiescence unverified')
  expect(stateText({ ...external, state: 'unknown' }, 0, 1000)).toBe('External status unknown / not loaded')
  expect(stateText({ ...external, state: 'unknown', external: { status: 'running', actualVerified: false, pendingReconciliation: true } }, 0, 1000)).toBe('Possibly interrupted; awaiting reconciliation on root open')
  attachLocale(zhLocale)
  expect(healthSummary(snapshot({ nodes: { external: cleanup } })).abnormal).toBe(1)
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

  it('parallel-draft-preserves-conflict and retries from the displayed revision', async () => {
    const actions = actionsSpy()
    let resolveFirst!: (result: CollabActionResult) => void
    const first = new Promise<CollabActionResult>(resolve => { resolveFirst = resolve })
    const staged = (revision: number, text: string) => [
      question('q1', { revision, status: 'partial', staged: { selected: ['a'] } }),
      question('q2', { revision, status: 'partial', staged: { selected: [], custom: text } }),
    ]
    actions.stageAnswer = vi.fn<typeof actions.stageAnswer>().mockReturnValueOnce(first)
      .mockResolvedValueOnce({ ok: false, message: 'conflict', revision: 4, questions: staged(4, '另一面板暂存的答案') })
      .mockResolvedValueOnce({ ok: true, message: 'submitted', revision: 5, questions: staged(5, '保留我的草稿') })
    const view = renderRoot(createElement(DecisionQueue, { snapshot: snapshot({ questions: [question('q1'), question('q2')] }), now: 2000, actions }))
    const q1 = itemOf(view.container, 'q1')
    const q2 = itemOf(view.container, 'q2')
    const save = (item: HTMLElement) => item.querySelector<HTMLButtonElement>('[data-collab-save]')!
    await act(async () => { button(q1, '选项 A').click(); })
    await act(async () => { save(q1).click() })
    await typeInto(q2.querySelector('input')!, '保留我的草稿')
    expect(save(q2).disabled).toBe(true)
    await act(async () => { save(q2).click() })
    expect(actions.stageAnswer).toHaveBeenCalledTimes(1)
    await act(async () => { resolveFirst({ ok: true, revision: 2, questions: [staged(2, '')[0]!, question('q2', { revision: 2, status: 'partial' })] }) })
    await act(async () => { save(q2).click() })
    expect(actions.stageAnswer).toHaveBeenNthCalledWith(2, expect.objectContaining({ expectedRevision: 2, custom: '保留我的草稿' }))
    expect(q2.querySelector('input')?.value).toBe('保留我的草稿')
    expect(q2.querySelector('[role="alert"]')?.textContent).toContain('草稿')
    expect(q2.textContent).toContain('另一面板暂存的答案')
    expect(button(view.container, '提交答复').disabled).toBe(true)
    await act(async () => { save(q2).click() })
    expect(actions.stageAnswer).toHaveBeenNthCalledWith(3, expect.objectContaining({ expectedRevision: 4, custom: '保留我的草稿' }))
    expect(q2.querySelector('[data-collab-staged]')?.textContent).toContain('保留我的草稿')
    expect(button(view.container, '提交答复').disabled).toBe(false)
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
    expect(view.container.querySelector('[data-node-anchor="exec"] [data-collab-model]')).toBeNull()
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

  it('keeps the latest action out of the row and shows it on hover as one plain line', () => {
    const actions = actionsSpy()
    const base = snapshot()
    const exec = node('exec', { parentId: 'mgr', lastAction: { at: 1000, kind: 'text', text: '已核对正式环境：切换成功\n| 项目 | 实际状态 |\n| --- | --- |' } })
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot({ nodes: { ...base.nodes, exec } }), actions, active: true, now: 3000 }))
    const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
    expect(row.textContent).not.toContain('已核对正式环境')
    const latest = hoverFacts(exec, 3000).find(([label]) => label === '最近')?.[1]
    expect(latest).toContain('已核对正式环境：切换成功')
    expect(latest).not.toContain('|')
    expect(view.container.textContent).not.toContain('点节点看详情')
    view.unmount()
  })

  it('annotates stale snapshots with the last refresh time and clears the note once fresh', () => {
    const actions = actionsSpy()
    const now = new Date(2026, 10, 7, 14, 31, 2).getTime()
    const stale = renderRoot(createElement(CollabPanel, { snapshot: snapshot({ at: now - 60_000, revision: 3 }), actions, active: true, now }))
    const note = stale.container.querySelector('[data-collab-stale]')
    expect(note?.textContent).toContain('数据可能过期')
    expect(note?.textContent).toContain('14:30:02')
    stale.unmount()
    const fresh = renderRoot(createElement(CollabPanel, { snapshot: snapshot({ at: now - 2_000, revision: 4 }), actions, active: true, now }))
    expect(fresh.container.querySelector('[data-collab-stale]')).toBeNull()
    fresh.unmount()
  })

  it('keeps task rows while showing refresh progress and then a confirmation failure', () => {
    const retained = snapshot(), retry = vi.fn()
    const make = (status: 'stale' | 'ready', refreshState?: 'refreshing' | 'failed') => createElement(CollabPanel, {
      snapshot: retained, actions: actionsSpy(), active: true, treeStatus: status, read: { status, refreshState, retryable: status === 'stale', retry },
    })
    const view = renderRoot(make('stale', 'refreshing'))
    expect(view.container.querySelector('[data-node-anchor="exec"]')).not.toBeNull()
    expect(view.container.querySelector('[data-collab-stale]')?.textContent).toContain('正在刷新')
    expect(view.container.textContent).not.toContain('刷新失败')
    view.rerender(make('stale', 'failed'))
    expect(view.container.querySelector('[data-node-anchor="exec"]')).not.toBeNull()
    expect(view.container.querySelector('[data-collab-stale]')?.textContent).toContain('刷新失败')
    expect(button(view.container, '重试')).not.toBeNull()
    view.rerender(make('ready'))
    expect(view.container.querySelector('[data-collab-stale]')).toBeNull()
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

  it('joins the shared overlay stack: opening it closes a sibling popup, closeTopOverlay closes it, focus returns to the badge (P1-10)', async () => {
    // A sibling popup stands in for the header 「…」 panel.
    const panel = document.createElement('div')
    const panelTrigger = document.createElement('button')
    document.body.append(panel, panelTrigger)
    const closePanel = vi.fn()
    const registration = registerOverlay(document, { kind: 'popup', surface: () => panel, owner: () => panelTrigger, close: closePanel })
    const badgeHost = document.createElement('span')
    const badge = document.createElement('button')
    badgeHost.append(badge)
    document.body.append(badgeHost)
    badge.focus()
    const owner = { current: badgeHost }
    let open = true
    const onClose = vi.fn(() => { open = false })
    const view = renderRoot(createElement(CollabDrawer, { placement: 'side', onClose, owner }, createElement('button', null, 'inside')))
    expect(closePanel).toHaveBeenCalledTimes(1)
    await act(async () => { expect(closeTopOverlay(document)).toBe(true) })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(open).toBe(false)
    view.unmount()
    expect(document.activeElement).toBe(badge)
    registration.release()
    panel.remove(); panelTrigger.remove(); badgeHost.remove()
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
    await act(async () => { ([...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === '图'))!.click() })
    expect(view.container.querySelector('[data-collab-tree]')).toBeNull()
    expect(view.container.querySelector('[data-graph-mode="lanes"]')).not.toBeNull()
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
    const list = { byId: { root: { id: 'root', displayTitle: 'Main' } }, projectionsBySession: { root: { values: { userQuestions: { batches: [{ status: 'open', questions: [{ id: 'q1' }], answers: [] }] } } } } } as unknown as SidebarSessionList
    const harness = serviceCtx(list)
    const onlyMain = snapshot({ questions: [question('q1', { sessionId: 'root', askerId: 'root' })] })
    const lone = { ...onlyMain, nodes: { root: onlyMain.nodes.root! } }
    const getSnapshot = vi.fn(async () => lone), subscribe = vi.fn(() => () => {})
    harness.register({ source: () => ({ getSnapshot, subscribe }), actions: () => actionsSpy() })
    const view = renderRoot(createElement(CollabRunBadge, { ctx: harness.ctx, sessionId: 'root' }))
    await act(async () => { await Promise.resolve() })
    const badge = view.container.querySelector('[data-collab-badge]') as HTMLButtonElement
    expect(badge).not.toBeNull()
    // Nothing runs: only the pending decision count shows.
    expect(badge.textContent).toBe('1')
    expect(getSnapshot).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    await act(async () => { badge.click() })
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledTimes(1)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    const reads = getSnapshot.mock.calls.length
    await act(async () => { await Promise.resolve() })
    expect(getSnapshot.mock.calls.length).toBe(reads)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(getSnapshot.mock.calls.length).toBe(reads + 1)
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


for (const mixed of [false, true]) it(`closed badge includes ${mixed ? 'mixed native/external' : 'external-only'} children and follows completion without tree detail reads`, async () => {
  const list: SidebarSessionList = { byId: { root: { id: 'root', displayTitle: 'Main' }, ...(mixed ? { local: { id: 'local', displayTitle: 'Local', origin: 'subagent' as const, parentId: 'root', running: true } } : {}) }, projectionsBySession: {} }
  const harness = serviceCtx(list), getSnapshot = vi.fn(async () => snapshot()), subscribe = vi.fn(() => () => {})
  let counts: CollabBadgeSnapshot = { revision: 1, total: mixed ? 2 : 1, running: mixed ? 2 : 1, decisions: 0, partial: false }
  let notify: ((value: CollabBadgeSnapshot) => void) | undefined
  const badgeRead = vi.fn(async () => counts), badgeSubscribe = vi.fn((listener: (value: CollabBadgeSnapshot) => void) => { notify = listener; return () => { notify = undefined } })
  harness.register({ source: () => ({ getSnapshot, subscribe }), actions: () => actionsSpy(), badgeSource: () => ({ getSnapshot: badgeRead, subscribe: badgeSubscribe }) })
  const view = renderRoot(createElement(CollabRunBadge, { ctx: harness.ctx, sessionId: 'root' }))
  await act(async () => { await Promise.resolve() })
  expect(view.container.querySelector('[data-collab-badge]')?.textContent).toBe(mixed ? '2' : '1')
  expect(getSnapshot).not.toHaveBeenCalled(); expect(subscribe).not.toHaveBeenCalled()
  // A failed child shows as a red count while nothing runs.
  await act(async () => { counts = { ...counts, revision: 2, running: 0, failed: 1 }; notify?.(counts) })
  expect(view.container.querySelector('[data-collab-badge-failed]')?.textContent).toBe('1')
  expect(view.container.querySelector('[data-collab-badge]')?.getAttribute('aria-label')).toBe('1 个失败')
  // Nothing running, failed or waiting: no badge at all.
  await act(async () => { counts = { ...counts, revision: 3, running: 0, failed: 0 }; notify?.(counts) })
  expect(view.container.querySelector('[data-collab-badge]')).toBeNull()
  expect(getSnapshot).not.toHaveBeenCalled()
  view.unmount()
})

it('all staged answers remain pending in a closed Main-only badge until the batch is submitted', async () => {
  const batch = { status: 'partial', questions: [{ id: 'one' }, { id: 'two' }], answers: [{ id: 'one' }, { id: 'two' }] }
  const list: SidebarSessionList = { byId: { root: { id: 'root', displayTitle: 'Main' } }, projectionsBySession: { root: { state: 'ready', error: null, values: { userQuestions: { batches: [batch] } } } } }
  const harness = serviceCtx(list), getSnapshot = vi.fn(async () => snapshot())
  harness.register({ source: () => ({ getSnapshot, subscribe: () => () => {} }), actions: () => actionsSpy() })
  const props = { ctx: harness.ctx, sessionId: 'root' }
  const view = renderRoot(createElement(CollabRunBadge, props))
  await act(async () => { await Promise.resolve() })
  expect(view.container.querySelector('[data-collab-badge]')?.textContent).toBe('2')
  batch.status = 'answer-queued'
  view.rerender(createElement(CollabRunBadge, props))
  expect(view.container.querySelector('[data-collab-badge]')).toBeNull()
  expect(getSnapshot).not.toHaveBeenCalled()
  view.unmount()
})

it('partial unknown nodes stay visible and selected details update without remounting the row', async () => {
  const actions = actionsSpy(), releaseDetail = vi.fn(), acquireDetail = vi.fn(() => ({ ready: Promise.resolve({ ok: true }), release: releaseDetail }))
  const cold = snapshot({ partial: ['topology-incomplete'] })
  cold.nodes = { ...cold.nodes, exec: { ...cold.nodes.exec!, state: 'unknown', partial: ['summary-pending'], detailLevel: 'unknown' } }
  const view = renderRoot(createElement(CollabPanel, { snapshot: cold, actions: { ...actions, acquireDetail }, active: true }))
  const row = view.container.querySelector('[data-node-anchor="exec"]') as HTMLElement
  expect(row.getAttribute('data-state')).toBe('unknown')
  expect(view.container.querySelector('[data-collab-partial]')).not.toBeNull()
  await act(async () => { row.click() })
  expect(acquireDetail).toHaveBeenCalledWith('exec')
  const ready = { ...cold, revision: 2, partial: undefined, nodes: { ...cold.nodes, exec: { ...cold.nodes.exec!, state: 'running' as const, partial: undefined, detailLevel: 'full' as const } } }
  view.rerender(createElement(CollabPanel, { snapshot: ready, actions: { ...actions, acquireDetail }, active: true }))
  expect(view.container.querySelector('[data-node-anchor="exec"]')).toBe(row)
  expect(row.getAttribute('data-state')).toBe('running')
  expect(view.container.querySelector('[data-collab-partial]')).toBeNull()
  view.unmount()
  expect(releaseDetail).toHaveBeenCalled()
})


it('closing a failed detail panel releases only that panel while another consumer stays open', async () => {
  const releaseA = vi.fn(), releaseB = vi.fn()
  const acquireDetail = vi.fn().mockImplementationOnce(() => ({ ready: Promise.reject(new Error('offline A')), release: releaseA })).mockImplementation(() => ({ ready: Promise.resolve({ ok: true }), release: releaseB }))
  const actions: CollabActions = { ...actionsSpy(), acquireDetail }
  const a = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true }))
  const b = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions, active: true }))
  await act(async () => { (a.container.querySelector('[data-node-anchor="exec"]') as HTMLElement).click() })
  await act(async () => { (b.container.querySelector('[data-node-anchor="exec"]') as HTMLElement).click() })
  expect(acquireDetail).toHaveBeenCalledTimes(2)
  a.unmount()
  expect(releaseA).toHaveBeenCalledTimes(1)
  expect(releaseB).not.toHaveBeenCalled()
  expect(document.querySelector('[data-collab-detail="exec"]')).not.toBeNull()
  b.unmount()
  expect(releaseB).toHaveBeenCalledTimes(1)
})

function controlledSnapshots() {
  const reads: { resolve: (value: CollabSnapshot) => void; reject: (error: Error) => void }[] = []
  const listeners = new Set<{ accept: (value: CollabSnapshot) => void; reject?: (error: unknown) => void }>()
  let generation = 1
  const source = {
    freshness: () => ({ generation, failures: 0 }),
    getSnapshot: vi.fn(() => new Promise<CollabSnapshot>((resolve, reject) => reads.push({ resolve, reject }))),
    subscribe(accept: (value: CollabSnapshot) => void, reject?: (error: unknown) => void) {
      const subscription = { accept, reject }
      listeners.add(subscription)
      return () => { listeners.delete(subscription) }
    },
  } satisfies CollabDataSource
  return {
    reads, source,
    read(index: number) {
      const pending = reads[index]
      if (!pending) throw new Error(`Expected snapshot read ${index}`)
      return pending
    },
    failPoll(error: Error) { for (const listener of listeners) listener.reject?.(error) },
    establishGeneration(next: number, value: CollabSnapshot) {
      generation = next
      for (const listener of listeners) listener.accept(value)
    },
  }
}

it('recover-while-badge-live exits first Loading, keeps stale nodes and retries without disturbing the badge', async () => {
  const tree = controlledSnapshots()
  const harness = serviceCtx({ byId: {}, projectionsBySession: {} })
  let publishBadge: ((value: CollabBadgeSnapshot) => void) | undefined
  const counts = { revision: 1, total: 4, running: 2, decisions: 0, partial: false }
  const readBadge = vi.fn(async () => counts)
  harness.register({
    source: () => tree.source,
    actions: actionsSpy,
    badgeSource: () => ({ getSnapshot: readBadge, subscribe: (listener) => { publishBadge = listener; return () => { publishBadge = undefined } } }),
  })
  const view = renderRoot(createElement('div', null,
    createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }),
    createElement(CollabRunBadge, { sessionId: 'root', ctx: harness.ctx }),
  ))
  const failure = Object.assign(new Error('Stored session data could not be read.'), { code: 'SESSION_QUERY_PERSISTENCE_FAILED', retryable: true })
  const badge = () => view.container.querySelector('[data-collab-badge]')?.textContent
  try {
    // First paint never shows raw loading copy; the skeleton is delayed 300 ms.
    expect(view.container.textContent).not.toContain('Loading')
    await act(async () => tree.read(0).reject(failure))
    // H-5: plain-language error; the code only lives in the collapsed details.
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('协作情况读取失败')
    expect(view.container.querySelector('[role="alert"]')?.textContent).not.toContain('SESSION_QUERY_PERSISTENCE_FAILED')
    expect(badge()).toBe('2')
    await act(async () => publishBadge?.({ ...counts, running: 3, revision: 2 }))
    expect(badge()).toBe('3')
    await act(async () => button(view.container, '重试').click())
    await act(async () => tree.read(1).resolve(snapshot({ at: Date.now() })))
    expect(view.container.querySelector('[data-node-anchor="mgr"]')).not.toBeNull()
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
    await act(async () => tree.failPoll(failure))
    expect(view.container.querySelector('[data-node-anchor="mgr"]')).not.toBeNull()
    expect(view.container.querySelector('[data-collab-stale]')).not.toBeNull()
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
    await act(async () => button(view.container, '重试').click())
    await act(async () => tree.read(2).resolve(snapshot({ at: Date.now(), revision: 2, partial: ['summary-pending'] })))
    expect(view.container.querySelector('[data-collab-stale]')).toBeNull()
    expect(view.container.querySelector('[data-collab-partial]')).not.toBeNull()
    expect(badge()).toBe('3')
    expect(readBadge).toHaveBeenCalledTimes(1)
    const missing = Object.assign(new Error('The session could not be found.'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND', retryable: false })
    await act(async () => tree.failPoll(missing))
    expect(view.container.querySelector('[data-collab-stale]')).not.toBeNull()
    expect([...view.container.querySelectorAll('button')].some(candidate => candidate.textContent?.includes('重试'))).toBe(false)
  } finally { view.unmount() }
})

it('active-visibility-race fences snapshots by session even when the service source handle is reused', async () => {
  const tree = controlledSnapshots()
  const harness = serviceCtx({ byId: {}, projectionsBySession: {} })
  harness.register({ source: () => tree.source, actions: actionsSpy })
  const tasks = (sessionId: string, active: boolean) => createElement(SubagentView, { sessionId, active, ctx: harness.ctx })
  const view = renderRoot(tasks('root', true))
  const other = snapshot({ currentSessionId: 'other', rootId: 'other', nodes: { other: node('other', { kind: 'main' }) }, at: Date.now() })
  const setVisible = (visible: boolean) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  try {
    await act(async () => tree.read(0).resolve(snapshot({ revision: 90, at: Date.now() })))
    expect(view.container.querySelector('[data-node-anchor="root"]')).not.toBeNull()
    await act(async () => setVisible(false))
    view.rerender(tasks('other', false))
    expect(view.container.querySelector('[data-node-anchor="root"]')).toBeNull()
    expect(tree.reads).toHaveLength(1)
    await act(async () => setVisible(true))
    expect(tree.reads).toHaveLength(1)
    view.rerender(tasks('other', true))
    expect(tree.reads).toHaveLength(2)
    await act(async () => setVisible(false))
    await act(async () => setVisible(true))
    expect(tree.reads).toHaveLength(3)
    await act(async () => tree.read(2).resolve({ ...other, revision: 99 }))
    await act(async () => tree.read(1).resolve(snapshot({ revision: 100, at: Date.now() })))
    expect(view.container.querySelector('[data-node-anchor="other"]')).not.toBeNull()
    const down = Object.assign(new Error('Connection to the host was lost.'), { code: 'collab-disconnected', retryable: true })
    await act(async () => tree.failPoll(down))
    expect(view.container.querySelector('[data-collab-state="stale"]')).not.toBeNull()
    await act(async () => tree.establishGeneration(2, { ...other, nodes: { ...other.nodes, 'after-reconnect': node('after-reconnect', { parentId: 'other' }) } }))
    expect(view.container.querySelector('[data-node-anchor="after-reconnect"]')).not.toBeNull()
    expect(view.container.querySelector('[data-collab-state="ready"]')).not.toBeNull()
    expect(view.container.querySelector('[data-node-anchor="root"]')).toBeNull()
  } finally { view.unmount(); setVisible(true) }
})

it('a disconnected collaboration source reads as reconnecting, not as an error (H-10)', async () => {
  const tree = controlledSnapshots()
  const harness = serviceCtx({ byId: {}, projectionsBySession: {} })
  harness.register({ source: () => tree.source, actions: actionsSpy })
  const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
  try {
    const lost = Object.assign(new Error('Connection to the host was lost.'), { code: 'collab-disconnected', retryable: true })
    await act(async () => tree.read(0).reject(lost))
    expect(view.container.querySelector('[data-collab-reconnecting]')?.textContent).toBe('正在重新连接…')
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
  } finally { view.unmount() }
})

describe('PERF-002 tree store adapter (TODO backend-06)', () => {
  const onlyMain = (): CollabSnapshot => snapshot({ nodes: { root: node('root', { kind: 'main' }) } })
  function mockStore(initial: ReturnType<TreeSourceFace['getSnapshot']>) {
    let read = initial
    const listeners = new Set<() => void>()
    const retry = vi.fn()
    return {
      store: { getSnapshot: () => read, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }, retry },
      set(next: typeof read) { read = next; for (const l of [...listeners]) l() },
      listeners, retry,
    }
  }

  it('derives the contract fields for the five statuses and only shows empty when verified', () => {
    for (const status of ['loading', 'ready', 'partial', 'stale', 'error'] as const) {
      const derived = deriveTreeRead({ kind: 'store', read: { status, confirmedEmpty: true, snapshot: onlyMain() } })
      expect(derived.status).toBe(status)
      expect(derived.confirmedEmpty).toBe(status === 'ready')
    }
    expect(deriveTreeRead({ kind: 'store', read: { status: 'ready', snapshot: onlyMain() } }).confirmedEmpty).toBe(false)
    expect(deriveTreeRead({ kind: 'poll', read: undefined }).status).toBe('loading')
    expect(deriveTreeRead({ kind: 'poll', read: { status: 'partial', snapshot: onlyMain(), retryable: false, retry: () => {} } }).confirmedEmpty).toBe(false)
    expect(deriveTreeRead({ kind: 'poll', read: { status: 'ready', snapshot: onlyMain(), retryable: false, retry: () => {} } }).confirmedEmpty).toBe(true)
    expect(deriveTreeRead({ kind: 'poll', read: { status: 'ready', snapshot: snapshot(), retryable: false, retry: () => {} } }).confirmedEmpty).toBe(false)
  })

  it('uses the store only when both treeSource and treeActions exist', () => {
    const { store } = mockStore({ status: 'loading' })
    expect(treeSourceOf({ source: () => undefined, actions: () => undefined, treeSource: () => store } as never, 'root')).toBeUndefined()
    expect(treeSourceOf({ source: () => undefined, actions: () => undefined, treeSource: () => store, treeActions: () => ({}) } as never, 'root')).toBe(store)
  })

  it('shows the first Tasks rows while the store fills the same first-layer revision', async () => {
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} })
    const mock = mockStore({ status: 'loading' })
    const legacy = vi.fn(() => staticSource(onlyMain()))
    harness.register({ source: legacy, actions: actionsSpy, treeSource: () => mock.store, treeActions: actionsSpy } as never)
    const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
    const first = node('first-page-task', { parentId: 'root' }), last = node('last-page-task', { parentId: 'root' })
    const head = snapshot({ nodes: { ...onlyMain().nodes, [first.id]: first }, partial: ['root'] })
    try {
      await act(async () => mock.set({ status: 'partial', snapshot: head, confirmedEmpty: false }))
      expect(view.container.querySelector('[data-node-anchor="first-page-task"]')).not.toBeNull()
      expect(view.container.querySelector('[data-node-anchor="last-page-task"]')).toBeNull()
      expect(view.container.querySelector('[data-collab-partial]')).not.toBeNull()
      expect(view.container.querySelector('[data-collab-empty]')).toBeNull()
      expect(view.container.querySelector('[data-collab-partial] button')).toBeNull()
      const allKnown = { ...head, nodes: { ...head.nodes, [last.id]: last } }
      await act(async () => mock.set({ status: 'partial', snapshot: allKnown, retryable: true }))
      expect(view.container.querySelector('[data-node-anchor="last-page-task"]')).not.toBeNull()
      expect(view.container.querySelector('[data-collab-partial]')).not.toBeNull()
      await act(async () => button(view.container, '重试').click())
      expect(mock.retry).toHaveBeenCalledOnce()
      await act(async () => mock.set({ status: 'ready', snapshot: { ...allKnown, partial: undefined } }))
      expect(view.container.querySelector('[data-node-anchor="first-page-task"]')).not.toBeNull()
      expect(view.container.querySelector('[data-node-anchor="last-page-task"]')).not.toBeNull()
      expect(view.container.querySelector('[data-collab-partial]')).toBeNull()
      expect(mock.listeners.size).toBe(1)
      expect(legacy).not.toHaveBeenCalled()
    } finally { view.unmount() }
  })

  it('follows the push store while the Tasks tab is active in a hidden document', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} })
    const mock = mockStore({ status: 'loading' })
    harness.register({ source: () => staticSource(onlyMain()), actions: actionsSpy, treeSource: () => mock.store, treeActions: () => actionsSpy() } as never)
    const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
    try {
      await act(async () => { await Promise.resolve() })
      expect(mock.listeners.size).toBe(1)
      const head = snapshot({ nodes: { ...onlyMain().nodes, hiddenTask: node('hiddenTask', { parentId: 'root' }) }, partial: ['root'] })
      await act(async () => mock.set({ status: 'partial', snapshot: head }))
      expect(view.container.querySelector('[data-node-anchor="hiddenTask"]')).not.toBeNull()
    } finally {
      view.unmount()
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    }
  })

  it('renders from the store without the legacy poll and shows empty only for a verified ready level', async () => {
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList)
    const mock = mockStore({ status: 'loading' })
    const legacy = vi.fn()
    harness.register({ source: () => { legacy(); return staticSource(onlyMain()) }, actions: actionsSpy, treeSource: () => mock.store, treeActions: () => actionsSpy() } as never)
    const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
    try {
      await act(async () => { await Promise.resolve() })
      expect(mock.listeners.size).toBe(1)
      await act(async () => mock.set({ status: 'partial', snapshot: onlyMain() }))
      expect(view.container.querySelector('[data-collab-empty]')).toBeNull()
      await act(async () => mock.set({ status: 'ready', confirmedEmpty: true, snapshot: onlyMain() }))
      expect(view.container.querySelector('[data-collab-empty]')).not.toBeNull()
      await act(async () => mock.set({ status: 'stale', snapshot: onlyMain() }))
      expect(view.container.querySelector('[data-collab-empty]')).toBeNull()
      expect(view.container.querySelector('[data-collab-stale]')).not.toBeNull()
      await act(async () => mock.set({ status: 'error', lastError: { code: 'X' }, retryable: true }))
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('协作情况读取失败')
      await act(async () => button(view.container, '重试').click())
      expect(mock.retry).toHaveBeenCalledOnce()
      expect(legacy).not.toHaveBeenCalled()
    } finally { view.unmount() }
  })
})

describe('PERF-002 binding lifecycle (TODO backend-06)', () => {
  const onlyMain = (): CollabSnapshot => snapshot({ nodes: { root: node('root', { kind: 'main' }) } })
  function store(read: ReturnType<TreeSourceFace['getSnapshot']>) {
    const listeners = new Set<() => void>()
    return { listeners, face: { getSnapshot: () => read, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }, retry: vi.fn() } }
  }

  it('moves from the transitional poll to the store once treeSource starts returning one (late mount)', async () => {
    vi.useFakeTimers()
    try {
      const harness = serviceCtx({ byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList)
      const tree = store({ status: 'ready', confirmedEmpty: true, snapshot: onlyMain() })
      let mounted = false
      const legacy = vi.fn(() => staticSource(onlyMain()))
      harness.register({ source: legacy, actions: actionsSpy, treeSource: () => (mounted ? tree.face : undefined), treeActions: () => actionsSpy() } as never)
      const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
      try {
        await act(async () => { await Promise.resolve() })
        expect(legacy).toHaveBeenCalled()
        expect(tree.listeners.size).toBe(0)
        mounted = true
        await act(async () => { vi.advanceTimersByTime(600) })
        expect(tree.listeners.size).toBe(1)
        expect(view.container.querySelector('[data-collab-empty]')).not.toBeNull()
      } finally { view.unmount() }
    } finally { vi.useRealTimers() }
  })

  it('re-subscribes to the new store after the service re-registers (HMR)', async () => {
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList)
    const first = store({ status: 'loading' })
    const second = store({ status: 'ready', confirmedEmpty: true, snapshot: onlyMain() })
    harness.register({ source: () => staticSource(onlyMain()), actions: actionsSpy, treeSource: () => first.face, treeActions: () => actionsSpy() } as never)
    const view = renderRoot(createElement(SubagentView, { sessionId: 'root', active: true, ctx: harness.ctx }))
    try {
      await act(async () => { await Promise.resolve() })
      expect(first.listeners.size).toBe(1)
      await act(async () => { harness.register({ source: () => staticSource(onlyMain()), actions: actionsSpy, treeSource: () => second.face, treeActions: () => actionsSpy() } as never) })
      expect(first.listeners.size).toBe(0)
      expect(second.listeners.size).toBe(1)
    } finally { view.unmount() }
  })

  it('the header badge and its drawer read the same viewer binding, never the legacy poll', async () => {
    const harness = serviceCtx({ byId: {}, projectionsBySession: {} } as unknown as SidebarSessionList)
    const tree = store({ status: 'ready', snapshot: snapshot() })
    const badgeListeners = new Set<() => void>()
    const legacyBadge = vi.fn()
    const legacySource = vi.fn()
    harness.register({
      source: () => { legacySource(); return staticSource(snapshot()) }, actions: actionsSpy,
      badgeSource: () => { legacyBadge(); return { getSnapshot: async () => ({ revision: 1, total: 9, running: 9, decisions: 0, partial: false }), subscribe: () => () => {} } },
      treeSource: () => tree.face, treeActions: () => actionsSpy(),
      treeBadgeSource: () => ({ getSnapshot: () => ({ status: 'ready', value: { revision: 1, total: 2, running: 1, decisions: 0, partial: false } }), subscribe: (l: () => void) => { badgeListeners.add(l); return () => { badgeListeners.delete(l) } }, retry: () => {} }),
    } as never)
    const view = renderRoot(createElement(CollabRunBadge, { sessionId: 'root', ctx: harness.ctx }))
    try {
      await act(async () => { await Promise.resolve() })
      expect(view.container.querySelector('[data-collab-badge]')?.textContent).toBe('1')
      expect(badgeListeners.size).toBe(1)
      await act(async () => { (view.container.querySelector('[data-collab-badge]')!.closest('button') as HTMLButtonElement).click() })
      expect(tree.listeners.size).toBe(1)
      expect(legacyBadge).not.toHaveBeenCalled()
      expect(legacySource).not.toHaveBeenCalled()
    } finally { view.unmount() }
  })
})

it('a lazy parent starts collapsed and reads its children once on expand (PERF-002 retainParent)', async () => {
  const snap = snapshot({ nodes: { root: node('root', { kind: 'main' }), mgr: node('mgr', { parentId: 'root', kind: 'manager' }) } })
  const release = vi.fn()
  const retainParent = vi.fn(() => release)
  const parents = new Map([['mgr', { hasChildren: true as const, knownChildCount: 2 }]])
  const view = renderRoot(createElement(CollabPanel, { snapshot: snap, actions: undefined, active: true, view: 'tree', parents, retainParent }))
  try {
    const toggle = () => view.container.querySelector<HTMLButtonElement>('[data-node-anchor="mgr"] button[aria-expanded]') ?? [...view.container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].at(-1)!
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(retainParent).not.toHaveBeenCalled()
    await act(async () => toggle().click())
    expect(retainParent).toHaveBeenCalledTimes(1)
    expect(retainParent).toHaveBeenCalledWith('mgr')
    await act(async () => toggle().click())
    expect(release).toHaveBeenCalledTimes(1)
  } finally { view.unmount() }
})

it('a pushed first level is not marked stale by its age (PERF-002 status decides)', () => {
  const old = snapshot({ at: Date.now() - 10 * 60_000 })
  const view = renderRoot(createElement(CollabPanel, { snapshot: old, actions: undefined, active: true, view: 'tree', treeStatus: 'ready', read: { status: 'ready', snapshot: old, retryable: false, retry: () => {} } }))
  try { expect(view.container.querySelector('[data-collab-stale]')).toBeNull() } finally { view.unmount() }
})

describe('node menu and detail card share the overlay stack (P1-10, H-4/A-2)', () => {
  const more = (container: HTMLElement, id: string) => container.querySelector<HTMLButtonElement>(`[data-node-anchor="${id}"] button[aria-label*="${id === 'mgr' ? '插件系统设计' : id}"]`)
    ?? [...container.querySelectorAll<HTMLButtonElement>(`[data-node-anchor="${id}"] button`)].find(b => b.getAttribute('aria-label')?.includes('更多') || b.getAttribute('aria-label')?.includes('More'))!
  it('a second click on the same trigger closes the menu, and Escape returns focus to it', async () => {
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: actionsSpy(), active: true, view: 'tree' }))
    try {
      const trigger = more(view.container, 'mgr')
      trigger.focus()
      await act(async () => trigger.click())
      expect(document.querySelector('[data-collab-menu="mgr"]')).not.toBeNull()
      await act(async () => trigger.click())
      expect(document.querySelector('[data-collab-menu="mgr"]')).toBeNull()
      trigger.focus()
      await act(async () => trigger.click())
      expect(document.activeElement?.closest('[data-collab-menu]')).not.toBeNull()
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
      expect(document.querySelector('[data-collab-menu]')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    } finally { view.unmount() }
  })

  it('opening the node menu closes an open detail card (one overlay at a time)', async () => {
    const view = renderRoot(createElement(CollabPanel, { snapshot: snapshot(), actions: actionsSpy(), active: true, view: 'tree' }))
    try {
      const row = view.container.querySelector<HTMLElement>('[data-node-anchor="exec"]')!
      await act(async () => row.click())
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      const trigger = more(view.container, 'mgr')
      trigger.focus()
      await act(async () => trigger.click())
      expect(document.querySelector('[data-collab-menu="mgr"]')).not.toBeNull()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    } finally { view.unmount() }
  })
})

it('an archived session (PERF-009 forbidden) shows a plain error, no tree, no retry and no reconnecting line', () => {
  const view = renderRoot(createElement(CollabPanel, {
    snapshot: undefined, actions: undefined, active: true, view: 'tree', treeStatus: 'error',
    read: { status: 'error', snapshot: undefined, lastError: { code: 'collab-forbidden', message: 'forbidden', retryable: false }, retryable: false, retry: () => {} },
  }))
  try {
    expect(view.container.querySelector('[role="alert"]')).not.toBeNull()
    expect(view.container.querySelector('[data-node-anchor]')).toBeNull()
    expect(view.container.querySelector('[data-collab-reconnecting]')).toBeNull()
    expect([...view.container.querySelectorAll('button')].some(button => /Retry|重试/.test(button.textContent ?? ''))).toBe(false)
  } finally { view.unmount() }
})
