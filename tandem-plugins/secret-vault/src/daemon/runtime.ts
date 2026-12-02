import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { createUnavailableAiApi } from '../scaffold.ts'
import type { VaultHostStatus } from '../client/rpc.ts'
import {
  EntryIdSchema, ERROR_CODES, FieldIdSchema, VAULT_STATUS_CODES, VaultError,
  type ErrorCode, type VaultStatusCode,
} from '../contract/common.ts'
import { EntryPolicySchema, type PolicyTarget, type VaultPolicy } from '../contract/config-schema.ts'
import { PromptSubmitSchema, StageSecretSchema } from '../contract/private.ts'
import { AliasSchema, PrivateOriginUpdateSchema } from '../contract/entries.ts'
import type { UserApi, UserCaller, UserRpcMap, VaultHost } from '../contract/modules.ts'
import { AuditQuerySchema, type AuditEvent, type PolicyChange, type UserEntryMetadata } from '../contract/public.ts'
import {
  DAEMON_ONLY_USER_RPC_METHODS, PRIVATE_ORIGIN_UPDATE_METHOD, USER_RPC_METHODS, VAULT_PROMPT_KIND,
  PromptCancelSchema, PromptReadSchema, UpsertEntryMetaSchema, VaultSessionIdSchema, type Page,
} from '../contract/user.ts'
import { databasePresence } from './status.ts'
import { PassBridgeCompatClient } from './passbridge.ts'
import {
  DaemonVaultClient, sanitizeCaller, toVaultError,
  type DaemonAuditRow, type DaemonRpcCall, type DaemonStatusResult, type VaultClientLike,
} from './rpc.ts'
import { SecretPrompts } from './prompts.ts'
import { createDaemonVaultTools, isTaskOrSubagentSession, VAULT_TOOL_NAMES } from './tools.ts'

export const DAEMON_PROMPT_GUIDANCE =
  '凭据缺失或失效时，调用 `vault_request_secret` 请用户在保密卡片中填写，勿在聊天中索取明文。收到 `{{vault-input:sec_...}}` 后用 `vault_save_metadata` 补全元数据。`savedToVault: false` 表示仅供本次使用，无需重试保存。'

export interface DaemonVaultConfig {
  mode?: 'daemon'
  /** Auto uses PassBridge. Select hypo-vault explicitly for a legacy daemon. */
  protocol?: 'auto' | 'passbridge' | 'hypo-vault'
  socketPath?: string
  timeoutMs?: number
  /** Light status/revision poll interval while Settings/panel subscribes to hostState (default 4000ms). */
  healthPollMs?: number
  /** Tolerated legacy profile configuration; used only as UI setup backend fallback when daemon has none yet. */
  vault?: {
    backend?: { database?: string; vaultId?: string; keyFile?: string | null }
    [key: string]: unknown
  }
  secretTool?: string
  libraryPath?: string
  sudoExecutable?: string
  /** Optional custom RPC dispatcher for unit tests. */
  rpcCall?: DaemonRpcCall
}

const DEFAULT_HEALTH_POLL_MS = 4_000

const DaemonAuditQuerySchema = AuditQuerySchema.extend({
  offset: z.number().int().min(0).optional(),
  eventType: z.string().min(1).max(80).optional(),
  outcome: z.enum(['success', 'failure']).optional(),
  category: z.string().min(1).max(64).optional(),
  caller: z.string().min(1).max(64).optional(),
}).strict()

interface VaultHealthRegistry {
  register(adapter: {
    kind: string
    sessionAuthority?(scope: string): readonly string[]
    authorize(scope: string, signal?: AbortSignal): boolean | Promise<boolean>
    read(scope: string, signal?: AbortSignal): Promise<{ state: unknown }>
    observe(scope: string, invalidate: () => void): () => void
  }): () => void
}

interface ConnectionService {
  browserPeer?: object
  fetch: {
    register(route: {
      path: string
      methods: readonly ['POST']
      requestBody: 'buffered'
      fetch(request: Request, peer: object): Promise<Response>
    }): () => void | Promise<void>
  }
}

function normalizeStatusCode(raw: string | undefined): VaultStatusCode {
  if (raw && (VAULT_STATUS_CODES as readonly string[]).includes(raw)) return raw as VaultStatusCode
  return 'VAULT_UNAVAILABLE'
}

export async function projectDaemonStatus(
  raw: DaemonStatusResult,
  fallbackBackend?: { database?: string; vaultId?: string; keyFile?: string | null },
): Promise<VaultHostStatus> {
  const code = normalizeStatusCode(raw.status)
  const dbPath = raw.database ?? fallbackBackend?.database
  const vaultId = raw.vaultId ?? fallbackBackend?.vaultId
  const keyFile = raw.keyFile !== undefined ? raw.keyFile : (fallbackBackend?.keyFile ?? null)

  const daemonConfigured = Boolean(raw.configured)
  let configured = daemonConfigured
  if (daemonConfigured && code === 'MASTER_NOT_CONFIGURED' && dbPath) {
    const presence = await databasePresence(dbPath)
    configured = presence === 'present'
  }

  let state: NonNullable<VaultHostStatus['state']>
  let reason: string
  if (!configured) {
    state = 'notConfigured'
    reason = 'MASTER_NOT_CONFIGURED'
  } else if (code === 'KEYRING_UNAVAILABLE' || code === 'MASTER_NOT_CONFIGURED') {
    state = 'unbound'
    reason = code
  } else if (code === 'VAULT_LOCKED' || code === 'KEYRING_LOCKED' || code === 'INVALID_MASTER') {
    state = 'locked'
    reason = code
  } else if (code === 'RECOVERY_REQUIRED' || code === 'MAPPING_CONFLICT' || code === 'EXTERNAL_EDIT_ACTIVE') {
    state = 'recovering'
    reason = code === 'EXTERNAL_EDIT_ACTIVE' ? 'EXTERNAL_EDIT_ACTIVE' : 'RECOVERY_REQUIRED'
  } else if (code === 'READY' && raw.ready) {
    state = 'ready'
    reason = 'READY'
  } else {
    state = 'error'
    reason = code
  }

  const revision = typeof raw.revision === 'string' && raw.revision.length > 0 ? raw.revision : '0'
  return {
    configured,
    available: Boolean(raw.available) && state === 'ready',
    ready: state === 'ready',
    status: code,
    revision,
    externalEdit: Boolean(raw.externalEdit),
    writingPaused: state !== 'ready' || Boolean(raw.writingPaused),
    state,
    reason,
    redaction: { ready: true, reason: 'READY' },
    mode: 'daemon',
    capabilities: {
      externalEdit: false,
      customDatabasePath: !daemonConfigured,
      attachExisting: !daemonConfigured,
      atomicEntryUpdate: raw.atomicEntryUpdate ?? true,
    },
    ...(dbPath && vaultId ? { backend: { database: dbPath, vaultId, keyFile } } : {}),
    revisions: { vault: revision, policy: revision, grants: revision, audit: revision },
  }
}

