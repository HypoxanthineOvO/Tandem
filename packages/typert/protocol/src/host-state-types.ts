/** Scoped, owner-only status follow protocol. */

export interface HostStateKey { readonly kind: string; readonly scope: string }
export interface HostStateCursor { readonly epoch: string; readonly revision: number }
export interface HostStateSubscription extends HostStateKey { readonly cursor?: HostStateCursor }
export type HostStateCommand =
  | { readonly type: 'subscribe'; readonly keys: readonly HostStateSubscription[] }
  | { readonly type: 'unsubscribe'; readonly keys: readonly HostStateKey[] }
export interface HostStateAdapter {
  readonly kind: string
  /** Session identities affecting authorization, or 'any' for a dynamic lineage. Omit for profile-only resources. */
  sessionAuthority?(scope: string): readonly string[] | 'any'
  authorize(scope: string, signal: AbortSignal): boolean | Promise<boolean>
  read(scope: string, signal: AbortSignal): HostStateValue | Promise<HostStateValue>
  observe(scope: string, invalidate: () => void): () => void
}

export interface HostStateValue {
  readonly state: unknown
  readonly epoch?: string
  readonly revision?: number
}

export interface HostStateRegistry {
  /** Attach one business owner; disposal resets all its active subscriptions. */
  register(adapter: HostStateAdapter): () => void
}
