/** Content-free activity receipts, throttled per external child with a trailing write and final settlement drain. */
export interface ExternalActivity { lastActivityAt: number; updateCounts: Readonly<Record<string, number>>; usage?: { usedTokens: number; windowTokens?: number }; tokens?: ExternalTokens }
/** Token totals of the last completed ACP prompt. */
export interface ExternalTokens { input: number; output: number; total: number; cacheRead?: number; cacheWrite?: number; thought?: number }
export interface ActivityClock { now(): number; later(callback: () => void, ms: number): ReturnType<typeof setTimeout>; cancel(timer: ReturnType<typeof setTimeout>): void }
const clock: ActivityClock = { now: () => Date.now(), later: (callback, ms) => setTimeout(callback, ms), cancel: timer => clearTimeout(timer) };
/** Progress can arrive during start; publication captures that snapshot before subsequent throttled writes. */
export class ExternalActivityWriter {
  latest?: ExternalActivity;
  private write?: (activity: ExternalActivity) => void | Promise<void>;
  private onError?: (error: unknown) => void | Promise<void>;
  private lastWrite = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(private readonly time: ActivityClock = clock, private readonly active: () => boolean = () => true) {}
  update(activity: ExternalActivity): void {
    if (this.closed || !this.active()) return;
    this.latest = { lastActivityAt: activity.lastActivityAt, updateCounts: { ...activity.updateCounts }, ...(activity.usage ? { usage: { ...activity.usage } } : {}), ...(activity.tokens ? { tokens: { ...activity.tokens } } : {}) };
    if (!this.write || this.timer !== undefined) return;
    const remaining = 30_000 - (this.time.now() - this.lastWrite);
    if (remaining <= 0) void this.flush();
    else this.timer = this.time.later(() => { this.timer = undefined; void this.flush(); }, remaining);
  }
  /** Caller writes the initial running record with latest before activating trailing persistence. */
  publish(write: (activity: ExternalActivity) => void | Promise<void>, onError?: (error: unknown) => void | Promise<void>): void {
    if (this.closed || !this.active()) return;
    this.write = write;
    this.onError = onError;
    this.lastWrite = this.time.now();
  }
  private async flush(): Promise<void> {
    if (this.closed || !this.active() || !this.latest || !this.write) return;
    this.lastWrite = this.time.now();
    try {
      await this.write(this.latest);
    } catch (error) {
      try { await this.onError?.(error); }
      catch (_reportError) { /* Progress reporting must not reject a timer callback. */ }
    }
  }
  /** Final settlement is authoritative and unthrottled; late backend updates are ignored. */
  finish(): ExternalActivity | undefined {
    this.closed = true;
    if (this.timer !== undefined) this.time.cancel(this.timer);
    this.timer = this.write = this.onError = undefined;
    return this.latest;
  }
}