function unavailableDaemonStatus(
  fallbackBackend?: { database?: string; vaultId?: string; keyFile?: string | null },
  atomicEntryUpdate = true,
): VaultHostStatus {
  const dbPath = fallbackBackend?.database
  const vaultId = fallbackBackend?.vaultId
  return {
    configured: true,
    available: false,
    ready: false,
    status: 'VAULT_UNAVAILABLE',
    revision: 'unavailable',
    externalEdit: false,
    writingPaused: true,
    state: 'error',
    reason: 'VAULT_UNAVAILABLE',
    redaction: { ready: true, reason: 'READY' },
    mode: 'daemon',
    capabilities: {
      externalEdit: false,
      customDatabasePath: false,
      attachExisting: false,
      atomicEntryUpdate,
    },
    ...(dbPath && vaultId ? { backend: { database: dbPath, vaultId, keyFile: fallbackBackend?.keyFile ?? null } } : {}),
    revisions: { vault: 'unavailable', policy: 'unavailable', grants: 'unavailable', audit: 'unavailable' },
  }
}

function synthesizePolicy(entries: readonly UserEntryMetadata[], revision: string): { policy: VaultPolicy; revision: string } {
  const mapped: VaultPolicy['entries'] = {}
  const seenAliases = new Set<string>()
  for (const entry of entries) {
    const aliasKey = entry.alias.toLowerCase()
    if (!entry.fields.length || !EntryIdSchema.safeParse(entry.entryId).success || !AliasSchema.safeParse(entry.alias).success
      || seenAliases.has(aliasKey) || Object.hasOwn(mapped, entry.entryId)) continue
    const fields: VaultPolicy['entries'][string]['fields'] = {}
    for (const field of entry.fields) {
      fields[field.fieldId] = {
        level: field.level,
        targets: field.targets.flatMap<PolicyTarget>(target => {
          if (target.kind === 'network') {
            try {
              const url = new URL(target.origin)
              const scheme = url.protocol === 'http:' ? 'http' : 'https'
              return [{ kind: 'network', scheme, host: url.hostname, port: url.port === '' ? (scheme === 'http' ? 80 : 443) : Number(url.port) }]
            } catch {
              return []
            }
          }
          return target.kind === 'local' && target.use === 'sudo' ? [{ kind: 'local', hostId: target.hostId, use: 'sudo' }] : []
        }),
        programAccess: field.programAccess ?? {},
      }
    }
    const policy = EntryPolicySchema.safeParse({
      alias: entry.alias,
      category: entry.category,
      publicName: entry.publicName,
      ...(entry.publicPurpose === undefined ? {} : { publicPurpose: entry.publicPurpose }),
      audience: entry.audience,
      ...(entry.ownerProgram === undefined ? {} : { ownerProgram: entry.ownerProgram }),
      fields,
    })
    if (!policy.success) continue
    mapped[entry.entryId] = policy.data
    seenAliases.add(aliasKey)
  }
  const numericRevision = /^\d+$/.test(revision) && Number.isSafeInteger(Number(revision)) ? Number(revision) : 1
  return {
    policy: { schemaVersion: 1, revision: numericRevision, entries: mapped },
    revision,
  }
}

