import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DemoBackend, GRANT_DECISION_RPC, VaultClient, VaultRpcError, createConnectionTransport, newRequestId,
} from '../src/client/rpc.ts'
import { VaultController } from '../src/client/controller.ts'
import { DEMO_IDS } from '../src/client/rpc.ts'
import type { GrantRequestCard } from '../src/contract/index.ts'

async function demo(): Promise<VaultClient> {
  return VaultClient.connect(undefined, { developmentDemo: true })
}

describe('transport selection', () => {
  it('reports missing or failed real RPC instead of inventing demo data', async () => {
    await expect(VaultClient.connect(undefined)).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    await expect(VaultClient.connect({ rpc: { call: async () => ({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } }) } })).rejects.toMatchObject({ code: 'VAULT_UNAVAILABLE' })
  })

  it('refreshes status through RPC after connect rather than caching the first state', async () => {
    let ready = true
    const client = await VaultClient.connect({ rpc: { call: async () => ({ ok: true, value: { status: ready ? 'READY' : 'VAULT_LOCKED' } }) } })
    ready = false
    expect((await client.status()).status).toBe('VAULT_LOCKED')
  })

  it('allows a controller to reconnect after a failed initial connection', async () => {
    let fail = true
    const backend = new DemoBackend()
    const controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
      if (fail) return { ok: false, error: { code: 'VAULT_UNAVAILABLE' } }
      return { ok: true, value: await backend.call(method.slice(6), payload) }
    } } })
    await controller.refresh()
    expect(controller.getSnapshot().phase).toBe('error')
    expect(controller.getSnapshot().mode).toBe('rpc')
    fail = false
    await controller.refresh()
    expect(controller.getSnapshot().phase).toBe('ready')
    controller.dispose()
  })
  it('uses the labeled demo backend only with an explicit development option', async () => {
    const client = await demo()
    expect(client.mode).toBe('demo')
    const status = await client.status()
    expect(status.status).toBe('READY')
  })

  it('keeps the rpc mode when the host answers status', async () => {
    const status = { configured: true, available: true, ready: true, status: 'READY' as const, revision: '3', externalEdit: false, writingPaused: false }
    const calls: string[] = []
    const client = await VaultClient.connect({
      rpc: { call: async (_channel, method) => { calls.push(method); return { ok: true, value: status } } },
    })
    expect(client.mode).toBe('rpc')
    expect(calls).toEqual(['vault.status'])
  })
})

