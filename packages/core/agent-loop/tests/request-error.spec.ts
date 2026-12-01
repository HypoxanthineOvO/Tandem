import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, {
  type HostMaintenanceAccess,
  type MaintenanceCheckpoint,
  type MaintenanceNode,
  type MaintenanceRestorer,
} from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { createUserMessage, LlmError  } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from './mock-adapter.ts'
import type { ReactLoopAgent } from '../src/agent.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function fail(message: string, code: string): () => never {
  return () => {
    throw LlmError.fromFailure({ message: message, code: code })
  }
}

describe('agent/request-error', () => {
  it('does not offer middleware failures to request recovery', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-narrow'), { provider: 'mock', model: 'mock' })
    let recoveries = 0
    ctx.on('agent/request', () => {
      throw LlmError.fromFailure({ message: 'middleware failed', code: 'MIDDLEWARE' })
    })
    ctx.on('agent/request-error', async () => {
      recoveries += 1
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(recoveries).toBe(0)
    expect(adapter.requests).toHaveLength(0)
  })

  it('lets each failed request return a retry action before its turn closes', async () => {
    const adapter = new MockAdapter([
      fail('busy', 'RATE_LIMIT'),
      fail('unavailable', 'SERVICE_UNAVAILABLE'),
      textResponse('ok'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-retry'), { provider: 'mock', model: 'mock' })
    const seen: {
      turn: number
      step: number
      failure: LlmFailure
      retryPolicy: ResolvedRetryPolicy | undefined
    }[] = []
    const statuses: string[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })
    ctx.on('agent/request-error', async ({ agent: subject, turn, step, failure, retryPolicy }) => {
      expect(subject).toBe(agent)
      seen.push({ turn, step, failure, retryPolicy })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seen.map(item => ({
      turn: item.turn,
      step: item.step,
      code: item.failure.code,
    }))).toEqual([
      {
        turn: 1,
        step: 1,
        code: 'RATE_LIMIT',
      },
      {
        turn: 1,
        step: 1,
        code: 'SERVICE_UNAVAILABLE',
      },
    ])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(seen.map(item => item.retryPolicy)).toEqual([
      expect.objectContaining({ mode: 'normal' }),
      expect.objectContaining({ mode: 'normal' }),
    ])
    expect(statuses).toEqual(['running', 'idle'])
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial'])
  })

  it('lets cancellation win over a retry action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-cancel'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async ({ agent: subject }) => {
      subject.cancel({ kind: 'user' })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('does not retry when the recovery listener fails before returning its action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-recovery-failed'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/request-error', async () => {
      throw new Error('recovery failed')
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error' } },
    })
  })
})

it('claims a failed model step once and reuses the recorded user input', async () => {
  const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('done')])
  const ctx = await harness(adapter)
  try {
    const agent = await ctx.agentLoop.create(brandString<SessionId>('durable-retry'), { provider: 'mock', model: 'mock' })
    const input = createUserMessage({ content: [{ type: 'text', text: 'same input' }], source: { kind: 'user' } })
    agent.followup(input)
    await agent.whenIdle()
    const checkpoint = agent.retryStepReadiness
    if (checkpoint === undefined || agent.retryStep === undefined) throw new Error('retry checkpoint unavailable')

    const ticket = { retryId: checkpoint.retryId, expectedRevision: checkpoint.expectedRevision, requestId: 'FAKE-retry' }
    const [first, second] = await Promise.all([agent.retryStep(ticket), agent.retryStep(ticket)])
    expect(first).toEqual({ kind: 'accepted', turn: 2 })
    expect(second).toEqual({ kind: 'accepted', turn: 2, duplicate: true })
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'retry/claimed')).toHaveLength(1)
    expect(events.filter(event => event.type === 'user/message' && event.data.id === input.id)).toHaveLength(1)
    expect(adapter.requests).toHaveLength(2)
  } finally {
    await ctx.fiber.dispose()
  }
})

