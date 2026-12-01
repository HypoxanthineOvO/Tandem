import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openHostMaintenance } from '../src/host-maintenance.ts'

it('verifies an idle owner checkpoint through persistence and revokes it on withdrawal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-maintenance-native-'))
  const host = await openHostMaintenance({ home: dir, profileDir: dir, profile: 'web' })
  const ctx = new Context()
  try {
    ctx.provide('hostMaintenance', host)
    await ctx.plugin(SessionStore)
    await ctx.plugin(Projections)
    await ctx.plugin(Jsonl, { root: join(dir, 'sessions'), compression: 'none' })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Llm)
    await ctx.plugin(Tools)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    const sessionId = SessionId('FAKE-idle-owner')
    const agent = await ctx.agentLoop.create(sessionId)
    expect(host.owns(sessionId)).toBe(true)
    const prepared = await host.prepare({
      requestId: 'FAKE-prepare', expectedHostEpoch: host.status().hostEpoch,
      principal: 'FAKE-owner', reason: 'restart', scope: { kind: 'host' },
    })
    expect(prepared).toMatchObject({ state: 'ready', safe: 1, total: 1 })
    if (prepared.operationId === null) throw new Error('maintenance operation lost its identity')
    const reader = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      expect((await reader.read()).events.at(-1)).toMatchObject({
        type: 'lifecycle/checkpoint',
        data: { operationId: prepared.operationId, cursor: { kind: 'next-input' } },
      })
    } finally {
      await reader.close()
    }
    await host.withdraw(prepared.operationId, prepared.revision)
    expect(agent.session.snapshotEvents().at(-1)?.type).toBe('lifecycle/revoked')
  } finally {
    try { await ctx.fiber.dispose() } finally {
      try { await host.close() } finally { await rm(dir, { recursive: true, force: true }) }
    }
  }
})
