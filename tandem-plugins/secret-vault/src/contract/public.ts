import type { TypedEntry } from './entries.ts'
import { z } from 'zod'
import { AudienceSchema, CategorySchema, EntryIdSchema, FieldIdSchema, LevelSchema, RefSchema, RevisionSchema, ErrorCodeSchema, RFC3339Schema } from './common.ts'
import { TargetSummarySchema } from './targets.ts'

/** Model list projection. No stable IDs, policy metadata or values. */
export const PublicDiscoveryEntrySchema = z.strictObject({ name: z.string(), description: z.string() })

/** Legacy list-row reader; never used for new model discovery. */
export const EligibilitySchema = z.strictObject({
  usable: z.boolean(), requestable: z.boolean(), reason: ErrorCodeSchema.optional(), grantId: z.string().optional(),
})
const PublicFieldBase = { fieldId: FieldIdSchema, ref: RefSchema, eligibility: EligibilitySchema, targets: z.array(TargetSummarySchema) }
/** Only this explicitly visible variant can carry an AI-visible value. */
export const PublicFieldSchema = z.union([
  z.strictObject({ ...PublicFieldBase, level: z.literal('visible'), visibleValue: z.string().optional() }),
  z.strictObject({ ...PublicFieldBase, level: z.enum(['self', 'request', 'manual']) }),
])
export const PublicEntrySchema = z.strictObject({
  entryId: EntryIdSchema, alias: z.string().min(1), publicName: z.string(), publicPurpose: z.string().optional(),
  category: CategorySchema, audience: AudienceSchema, revision: RevisionSchema,
  fields: z.array(PublicFieldSchema), unavailableReason: ErrorCodeSchema.optional(),
}).superRefine((entry, ctx) => {
  if (entry.audience === 'program-only' && entry.fields.length !== 0)
    ctx.addIssue({ code: 'custom', path: ['fields'], message: 'AI metadata for program-only entries must omit fields and all values' })
  if (entry.fields.length > 0 && entry.fields.every(field => field.level === 'manual'))
    ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Manual-only AI entries expose minimal entry metadata, not field details' })
})
export type PublicEntry = z.infer<typeof PublicEntrySchema>
export type PublicField = z.infer<typeof PublicFieldSchema>
/** User-only metadata contains ACL and login status, but no field values. */
export interface UserEntryMetadata {
  /** Daemon entries may carry categories outside {@link CategorySchema}, such as CLI-created `generic`. */
  entryId: string; alias: string; category: z.infer<typeof CategorySchema> | (string & {}); audience: z.infer<typeof AudienceSchema>
  publicName: string; publicPurpose?: string; revision: string; ownerProgram?: string
  /** Top-level public identity reported by the daemon for typed and untyped entries alike. */
  site?: string; username?: string; baseUrl?: string
  fields: Array<{ fieldId: string; ref: string; level: z.infer<typeof LevelSchema>; targets: z.infer<typeof TargetSummarySchema>[]; programAccess: Record<string, Array<'read' | 'write'>> }>
  typed?: TypedEntry
  loginStatus?: { expiresAt?: string; refreshedAt?: string; resultCode?: string }
}
export const AuditEventSchema = z.strictObject({
  eventId: z.string().min(1), time: RFC3339Schema,
  kind: z.enum(['grant.created', 'grant.revoked', 'grant.consumed', 'use', 'denial', 'policy.changed', 'vault.state', 'program.read', 'program.write', 'migration']),
  actorKind: z.enum(['user', 'ai', 'program', 'system']),
  sessionId: z.string().optional(), rootSessionId: z.string().optional(), programId: z.string().optional(),
  entryId: EntryIdSchema.optional(), fieldIds: z.array(FieldIdSchema), purposeId: z.string().optional(),
  purpose: z.string().optional(), grantId: z.string().optional(), operationId: z.string().optional(),
  target: TargetSummarySchema.optional(), resultCode: z.union([z.literal('OK'), ErrorCodeSchema]),
  revision: RevisionSchema.optional(), acknowledged: z.boolean().optional(),
})
export type AuditEvent = z.infer<typeof AuditEventSchema>
export const AuditQuerySchema = z.strictObject({
  from: RFC3339Schema.optional(), to: RFC3339Schema.optional(), entryId: EntryIdSchema.optional(),
  sessionId: z.string().optional(), includeDescendants: z.boolean().optional(), actorKind: AuditEventSchema.shape.actorKind.optional(),
  programId: z.string().optional(), resultCode: AuditEventSchema.shape.resultCode.optional(), denialsOnly: z.boolean().optional(),
  cursor: z.string().optional(), limit: z.number().int().min(1).max(100).default(30),
})
export type AuditQuery = z.infer<typeof AuditQuerySchema>
export interface PolicyChangeFieldState {
  level: z.infer<typeof LevelSchema>; targets: z.infer<typeof TargetSummarySchema>[]
  audience?: z.infer<typeof AudienceSchema>; programAccess?: Record<string, Array<'read' | 'write'>>
}
export interface PolicyChange {
  changeId: string; beforeRevision: string; afterRevision: string; time: string
  source: { kind: 'external-file' } | { kind: 'host-write'; sessionId?: string }
  changes: Array<{ ref: string; before?: PolicyChangeFieldState; after?: PolicyChangeFieldState }>
  acknowledged: boolean
}
