/** Application status protocol and public frame. */
import type { HostStateKey } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

export type { HostStateAdapter, HostStateCommand, HostStateCursor, HostStateKey, HostStateRegistry, HostStateSubscription, HostStateValue } from '@deepseek-ai/dsh-typert-protocol'

export interface HostStateFrame {
  readonly type: 'baseline' | 'patch' | 'reset' | 'resourceError'
  readonly resourceKey: HostStateKey
  readonly epoch: string
  readonly revision?: number
  readonly baseRevision?: number
  readonly observedAt: number
  readonly state?: JsonValue
  readonly code?: string
}
