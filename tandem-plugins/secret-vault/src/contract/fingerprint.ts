import { z } from 'zod'
import { RefSchema, PurposeIdSchema, VaultError } from './common.ts'
import { BindingSchema, TargetSchema } from './targets.ts'

export const RequestFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/)
export type RequestFingerprint = z.infer<typeof RequestFingerprintSchema>
/** Host-only input, never accepted from AI. Normalize defaults, bindings/header casing and actual
 * page identity before hashing. Include EVERY effective execution parameter; target is the full
 * command/workdir/URL/method/headers/body/page structure, not its audit TargetSummary.
 * Values are references or request literals, NEVER dereferenced vault plaintext. A body/header
 * containing privately supplied data must use its host-computed digest in a private normalization
 * adapter instead of publishing that data. Neither this input nor its hash belongs in audit/cards.
 * purposeId=null explicitly represents a self-only request without an approved purposeId.
 */
export const NormalizedExecutionRequestSchema = z.strictObject({
  sessionId: z.string().min(1), refs: z.array(RefSchema).optional(),
  bindings: z.array(BindingSchema).min(1), target: TargetSchema,
  purposeId: PurposeIdSchema.nullable(), purpose: z.string().optional(),
  /** Digests of privately supplied payloads replaced with opaque placeholders in target. */
  privatePayloadDigests: z.record(z.string(), RequestFingerprintSchema).optional(),
  grantId: z.string().optional(), timeoutMs: z.number().int().positive().optional(),
})
export type NormalizedExecutionRequest = z.infer<typeof NormalizedExecutionRequestSchema>

function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object).filter(key => object[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJSON(object[key])}`).join(',')}}`
}
/** Deterministic SHA-256 over canonical JSON (sorted object keys; array order preserved).
 * WebCrypto keeps this pure shared helper usable in Node and the client bundle. The host MUST
 * compute it, not trust AI operation_digest. Idempotency key=(real sessionId, requestId): same
 * fingerprint returns cached/in-flight state; a different one throws REQUEST_ID_CONFLICT before
 * any secret read or execution. Do not persist the normalized input in the non-secret state DB.
 */
export async function computeRequestFingerprint(normalizedRequest: NormalizedExecutionRequest): Promise<RequestFingerprint> {
  const parsed = NormalizedExecutionRequestSchema.safeParse(normalizedRequest)
  if (!parsed.success) throw new VaultError('INVALID_REQUEST')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJSON(parsed.data)))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