function normalizeAuditEvent(row: DaemonAuditRow, index: number, acknowledged: ReadonlySet<string>): AuditEvent {
  const time = typeof row.time === 'string' ? row.time
    : typeof row.timestamp === 'string' ? row.timestamp
    : new Date().toISOString()
  const action = typeof row.action === 'string' && row.action
    ? row.action
    : typeof row.eventType === 'string' && row.eventType
      ? row.eventType
      : 'use'
  const stableLedgerId = (typeof row.id === 'number' && Number.isSafeInteger(row.id))
    || (typeof row.id === 'string' && row.id.length > 0)
    ? `ledger:${row.id}`
    : (typeof row.seq === 'number' && Number.isSafeInteger(row.seq))
      || (typeof row.seq === 'string' && row.seq.length > 0)
      ? `ledger:${row.seq}`
      : undefined
  const eventId = typeof row.eventId === 'string' && row.eventId
    ? row.eventId
    : stableLedgerId ?? `${time}:${index}:${action}`
  const rawCode = typeof row.resultCode === 'string'
    ? row.resultCode
    : row.outcome === 'failure' || row.ok === false
      ? 'EXECUTION_FAILED'
      : 'OK'
  const resultCode: AuditEvent['resultCode'] = rawCode === 'OK'
    ? 'OK'
    : (ERROR_CODES as readonly string[]).includes(rawCode)
      ? rawCode as ErrorCode
      : rawCode === 'AMBIGUOUS_ENTRY'
        ? 'ENTRY_SELECTION_REQUIRED'
        : rawCode === 'INVALID_PARAMS'
          ? 'INVALID_REQUEST'
          : 'EXECUTION_FAILED'

  const validKinds = ['grant.created', 'grant.revoked', 'grant.consumed', 'use', 'denial', 'policy.changed', 'vault.state', 'program.read', 'program.write', 'migration'] as const
  const kind: AuditEvent['kind'] = row.kind && (validKinds as readonly string[]).includes(row.kind)
    ? row.kind as AuditEvent['kind']
    : resultCode !== 'OK' || row.outcome === 'failure' || row.ok === false
      ? 'denial'
      : action === 'lock' || action === 'unlock' || action === 'setup' || action === 'rebindMaster'
        ? 'vault.state'
        : action.startsWith('entries.')
          ? 'policy.changed'
          : 'use'

  const caller = typeof row.caller === 'string' ? row.caller : undefined
  const validActors = ['user', 'ai', 'program', 'system'] as const
  const actorKind: AuditEvent['actorKind'] = row.actorKind && (validActors as readonly string[]).includes(row.actorKind)
    ? row.actorKind as AuditEvent['actorKind']
    : caller === 'dsh-ui' || caller === 'user'
      ? 'user'
      : caller?.startsWith('dsh-ai:') || caller?.startsWith('dsh-browser:') || caller?.startsWith('dsh-task:') || caller === 'mcp'
        ? 'ai'
        : 'program'

  const sessionId = typeof row.sessionId === 'string' ? row.sessionId
    : caller?.startsWith('dsh-ai:') ? caller.slice(7)
    : caller?.startsWith('dsh-browser:') ? caller.slice(12)
    : caller?.startsWith('dsh-task:') ? caller.slice(9)
    : actorKind === 'ai' && caller ? caller : undefined
  const programId = typeof row.programId === 'string' ? row.programId
    : actorKind === 'program' && caller ? caller : undefined
  const fieldIds = Array.isArray(row.fieldIds)
    ? row.fieldIds.filter((field): field is string => FieldIdSchema.safeParse(field).success)
    : row.field !== undefined && FieldIdSchema.safeParse(row.field).success ? [row.field] : []

  return {
    eventId,
    time,
    kind,
    actorKind,
    ...(sessionId ? { sessionId, rootSessionId: row.rootSessionId ?? sessionId } : {}),
    ...(programId ? { programId } : {}),
    ...(typeof row.entryId === 'string' && row.entryId ? { entryId: row.entryId } : {}),
    fieldIds,
    ...(typeof row.purpose === 'string' ? { purpose: row.purpose } : action ? { purpose: action } : {}),
    resultCode,
    ...(row.acknowledged === true || acknowledged.has(eventId) ? { acknowledged: true } : {}),
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createVaultClient(config: DaemonVaultConfig): VaultClientLike {
  const { socketPath, timeoutMs, rpcCall } = config
  const options = { socketPath, timeoutMs }
  if (config.protocol === 'hypo-vault' || rpcCall) return new DaemonVaultClient({ ...options, rpcCall })
  return new PassBridgeCompatClient(options)
}

/**
 * Mount Vault settings, model tools and browser macro resolution over the selected daemon protocol.
 * @param ctx Plugin scope that owns the Vault runtime.
 * @param config Selects the daemon protocol and socket. Defaults to automatic selection.
 */
export async function mountDaemonVault(ctx: Context, config: DaemonVaultConfig = {}): Promise<void> {
  const client = createVaultClient(config)
  const prompts = new SecretPrompts(client)
  const passbridge = client instanceof PassBridgeCompatClient
  const fallbackBackend = passbridge ? undefined : config.vault?.backend
  const healthPollMs = config.healthPollMs ?? DEFAULT_HEALTH_POLL_MS
  const acknowledgedEvents = new Set<string>()
  const healthListeners = new Set<() => void>()
  let shuttingDown = false
  let healthTimer: ReturnType<typeof setTimeout> | undefined
  let lastKnownRevision: string | undefined
  let revisionRead: Promise<string> | undefined
  let lastHealthSignature: string | undefined
  let pollInFlight = false
  const healthSignature = (status: VaultHostStatus): string =>
    `${status.revision}|${status.state ?? ''}|${status.reason ?? ''}|${status.status}|${status.configured}|${status.available}|${status.ready}`
  const publishHealth = () => {
    for (const listener of [...healthListeners]) listener()
  }
  const stopHealthPoll = () => {
    if (healthTimer !== undefined) {
      clearTimeout(healthTimer)
      healthTimer = undefined
    }
  }
  const scheduleHealthPoll = () => {
    stopHealthPoll()
    if (shuttingDown || healthListeners.size === 0 || healthPollMs <= 0) return
    healthTimer = setTimeout(() => {
      healthTimer = undefined
      if (shuttingDown || healthListeners.size === 0) return
      if (pollInFlight) {
        scheduleHealthPoll()
        return
      }
      pollInFlight = true
      void readHostStatus()
        .then(status => {
          if (shuttingDown || healthListeners.size === 0) return
          const sig = healthSignature(status)
          if (lastHealthSignature !== undefined && sig !== lastHealthSignature) {
            lastHealthSignature = sig
            publishHealth()
          } else if (lastHealthSignature === undefined) {
            lastHealthSignature = sig
          }
        })
        .catch(() => {})
        .finally(() => {
          pollInFlight = false
          scheduleHealthPoll()
        })
    }, healthPollMs)
    healthTimer.unref()
  }

  const users = new WeakSet<object>()
  const issueUser = (signal: AbortSignal, session?: Session): UserCaller => {
    const caller = { signal, ...(session ? { session } : {}) } as UserCaller
    users.add(caller)
    return caller
  }
  const verifyUser = (caller: UserCaller): boolean => users.has(caller) && !caller.signal.aborted

  const isReadonlyAgent = (agent: Agent): boolean => {
    if (agent.session.header.agentPreset === 'subagent-readonly') return true
    const sandbox = ctx.get('sandboxPolicy') as { resolve?(input: { session: Session }): { mode?: string } } | undefined
    if (sandbox?.resolve?.({ session: agent.session })?.mode === 'read-only') return true
    return false
  }

  type SessionQueryLike = {
    observeSession(id: SessionId, options: { signal: AbortSignal }): Promise<{ header: Session['header']; [Symbol.dispose](): void }>
  }

  const authorizedPromptScope = (scope: string, signal?: AbortSignal): boolean | Promise<boolean> => {
    if (shuttingDown || !VaultSessionIdSchema.safeParse(scope).success) return false
    const id = SessionId(scope)
    const workspaces = ctx.get('workspaceRegistry') as { archivedSessionIds: readonly SessionId[] } | undefined
    if (workspaces?.archivedSessionIds.includes(id)) return false
    if (prompts.read(scope).prompt !== null) return true
    const live = ctx.get('sessions')?.get(id)
    if (live !== undefined) return !isTaskOrSubagentSession(live.header)
    const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
    if (query?.observeSession) {
      return (async () => {
        try {
          using observation = await query.observeSession(id, { signal: signal ?? new AbortController().signal })
          return !isTaskOrSubagentSession(observation.header)
        } catch (_notPersisted) {
          return false
        }
      })()
    }
    return false
  }

  async function walkToRootHeader(initial: Session['header'], signal: AbortSignal, strict: boolean): Promise<SessionId | undefined> {
    const seen = new Set<SessionId>([initial.id])
    let header = initial
    while (header.origin === 'subagent' && header.parentSession !== undefined) {
      const parent = header.parentSession
      if (seen.has(parent)) {
        if (strict) throw new VaultError('INVALID_REQUEST')
        return undefined
      }
      if (signal.aborted) {
        if (strict) throw new VaultError('OPERATION_CANCELLED')
        return undefined
      }
      seen.add(parent)
      const live = ctx.get('sessions')?.get(parent)
      if (live) header = live.header
      else {
        const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
        if (!query?.observeSession) {
          if (strict) throw new VaultError('VAULT_UNAVAILABLE')
          return undefined
        }
        try {
          using observation = await query.observeSession(parent, { signal })
          header = observation.header
        } catch (_parentUnavailable) {
          if (strict) throw new VaultError('VAULT_UNAVAILABLE')
          return undefined
        }
      }
    }
    if (header.origin === 'subagent') {
      if (strict) throw new VaultError('VAULT_UNAVAILABLE')
      return undefined
    }
    return header.id
  }

  async function resolveStagingSessionId(raw: string, persist: boolean, signal: AbortSignal): Promise<string> {
    const id = SessionId(raw)
    const live = ctx.get('sessions')?.get(id)
    if (live) {
      const resolved = await walkToRootHeader(live.header, signal, !persist)
      if (resolved) return resolved
      if (persist) return raw
      throw new VaultError('VAULT_UNAVAILABLE')
    }
    const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
    if (query?.observeSession) {
      let header: Session['header'] | undefined
      try {
        using observation = await query.observeSession(id, { signal })
        header = observation.header
      } catch (_coldLookupFailed) {
        if (persist) return raw
        throw new VaultError('VAULT_UNAVAILABLE')
      }
      const resolved = await walkToRootHeader(header, signal, !persist)
      if (resolved) return resolved
    }
    if (persist) return raw
    throw new VaultError('VAULT_UNAVAILABLE')
  }

  async function rootSessionId(session: Session, signal: AbortSignal): Promise<SessionId> {
    const resolved = await walkToRootHeader(session.header, signal, true)
    if (!resolved) throw new VaultError('VAULT_UNAVAILABLE')
    return resolved
  }

  async function resolveCallerSessionId(caller: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (!caller) return undefined
    const match = /^dsh-(?:ai|browser|task):(.+)$/.exec(caller)
    if (!match) return undefined
    const raw = match[1]!.trim()
    if (!VaultSessionIdSchema.safeParse(raw).success) return undefined
    const id = SessionId(raw)
    const sig = signal ?? new AbortController().signal
    const live = ctx.get('sessions')?.get(id)
    if (live) return await walkToRootHeader(live.header, sig, false)
    const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
    if (query?.observeSession) {
      try {
        using observation = await query.observeSession(id, { signal: sig })
        return await walkToRootHeader(observation.header, sig, false)
      } catch (_unknownSession) {
        return undefined
      }
    }
    return undefined
  }

  async function rememberStatus(raw: DaemonStatusResult): Promise<VaultHostStatus> {
    const status = await projectDaemonStatus(raw, fallbackBackend)
    lastKnownRevision = status.revision
    return status
  }

  async function readHostStatus(signal?: AbortSignal): Promise<VaultHostStatus> {
    try { return await rememberStatus(await client.status(signal)) }
    catch (_unavailable) { return unavailableDaemonStatus(fallbackBackend, !passbridge) }
  }

  function cachedRevision(): string | Promise<string> {
    return lastKnownRevision ?? (revisionRead ??= readHostStatus()
      .then(status => status.revision).finally(() => { revisionRead = undefined }))
  }

  async function listAllEntries(signal?: AbortSignal): Promise<Page<UserEntryMetadata>> {
    const items: UserEntryMetadata[] = []
    let cursor: string | undefined
    let revision = '0'
    do {
      const page = await client.entriesList({ ...(cursor ? { cursor } : {}), limit: 100 }, signal)
      revision = page.revision
      items.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    return { items, revision }
  }

  async function queryAudit(raw: unknown, signal?: AbortSignal): Promise<Page<AuditEvent>> {
    const parsedQuery = DaemonAuditQuerySchema.safeParse(raw ?? {})
    if (!parsedQuery.success) throw new VaultError('INVALID_REQUEST')
    const query = parsedQuery.data
    const derivedOutcome: 'success' | 'failure' | undefined = query.outcome
      ?? (query.denialsOnly ? 'failure'
        : query.resultCode === 'OK' ? 'success'
          : query.resultCode !== undefined ? 'failure' : undefined)
    const offset = query.offset ?? (query.cursor !== undefined && /^\d+$/.test(query.cursor) ? Number(query.cursor) : undefined)
    const hasClientOnlyFilter = Boolean(
      query.actorKind !== undefined
      || query.programId !== undefined
      || query.sessionId !== undefined
      || query.from !== undefined
      || query.to !== undefined
      || (query.resultCode !== undefined && query.resultCode !== 'OK'),
    )
    const fetchLimit = hasClientOnlyFilter ? Math.min(1000, Math.max(query.limit * 4, 100)) : query.limit
    const daemonAudit = await client.auditQuery({
      limit: fetchLimit,
      ...(offset !== undefined ? { offset } : {}),
      ...(query.eventType !== undefined ? { eventType: query.eventType } : {}),
      ...(derivedOutcome !== undefined ? { outcome: derivedOutcome } : {}),
      ...(query.category !== undefined ? { category: query.category } : {}),
      ...(query.entryId !== undefined ? { entryId: query.entryId } : {}),
      ...(query.caller !== undefined ? { caller: query.caller } : {}),
    }, signal)
    const items = (daemonAudit.items ?? [])
      .map((row, idx) => ({ row, event: normalizeAuditEvent(row, idx, acknowledgedEvents) }))
      .filter(({ row, event }) => {
        if (query.denialsOnly && event.kind !== 'denial') return false
        if (query.outcome === 'success' && event.resultCode !== 'OK') return false
        if (query.outcome === 'failure' && event.resultCode === 'OK') return false
        if (query.eventType !== undefined) {
          const rowType = typeof row.eventType === 'string' ? row.eventType : typeof row.action === 'string' ? row.action : event.purpose
          if (rowType !== query.eventType) return false
        }
        if (query.category !== undefined && typeof row.category === 'string' && row.category !== query.category) return false
        if (query.entryId && event.entryId !== query.entryId) return false
        if (query.actorKind && event.actorKind !== query.actorKind) return false
        if (query.programId && event.programId !== query.programId) return false
        if (query.resultCode && event.resultCode !== query.resultCode) return false
        if (query.sessionId && event.sessionId !== query.sessionId && event.rootSessionId !== query.sessionId) return false
        if (query.from && Date.parse(event.time) < Date.parse(query.from)) return false
        if (query.to && Date.parse(event.time) > Date.parse(query.to)) return false
        return true
      })
      .map(({ event }) => event)
      .slice(0, query.limit)
    return { items, revision: daemonAudit.revision ?? '0' }
  }

  async function dispatchUserRpc(method: keyof UserRpcMap, raw: unknown, caller: UserCaller): Promise<unknown> {
    if (!verifyUser(caller)) throw new VaultError('USER_CHANNEL_REQUIRED')
    const payload = isObjectRecord(raw) ? raw : {}
    try {
      switch (method) {
        case 'status':
          return await readHostStatus(caller.signal)
        case 'entries.list': {
          const cursor = typeof payload.cursor === 'string' ? payload.cursor : undefined
          const limit = typeof payload.limit === 'number' ? payload.limit : undefined
          return await client.entriesList({ ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) }, caller.signal)
        }
        case 'entries.get': {
          if (typeof payload.entryId !== 'string' || !payload.entryId) throw new VaultError('INVALID_REQUEST')
          return await client.entriesGet({ entryId: payload.entryId }, caller.signal)
        }
        case 'entries.create':
        case 'entries.update': {
          if (Object.hasOwn(payload, 'allowPrivateOrigin')) throw new VaultError('USER_CHANNEL_REQUIRED')
          const { returnMetadata, ...input } = payload
          const saved = method === 'entries.create'
            ? await client.entriesCreate(input, caller.signal)
            : await client.entriesUpdate(input, caller.signal)
          return returnMetadata !== true && 'kind' in input && saved.typed ? saved.typed : saved
        }
        case 'secrets.stage': {
          const parsed = StageSecretSchema.safeParse(payload)
          delete payload.value
          if (!parsed.success) throw new VaultError('INVALID_REQUEST')
          try {
            const sessionId = await resolveStagingSessionId(parsed.data.sessionId, parsed.data.persist, caller.signal)
            const staged = await client.secretsStage({
              ...parsed.data,
              sessionId,
            }, caller.signal)
            if (staged.persisted !== parsed.data.persist) throw new VaultError('EXECUTION_RESULT_UNKNOWN')
            return staged
          } finally { parsed.data.value = '' }
        }
        case 'entries.upsertMeta': {
          const parsed = UpsertEntryMetaSchema.safeParse(payload)
          if (!parsed.success) throw new VaultError('INVALID_REQUEST')
          return await client.entriesUpsertMeta(parsed.data, caller.signal)
        }
        case 'prompts.read': {
          const parsed = PromptReadSchema.safeParse(payload)
          if (!parsed.success) throw new VaultError('INVALID_REQUEST')
          if (!(await authorizedPromptScope(parsed.data.sessionId, caller.signal))) return { prompt: null }
          return prompts.read(parsed.data.sessionId)
        }
        case 'prompts.submit': {
          const parsed = PromptSubmitSchema.safeParse(payload)
          delete payload.secretValue
          if (!parsed.success) throw new VaultError('INVALID_REQUEST')
          return await prompts.submit(parsed.data, caller.signal, authorizedPromptScope)
        }
        case 'prompts.cancel': {
          const parsed = PromptCancelSchema.safeParse(payload)
          if (!parsed.success) throw new VaultError('INVALID_REQUEST')
          return await prompts.cancel(parsed.data.promptId, authorizedPromptScope, caller.signal)
        }
        case 'entries.delete': {
          if (typeof payload.entryId !== 'string' || !payload.entryId) throw new VaultError('INVALID_REQUEST')
          return await client.entriesDelete({
            entryId: payload.entryId,
            ...(typeof payload.requestId === 'string' ? { requestId: payload.requestId } : {}),
            ...(typeof payload.expectedRevision === 'string' ? { expectedRevision: payload.expectedRevision } : {}),
          }, caller.signal)
        }
        case 'fields.reveal': {
          if (typeof payload.ref !== 'string' || !payload.ref) throw new VaultError('INVALID_REQUEST')
          return await client.fieldsReveal({ ref: payload.ref }, caller.signal)
        }
        case 'fields.copy': {
          if (typeof payload.ref !== 'string' || !payload.ref) throw new VaultError('INVALID_REQUEST')
          return await client.fieldsCopy({ ref: payload.ref }, caller.signal)
        }
        case 'lock':
          return await rememberStatus(await client.lock(payload, caller.signal))
        case 'unlock':
          return await rememberStatus(await client.unlock(payload, caller.signal))
        case 'setup': {
          const path = typeof payload.path === 'string' && payload.path.trim()
            ? payload.path.trim()
            : typeof payload.database === 'string' && payload.database.trim()
              ? payload.database.trim()
              : undefined
          const create = payload.create === true
          const vaultId = typeof payload.vaultId === 'string' && payload.vaultId.trim() ? payload.vaultId.trim() : undefined
          const keyFile = payload.keyFile === null
            ? null
            : typeof payload.keyFile === 'string' && payload.keyFile.trim()
              ? payload.keyFile.trim()
              : undefined
          const expectedRevision = typeof payload.expectedRevision === 'string' && payload.expectedRevision
            && !(create === false && payload.expectedRevision === 'uninitialized')
            ? payload.expectedRevision
            : undefined
          const setupParams: Record<string, unknown> = {
            ...(path !== undefined ? { path } : {}),
            ...(vaultId !== undefined ? { vaultId } : {}),
            ...(keyFile !== undefined ? { keyFile } : {}),
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            masterPassword: payload.masterPassword,
            create,
          }
          return await rememberStatus(await client.setup(setupParams, caller.signal))
        }
        case 'rebindMaster':
          return await rememberStatus(await client.rebindMaster(payload, caller.signal))
        case 'externalEdit.begin':
        case 'externalEdit.end':
          throw new VaultError('NOT_IMPLEMENTED')
        case 'audit.query':
          return await queryAudit(raw, caller.signal)
        case 'audit.acknowledge': {
          if (Array.isArray(payload.eventIds)) {
            for (const id of payload.eventIds) if (typeof id === 'string') acknowledgedEvents.add(id)
          }
          return { revision: (await readHostStatus(caller.signal)).revision }
        }
        case 'audit.export': {
          const page = await queryAudit({ ...(isObjectRecord(raw) ? raw : {}), limit: 100 }, caller.signal)
          return { jsonl: page.items.map(item => JSON.stringify(item)).join('\n') }
        }
        case 'audit.prune':
          return { revision: await cachedRevision(), deleted: 0 }
        case 'grants.list':
        case 'cards.listPending':
          return { items: [], revision: await cachedRevision() }
        case 'cards.get':
          return undefined
        case 'policy.changes':
          return { items: [], revision: await cachedRevision() }
        case 'policy.read': {
          const status = await readHostStatus(caller.signal)
          if (!status.available) return { policy: { schemaVersion: 1, revision: 0, entries: {} }, revision: status.revision }
          const entriesPage = await listAllEntries(caller.signal)
          return synthesizePolicy(entriesPage.items, entriesPage.revision)
        }
        case 'policy.update': {
          if (!isObjectRecord(payload.policy) || !isObjectRecord(payload.policy.entries)) throw new VaultError('INVALID_REQUEST')
          const requested = payload.policy.entries
          const entriesPage = await listAllEntries(caller.signal)
          if (typeof payload.expectedRevision === 'string' && payload.expectedRevision !== entriesPage.revision) {
            throw new VaultError('REVISION_CONFLICT')
          }
          const current = Object.entries(synthesizePolicy(entriesPage.items, entriesPage.revision).policy.entries)
          if (Object.keys(requested).length !== current.length) throw new VaultError('NOT_IMPLEMENTED')
          const updates: Array<{ entryId: string; revision: string; changes: Record<string, string> }> = []
          const revisions = new Map(entriesPage.items.map(entry => [entry.entryId, entry.revision]))
          for (const [entryId, existing] of current) {
            const nextEntry = requested[entryId]
            if (!Object.hasOwn(requested, entryId) || !isObjectRecord(nextEntry)) throw new VaultError('NOT_IMPLEMENTED')
            const { alias, publicName, publicPurpose, ...restrictions } = nextEntry
            const { alias: oldAlias, publicName: oldName, publicPurpose: oldPurpose, ...currentRestrictions } = existing
            if (!isDeepStrictEqual(restrictions, currentRestrictions)) throw new VaultError('NOT_IMPLEMENTED')
            if (typeof alias !== 'string' || !AliasSchema.safeParse(alias).success
              || (publicName !== undefined && typeof publicName !== 'string')
              || (publicPurpose !== undefined && typeof publicPurpose !== 'string')) throw new VaultError('INVALID_REQUEST')
            const changes = {
              ...(alias !== oldAlias ? { alias } : {}),
              ...(publicName !== undefined && publicName !== oldName ? { name: publicName } : {}),
              ...((publicPurpose ?? '') !== (oldPurpose ?? '') ? { description: publicPurpose ?? '' } : {}),
            }
            if (Object.keys(changes).length) updates.push({ entryId, changes, revision: revisions.get(entryId)! })
          }
          let nextRevision = entriesPage.revision
          for (const { entryId, changes, revision } of updates) {
            const updated = await client.entriesUpdate({
              entryId, expectedRevision: passbridge ? nextRevision : revision, ...changes,
            }, caller.signal)
            nextRevision = updated.revision
          }
          const change: PolicyChange = {
            changeId: randomUUID(),
            beforeRevision: entriesPage.revision,
            afterRevision: nextRevision,
            time: new Date().toISOString(),
            source: { kind: 'host-write' },
            changes: [],
            acknowledged: true,
          }
          return { revision: nextRevision, change }
        }
        case 'policy.acknowledge':
          return { revision: await cachedRevision() }
        case 'policy.revert': {
          const rev = (await readHostStatus(caller.signal)).revision
          return {
            revision: rev,
            change: {
              changeId: randomUUID(),
              beforeRevision: rev,
              afterRevision: rev,
              time: new Date().toISOString(),
              source: { kind: 'host-write' },
              changes: [],
              acknowledged: true,
            } satisfies PolicyChange,
          }
        }
        default:
          throw new VaultError('NOT_IMPLEMENTED')
      }
    } catch (error) {
      throw toVaultError(error)
    }
  }

  let mutationTail: Promise<void> = Promise.resolve()
  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = mutationTail.then(action)
    mutationTail = next.then(() => undefined, () => undefined)
    return next
  }

  const READ_ONLY_METHODS = new Set<string>([
    'status', 'entries.list', 'entries.get', 'audit.query', 'audit.export',
    'grants.list', 'cards.listPending', 'cards.get', 'policy.read', 'policy.changes', 'prompts.read', 'prompts.cancel',
  ])

  const user: UserApi = {
    call: ((method: keyof UserRpcMap, raw: unknown, caller: UserCaller) => {
      if (READ_ONLY_METHODS.has(method)) return dispatchUserRpc(method, raw, caller)
      return enqueue(async () => {
        const result = await dispatchUserRpc(method, raw, caller)
        publishHealth()
        return result
      })
    }) as UserApi['call'],
  }

  const unavailableAi = createUnavailableAiApi()
  const host: VaultHost = {
    status: () => readHostStatus(),
    async getField(name: string, field?: string, caller?: string) {
      if (typeof name !== 'string' || !name.trim()) throw new VaultError('INVALID_REQUEST')
      const requested = typeof field === 'string' && field.trim() ? field.trim() : undefined
      const sessionId = await resolveCallerSessionId(caller)
      const result = await client.get({
        name: name.trim(),
        ...(requested ? { field: requested } : {}),
        ...(sessionId ? { sessionId } : {}),
        caller: sanitizeCaller(caller ?? 'dsh-host'),
      })
      const fields = result.fields ?? {}
      const resolvedField = result.field
        ?? requested
        ?? (result.value !== undefined ? Object.keys(fields).find(key => fields[key] === result.value) : undefined)
        ?? ('password' in fields ? 'password' : 'api_key' in fields ? 'api_key' : Object.keys(fields).find(key => /[_-](key|token)$/i.test(key)))
        ?? 'password'
      const value = result.value ?? fields[resolvedField]
      if (typeof value !== 'string') throw new VaultError('FIELD_NOT_FOUND')
      return {
        entryId: result.entryId,
        alias: result.alias,
        field: resolvedField,
        value,
      }
    },
    ai: {
      ...unavailableAi,
      async list(input, caller) {
        const res = await client.list({ query: input.query, category: input.category }, caller.signal)
        return {
          entries: res.entries.slice(0, input.limit ?? 30).map(item => ({
            name: item.name || item.alias,
            description: item.description ?? '',
          })),
        }
      },
    },
    user,
  }

  ctx.provide('secretVault', host)

  const toolSuite = createDaemonVaultTools(client, isReadonlyAgent, {
    async request(agent, prompt, signal) {
      const sessionId = await rootSessionId(agent.session, signal)
      return prompts.request({ ...prompt, sessionId }, signal)
    },
    saveMetadata: (input, signal) => enqueue(async () => {
      const result = await client.entriesUpsertMeta(input, signal)
      publishHealth()
      return result
    }),
    resolveSessionId: (agent, signal) => walkToRootHeader(agent.session.header, signal, false),
  })
  ctx.inject(['tools'], scope => {
    const tools = scope.get('tools') as { register: Parameters<typeof toolSuite.register>[0]['register'] }
    scope.effect(() => toolSuite.register(tools), 'secret-vault: daemon tools')
  })

  ctx.inject(['agents', 'tools'], scope => {
    const agentsSvc = scope.get('agents') as { list?(): readonly Agent[] } | undefined
    const installed = new Map<Agent, () => void>()
    const attach = (agent: Agent) => {
      if (installed.has(agent)) return
      const scopedTools = agent.ctx?.get?.('tools') as { restrictDynamic?(allows: (name: string) => boolean): () => void } | undefined
      if (!scopedTools?.restrictDynamic) return
      // Every agent, including read-only subagents and manager forks, may list and read; prompting and metadata writes stay main-session only.
      const unmask = scopedTools.restrictDynamic(name => {
        if (!(VAULT_TOOL_NAMES as readonly string[]).includes(name)) return true
        if (name === 'vault_list' || name === 'vault_get') return true
        return !isTaskOrSubagentSession(agent.session.header) && !isReadonlyAgent(agent)
      })
      const dispose = agent.ctx.effect(() => () => {
        unmask()
        installed.delete(agent)
      }, 'secret-vault: agent tool guard')
      installed.set(agent, dispose)
    }
    scope.on('agent/created' as never, (({ agent }: { agent: Agent }) => { attach(agent); return undefined }) as never, { global: true })
    for (const agent of agentsSvc?.list?.() ?? []) attach(agent)
    scope.effect(() => () => {
      for (const dispose of installed.values()) dispose()
      installed.clear()
    }, 'secret-vault: agent restrictions')
  })

  const stopGuidance = ctx.on('system-prompt/assemble' as never, (async (
    assembly: {
      tools?: Array<{ name: string }>
      sections: Array<{ name: string; order?: number; text: string; interpolate?: boolean }>
    },
    context: { scope?: unknown; toolStep?: { declarations?: readonly { name: string }[] } } | undefined,
    next: () => Promise<unknown>,
  ) => {
    const toolsSvc = context?.scope !== undefined
      ? (ctx.get('tools') as { get?: (name: string, scope?: unknown) => unknown } | undefined)
      : undefined
    const hasRequestSecretTool = (Array.isArray(assembly?.tools)
      && assembly.tools.some(tool => tool.name === 'vault_request_secret'))
      || (Array.isArray(context?.toolStep?.declarations)
        && context.toolStep.declarations.some(tool => tool.name === 'vault_request_secret'))
      || (context?.scope !== undefined && toolsSvc?.get?.('vault_request_secret', context.scope) !== undefined)
    if (
      hasRequestSecretTool
      && Array.isArray(assembly?.sections)
      && !assembly.sections.some(section => section.name === 'secret-vault:discovery')
    ) {
      assembly.sections.push({
        name: 'secret-vault:discovery',
        order: 3050,
        text: DAEMON_PROMPT_GUIDANCE,
        interpolate: false,
      })
    }
    return typeof next === 'function' ? next() : assembly
  }) as never)

  ctx.inject(['hostState'], stateScope => {
    const registry = stateScope.get('hostState') as VaultHealthRegistry | undefined
    if (!registry) return
    stateScope.effect(() => registry.register({
      kind: 'vault.status',
      authorize: scope => scope === 'profile' && !shuttingDown,
      read: async () => {
        const hostStatus = await readHostStatus()
        lastHealthSignature = healthSignature(hostStatus)
        const { state, reason, status, revision, configured, available, ready, externalEdit, writingPaused, redaction, mode, capabilities } = hostStatus
        return { state: { state, reason, status, revision, configured, available, ready, externalEdit, writingPaused, redaction, mode, capabilities } }
      },
      observe: (_scope, invalidate) => {
        healthListeners.add(invalidate)
        if (healthListeners.size === 1) scheduleHealthPoll()
        return () => {
          healthListeners.delete(invalidate)
          if (healthListeners.size === 0) {
            stopHealthPoll()
            lastHealthSignature = undefined
          }
        }
      },
    }), 'secret-vault: hostState')
    stateScope.effect(() => registry.register({
      kind: VAULT_PROMPT_KIND, sessionAuthority: scope => [scope], authorize: authorizedPromptScope,
      async read(scope) { return { state: prompts.read(scope) } },
      observe: (scope, invalidate) => prompts.observe(scope, invalidate),
    }), 'secret-vault: prompt hostState')
  })

  const requestEnvelope = z.strictObject({
    type: z.literal('client-request'),
    rpcId: z.string().min(1),
    method: z.string().min(1),
    payload: z.unknown(),
  })

  ctx.inject(['connection'], connScope => {
    const connection = connScope.get('connection') as ConnectionService | undefined
    if (!connection?.fetch?.register) return
    connScope.effect(() => {
      const rpcMethods: Array<keyof UserRpcMap | typeof PRIVATE_ORIGIN_UPDATE_METHOD> = [
        ...USER_RPC_METHODS.filter(method => method !== 'grants.create'),
        PRIVATE_ORIGIN_UPDATE_METHOD,
      ]
      const disposers = rpcMethods.map(method => connection.fetch.register({
        path: '/api/vault.' + method,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request, peer) {
          let rpcId = ''
          const caller = issueUser(request.signal)
          try {
            if ((DAEMON_ONLY_USER_RPC_METHODS as readonly string[]).includes(method)
              && (!connection.browserPeer || peer !== connection.browserPeer)) throw new VaultError('USER_CHANNEL_REQUIRED')
            const parsedReq = requestEnvelope.safeParse(await request.json())
            if (!parsedReq.success || parsedReq.data.method !== 'vault.' + method) {
              throw new VaultError('INVALID_REQUEST')
            }
            rpcId = parsedReq.data.rpcId
            let value: unknown
            if (method === PRIVATE_ORIGIN_UPDATE_METHOD) {
              if (!connection.browserPeer || peer !== connection.browserPeer || request.headers.get('sec-fetch-site') !== 'same-origin') {
                throw new VaultError('USER_CHANNEL_REQUIRED')
              }
              const parsedPrivate = PrivateOriginUpdateSchema.safeParse(parsedReq.data.payload)
              if (!parsedPrivate.success) throw new VaultError('INVALID_REQUEST')
              value = await enqueue(async () => {
                const updated = await client.entriesUpdate(parsedPrivate.data, caller.signal)
                publishHealth()
                return updated.typed ?? updated
              })
            } else {
              value = await user.call(method, parsedReq.data.payload as never, caller)
            }
            return Response.json(
              { type: 'server-response', rpcId, result: { ok: true, value } },
              { headers: { 'cache-control': 'no-store' } },
            )
          } catch (error) {
            const vaultErr = toVaultError(error)
            return Response.json(
              { type: 'server-response', rpcId, result: { ok: false, error: { code: vaultErr.code, message: vaultErr.code, details: {} } } },
              { headers: { 'cache-control': 'no-store' } },
            )
          } finally {
            users.delete(caller)
          }
        },
      }))
      return async () => {
        for (const dispose of disposers.reverse()) await dispose()
      }
    }, 'secret-vault: user RPC routes')
  })

  ctx.effect(() => async () => {
    shuttingDown = true
    stopHealthPoll()
    prompts.dispose()
    client.dispose?.()
    stopGuidance()
    healthListeners.clear()
    await mutationTail
  }, 'secret-vault: daemon teardown')
}
