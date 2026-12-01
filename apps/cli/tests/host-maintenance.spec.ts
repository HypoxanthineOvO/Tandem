import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { openHostMaintenance } from '../src/host-maintenance.ts'

const pending: string[] = []
afterEach(async () => {
  await Promise.all(pending.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
const rootId = SessionId('root')
const childId = SessionId('child')
const cursor = { kind: 'before-model', turn: 3, step: 2 } as const

async function profile() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-maint-'))
  pending.push(dir)
  return { home: dir, profile: 'web', profileDir: dir }
}

const prepare = (host: Awaited<ReturnType<typeof openHostMaintenance>>) => host.prepare({
  requestId: 'human-prepare', expectedHostEpoch: host.status().hostEpoch,
  scope: { kind: 'host' }, principal: 'fixture-admin', reason: 'restart',
})

describe('Host maintenance', () => {
  it.each(['child', 'question'] as const)('refuses a stop permit for native %s state', async (kind) => {
    const host = await openHostMaintenance(await profile())
    try {
      host.registerNode({ owner: 'agent-loop', sessionId: rootId, rootId, verify: async () => true,
        park: () => { throw new Error('unsupported work must not be checkpointed') } })
      if (kind === 'child') host.registerNode({ owner: 'agent-loop', sessionId: childId, rootId, parentId: rootId,
        verify: async () => true, park: () => { throw new Error('unsupported child must not be checkpointed') } })
      if (kind === 'question') host.registerProbe('question-fixture', () => [{ sessionId: rootId, code: 'maintenance/native-question-unverified' }])
      const blocked = await prepare(host)
      expect(blocked).toMatchObject({ state: 'blocked', safe: 0, blockers: [{ code: `maintenance/native-${kind}-unverified` }] })
      expect(blocked.membersDigest).toBeNull()
      if (blocked.operationId === null) throw new Error('blocked batch lost its operation identity')
      await expect(host.claimStop({ operationId: blocked.operationId, expectedRevision: blocked.revision, hostEpoch: blocked.hostEpoch,
        pid: blocked.pid, profileFingerprint: blocked.profileFingerprint, membersDigest: 'none', total: blocked.total,
        requestId: 'blocked-native-stop', ttlMs: 10000 })).rejects.toMatchObject({ code: 'maintenance/not-ready' })
    } finally { await host.close() }
  })

  it('drain-tree-race: startup tickets precede frozen enumeration; no new delegation enters', async () => {
    const host = await openHostMaintenance(await profile())
    try {
      host.registerNode({ owner: 'fixture', verify: async () => true, sessionId: rootId, rootId, park: async () => ({ logGeneration: 7, checkpointSeq: 19, cursor }) })
      const ticket = host.begin(rootId, 'subagent-start')
      expect(ticket).toBeDefined()
      const drain = prepare(host)
      expect(host.begin(rootId, 'schedule')).toBeUndefined()
      const settled = Promise.withResolvers<undefined>()
      host.registerNode({ owner: 'fixture', verify: async () => true, sessionId: childId, rootId, parentId: rootId, park: async () => {
        await settled.promise
        return { logGeneration: 7, checkpointSeq: 44, cursor: { kind: 'settled' } }
      } })
      ticket?.()
      expect(host.status().state).not.toBe('ready')
      settled.resolve(undefined)
      const state = await drain
      expect(state).toMatchObject({ state: 'ready', total: 2, safe: 2 })
    } finally { await host.close() }
  })

  it('double-start: a second process cannot consume the same checkpoint, tree opens before either wake', async () => {
    const profileSpec = await profile()
    const host = await openHostMaintenance(profileSpec)
    for (const [sessionId, parentId] of [[rootId, undefined], [childId, rootId]] as const) {
      host.registerNode({ owner: 'fixture', verify: async () => true, rootId, sessionId, parentId, park: async () => ({ logGeneration: 7, checkpointSeq: 41, cursor }) })
    }
    expect((await prepare(host)).state).toBe('ready')
    await expect(openHostMaintenance(profileSpec)).rejects.toMatchObject({ code: 'maintenance/host-busy' })
    await host.close()
    const order: string[] = []
    const next = await openHostMaintenance(profileSpec)
    const remove = next.registerRestorer('fixture', { open: async (checkpoint, previous) => {
      order.push(`open:${checkpoint.sessionId}:${checkpoint.checkpointSeq}:${previous}`)
      return { kind: 'ready', activate: async () => { order.push(`activate:${checkpoint.sessionId}`) } }
    } })
    try {
      await Promise.all([next.recover(), next.recover()])
      expect(order).toEqual(['open:root:41:pending', 'open:child:41:pending', 'activate:child', 'activate:root'])
      expect(next.status().state).toBe('resumed')
    } finally { remove(); await next.close() }
    const third = await openHostMaintenance(profileSpec)
    try { await third.recover(); expect(third.status().state).toBe('resumed') }
    finally { await third.close() }
  })

  it('partial-ready: no reverse inference from a flushed first node', async () => {
    const profileSpec = await profile()
    const host = await openHostMaintenance(profileSpec)
    host.registerNode({ owner: 'fixture', verify: async () => true, rootId, sessionId: rootId, park: async () => ({ logGeneration: 7, checkpointSeq: 41, cursor }) })
    host.registerNode({ owner: 'fixture', verify: async () => true, rootId, parentId: rootId, sessionId: childId, park: async () => { throw Error('flush failed') } })
    expect(await prepare(host)).toMatchObject({ state: 'blocked', total: 2, safe: 1 })
    await host.close()
    const next = await openHostMaintenance(profileSpec)
    let restored = 0
    next.registerRestorer('fixture', { open: async () => { restored++; return { kind: 'settled' } } })
    try { await next.recover(); expect(restored).toBe(0) } finally { await next.close() }
  })
})
