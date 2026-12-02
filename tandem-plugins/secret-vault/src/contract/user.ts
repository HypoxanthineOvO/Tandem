import { z } from 'zod'
import { GrantTermSchema } from './grants.ts'
import { EntryIdSchema, RequestIdSchema, RevisionSchema, type ErrorCode } from './common.ts'
import type { Grant, GrantCreate, GrantTerm } from './grants.ts'
import type { AuditEvent, AuditQuery, PolicyChange, UserEntryMetadata } from './public.ts'
import type { VaultStatus, Revision, VaultRef } from './common.ts'
import type { TargetSummary } from './targets.ts'
import { AliasSchema, BaseUrlSchema } from './entries.ts'
import { normalizeSiteInput } from './site.ts'
import type { VaultPolicy } from './config.ts'

export const USER_RPC_PREFIX = 'vault.' as const
export const DAEMON_ONLY_USER_RPC_METHODS = ['secrets.stage', 'entries.upsertMeta', 'prompts.read', 'prompts.submit', 'prompts.cancel'] as const
export const USER_RPC_METHODS = [
  'status', 'setup', 'unlock', 'rebindMaster', 'lock', 'entries.list', 'entries.get', 'entries.create', 'entries.update', 'entries.delete',
  'fields.reveal', 'fields.copy', 'policy.read', 'policy.update', 'policy.acknowledge', 'policy.revert', 'policy.changes', 'grants.create', 'grants.revoke', 'grants.list', 'grants.decide', 'cards.get', 'cards.listPending',
  ...DAEMON_ONLY_USER_RPC_METHODS,
  'audit.query', 'audit.export', 'audit.prune', 'audit.acknowledge', 'externalEdit.begin', 'externalEdit.end',
] as const
export const PRIVATE_ORIGIN_UPDATE_METHOD = 'entries.update.private' as const
export const SECRET_USER_RPC_METHODS = ['setup', 'unlock', 'rebindMaster', 'entries.create', 'entries.update', PRIVATE_ORIGIN_UPDATE_METHOD, 'fields.reveal', 'fields.copy', 'secrets.stage', 'prompts.submit'] as const
export interface Mutation { requestId: string; expectedRevision: Revision }
export interface Page<T> { items: T[]; revision: Revision; nextCursor?: string }
/** Public, keyless Host health for the shared client store. `revision` is the vault CAS token. */
export interface VaultHealthSnapshot extends VaultStatus {
  readonly state: 'notConfigured' | 'unbound' | 'locked' | 'recovering' | 'error' | 'ready'
  readonly reason: string
  readonly redaction: { readonly ready: boolean; readonly reason: string }
}

export const VAULT_PROMPT_KIND = 'vault.prompt'
export const StagedSecretIdSchema = z.string().regex(/^sec_[A-Za-z0-9_-]{1,124}$/)
export const VaultSessionIdSchema = z.string().min(1).max(128)
export const CredentialMetadataSchema = z.strictObject({
  name: z.string().trim().min(1).max(256).optional(),
  alias: AliasSchema.optional(),
  category: z.enum(['account', 'api']).optional(),
  site: z.string().max(2048).transform(normalizeSiteInput).optional(),
  username: z.string().trim().max(512).optional(),
  baseUrl: BaseUrlSchema.optional(),
  description: z.string().max(4096).optional(),
})
export const UpsertEntryMetaSchema = z.strictObject({
  ...CredentialMetadataSchema.shape, target: z.string().trim().min(1).max(256), expectedRevision: RevisionSchema.optional(),
})
export const RequestSecretSchema = z.strictObject({
  ...CredentialMetadataSchema.shape, name: CredentialMetadataSchema.shape.name.unwrap(), category: CredentialMetadataSchema.shape.category.default('api'),
  askUsername: z.boolean().default(false),
  usernameLabel: z.string().trim().min(1).max(128).optional(),
  secretLabel: z.string().trim().min(1).max(128).optional(),
  saveByDefault: z.boolean().default(true),
})
export const PromptReadSchema = z.strictObject({ sessionId: VaultSessionIdSchema })
export const PromptCancelSchema = z.strictObject({ promptId: z.uuid() })
export type UpsertEntryMetaInput = z.infer<typeof UpsertEntryMetaSchema>

/** Only metadata and an opaque handle may leave the staging endpoint. */
export const StagedSecretSchema = z.object({
  secretId: StagedSecretIdSchema, persisted: z.boolean(), entryId: z.string().nullish(),
  alias: AliasSchema, name: z.string(), category: z.string(), revision: RevisionSchema.optional(),
})
export type StagedSecret = z.infer<typeof StagedSecretSchema>
export const UpsertedEntryMetaSchema = z.object({
  entryId: z.string().min(1), alias: AliasSchema, name: z.string(),
  category: z.string(), site: z.string().nullish(), username: z.string().nullish(), baseUrl: z.string().nullish(),
  fields: z.array(z.string()), revision: RevisionSchema.optional(),
})
export type UpsertedEntryMeta = z.infer<typeof UpsertedEntryMetaSchema>

/** Session-scoped prompt metadata contains no user-submitted values. */
export const PendingSecretPromptSchema = RequestSecretSchema.extend({
  promptId: z.uuid(), sessionId: VaultSessionIdSchema, existingEntryId: EntryIdSchema.optional(),
})
export type PendingSecretPrompt = z.infer<typeof PendingSecretPromptSchema>
export type SecretPromptState = { prompt: PendingSecretPrompt | null }
export type SecretPromptResult =
  | { status: 'cancelled' }
  | { status: 'saved'; savedToVault: true; entryId: string; alias: string; name: string; category: string; site?: string; username?: string; baseUrl?: string; macro: string }
  | { status: 'temporary'; savedToVault: false; secretId: string; alias: string; name: string; site?: string; username?: string; macro: string }

