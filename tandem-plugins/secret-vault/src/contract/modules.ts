import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Disposer, VaultStatus, VaultRef, Revision, JsonValue, ErrorCode } from './common.ts'
import type { VaultConfig, VaultPolicy, FieldPolicy } from './config.ts'
import type { Grant, GrantCreate, GrantReservation } from './grants.ts'
import type { VaultListParams, VaultListResult, VaultRequestParams, InlineRequestParams, VaultRequestResult, VaultUseParams, VaultUseResult, ExecutionResult } from './ai.ts'
import type { Target, TargetSummary } from './targets.ts'
import type { AuditEvent, AuditQuery, PolicyChange, UserEntryMetadata } from './public.ts'
import type { PublicUserRpcMap, Mutation, Page, GrantRequestCard, GrantCardDecision, GrantCardDecisionResult } from './user.ts'
import type { ProgramCapability, ProgramDescription, ProgramReadRequest, CredentialUseRequest, ProgramRegistration, ProgramPeer, ProgramReady } from './program.ts'
import type { SecretValues, ReadFieldsRequest, ReadFieldsResult, WriteFieldsRequest, UpdateLoginStateRequest, PrivateUserRpcMap, SecretWorkerRequest, SecretWorkerReply, SetupInput, RebindMasterRequest } from './private.ts'

import type { RequestFingerprint } from './fingerprint.ts'

/** Private process interface, not an AI tool; every write checks entry revision/CAS. */
export interface VaultStore {
  status(): Promise<VaultStatus>
  /** Select/create, verify the database, then bind its master in keyring. User-only. */
  setup(input: SetupInput): Promise<VaultStatus>
  /** After user changes the master externally; failure keeps writes paused/locked. */
  rebindMaster(input: RebindMasterRequest): Promise<VaultStatus>
  list(input?: { cursor?: string; limit?: number }): Promise<Page<UserEntryMetadata>>
  readFields(input: ReadFieldsRequest): Promise<ReadFieldsResult>
  writeFields(input: WriteFieldsRequest): Promise<{ revision: Revision }>
  updateLoginState(input: UpdateLoginStateRequest): Promise<{ revision: Revision; persisted: true }>
  createEntry(input: import('./private.ts').EntryCreateInput): Promise<UserEntryMetadata>
  deleteEntry(input: Mutation & { entryId: string }): Promise<{ revision: Revision }>
  externalEdit(input: Mutation & { action: 'begin' | 'end' }): Promise<VaultStatus>
  lock(): Promise<VaultStatus>
  unlock(input?: { master?: Uint8Array }): Promise<VaultStatus>
  dispose(): Promise<void>
}
export interface BackendLocator {
  entryId: string; fieldId: string; kdbxUuid: string; path: string; codec: 'plain' | 'dsh-json-v1' | 'login-json-v1'; jsonPath?: string
}
export interface KeyringStore {
  status(vaultId: string): Promise<'ready' | 'unavailable' | 'locked' | 'missing'>
  read(vaultId: string): Promise<Uint8Array>
  write(vaultId: string, master: Uint8Array): Promise<void>
  clear(vaultId: string): Promise<void>
  dispose(): Promise<void>
}
export interface SecretWorker {
  ready(): Promise<VaultStatus>
  request(input: SecretWorkerRequest, signal?: AbortSignal): Promise<SecretWorkerReply>
  /** Must await all synchronous registrations before delivering values to the executor. */
  readAndRegister(input: ReadFieldsRequest, redactor: Redactor, signal?: AbortSignal): Promise<ReadFieldsResult>
  dispose(): Promise<void>
}
export interface StreamSanitizer { push(chunk: Uint8Array): Uint8Array; finish(): Uint8Array }
export interface PublicationContext {
  producer: 'tool' | 'ptc' | 'session' | 'plugin-record' | 'attachment' | 'program'
  sessionId?: string; callId?: string
  /** Core owns producer-specific paths and preserves structure; these are declared content leaves only. */
  contentPaths: readonly (readonly (string | number)[])[]
}
export interface SynchronousPublicationPolicy {
  /** Synchronous, throws on structural collisions/schema loss; never returns the original on failure. */
  sanitize(value: JsonValue, context: PublicationContext): JsonValue
}
/** T3 adapter binds its lifecycle-owned policies at each core producer; no global callbacks. */
export interface CorePublicationRegistry {
  registerPolicy(policy: SynchronousPublicationPolicy): Disposer
}
export interface Redactor {
  /** Synchronous void is intentional: registration MUST complete before any spawn or upstream request. */
  /** Prepare a private batch without publishing matching material; returned commit is synchronous. */
  stage?(entryId: string, values: Readonly<Record<string, string>>): () => void
  register(entryId: string, fieldId: string, value: string): void
  ready(): boolean
  sanitizeText(value: string): string
  createStream(): StreamSanitizer
  publicationPolicy(): SynchronousPublicationPolicy
  /** Dispose only after every producer stops. Lock must not erase old matching material. */
  dispose(): void
}
export interface AiCaller {
  /** Trusted host/MCP session binding, never taken from model parameters. */
  agent: Agent; session: Session; signal: AbortSignal
}
/** Type branding is NOT authentication. Issuer must verify object identity against its private
 * registry (e.g. WeakSet), including every user mutation; never trust a cast or JSON shape. */
