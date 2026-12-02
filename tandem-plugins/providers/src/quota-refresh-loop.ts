/** A lifecycle-owned scheduler. HTTP readers never need to await these jobs. */
export function createQuotaRefreshLoop(intervalMs: number, run: (signal: AbortSignal) => void, onError: () => void) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (controller.signal.aborted) return;
    try { run(controller.signal); } catch { onError(); }
  };
  return {
    signal: controller.signal,
    start() {
      if (timer !== undefined || controller.signal.aborted) return;
      // Run after the plugin has registered all of its effects.
      queueMicrotask(tick);
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      controller.abort();
    },
  };
}

/** Give non-cooperative sources a deadline without accepting their late result. */
export async function boundedQuotaRead<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number, owner: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(new DOMException('Quota refresh timed out', 'TimeoutError')), timeoutMs);
  const signal = AbortSignal.any([owner, deadline.signal]);
  let rejectAbort!: () => void;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(signal.reason);
      signal.addEventListener('abort', rejectAbort, { once: true });
    });
    return await Promise.race([aborted, Promise.resolve().then(() => { signal.throwIfAborted(); return work(signal); })]);
  } finally {
    clearTimeout(timeout);
    if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
  }
}
