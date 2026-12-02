/** Adapt the PassBridge UDS protocol to the Vault Host's daemon interface. */
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { EntryIdSchema, FieldIdSchema, formatRef, parseRef, RefSchema } from '../contract/common.ts'
import type { PolicyTarget } from '../contract/config-schema.ts'
import { AliasSchema, BaseUrlSchema, TypedCreateSchema, TypedUpdateSchema, type ApiKeySummary, type TypedUpdate } from '../contract/entries.ts'
import { FieldPatchSchema, SecretValuesSchema, type StageSecretInput } from '../contract/private.ts'
import type { UserEntryMetadata } from '../contract/public.ts'
import { normalizeSiteInput, uniqueDerivedAlias } from '../contract/site.ts'
import { TargetSummarySchema, type TargetSummary } from '../contract/targets.ts'
import type { Page, StagedSecret, UpsertedEntryMeta, UpsertEntryMetaInput } from '../contract/user.ts'
import {
  callUnixJsonRpc, DaemonRpcError, sanitizeCaller, type DaemonAuditQueryParams, type DaemonAuditRow,
  type DaemonGetResult, type DaemonListEntry, type DaemonListResult, type DaemonStatusResult, type VaultClientLike,
} from './rpc.ts'

const REQUEST_LIMIT = 1024 * 1024
const AUDIT_LIMIT = 1000
const STAGE_TTL_MS = 12 * 60 * 60 * 1000
const NOTES_PREFIX = 'dsh-passbridge-v1:'
const WRAPPED_FIELDS_PREFIX = 'passbridge-fields-v1:'
const EMPTY_FIELD = 'dsh-passbridge-empty'
const commandField = /^(?:title|username|url|notes|uuid|tags|otp|totp|TOTP Seed|TOTP Settings)$|^TimeOtp-/i
const publicField = /^(?:username|user|site|url|base[_-]?url)$/i
const noteAnnotation = /^(?:alias|category|passbridge-field|passbridge-fields|dsh-passbridge-v1):/i

const statusSchema = z.object({
  configured: z.boolean(),
  locked: z.boolean(),
  keyring: z.string(),
  idleLockSeconds: z.number().optional(),
  database: z.string().optional(),
  keyFile: z.string().nullable().optional(),
  revision: z.string().optional(),
  lockEpoch: z.string().min(1),
  auditError: z.string().optional(),
})
const entrySchema = z.object({
  entryId: z.string(), alias: z.string(), title: z.string(), path: z.string().min(1),
  username: z.string(), url: z.string(), notes: z.string(), category: z.string().optional(),
  fields: z.object({ public: z.array(z.string()), protected: z.array(z.string()) }), totp: z.boolean(),
})
const mutatedEntrySchema = entrySchema.extend({ revision: z.string().min(1) })
const entriesSchema = z.array(entrySchema)
const deletedSchema = z.object({ deleted: z.literal(true), entryId: z.string(), revision: z.string().min(1) })
const getSchema = entrySchema.pick({ entryId: true, path: true }).extend({
  field: z.string(), value: z.string(), fields: z.record(z.string(), z.string()).optional(),
})
const auditSchema = z.array(z.object({
  timestamp: z.iso.datetime(), caller: z.string().optional(), operation: z.string(),
  entry: z.string().optional(), field: z.string().optional(), result: z.string(),
}))
const layoutSchema = z.object({
  alias: AliasSchema.optional(),
  site: z.string().nullable().optional(),
  stored: z.array(z.string()).optional(),
  keys: z.array(z.object({ fieldId: FieldIdSchema, label: z.string(), targets: z.array(TargetSummarySchema).optional() })).optional(),
  fieldTargets: z.record(FieldIdSchema, z.array(TargetSummarySchema)).optional(),
  defaultField: FieldIdSchema.nullable().optional(),
})
const untypedFieldsSchema = SecretValuesSchema.optional()
const updateSchema = z.object({
  entryId: z.string().min(1), expectedRevision: z.string().optional(), caller: z.string().optional(),
  alias: z.string().optional(), name: z.string().optional(), description: z.string().optional(), category: z.string().optional(),
  site: z.string().nullish(), baseUrl: z.string().nullish(), username: z.string().nullish(),
  patch: FieldPatchSchema.optional(),
})

type RawEntry = z.infer<typeof entrySchema>
type RawStatus = z.infer<typeof statusSchema>
type Layout = z.infer<typeof layoutSchema>
type ApiOp = Extract<TypedUpdate, { kind: 'api' }>['ops'][number]
type PublicField = 'username' | 'site' | 'url' | 'baseUrl'
type SecretFields = Record<string, string>
type WireChanges = {
  title?: string; alias?: string; category?: string; username?: string; url?: string; notes?: string
  fields?: SecretFields; patchFields?: SecretFields
}

interface Catalog {
  entries: RawEntry[]
  revision: string
  database?: string
  lockEpoch: string
}

interface StagedItem {
  lockEpoch: string
  sessionId: string
  name: string
  fieldId: string
  value: Buffer
  username?: string
  site?: string
  baseUrl?: string
}

class EphemeralStagingStore {
  private readonly items = new Map<string, { item?: StagedItem; timer: NodeJS.Timeout }>()

  put(id: string, item: StagedItem): void {
    const timer = setTimeout(() => this.remove(id), STAGE_TTL_MS)
    timer.unref()
    this.items.set(id, { item, timer })
  }

  get(id: string): StagedItem | undefined {
    return this.items.get(id)?.item
  }

  has(id: string): boolean {
    return this.items.has(id)
  }

  clear(): void {
    // Keep invalidated IDs until expiry so they cannot fall through to entry aliases.
    for (const record of this.items.values()) {
      record.item?.value.fill(0)
      record.item = undefined
    }
  }

  dispose(): void {
    for (const id of this.items.keys()) this.remove(id)
  }

  private remove(id: string): void {
    const record = this.items.get(id)
    if (!record) return
    clearTimeout(record.timer)
    record.item?.value.fill(0)
    this.items.delete(id)
  }
}

/**
 * Resolve the configured PassBridge UDS location without opening it.
 * @param env Environment containing the socket or runtime directory override.
 * @returns The absolute PassBridge socket path.
 */
export function defaultPassbridgeSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PASSBRIDGE_SOCKET && isAbsolute(env.PASSBRIDGE_SOCKET)) return env.PASSBRIDGE_SOCKET
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (runtimeDir && isAbsolute(runtimeDir)) return join(runtimeDir, 'passbridge', 'api.sock')
  return join(env.TMPDIR || tmpdir(), 'passbridge-' + String(process.getuid?.() ?? 'user'), 'api.sock')
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function isRpcError(error: unknown, code: string): boolean {
  return error instanceof DaemonRpcError && error.code === code
}

function ownedPrivate(stat: { uid: number; mode: number }, mode: number): boolean {
  return (process.getuid === undefined || process.getuid() === stat.uid) && (stat.mode & 0o7777) === mode
}

