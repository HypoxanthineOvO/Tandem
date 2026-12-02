import type { StageSecretInput, PromptSubmitInput } from '../contract/private.ts'
import type { StagedSecret, UpsertEntryMetaInput, UpsertedEntryMeta, SecretPromptState, SecretPromptResult } from '../contract/user.ts'
import { PRIVATE_ORIGIN_UPDATE_METHOD, type InlineCardDecision, type VaultHealthSnapshot } from '../contract/user.ts'
import type { PrivateOriginUpdate, TypedCreate, TypedEntry, TypedUpdate } from '../contract/entries.ts'
/**
 * User-RPC transport for the vault panel.
 *
 * The real transport reuses the host connection: every call is one POST-style
 * request to `vault.<method>` on the authenticated, same-origin channel; no
 * value is ever broadcast on an event channel. Missing or failed real routes
 * remain errors. Layout tests may explicitly select developmentDemo; that
 * labeled backend is never an automatic fallback or a real approval.
 */
import type {
  AuditEvent, AuditQuery, Grant, GrantCardDecision, GrantCardDecisionResult, GrantCreate, GrantTerm,
  GrantRequestCard, Mutation, Page, PolicyChange, PolicyTarget, UserEntryMetadata, VaultPolicy, VaultStatus, VaultRef,
} from '../contract/index.ts'
import type { EntryCreateInput, EntryUpdateInput, SetupInput, UnlockInput } from '../contract/private.ts'

/**
 * Card decision RPC (contract rev2): one persisted approve/deny decision per
 * request. Approve carries the user-selected term; deny carries none. Closing a
 * card locally is not a decision — the deny path must reach the host.
 */
export const GRANT_DECISION_RPC = 'grants.decide' as const

/** Failure carrying a safe host/transport code, never a message with values. */
export class VaultRpcError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'VaultRpcError'
  }
}

/** One reply from the host connection RPC. */
interface RpcReply {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly message?: string; readonly code?: string }
}

/** The host connection face this transport needs. */
export interface ConnectionLike {
  readonly rpc?: { readonly call?: (channel: string, method: string, payload: unknown, signal?: AbortSignal) => Promise<RpcReply> }
}

/** One user-RPC transport; cancellation also stops retry backoff. */
export interface VaultTransport {
  call(method: string, input: unknown, signal?: AbortSignal): Promise<unknown>
}

/** Time bounds apply to each logical call, including its retry delays. */
export interface VaultTransportOptions {
  /** Per-attempt deadline for allowlisted reads, default 15 seconds. */
  readonly timeoutMs?: number
  /**
   * Per-attempt cap for every non-read call (mutations, setup/unlock/rebind and
   * externalEdit), default 240 seconds — twice the host operation timeout — so a
   * live KeePassXC transaction is never misreported by the short read deadline.
   * These calls still never retry.
   */
  readonly mutationTimeoutMs?: number
  /** Total deadline shared by at most three read attempts, default 47 seconds. */
  readonly retryBudgetMs?: number
  /** Optional owner lifetime; cancellation is never retried. */
  readonly signal?: AbortSignal
}

const RETRYABLE_READS = new Set(['status', 'entries.list', 'entries.get', 'grants.list', 'policy.read', 'policy.changes', 'audit.query', 'prompts.read'])

/** Internal marker: business errors with the same code must not cause replay. */
class TransportFailure extends VaultRpcError {}

/** Connection failure code of a call the Host refused before dispatch because it is still starting. */
const HOST_STARTING_REPLY = 'gateway/starting'

function connectionError(error: unknown): VaultRpcError {
  if (error instanceof VaultRpcError) return error
  if (error instanceof Error) {
    // Connection currently throws plain Error for HTTP failures; retain only the status.
    const status = /: HTTP (\d{3})$/.exec(error.message)?.[1]
    if (status !== undefined) return new VaultRpcError(`HTTP_${status}`)
    if (error.name === 'AbortError') return new VaultRpcError('OPERATION_CANCELLED')
    // Other TypeErrors can be response validation failures, not failed fetches.
    if (error instanceof TypeError && /failed to fetch|fetch failed|networkerror|load failed/i.test(error.message)) return new TransportFailure('TRANSPORT_ERROR')
  }
  return new VaultRpcError('UNKNOWN')
}

async function requestOnce(rpc: NonNullable<NonNullable<ConnectionLike['rpc']>['call']>, method: string, input: unknown, timeoutMs: number, signal: AbortSignal | undefined): Promise<RpcReply> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    return await new Promise<RpcReply>((resolve, reject) => {
      cancel = () => {
        controller.abort()
        reject(new VaultRpcError('OPERATION_CANCELLED'))
      }
      if (signal?.aborted) { cancel(); return }
      signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => {
        controller.abort()
        reject(new TransportFailure('TRANSPORT_TIMEOUT'))
      }, timeoutMs)
      // Settle locally even if a carrier ignores abort; late replies cannot trigger replay.
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return rpc('/api', `vault.${method}`, input, controller.signal)
      }).then(resolve, reject)
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (cancel !== undefined) signal?.removeEventListener('abort', cancel)
  }
}

