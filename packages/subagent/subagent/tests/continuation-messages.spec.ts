import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it } from 'vitest'
import { createUserMessage, ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createSettlementMessage, settlementModelNotice } from '../src/continuation-messages.ts'

const childId = brandString<SessionId>('settled-child')
const summary = { type: 'text', text: `Background subagent ${childId} finished and will do no further work unless you send it more.` }
const reasoning: ContentBlock = { type: 'reasoning', text: 'private child reasoning' }
const toolCall: ContentBlock = { type: 'tool-call', id: brandString<ToolCallId>('child-call'), name: 'read', arguments: '{}' }

describe('settlement attribution', () => {
  it.each(['completed', 'aborted', 'max-tokens', 'refusal', 'error'] as const)(
    'records the exact %s stop reason without changing model content', (stopReason) => {
      const terminal = { stopReason, output: [{ type: 'text' as const, text: '  answer\n' }] }
      const message = createSettlementMessage(childId, terminal)
      expect(message.source).toMatchObject({
        kind: 'subagent-settled', form: 'notice',
        senderSessionId: childId, stopReason,
      })
      expect(message.content.slice(1)).toEqual([
        { type: 'text', text: 'Its closing message:' },
        ...terminal.output,
      ])
    },
  )

  it('preserves historical notices without inferring missing attribution from English', () => {
    const source = { kind: 'subagent-settled' as const, form: 'notice' as const,
      summary: 'Historical runtime summary', senderSessionId: childId }
    const content = [{ type: 'text' as const, text: 'Background subagent settled-child finished.' }]
    const message = createUserMessage({ source, content })
    expect(message.source).toEqual(source)
    expect(message.source).not.toHaveProperty('stopReason')
    expect(message.content).toEqual(content)
  })
})

describe('continuable settlement content', () => {
  it.each([
    ['reasoning before the answer', [reasoning, { type: 'text', text: 'answer' }]],
    ['a tool call after the answer', [{ type: 'text', text: 'answer' }, toolCall]],
  ] satisfies [string, ContentBlock[]][])('reports only the closing text with %s', (_label, output) => {
    const original = structuredClone(output)
    const message = createSettlementMessage(childId, { stopReason: 'completed', output })

    expect(message.role).toBe('user')
    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: 'answer' },
    ])
    expect(output).toEqual(original)
  })

  it.each([
    ['empty output', []],
    ['reasoning-only output', [reasoning]],
    ['empty text', [{ type: 'text', text: '' }]],
  ] satisfies [string, ContentBlock[]][])('reports no closing message for %s', (_label, output) => {
    const message = createSettlementMessage(childId, { stopReason: 'completed', output })

    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'It left no closing message.' },
    ])
  })

  it('preserves text block order and bytes around omitted reasoning and tool calls', () => {
    const first: ContentBlock = { type: 'text', text: '  first\n' }
    const second: ContentBlock = { type: 'text', text: '\n第二段  ' }
    const message = createSettlementMessage(childId, {
      stopReason: 'completed',
      output: [reasoning, first, toolCall, second],
    })

    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'Its closing message:' },
      first,
      second,
    ])
  })
})

it('pins verified, fallback, and unavailable model identity lines after the result', () => {
  const session = Session.create(childId)
  const child = { session, options: { provider: 'primary', model: 'preferred' } } as Agent
  expect(settlementModelNotice(child)).toMatchInlineSnapshot(`"实际模型：未核验（子会话没有实际请求记录）。"`)
  session.append('request/context', { provider: 'primary', model: 'preferred' })
  expect(settlementModelNotice(child)).toMatchInlineSnapshot(`"实际模型：primary/preferred。"`)
  session.append('request/context', { provider: 'backup', model: 'actual' })
  const notice = settlementModelNotice(child)
  expect(notice).toMatchInlineSnapshot(`"实际模型：backup/actual（备用；选定模型：primary/preferred）。"`)
  const message = createSettlementMessage(childId, { stopReason: 'completed', output: [{ type: 'text', text: 'answer' }] }, true, notice)
  expect(message.content.at(-1)).toEqual({ type: 'text', text: notice })
  expect(settlementModelNotice()).toMatchInlineSnapshot(`"实际模型：未核验（外部子代理未提供实际请求记录）。"`)
})

