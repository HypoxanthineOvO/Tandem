import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpPromptWatchdog, validatePromptTimeouts } from '../src/prompt-timeout.ts'
afterEach(() => vi.useRealTimers())
describe('ACP prompt clocks', () => {
  it('times out on inactivity with no absolute cap', async () => {
    vi.useFakeTimers(); const watch = new AcpPromptWatchdog(900000, 0)
    const result = expect(watch.expired).rejects.toMatchObject({ kind: 'idle' })
    await vi.advanceTimersByTimeAsync(900000); await result
  })
  it('every update resets idle while the independent absolute cap still expires', async () => {
    vi.useFakeTimers(); const watch = new AcpPromptWatchdog(100, 250)
    const result = expect(watch.expired).rejects.toMatchObject({ kind: 'deadline' })
    await vi.advanceTimersByTimeAsync(90); watch.activity()
    await vi.advanceTimersByTimeAsync(90); watch.activity()
    await vi.advanceTimersByTimeAsync(70); await result
  })
  it('streaming updates can continue beyond the first idle window and disposal removes both timers', async () => {
    vi.useFakeTimers(); const watch = new AcpPromptWatchdog(100, 0)
    let expired = false; void watch.expired.catch(() => { expired = true })
    for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(90); watch.activity() }
    expect(expired).toBe(false); watch.dispose(); expect(vi.getTimerCount()).toBe(0)
  })
  it('validates integer timer ranges; only absolute deadline accepts zero', () => {
    expect(() => validatePromptTimeouts(900000, 0)).not.toThrow()
    for (const [idle, cap] of [[0, 0], [-1, 1], [1, -1], [1.1, 2], [1, NaN], [1, Infinity], [1, 2147483648]]) expect(() => validatePromptTimeouts(idle!, cap!)).toThrow()
  })
})