async function backoff(ms: number, signal: AbortSignal | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => { reject(new VaultRpcError('OPERATION_CANCELLED')) }
      if (signal?.aborted) { cancel(); return }
      signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(resolve, ms)
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (cancel !== undefined) signal?.removeEventListener('abort', cancel)
  }
}

/**
 * Transport over the authenticated host connection. Only allowlisted reads carry
 * the short per-attempt timeout and retry fetch failures/timeouts, at most three
 * total attempts with 250/1000ms jittered backoff inside a shared budget. Every
 * other call — mutations, setup/unlock/rebind, externalEdit — never retries and
 * waits up to the generous mutation cap, because its timeout only means the
 * outcome is unknown, never that the host has rolled it back.
 * @param connection - the client connection service, when present.
 * @param options - read timeout, mutation cap, total read budget and owner cancellation.
 * @returns a transport that posts `vault.<method>` on `/api`.
 */
export function createConnectionTransport(connection: ConnectionLike | undefined, options: VaultTransportOptions = {}): VaultTransport {
  const timeoutMs = options.timeoutMs ?? 15_000
  const mutationTimeoutMs = options.mutationTimeoutMs ?? 240_000
  const retryBudgetMs = options.retryBudgetMs ?? 47_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(mutationTimeoutMs) || mutationTimeoutMs <= 0 || !Number.isFinite(retryBudgetMs) || retryBudgetMs <= 0) throw new RangeError('Invalid RPC time budget')
  return {
    async call(method, input, callSignal) {
      const signal = options.signal === undefined ? callSignal : callSignal === undefined ? options.signal : AbortSignal.any([options.signal, callSignal])
      if (signal?.aborted) throw new VaultRpcError('OPERATION_CANCELLED')
      const rpc = connection?.rpc?.call
      if (rpc === undefined) throw new VaultRpcError('NOT_IMPLEMENTED')
      const read = RETRYABLE_READS.has(method)
      const deadline = Date.now() + retryBudgetMs
      const attempts = read ? 3 : 1
      for (let attempt = 0; attempt < attempts; attempt++) {
        let reply: RpcReply
        try {
          reply = await requestOnce(rpc, method, input, read ? Math.min(timeoutMs, deadline - Date.now()) : mutationTimeoutMs, signal)
        } catch (error) {
          if (signal?.aborted) throw new VaultRpcError('OPERATION_CANCELLED')
          const failure = connectionError(error)
          if (!(failure instanceof TransportFailure) || attempt + 1 === attempts) throw failure
          const delay = Math.min(1000, (attempt === 0 ? 250 : 1000) * (0.8 + Math.random() * 0.4))
          if (Date.now() + delay >= deadline) throw failure
          await backoff(delay, signal)
          if (Date.now() >= deadline) throw failure
          continue
        }
        if (signal?.aborted) throw new VaultRpcError('OPERATION_CANCELLED')
        if (!reply.ok && reply.error?.code === HOST_STARTING_REPLY) {
          // Not dispatched: reads back off like a transport failure; writes are reported and never replayed.
          const failure = new VaultRpcError('HOST_STARTING')
          if (attempt + 1 === attempts) throw failure
          const delay = 1000 * (0.8 + Math.random() * 0.4)
          if (Date.now() + delay >= deadline) throw failure
          await backoff(delay, signal)
          if (Date.now() >= deadline) throw failure
          continue
        }
        if (!reply.ok) throw new VaultRpcError(reply.error?.code ?? 'UNKNOWN')
        return reply.value
      }
      throw new VaultRpcError('UNKNOWN')
    },
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new VaultRpcError('INVALID_REQUEST')
  return value as Record<string, unknown>
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key]
  if (typeof field !== 'string') throw new VaultRpcError('INVALID_REQUEST')
  return field
}

function pageOf<T>(value: unknown): Page<T> {
  const candidate = record(value)
  if (!Array.isArray(candidate['items'])) throw new VaultRpcError('INVALID_REQUEST')
  const revision = candidate['revision']
  if (typeof revision !== 'string') throw new VaultRpcError('INVALID_REQUEST')
  return { items: candidate['items'] as T[], revision, ...(typeof candidate['nextCursor'] === 'string' ? { nextCursor: candidate['nextCursor'] } : {}) }
}

/** Feature capabilities advertised by the host runtime. */
export interface VaultCapabilities {
  readonly externalEdit?: boolean
  readonly customDatabasePath?: boolean
  readonly attachExisting?: boolean
  readonly atomicEntryUpdate?: boolean
}

/** Non-secret host status extensions; the shared VaultStatus remains unchanged. */
export interface VaultHostStatus extends VaultStatus {
  readonly backend?: { database: string; vaultId: string; keyFile: string | null }
  readonly revisions?: { vault: string; policy: string; grants: string; audit: string }
  readonly state?: VaultHealthSnapshot['state']
  readonly reason?: string
  readonly redaction?: { readonly ready: boolean; readonly reason: string }
  readonly mode?: 'daemon' | 'legacy-worker'
  readonly capabilities?: VaultCapabilities
}

/** Setup input supporting both legacy fixed-backend and daemon create/attach flows. */
export interface ClientSetupInput {
  requestId: string
  expectedRevision?: string
  path?: string
  database?: string
  vaultId?: string
  masterPassword: string
  keyFile?: string | null
  create: boolean
}

