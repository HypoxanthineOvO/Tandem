/** Native writer disposal and reopen with no model requests. */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, it, expect, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { ApiSessionAgentController } from '../src/agent.ts'
import { createSessionTestRemote, installSessionReadTestServices } from './test-remote.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { IdleSessionRetention } from '../src/idle-retention.ts'

describe('idle writer TTL', () => {
  it('retains visible/responsible sessions, releases only owned writers, then natively resumes', async () => {
    const ctx = new Context(), directory = await mkdtemp(join(tmpdir(), 'dsh-idle-retention-'))
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(Jsonl, { root: directory, compression: 'none' })
      await mountAgentLoopTestHarness(ctx)
      const id = SessionId('coolable'), retention = new IdleSessionRetention(ctx)
      const handle = retention.own(await ctx.agents.create({ sessionId: id, agentOptions: {}, meta: { cwd: directory } }))
      await ctx.sessions.flush(handle.agent.session)
      const future = Date.now() + 10000
      await retention.sweep(1, () => true, future)
      expect(ctx.agents.get(id)).toBe(handle.agent)
      const veto = ctx.on('api-session/retain-idle', async (_session, next) => { await next(); return true })
      await retention.sweep(1, () => false, future + 1)
      expect(ctx.agents.get(id)).toBe(handle.agent)
      veto()
      const active = ctx.on('workspace/session-activity', async (_request, next) => [{ kind: 'turn' as const }, ...await next()])
      await retention.sweep(1, () => false, future + 2)
      expect(ctx.agents.get(id)).toBe(handle.agent)
      active()
      await retention.sweep(1, () => false, future + 3)
      expect(ctx.agents.get(id)).toBeUndefined()
      expect(ctx.sessions.get(id)).toBeUndefined()
      const writer = await ctx.sessionPersistence.open(id, 'write')
      await writer.close()
      const resumed = await ctx.agents.resume({ resumeSessionId: id, agentOptions: {} })
      expect(resumed.agent.id).toBe(id)
      expect(resumed.agent.status).toBe('idle')
      await resumed.dispose()
    } finally { await ctx.fiber.dispose() }
  })
})


