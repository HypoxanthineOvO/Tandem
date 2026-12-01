/** Client-safe owner maintenance status and notification type. */
import type {} from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Public owner status shared by REST and the authenticated Remote event. */
export interface HostMaintenanceStatus {
  readonly protocolVersion: 1
  readonly profileFingerprint: string
  readonly hostEpoch: string
  readonly pid: number
  readonly operationId: string | null
  readonly operationHostEpoch: string | null
  readonly operationPid: number | null
  readonly scope: { readonly kind: 'host' } | { readonly kind: 'tree'; readonly rootId: SessionId } | null
  readonly state: 'idle' | 'hmr-pending' | 'requested' | 'draining' | 'ready' | 'resuming' | 'resumed' | 'blocked' | 'withdrawn'
  readonly revision: number
  readonly total: number
  readonly safe: number
  readonly membersDigest: string | null
  readonly sessions: readonly { readonly sessionId: SessionId; readonly result: 'pending' | 'claimed' | 'resumed' | 'settled' | 'waiting-check' | 'failed'; readonly code?: string }[]
  readonly frozen: boolean
  readonly blockers: readonly { readonly code: string; readonly sessionId?: SessionId | undefined }[]
  readonly permit: {
    readonly permitId: string
    readonly requestId: string
    readonly operationId: string
    readonly claimRevision: number
    readonly claimedAt: number
    readonly expiresAt: number
    readonly consumedAt?: number | undefined
    readonly state: 'claimed' | 'cancelled' | 'expired' | 'consumed'
    readonly releasedHostEpoch?: string | undefined
    readonly releasedAt?: number | undefined
  } | null
  readonly controlError: string | null
  readonly activationGate: 'awaiting-release' | 'open'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Notify owners after a maintenance state commit, never replaying an old process's state.
     * @mode emit
     * @param status - the same fields as the owner status read.
     */
    'lifecycle/status-changed'(status: HostMaintenanceStatus): void
  }
}
