/** Host maintenance interfaces for execution owners; none is a model or Remote API. */
import type { MaintenanceCursor, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from './types.ts'
export type { MaintenanceCursor } from '@deepseek-ai/dsh-session'

export type { HostMaintenanceStatus } from './maintenance-status.ts'

/** Exact offset of a checkpoint whose durable write the execution owner has acknowledged. */
export interface MaintenanceEvidence {
  readonly logGeneration: number
  readonly checkpointSeq: number
  readonly cursor: MaintenanceCursor
}

/** The original process-local goal authority, tied to the durable revision and reservation. */
export interface MaintenanceGoalLease {
  readonly goalId: string
  readonly revision: number
  readonly wasArmed: true
  readonly roundsStarted: number
  readonly reservation?: { readonly messageId: string; readonly round: number; readonly phase: 'queued' | 'claimed' | 'admitted' }
}

/** Per-session record bound to one maintenance operation and exact live lineage. */
export interface MaintenanceCheckpoint extends MaintenanceEvidence {
  readonly operationId: string
  readonly owner: string
  readonly sessionId: SessionId
  readonly rootId: SessionId
  readonly parentId?: SessionId
  readonly goalRef?: MaintenanceGoalLease
}

/** Registration must precede the owner's first dispatch and last through durable settlement. */
export interface MaintenanceNode {
  readonly owner: string
  readonly sessionId: SessionId
  readonly rootId: SessionId
  readonly parentId?: SessionId | undefined
  /** Stop (without cancelling) at an execution-valid cursor and return only after durably recording it. */
  park(operationId: string): Promise<MaintenanceEvidence>
  /** Compare this immutable evidence with the durable canonical log immediately before stop permission. */
  verify(checkpoint: MaintenanceCheckpoint): Promise<boolean>
}

/** Opening reconstructs tree ownership without waking; a claimed cursor may already have executed. */
export type MaintenanceReopen =
  | { readonly kind: 'settled' }
  | { readonly kind: 'waiting-check' | 'failed'; readonly code: string }
  | { readonly kind: 'ready'; activate(): Promise<void> }
  | { readonly kind: 'waiting'; readonly code: string; activate(settled: (result: 'resumed' | 'failed', code?: string) => void): Promise<void> }

/** A restored wait resumes its already-committed next step after its owner supplies a durable result. */
export interface MaintenanceWaitPlan {
  readonly resume: { readonly kind: 'next-step'; readonly turn: number; readonly step: number }
  arm(resume: () => void): boolean
}

/** A current owner must validate session authorization and reconcile its execution ledger on reopen. */
export interface MaintenanceRestorer {
  /** Return no callback unless the next effect is known not to have happened. */
  open(checkpoint: MaintenanceCheckpoint, previous: 'pending' | 'claimed'): Promise<MaintenanceReopen>
}

/** Startup crash recovery policy, validated by the configured execution owner. */
export interface CrashRecoveryConfig {
  readonly enabled: boolean
  readonly maxCrashes: number
  readonly windowMs: number
}

/** Only an exact, unclosed execution may be recovered by its owner. */
export interface CrashTurn {
  readonly sessionId: SessionId
  readonly turn: number
  readonly child: boolean
  readonly goal: boolean
  readonly goalLease?: MaintenanceGoalLease
  readonly parentId?: SessionId
  readonly rootId?: SessionId
  readonly nativeParent?: true
  readonly nativeDependencies?: readonly string[]
}

/** Crash inspection never wakes the session; activation reports the durable outcome. */
export type CrashRecovery =
  | { readonly kind: 'settled' }
  | { readonly kind: 'continuable' | 'waiting-check'; readonly code: string }
  | { readonly kind: 'ready'; activate(): Promise<{ kind: 'resumed' | 'waiting-check' | 'failed'; code?: string }> }

/** Internal Goal owner participation. Activation does not consume a new round or change revision. */
export interface MaintenanceGoalOwner {
  capture(sessionId: SessionId): MaintenanceGoalLease | undefined
  restore(sessionId: SessionId, goal: MaintenanceGoalLease, crash?: boolean): boolean
  admitted?(events: readonly SessionEvent[], turn: number): boolean
}

/** Trusted owner blocker. Do not include external payloads or raw errors. */
export interface MaintenanceBlocker {
  readonly code: string
  readonly sessionId?: SessionId
}

type CrashTurnSettlement = (settled: boolean) => void | Promise<void>

/** Active-maintenance service exposed to actual process owners (not an authority to prepare a batch). */
export interface HostMaintenanceAccess {
  /** Check a synchronous dispatch fence. Session identity is required to dispatch during recovery. */
  allows(rootId: SessionId | undefined, sessionId?: SessionId): boolean
  /** Reserve admission before yielding; release on publication or durable settlement. */
  begin(rootId: SessionId, kind: string): (() => void) | undefined
  /** Track an already admitted responsibility through its durable settlement. */
  track(rootId: SessionId, kind: string): () => void
  /** Reclaiming a live writer is unsafe while this scope is frozen. */
  protects(rootId?: SessionId): boolean
  /** Register a per-session durable checkpoint writer and verifier. */
  registerNode(node: MaintenanceNode): () => void
  /** Register the current implementation authorized to restore this owner class. */
  registerRestorer(owner: string, restorer: MaintenanceRestorer): () => void
  /** Register the validated policy and the native crash recovery owner. */
  registerCrashRecovery?(config: CrashRecoveryConfig, open: (turn: CrashTurn, inspectOnly: boolean) => Promise<CrashRecovery>): () => void
  /** Index the turn before dispatch; await the returned clear operation after durable turn settlement. */
  beginCrashTurn?(sessionId: SessionId, turn: number, child: boolean): CrashTurnSettlement | Promise<CrashTurnSettlement>
  /** Wait for crash-index updates queued by synchronous observers before dispatch. */
  flushCrashJournal?(): Promise<void>
  /** Record an outstanding question before committing its Session receipt. */
  trackCrashQuestion?(sessionId: SessionId, callId: string, pending: boolean): void | Promise<void>
  /** Record durable settlement of a recovered question continuation. */
  settleCrashQuestion?(sessionId: SessionId, result: 'resumed' | 'failed', code?: string): void
  /** Update a process authority independently of an active turn. */
  trackCrashGoal?(sessionId: SessionId, lease?: MaintenanceGoalLease): void
  /** Restore a goal while its original work remains under the Host recovery admission rule. */
  restoreCrashGoal?(sessionId: SessionId, lease: MaintenanceGoalLease): boolean
  /** Validate an admitted original goal round without restoring driver authority. */
  admittedCrashGoal?(events: readonly SessionEvent[], turn: number): boolean
  /** Index an accepted native edge before the first child dispatch. */
  trackCrashNative?(
    edge: { readonly childId: SessionId; readonly parentId: SessionId; readonly rootId: SessionId; readonly activationId: string },
    active: boolean,
  ): void | Promise<void>
  /** Recognize native children whose current activation has durable ownership evidence. */
  registerNativeChildProof?(proof: (sessionId: SessionId) => boolean): () => void
  /** Verify actual owner inventory before issuing ready, including unclassified work. */
  registerProbe(name: string, probe: (rootId?: SessionId) => readonly MaintenanceBlocker[]): () => void
  /** Report whether checkpoint ownership is registered for the exact session ID. */
  owns(sessionId: SessionId): boolean
  /** Install the live Goal driver integration. */
  registerGoalOwner(owner: MaintenanceGoalOwner): () => void
  /** Subscribe to local withdrawal/expiry or recovery releasing the fence. */
  onThaw(listener: () => void): () => void
  /** Permit trusted composition of the exact member currently opening, without allowing dispatch. */
  reopening?(sessionId: SessionId): boolean
  /** A trusted stop permit was consumed for this process and, if specified, this checkpointed member. */
  retiring?(sessionId?: SessionId): boolean
  /** Mark a destructive hot reload as pending; only a human can authorize persistent maintenance. */
  requestHmrPause?(): void
  /** Close native dispatch while the old Host is preparing. */
  onPark(listener: (rootId: SessionId | undefined) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Resolve a runtime wait identifier before the next-step checkpoint is committed. */
    'agent/maintenance-wait-ref'(agent: Agent, position: { readonly turn: number; readonly step: number }, next: () => string | undefined): string | undefined
    /** Resolve an owner-specific wait without running the next step. */
    'agent/maintenance-wait-plan'(agent: Agent, waitRef: string, next: () => MaintenanceWaitPlan | undefined): MaintenanceWaitPlan | undefined
    /** Resolve an indexed parent wait from exact child activation IDs. */
    'agent/native-crash-wait'(agent: Agent, turn: number, ids: readonly string[], next: () => string | undefined): string | undefined
    /** Prevent natural child settlement while an unresolved crash effect requires human review. */
    'agent/native-crash-unverified'(agent: Agent): void
    /** Resolve ordinary Session composition for a trusted maintenance owner, without waking model work. */
    'agent/maintenance-reopen'(checkpoint: Pick<MaintenanceCheckpoint, 'sessionId' | 'parentId'>, next: () => Promise<Agent | undefined>): Promise<Agent | undefined>
  }
  interface Context {
    hostMaintenance: HostMaintenanceAccess
  }
}
