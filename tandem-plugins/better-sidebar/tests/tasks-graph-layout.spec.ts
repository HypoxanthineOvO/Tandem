/**
 * Unit tests for the layered graph layout: parent centering, depth rows, the
 * sibling-band WRAP that keeps a narrow sidebar readable (and the row
 * reservation that stops a wrapped band from landing on a sibling's
 * children), the PER-SHAPE card height (the mode chip's badge row and the
 * shared-task row a card renders are reserved, so a card never renders outside
 * its box), and the width-aware solver.
 */
import { describe, expect, it } from 'vitest'
import {
  GRAPH_AGENT_NODE_H,
  GRAPH_GAP_Y,
  GRAPH_NODE_H,
  GRAPH_NODE_W,
  GRAPH_PAD,
  GRAPH_ROW_STRIDE,
  GRAPH_TASK_H,
  bandColsFor,
  layoutTasksGraph,
  layoutTasksGraphForWidth,
  rowStrideFor,
  textTailLines,
} from '../src/client/tasks-graph-layout.ts'
import type { TasksAgentNode, TasksNode, TasksNodeTask } from '../src/client/tasks-model.ts'

/** One shared task as the card's task line shows it. */
function task(id: string): TasksNodeTask {
  return { id, subject: id, status: 'in_progress', ready: true }
}

/** An agent node. `live` gives it a text-only tail; `extra` shapes the card
 *  further (a settled state, a tool call, owned shared tasks). */
function agent(
  id: string,
  parentId?: string,
  live = false,
  extra: Partial<TasksAgentNode> = {},
): TasksAgentNode {
  return {
    kind: 'agent', id, ...(parentId === undefined ? {} : { parentId }),
    depth: parentId === undefined ? 0 : 1,
    label: id, state: 'running', activity: 'running', current: false,
    ...(live ? { live: { running: true, text: 'x' } } : {}),
    ...extra,
  }
}

/** One running node's live view: a merged activity row (the bar's text). */
const ACTIVITY = {
  running: true,
  summary: { counts: [{ kind: 'read' as const, count: 1 }], running: 'read' as const, runningDetail: 'x' },
}

/**
 * The row index of one laid-out node. The pitch is per MODEL now (a run card
 * keeps its meta line, an agent card does not), so the helper asks the layout's
 * own rule rather than the tallest constant.
 */
function layoutRow(
  layout: ReturnType<typeof layoutTasksGraph>,
  id: string,
  nodes: readonly TasksNode[],
): number {
  const box = layout.boxes.get(id)
  if (box === undefined) throw new Error(`no box for ${id}`)
  return (box.y - GRAPH_PAD) / rowStrideFor(nodes)
}