declare const userCapabilityBrand: unique symbol
export interface UserCaller {
  readonly [userCapabilityBrand]: true
  /** Receiving session derives from authenticated connection/command, not input sessionId. */
  session?: Session; signal: AbortSignal
}
export interface PolicyDecision {
  allowed: boolean; policyRevision: Revision; refs: VaultRef[]; needsGrant: boolean; reason?: ErrorCode
  httpScopeRevision?: Revision
  entryName?: string
  target: TargetSummary; fields: Array<{ ref: VaultRef; policy: FieldPolicy }>
}
export interface PolicyEngine {
  current(): { config: VaultConfig; policy: VaultPolicy; revision: Revision }
  checkAi(caller: AiCaller, input: VaultUseParams): Promise<PolicyDecision>
  checkProgram(capability: ProgramCapability, input: ProgramReadRequest, operation: 'read' | 'write'): Promise<void>
  revalidate(decision: PolicyDecision, caller: AiCaller): Promise<void>
  update(input: Mutation & { policy: VaultPolicy }, caller: UserCaller): Promise<PolicyChange>
  acknowledge(input: Mutation & { changeId: string }, caller: UserCaller): Promise<{ revision: Revision }>
  revert(input: Mutation & { changeId: string }, caller: UserCaller): Promise<PolicyChange>
}
export const STATE_SQLITE_RELATIVE_PATH = 'secret-vault/state.sqlite' as const
export const STATE_TABLES = ['grants', 'uses', 'denials', 'policyChanges', 'uiAcknowledgements', 'grantCards'] as const
/** T2 owns node:sqlite; reserve/revalidate/consume is one transactional use, shared across descendants. */
export interface GrantStore {
  create(input: GrantCreate, caller: UserCaller): Promise<Grant>
  /** Collection revision is the grants-service CAS token, including an empty initial list. */
  list(caller: AiCaller | UserCaller, input?: { cursor?: string; limit?: number }): Promise<Page<Grant>>
  revoke(input: Mutation & { grantId: string }, caller: UserCaller): Promise<Grant>
  /** Always reserves key=(real caller.session.id,requestId), including self-only calls.
   * Same fingerprint reuses cached/in-flight state; mismatch throws REQUEST_ID_CONFLICT, no execution. */
  reserve(input: { requestId: string; requestFingerprint: RequestFingerprint; operationId: string; refs: VaultRef[]; requiresGrant: boolean; purposeId?: string; grantId?: string; target: TargetSummary; operationDigest?: string; policyRevision: Revision; scopeRevision?: string }, caller: AiCaller): Promise<GrantReservation>
  /** Rechecks revocation/expiry/current policy; consume before handing off plaintext. */
  consume(reservation: GrantReservation, caller: AiCaller): Promise<void>
  release(reservation: GrantReservation): Promise<void>
  lookupRequest(requestId: string, requestFingerprint: RequestFingerprint | undefined, caller: AiCaller): Promise<VaultUseResult | { status: 'in-flight' } | undefined>
  completeRequest(requestId: string, result: VaultUseResult, caller: AiCaller): Promise<void>
  dispose(): Promise<void>
}
/** Non-secret state.sqlite records, not session plugin records. Issuer verifies UserCaller identity.
 * create is idempotent by (real sessionId,request_id); changed content rejects REQUEST_ID_CONFLICT.
 * decide resolves the real grant root from cardRef, never a submitted sessionId. Approval and
 * grant creation commit atomically; denial is durable. Old policy revision/expiry returns a
 * stale/expired card without a grant, requiring a fresh confirmation. AI cannot call decide.
 */