/** Audit query supporting optional daemon-side filter and pagination parameters. */
export type ClientAuditQuery = AuditQuery & {
  offset?: number
  eventType?: string
  outcome?: 'success' | 'failure'
  category?: string
}

/** Health classification with read compatibility for an older Host. */
export function vaultState(status: VaultHostStatus | undefined): VaultHealthSnapshot['state'] | undefined {
  if (!status) return undefined
  if (status.state) return status.state
  if (!status.configured) return 'notConfigured'
  switch (status.status) {
    case 'MASTER_NOT_CONFIGURED': return 'unbound'
    case 'READY': return 'ready'
    case 'VAULT_LOCKED': case 'KEYRING_LOCKED': case 'INVALID_MASTER': return 'locked'
    case 'EXTERNAL_EDIT_ACTIVE': case 'MAPPING_CONFLICT': case 'RECOVERY_REQUIRED': case 'NOT_READY': return 'recovering'
    default: return 'error'
  }
}

/** Client-side user RPC facade used by the panel and cards. */
export class VaultClient {
  private constructor(
    readonly mode: 'rpc' | 'demo',
    private readonly transport: VaultTransport,
    private initialHealth?: VaultHostStatus,
  ) {}

  /**
   * Connect to real host RPC, or explicitly select the labeled development fixture.
   * @param connection - client connection service.
   * @param options - explicit demo selection, time budgets and owner cancellation.
   * @returns the connected client.
   */
  static async connect(connection: ConnectionLike | undefined, options: VaultTransportOptions & { developmentDemo?: boolean; observedHealth?: VaultHostStatus } = {}): Promise<VaultClient> {
    if (options.developmentDemo === true) return new VaultClient('demo', new DemoBackend())
    const transport = createConnectionTransport(connection, options)
    // Only cache a health frame we actually fetched during connect; an observed
    // hostState frame is already owned by the caller and must not linger as stale state.
    const initialHealth = options.observedHealth === undefined ? await transport.call('status', {}) as VaultHostStatus : undefined
    return new VaultClient('rpc', transport, initialHealth)
  }

  /** Connect Session actions without loading Settings health or entries. */
  static forSession(connection: ConnectionLike | undefined): VaultClient {
    return new VaultClient('rpc', createConnectionTransport(connection))
  }

  private call<T>(method: string, input: unknown, signal?: AbortSignal): Promise<T> {
    this.initialHealth = undefined
    return this.transport.call(method, input, signal) as Promise<T>
  }

  /** Send a value directly to the Host and receive its opaque chat handle. */
  stageSecret(input: StageSecretInput, signal?: AbortSignal): Promise<StagedSecret> {
    return this.call('secrets.stage', input, signal)
  }

  /** Save public metadata for a staged value or existing entry. */
  upsertEntryMeta(input: UpsertEntryMetaInput): Promise<UpsertedEntryMeta> {
    return this.call('entries.upsertMeta', input)
  }

  /** Read the pending credential prompt when Host state is unavailable. */
  readPrompt(sessionId: string, signal?: AbortSignal): Promise<SecretPromptState> {
    return this.call('prompts.read', { sessionId }, signal)
  }

  /** Submit a credential without placing its value in the chat draft. */
  submitPrompt(input: PromptSubmitInput): Promise<SecretPromptResult> {
    return this.call('prompts.submit', input)
  }

  /** Dismiss a pending credential request. */
  cancelPrompt(promptId: string): Promise<{ status: 'cancelled' }> {
    return this.call('prompts.cancel', { promptId })
  }

  /** Discard any cached connection-time health frame so subsequent reads query live status. */
  clearInitialHealth(): void {
    this.initialHealth = undefined
  }

  /** Submit a decision for an inline-once card. */
  decideInline(input: InlineCardDecision): Promise<GrantCardDecisionResult> {
    return this.call('grants.decide', input)
  }

  /** Reuse the health read performed at connection establishment once. */
  readInitialHealth(): Promise<VaultHostStatus> {
    const initial = this.initialHealth
    this.initialHealth = undefined
    return initial ? Promise.resolve(initial) : this.status()
  }

  /** Current vault health. */
  status(): Promise<VaultHostStatus> {
    return this.call('status', {})
  }

  /** One page of non-secret entry metadata. */
  entries(cursor?: string): Promise<Page<UserEntryMetadata>> {
    return this.call('entries.list', cursor === undefined ? {} : { cursor }).then(pageOf<UserEntryMetadata>)
  }

  /** Current policy and its submit revision. */
  async policy(): Promise<{ policy: VaultPolicy; revision: string }> {
    const value = record(await this.call('policy.read', {}))
    return { policy: value['policy'] as VaultPolicy, revision: stringField(value, 'revision') }
  }

  /** Replace the whole policy (levels, targets, ACLs); CAS on the submit revision. */
  policyUpdate(input: Mutation & { policy: VaultPolicy }): Promise<{ revision: string; change: PolicyChange }> {
    return this.call('policy.update', input)
  }

  /** Recent policy changes. */
  policyChanges(): Promise<Page<PolicyChange>> {
    return this.call('policy.changes', {}).then(pageOf<PolicyChange>)
  }

  /** Acknowledge one policy change. */
  acknowledgeChange(input: Mutation & { changeId: string }): Promise<{ revision: string }> {
    return this.call('policy.acknowledge', input)
  }

