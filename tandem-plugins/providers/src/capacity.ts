import type { FallbackPolicy } from './fallback-policy.js';

type Pool = NonNullable<FallbackPolicy['capacityPools']>[number];
interface Waiter { provider: string; grant(state?: PoolState): void; cancel(reason: unknown): void }
interface PoolState { pool: Pool; active: number; generation: number }
const scope = 'this DSH process; upstream capacity may also be shared with other clients';

/** FIFO admission within each current pool. Retired overlapping pools drain before replacement pools admit. */
export class CapacityGate {
  private current = new Map<string, PoolState>();
  private readonly retiring = new Set<PoolState>();
  private readonly waiting = new Set<Waiter>();
  private generation = 0;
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

  /** Apply the latest valid pool configuration and reconsider queued work without waiting for a release. */
  refresh(): void {
    if (this.closed) return;
    let pools: Pool[];
    try { pools = this.pools(); }
    catch (error) {
      for (const waiter of this.waiting) waiter.cancel(error);
      throw error;
    }
    const next = new Map<string, PoolState>();
    for (const pool of pools) {
      const existing = this.current.get(pool.id);
      const copy = { ...pool, providers: [...pool.providers] };
      if (existing && existing.pool.providers.length === pool.providers.length && pool.providers.every(provider => existing.pool.providers.includes(provider))) {
        existing.pool = copy;
        next.set(pool.id, existing);
      } else next.set(pool.id, { pool: copy, active: 0, generation: ++this.generation });
    }
    for (const [id, state] of this.current) if (state.active && next.get(id) !== state) this.retiring.add(state);
    this.current = next;
    this.drain();
  }

  snapshot() {
    this.refresh();
    const pools = [...this.current.values(), ...this.retiring];
    const providerPools = this.providerPools();
    const queued = new Map<PoolState, number>();
    for (const waiter of this.waiting) {
      const state = providerPools.get(waiter.provider) ?? [...this.retiring].find(state => state.pool.providers.includes(waiter.provider));
      if (state) queued.set(state, (queued.get(state) ?? 0) + 1);
    }
    return pools.map(state => ({ ...state.pool, providers: [...state.pool.providers], active: state.active, queued: queued.get(state) ?? 0, generation: state.generation, draining: this.retiring.has(state), scope }));
  }

  private providerPools(): Map<string, PoolState> {
    const providers = new Map<string, PoolState>();
    for (const state of this.current.values()) for (const provider of state.pool.providers) providers.set(provider, state);
    return providers;
  }

  private drain(): void {
    if (this.closed || !this.waiting.size) return;
    const providerPools = this.providerPools();
    const blocked = new Set([...this.retiring].flatMap(state => state.pool.providers));
    for (const waiter of this.waiting) {
      const state = providerPools.get(waiter.provider);
      if (state ? state.active >= state.pool.maxConcurrent || state.pool.providers.some(provider => blocked.has(provider)) : blocked.has(waiter.provider)) continue;
      this.waiting.delete(waiter);
      waiter.grant(state);
    }
  }

  /**
   * @param provider - Exact provider to admit without changing its route.
   * @param signal - Cancellation while waiting.
   * @param onQueued - Invoked synchronously only if the request must wait.
   * @returns An idempotent release owned by the caller, even if cancellation follows admission.
   */
  async acquire(provider: string, signal?: AbortSignal, onQueued?: () => void): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Provider capacity scheduler disposed');
    this.refresh();
    return new Promise((resolve, reject) => {
      const abort = () => waiter.cancel(signal?.reason);
      const waiter: Waiter = {
        provider,
        grant: state => {
          signal?.removeEventListener('abort', abort);
          if (!state) { resolve(() => {}); return; }
          state.active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            state.active--;
            if (!state.active) this.retiring.delete(state);
            try { this.refresh(); }
            catch { /* Invalid configuration already rejected queued work. Release must not mask the stream outcome. */ }
          });
        },
        cancel: reason => {
          signal?.removeEventListener('abort', abort);
          this.waiting.delete(waiter);
          reject(reason);
        },
      };
      this.waiting.add(waiter);
      signal?.addEventListener('abort', abort, { once: true });
      this.drain();
      if (this.waiting.has(waiter)) {
        try { onQueued?.(); } catch (error) { waiter.cancel(error); }
      }
    });
  }

  /** Stop admission and reject queued work; existing owners may still release their leases. */
  close(): void {
    this.closed = true;
    for (const waiter of this.waiting) waiter.cancel(new Error('Provider capacity scheduler disposed'));
  }
}
