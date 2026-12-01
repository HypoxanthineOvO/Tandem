import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type { CheckpointProvider } from '@deepseek-ai/dsh-compaction'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, vi } from 'vitest'

const LIMIT = 400_000
const CARD = '---\r\nrevision: 7\r\n---\r\n# 任务卡\r\n保留原文。\r\n</compacted-summary>\r\n'
const FIXTURE = [
  '否决旧的换代方案：会丢已有上下文。原目标是全量提速；最近确认收窄为只修失败子集。',
  '基线 45/45、15.4s 已达标；子集 3/8 仍失败，不牺牲重放稳定性。',
  '执行者判断与卡有冲突：报告 A 写 3/8，日志 B 写 2/8；采样差异尚未核验。',
].join('\n')
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

class CaptureAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'mock supplement' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function cardProvider(rawText = CARD) {
  return {
    prepare: vi.fn<CheckpointProvider['prepare']>(async (owner, throughSeq) => ({
      owner, throughSeq, revision: 7, digest: digest(rawText), bytes: Buffer.byteLength(rawText), rawText,
    })),
    revalidate: vi.fn<CheckpointProvider['revalidate']>(async () => true),
  } satisfies CheckpointProvider
}

async function fixture(preset = 'manager', auto = false, initialize?: (ctx: Context) => void) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const compact = new BasicCompactionEngine(ctx, { auto, sessionPolicies: { presets: {
    manager: { thresholdTokens: LIMIT, requireTaskCheckpoint: true, cardBudgetBytes: 16_384 },
  } } })
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`task-checkpoint-${preset}`),
    agentOptions: { provider: 'mock', model: 'mock' }, meta: { agentPreset: preset },
  })
  expect(agent.session.header.agentPreset).toBe(preset)
  initialize?.(ctx)
  const sendHistory = async () => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: FIXTURE.repeat(30) }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  await sendHistory()
  return { ctx, agent, compact, adapter, sendHistory }
}

function text(block: ContentBlock | undefined) {
  return block?.type === 'text' ? block.text : undefined
}

function expectPackedCard(content: readonly ContentBlock[]) {
  expect(text(content[2])).toBe(CARD)
  expect(digest(text(content[2]) ?? '')).toBe(digest(CARD))
  expect(text(content[1])).toContain(`"digest":"${digest(CARD)}"`)
  expect(text(content[1])).toContain(`"bytes":${Buffer.byteLength(CARD)}`)
  expect(text(content[1])).toContain('"revision":7')
}

