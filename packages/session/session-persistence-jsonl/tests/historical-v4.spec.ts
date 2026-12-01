import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type SessionEventInput } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type {} from '../../../continuity/continuity/src/types.ts'

const parentId = SessionId('FAKE-parent')
const childId = SessionId('FAKE-child')
const slot = brandString<ToolCallId>('FAKE-call')
const activation = { version: 1 as const, activationId: 'FAKE-activation', parentId, rootId: parentId, childId }
const batch = { version: 1 as const, batchId: 'FAKE-batch', parentId, rootId: parentId, assistantSeq: SessionSeq(0) }
const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'synthetic input' }] })
const result = { output: [], stopReason: 'completed' as const }

it.each(['none', 'zstd'] as const)('restores and extends a %s V4 generation with required historical events', async compression => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-historical-v4-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(Jsonl, { root, compression })
    const session = ctx.sessions.create(parentId)
    const inputs = [
      ['turn/start', { turn: 1 }],
      ['user/message', message, { surfaceOp: 'append' }],
      ['subagent/activation', { ...activation, phase: 'reserved' }],
      ['subagent/activation-received', activation],
      ['subagent/activation-settlement', { ...activation, result }],
      ['subagent/batch-open', { ...batch, slots: [slot], openedAt: 1, deadlineAt: 2 }],
      ['subagent/batch-member', { ...batch, slot, state: 'reserved' }],
      ['subagent/batch-sealed', { ...batch, slots: [slot] }],
      ['subagent/batch-result', { ...batch, slot, state: 'terminal', activationId: activation.activationId, result: { outcome: 'completed' } }],
      ['subagent/batch-delivery', { ...batch, recipient: parentId, messageId: message.id, digest: 'FAKE-digest', state: 'ready', message }],
      ['subagent/external-turn', { descriptor: { childId, cwd: root, provider: 'FAKE-provider' }, at: 1, status: 'running' }],
      ['lifecycle/checkpoint', { operationId: 'FAKE-maintenance', cursor: { kind: 'settled' } }],
      ['lifecycle/revoked', { checkpointSeq: SessionSeq(11) }],
      ['retry/checkpoint', {
        retryId: SessionSeq(13), originalTurn: 1, originalStep: 1, failedAttemptSeq: SessionSeq(1),
        inputMessageIds: [message.id], lastCommittedSeq: SessionSeq(12), resumeCursor: 'before-model',
        reasonCode: 'RATE_LIMIT', attemptCount: 1, policyRev: 'FAKE-policy', expectedRevision: SessionSeq(13),
        provider: 'FAKE-provider', model: 'FAKE-model',
      }],
      ['retry/claimed', { retryId: SessionSeq(13), expectedRevision: SessionSeq(13), requestId: 'FAKE-request', continuationOf: { turn: 1, step: 1 }, turn: 2 }],
      ['retry/revoked', { retryId: SessionSeq(13) }],
      ['continuity/transaction', {
        eventId: 'FAKE-ledger', kind: 'program', baseRev: 0, rev: 1, patch: [], changedMainKeys: [],
        actor: { kind: 'program', id: 'FAKE-actor' }, source: { sessionId: childId, turnId: '1' },
        reason: 'synthetic transaction', at: 1, activeView: { fields: {}, openWorkItemIds: [], pendingInboxIds: [] },
        workItems: {}, dedupe: 'FAKE-dedupe',
      }],
      ['continuity/delivery', { batchId: 'FAKE-delivery', inboxIds: [], ledgerRev: 1, turn: 1, step: 1, text: 'notice', textHash: 'FAKE-hash' }],
      ['continuity/ack', { batchId: 'FAKE-delivery', inboxIds: [], at: 2 }],
      ['continuity/read', { decisionContextId: 'FAKE-context', keys: [], at: 2 }],
      ['continuity/observe', { rev: 1, at: 2 }],
      ['continuity/wake', { eventId: 'FAKE-wake', at: 2 }],
      ['continuity/branch-read', { mainSessionId: parentId, rev: 1 }],
      ['continuity/preview', { branchSessionId: childId, mainSessionId: parentId, baseRev: 0, patch: [], reason: 'FAKE-reason', proposal: true, previewId: 'FAKE-preview', digest: 'FAKE-digest', displayText: 'preview', confirmationText: 'confirm' }],
      ['model/conversation-constraints', {
        local: { lockProvider: true, lockModel: false, allowDifferentSummaryModel: false },
        anchorsByAxis: [], updatedAt: 1, requestId: 'FAKE-request', intentDigest: 'FAKE-digest',
      }],
      ['session-mode/selected', { mode: 'standard' }],
      ['user-question/batch', { sessionId: parentId, asker: childId, callId: slot, createdAt: 1, revision: 1, status: 'open', questions: [], answers: [] }],
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
    ] satisfies readonly SessionEventInput[]
    const original = session.append(inputs)
    const writer = await ctx.sessionPersistence.create(session.header)
    try {
      await writer.append(original)
      await writer.flush()
    } finally {
      await writer.close()
    }
    const reopened = await ctx.sessionPersistence.open(parentId, 'write')
    try {
      const read = await reopened.read()
      expect(read.events).toEqual(original)
      expect(read.events.every(event => event.ignorable === undefined)).toBe(true)
      await reopened.append([
        { type: 'turn/start', seq: SessionSeq(original.length), time: 100, data: { turn: 2 } },
        { type: 'user/message', seq: SessionSeq(original.length + 1), time: 101,
          data: createUserMessage({ source: { kind: 'user' }, content: [] }),
          surfaceOp: 'append', sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] },
      ])
      await reopened.flush()
    } finally {
      await reopened.close()
    }
    const reader = await ctx.sessionPersistence.open(parentId, 'read')
    try {
      const read = await reader.read()
      expect(read.events.slice(0, -2)).toEqual(original)
      expect(read.events.at(-1)?.seq).toBe(original.length + 1)
      expect(reader.header.version).toBe(4)
      const ticket = await ctx.sessionPersistence.locateRead?.(parentId)
      if (ticket?.readWindow === undefined) throw new Error('V4 read ticket unavailable')
      let latest = await ticket.readWindow({ latestTurns: 1 })
      await vi.waitFor(async () => {
        latest = await ticket.readWindow!({ latestTurns: 1 })
        expect(latest.kind).toBe('ready')
      })
      if (latest.kind !== 'ready') throw new Error('history window unavailable')
      expect(latest.events).toEqual(read.events.slice(-2))
      expect(latest.firstSeq).toBe(original.length)
      expect(await ticket.readWindow({ latestTurns: 1, prefix: 'FAKE-stale' })).toMatchObject({ kind: 'rebase' })

    } finally {
      await reader.close()
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
