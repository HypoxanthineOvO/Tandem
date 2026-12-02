import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { ERROR_CODES, VaultError, type ErrorCode, type VaultRef } from '../contract/common.ts'
import type { UserEntryMetadata } from '../contract/public.ts'
import type { StageSecretInput } from '../contract/private.ts'
import {
  StagedSecretSchema, UpsertedEntryMetaSchema,
  type Page, type StagedSecret, type UpsertedEntryMeta, type UpsertEntryMetaInput,
} from '../contract/user.ts'

export const MAX_FRAME_BYTES = 2 * 1024 * 1024
const MAX_RESPONSE_FRAME = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface DaemonStatusResult {
  configured: boolean
  available: boolean
  ready: boolean
  locked?: boolean
  status: string
  revision: string
  database?: string
  vaultId?: string
  keyFile?: string | null
  externalEdit?: boolean
  writingPaused?: boolean
  /** Whether the daemon atomically checks the expected revision and applies an entry update. */
  atomicEntryUpdate?: boolean
}

export interface DaemonListEntry {
  entryId: string
  alias: string
  name: string
  category: string
  description?: string
  site?: string
  baseUrl?: string
  username?: string
  fields: string[]
}

export interface DaemonListResult {
  revision: string
  entries: DaemonListEntry[]
}

export interface DaemonGetResult {
  entryId: string
  alias: string
  name: string
  field?: string
  value?: string
  fields: Record<string, string>
}

export interface DaemonAuditRow {
  id?: number | string
  seq?: number | string
  timestamp?: string
  caller?: string
  action?: string
  eventType?: string
  outcome?: 'success' | 'failure' | string
  ok?: boolean
  entryId?: string
  alias?: string
  category?: string
  field?: string
  resultCode?: string
  // Pre-normalized AuditEvent fields when supplied by fixtures:
  eventId?: string
  time?: string
  kind?: string
  actorKind?: string
  sessionId?: string
  rootSessionId?: string
  programId?: string
  fieldIds?: string[]
  purpose?: string
  acknowledged?: boolean
}

export interface DaemonAuditQueryParams {
  limit?: number
  offset?: number
  eventType?: string
  outcome?: 'success' | 'failure'
  category?: string
  entryId?: string
  caller?: string
}

export class DaemonRpcError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'DaemonRpcError'
  }
}

export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HYPO_VAULT_SOCKET && isAbsolute(env.HYPO_VAULT_SOCKET)) return env.HYPO_VAULT_SOCKET
  if (env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) return join(env.XDG_RUNTIME_DIR, 'hypo-vault', 'api.sock')
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
  return `/run/user/${uid}/hypo-vault/api.sock`
}

export function sanitizeCaller(caller?: string): string {
  if (!caller) return 'dsh'
  const cleaned = caller.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64)
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(cleaned) ? cleaned : 'dsh'
}

export function toVaultError(error: unknown): VaultError {
  if (error instanceof VaultError) return error
  const raw = error instanceof DaemonRpcError ? error.code
    : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code
    : error instanceof Error ? error.message : 'VAULT_UNAVAILABLE'
  if ((ERROR_CODES as readonly string[]).includes(raw)) return new VaultError(raw as ErrorCode)
  switch (raw) {
    case 'AMBIGUOUS_ENTRY': return new VaultError('ENTRY_SELECTION_REQUIRED', [], raw)
    case 'INVALID_PARAMS':
    case 'EPHEMERAL_SECRET':
      return new VaultError('INVALID_REQUEST', [], raw)
    case 'ALIAS_EXISTS': return new VaultError('REVISION_CONFLICT', [], raw)
    case 'VAULT_NOT_CONFIGURED': return new VaultError('MASTER_NOT_CONFIGURED', [], raw)
    case 'DAEMON_UNAVAILABLE':
    case 'KEEPASSXC_NOT_FOUND': return new VaultError('VAULT_UNAVAILABLE', [], raw)
    case 'RPC_TIMEOUT':
    case 'LOCK_TIMEOUT': return new VaultError('OPERATION_TIMEOUT', [], raw)
    case 'INSECURE_DATABASE':
    case 'INSECURE_SOCKET':
    case 'INSECURE_SOCKET_DIRECTORY':
    case 'RUNTIME_DIRECTORY_REQUIRED':
    case 'AMBIGUOUS_VAULT_ID':
      return new VaultError('INVALID_CONFIG', [], raw)
    case 'MAPPING_NOT_FOUND':
      return new VaultError('MAPPING_CONFLICT', [], raw)
    default:
      return new VaultError('VAULT_UNAVAILABLE', [], raw)
  }
}