function checkSocket(path: string): void {
  const maxBytes = process.platform === 'darwin' ? 103 : 107
  if (!isAbsolute(path) || /[\0\r\n]/.test(path) || path.endsWith('/') || Buffer.byteLength(path) > maxBytes) {
    throw new DaemonRpcError('INSECURE_SOCKET')
  }
  try {
    const directory = lstatSync(dirname(path))
    if (!directory.isDirectory() || !ownedPrivate(directory, 0o700)) throw new DaemonRpcError('INSECURE_SOCKET')
    const socket = lstatSync(path)
    if (!socket.isSocket() || !ownedPrivate(socket, 0o600)) throw new DaemonRpcError('INSECURE_SOCKET')
  } catch (error) {
    throw new DaemonRpcError(errno(error) === 'ENOENT' ? 'VAULT_UNAVAILABLE' : 'INSECURE_SOCKET')
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function deterministicUuid(namespace: string, input: string): string {
  const hash = createHash('sha256').update(namespace).update('\0').update(input).digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function entryId(entry: RawEntry): string {
  if (EntryIdSchema.safeParse(entry.entryId).success) return entry.entryId
  if (entry.entryId && entry.entryId !== entry.path) return deterministicUuid('passbridge-raw-id', entry.entryId)
  return deterministicUuid('passbridge-entry', entry.path)
}

function entryAlias(entry: RawEntry): string {
  return entryNotes(entry.notes).layout?.alias
    ?? (AliasSchema.safeParse(entry.alias).success ? entry.alias : `entry-${entryId(entry).slice(0, 8)}`)
}

function categoryOf(category?: string): string {
  return category === 'key' ? 'api' : category || 'account'
}

function normalizedSite(input: string): string | undefined {
  const site = normalizeSiteInput(input)
  if (!site || /[\s\\/?#@\p{Cc}]/u.test(site)) return undefined
  try {
    return new URL('https://' + site).hostname === site ? site : undefined
  } catch (_invalidHost) {
    return undefined
  }
}

function entrySite(entry: RawEntry, layout?: Layout): string | undefined {
  if (layout?.site === null) return undefined
  return normalizedSite(layout?.site ?? entry.url)
}

function updateAddress(
  layout: Layout, site: string | null | undefined, baseUrl: string | null | undefined, currentUrl = '',
): string | undefined {
  if (site === undefined && baseUrl === undefined) return undefined
  const currentBase = BaseUrlSchema.safeParse(currentUrl).data
  const currentSite = layout.site === undefined && !currentBase ? normalizedSite(currentUrl) : layout.site
  const nextSite = site === undefined ? currentSite : site && normalizedSite(site) || null
  const nextBase = baseUrl === undefined ? currentBase : baseUrl ? parsed(BaseUrlSchema, baseUrl) : undefined
  layout.site = nextBase ? nextSite : undefined
  if (baseUrl !== undefined || !nextBase) return nextBase ?? nextSite ?? ''
  return undefined
}

function matchHost(left: string, right: string): boolean {
  const host = (value: string) => {
    try {
      const normalized = normalizeSiteInput(value).toLowerCase()
      if (!normalized.includes('.') && normalized !== 'localhost' && !normalized.includes(':')) return undefined
      const url = new URL(value.includes('://') ? value : 'https://' + value.replace(/^\*\./, ''))
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return undefined
      return normalized
    } catch (_invalidHost) {
      return undefined
    }
  }
  const a = host(left)
  const b = host(right)
  return Boolean(a && b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a)))
}

function normalizePath(path: string): string {
  return path.replace(/^\//, '')
}

function resolveCompatEntry(entries: RawEntry[], target: string, allowDomainMatch: boolean): RawEntry {
  const folded = target.toLowerCase()
  const tiers: Array<(entry: RawEntry) => boolean> = [
    entry => entry.entryId === target || entryId(entry) === target,
    entry => entryAlias(entry).toLowerCase() === folded,
    entry => entry.alias.toLowerCase() === folded,
    entry => normalizePath(entry.path) === normalizePath(target),
    entry => entry.title.toLowerCase() === folded,
    entry => allowDomainMatch && [entrySite(entry, entryNotes(entry.notes).layout), entry.url]
      .some(site => site !== undefined && matchHost(target, site)),
  ]
  for (const tier of tiers) {
    const matches = entries.filter(tier)
    if (matches.length > 1) throw new DaemonRpcError('AMBIGUOUS_ENTRY')
    if (matches[0]) return matches[0]
  }
  throw new DaemonRpcError('ENTRY_NOT_FOUND')
}

/** A leading slash bypasses PassBridge's alias-first resolution. */
function wireName(entry: RawEntry): string {
  return '/' + normalizePath(entry.path)
}

function secretIds(entry: RawEntry): string[] {
  return entry.fields.protected.filter(field => field !== EMPTY_FIELD && !commandField.test(field)
    && !publicField.test(field) && FieldIdSchema.safeParse(field).success)
}

/** Unannotated single-field records expose the Password slot. Native attributes have no write locator in this protocol. */
function storedFields(entry: RawEntry, layout?: Layout): string[] | undefined {
  if (layout?.stored?.every(field => entry.fields.protected.includes(field))) return layout.stored
  const candidates = entry.fields.protected.filter(field => !commandField.test(field))
  return candidates.length <= 1 ? candidates : undefined
}

function entryNotes(notes: string): { description: string; layout?: Layout } {
  const lines = notes.split('\n')
  const last = lines.at(-1)
  if (!last?.startsWith(NOTES_PREFIX)) return { description: notes }
  try {
    const layout = layoutSchema.parse(JSON.parse(last.slice(NOTES_PREFIX.length)))
    return { description: lines.slice(0, -1).join('\n'), layout }
  } catch (_foreignOrDamagedAnnotation) {
    return { description: notes }
  }
}

function wireNotes(description: string, layout?: Layout): string {
  const clean = description.replace(/[\0\r]/g, '').split('\n').filter(line => !noteAnnotation.test(line)).join('\n')
  return layout ? [clean, NOTES_PREFIX + JSON.stringify(layout)].filter(Boolean).join('\n') : clean
}

function summarizeTargets(targets: PolicyTarget[] | undefined): TargetSummary[] | undefined {
  return targets?.map(target => {
    if (target.kind === 'local') return target
    const url = new URL(`${target.scheme}://${target.host}`)
    url.port = String(target.port)
    return { kind: 'network', origin: url.origin }
  })
}

function apiKeys(entry: RawEntry, ids: string[], layout?: Layout): { keys: ApiKeySummary[]; defaultKeyId?: string } {
  const labels = new Map(layout?.keys?.map(key => [key.fieldId, key.label]))
  const ordered = [...labels.keys()].filter(fieldId => ids.includes(fieldId))
  ordered.push(...ids.filter(fieldId => !labels.has(fieldId)))
  const keys = ordered.map((fieldId, index) => ({
    keyId: deterministicUuid('passbridge-key', entryId(entry) + ':' + fieldId),
    fieldId,
    label: labels.get(fieldId) ?? (fieldId === 'api_key' && index === 0 ? 'default' : fieldId),
    present: true,
  }))
  const defaultKey = layout?.defaultField === null ? undefined
    : keys.find(key => key.fieldId === layout?.defaultField) ?? keys.find(key => key.fieldId === 'api_key') ?? keys[0]
  return { keys, defaultKeyId: defaultKey?.keyId }
}

function projectEntry(entry: RawEntry, catalog: Catalog): UserEntryMetadata {
  const id = entryId(entry)
  const alias = entryAlias(entry)
  const category = categoryOf(entry.category)
  const { description, layout } = entryNotes(entry.notes)
  const site = entrySite(entry, layout)
  const baseUrl = BaseUrlSchema.safeParse(entry.url).data
  const username = entry.username || undefined
  const name = entry.title || alias
  const fields = secretIds(entry)
  const keyTargets = new Map(layout?.keys?.map(key => [key.fieldId, key.targets]))
  const typedCommon = { entryId: id, revision: catalog.revision, name, description, level: 'self' as const,
    updatedAt: new Date(0).toISOString(), site, username }
  const typed: UserEntryMetadata['typed'] = category === 'account' ? {
    ...typedCommon, kind: 'account', password: { present: fields.length > 0 },
  } : category === 'api' && fields.length ? {
    ...typedCommon, kind: 'api', baseUrl, allowPrivateOrigin: false, ...apiKeys(entry, fields, layout),
  } : undefined
  return {
    entryId: id, alias, category, audience: 'ai-and-program', publicName: name, publicPurpose: description,
    revision: catalog.revision, site, username, baseUrl, typed,
    fields: fields.map(fieldId => ({
      fieldId, ref: formatRef(id, fieldId), level: 'self',
      targets: keyTargets.get(fieldId) ?? layout?.fieldTargets?.[fieldId] ?? [], programAccess: {},
    })),
  }
}

function listRow(entry: UserEntryMetadata): DaemonListEntry {
  const { entryId, alias, publicName, category, site, username, baseUrl, publicPurpose, fields } = entry
  return { entryId, alias, name: publicName, category,
    ...(publicPurpose === undefined ? {} : { description: publicPurpose }),
    ...(site ? { site } : {}), ...(username ? { username } : {}), ...(baseUrl ? { baseUrl } : {}),
    fields: [
      ...(username ? ['username'] : []), ...(site ? ['site'] : []), ...(baseUrl ? ['baseUrl'] : []),
      ...fields.map(field => field.fieldId),
    ] }
}

function slugify(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/\p{Mark}/gu, '')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-').replace(/^-|-$/g, '')
}

function writeAlias(entries: RawEntry[], value: string | undefined, candidates: string[], previous?: RawEntry) {
  const taken = entries.filter(entry => entry !== previous)
  const effectiveAliases = taken.map(entryAlias)
  const alias = value === undefined
    ? parsed(AliasSchema, uniqueDerivedAlias([...effectiveAliases, ...taken.flatMap(entry => [entry.alias, entry.title])], ...candidates.map(slugify)))
    : parsed(AliasSchema, value)
  if (effectiveAliases.some(item => item.toLowerCase() === alias.toLowerCase())) throw new DaemonRpcError('ALIAS_EXISTS')
  const wireAlias = uniqueDerivedAlias(taken.map(entry => entry.alias), slugify(alias))!
  return { alias, wireAlias, layoutAlias: alias === wireAlias ? undefined : alias }
}

function safeTitle(entries: RawEntry[], name: string, alias: string, username?: string, previous?: RawEntry): string {
  const clean = (value: string) => value.replace(/\p{Cc}/gu, '').replace(/\//g, '-').trimEnd().replace(/^[\s-]+/, '')
  const plain = clean(name).slice(0, 256)
  const base = !plain || plain.startsWith('-') || plain.includes('/') || plain === '.' || plain === '..' ? alias : plain
  const taken = new Set(entries.filter(entry => entry !== previous).map(entry => entry.title.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  const tag = clean(username ?? '').slice(0, 80) || alias
  const suffix = ` (${tag})`
  const labeled = base.slice(0, 256 - suffix.length) + suffix
  let candidate = labeled
  for (let number = 2; taken.has(candidate.toLowerCase()); number++) {
    const index = '-' + number
    candidate = labeled.slice(0, 256 - index.length) + index
  }
  return candidate
}

function suggestedField(label: string, index: number, used: Iterable<string>): string {
  const names = new Set(Array.from(used, value => value.toLowerCase()))
  const stem = slugify(label).replace(/[^a-z0-9-]/g, '').replace(/-/g, '_').slice(0, 64)
  const desired = label.toLowerCase() === 'default' && index === 1 ? 'api_key' : stem
  if (FieldIdSchema.safeParse(desired).success && !commandField.test(desired)
    && !publicField.test(desired) && !names.has(desired)) return desired
  let number = index
  while (names.has('key_' + number)) number++
  return 'key_' + number
}

function publicFieldName(name: string): PublicField | undefined {
  if (!publicField.test(name)) return undefined
  const field = name.toLowerCase()
  if (field === 'user' || field === 'username') return 'username'
  if (field === 'url' || field === 'site') return field
  return 'baseUrl'
}

function singleField(entryId: string, alias: string, name: string, field: string, value?: string): DaemonGetResult {
  if (value === undefined || value === '') throw new DaemonRpcError('FIELD_NOT_FOUND')
  return { entryId, alias, name, field, value, fields: { [field]: value } }
}

function assertRevision(revision: string, expected: unknown): void {
  if (expected === undefined) return
  if (typeof expected !== 'string' || expected.length === 0) throw new DaemonRpcError('INVALID_PARAMS')
  if (revision !== expected) throw new DaemonRpcError('REVISION_CONFLICT')
}

function protectedValue(value: string | null | undefined): undefined {
  if (value) throw new DaemonRpcError('NOT_IMPLEMENTED')
  return undefined
}

function updateNotes(
  entry: RawEntry, changes: WireChanges, previous: ReturnType<typeof entryNotes>, layout: Layout, description?: string,
): void {
  const layoutChanged = JSON.stringify(previous.layout ?? {}) !== JSON.stringify(layout)
  const metadataChanged = layoutChanged || changes.alias !== undefined || changes.category !== undefined
  if (entry.fields.protected.includes('notes')) {
    if (metadataChanged || description) throw new DaemonRpcError('NOT_IMPLEMENTED')
  } else if (metadataChanged || description !== undefined) {
    changes.notes = wireNotes(description ?? previous.description, layoutChanged || previous.layout ? layout : undefined)
  }
}

function parsed<T>(schema: z.ZodType<T>, input: unknown, code = 'INVALID_PARAMS'): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new DaemonRpcError(code)
  return result.data
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new DaemonRpcError('INVALID_PARAMS')
  return value
}

function clearFields(fields: SecretFields): void {
  for (const field of Object.keys(fields)) delete fields[field]
}

/** PassBridge wraps multiple fields as JSON, allowing line breaks inside a secret. */
function fieldsForWrite(values: SecretFields): SecretFields {
  const entries = Object.entries(values)
  if (!entries.length || (entries.length === 1 && /[\r\n]/.test(entries[0]![1]))) {
    return { ...values, [EMPTY_FIELD]: '' }
  }
  return values
}

function updateStoredLayout(layout: Layout, stored: string[] | undefined, wire: SecretFields): void {
  const fields = Object.keys(wire)
  if (!stored || fields.length !== stored.length || fields.some(field => !stored.includes(field))) layout.stored = fields
}

function assertSecretIds(ids: string[]): void {
  const folded = ids.map(field => field.toLowerCase())
  if (folded.includes(EMPTY_FIELD) || ids.some(field => commandField.test(field) || publicField.test(field))
    || new Set(folded).size !== ids.length) throw new DaemonRpcError('INVALID_PARAMS')
}

/** Options for the adapter's local socket, RPC timeout and socket discovery. */
export interface PassBridgeCompatOptions {
  socketPath?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

/** Provide DSH Vault operations through PassBridge and own session-scoped staging buffers. */
export class PassBridgeCompatClient implements VaultClientLike {
  readonly socketPath: string
  private readonly timeoutMs?: number
  private readonly lifetime = new AbortController()
  private readonly ephemeral = new EphemeralStagingStore()
  private readonly stagedPersistedMap = new Map<string, string>()
  private readonly auditEntries = new Map<string, { entryId: string; alias: string; category: string }>()
  private pending: Promise<void> = Promise.resolve()
  private database?: string
  private lastLockEpoch?: string

  constructor(options: PassBridgeCompatOptions = {}) {
    this.socketPath = options.socketPath ?? defaultPassbridgeSocketPath(options.env)
    this.timeoutMs = options.timeoutMs
  }

  private run<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
    const life = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const result = this.pending.then(() => {
      if (life.aborted) throw new DaemonRpcError('OPERATION_CANCELLED')
      return action(life)
    })
    this.pending = result.then(() => undefined, () => undefined)
    return result
  }

  private async rpc<T>(schema: z.ZodType<T>, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new DaemonRpcError('OPERATION_CANCELLED')
    checkSocket(this.socketPath)
    const result = await callUnixJsonRpc(this.socketPath, method, params, this.timeoutMs, signal, REQUEST_LIMIT)
    return parsed(schema, result, 'PROTOCOL_ERROR')
  }

  private catalogFrom(entries: RawEntry[], revision: string, status: Pick<Catalog, 'lockEpoch' | 'database'>): Catalog {
    for (const entry of entries) this.rememberEntry(entry)
    return { entries, revision, lockEpoch: status.lockEpoch, database: status.database }
  }

  private rememberEntry(entry: RawEntry): void {
    const identity = { entryId: entryId(entry), alias: entryAlias(entry), category: categoryOf(entry.category) }
    for (const key of [entry.entryId, entry.path, identity.entryId]) this.auditEntries.set(key, identity)
  }

  private async listCatalog(signal: AbortSignal): Promise<Catalog> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await this.readStatus(signal)
      const entries = await this.rpc(entriesSchema, 'list', {}, signal)
      const after = await this.readStatus(signal)
      if (before.revision && before.revision === after.revision && before.lockEpoch === after.lockEpoch
        && before.database === after.database && !before.locked && !after.locked) {
        return this.catalogFrom(entries, after.revision, after)
      }
    }
    throw new DaemonRpcError('REVISION_CONFLICT')
  }

  private projectStatus(raw: RawStatus): DaemonStatusResult {
    if (this.lastLockEpoch !== undefined && raw.lockEpoch !== this.lastLockEpoch) this.ephemeral.clear()
    this.lastLockEpoch = raw.lockEpoch
    if (this.database !== raw.database) {
      this.auditEntries.clear()
      this.stagedPersistedMap.clear()
      this.database = raw.database
    }
    const ready = raw.configured && !raw.locked
    const revision = raw.revision ?? (ready ? 'ready' : raw.configured ? 'locked' : 'unconfigured')
    return { configured: raw.configured, locked: raw.locked, available: ready, ready, atomicEntryUpdate: true,
      status: ready ? 'READY' : raw.configured ? 'VAULT_LOCKED' : 'MASTER_NOT_CONFIGURED', revision,
      ...(raw.database ? { database: raw.database, vaultId: deterministicUuid('passbridge-vault', raw.database), keyFile: raw.keyFile ?? null } : {}),
    }
  }

  private async readStatus(signal: AbortSignal): Promise<RawStatus> {
    const raw = await this.rpc(statusSchema, 'status', {}, signal)
    this.projectStatus(raw)
    return raw
  }

  status(signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.run(signal, async life => this.projectStatus(await this.rpc(statusSchema, 'status', {}, life)))
  }

  list(params: Parameters<VaultClientLike['list']>[0] = {}, signal?: AbortSignal): Promise<DaemonListResult> {
    return this.run(signal, async life => {
      const catalog = await this.listCatalog(life)
      const query = params.query?.trim().toLowerCase()
      const entries = catalog.entries.map(entry => listRow(projectEntry(entry, catalog))).filter(entry => {
        if (params.category && entry.category !== categoryOf(params.category)) return false
        if (!query) return true
        return [entry.alias, entry.name, entry.site, entry.baseUrl, entry.username, entry.description]
          .some(text => text?.toLowerCase().includes(query))
          || Boolean(entry.site && matchHost(query, entry.site))
          || Boolean(entry.baseUrl && matchHost(query, entry.baseUrl))
      })
      return { revision: catalog.revision, entries }
    })
  }

  private target(entries: RawEntry[], name: string, allowDomainMatch = false): RawEntry {
    return resolveCompatEntry(entries, this.stagedPersistedMap.get(name) ?? name, allowDomainMatch)
  }

  private async readField(entry: RawEntry, field: string | undefined, caller: string, signal: AbortSignal) {
    const result = await this.rpc(getSchema, 'get', {
      name: wireName(entry), ...(field ? { field, single: true } : {}), caller,
    }, signal)
    if (result.entryId !== entry.entryId || result.path !== entry.path) throw new DaemonRpcError('REVISION_CONFLICT')
    return result
  }

  get(params: Parameters<VaultClientLike['get']>[0], signal?: AbortSignal): Promise<DaemonGetResult> {
    return this.run(signal, async life => {
      const { name, sessionId } = params
      const field = params.field || undefined
      const publicName = field && publicFieldName(field)
      const staged = name.startsWith('sec_') ? this.ephemeral.get(name) : undefined
      if (staged) {
        if (sessionId !== staged.sessionId) throw new DaemonRpcError('ENTRY_NOT_FOUND')
        const current = await this.readStatus(life)
        if (current.lockEpoch !== staged.lockEpoch) {
          this.ephemeral.clear()
          throw new DaemonRpcError('ENTRY_NOT_FOUND')
        }
        if (this.ephemeral.get(name) !== staged) throw new DaemonRpcError('ENTRY_NOT_FOUND')
        if (publicName) {
          return singleField(name, name, staged.name, publicName,
            publicName === 'url' ? staged.baseUrl ?? staged.site : staged[publicName])
        }
        const requested = field?.toLowerCase()
        if (requested && ![staged.fieldId, 'password', 'api_key'].includes(requested)) throw new DaemonRpcError('FIELD_NOT_FOUND')
        return singleField(name, name, staged.name, staged.fieldId, staged.value.toString('utf8'))
      }
      if (this.ephemeral.has(name)) throw new DaemonRpcError('ENTRY_NOT_FOUND')
      const catalog = await this.listCatalog(life)
      const entry = this.target(catalog.entries, name, true)
      const projected = projectEntry(entry, catalog)
      const { entryId: id, alias, publicName: title, site, username, baseUrl, typed } = projected
      if (publicName) {
        const value = publicName === 'url' ? baseUrl ?? site : projected[publicName]
        return singleField(id, alias, title, publicName, value)
      }
      if (field?.toLowerCase() === EMPTY_FIELD) throw new DaemonRpcError('FIELD_NOT_FOUND')
      const caller = sanitizeCaller(params.caller)
      if (field) {
        const result = await this.readField(entry, field, caller, life)
        return { entryId: id, alias, name: title, field: result.field, value: result.value, fields: { [result.field]: result.value } }
      }
      const api = typed?.kind === 'api' ? typed : undefined
      const preferred = (api?.keys.find(key => key.keyId === api.defaultKeyId) ?? api?.keys[0])?.fieldId
      if (entry.fields.protected.includes(EMPTY_FIELD) && !projected.fields.length) throw new DaemonRpcError('FIELD_NOT_FOUND')
      let result
      try {
        result = await this.readField(entry, undefined, caller, life)
      } catch (error) {
        if (!preferred || !isRpcError(error, 'FIELD_NOT_FOUND')) throw error
        result = await this.readField(entry, preferred, caller, life)
      }
      const values = result.fields ?? { [result.field]: result.value }
      try {
        for (const key of api?.keys ?? []) {
          if (key.fieldId && !Object.hasOwn(values, key.fieldId)) {
            values[key.fieldId] = (await this.readField(entry, key.fieldId, caller, life)).value
          }
        }
        const resultField = preferred ?? result.field
        if (resultField === EMPTY_FIELD) throw new DaemonRpcError('FIELD_NOT_FOUND')
        const fields: SecretFields = { ...(username ? { username } : {}), ...(site ? { site } : {}), ...(baseUrl ? { baseUrl } : {}), ...values }
        delete fields[EMPTY_FIELD]
        return { entryId: id, alias, name: title, field: resultField, value: fields[resultField], fields }
      } finally {
        clearFields(values)
      }
    })
  }

  entriesList(params: Parameters<VaultClientLike['entriesList']>[0] = {}, signal?: AbortSignal): Promise<Page<UserEntryMetadata>> {
    return this.run(signal, async life => {
      const catalog = await this.listCatalog(life)
      const limit = params.limit ?? 100
      const start = params.cursor === undefined ? 0 : Number(params.cursor)
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(start) || start < 0
        || (params.cursor !== undefined && !/^\d+$/.test(params.cursor))) throw new DaemonRpcError('INVALID_PARAMS')
      const end = start + limit
      return { revision: catalog.revision, items: catalog.entries.slice(start, end).map(entry => projectEntry(entry, catalog)),
        ...(end < catalog.entries.length ? { nextCursor: String(end) } : {}) }
    })
  }

  entriesGet(params: Parameters<VaultClientLike['entriesGet']>[0], signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.run(signal, async life => {
      const catalog = await this.listCatalog(life)
      return projectEntry(this.target(catalog.entries, params.entryId), catalog)
    })
  }

  private async write(
    catalog: Catalog, changes: WireChanges, caller: string, signal: AbortSignal, previous?: RawEntry, expectedRevision?: string,
  ): Promise<UserEntryMetadata> {
    let written: z.infer<typeof mutatedEntrySchema>
    try {
      written = await this.rpc(mutatedEntrySchema, previous ? 'edit' : 'add', {
        ...changes, ...(previous ? { name: wireName(previous), expectedEntryId: previous.entryId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}), caller,
      }, signal)
    } catch (error) {
      if (isRpcError(error, 'AMBIGUOUS_ENTRY')) throw new DaemonRpcError('REVISION_CONFLICT')
      throw error
    }
    if (previous && entryId(previous) !== entryId(written)) {
      for (const [handle, id] of this.stagedPersistedMap) {
        if (id === entryId(previous)) this.stagedPersistedMap.set(handle, entryId(written))
      }
    }
    return projectEntry(written, this.catalogFrom([written], written.revision, catalog))
  }

  entriesCreate(params: Record<string, unknown>, signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.run(signal, async life => {
      const catalog = await this.listCatalog(life)
      const expectedRevision = optionalString(params.expectedRevision)
      assertRevision(catalog.revision, expectedRevision)
      const { caller, ...input } = params
      const actor = sanitizeCaller(optionalString(caller) ?? 'dsh-ui')
      const typed = input.kind === undefined ? undefined : parsed(TypedCreateSchema, {
        ...input, expectedRevision: input.expectedRevision ?? catalog.revision,
      })
      const values: SecretFields = Object.create(null)
      try {
        if (input.policy !== undefined || typed?.level === 'request') throw new DaemonRpcError('NOT_IMPLEMENTED')
        const layout: Layout = {}
        const fields = parsed(untypedFieldsSchema, input.fields ?? input.values) ?? {}
        const category = typed?.kind ?? categoryOf(optionalString(input.category))
        const name = typed?.name ?? optionalString(input.name)
        const username = typed ? typed.username : optionalString(input.username ?? fields.username)
        const site = typed ? typed.site : parsed(z.string().nullish(), input.site === undefined ? fields.site : input.site)
        const baseUrl = typed?.kind === 'api' ? typed.baseUrl
          : parsed(z.string().nullish(), input.baseUrl === undefined ? fields.baseUrl ?? fields.base_url : input.baseUrl)
        const description = typed?.description ?? optionalString(input.description) ?? ''
        const { alias, wireAlias, layoutAlias } = writeAlias(catalog.entries, optionalString(input.alias), [name ?? '', site ?? '', 'entry'])
        layout.alias = layoutAlias
        const url = updateAddress(layout, site, baseUrl) ?? fields.url
        if (typed?.kind === 'account') {
          values.password = typed.password
          const targets = summarizeTargets(typed.targets)
          if (targets?.length) layout.fieldTargets = { password: targets }
        } else if (typed?.kind === 'api') {
          layout.keys = typed.keys.map(({ label, value, targets }, index) => {
            const fieldId = suggestedField(label, index + 1, Object.keys(values))
            values[fieldId] = value
            return { fieldId, label, targets: summarizeTargets(targets?.length ? targets : undefined) }
          })
        } else {
          for (const [field, value] of Object.entries(fields)) {
            if (!publicField.test(field)) values[field] = value
          }
        }
        assertSecretIds(Object.keys(values))
        const wire = fieldsForWrite(values)
        try {
          return await this.write(catalog, {
            alias: wireAlias, category, title: safeTitle(catalog.entries, name ?? alias, alias, username ?? undefined),
            username: username ?? undefined, url,
            notes: wireNotes(description, { ...layout, stored: Object.keys(wire) }),
            fields: wire,
          }, actor, life, undefined, expectedRevision)
        } finally {
          clearFields(wire)
        }
      } finally {
        clearFields(values)
        if (typed?.kind === 'account') typed.password = ''
        if (typed?.kind === 'api') typed.keys.length = 0
      }
    })
  }

  private metadataChanges(
    catalog: Catalog, entry: RawEntry, input: {
      name?: string; alias?: string; category?: string
      username?: string | null; site?: string | null; baseUrl?: string | null
    }, layout: Layout,
  ): WireChanges {
    const { name, category, username, site, baseUrl } = input
    const currentAlias = entryAlias(entry)
    const alias = input.alias === undefined || input.alias === currentAlias
      ? undefined : writeAlias(catalog.entries, input.alias, [], entry)
    if (alias) layout.alias = alias.layoutAlias
    const url = entry.fields.protected.includes('url')
      ? protectedValue(site || baseUrl) : updateAddress(layout, site, baseUrl, entry.url)
    return {
      alias: alias?.wireAlias, category: category === categoryOf(entry.category) ? undefined : category, url,
      username: entry.fields.protected.includes('username') ? protectedValue(username) : username === null ? '' : username,
      title: name === undefined ? undefined : safeTitle(catalog.entries, name, alias?.alias ?? currentAlias, username ?? entry.username, entry),
    }
  }

  private async applyApiOps(
    entry: RawEntry, ops: ApiOp[], layout: Layout, caller: string, signal: AbortSignal,
  ): Promise<SecretFields | undefined> {
    const oldKeys = apiKeys(entry, secretIds(entry), layout)
    const targets = new Map(layout.keys?.map(key => [key.fieldId, key.targets]))
    const originalKeys = oldKeys.keys.map(key => ({
      keyId: key.keyId, fieldId: key.fieldId!, label: key.label, targets: targets.get(key.fieldId!),
    }))
    const state = originalKeys.map(key => ({ ...key }))
    const original = new Set(state.map(key => key.fieldId))
    const stored = storedFields(entry, layout)
    const reserved = new Set(entry.fields.protected)
    const updates: SecretFields = Object.create(null)
    const originalDefault = state.find(key => key.keyId === oldKeys.defaultKeyId)?.fieldId
    let defaultField = originalDefault
    let defaultCleared = layout.defaultField === null
    let rewrite = false
    function findKey(id: string) {
      const key = state.find(item => item.keyId === id)
      if (!key) throw new DaemonRpcError('INVALID_PARAMS')
      return key
    }
    try {
      for (const op of ops) {
        switch (op.op) {
          case 'add': {
            const fieldId = suggestedField(op.label, state.length + 1, reserved)
            reserved.add(fieldId)
            state.push({ keyId: deterministicUuid('passbridge-key', entryId(entry) + ':' + fieldId), fieldId, label: op.label,
              targets: summarizeTargets(op.targets) })
            updates[fieldId] = op.value
            rewrite = true
            break
          }
          case 'edit': {
            const key = findKey(op.keyId)
            if (op.label !== undefined) key.label = op.label
            if (op.targets !== undefined) {
              key.targets = summarizeTargets(op.targets.length || layout.fieldTargets?.[key.fieldId]?.length ? op.targets : undefined)
            }
            if (op.value !== undefined) {
              if (original.has(key.fieldId) && !stored?.includes(key.fieldId)) throw new DaemonRpcError('NOT_IMPLEMENTED')
              updates[key.fieldId] = op.value
              rewrite = true
            }
            break
          }
          case 'remove': {
            const key = findKey(op.keyId)
            if (original.has(key.fieldId) && !stored?.includes(key.fieldId)) throw new DaemonRpcError('NOT_IMPLEMENTED')
            state.splice(state.indexOf(key), 1)
            delete updates[key.fieldId]
            if (defaultField === key.fieldId) defaultField = undefined
            rewrite = true
            break
          }
          case 'reorder': {
            const order = op.keyIds.map(findKey)
            if (order.length !== state.length || new Set(order).size !== state.length) throw new DaemonRpcError('INVALID_PARAMS')
            state.splice(0, state.length, ...order)
            break
          }
          case 'default':
            defaultField = op.keyId === null ? undefined : findKey(op.keyId).fieldId
            defaultCleared = op.keyId === null
            break
        }
      }
      if (!state.length || state.length > 32) throw new DaemonRpcError('INVALID_PARAMS')
      if (rewrite && !stored) {
        // The public list cannot distinguish a native KDBX attribute from a PassBridge wrapped field.
        throw new DaemonRpcError('NOT_IMPLEMENTED')
      }
      if (!isDeepStrictEqual(state, originalKeys)) layout.keys = state.map(({ fieldId, label, targets }) => ({ fieldId, label, targets }))
      if (defaultField !== originalDefault || defaultCleared !== (layout.defaultField === null)) {
        layout.defaultField = defaultCleared ? null : defaultField
      }
      let wire: SecretFields | undefined
      if (rewrite) {
        const values: SecretFields = Object.create(null)
        try {
          for (const key of state) {
            if (Object.hasOwn(updates, key.fieldId)) values[key.fieldId] = updates[key.fieldId]!
            else if (stored?.includes(key.fieldId)) values[key.fieldId] = (await this.readField(entry, key.fieldId, caller, signal)).value
          }
          wire = fieldsForWrite(values)
          updateStoredLayout(layout, stored, wire)
        } finally {
          if (wire !== values) clearFields(values)
        }
      }
      return wire
    } finally {
      clearFields(updates)
    }
  }

  private async applyPatch(
    entry: RawEntry, patch: NonNullable<z.infer<typeof updateSchema>['patch']>, changes: WireChanges,
    layout: Layout, caller: string, signal: AbortSignal,
  ): Promise<void> {
    assertSecretIds(patch.map(item => item.fieldId))
    const indexes = new Map(entry.fields.protected.map(field => [field.toLowerCase(), field]))
    const stored = storedFields(entry, layout)
    const changed = new Map(patch.map(item => [indexes.get(item.fieldId.toLowerCase()) ?? item.fieldId, item]))
    const values: SecretFields = Object.create(null)
    try {
      const removed = new Set<string>()
      for (const [field, item] of changed) {
        if (indexes.has(field.toLowerCase()) && !stored?.includes(field)) throw new DaemonRpcError('NOT_IMPLEMENTED')
        if (item.op === 'set') values[field] = item.value
        else if (stored?.includes(field)) removed.add(field)
      }
      if (!Object.keys(values).length && !removed.size) return
      if (entry.fields.protected.includes('notes')
        && (!stored || removed.size || Object.keys(values).some(field => !stored.includes(field)))) {
        throw new DaemonRpcError('NOT_IMPLEMENTED')
      }
      if (stored) {
        for (const field of stored) {
          if (field !== EMPTY_FIELD && !changed.has(field)) {
            values[field] = (await this.readField(entry, field, caller, signal)).value
          }
        }
        changes.fields = fieldsForWrite(values)
        updateStoredLayout(layout, stored, changes.fields)
      } else {
        changes.patchFields = fieldsForWrite(values)
      }
      if (removed.size) {
        layout.keys = layout.keys?.filter(key => !removed.has(key.fieldId))
        if (layout.fieldTargets) {
          const remaining = Object.entries(layout.fieldTargets).filter(([field]) => !removed.has(field))
          layout.fieldTargets = remaining.length ? Object.fromEntries(remaining) : undefined
        }
      }
    } finally {
      if (changes.fields !== values && changes.patchFields !== values) clearFields(values)
    }
  }

  entriesUpdate(params: Record<string, unknown>, signal?: AbortSignal): Promise<UserEntryMetadata> {
    return this.run(signal, async life => {
      if (params.allowPrivateOrigin === true) throw new DaemonRpcError('NOT_IMPLEMENTED')
      const { caller, allowPrivateOrigin: _privateOrigin, ...data } = params
      const input = parsed(updateSchema, data)
      const catalog = await this.listCatalog(life)
      assertRevision(catalog.revision, input.expectedRevision)
      const entry = this.target(catalog.entries, input.entryId)
      const blankProtectedBaseUrl = data.kind === 'api' && input.baseUrl === '' && entry.fields.protected.includes('url')
      const typed = data.kind === undefined ? undefined : parsed(TypedUpdateSchema, {
        ...data, expectedRevision: input.expectedRevision ?? catalog.revision,
        ...(blankProtectedBaseUrl ? { baseUrl: undefined } : {}),
      })
      if (typed && typed.kind !== categoryOf(entry.category)) throw new DaemonRpcError('INVALID_PARAMS')
      const actor = sanitizeCaller(optionalString(caller) ?? 'dsh-ui')
      const notes = entryNotes(entry.notes)
      const layout: Layout = { ...notes.layout }
      const changes = this.metadataChanges(catalog, entry, { ...input, baseUrl: typed?.kind === 'api' ? typed.baseUrl : input.baseUrl }, layout)
      try {
        if (typed?.level === 'request') throw new DaemonRpcError('NOT_IMPLEMENTED')
        if (typed?.kind === 'account' && typed.targets !== undefined) {
          const field = secretIds(entry).find(id => id.toLowerCase() === 'password') ?? 'password'
          const fieldTargets = { ...layout.fieldTargets }
          if (typed.targets.length) {
            if (!entry.fields.protected.includes(field) && typed.password === undefined) throw new DaemonRpcError('INVALID_PARAMS')
            fieldTargets[field] = summarizeTargets(typed.targets)!
          } else {
            delete fieldTargets[field]
          }
          layout.fieldTargets = Object.keys(fieldTargets).length ? fieldTargets : undefined
        }
        if (typed?.kind === 'api' && typed.ops.length) {
          changes.fields = await this.applyApiOps(entry, typed.ops, layout, actor, life)
        } else if (typed?.kind === 'account' && typed.password !== undefined) {
          await this.applyPatch(entry, [{ op: 'set', fieldId: 'password', value: typed.password }], changes, layout, actor, life)
        } else if (input.patch) {
          await this.applyPatch(entry, input.patch, changes, layout, actor, life)
        }
        updateNotes(entry, changes, notes, layout, input.description)
        if (entry.fields.protected.includes('notes') && changes.fields) {
          const password = changes.fields.password
          if (Object.keys(changes.fields).length !== 1 || password === undefined || password.startsWith(WRAPPED_FIELDS_PREFIX)) {
            throw new DaemonRpcError('NOT_IMPLEMENTED')
          }
          // Let PassBridge preserve wrapped fields if the protected Notes hides their index.
          changes.patchFields = changes.fields
          changes.fields = undefined
        }
        return await this.write(catalog, changes, actor, life, entry, input.expectedRevision ?? catalog.revision)
      } finally {
        if (changes.fields) clearFields(changes.fields)
        if (changes.patchFields) clearFields(changes.patchFields)
        if (typed?.kind === 'api') typed.ops.length = 0
        if (typed?.kind === 'account') typed.password = undefined
        if (input.patch) input.patch.length = 0
      }
    })
  }

  entriesDelete(params: Parameters<VaultClientLike['entriesDelete']>[0], signal?: AbortSignal): ReturnType<VaultClientLike['entriesDelete']> {
    return this.run(signal, async life => {
      const catalog = await this.listCatalog(life)
      assertRevision(catalog.revision, params.expectedRevision)
      const entry = this.target(catalog.entries, params.entryId)
      const id = entryId(entry)
      let deleted: z.infer<typeof deletedSchema>
      try {
        deleted = await this.rpc(deletedSchema, 'delete', {
          name: wireName(entry), expectedEntryId: entry.entryId, expectedRevision: params.expectedRevision ?? catalog.revision,
          caller: sanitizeCaller(params.caller ?? 'dsh-ui'),
        }, life)
      } catch (error) {
        if (isRpcError(error, 'AMBIGUOUS_ENTRY')) throw new DaemonRpcError('REVISION_CONFLICT')
        throw error
      }
      for (const [handle, target] of this.stagedPersistedMap) {
        if (target === id) this.stagedPersistedMap.delete(handle)
      }
      return { entryId: id, deleted: true, revision: deleted.revision }
    })
  }

  entriesUpsertMeta(input: UpsertEntryMetaInput & { caller?: string }, signal?: AbortSignal): Promise<UpsertedEntryMeta> {
    return this.run(signal, async life => {
      if (this.ephemeral.get(input.target)) throw new DaemonRpcError('EPHEMERAL_SECRET')
      const catalog = await this.listCatalog(life)
      assertRevision(catalog.revision, input.expectedRevision)
      const entry = this.target(catalog.entries, input.target)
      const notes = entryNotes(entry.notes)
      const layout: Layout = { ...notes.layout }
      const changes = this.metadataChanges(catalog, entry, input, layout)
      updateNotes(entry, changes, notes, layout, input.description)
      const saved = await this.write(catalog, changes,
        sanitizeCaller(input.caller ?? 'dsh-ai'), life, entry, input.expectedRevision ?? catalog.revision)
      return { ...listRow(saved), revision: saved.revision }
    })
  }

  secretsStage(input: StageSecretInput & { caller?: string }, signal?: AbortSignal): Promise<StagedSecret> {
    return this.run(signal, async life => {
      if (input.alias !== undefined) parsed(AliasSchema, input.alias)
      let secretId: string
      do { secretId = 'sec_' + randomBytes(6).toString('hex') }
      while (this.ephemeral.has(secretId) || this.stagedPersistedMap.has(secretId))
      const category = input.category ?? 'api'
      const fieldId = category === 'account' ? 'password' : 'api_key'
      if (!input.persist) {
        const current = await this.readStatus(life)
        if (life.aborted) throw new DaemonRpcError('OPERATION_CANCELLED')
        const name = input.name ?? input.alias ?? secretId
        this.ephemeral.put(secretId, {
          lockEpoch: current.lockEpoch, sessionId: input.sessionId, name, fieldId, value: Buffer.from(input.value, 'utf8'),
          username: input.username, site: normalizedSite(input.site ?? input.baseUrl ?? ''), baseUrl: input.baseUrl,
        })
        return { secretId, persisted: false, alias: secretId, name, category }
      }
      const catalog = await this.listCatalog(life)
      const { alias, wireAlias, layoutAlias } = writeAlias(catalog.entries, input.alias, [input.name ?? '', input.site ?? '', secretId])
      const name = input.name ?? alias
      const fields = fieldsForWrite({ [fieldId]: input.value })
      const layout: Layout = { alias: layoutAlias, stored: Object.keys(fields) }
      try {
        const saved = await this.write(catalog, {
          title: safeTitle(catalog.entries, name, alias, input.username), alias: wireAlias, category, username: input.username,
          url: updateAddress(layout, input.site, input.baseUrl), notes: wireNotes(input.description ?? '', layout), fields,
        }, sanitizeCaller(input.caller ?? 'dsh-ui'), life)
        if (!this.lifetime.signal.aborted) this.stagedPersistedMap.set(secretId, saved.entryId)
        return { secretId, persisted: true, entryId: saved.entryId, alias: saved.alias, name: saved.publicName, category, revision: saved.revision }
      } finally {
        clearFields(fields)
      }
    })
  }

  fieldsReveal(params: Parameters<VaultClientLike['fieldsReveal']>[0], signal?: AbortSignal): ReturnType<VaultClientLike['fieldsReveal']> {
    return this.run(signal, async life => {
      const { ref, entryId: id, fieldId } = parseRef(parsed(RefSchema, params.ref, 'INVALID_REFERENCE'))
      const catalog = await this.listCatalog(life)
      const entry = this.target(catalog.entries, id)
      if (!secretIds(entry).includes(fieldId)) throw new DaemonRpcError('FIELD_NOT_FOUND')
      const result = await this.readField(entry, fieldId, sanitizeCaller(params.caller ?? 'dsh-ui'), life)
      return { ref, value: result.value, concealAfterMs: 10000 }
    })
  }

  fieldsCopy(params: Parameters<VaultClientLike['fieldsCopy']>[0], signal?: AbortSignal): ReturnType<VaultClientLike['fieldsCopy']> {
    return this.fieldsReveal(params, signal)
  }

  lock(params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.run(signal, async life => {
      const raw = await this.rpc(statusSchema, 'lock', {
        expectedRevision: optionalString(params.expectedRevision), caller: sanitizeCaller(optionalString(params.caller) ?? 'dsh-ui'),
      }, life)
      this.ephemeral.clear()
      return this.projectStatus(raw)
    })
  }

  unlock(params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.run(signal, async life => {
      const raw = await this.rpc(statusSchema, 'unlock', {
        password: optionalString(params.masterPassword ?? params.password),
        expectedRevision: optionalString(params.expectedRevision), caller: sanitizeCaller(optionalString(params.caller) ?? 'dsh-ui'),
      }, life)
      return this.projectStatus(raw)
    })
  }

  async setup(_params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<DaemonStatusResult> {
    const raw = await this.status(signal)
    throw new DaemonRpcError(raw.configured ? 'REVISION_CONFLICT' : 'NOT_IMPLEMENTED')
  }

  rebindMaster(params: Record<string, unknown>, signal?: AbortSignal): Promise<DaemonStatusResult> {
    return this.run(signal, async life => {
      const password = optionalString(params.masterPassword)
      if (password === undefined) throw new DaemonRpcError('INVALID_PARAMS')
      const raw = await this.rpc(statusSchema, 'unlock', {
        password, saveToKeyring: true, expectedRevision: optionalString(params.expectedRevision),
        caller: sanitizeCaller(optionalString(params.caller) ?? 'dsh-ui'),
      }, life)
      return this.projectStatus(raw)
    })
  }

  auditQuery(params: DaemonAuditQueryParams = {}, signal?: AbortSignal): Promise<{ items: DaemonAuditRow[]; revision: string }> {
    return this.run(signal, async life => {
      const raw = await this.rpc(auditSchema, 'audit', { limit: AUDIT_LIMIT }, life)
      const offset = params.offset ?? 0
      const limit = params.limit ?? 100
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > AUDIT_LIMIT || !Number.isSafeInteger(offset) || offset < 0) {
        throw new DaemonRpcError('INVALID_PARAMS')
      }
      const operations: Record<string, string> = { add: 'entries.create', edit: 'entries.update', delete: 'entries.delete' }
      const seen = new Map<string, number>()
      const items: DaemonAuditRow[] = raw.map(row => {
        const action = Object.hasOwn(operations, row.operation) ? operations[row.operation]! : row.operation
        const identity = row.entry ? this.auditEntries.get(row.entry) : undefined
        const rawId = EntryIdSchema.safeParse(row.entry)
        const ok = row.result === 'OK'
        const event = sha256(JSON.stringify(row)).slice(0, 24)
        const occurrence = (seen.get(event) ?? 0) + 1
        seen.set(event, occurrence)
        return {
          id: event + ':' + occurrence, timestamp: row.timestamp, caller: row.caller, action, eventType: action,
          outcome: ok ? 'success' : 'failure', ok, entryId: identity?.entryId ?? (rawId.success ? rawId.data : undefined),
          alias: identity?.alias, category: identity?.category, field: FieldIdSchema.safeParse(row.field).data, resultCode: row.result,
        }
      })
      return {
        items: items.reverse().filter(row =>
          (!params.eventType || row.eventType === params.eventType)
          && (!params.outcome || row.outcome === params.outcome)
          && (!params.category || row.category === categoryOf(params.category))
          && (!params.entryId || row.entryId === params.entryId)
          && (!params.caller || row.caller === sanitizeCaller(params.caller))).slice(offset, offset + limit),
        revision: 'pb-audit-' + sha256(JSON.stringify(raw)).slice(0, 12),
      }
    })
  }

  dispose(): void {
    this.lifetime.abort()
    this.pending = Promise.resolve()
    this.ephemeral.dispose()
    this.stagedPersistedMap.clear()
    this.auditEntries.clear()
  }
}