describe('bounded real RPC transport', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it.each(['status', 'entries.list', 'grants.list', 'policy.read', 'policy.changes', 'audit.query'])('retries allowlisted %s with jittered backoff and a fresh signal', async method => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const rpc = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ ok: true, value: 'ready' })
    const result = createConnectionTransport({ rpc: { call: rpc } }).call(method, {})
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(249)
    expect(rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(rpc).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(999)
    expect(rpc).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe('ready')
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc.mock.calls.every(call => call[0] === '/api' && call[1] === `vault.${method}`)).toBe(true)
    expect(new Set(rpc.mock.calls.map(call => call[3])).size).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails after three total attempts without exposing transport messages', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn().mockRejectedValue(new TypeError('Failed to fetch https://secret.invalid/?token=FAKE'))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {})).rejects.toMatchObject({ code: 'TRANSPORT_ERROR', message: 'TRANSPORT_ERROR' })
    await vi.runAllTimersAsync()
    await result
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([401, 403, 404, 500])('does not retry HTTP %s from the actual host Error format', async status => {
    const rpc = vi.fn().mockRejectedValue(new Error(`transport failure for /api/vault.status: HTTP ${status}`))
    await expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {})).rejects.toMatchObject({ code: `HTTP_${status}`, message: `HTTP_${status}` })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('backs off a read while the Host is starting and returns the value once it is ready', async () => {
    vi.useFakeTimers()
    const starting = { ok: false, error: { code: 'gateway/starting', message: 'not dispatched' } }
    const rpc = vi.fn().mockResolvedValueOnce(starting).mockResolvedValueOnce(starting).mockResolvedValue({ ok: true, value: { status: 'READY' } })
    const result = createConnectionTransport({ rpc: { call: rpc } }).call('status', {})
    await vi.runAllTimersAsync()
    await expect(result).resolves.toEqual({ status: 'READY' })
    expect(rpc).toHaveBeenCalledTimes(3)
  })

  it('reports a Host that stays starting as HOST_STARTING after the read budget', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn().mockResolvedValue({ ok: false, error: { code: 'gateway/starting', message: 'not dispatched' } })
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {})).rejects.toMatchObject({ code: 'HOST_STARTING' })
    await vi.runAllTimersAsync()
    await result
    expect(rpc).toHaveBeenCalledTimes(3)
  })

  it('never replays a write refused while the Host is starting', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, error: { code: 'gateway/starting', message: 'not dispatched' } })
    await expect(createConnectionTransport({ rpc: { call: rpc } }).call('grants.decide', {})).rejects.toMatchObject({ code: 'HOST_STARTING' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it.each(['REVISION_CONFLICT', 'VAULT_UNAVAILABLE', 'TRANSPORT_ERROR', 'TRANSPORT_TIMEOUT'])('preserves business %s without retrying', async code => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, error: { code, message: 'FAKE secret' } })
    await expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {})).rejects.toMatchObject({ code, message: code })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it.each(['policy.update', 'policy.acknowledge', 'policy.revert', 'grants.create', 'grants.revoke', 'grants.decide', 'audit.acknowledge', 'fields.reveal', 'fields.copy', 'setup', 'unlock', 'lock', 'rebindMaster', 'externalEdit.begin', 'externalEdit.end', 'entries.create', 'entries.update', 'cards.get', 'cards.listPending', 'audit.export', 'future.read'])('never automatically replays %s', async method => {
    const rpc = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(createConnectionTransport({ rpc: { call: rpc } }).call(method, {})).rejects.toMatchObject({ code: 'TRANSPORT_ERROR' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('times out and aborts each read attempt even when the carrier ignores cancellation', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn((_channel: string, _method: string, _payload: unknown, _signal?: AbortSignal) => new Promise<{ ok: boolean }>(() => {}))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }, { timeoutMs: 100 }).call('status', {})).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' })
    await vi.runAllTimersAsync()
    await result
    expect(rpc).toHaveBeenCalledTimes(3)
    for (const call of rpc.mock.calls) expect(call[3]?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('can recover after a timeout-induced AbortError', async () => {
    vi.useFakeTimers()
    let firstSignal: AbortSignal | undefined
    const rpc = vi.fn((_channel: string, _method: string, _input: unknown, signal?: AbortSignal) => {
      if (firstSignal !== undefined) return Promise.resolve({ ok: true, value: 'recovered' })
      firstSignal = signal
      return new Promise<{ ok: boolean; value?: string }>((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
      })
    })
    const result = createConnectionTransport({ rpc: { call: rpc } }, { timeoutMs: 100 }).call('status', {})
    await vi.runAllTimersAsync()
    await expect(result).resolves.toBe('recovered')
    expect(firstSignal?.aborted).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('bounds the last attempt by the configurable shared budget', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const rpc = vi.fn((_channel: string, _method: string, _payload: unknown, _signal?: AbortSignal) => new Promise<{ ok: boolean }>(() => {}))
    const started = Date.now()
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }, { timeoutMs: 1000, retryBudgetMs: 1500 }).call('status', {})).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' })
    await vi.runAllTimersAsync()
    await result
    expect(Date.now() - started).toBe(1500)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start a backoff that would exceed the shared budget', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }, { retryBudgetMs: 100 }).call('status', {})).rejects.toMatchObject({ code: 'TRANSPORT_ERROR' })
    await vi.runAllTimersAsync()
    await result
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('keeps a mutation waiting past the read timeout up to the generous default cap', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn((_channel: string, _method: string, _payload: unknown, _signal?: AbortSignal) => new Promise<{ ok: boolean }>(() => {}))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }).call('unlock', {})).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(rpc.mock.calls[0]?.[3]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(240_000 - 15_000 - 1)
    expect(rpc.mock.calls[0]?.[3]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(rpc.mock.calls[0]?.[3]?.aborted).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('applies the configurable mutation cap instead of the read timeout', async () => {
    vi.useFakeTimers()
    const rpc = vi.fn((_channel: string, _method: string, _payload: unknown, _signal?: AbortSignal) => new Promise<{ ok: boolean }>(() => {}))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }, { timeoutMs: 15_000, mutationTimeoutMs: 100 }).call('externalEdit.begin', {})).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(99)
    expect(rpc.mock.calls[0]?.[3]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('preserves controller load single-flight while the connection retries', async () => {
    vi.useFakeTimers()
    const backend = new DemoBackend()
    const rpc = vi.fn(async (_channel: string, method: string, payload: unknown) => ({ ok: true, value: await backend.call(method.slice(6), payload) }))
    rpc.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const controller = new VaultController({ rpc: { call: rpc } })
    try {
      const first = controller.load()
      const second = controller.load()
      expect(second).toBe(first)
      await vi.advanceTimersByTimeAsync(0)
      await controller.pollChanges()
      expect(rpc).toHaveBeenCalledTimes(1)
      await vi.runAllTimersAsync()
      await first
      expect(controller.getSnapshot().phase).toBe('ready')
      expect(rpc.mock.calls.filter(call => call[1] === 'vault.status')).toHaveLength(2)
    } finally { controller.dispose() }
  })

  it('times out mutations once, ignoring any late success without replay', async () => {
    vi.useFakeTimers()
    let finish: (reply: { ok: boolean; value: string }) => void = () => {}
    const rpc = vi.fn(() => new Promise<{ ok: boolean; value: string }>(resolve => { finish = resolve }))
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }, { mutationTimeoutMs: 100 }).call('grants.decide', {})).rejects.toMatchObject({ code: 'TRANSPORT_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(100)
    await result
    finish({ ok: true, value: 'late' })
    await vi.runAllTimersAsync()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['inflight', 'backoff', 'before-start'])('stops caller cancellation during %s without replay', async phase => {
    vi.useFakeTimers()
    const owner = new AbortController()
    const rpc = phase === 'backoff' ? vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) : vi.fn().mockImplementation(() => new Promise(() => {}))
    if (phase === 'before-start') owner.abort()
    const result = expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {}, owner.signal)).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    await vi.advanceTimersByTimeAsync(0)
    owner.abort()
    await result
    await vi.runAllTimersAsync()
    expect(rpc).toHaveBeenCalledTimes(phase === 'before-start' ? 0 : 1)
    if (phase === 'inflight') expect((rpc.mock.calls[0]?.[3] as AbortSignal).aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves an unsolicited AbortError as cancellation, not a retryable timeout', async () => {
    const rpc = vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'))
    await expect(createConnectionTransport({ rpc: { call: rpc } }).call('status', {})).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('does not retry response validation TypeErrors or reclassify typed failures', async () => {
    const failure = new VaultRpcError('REVISION_CONFLICT')
    const rpc = vi.fn().mockRejectedValueOnce(new TypeError('connection: invalid server-response envelope')).mockRejectedValueOnce(failure)
    const transport = createConnectionTransport({ rpc: { call: rpc } })
    await expect(transport.call('status', {})).rejects.toMatchObject({ code: 'UNKNOWN' })
    await expect(transport.call('status', {})).rejects.toBe(failure)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('passes configurable deadlines and owner cancellation through VaultClient.connect', async () => {
    const owner = new AbortController()
    const rpc = vi.fn().mockResolvedValue({ ok: true, value: { status: 'READY' } })
    const client = await VaultClient.connect({ rpc: { call: rpc } }, { timeoutMs: 100, retryBudgetMs: 200, signal: owner.signal })
    owner.abort()
    await expect(client.status()).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})

describe('decision RPC', () => {
  it('sends approve/deny to the single persisted grants.decide method', async () => {
    expect(GRANT_DECISION_RPC).toBe('grants.decide')
    const seen: Array<{ method: string; input: unknown }> = []
    const grant = { grantId: 'grant-9' }
    const client = await VaultClient.connect({
      rpc: {
        call: async (_channel, method, payload) => {
          if (method === 'vault.status') return { ok: true, value: { configured: true, available: true, ready: true, status: 'READY', revision: '1', externalEdit: false, writingPaused: false } }
          seen.push({ method, input: payload })
          return { ok: true, value: { card: { status: 'approved' }, grant, revision: '12' } }
        },
      },
    })
    const card = { cardRef: 'ai:1', revision: '7' } as GrantRequestCard
    await client.decide({ requestId: 'r1', expectedRevision: '11', cardRef: card.cardRef, expectedCardRevision: card.revision, decision: 'approve', term: { kind: 'once' } })
    expect(seen).toEqual([{
      method: 'vault.grants.decide',
      input: { requestId: 'r1', expectedRevision: '11', cardRef: 'ai:1', expectedCardRevision: '7', decision: 'approve', term: { kind: 'once' } },
    }])
  })
})

describe('demo backend', () => {
  it('lists metadata, grants and denials without values', async () => {
    const client = await demo()
    const entries = await client.entries()
    expect(entries.items.length).toBeGreaterThan(3)
    expect(entries.items.every(entry => entry.fields.every(field => !('value' in field)))).toBe(true)
    const grants = await client.grants()
    expect(grants.items.length).toBe(2)
    const denials = await client.audit({ denialsOnly: true, limit: 20 })
    expect(denials.items.every(event => event.kind === 'denial')).toBe(true)
  })

  it('reveals only synthetic FAKE values', async () => {
    const client = await demo()
    const revealed = await client.reveal(`vault://${DEMO_IDS.deepseek}/api_key`)
    expect(revealed.value.startsWith('FAKE-')).toBe(true)
    expect(revealed.concealAfterMs).toBe(10_000)
  })

  it('rejects a stale decision revision and honors a deny without a grant', async () => {
    const backend = new DemoBackend()
    const card = { cardRef: 'ai:1', revision: '5' } as GrantRequestCard
    const denied = await backend.call(GRANT_DECISION_RPC, { requestId: 'd1', expectedRevision: '5', cardRef: card.cardRef, expectedCardRevision: card.revision, decision: 'deny' }) as { card: { status: string }; grant?: unknown }
    expect(denied.card.status).toBe('denied')
    expect(denied.grant).toBeUndefined()
    const approved = await backend.call(GRANT_DECISION_RPC, { requestId: 'd2', expectedRevision: '5', cardRef: 'ai:2', expectedCardRevision: '5', decision: 'approve', term: { kind: 'session' } }) as { grant?: { grantId?: string } }
    expect(typeof approved.grant?.grantId).toBe('string')
    const stale = await backend.call(GRANT_DECISION_RPC, { requestId: 'd3', expectedRevision: '999', cardRef: 'ai:3', expectedCardRevision: '5', decision: 'approve', term: { kind: 'session' } }) as { card: { status: string }; grant?: unknown }
    expect(stale.card.status).toBe('stale')
    expect(stale.grant).toBeUndefined()
  })

  it('reads a card through cards.get and pages pending cards (contract rev2)', async () => {
    const client = await demo()
    expect(await client.getCard('ai:1')).toBeUndefined()
    const pending = await client.pendingCards()
    expect(pending.items).toEqual([])
    expect(typeof pending.revision).toBe('string')
  })

  it('refuses decisions while the demo vault is locked', async () => {
    const backend = new DemoBackend()
    await backend.call('lock', { requestId: newRequestId(), expectedRevision: '9' })
    await expect(backend.call(GRANT_DECISION_RPC, { requestId: 'd4', expectedRevision: '5', cardRef: 'ai:4', expectedCardRevision: '5', decision: 'approve', term: { kind: 'session' } })).rejects.toMatchObject({ code: 'VAULT_LOCKED' })
  })
})


describe('status-first collection degradation', () => {
  it('does not attempt an entry read when the Host reports a locked vault', async () => {
    const backend = new DemoBackend()
    let entryReads = 0
    const controller = new VaultController({ rpc: { call: async (_channel, method, payload) => {
      if (method === 'vault.status') return { ok: true, value: { configured: true, available: false, ready: false, status: 'VAULT_LOCKED', revision: 'vault-only', externalEdit: false, writingPaused: true } }
      if (method === 'vault.entries.list') { entryReads++; throw new Error('unexpected entries read') }
      return { ok: true, value: await backend.call(method.slice(6), payload) }
    } } })
    const refresh = controller.refresh()
    try {
      await vi.waitFor(() => { expect(controller.getSnapshot().status?.status).toBe('VAULT_LOCKED'); expect(controller.getSnapshot().dialog).toBe('none') })
      expect(controller.getSnapshot().vaultRevision).toBe('vault-only')
      await refresh
      expect(controller.getSnapshot().phase).toBe('ready')
      expect(entryReads).toBe(0)
      expect(controller.getSnapshot().denials).toHaveLength(3)
    } finally { await refresh; controller.dispose() }
  })
})