export type DaemonRpcCall = (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>

/**
 * Perform one LF-framed JSON-RPC 2.0 call over a Unix domain socket.
 * @param socketPath Unix socket path.
 * @param method JSON-RPC method.
 * @param params Named method arguments. Defaults to an empty object.
 * @param timeoutMs Socket inactivity limit in milliseconds.
 * @param signal Cancels the socket exchange when supplied.
 * @param maxRequestBytes Exclusive limit on UTF-8 request bytes before the LF.
 * @returns The decoded JSON-RPC result.
 */
export function callUnixJsonRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
  maxRequestBytes = MAX_FRAME_BYTES,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(new DaemonRpcError('OPERATION_CANCELLED'))
  const id = randomUUID()
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
  if (Buffer.byteLength(payload) >= maxRequestBytes) {
    return Promise.reject(new DaemonRpcError('FIELD_TOO_LARGE'))
  }
  const request = Buffer.from(payload + '\n')
  return new Promise((resolve, reject) => {
    let settled = false
    let parts: Buffer[] = []
    let size = 0
    const clearBuffers = () => {
      for (const part of parts) part.fill(0)
      parts = []
      size = 0
    }
    const socket = createConnection(socketPath)
    const finish = (outcome: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      clearBuffers()
      socket.destroy()
      request.fill(0)
      outcome()
    }
    const failCode = (code: string) => finish(() => reject(new DaemonRpcError(code)))
    const onAbort = () => failCode('OPERATION_CANCELLED')
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.setTimeout(timeoutMs, () => failCode('RPC_TIMEOUT'))
    socket.on('error', () => failCode('VAULT_UNAVAILABLE'))
    socket.on('connect', () => { socket.write(request, () => { request.fill(0) }) })
    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      const newline = chunk.indexOf(10)
      size += newline === -1 ? chunk.length : newline
      if (size >= MAX_RESPONSE_FRAME || (newline !== -1 && newline !== chunk.length - 1)) {
        chunk.fill(0)
        failCode('PROTOCOL_ERROR')
        return
      }
      if (newline === -1) {
        parts.push(chunk)
        return
      }
      parts.push(chunk.subarray(0, newline))
      const merged = Buffer.concat(parts, size)
      let text: string
      try {
        text = utf8Decoder.decode(merged)
      } catch {
        merged.fill(0)
        failCode('PROTOCOL_ERROR')
        return
      } finally {
        merged.fill(0)
      }
      let envelope: Record<string, unknown>
      try {
        envelope = JSON.parse(text) as Record<string, unknown>
      } catch {
        failCode('PROTOCOL_ERROR')
        return
      }
      if (!envelope || typeof envelope !== 'object' || envelope.jsonrpc !== '2.0' || envelope.id !== id) {
        failCode('PROTOCOL_ERROR')
        return
      }
      if (Object.hasOwn(envelope, 'error')) {
        const failure = envelope.error
        const message = failure && typeof failure === 'object' && 'message' in failure
          && !Object.hasOwn(envelope, 'result') ? failure.message : undefined
        const code = typeof message === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(message) ? message : 'PROTOCOL_ERROR'
        failCode(code)
        return
      }
      if (!Object.hasOwn(envelope, 'result')) {
        failCode('PROTOCOL_ERROR')
        return
      }
      const result = envelope.result
      finish(() => resolve(result))
    })
    socket.on('close', () => failCode('VAULT_UNAVAILABLE'))
  })
}

/** Vault operations used by the Host and model tools across daemon protocols. */
export type VaultClientLike = Pick<DaemonVaultClient,
  'socketPath' | 'status' | 'list' | 'get' | 'secretsStage' | 'entriesUpsertMeta' | 'entriesList' | 'entriesGet'
  | 'entriesCreate' | 'entriesUpdate' | 'entriesDelete' | 'fieldsReveal' | 'fieldsCopy' | 'lock' | 'unlock'
  | 'setup' | 'rebindMaster' | 'auditQuery'
> & { dispose?(): void }

export interface DaemonVaultClientOptions {
  socketPath?: string
  timeoutMs?: number
  rpcCall?: DaemonRpcCall
}

export class DaemonVaultClient {
  readonly socketPath: string
  private readonly timeoutMs: number
  private readonly customCall?: DaemonRpcCall

  constructor(options: DaemonVaultClientOptions = {}) {
    this.socketPath = options.socketPath ?? defaultSocketPath()
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.customCall = options.rpcCall
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    if (this.customCall) return await this.customCall(method, params, signal) as T
    return await callUnixJsonRpc(this.socketPath, method, params, this.timeoutMs, signal) as T
  }

  status(signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.call('status', {}, signal)
  }

  list(params: { query?: string; category?: string } = {}, signal?: AbortSignal): Promise<DaemonListResult> {
    const clean: Record<string, unknown> = {}
    if (params.query !== undefined && params.query !== '') clean.query = params.query
    if (params.category !== undefined && params.category !== '') clean.category = params.category
    return this.call('list', clean, signal)
  }

  get(params: { name: string; field?: string; caller?: string; sessionId?: string }, signal?: AbortSignal): Promise<DaemonGetResult> {
    const clean: Record<string, unknown> = { name: params.name, caller: sanitizeCaller(params.caller) }
    if (params.field !== undefined && params.field !== '') clean.field = params.field
    if (params.sessionId !== undefined && params.sessionId !== '') clean.sessionId = params.sessionId
    return this.call('get', clean, signal)
  }