  /** Revert one policy change. */
  revertChange(input: Mutation & { changeId: string }): Promise<{ revision: string; change: PolicyChange }> {
    return this.call('policy.revert', input)
  }

  /** Active and past grants visible to this user. */
  grants(): Promise<Page<Grant>> {
    return this.call('grants.list', {}).then(pageOf<Grant>)
  }

  /** Read one request card's authoritative record; undefined when it is gone. */
  getCard(cardRef: string): Promise<GrantRequestCard | undefined> {
    return this.call<GrantRequestCard | undefined>('cards.get', { cardRef })
  }

  /** Pending request cards with the collection revision. */
  pendingCards(): Promise<Page<GrantRequestCard>> {
    return this.call('cards.listPending', {}).then(pageOf<GrantRequestCard>)
  }

  /** Persist one approve/deny decision for a request card. */
  decide(input: GrantCardDecision): Promise<GrantCardDecisionResult> {
    return this.call(GRANT_DECISION_RPC, input)
  }

  /** Revoke one grant. */
  revokeGrant(input: Mutation & { grantId: string }): Promise<Grant> {
    return this.call('grants.revoke', input)
  }

  /** Audit and denial records. */
  audit(query: ClientAuditQuery): Promise<Page<AuditEvent>> {
    return this.call('audit.query', query).then(pageOf<AuditEvent>)
  }

  /** Acknowledge denial rows. */
  acknowledgeEvents(input: Mutation & { eventIds: string[] }): Promise<{ revision: string }> {
    return this.call('audit.acknowledge', input)
  }

  /** Reveal one field: only the direct user response carries the value. */
  reveal(ref: VaultRef): Promise<{ ref: VaultRef; value: string; concealAfterMs: number }> {
    return this.call('fields.reveal', { ref })
  }

  /** Copy one field: like reveal, the value is only in the direct response. */
  copy(ref: VaultRef): Promise<{ ref: VaultRef; value: string; concealAfterMs: number }> {
    return this.call('fields.copy', { ref })
  }

  /** Rebind the keyring after an external master-password change (secret RPC). */
  rebindMaster(input: Mutation & { masterPassword: string }): Promise<VaultHostStatus> {
    return this.call('rebindMaster', input)
  }

  /** Pause or resume managed writes around KeePassXC editing. */
  externalEdit(action: 'begin' | 'end', input: Mutation): Promise<VaultHostStatus> {
    return this.call(`externalEdit.${action}`, input)
  }

  /** Lock the vault. */
  lock(input: Mutation): Promise<VaultHostStatus> {
    return this.call('lock', input)
  }

  /** Unlock with the master password posted once; it is never retained. */
  unlock(input: UnlockInput): Promise<VaultHostStatus> {
    return this.call('unlock', input)
  }

  /** First-time setup or attach to an existing database. */
  setup(input: SetupInput | ClientSetupInput): Promise<VaultHostStatus> {
    return this.call('setup', input)
  }

  /** Retrieve the exact edited row without consulting a list page. */
  getEntry(entryId: string): Promise<UserEntryMetadata> {
    return this.call('entries.get', { entryId })
  }

  /** Submit a new typed entry directly to the authenticated private form endpoint. */
  createTypedEntry(input: TypedCreate): Promise<TypedEntry> {
    return this.call('entries.create', input)
  }

  /** Submit all typed metadata and value changes under the revision loaded by the form. */
  updateTypedEntry(input: TypedUpdate): Promise<TypedEntry> {
    return this.call('entries.update', input)
  }

  /** Request the daemon's complete non-secret metadata in the mutation response. */
  saveTypedEntryWithMetadata(input: TypedCreate | TypedUpdate): Promise<UserEntryMetadata | TypedEntry> {
    return this.call('entryId' in input ? 'entries.update' : 'entries.create', { ...input, returnMetadata: true })
  }

  /** Explicit opt-in edit; submit the fresh master password only in the same-origin form request. */
  updatePrivateOrigin(input: PrivateOriginUpdate): Promise<TypedEntry> {
    return this.call(PRIVATE_ORIGIN_UPDATE_METHOD, input)
  }

  /** Delete one entry under its revision (VLT-104 CAS); returns the collection revision. */
  deleteEntry(input: { entryId: string; requestId: string; expectedRevision: string }): Promise<{ entryId: string; deleted: true; revision: string }> {
    return this.call('entries.delete', input)
  }

  /** Create one entry; values go only in this request body. */
  createEntry(input: EntryCreateInput): Promise<UserEntryMetadata> {
    return this.call('entries.create', input)
  }

  /** Update one entry; the patch values go only in this request body. */
  updateEntry(input: EntryUpdateInput): Promise<UserEntryMetadata> {
    return this.call('entries.update', input)
  }
}

/** Demo entry ids, fixed so refs stay stable across reloads. */
export const DEMO_IDS = {
  root: 'a1111111-1111-4111-8111-111111111111',
  sudo: 'a2222222-2222-4222-8222-222222222222',
  bank: 'a3333333-3333-4333-8333-333333333333',
  deepseek: 'a4444444-4444-4444-8444-444444444444',
  cloudflare: 'a5555555-5555-4555-8555-555555555555',
  cpa: 'a6666666-6666-4666-8666-666666666666',
  bilibili: 'a7777777-7777-4777-8777-777777777777',
  missing: 'a8888888-8888-4888-8888-888888888888',
} as const

