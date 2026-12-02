import { UsageError, type UsageSnapshot } from './usage.js';

const MAX_STALE_MS = 60 * 60_000;
/** Only transport failures, throttling and upstream server errors are retryable. */
export function transientUsageError(error: unknown): boolean {
  if (error instanceof UsageError) return error.status === 429 || error.status >= 500;
  return error instanceof TypeError || error instanceof Error && /fetch|network|socket|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|EOF/i.test(error.message);
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
/** Retry transient reads; retain at most one hour of successful quota with its original timestamp. */
export async function refreshUsageSnapshot(read: () => Promise<UsageSnapshot>, previous: UsageSnapshot | undefined, signal: AbortSignal,
  options: { now?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void> } = {}): Promise<UsageSnapshot> {
  const sleep = options.sleep ?? pause;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await read(); }
    catch (error) {
      signal.throwIfAborted();
      if (!transientUsageError(error)) throw error;
      if (attempt < 2) { await sleep(750 * (attempt + 1), signal); continue; }
      const age = (options.now ?? Date.now)() - (previous?.checkedAt ?? 0);
      if (previous?.state === 'ready' && age >= 0 && age < MAX_STALE_MS) return { ...previous, stale: true };
      throw error;
    }
  }
}