  /** Stage one value via UDS and retain only its opaque handle and metadata. */
  async secretsStage(input: StageSecretInput & { caller?: string }, signal?: AbortSignal): Promise<StagedSecret> {
    const raw = await this.call('secrets.stage', { ...input, caller: sanitizeCaller(input.caller ?? 'dsh-ui') }, signal)
    const parsed = StagedSecretSchema.safeParse(raw)
    if (!parsed.success) throw new DaemonRpcError('PROTOCOL_ERROR')
    return parsed.data
  }

  /** Update public metadata via UDS without accepting secret fields in the reply. */
  async entriesUpsertMeta(input: UpsertEntryMetaInput & { caller?: string }, signal?: AbortSignal): Promise<UpsertedEntryMeta> {
    const raw = await this.call('entries.upsertMeta', { ...input, caller: sanitizeCaller(input.caller ?? 'dsh-ai') }, signal)
    const normalized = (() => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
      const obj = raw as Record<string, unknown>
      const typed = obj.typed && typeof obj.typed === 'object' && !Array.isArray(obj.typed) ? obj.typed as Record<string, unknown> : undefined
      const rawFields = Array.isArray(obj.fields) ? obj.fields : undefined
      return {
        ...obj,
        name: typeof obj.name === 'string' ? obj.name : typeof obj.publicName === 'string' && obj.publicName ? obj.publicName : typeof typed?.name === 'string' ? typed.name : obj.alias,
        site: obj.site !== undefined ? obj.site : typed?.site,
        username: obj.username !== undefined ? obj.username : typed?.username,
        baseUrl: obj.baseUrl !== undefined ? obj.baseUrl : typed?.baseUrl,
        ...(rawFields ? { fields: rawFields.map(item => typeof item === 'string' ? item : item && typeof item === 'object' && 'fieldId' in item ? (item as { fieldId: unknown }).fieldId : item) } : {}),
      }
    })()
    const parsed = UpsertedEntryMetaSchema.safeParse(normalized)
    if (!parsed.success) throw new DaemonRpcError('PROTOCOL_ERROR')
    return parsed.data
  }

  entriesList(params: { cursor?: string; limit?: number } = {}, signal?: AbortSignal): Promise<Page<UserEntryMetadata>> {
    const clean: Record<string, unknown> = {}
    if (params.cursor !== undefined) clean.cursor = params.cursor
    if (params.limit !== undefined) clean.limit = params.limit
    return this.call('entries.list', clean, signal)
  }

  entriesGet(params: { entryId: string }, signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.call('entries.get', { entryId: params.entryId }, signal)
  }

  entriesCreate(params: Record<string, unknown>, signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.call('entries.create', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  entriesUpdate(params: Record<string, unknown>, signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.call('entries.update', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  entriesDelete(params: { entryId: string; requestId?: string; expectedRevision?: string; caller?: string }, signal?: AbortSignal): Promise<{ entryId: string; deleted: true; revision: string }> {
    return this.call('entries.delete', { ...params, caller: sanitizeCaller(params.caller ?? 'dsh-ui') }, signal)
  }

  fieldsReveal(params: { ref: VaultRef | string; caller?: string }, signal?: AbortSignal): Promise<{ ref: VaultRef; value: string; concealAfterMs: 10000 }> {
    return this.call('fields.reveal', { ref: params.ref, caller: sanitizeCaller(params.caller ?? 'dsh-ui') }, signal)
  }

  fieldsCopy(params: { ref: VaultRef | string; caller?: string }, signal?: AbortSignal): Promise<{ ref: VaultRef; value: string; concealAfterMs: 10000 }> {
    return this.call('fields.copy', { ref: params.ref, caller: sanitizeCaller(params.caller ?? 'dsh-ui') }, signal)
  }

  lock(params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.call('lock', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  unlock(params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.call('unlock', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  setup(params: Record<string, unknown>, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.call('setup', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  rebindMaster(params: Record<string, unknown>, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.call('rebindMaster', { ...params, caller: sanitizeCaller(params.caller as string | undefined ?? 'dsh-ui') }, signal)
  }

  auditQuery(params: DaemonAuditQueryParams = {}, signal?: AbortSignal): Promise<{ items: DaemonAuditRow[]; revision: string }> {
    const clean: Record<string, unknown> = {}
    if (params.limit !== undefined) clean.limit = params.limit
    if (params.offset !== undefined) clean.offset = params.offset
    if (params.eventType !== undefined && params.eventType !== '') clean.eventType = params.eventType
    if (params.outcome !== undefined) clean.outcome = params.outcome
    if (params.category !== undefined && params.category !== '') clean.category = params.category
    if (params.entryId !== undefined && params.entryId !== '') clean.entryId = params.entryId
    if (params.caller !== undefined && params.caller !== '') clean.caller = sanitizeCaller(params.caller)
    return this.call('audit.query', clean, signal)
  }
}