function ref(entryId: string, fieldId: string): VaultRef {
  return `vault://${entryId}/${fieldId}`
}

interface DemoState {
  status: VaultStatus
  revision: number
  entries: UserEntryMetadata[]
  grants: Grant[]
  change: PolicyChange | undefined
  audit: AuditEvent[]
  denied: AuditEvent[]
  acknowledged: Set<string>
  policyRevision: string
}

function coverage(entryId: string, alias: string, category: UserEntryMetadata['category'], audience: UserEntryMetadata['audience'], fields: UserEntryMetadata['fields'], extra: Partial<UserEntryMetadata> = {}): UserEntryMetadata {
  return {
    entryId, alias, category, audience,
    publicName: extra.publicName ?? alias,
    ...(extra.publicPurpose === undefined ? {} : { publicPurpose: extra.publicPurpose }),
    revision: extra.revision ?? '4',
    ...(extra.ownerProgram === undefined ? {} : { ownerProgram: extra.ownerProgram }),
    fields,
    ...(extra.loginStatus === undefined ? {} : { loginStatus: extra.loginStatus }),
  }
}

function createDemoState(now: Date): DemoState {
  const iso = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString()
  const tomorrow8 = (() => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0, 0)
    return date.toISOString()
  })()
  const entries: UserEntryMetadata[] = [
    coverage(DEMO_IDS.root, 'admin@example', 'account', 'ai-and-program', [
      { fieldId: 'username', ref: ref(DEMO_IDS.root, 'username'), level: 'visible', targets: [], programAccess: {} },
      { fieldId: 'password', ref: ref(DEMO_IDS.root, 'password'), level: 'self', targets: [], programAccess: {} },
    ], { publicName: 'admin@example', publicPurpose: 'Example 管理员账号' }),
    coverage(DEMO_IDS.sudo, 'operator@example', 'account', 'ai-and-program', [
      { fieldId: 'password', ref: ref(DEMO_IDS.sudo, 'password'), level: 'request', targets: [{ kind: 'local', hostId: 'example-host', use: 'sudo' }], programAccess: {} },
    ], { publicName: 'operator@example', publicPurpose: 'Example sudo 密码' }),
    coverage(DEMO_IDS.bank, 'cmb-online-banking', 'account', 'ai-and-program', [
      { fieldId: 'username', ref: ref(DEMO_IDS.bank, 'username'), level: 'visible', targets: [], programAccess: {} },
      { fieldId: 'password', ref: ref(DEMO_IDS.bank, 'password'), level: 'manual', targets: [], programAccess: {} },
    ], { publicName: '招商银行网银', publicPurpose: '个人网银' }),
    coverage(DEMO_IDS.deepseek, 'deepseek-official', 'api', 'ai-and-program', [
      { fieldId: 'base_url', ref: ref(DEMO_IDS.deepseek, 'base_url'), level: 'visible', targets: [], programAccess: { 'dsh.vsp': ['read'] } },
      { fieldId: 'api_key', ref: ref(DEMO_IDS.deepseek, 'api_key'), level: 'self', targets: [{ kind: 'network', origin: 'https://api.deepseek.example.invalid' }], programAccess: { 'dsh.vsp': ['read'] } },
      { fieldId: 'model', ref: ref(DEMO_IDS.deepseek, 'model'), level: 'visible', targets: [], programAccess: { 'dsh.vsp': ['read'] } },
    ], { publicName: 'deepseek-official', publicPurpose: 'VSP 上游渠道' }),
    coverage(DEMO_IDS.cloudflare, 'cloudflare', 'api', 'ai-and-program', [
      { fieldId: 'account_email', ref: ref(DEMO_IDS.cloudflare, 'account_email'), level: 'visible', targets: [], programAccess: {} },
      { fieldId: 'api_token', ref: ref(DEMO_IDS.cloudflare, 'api_token'), level: 'request', targets: [{ kind: 'network', origin: 'https://api.cloudflare.example.invalid' }], programAccess: {} },
    ], { publicName: 'cloudflare', publicPurpose: 'DNS 记录维护' }),
    coverage(DEMO_IDS.cpa, 'gateway-demo/account-1', 'login', 'program-only', [
      { fieldId: 'access_token', ref: ref(DEMO_IDS.cpa, 'access_token'), level: 'self', targets: [], programAccess: { 'token-refresher': ['read', 'write'] } },
      { fieldId: 'refresh_token', ref: ref(DEMO_IDS.cpa, 'refresh_token'), level: 'self', targets: [], programAccess: { 'token-refresher': ['read', 'write'] } },
    ], {
      publicName: 'gateway-demo / account-1', publicPurpose: 'Gateway 账号 1', ownerProgram: 'token-refresher',
      loginStatus: { refreshedAt: iso(-52_000), expiresAt: iso(7 * 60 * 60_000) },
    }),
    coverage(DEMO_IDS.bilibili, 'bilibili-cookie', 'login', 'program-only', [
      { fieldId: 'cookie', ref: ref(DEMO_IDS.bilibili, 'cookie'), level: 'self', targets: [], programAccess: { 'agent-reach': ['read', 'write'] } },
    ], {
      publicName: 'bilibili cookie', publicPurpose: 'agent-reach 登录态', ownerProgram: 'agent-reach',
      loginStatus: { refreshedAt: iso(-3 * 24 * 60 * 60_000), expiresAt: iso(-3 * 24 * 60 * 60_000) },
    }),
  ]
  const grants: Grant[] = [
    {
      grantId: 'grant-demo-1', requestId: 'req-demo-1', purposeId: 'nightly-maintenance', purpose: '夜间系统维护',
      rootSessionId: 'session-nightly', includeDescendants: true, refs: [ref(DEMO_IDS.sudo, 'password')],
      term: { kind: 'until', expires_at: tomorrow8 }, createdAt: iso(-60 * 60_000), revision: '3', policyRevision: '5',
      status: 'active',
    },
    {
      grantId: 'grant-demo-2', requestId: 'req-demo-2', purposeId: 'dns-update', purpose: '改一条 DNS 记录',
      rootSessionId: 'session-nightly', includeDescendants: true, refs: [ref(DEMO_IDS.cloudflare, 'api_token')],
      term: { kind: 'once' }, createdAt: iso(-30 * 60_000), revision: '3', policyRevision: '5',
      status: 'active',
    },
  ]
  const denial = (eventId: string, entryId: string | undefined, fieldIds: string[], resultCode: AuditEvent['resultCode'], time: string, sessionId: string): AuditEvent => ({
    eventId, time, kind: 'denial', actorKind: 'ai', sessionId, rootSessionId: 'session-nightly',
    ...(entryId === undefined ? {} : { entryId }), fieldIds, resultCode, acknowledged: false,
  })
  const denied: AuditEvent[] = [
    denial('denial-1', DEMO_IDS.bank, ['password'], 'MANUAL_ONLY', iso(-15 * 60 * 60_000), 'executor'),
    denial('denial-2', DEMO_IDS.cloudflare, ['api_token'], 'GRANT_SCOPE_MISMATCH', iso(-13 * 60 * 60_000), 'session-nightly'),
    denial('denial-3', DEMO_IDS.missing, ['admin_token'], 'ENTRY_NOT_FOUND', iso(-12 * 60 * 60_000), 'session-nightly'),
  ]
  const use = (eventId: string, entryId: string, fieldIds: string[], time: string, actorKind: AuditEvent['actorKind'], sessionId: string): AuditEvent => ({
    eventId, time, kind: 'use', actorKind, sessionId, rootSessionId: 'session-nightly', entryId, fieldIds,
    resultCode: 'OK', purposeId: 'nightly-maintenance', purpose: '夜间系统维护',
  })
  const audit: AuditEvent[] = [
    use('use-1', DEMO_IDS.root, ['password'], iso(-12 * 60_000), 'ai', 'executor'),
    use('use-2', DEMO_IDS.sudo, ['password'], iso(-11 * 60_000), 'ai', 'session-nightly'),
    use('use-3', DEMO_IDS.deepseek, ['api_key'], iso(-5 * 60_000), 'program', 'dsh.vsp'),
  ]
  const change: PolicyChange = {
    changeId: 'change-1', beforeRevision: '4', afterRevision: '5', time: iso(-2 * 60 * 60_000),
    source: { kind: 'host-write', sessionId: '开发密码插件' },
    changes: [{ ref: ref(DEMO_IDS.root, 'password'), before: { level: 'request', targets: [] }, after: { level: 'self', targets: [] } }],
    acknowledged: false,
  }
  return {
    status: { configured: true, available: true, ready: true, status: 'READY', revision: '9', externalEdit: false, writingPaused: false },
    revision: 9, entries, grants, change, audit, denied, acknowledged: new Set(), policyRevision: '5',
  }
}

