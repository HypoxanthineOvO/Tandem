/**
 * The agent-opens reconnect loop: failures count only while the Host
 * connection is ready, a `starting` Host pauses the loop without spending its
 * budget, and every recovery resets the budget and reconnects (H-10).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startAgentOpensSocket } from '../src/client/sidebar/agent-opens-socket.ts'

class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  close(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.()
  }
}

function harness(initial: string | undefined) {
  let state = initial
  const listeners = new Set<() => void>()
  const sockets: FakeSocket[] = []
  const messages: string[] = []
  const dispose = startAgentOpensSocket({
    url: 'ws://host/sidebar/ws/agent-opens?sessionId=s',
    onMessage: (data) => { messages.push(data) },
    connection: {
      getSnapshot: () => state,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    createSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket as unknown as WebSocket
    },
    failureLimit: 3,
    baseDelayMs: 100,
    maxDelayMs: 1000,
  })
  return {
    sockets,
    messages,
    dispose,
    setState(next: string) {
      state = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe('agent-opens reconnect loop', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('delivers text frames', () => {
    const h = harness('connected')
    h.sockets[0]!.onmessage?.({ data: '{"kind":"file"}' })
    h.sockets[0]!.onmessage?.({ data: new ArrayBuffer(1) })
    expect(h.messages).toEqual(['{"kind":"file"}'])
    h.dispose()
  })

  it('gives up after the limit while connected, then restarts on recovery', () => {
    const h = harness('connected')
    h.sockets[0]!.close()
    vi.advanceTimersByTime(100)
    h.sockets[1]!.close()
    vi.advanceTimersByTime(200)
    h.sockets[2]!.close()
    vi.advanceTimersByTime(10_000)
    expect(h.sockets).toHaveLength(3)
    // A connection reset and recovery restarts the loop with a fresh budget.
    h.setState('connecting')
    h.setState('connected')
    expect(h.sockets).toHaveLength(4)
    h.dispose()
  })

  it('does not count closes while the Host is starting and reconnects once ready', () => {
    const h = harness('connected')
    h.setState('starting')
    for (let i = 0; i < 5; i += 1) {
      h.sockets.at(-1)!.close()
      vi.advanceTimersByTime(10_000)
    }
    // The first close while starting parks the loop; nothing retries.
    expect(h.sockets).toHaveLength(1)
    h.setState('connected')
    expect(h.sockets).toHaveLength(2)
    h.dispose()
  })

  it('waits for readiness before the first attempt', () => {
    const h = harness('starting')
    expect(h.sockets).toHaveLength(0)
    h.setState('connected')
    expect(h.sockets).toHaveLength(1)
    h.dispose()
  })

  it('a successful open resets the failure budget', () => {
    const h = harness('connected')
    h.sockets[0]!.close()
    vi.advanceTimersByTime(100)
    h.sockets[1]!.close()
    vi.advanceTimersByTime(200)
    h.sockets[2]!.onopen?.()
    h.sockets[2]!.close()
    vi.advanceTimersByTime(100)
    expect(h.sockets).toHaveLength(4)
    h.dispose()
  })

  it('disposal closes the socket and releases the listener', () => {
    const h = harness('connected')
    h.dispose()
    expect(h.sockets[0]!.closed).toBe(true)
    expect(h.listenerCount()).toBe(0)
    vi.advanceTimersByTime(10_000)
    expect(h.sockets).toHaveLength(1)
  })
})
