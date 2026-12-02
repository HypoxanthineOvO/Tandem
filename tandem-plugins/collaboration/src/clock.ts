/** Injectable time source; production timers are disposed with the plugin. */
export interface Clock { now(): number; every(ms: number, callback: () => void): () => void }
export const systemClock: Clock = { now: () => Date.now(), every(ms, callback) { const timer = setInterval(callback, ms); timer.unref(); return () => clearInterval(timer) } }