/**
 * In-memory demo backend used only while the host route is absent.
 *
 * It serves the same user-RPC method names, never stores entry values, and
 * reveals synthetic `FAKE-` text so the panel can be laid out and reviewed.
 */
export class DemoBackend implements VaultTransport {
  private readonly state: DemoState
  private readonly now: Date

  constructor(now = new Date()) {
    this.now = now
    this.state = createDemoState(now)
  }

  /** Apply the runtime call, mirroring the real method contracts. */
  async call(method: string, input: unknown): Promise<unknown> {
    const payload = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
    switch (method) {
      case 'status': return this.state.status
      case 'cards.get': return undefined
      case 'cards.listPending': return { items: [], revision: this.state.policyRevision }
      case 'entries.list': return { items: this.state.entries, revision: String(this.state.revision) }
      case 'entries.get': { const entry = this.state.entries.find(e => e.entryId === payload.entryId); if (!entry) throw new VaultRpcError('ENTRY_NOT_FOUND'); return entry }
      case 'entries.create': return this.createEntry(payload)
      case 'entries.update': return this.updateEntry(payload)
      case 'entries.delete': return this.deleteEntry(payload)
      case 'policy.read': return { policy: this.policy(), revision: this.state.policyRevision }
      case 'policy.changes': return { items: this.state.change === undefined ? [] : [this.state.change], revision: this.state.policyRevision }
      case 'policy.acknowledge': {
        if (this.state.change !== undefined) this.state.change = { ...this.state.change, acknowledged: true }
        return { revision: this.state.policyRevision }
      }
      case 'policy.revert': {
        if (this.state.change === undefined) throw new VaultRpcError('INVALID_REQUEST')
        this.state.change = { ...this.state.change, acknowledged: true }
        return { revision: this.state.policyRevision, change: this.state.change }
      }
      case 'grants.list': return { items: this.state.grants, revision: String(this.state.revision) }
      case GRANT_DECISION_RPC: {
        const raw = payload['card']
        const card: Record<string, unknown> = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : { cardRef: String(payload['cardRef']), requestId: String(payload['requestId']), revision: String(payload['expectedCardRevision']), refs: [], purposeId: 'demo', purpose: '示例', sessionId: 'session-nightly', includeDescendants: true, requested: { kind: 'session' }, status: 'pending' }
        if (payload['expectedRevision'] !== this.state.policyRevision || payload['expectedCardRevision'] !== this.state.policyRevision) {
          return { card: { ...card, status: 'stale' }, revision: this.state.policyRevision }
        }
        const decision = payload['decision'] === 'deny' ? 'denied' : 'approved'
        const term = (payload['term'] ?? { kind: 'session' }) as GrantTerm
        const refs = Array.isArray(payload['refs']) && payload['refs'].length > 0 ? payload['refs'] : [`vault://${DEMO_IDS.sudo}/password`]
        const grant = decision === 'approved' ? this.createGrant({ ...payload, refs, term, expectedRevision: this.state.policyRevision }) : undefined
        return { card: { ...card, status: decision }, ...(grant === undefined ? {} : { grant }), revision: this.state.policyRevision }
      }
      case 'grants.revoke': return this.revokeGrant(payload)
      case 'audit.query': return this.auditQuery(payload)
      case 'audit.acknowledge': {
        for (const eventId of Array.isArray(payload['eventIds']) ? payload['eventIds'] : []) {
          if (typeof eventId === 'string') this.state.acknowledged.add(eventId)
        }
        return { revision: String(this.state.revision) }
      }
      case 'fields.reveal':
      case 'fields.copy': {
        const refValue = payload['ref']
        if (typeof refValue !== 'string') throw new VaultRpcError('INVALID_REQUEST')
        return { ref: refValue, value: `FAKE-VALUE-for-${refValue.split('/').pop() ?? 'field'}`, concealAfterMs: 10_000 }
      }
      case 'lock':
        this.state.status = { ...this.state.status, ready: false, status: 'VAULT_LOCKED' }
        return this.state.status
      case 'unlock': {
        const master = payload['masterPassword']
        if (typeof master === 'string' && (master.includes('\n') || master.includes('\r'))) throw new VaultRpcError('INVALID_MASTER')
        this.state.status = { ...this.state.status, ready: true, status: 'READY' }
        return { revision: String(this.state.revision) }
      }
      case 'setup': {
        const master = payload['masterPassword']
        if (typeof master === 'string' && (master.includes('\n') || master.includes('\r'))) throw new VaultRpcError('INVALID_MASTER')
        this.state.status = { ...this.state.status, ready: true, status: 'READY' }
        return { revision: String(this.state.revision) }
      }
      default: throw new VaultRpcError('NOT_IMPLEMENTED')
    }
  }