describe('Controller-owned writer safety', () => {
  async function boot() {
    const ctx = new Context(), directory = await mkdtemp(join(tmpdir(), 'dsh-controller-retention-'))
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Jsonl, { root: directory, compression: 'none' })
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(TypertRegistry)
    await installSessionReadTestServices(ctx)
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'unrequested', model: 'unrequested' }), saveSelection: async () => {} } as never)
    return { ctx, directory }
  }
  it('retention-active-maintenance-and-settled-ledger: retains a maintenance owner then cools settled history', async () => {
    const { ctx, directory } = await boot()
    const controller = new ApiSessionAgentController(ctx)
    const release = Promise.withResolvers<undefined>()
    try {
      const { agent } = await controller.createSession({ cwd: directory, reusable: () => true })
      const due = Date.now() + 10000
      const working = agent.runMaintenance(() => release.promise)
      // The fixture supplies the synchronous owner property before CORE-001 lands.
      let active = true
      Object.defineProperty(agent, 'maintenanceActive', { get: () => active })
      expect(agent.status).toBe('idle')
      await controller.retention.sweep(1, () => false, due)
      expect(ctx.agents.get(agent.id)).toBe(agent)
      release.resolve(undefined)
      await working
      active = false
      agent.session.append('continuity/read', { decisionContextId: 'view-only', keys: [], at: 1 })
      agent.session.append('continuity/delivery', { batchId: 'closed', inboxIds: ['settled'], ledgerRev: 1, turn: 1, step: 1,
        text: '', textHash: 'fixture' })
      await controller.retention.sweep(1, () => false, due + 5)
      expect(ctx.agents.get(agent.id)).toBe(agent)
      agent.session.append('continuity/ack', { batchId: 'closed', inboxIds: ['settled'], at: 2 })
      await controller.retention.sweep(1, () => false, due + 10)
      expect(ctx.agents.get(agent.id)).toBeUndefined()
    } finally { release.resolve(undefined); await ctx.fiber.dispose() }
  })
  it('owns real create, live reuse, cold blank claim and observed resume handles', async () => {
    const { ctx, directory } = await boot()
    const controller = new ApiSessionAgentController(ctx)
    try {
      const first = await controller.createSession({ cwd: directory, reusable: () => true })
      const id = first.agent.id
      const live = await controller.resolveAgent(id)
      expect('agent' in live && live.agent).toBe(first.agent)
      await controller.retention.sweep(1, () => false, Date.now() + 10000)
      expect(ctx.agents.get(id)).toBeUndefined()
      const claimed = await controller.createSession({ sessionId: id, cwd: directory, reusable: () => true })
      expect(claimed.agent.id).toBe(id)
      await controller.retention.sweep(1, () => false, Date.now() + 20000)
      expect(ctx.agents.get(id)).toBeUndefined()
      const resumed = await controller.resolveAgent(id)
      expect('agent' in resumed).toBe(true)
      await controller.retention.sweep(1, () => false, Date.now() + 30000)
      expect(ctx.agents.get(id)).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })
  it('ack-crash-window: reads a single durable receipt while the claimed prompt is not in history', async () => {
    const { ctx, directory } = await boot()
    const releasing = Promise.withResolvers<undefined>()
    const claimed = Promise.withResolvers<undefined>()
    ctx.llm.registerAdapter(['fixture'], new MockAdapter([]))
    try {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('prompt-receipt'), agentOptions: { provider: 'fixture', model: 'fixture' }, meta: { cwd: directory },
        setup(agentCtx) {
          agentCtx.on('agent/pre-step', async (_input, next) => {
            claimed.resolve(undefined)
            await releasing.promise
            return next()
          })
        },
      })
      const remote = await createSessionTestRemote(ctx, {
        cwd: directory, defaultModelSelection: () => ({ provider: 'unrequested', model: 'unrequested' }),
      })
      const request: SessionPromptRequest = {
        sessionId: agent.id, requestId: 'one' as SessionRequestId, mode: 'queue',
        content: [{ type: 'text', text: 'one submission' }],
      }
      const first = remote.prompt(request)
      const duplicate = remote.prompt(request)
      await claimed.promise
      await expect(first).resolves.toEqual({ ok: true, value: { accepted: true } })
      await expect(duplicate).resolves.toEqual({ ok: true, value: { accepted: true } })
      await expect(remote.prompt({ ...request, mode: 'steer' })).resolves.toMatchObject({
        ok: false, error: { code: 'session/prompt-request-conflict' },
      })
      await expect(remote.prompt({ ...request, content: [{ type: 'text', text: 'different' }] })).resolves.toMatchObject({
        ok: false, error: { code: 'session/prompt-request-conflict' },
      })
      const reader = await ctx.sessionPersistence.open(agent.id, 'read')
      try {
        const { events } = await reader.read()
        expect(events.some(event => event.type === 'user/message')).toBe(false)
        expect(events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []))
          .toMatchObject([{ content: [{ type: 'text', text: '〔用户｜直接消息〕\n' }, ...request.content], source: { rpcId: request.requestId, rpcPayloadDigest: expect.any(String) } }])
      } finally {
        await reader.close()
      }
      agent.cancel({ kind: 'user' }, { keepInbox: false })
      releasing.resolve(undefined)
      await agent.whenIdle()
      await expect(remote.prompt(request)).resolves.toEqual({ ok: true, value: { accepted: true } })
      expect(agent.inbox.nextTurn).toEqual([])
      expect(agent.inbox.nextStep).toEqual([])
    } finally {
      releasing.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('failed TTL flush retains memory, ownership and the kernel lock, then persists before cooling', async () => {
    const { ctx, directory } = await boot(), foreign = new Context()
    const controller = new ApiSessionAgentController(ctx)
    try {
      const { agent } = await controller.createSession({ cwd: directory, reusable: () => true })
      await ctx.sessions.flush(agent.session)
      const backend = ctx.sessionPersistence as typeof ctx.sessionPersistence & { persistBatch(...args: unknown[]): Promise<void> }
      const failing = vi.spyOn(backend, 'persistBatch').mockRejectedValue(new Error('injected EIO'))
      agent.session.append('turn/start', { turn: 1 })
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const expected = agent.session.snapshotEvents(), before = Date.now() + 10000
      await controller.retention.sweep(100, () => false, before)
      expect(ctx.agents.get(agent.id)).toBe(agent)
      expect(ctx.sessions.get(agent.id)).toBe(agent.session)
      expect(agent.session.snapshotEvents()).toEqual(expected)
      await foreign.plugin(Jsonl, { root: directory, compression: 'none' })
      await expect(foreign.sessionPersistence.open(agent.id, 'write')).rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })
      const attempts = failing.mock.calls.length
      await controller.retention.sweep(100, () => false, before + 1)
      expect(failing.mock.calls.length).toBe(attempts)
      failing.mockRestore()
      await controller.retention.sweep(100, () => false, before + 101)
      expect(ctx.agents.get(agent.id)).toBeUndefined()
      expect(ctx.sessions.get(agent.id)).toBeUndefined()
      const writer = await foreign.sessionPersistence.open(agent.id, 'write')
      expect((await writer.read()).events).toEqual(expected)
      await writer.close()
    } finally { await foreign.fiber.dispose(); await ctx.fiber.dispose() }
  })
})
