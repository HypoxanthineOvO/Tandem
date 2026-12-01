/** Prompt inactivity and absolute bounds use separate clocks and retain their failure classification. */
export class AcpPromptTimeout extends Error {
  constructor(readonly kind: 'idle' | 'deadline') { super(`ACP prompt ${kind} timeout`) }
}
/** Validate timer-safe integer milliseconds; only the absolute bound accepts zero (disabled). */
export function validatePromptTimeouts(idleMs: number, deadlineMs: number): void {
  if (!Number.isSafeInteger(idleMs) || idleMs <= 0 || idleMs > 2_147_483_647 || !Number.isSafeInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > 2_147_483_647) throw new Error('subagent-acp: prompt idle timeout must be positive and absolute deadline nonnegative, both timer-safe integer milliseconds')
}
/** One prompt owns both timers; every accepted session/update resets only its inactivity clock. */
export class AcpPromptWatchdog {
  readonly expired: Promise<never>
  private idle?: ReturnType<typeof setTimeout>
  private deadline?: ReturnType<typeof setTimeout>
  private reject!: (error: AcpPromptTimeout) => void
  private closed = false
  constructor(private readonly idleMs: number, deadlineMs: number) {
    validatePromptTimeouts(idleMs, deadlineMs)
    this.expired = new Promise<never>((_resolve, reject) => { this.reject = reject })
    this.activity()
    if (deadlineMs > 0) this.deadline = setTimeout(() => this.expire('deadline'), deadlineMs)
  }
  activity(): void { if (!this.closed) { clearTimeout(this.idle); this.idle = setTimeout(() => this.expire('idle'), this.idleMs) } }
  private expire(kind: 'idle' | 'deadline'): void { if (!this.closed) { this.dispose(); this.reject(new AcpPromptTimeout(kind)) } }
  dispose(): void { this.closed = true; clearTimeout(this.idle); clearTimeout(this.deadline) }
}