  private policy(): VaultPolicy {
    const entries: VaultPolicy['entries'] = {}
    for (const entry of this.state.entries) {
      const fields: VaultPolicy['entries'][string]['fields'] = {}
      for (const field of entry.fields) {
        fields[field.fieldId] = {
          level: field.level,
          targets: field.targets.flatMap<PolicyTarget>(target => {
            if (target.kind === 'network') {
              const url = new URL(target.origin)
              return [{ kind: 'network', scheme: url.protocol === 'http:' ? 'http' : 'https', host: url.hostname, port: url.port === '' ? (url.protocol === 'http:' ? 80 : 443) : Number(url.port) }]
            }
            return target.kind === 'local' && target.use === 'sudo' ? [{ kind: 'local', hostId: target.hostId, use: 'sudo' }] : []
          }),
          programAccess: field.programAccess,
        }
      }
      entries[entry.entryId] = {
        alias: entry.alias, category: entry.category as VaultPolicy['entries'][string]['category'], publicName: entry.publicName,
        ...(entry.publicPurpose === undefined ? {} : { publicPurpose: entry.publicPurpose }),
        audience: entry.audience,
        ...(entry.ownerProgram === undefined ? {} : { ownerProgram: entry.ownerProgram }),
        fields,
      }
    }
    return { schemaVersion: 1, revision: Number(this.state.policyRevision), entries }
  }