async function durableHarness(adapter: MockAdapter): Promise<{ ctx: Context; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-request-error-park-'))
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return {
    ctx,
    cleanup: async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('delivers maintenanceSignal during agent/request-error and parks retry before next dispatch', async () => {
  const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('recovered')])
  const { ctx, cleanup } = await durableHarness(adapter)
  try {
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-maintenance-park'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<boolean>()
    const release = Promise.withResolvers<void>()
    let signalAtEntry: AbortSignal | undefined
    ctx.on('agent/request-error', async event => {
      signalAtEntry = event.maintenanceSignal
      entered.resolve(event.maintenanceSignal !== undefined)
      await release.promise
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'park me' }], source: { kind: 'user' } }))
    expect(await entered.promise).toBe(true)
    expect(signalAtEntry?.aborted).toBe(false)

    const loopAgent = agent as unknown as ReactLoopAgent
    loopAgent.requestMaintenancePark()
    expect(signalAtEntry?.aborted).toBe(true)
    const parked = loopAgent.parkForMaintenance('op-retry-park')
    release.resolve()

    const evidence = await parked
    expect(evidence.cursor.kind).toBe('retry-model')
    expect(adapter.requests).toHaveLength(1)

    loopAgent.thawMaintenance()
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
  } finally {
    await cleanup()
  }
})

it('interrupts parked retry backoff sleep immediately when maintenance park is requested', async () => {
  const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('after-backoff')])
  const { ctx, cleanup } = await durableHarness(adapter)
  try {
    const agent = await ctx.agentLoop.create(brandString<SessionId>('request-error-parked-sleep'), { provider: 'mock', model: 'mock' })
    let sawSignal: AbortSignal | undefined
    const parkedSleep = Promise.withResolvers<void>()
    ctx.on('agent/request-error', async event => {
      sawSignal = event.maintenanceSignal
      queueMicrotask(() => parkedSleep.resolve())
      return { kind: 'parked', notBefore: Date.now() + 250 }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'backoff' }], source: { kind: 'user' } }))
    await parkedSleep.promise
    await new Promise(resolve => setTimeout(resolve, 20))

    const loopAgent = agent as unknown as ReactLoopAgent
    loopAgent.requestMaintenancePark()
    expect(sawSignal?.aborted).toBe(true)
    const evidence = await loopAgent.parkForMaintenance('op-backoff-park')
    expect(evidence.cursor.kind).toBe('retry-model')
    expect(adapter.requests).toHaveLength(1)
    loopAgent.thawMaintenance()
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
  } finally {
    await cleanup()
  }
})

function createFakeMaintenance(): {
  service: HostMaintenanceAccess
  getRestorer(): MaintenanceRestorer
  getNodes(): MaintenanceNode[]
  setAllowed(next: boolean): void
  setRetiring(next: boolean): void
} {
  let allowed = true
  let retiring = false
  let restorer: MaintenanceRestorer | undefined
  const nodes = new Map<SessionId, MaintenanceNode>()
  const thaws = new Set<() => void>()
  const parks = new Set<(rootId: SessionId | undefined) => void>()
  const service: HostMaintenanceAccess = {
    allows: () => allowed,
    begin: () => () => undefined,
    track: () => () => undefined,
    protects: () => false,
    retiring: () => retiring,
    registerNode: (node) => {
      nodes.set(node.sessionId, node)
      return () => { nodes.delete(node.sessionId) }
    },
    registerRestorer: (_owner, next) => {
      restorer = next
      return () => { restorer = undefined }
    },
    registerProbe: () => () => undefined,
    owns: (sessionId) => nodes.has(sessionId),
    registerGoalOwner: () => () => undefined,
    onThaw: (listener) => {
      thaws.add(listener)
      return () => { thaws.delete(listener) }
    },
    onPark: (listener) => {
      parks.add(listener)
      return () => { parks.delete(listener) }
    },
  }
  return {
    service,
    getRestorer: () => {
      if (restorer === undefined) throw new Error('agent-loop restorer was not registered')
      return restorer
    },
    getNodes: () => [...nodes.values()],
    setAllowed: (next) => {
      allowed = next
      if (!next) for (const listener of parks) listener(undefined)
      else for (const listener of thaws) listener()
    },
    setRetiring: (next) => { retiring = next },
  }
}

