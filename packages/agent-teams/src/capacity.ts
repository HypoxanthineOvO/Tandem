export interface CapacityPool { id: string; providers: string[]; maxConcurrent: number }

type Pool = CapacityPool;
interface Waiter { signal?: AbortSignal; grant(): void; cancel(): void }
interface PoolState { active: number; waiting: Waiter[] }

/** FIFO admission for streams sharing one upstream account; backoff holds no slot. */
export class CapacityGate {
  private readonly states = new Map<string, PoolState>();
  private closed = false;
  constructor(private readonly config: () => Pool[]) {}

  private pools(): Pool[] {
    const pools = this.config(), ids = new Set<string>(), providers = new Set<string>();
    for (const pool of pools) {
      if (!pool.id || ids.has(pool.id) || !Number.isSafeInteger(pool.maxConcurrent) || pool.maxConcurrent < 1 || pool.maxConcurrent > 1024 || !pool.providers?.length) throw new Error('Invalid provider capacity pool');
      ids.add(pool.id);
      for (const provider of pool.providers) {
        if (!provider || providers.has(provider)) throw new Error('A provider must belong to exactly one capacity pool');
        providers.add(provider);
      }
    }
    return pools;
  }

  snapshot() {
    return this.pools().map(pool => ({ ...pool, active: this.states.get(pool.id)?.active ?? 0, queued: this.states.get(pool.id)?.waiting.length ?? 0, scope: 'this DSH process; upstream capacity may also be shared with other clients' }));
  }

  private drain(id: string, state: PoolState): void {
    if (this.closed) return;
    const limit = this.pools().find(pool => pool.id === id)?.maxConcurrent ?? 1;
    while (state.active < limit && state.waiting.length) state.waiting.shift()!.grant();
  }

  async acquire(provider: string, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Provider capacity scheduler disposed');
    const pool = this.pools().find(pool => pool.providers.includes(provider));
    if (!pool) return () => {};
    let state = this.states.get(pool.id);
    if (!state) { state = { active: 0, waiting: [] }; this.states.set(pool.id, state); }
    const current = state;
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        grant: () => {
          signal?.removeEventListener('abort', waiter.cancel);
          current.active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true; current.active--; this.drain(pool.id, current);
          });
        },
        cancel: () => {
          signal?.removeEventListener('abort', waiter.cancel);
          const index = current.waiting.indexOf(waiter);
          if (index >= 0) current.waiting.splice(index, 1);
          reject(signal?.reason ?? new Error('Provider capacity scheduler disposed'));
        },
      };
      current.waiting.push(waiter);
      signal?.addEventListener('abort', waiter.cancel, { once: true });
      this.drain(pool.id, current);
    });
  }

  close(): void {
    this.closed = true;
    for (const state of this.states.values()) for (const waiter of [...state.waiting]) waiter.cancel();
  }
}
