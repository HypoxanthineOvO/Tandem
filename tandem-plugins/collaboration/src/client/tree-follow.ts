/** Consume the shared Host state observable without opening another mux or unary baseline. */
import type { TreeReadError } from './tree-source.ts'

type Key = { kind: string; scope: string }
type ResourceRead<T> = { state: 'loading' | 'ready' | 'stale' | 'error' | 'forbidden'; value?: T; code?: string }

/** Browser face of the shared state owner. */
export interface TreeStateStore {
  observe<T>(key: Key): { getSnapshot(): ResourceRead<T>; subscribe(listener: () => void): () => void }
  retry(key: Key): void
}

/** Bind one scoped listener. An authorization loss never republishes the old value. */
export function followTreeResource<T>(store: TreeStateStore, key: Key, accept: (value: T) => void, reject: (error: TreeReadError, revoke?: boolean) => void): () => void {
  const resource = store.observe<T>(key)
  let previous: ResourceRead<T> | undefined
  const change = () => {
    const next = resource.getSnapshot()
    if (next === previous) return
    const wasReading = previous !== undefined && previous.state !== 'loading'
    previous = next
    if (next.state === 'loading') {
      if (wasReading) reject({ code: next.code ?? 'baseline-required', retryable: true })
    } else if (next.state === 'ready' && next.value !== undefined) accept(next.value)
    else if (next.state === 'forbidden') reject({ code: next.code ?? 'collab-forbidden', retryable: false }, true)
    else reject({ code: next.code ?? 'collab-disconnected', retryable: true })
  }
  const close = resource.subscribe(change)
  change()
  return close
}