async function mountPersistentRetryHost(root: string, adapter: MockAdapter, maintenance: HostMaintenanceAccess): Promise<Context> {
  const ctx = new Context()
  ctx.provide('hostMaintenance', maintenance)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

it('restores a parked retry-model cursor on a replacement host and respects notBefore', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-retry-reopen-'))
  const sessionId = brandString<SessionId>('retry-reopen-host')
  let checkpoint: MaintenanceCheckpoint
  const fake1 = createFakeMaintenance()
  const adapter1 = new MockAdapter([
    [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'retry' } } }],
    textResponse('unexpected'),
  ])
  const ctx1 = await mountPersistentRetryHost(root, adapter1, fake1.service)
  try {
    const agent = await ctx1.agentLoop.create(sessionId, { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<void>()
    ctx1.on('agent/request-error', async ({ maintenanceSignal }) => {
      expect(maintenanceSignal).toBeDefined()
      entered.resolve()
      if (!maintenanceSignal!.aborted) {
        await new Promise<void>(resolve => maintenanceSignal!.addEventListener('abort', () => resolve(), { once: true }))
      }
      return { kind: 'parked', notBefore: Date.now() + 180 }
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'resume after restart' }], source: { kind: 'user' } }))
    await entered.promise
    await new Promise(resolve => setTimeout(resolve, 20))

    fake1.setAllowed(false)
    ;(agent as unknown as ReactLoopAgent).requestMaintenancePark()
    const [node] = fake1.getNodes()
    expect(node).toBeDefined()
    const evidence = await node!.park('op-retry-reopen')
    expect(evidence.cursor.kind).toBe('retry-model')
    expect(adapter1.requests).toHaveLength(1)
    checkpoint = { ...evidence, operationId: 'op-retry-reopen', owner: 'agent-loop', sessionId, rootId: sessionId }
    expect(await node!.verify(checkpoint)).toBe(true)
    fake1.setRetiring(true)
  } finally {
    await ctx1.fiber.dispose()
  }

  const fake2 = createFakeMaintenance()
  fake2.setAllowed(false)
  const adapter2 = new MockAdapter([textResponse('recovered')])
  const ctx2 = await mountPersistentRetryHost(root, adapter2, fake2.service)
  try {
    const claimed = await fake2.getRestorer().open(checkpoint!, 'claimed')
    expect(claimed).toEqual({ kind: 'waiting-check', code: 'maintenance/claimed-progress-unknown' })

    const reopened = await fake2.getRestorer().open(checkpoint!, 'pending')
    expect(reopened).toEqual({ kind: 'ready', activate: expect.any(Function) })
    fake2.setAllowed(true)
    if (reopened.kind === 'ready') await reopened.activate()

    expect(adapter2.requests).toHaveLength(0)
    const resumed = ctx2.agents.get(sessionId)
    expect(resumed).toBeDefined()
    await resumed!.whenIdle()
    expect(adapter2.requests).toHaveLength(1)

    const liveEvents = resumed!.session.snapshotEvents()
    expect(liveEvents.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(liveEvents.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(liveEvents.filter(event => event.type === 'step/end')).toHaveLength(1)
    expect(liveEvents.filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(liveEvents.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
    const lastAssistant = liveEvents.findLast(event => event.type === 'assistant/message')
    expect(lastAssistant?.data.message.content).toEqual([{ type: 'text', text: 'recovered' }])
  } finally {
    await ctx2.fiber.dispose()
  }

  const verifyCtx = new Context()
  try {
    await verifyCtx.plugin(JsonlSessionPersistence, { root })
    const reader = await verifyCtx.sessionPersistence.open(sessionId, 'read')
    const { events } = await reader.read()
    await reader.close()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/end')).toHaveLength(1)
    expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
  } finally {
    await verifyCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'restores a before-dispatch retry-model cursor across hosts (priorTurn=%s)',
  async (priorTurn) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-retry-before-dispatch-'))
    const sessionId = brandString<SessionId>(priorTurn ? 'retry-before-dispatch-multi' : 'retry-before-dispatch-first')
    let checkpoint: MaintenanceCheckpoint
    const fake1 = createFakeMaintenance()
    const adapter1 = new MockAdapter(priorTurn ? [textResponse('prior reply'), textResponse('unexpected')] : [textResponse('unexpected')])
    const ctx1 = await mountPersistentRetryHost(root, adapter1, fake1.service)
    try {
      const agent = await ctx1.agentLoop.create(sessionId, { provider: 'mock', model: 'mock' })
      if (priorTurn) {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'prior turn' }], source: { kind: 'user' } }))
        await agent.whenIdle()
      }
      ctx1.on('agent/request', () => {
        throw Object.assign(new Error('synthetic timeout'), { code: 'ETIMEDOUT' })
      })
      const entered = Promise.withResolvers<void>()
      ctx1.on('agent/request-error', async ({ maintenanceSignal }) => {
        expect(maintenanceSignal).toBeDefined()
        entered.resolve()
        if (!maintenanceSignal!.aborted) {
          await new Promise<void>(resolve => maintenanceSignal!.addEventListener('abort', () => resolve(), { once: true }))
        }
        return { kind: 'parked', notBefore: Date.now() + 180 }
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'before-dispatch-user-input' }], source: { kind: 'user' } }))
      await entered.promise
      await new Promise(resolve => setTimeout(resolve, 20))

      fake1.setAllowed(false)
      ;(agent as unknown as ReactLoopAgent).requestMaintenancePark()
      const [node] = fake1.getNodes()
      expect(node).toBeDefined()
      const evidence = await node!.park('op-before-dispatch')
      expect(evidence.cursor.kind).toBe('retry-model')
      if (evidence.cursor.kind === 'retry-model') expect(evidence.cursor.inputCommitted).toBe(false)
      expect(adapter1.requests).toHaveLength(priorTurn ? 1 : 0)
      const parkedEvents = agent.session.ownEvents()
      if (!priorTurn) {
        expect(parkedEvents.filter(event => event.type === 'request/header')).toHaveLength(0)
        expect(parkedEvents.some(event => event.type === 'user/message' && event.data.source.kind === 'user')).toBe(false)
      }
      checkpoint = { ...evidence, operationId: 'op-before-dispatch', owner: 'agent-loop', sessionId, rootId: sessionId }
      expect(await node!.verify(checkpoint)).toBe(true)
      fake1.setRetiring(true)
    } finally {
      await ctx1.fiber.dispose()
    }

    const fake2 = createFakeMaintenance()
    fake2.setAllowed(false)
    const adapter2 = new MockAdapter([textResponse('recovered')])
    const ctx2 = await mountPersistentRetryHost(root, adapter2, fake2.service)
    try {
      const reopened = await fake2.getRestorer().open(checkpoint!, 'pending')
      expect(reopened).toEqual({ kind: 'ready', activate: expect.any(Function) })
      fake2.setAllowed(true)
      if (reopened.kind === 'ready') await reopened.activate()

      expect(adapter2.requests).toHaveLength(0)
      const resumed = ctx2.agents.get(sessionId)
      expect(resumed).toBeDefined()
      await resumed!.whenIdle()
      expect(adapter2.requests).toHaveLength(1)
      const requestUserHits = adapter2.requests[0]!.messages.filter(
        message => message.role === 'user' && JSON.stringify(message.content).includes('before-dispatch-user-input'),
      )
      expect(requestUserHits).toHaveLength(1)
      if (priorTurn) {
        const priorHits = adapter2.requests[0]!.messages.filter(
          message => message.role === 'user' && JSON.stringify(message.content).includes('prior turn'),
        )
        expect(priorHits).toHaveLength(1)
      }
    } finally {
      await ctx2.fiber.dispose()
    }

    const verifyCtx = new Context()
    try {
      await verifyCtx.plugin(JsonlSessionPersistence, { root })
      const reader = await verifyCtx.sessionPersistence.open(sessionId, 'read')
      const { events } = await reader.read()
      await reader.close()
      const expectedCount = priorTurn ? 2 : 1
      expect(events.filter(event => event.type === 'turn/start')).toHaveLength(expectedCount)
      expect(events.filter(event => event.type === 'step/start')).toHaveLength(expectedCount)
      expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(expectedCount)
      expect(events.filter(event => event.type === 'step/end')).toHaveLength(expectedCount)
      expect(events.filter(event => event.type === 'turn/end')).toHaveLength(expectedCount)
    } finally {
      await verifyCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  },
)