it('keeps physical route text while an optional policy controls fallback attribution', () => {
  const session = Session.create(childId)
  const child = { session, options: { provider: 'anthropic', model: 'claude-opus-5-5' } } as Agent
  const equivalence = {
    isSameRoute: (selected: { provider: string; model: string }, actual: { provider: string; model: string }) =>
      selected.provider === actual.provider && selected.model === actual.model.replace(/^channel-[a-e]\//, ''),
  }
  session.append('request/context', { provider: 'anthropic', model: 'channel-a/claude-opus-5-5' })
  expect(settlementModelNotice(child, equivalence)).toMatchInlineSnapshot(`"实际模型：anthropic/channel-a/claude-opus-5-5。"`)
  expect(settlementModelNotice(child)).toMatchInlineSnapshot(`"实际模型：anthropic/channel-a/claude-opus-5-5（备用；选定模型：anthropic/claude-opus-5-5）。"`)
  session.append('request/context', { provider: 'fixture-user', model: 'k3.1-pro' })
  expect(settlementModelNotice(child, equivalence)).toMatchInlineSnapshot(`"实际模型：fixture-user/k3.1-pro（备用；选定模型：anthropic/claude-opus-5-5）。"`)
})

it('includes closing text alongside structured results and diagnostics', () => {
  expect(createSettlementMessage(childId, {
    stopReason: 'completed', output: [{ type: 'text', text: 'final answer' }],
    structured: { answer: 42 }, diagnostic: 'safe diagnostic',
  }).content).toEqual([
    summary,
    { type: 'text', text: 'Its closing message:' },
    { type: 'text', text: 'final answer' },
    { type: 'text', text: 'Structured result: {"answer":42}' },
    { type: 'text', text: 'safe diagnostic' },
  ])
})


it('separates external requested/configured facts from unverified actual execution', () => {
  const content = createSettlementMessage(childId, {
    stopReason: 'completed', output: [{ type: 'text', text: 'answer' }],
    modelReceipt: {
      requested: { model: 'requested-model', effort: 'low' },
      configured: { model: 'confirmed-model', effort: 'medium', source: 'acp-config-options', confirmedAt: 'fixture-time' },
    },
  }, false, 'must not replace receipt facts').content.slice(-3)
  expect(content).toMatchInlineSnapshot(`
    [
      {
        "text": "请求模型：{\"model\":\"requested-model\",\"effort\":\"low\"}。",
        "type": "text",
      },
      {
        "text": "配置已确认（非实际请求证据）：{\"model\":\"confirmed-model\",\"effort\":\"medium\"}。",
        "type": "text",
      },
      {
        "text": "实际模型：未核验（外部子代理未提供实际请求记录）。",
        "type": "text",
      },
    ]
  `)
})

it('only reports actual external execution from the independent actual receipt', () => {
  const message = createSettlementMessage(childId, {
    stopReason: 'completed', output: [], modelReceipt: { actual: { model: 'request-model', effort: 'high', source: 'fixture-request-record', observedAt: 'fixture-time' } },
  }, false)
  expect(message.content.slice(-3)).toEqual([
    { type: 'text', text: '请求模型：未指定（使用远端默认配置）。' },
    { type: 'text', text: '配置确认：未确认。' },
    { type: 'text', text: '实际模型：{"model":"request-model","effort":"high"}（请求证据："fixture-request-record"）。' },
  ])
})

it('marks instruction-only external readonly settlement without asserting isolation', () => {
  const message = createSettlementMessage(childId, { stopReason: 'completed', output: [], modelReceipt: { sandbox: 'not-guaranteed', readonly: 'instruction-only' } }, false)
  expect(message.content.slice(-4, -3)).toMatchInlineSnapshot(`
    [
      {
        "text": "sandbox:not-guaranteed / readonly:instruction-only。只读依靠外部 Agent 的指令遵循，不构成工具权限或 OS 隔离保证。",
        "type": "text",
      },
    ]
  `)
})

it.each([{ output: [] }, { output: [{ type: 'text' as const, text: 'partial result' }] }])('reports denied permissions independently of remote success and closing output %j', ({ output }) => {
  const message = createSettlementMessage(childId, { stopReason: 'completed', output, modelReceipt: { sandbox: 'not-guaranteed', permissionDenied: { count: 2, kinds: ['edit', 'execute'], policy: 'read-only' } } }, false)
  expect(message.content[0]).toEqual({ type: 'text', text: `Background subagent ${childId} failed before it finished.` })
  expect(message.content[1]).toMatchInlineSnapshot(`
    {
      "text": "外部子代理请求了 edit/execute 权限，被当前策略 read-only 拒绝（2 次），未完成任务。",
      "type": "text",
    }
  `)
  expect(JSON.stringify(message)).not.toContain('finished its task')
  if (output.length) expect(message.content).toContainEqual(output[0])
})
