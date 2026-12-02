import { z } from 'zod'

export const CONTRACT_VERSION = 1 as const
export const LEVELS = ['visible', 'self', 'request', 'manual'] as const
export const LEVEL_LABELS = { visible: '可见', self: '自用', request: '申请', manual: '仅人工' } as const
export const AUDIENCES = ['ai-and-program', 'program-only'] as const
export const CATEGORIES = ['account', 'api', 'login'] as const
export const ERROR_CODES = [
  'VAULT_LOCKED', 'VAULT_UNAVAILABLE', 'FIELD_NOT_FOUND', 'MANUAL_ONLY', 'PROGRAM_ONLY',
  'GRANT_REQUIRED', 'USER_CONFIRMATION_REQUIRED', 'UPGRADE_REAPPROVAL_REQUIRED', 'GRANT_EXPIRED', 'GRANT_REVOKED', 'GRANT_SCOPE_MISMATCH', 'USER_DENIED', 'TARGET_NOT_ALLOWED',
  'UNSUPPORTED_EXECUTION_TARGET', 'REDACTION_UNAVAILABLE', 'REVISION_CONFLICT',
  'EXECUTION_CAPABILITY_DENIED', 'PAGE_QUARANTINED',
  'KEYRING_UNAVAILABLE', 'KEYRING_LOCKED', 'MASTER_NOT_CONFIGURED', 'INVALID_MASTER',
  'NOT_READY', 'INVALID_CONFIG', 'INVALID_REFERENCE', 'INVALID_REQUEST', 'ENTRY_NOT_FOUND', 'ENTRY_SELECTION_REQUIRED',
  'PROGRAM_ACCESS_DENIED', 'USER_CHANNEL_REQUIRED', 'EXTERNAL_EDIT_ACTIVE', 'MAPPING_CONFLICT', 'RECOVERY_REQUIRED',
  'FIELD_TOO_LARGE', 'REQUEST_ID_CONFLICT', 'REQUEST_ALREADY_CONSUMED', 'OPERATION_CANCELLED',
  'OPERATION_TIMEOUT', 'SUDO_AUTHENTICATION_FAILED', 'EXECUTION_FAILED', 'EXECUTION_RESULT_UNKNOWN', 'LOGIN_STATE_NOT_PERSISTED',
  'PRIVATE_ORIGIN_REAUTH_REQUIRED', 'PRIVATE_ORIGIN_REAUTH_THROTTLED', 'MIGRATION_CONFIRMATION_REQUIRED', 'MIGRATION_SOURCE_CONFLICT', 'NOT_IMPLEMENTED',
] as const
export const VAULT_STATUS_CODES = [
  'READY', 'NOT_READY', 'VAULT_LOCKED', 'VAULT_UNAVAILABLE', 'KEYRING_UNAVAILABLE',
  'KEYRING_LOCKED', 'MASTER_NOT_CONFIGURED', 'INVALID_MASTER', 'EXTERNAL_EDIT_ACTIVE',
  'MAPPING_CONFLICT', 'RECOVERY_REQUIRED', 'REDACTION_UNAVAILABLE', 'INVALID_CONFIG',
] as const
export const EntryIdSchema = z.uuid()
export const FieldIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]*$/)
export const RevisionSchema = z.string().min(1)
export const RequestIdSchema = z.string().min(1).max(128)
export const PurposeIdSchema = z.string().min(1).max(128)
export const LevelSchema = z.enum(LEVELS)
export const AudienceSchema = z.enum(AUDIENCES)
export const CategorySchema = z.enum(CATEGORIES)
export const ErrorCodeSchema = z.enum(ERROR_CODES)
export const VaultStatusCodeSchema = z.enum(VAULT_STATUS_CODES)
export type EntryId = z.infer<typeof EntryIdSchema>
export type FieldId = z.infer<typeof FieldIdSchema>
export type Revision = z.infer<typeof RevisionSchema>
export type Level = z.infer<typeof LevelSchema>
export type Audience = z.infer<typeof AudienceSchema>
export type Category = z.infer<typeof CategorySchema>
export type ErrorCode = z.infer<typeof ErrorCodeSchema>
export type VaultStatusCode = z.infer<typeof VaultStatusCodeSchema>

/** Strict, calendar-valid RFC3339 absolute time; Z is the zero-offset designator. */
export const RFC3339Schema = z.string().refine(value => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (!m) return false
  const [, y, mo, d, h, mi, s, zone, , oh, om] = m
  const year = Number(y), month = Number(mo), day = Number(d)
  const days = new Date(Date.UTC(year === 0 ? 400 : year, month, 0)).getUTCDate()
  return month >= 1 && month <= 12 && day >= 1 && day <= days && Number(h) <= 23
    && Number(mi) <= 59 && Number(s) <= 59 && (zone === 'Z' || (Number(oh) <= 23 && Number(om) <= 59))
    && Number.isFinite(Date.parse(value))
}, 'Expected calendar-valid RFC3339 with explicit Z or ±HH:MM offset')
export const RefSchema = z.string().refine(value => {
  const m = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(value)
  return !!m && EntryIdSchema.safeParse(m[1]).success && FieldIdSchema.safeParse(m[2]).success
}, 'Expected vault://<entryUUID>/<fieldId>')
export type VaultRef = z.infer<typeof RefSchema>
/** Parse a canonical field reference. Aliases are resolved separately, never stored in grants. */
export function parseRef(value: unknown): { ref: VaultRef; entryId: EntryId; fieldId: FieldId } {
  const ref = RefSchema.parse(value)
  const [, entryId, fieldId] = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(ref)!
  return { ref, entryId, fieldId }
}
export function formatRef(entryId: EntryId, fieldId: FieldId): VaultRef {
  return RefSchema.parse(`vault://${entryId}/${fieldId}`)
}
export const VaultErrorSchema = z.strictObject({ code: ErrorCodeSchema, refs: z.array(RefSchema), remedy: z.string() })
export type VaultErrorDTO = z.infer<typeof VaultErrorSchema>
/** Never retain raw exceptions or secret-bearing cause chains. */
export class VaultError extends Error {
  constructor(readonly code: ErrorCode, readonly refs: readonly VaultRef[] = [], private readonly safeReason?: string) {
    super(safeReason ? `${code}: ${safeReason}` : code); this.name = 'VaultError'
  }
  toDTO(): VaultErrorDTO { return { code: this.code, refs: [...this.refs], remedy: this.safeReason ?? this.code } }
}
export const VaultStatusSchema = z.strictObject({
  configured: z.boolean(), available: z.boolean(), ready: z.boolean(), status: VaultStatusCodeSchema,
  revision: RevisionSchema, externalEdit: z.boolean(), writingPaused: z.boolean(),
})
export type VaultStatus = z.infer<typeof VaultStatusSchema>
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(z.string(), JsonValueSchema),
]))
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type Disposer = () => void