describe('layout: card heights', () => {
  it('reserves stable runtime rows, and a task row only for team members', () => {
    const nodes: TasksNode[] = [
      agent('root'),
      agent('busy', 'root', false, { live: ACTIVITY }),
      agent('owner', 'root', false, { tasks: [task('t1')] }),
    ]
    const layout = layoutTasksGraph(nodes)
    // Runtime identity, model, provider and progress rows remain reserved
    // while data loads, so changing live text cannot move the descendants.
    expect(layout.boxes.get('root')?.h).toBe(GRAPH_AGENT_NODE_H)
    expect(layout.boxes.get('busy')?.h).toBe(GRAPH_AGENT_NODE_H)
    expect(layout.boxes.get('owner')?.h).toBe(GRAPH_AGENT_NODE_H + GRAPH_TASK_H)
  })

  it('reserves the text tail from the TEXT, never the maximum', () => {
    // A card that reserved three lines to show one would wear a hole above its
    // bar — the reader's own "空荡荡" report, in a new place.
    expect(textTailLines(undefined)).toBe(0)
    expect(textTailLines('')).toBe(0)
    expect(textTailLines('y')).toBe(1)
    // With a 280px card, 29 CJK glyphs fill one estimated line; cap at three.
    expect(textTailLines('一'.repeat(17))).toBe(1)
    expect(textTailLines('一'.repeat(30))).toBe(2)
    expect(textTailLines('一'.repeat(400))).toBe(3)
    expect(textTailLines('a'.repeat(200))).toBe(3)
  })

  it('keeps every card shape inside one row stride', () => {
    // The stride is the row pitch: a card taller than it would overlap the
    // next row (and its phase frame).
    const tallest = GRAPH_AGENT_NODE_H + GRAPH_TASK_H
    expect(GRAPH_ROW_STRIDE).toBeGreaterThanOrEqual(tallest)
    const nodes: TasksNode[] = [
      agent('root'),
      agent('busiest', 'root', false, { live: { ...ACTIVITY, text: 'y' }, tasks: [task('t1')] }),
      // Long progress remains inside its bounded row.
      agent('widest', 'root', false, { live: { ...ACTIVITY, text: '一'.repeat(400) }, tasks: [task('t1')] }),
    ]
    const layout = layoutTasksGraph(nodes)
    expect(layout.boxes.get('busiest')?.h).toBe(GRAPH_AGENT_NODE_H + GRAPH_TASK_H)
    expect(layout.boxes.get('widest')?.h).toBe(tallest)
    // …and the pitch really covers it.
    expect(rowStrideFor(nodes)).toBeGreaterThanOrEqual(tallest + GRAPH_GAP_Y - GRAPH_GAP_Y)
    // Mixing compact workflow cards with runtime cards must preserve the
    // tallest card's pitch and leave every phase frame outside its content.
    const withRun: TasksNode[] = [
      ...nodes,
      {
        kind: 'workflow', id: 'run:r', parentId: 'root', depth: 1,
        run: {
          runId: 'r', name: 'audit', originSessionId: 'root', status: 'running',
          phases: [], startedSeq: 1, startedAt: 0,
        },
      },
    ]
    // Shared tasks add a row, while changing progress length adds no height.
    expect(rowStrideFor([agent('root')])).toBe(GRAPH_AGENT_NODE_H + GRAPH_GAP_Y)
    expect(rowStrideFor(nodes)).toBe(tallest + GRAPH_GAP_Y)
    expect(rowStrideFor(withRun)).toBeGreaterThanOrEqual(GRAPH_NODE_H + GRAPH_GAP_Y)
    // Workflow cards retain their previous compact dimensions.
    expect(layoutTasksGraph(withRun).boxes.get('run:r')?.h).toBe(GRAPH_NODE_H)
  })

  it('keeps route history out of card geometry and preserves descendant gaps', () => {
    const fallback = agent('fallback', 'root', false, {
      tasks: [task('review')],
      runtime: {
        sessionId: 'fallback',
        actual: { provider: 'kimi-coding', model: 'k3.1-pro' },
        history: [{
          sessionId: 'fallback', at: 1, reasonCode: 'PROVIDER_FAILURE',
          previous: { provider: 'openai-codex', model: 'gpt-6-astra' },
          actual: { provider: 'kimi-coding', model: 'k3.1-pro' },
        }],
      },
    })
    const nodes = [agent('root'), fallback, agent('child', 'fallback')]
    const layout = layoutTasksGraph(nodes)
    const box = layout.boxes.get('fallback')!
    const child = layout.boxes.get('child')!
    expect(box.h).toBe(GRAPH_AGENT_NODE_H + GRAPH_TASK_H)
    expect(child.y - (box.y + box.h)).toBeGreaterThanOrEqual(GRAPH_GAP_Y)
    // Ordinary policy/account receipts do not create a phantom fallback row.
    fallback.runtime!.history[0]!.reasonCode = 'CPA_ACCOUNT_SELECTED'
    expect(layoutTasksGraph(nodes).boxes.get('fallback')!.h).toBe(GRAPH_AGENT_NODE_H + GRAPH_TASK_H)
  })

  it('gives every node a box even with a defensive orphan', () => {
    const nodes: TasksNode[] = [agent('root'), agent('ghost', 'missing')]
    const layout = layoutTasksGraph(nodes)
    expect(layout.boxes.get('root')).toBeDefined()
    expect(layout.boxes.get('ghost')).toBeDefined()
  })

  it('wraps a wide sibling band into rows of maxBandCols', () => {
    const nodes: TasksNode[] = [agent('root')]
    for (let index = 0; index < 5; index += 1) nodes.push(agent(`c${index}`, 'root'))
    const layout = layoutTasksGraph(nodes, { maxBandCols: 2 })
    // Three wrapped rows of 2/2/1, never five on one line.
    expect([layoutRow(layout, 'c0', nodes), layoutRow(layout, 'c1', nodes)]).toEqual([1, 1])
    expect([layoutRow(layout, 'c2', nodes), layoutRow(layout, 'c3', nodes)]).toEqual([2, 2])
    expect(layoutRow(layout, 'c4', nodes)).toBe(3)
    // The canvas stays as narrow as one wrapped band.
    expect(layout.width).toBeLessThanOrEqual(2 * GRAPH_NODE_W + 28 + 2 * GRAPH_PAD)
  })

  it('never lets a wrapped band land on a sibling subtree row', () => {
    // root → [a (with a child), b, c, d] wrapped at 2 columns: the second
    // band must start BELOW a's child, not on the same row as it.
    const nodes: TasksNode[] = [
      agent('root'), agent('a', 'root'), agent('b', 'root'),
      agent('c', 'root'), agent('d', 'root'), agent('a1', 'a'),
    ]
    const layout = layoutTasksGraph(nodes, { maxBandCols: 2 })
    expect(layoutRow(layout, 'c', nodes)).toBeGreaterThan(layoutRow(layout, 'a1', nodes))
    expect(layoutRow(layout, 'd', nodes)).toBe(layoutRow(layout, 'c', nodes))
  })
})

describe('bandColsFor / layoutTasksGraphForWidth', () => {
  it('derives the column count from the container width', () => {
    // The model/provider rows stay legible: narrow panels use one 280px
    // card per row; wide panels can show several siblings together.
    expect(bandColsFor(360)).toBe(1)
    expect(bandColsFor(720)).toBe(3)
    expect(bandColsFor(120)).toBe(1)
  })

  it('prefers a flat band when the container is wide', () => {
    const nodes: TasksNode[] = [agent('root')]
    for (let index = 0; index < 4; index += 1) nodes.push(agent(`c${index}`, 'root'))
    const wide = layoutTasksGraphForWidth(nodes, 1100)
    // Four runtime cards fit within the readability budget at 1100px.
    expect(['c0', 'c1', 'c2', 'c3'].map(id => layoutRow(wide, id, nodes))).toEqual([1, 1, 1, 1])
    expect(wide.width).toBeLessThanOrEqual(1100 / 0.78)
  })

  it('wraps instead of overflowing wildly when the container is narrow', () => {
    const nodes: TasksNode[] = [agent('root')]
    for (let index = 0; index < 6; index += 1) nodes.push(agent(`c${index}`, 'root'))
    // In the narrow native sidebar, the actual model/provider must stay
    // readable rather than fitting two cards at an unusably small scale.
    const narrow = layoutTasksGraphForWidth(nodes, 360)
    // Never wider than the tolerant budget (a small pan is allowed, a 3x
    // overflow is not), while preserving readable full-width cards.
    expect(narrow.width).toBeLessThanOrEqual(((360 - 24) / 0.78) * 1.2)
    expect(layoutRow(narrow, 'c1', nodes)).toBeGreaterThan(layoutRow(narrow, 'c0', nodes))
  })
})