export interface RequestCardStore {
  create(input: VaultRequestParams, caller: AiCaller): Promise<GrantRequestCard>
  get(cardRef: string, caller: UserCaller): Promise<GrantRequestCard | undefined>
  listPending(caller: AiCaller | UserCaller): Promise<Page<GrantRequestCard>>
  decide(input: GrantCardDecision, caller: UserCaller): Promise<GrantCardDecisionResult>
}
export interface AuditLog {
  append(event: AuditEvent): Promise<void>
  query(input: AuditQuery, caller: UserCaller): Promise<Page<AuditEvent>>
  acknowledge(input: Mutation & { eventIds: string[] }, caller: UserCaller): Promise<{ revision: Revision }>
  export(input: AuditQuery, caller: UserCaller): Promise<{ jsonl: string }>
  prune(input: Mutation & { before: string }, caller: UserCaller): Promise<{ deleted: number; revision: Revision }>
  dispose(): Promise<void>
}
export interface ExecutionContext {
  caller: AiCaller
  policyRevision: Revision
  operationId: string
  httpScopeRevision?: Revision
  /** Private values only after permission/grant reservation; never attach to job DTO or tool arguments. */
  valuesByRef: Readonly<Record<VaultRef, string>>
  redactor: Redactor
  timeoutMs: number
}
export interface Executor<T extends Target = Target> {
  readonly kind: T['kind']
  /** Direct callers MUST enforce role intersection too; shell explicitly resolves caller.session sandbox policy. */
  execute(input: VaultUseParams & { target: T }, context: ExecutionContext): Promise<ExecutionResult>
  cancelAll(): Promise<void>
  dispose(): Promise<void>
}
export interface BrowserPageRecord {
  browserInstanceId: string; pageId: string; ownerSessionId: string; sensitive: true
  state: 'sensitive' | 'quarantined'; revision: Revision
}
export interface BrowserLedger {
  markSensitive(record: BrowserPageRecord): Promise<void>
  quarantineAll(reason: 'dsh-restart' | 'bridge-restart' | 'identity-unknown'): Promise<void>
  current(caller: AiCaller): Promise<BrowserPageRecord | undefined>
  /** Only after explicit user approval; never closes unrelated user tabs. */
  closeAndRebuild(input: Mutation & { pageId: string }, caller: UserCaller): Promise<void>
}
export interface ProgramAccess {
  ready(): Promise<ProgramReady>
  registerConsumer(input: ProgramRegistration): ProgramCapability
  authenticatePeer(peer: ProgramPeer): Promise<ProgramCapability>
  describe(ref: VaultRef | string, capability: ProgramCapability): Promise<ProgramDescription>
  readFields(input: ProgramReadRequest, capability: ProgramCapability): Promise<ReadFieldsResult>
  writeFields(input: WriteFieldsRequest, capability: ProgramCapability): Promise<{ revision: Revision }>
  updateLoginState(input: UpdateLoginStateRequest, capability: ProgramCapability): Promise<{ revision: Revision; persisted: true }>
  withCredential<T>(input: CredentialUseRequest, capability: ProgramCapability, callback: (value: string) => Promise<T>): Promise<T>
  dispose(): Promise<void>
}
export type UserRpcMap = PublicUserRpcMap & PrivateUserRpcMap
export interface UserApi {
  call<K extends keyof UserRpcMap>(method: K, input: UserRpcMap[K]['input'], caller: UserCaller): Promise<UserRpcMap[K]['output']>
}
export interface AiApi {
  list(input: VaultListParams, caller: AiCaller): Promise<VaultListResult>
  resolve(input: { name: string }, caller: AiCaller): Promise<{ ref: VaultRef }>
  use(input: VaultUseParams, caller: AiCaller): Promise<VaultUseResult>
  request(input: VaultRequestParams | InlineRequestParams, caller: AiCaller): Promise<VaultRequestResult>
}
export interface VaultHost {
  status(): Promise<VaultStatus>
  getField?(name: string, field?: string, caller?: string): Promise<{ entryId: string; alias: string; field: string; value: string }>
  readonly ai: AiApi
  readonly user: UserApi
}
/** Fixture-only seed, not an event or public entry DTO. */
export interface FakeSeed { metadata: UserEntryMetadata; values: SecretValues }
