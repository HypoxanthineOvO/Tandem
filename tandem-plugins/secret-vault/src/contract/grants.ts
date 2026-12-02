import { z } from 'zod'
import { RefSchema, RFC3339Schema, RequestIdSchema, PurposeIdSchema, RevisionSchema } from './common.ts'
import { TargetSummarySchema } from './targets.ts'

export const GrantTermSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('session') }),
  z.strictObject({ kind: z.literal('once') }),
  z.strictObject({ kind: z.literal('until'), expires_at: RFC3339Schema }),
])
export type GrantTerm = z.infer<typeof GrantTermSchema>
/** Missing term defaults to session. Mixed flags/unknown fields reject instead of being ignored. */
export function parseGrantTerm(value: unknown = { kind: 'session' }): GrantTerm { return GrantTermSchema.parse(value) }
export const GrantFlagsSchema = z.strictObject({ session: z.literal(true).optional(), once: z.literal(true).optional(), until: RFC3339Schema.optional() })
  .refine(v => [v.session, v.once, v.until].filter(x => x !== undefined).length <= 1, 'Grant terms are mutually exclusive')
export function parseGrantFlags(value: unknown): GrantTerm {
  const flags = GrantFlagsSchema.parse(value)
  return flags.until !== undefined ? { kind: 'until', expires_at: flags.until } : flags.once ? { kind: 'once' } : { kind: 'session' }
}
export const GrantSchema = z.strictObject({
  grantId: z.string().min(1), requestId: RequestIdSchema, purposeId: PurposeIdSchema, purpose: z.string().min(1),
  rootSessionId: z.string().min(1), includeDescendants: z.literal(true), refs: z.array(RefSchema).min(1),
  term: GrantTermSchema, createdAt: RFC3339Schema, revision: RevisionSchema, policyRevision: RevisionSchema,
  status: z.enum(['active', 'reserved', 'consumed', 'revoked', 'expired']),
  target: TargetSummarySchema.optional(), operationDigest: z.string().min(1).optional(),
  revokedAt: RFC3339Schema.optional(), reservedByRequestId: RequestIdSchema.optional(), consumedByRequestId: RequestIdSchema.optional(),
})
export type Grant = z.infer<typeof GrantSchema>
export const GrantSummarySchema = GrantSchema.omit({ reservedByRequestId: true, consumedByRequestId: true })
export type GrantSummary = z.infer<typeof GrantSummarySchema>
export const GrantCreateSchema = z.strictObject({
  requestId: RequestIdSchema, expectedRevision: RevisionSchema, refs: z.array(RefSchema).min(1),
  purpose: z.string().min(1), purposeId: PurposeIdSchema, term: GrantTermSchema.default({ kind: 'session' }),
  target: TargetSummarySchema.optional(), operationDigest: z.string().optional(), cardRef: z.string().optional(),
  /** Required by business validation when cardRef is present; NOT the grants-service CAS token. */
  expectedCardRevision: RevisionSchema.optional(),
})
export type GrantCreate = z.infer<typeof GrantCreateSchema>
export interface GrantReservation {
  readonly reservationId: string
  /** Absent for self-only uses; the uses-table requestId reservation still prevents duplicate execution. */
  readonly grantId?: string
  readonly requestId: string
  readonly policyRevision: string
  readonly status: 'reserved' | 'consumed'
}
