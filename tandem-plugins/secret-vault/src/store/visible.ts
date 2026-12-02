import { VaultError, RevisionSchema } from '../contract/common.ts'
import { EntryPolicySchema, type EntryPolicy } from '../contract/config.ts'
import { ReadFieldsRequestSchema, type ReadFieldsRequest } from '../contract/private.ts'

/** Host-only snapshot from PolicyEngine.current(), never accepted from a tool or public RPC body.
 * The host checks/rechecks policyRevision against the current PolicyEngine before publication.
 */
export type VisibleFieldsRequest = ReadFieldsRequest & { policyRevision: string; policy: EntryPolicy }
const VisibleFieldsRequestSchema = ReadFieldsRequestSchema.extend({ policyRevision: RevisionSchema, policy: EntryPolicySchema })

/** Validate the entire batch before any backend read; a grant cannot open this public path. */
export function validateVisibleFields(input: VisibleFieldsRequest): ReadFieldsRequest {
  const parsed = VisibleFieldsRequestSchema.safeParse(input)
  if (!parsed.success) throw new VaultError('INVALID_REQUEST')
  const { policy, policyRevision: _, ...read } = parsed.data
  if (policy.audience === 'program-only') throw new VaultError('PROGRAM_ONLY')
  for (const fieldId of read.fieldIds) {
    if (!Object.hasOwn(policy.fields, fieldId)) throw new VaultError('FIELD_NOT_FOUND')
    if (policy.fields[fieldId].level !== 'visible') throw new VaultError('PROGRAM_ACCESS_DENIED')
  }
  return read
}