  private createEntry(payload: Record<string, unknown>): UserEntryMetadata {
    if (this.state.status.status !== 'READY') throw new VaultRpcError('VAULT_LOCKED')
    const entryId = typeof payload['entryId'] === 'string' ? payload['entryId'] : crypto.randomUUID()
    const policy = payload['policy']
    if (typeof policy !== 'object' || policy === null) throw new VaultRpcError('INVALID_REQUEST')
    const entryPolicy = policy as VaultPolicy['entries'][string]
    const fields: UserEntryMetadata['fields'] = Object.keys(entryPolicy.fields).map(fieldId => ({
      fieldId, ref: ref(entryId, fieldId), level: entryPolicy.fields[fieldId]!.level, targets: [], programAccess: entryPolicy.fields[fieldId]!.programAccess,
    }))
    const metadata = coverage(entryId, entryPolicy.alias, entryPolicy.category, entryPolicy.audience, fields, {
      publicName: entryPolicy.publicName,
      ...(entryPolicy.publicPurpose === undefined ? {} : { publicPurpose: entryPolicy.publicPurpose }),
      ...(entryPolicy.ownerProgram === undefined ? {} : { ownerProgram: entryPolicy.ownerProgram }),
      revision: '1',
    })
    this.state.entries = [...this.state.entries.filter(entry => entry.entryId !== entryId), metadata]
    return metadata
  }

  private updateEntry(payload: Record<string, unknown>): UserEntryMetadata {
    if (this.state.status.status !== 'READY') throw new VaultRpcError('VAULT_LOCKED')
    const entryId = typeof payload['entryId'] === 'string' ? payload['entryId'] : ''
    const existing = this.state.entries.find(entry => entry.entryId === entryId)
    if (existing === undefined) throw new VaultRpcError('ENTRY_NOT_FOUND')
    const patch = Array.isArray(payload['patch']) ? payload['patch'] as Array<Record<string, unknown>> : []
    let fields = [...existing.fields]
    for (const operation of patch) {
      const fieldId = typeof operation['fieldId'] === 'string' ? operation['fieldId'] : ''
      if (fieldId === '') continue
      if (operation['op'] === 'delete') fields = fields.filter(field => field.fieldId !== fieldId)
      else fields = [...fields.filter(field => field.fieldId !== fieldId), { fieldId, ref: ref(entryId, fieldId), level: 'self', targets: [], programAccess: {} }]
    }
    const metadata: UserEntryMetadata = {
      ...existing,
      ...(typeof payload['alias'] === 'string' ? { alias: payload['alias'] } : {}),
      ...(typeof payload['name'] === 'string' ? { publicName: payload['name'] } : {}),
      ...(typeof payload['description'] === 'string' ? { publicPurpose: payload['description'] } : {}),
      fields,
      revision: String(Number(existing.revision) + 1),
    }
    this.state.entries = this.state.entries.map(entry => entry.entryId === entryId ? metadata : entry)
    return metadata
  }

  private deleteEntry(payload: Record<string, unknown>): { revision: string } {
    const entryId = typeof payload['entryId'] === 'string' ? payload['entryId'] : ''
    this.state.entries = this.state.entries.filter(entry => entry.entryId !== entryId)
    return { revision: String(this.state.revision) }
  }

  private createGrant(payload: Record<string, unknown>): Grant {
    const expected = payload['expectedRevision']
    if (expected !== undefined && String(expected) !== this.state.policyRevision) throw new VaultRpcError('REVISION_CONFLICT')
    if (this.state.status.status !== 'READY') throw new VaultRpcError('VAULT_LOCKED')
    const refs = Array.isArray(payload['refs']) ? payload['refs'].filter((value): value is string => typeof value === 'string') : []
    if (refs.length === 0) throw new VaultRpcError('INVALID_REQUEST')
    const term = (payload['term'] ?? { kind: 'session' }) as GrantTerm
    const grant: Grant = {
      grantId: `grant-${crypto.randomUUID()}`,
      requestId: typeof payload['requestId'] === 'string' ? payload['requestId'] : crypto.randomUUID(),
      purposeId: typeof payload['purposeId'] === 'string' ? payload['purposeId'] : 'user-approval',
      purpose: typeof payload['purpose'] === 'string' && payload['purpose'] !== '' ? payload['purpose'] : '用户批准',
      rootSessionId: 'session-demo',
      includeDescendants: true,
      refs: refs as VaultRef[],
      term,
      createdAt: new Date().toISOString(),
      revision: String(this.state.revision),
      policyRevision: this.state.policyRevision,
      status: 'active',
    }
    this.state.grants = [...this.state.grants, grant]
    return grant
  }

  private revokeGrant(payload: Record<string, unknown>): Grant {
    const grantId = typeof payload['grantId'] === 'string' ? payload['grantId'] : ''
    const grant = this.state.grants.find(candidate => candidate.grantId === grantId)
    if (grant === undefined) throw new VaultRpcError('INVALID_REQUEST')
    const revoked: Grant = { ...grant, status: 'revoked', revokedAt: new Date().toISOString() }
    this.state.grants = this.state.grants.map(candidate => candidate.grantId === grantId ? revoked : candidate)
    return revoked
  }

  private auditQuery(payload: Record<string, unknown>): Page<AuditEvent> {
    const denialsOnly = payload['denialsOnly'] === true
    const limit = typeof payload['limit'] === 'number' ? payload['limit'] : 30
    const items = [...this.state.audit, ...this.state.denied]
      .filter(event => !denialsOnly || event.kind === 'denial')
      .map(event => this.state.acknowledged.has(event.eventId) ? { ...event, acknowledged: true } : event)
      .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
      .slice(0, limit)
    return { items, revision: String(this.state.revision) }
  }
}

/**
 * Stable id for one user mutation (idempotency key, never a secret).
 * @returns a UUID string.
 */
export function newRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}
