import type { TypedCreate, TypedUpdate, TypedEntry } from './entries.ts'
export type { PrivateOriginUpdate } from './entries.ts'
import { z } from 'zod'
import { EntryIdSchema, FieldIdSchema, RevisionSchema, RequestIdSchema, RFC3339Schema } from './common.ts'
import type { VaultRef } from './common.ts'
import type { VaultPolicy } from './config.ts'
import { CredentialMetadataSchema, PromptCancelSchema, VaultSessionIdSchema, type Mutation, type Page, type SecretPromptResult, type StagedSecret } from './user.ts'
import type { VaultStatus } from './common.ts'
import type { UserEntryMetadata } from './public.ts'

/** PRIVATE: secret-bearing values are never valid audit, event, card or tool payloads. */
export const StageSecretSchema = CredentialMetadataSchema.extend({
  value: z.string().min(1), persist: z.boolean(), sessionId: VaultSessionIdSchema, createOnly: z.boolean().optional(),
})
export const PromptSubmitSchema = PromptCancelSchema.extend({
  ...CredentialMetadataSchema.shape, secretValue: z.string().min(1), saveToVault: z.boolean(),
})
export type StageSecretInput = z.infer<typeof StageSecretSchema>
export type PromptSubmitInput = z.infer<typeof PromptSubmitSchema>

export const SecretValuesSchema = z.record(FieldIdSchema, z.string())
export type SecretValues = z.infer<typeof SecretValuesSchema>
export const FieldPatchSchema = z.array(z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('set'), fieldId: FieldIdSchema, value: z.string() }),
  z.strictObject({ op: z.literal('delete'), fieldId: FieldIdSchema }),
])).min(1).refine(value => new Set(value.map(p => p.fieldId)).size === value.length, 'Duplicate patch field')
export type FieldPatch = z.infer<typeof FieldPatchSchema>
export const LoginStateSchema = z.strictObject({
  schemaVersion: z.literal(1), accessToken: z.string().optional(), refreshToken: z.string().optional(),
  cookie: z.string().optional(), expiresAt: RFC3339Schema.optional(), refreshedAt: RFC3339Schema.optional(),
  extra: z.record(z.string(), z.string()).optional(),
})
export type LoginState = z.infer<typeof LoginStateSchema>
export const ReadFieldsRequestSchema = z.strictObject({
  entryId: EntryIdSchema, fieldIds: z.array(FieldIdSchema).min(1), expectedRevision: RevisionSchema.optional(),
})
export type ReadFieldsRequest = z.infer<typeof ReadFieldsRequestSchema>
export interface ReadFieldsResult { values: SecretValues; revision: string; expiresAt?: string }
export const WriteFieldsRequestSchema = z.strictObject({
  entryId: EntryIdSchema, patch: FieldPatchSchema, expectedRevision: RevisionSchema, requestId: RequestIdSchema,
})
export type WriteFieldsRequest = z.infer<typeof WriteFieldsRequestSchema>
export const UpdateLoginStateRequestSchema = z.strictObject({
  entryId: EntryIdSchema, state: LoginStateSchema, expectedRevision: RevisionSchema, requestId: RequestIdSchema,
})
export type UpdateLoginStateRequest = z.infer<typeof UpdateLoginStateRequestSchema>
export interface SetupInput {
  requestId: string; expectedRevision: string; database: string; vaultId: string
  masterPassword: string; keyFile: string | null; create: boolean
}
export interface UnlockInput { requestId: string; expectedRevision: string; masterPassword?: string; rebindKeyring?: boolean }
export interface RebindMasterInput extends Mutation { masterPassword: string }
/** PRIVATE: after externally changing the database master; verify before rebinding keyring. */
export interface RebindMasterRequest extends Mutation { master: Uint8Array }
export interface EntryCreateInput {
  requestId: string; expectedRevision: string; entryId: string
  policy: VaultPolicy['entries'][string]; values: SecretValues
}
export interface EntryUpdateInput {
  requestId: string; expectedRevision: string; entryId: string; patch?: FieldPatch
  alias?: string; name?: string; description?: string
  /** Public identity; `null` clears the stored value. */
  site?: string | null; username?: string | null; baseUrl?: string | null
}
export interface FieldRevealResult { ref: VaultRef; value: string; concealAfterMs: 10000 }
export interface PrivateUserRpcMap {
  setup: { input: SetupInput; output: { revision: string } }
  unlock: { input: UnlockInput; output: { revision: string } }
  rebindMaster: { input: RebindMasterInput; output: { revision: string } }
  'entries.create': { input: EntryCreateInput | (TypedCreate & { returnMetadata?: true }); output: UserEntryMetadata | TypedEntry }
  'entries.update': { input: EntryUpdateInput | (TypedUpdate & { returnMetadata?: true }); output: UserEntryMetadata | TypedEntry }
  'secrets.stage': { input: StageSecretInput; output: StagedSecret }
  'prompts.submit': { input: PromptSubmitInput; output: SecretPromptResult }
  'fields.reveal': { input: { ref: VaultRef }; output: FieldRevealResult }
  'fields.copy': { input: { ref: VaultRef }; output: FieldRevealResult }
}
/** Worker messages are private IPC, explicitly excluded from RPC tracing and events. */
export type SecretWorkerRequest =
  | { id: string; op: 'unlock'; master: Uint8Array }
  | { id: string; op: 'setup'; input: SetupInput }
  | { id: string; op: 'rebindMaster'; input: RebindMasterRequest }
  | { id: string; op: 'list'; input?: { cursor?: string; limit?: number } }
  | { id: string; op: 'createEntry'; input: EntryCreateInput }
  | { id: string; op: 'deleteEntry'; input: Mutation & { entryId: string } }
  | { id: string; op: 'externalEdit'; input: Mutation & { action: 'begin' | 'end' } }
  | { id: string; op: 'readFields'; input: ReadFieldsRequest }
  | { id: string; op: 'writeFields'; input: WriteFieldsRequest }
  | { id: string; op: 'updateLoginState'; input: UpdateLoginStateRequest }
  | { id: string; op: 'lock' | 'status' }
/** Actual worker wire stays {id,op,input}/{id,ok,result}; this typed adapter preserves
 * legacy status/revision replies. Before a read final reply the private wire performs
 * register(entryId,result) -> registered(ok) and refuses delivery unless registration succeeds.
 */
export type SecretWorkerReply =
  | { id: string; ok: true; op: 'setup' | 'rebindMaster' | 'externalEdit'; result: VaultStatus }
  | { id: string; ok: true; op: 'list'; result: Page<UserEntryMetadata> }
  | { id: string; ok: true; op: 'createEntry'; result: UserEntryMetadata }
  | { id: string; ok: true; op: 'deleteEntry'; result: { revision: string } }
  | { id: string; ok: true; op: 'readFields'; result: ReadFieldsResult }
  | { id: string; ok: true; op: 'writeFields' | 'updateLoginState'; revision: string }
  | { id: string; ok: true; op: 'unlock' | 'lock' | 'status'; status: import('./common.ts').VaultStatus }
  | { id: string; ok: false; code: import('./common.ts').ErrorCode }