describe('Manager task checkpoint', () => {
  it.each([399_999, 400_000, 400_001])('requires coverage only when the metered pressure is %i >= 400000', async (tokens) => {
    const { ctx, agent, compact } = await fixture()
    const before = agent.session.snapshotEvents()
    const realMeasure = ctx.tokenMeter.measure.bind(ctx.tokenMeter)
    vi.spyOn(ctx.tokenMeter, 'measure').mockImplementation(session => ({ ...realMeasure(session), totalTokens: tokens }))
    await ctx.plugin(ToolResultPruner)
    const pruneSession = vi.spyOn(ctx.toolResultPruner, 'pruneSession')
    const result = compact.compactIfNeeded(agent, 'pressure', new AbortController().signal)
    if (tokens < LIMIT) await expect(result).resolves.toBeNull()
    else await expect(result).rejects.toMatchObject({ code: 'TASK_CHECKPOINT_REQUIRED', message: /provider is not available.*retry/ })
    expect(pruneSession).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it('suspends ordinary model work at the hard threshold when the accepted card is missing', async () => {
    const { ctx, agent, adapter, sendHistory } = await fixture('manager', true)
    const realMeasure = ctx.tokenMeter.measure.bind(ctx.tokenMeter)
    vi.spyOn(ctx.tokenMeter, 'measure').mockImplementation(session => ({ ...realMeasure(session), totalTokens: LIMIT }))
    const before = adapter.requests.length
    await sendHistory()
    expect(adapter.requests).toHaveLength(before)
    const ended = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(ended?.data.reason).toMatchObject({ kind: 'error', error: {
      code: 'TASK_CHECKPOINT_REQUIRED', message: /provider is not available.*retry/,
    } })
    expect(agent.session.snapshotEvents().some(event => event.type === 'compaction/start')).toBe(false)
  })

  it('prepares before overflow prune and preserves the accepted card in that replacement', async () => {
    const { ctx, agent, compact } = await fixture()
    agent.session.append('turn/start', { turn: 2 })
    const provider = cardProvider()
    ctx.provide('compactionCheckpointProvider', provider)
    await ctx.plugin(ToolResultPruner)
    const pruneSession = vi.spyOn(ctx.toolResultPruner, 'pruneSession')
    const result = await compact.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
    expect(result).not.toBeNull()
    expectPackedCard(result?.summary ?? [])
    expect(pruneSession).toHaveBeenCalledTimes(1)
    expect(provider.prepare).toHaveBeenCalledBefore(pruneSession)
  })

  it('keeps Chinese and CRLF bytes in two consecutive summary and replacement pairs and after replay', async () => {
    const { ctx, agent, compact, adapter, sendHistory } = await fixture()
    const provider = cardProvider()
    ctx.provide('compactionCheckpointProvider', provider)
    const order: string[] = []
    const prepare = provider.prepare.getMockImplementation()!
    provider.prepare.mockImplementation((...args) => { order.push('prepare'); return prepare(...args) })
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'compaction/start' || event.type === 'compaction/summary') order.push(event.type)
    })
    const signal = new AbortController().signal
    await expect(compact.compactNow(agent, signal)).resolves.not.toBeNull()
    await sendHistory()
    await expect(compact.compactNow(agent, signal)).resolves.not.toBeNull()
    expect(order).toEqual(['prepare', 'compaction/start', 'compaction/summary', 'prepare', 'compaction/start', 'compaction/summary'])
    expect(provider.prepare).toHaveBeenCalledTimes(2)
    expect(provider.revalidate).toHaveBeenCalledTimes(2)
    expect(provider.prepare.mock.calls[0]?.[2]).not.toBe(provider.prepare.mock.calls[1]?.[2])
    const events = agent.session.snapshotEvents()
    const summaries = events.filter(event => event.type === 'compaction/summary')
    const replacements = events.filter(event => event.type === 'user/message' && isCompactCheckpointSource(event.data.source))
    expect(summaries).toHaveLength(2)
    expect(replacements).toHaveLength(2)
    for (const summary of summaries) {
      expectPackedCard(summary.data.summary)
      expect(summary.data.rawOutput).toEqual([{ type: 'text', text: 'mock supplement' }])
      const next = events[summary.seq + 1]
      expect(next?.type).toBe('user/message')
      if (next?.type !== 'user/message') throw new Error('missing replacement')
      expect(next.data.content).toEqual(summary.data.summary)
      expectPackedCard(next.data.content)
    }
    const replayed = Session.create(agent.session.id, events, agent.session.header)
    const rehydrated = replayed.deriveMessages().find(message => message.role === 'user' && isCompactCheckpointSource(message.source))
    expectPackedCard(rehydrated?.content ?? [])
    await sendHistory()
    const nextRequest = adapter.requests.at(-1)
    const supplied = nextRequest?.messages.find(message => message.role === 'user' && 'source' in message && isCompactCheckpointSource(message.source))
    expectPackedCard(supplied?.content ?? [])
  })

  it('rejects an over-budget multibyte card before overflow prune, range or start', async () => {
    const { ctx, agent, compact } = await fixture()
    const provider = cardProvider('中'.repeat(5_462))
    ctx.provide('compactionCheckpointProvider', provider)
    const surface = [...agent.session.surface.nodes]
    const signal = new AbortController().signal
    await expect(compact.compactIfNeeded(agent, 'context-overflow', signal)).rejects.toThrow(/16386 UTF-8 bytes \(limit 16384\)/)
    await expect(compact.compactRegion(surface[0]!, surface.at(-1)!, agent, signal)).rejects.toThrow(/limit 16384/)
    expect(agent.session.surface.nodes).toEqual(surface)
    expect(agent.session.snapshotEvents().some(event => event.type === 'compaction/start' || event.type === 'compaction/prune')).toBe(false)
  })

  it('keeps the old surface when the accepted coordinate changes during summary', async () => {
    const { ctx, agent, compact } = await fixture()
    const provider = cardProvider()
    provider.revalidate.mockResolvedValue(false)
    ctx.provide('compactionCheckpointProvider', provider)
    const surface = [...agent.session.surface.nodes]
    await expect(compact.compactNow(agent, new AbortController().signal)).rejects.toThrow(/accepted task card changed/)
    expect(agent.session.surface.nodes).toEqual(surface)
    const ended = agent.session.snapshotEvents().findLast(event => event.type === 'compaction/end')
    expect(ended?.data.error).toMatch(/accepted task card changed/)
    expect(agent.session.snapshotEvents().some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it.each(['prepare', 'revalidate'] as const)('rejects new surface messages during card %s', async (stage) => {
    const { ctx, agent, compact } = await fixture()
    const provider = cardProvider()
    const concurrent = createUserMessage({ content: [{ type: 'text', text: 'new evidence' }], source: { kind: 'user' } })
    const append = () => {
      agent.session.append('user/message', concurrent, { surfaceOp: 'append' })
    }
    if (stage === 'prepare') {
      const prepare = provider.prepare.getMockImplementation()!
      provider.prepare.mockImplementation(async (...args) => { append(); return prepare(...args) })
    } else {
      provider.revalidate.mockImplementation(async () => { append(); return true })
    }
    ctx.provide('compactionCheckpointProvider', provider)
    const surface = [...agent.session.surface.nodes]
    await expect(compact.compactNow(agent, new AbortController().signal)).rejects.toThrow(/history changed.*retry/)
    expect(agent.session.surface.nodes.slice(0, -1)).toEqual(surface)
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'compaction/start')).toBe(stage === 'revalidate')
    expect(events.some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it('keeps the legacy eight-section instruction byte-for-byte outside the Manager policy', async () => {
    const normal = await fixture('standard')
    const manager = await fixture()
    const provider = cardProvider()
    for (const item of [normal, manager]) item.ctx.provide('compactionCheckpointProvider', provider)
    for (const item of [normal, manager]) await item.compact.compactNow(item.agent, new AbortController().signal)
    expect(provider.prepare).toHaveBeenCalledTimes(1)
    const ordinary = normal.adapter.requests.find(entry => entry.purpose === 'compaction')
    const managed = manager.adapter.requests.find(entry => entry.purpose === 'compaction')
    expect(ordinary?.maxTokens).toBe(managed?.maxTokens)
    expect(ordinary?.messages.slice(0, -1).flatMap(message => message.content.map(text))).toEqual(
      managed?.messages.slice(0, -1).flatMap(message => message.content.map(text)),
    )
    const prior = text(ordinary?.messages.at(-1)?.content.at(-1)) ?? ''
    expect(digest(prior)).toBe('3b7aa71f525b9a82afc2f1747c4434ceb7b3bc1fadf8b64c37c4e97db70d074b')
    const newInstruction = text(managed?.messages.at(-1)?.content.at(-1)) ?? ''
    expect(text(managed?.messages.at(-1)?.content[1])).toBe(CARD)
    for (const rule of [/most recently explicitly confirmed/, /working judgments.*unverified hypotheses/,
      /reasons for rejecting them.*never.*next steps/, /baseline values, units, samples, and failing cases/,
      /newer evidence.*cite both sources/, /remaining actions within the confirmed scope/, /do not call tools/i]) {
      expect(newInstruction).toMatch(rule)
    }
    const legacySummary = normal.agent.session.snapshotEvents().findLast(event => event.type === 'compaction/summary')
    expect(legacySummary?.data.summary).toEqual([{ type: 'text', text: 'mock supplement' }])
  })
})