export interface PublicUserRpcMap {
  status: { input: Record<string, never>; output: VaultHealthSnapshot }
  lock: { input: Mutation; output: VaultStatus }
  'entries.list': { input: { cursor?: string; limit?: number }; output: Page<UserEntryMetadata> }
  'entries.upsertMeta': { input: UpsertEntryMetaInput; output: UpsertedEntryMeta }
  'prompts.read': { input: z.infer<typeof PromptReadSchema>; output: SecretPromptState }
  'prompts.cancel': { input: z.infer<typeof PromptCancelSchema>; output: { status: 'cancelled' } }
  'entries.get': { input: { entryId: string }; output: UserEntryMetadata }
  'entries.delete': { input: Mutation & { entryId: string }; output: { entryId: string; deleted: true; revision: string } }
  'policy.read': { input: Record<string, never>; output: { policy: VaultPolicy; revision: string } }
  'policy.update': { input: Mutation & { policy: VaultPolicy }; output: { revision: string; change: PolicyChange } }
  'policy.acknowledge': { input: Mutation & { changeId: string }; output: { revision: string } }
  'policy.revert': { input: Mutation & { changeId: string }; output: { revision: string; change: PolicyChange } }
  'policy.changes': { input: { cursor?: string; limit?: number }; output: Page<PolicyChange> }
  'grants.decide': { input: GrantCardDecision | InlineCardDecision; output: GrantCardDecisionResult }
  'cards.get': { input: { cardRef: string }; output: GrantRequestCard | undefined }
  'cards.listPending': { input: Record<string, never>; output: Page<GrantRequestCard> }
  'grants.list': { input: { cursor?: string; limit?: number }; output: Page<Grant> }
  'audit.acknowledge': { input: Mutation & { eventIds: string[] }; output: { revision: string } }
  'grants.create': { input: GrantCreate; output: Grant }
  'grants.revoke': { input: Mutation & { grantId: string }; output: Grant }
  'audit.query': { input: AuditQuery; output: Page<AuditEvent> }
  'audit.export': { input: AuditQuery; output: { jsonl: string } }
  'audit.prune': { input: Mutation & { before: string }; output: { revision: string; deleted: number } }
  'externalEdit.begin': { input: Mutation; output: VaultStatus }
  'externalEdit.end': { input: Mutation; output: VaultStatus }
}
/** No secret-bearing payload is permitted on these ignorable plugin records. */
export type VaultEvent =
  | { kind: 'vault.status'; status: VaultStatus }
  | { kind: 'vault.policy-changed'; change: PolicyChange }
  | { kind: 'vault.grant-changed'; grant: Grant }
  | { kind: 'vault.request-card'; card: GrantRequestCard }
  | { kind: 'vault.entry-input-card'; card: EntryInputCard }
export interface GrantRequestCard {
  /** revision is the policy commit at creation, not the grants collection token. */
  cardRef: string; requestId: string; revision: string; refs: VaultRef[]; purposeId: string; purpose: string
  sessionId: string; includeDescendants: boolean; requested: GrantTerm; target?: TargetSummary
  operationDigest?: string; status: 'pending' | 'approved' | 'denied' | 'stale' | 'expired' | 'used'; grantId?: string
  approvalMode?: 'inline-once'; name?: string; reasonCode?: ErrorCode
  /** Persisted refusal reason; absent on legacy cards and non-user denials. */
  denial?: 'USER_DENIED'
}
/** Two independent CAS checks: expectedRevision is the grants service token;
 * expectedCardRevision must equal card.revision AND the current policy commit.
 * Session, root, refs, and purpose come from persisted cardRef, never this user input.
 */
export const GrantCardDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ requestId: RequestIdSchema, expectedRevision: RevisionSchema,
    cardRef: z.string().min(1), expectedCardRevision: RevisionSchema,
    decision: z.literal('approve'), term: GrantTermSchema }),
  z.strictObject({ requestId: RequestIdSchema, expectedRevision: RevisionSchema,
    cardRef: z.string().min(1), expectedCardRevision: RevisionSchema, decision: z.literal('deny') }),
])
export const InlineCardDecisionSchema = z.strictObject({
  cardRef: z.string().min(1), expectedCardRevision: RevisionSchema, requestId: RequestIdSchema, decision: z.enum(['approve', 'deny']),
})
/** requestId identifies the user decision, not the original model request. */
export type InlineCardDecision = z.infer<typeof InlineCardDecisionSchema>
export type GrantCardDecision = z.infer<typeof GrantCardDecisionSchema>
export interface GrantCardDecisionResult {
  card: GrantRequestCard; grant?: Grant; changed?: true
  /** New grants-service token, including denial/stale/expired decisions. */
  revision: Revision
}
export interface EntryInputCard { cardRef: string; requestId: string; revision: string; sessionId: string; status: 'open' | 'saved' | 'cancelled' }
export const VAULT_EVENT_RECORD_KEY = 'secret-vault' as const
export const UI_NOTICES = {
  envScope: '可注入单次脚本/SDK 环境；允许域名仅约束插件受控请求，撤销不收回已交出值。',
  externalEdit: '外部编辑前先暂停程序写入。',
  permissionAcknowledgement: '知道了', programOnly: '仅程序',
} as const
