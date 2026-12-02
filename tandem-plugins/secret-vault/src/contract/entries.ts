import { z } from 'zod'
import { EntryIdSchema, FieldIdSchema, RequestIdSchema, RevisionSchema } from './common.ts'
import { PolicyTargetSchema, type EntryPolicy } from './config-schema.ts'

/** Base URLs never carry authentication, query, or fragment data. */
export const BaseUrlSchema = z.string().max(2048).transform((value, ctx) => {
  try {
    const url = new URL(value)
    if (!/^https?:\/\//i.test(value) || /[\s\\?#\p{Cc}]/u.test(value) || !['https:', 'http:'].includes(url.protocol) || /^https?:\/\/[^/]*@/i.test(value) || url.username || url.password) throw new Error('invalid URL')
    return url.href
  } catch (_invalidUrl) { ctx.addIssue({ code: 'custom', message: 'Invalid Base URL' }); return z.NEVER }
})

const level = z.enum(['self', 'request'])
export const AliasSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
const title = z.string().trim().min(1).max(256)
const description = z.string().max(4096)
const secret = z.string().min(1)
const targets = z.array(PolicyTargetSchema).max(32)
const nullableText = z.string().max(512).nullable()
const identity = { site: nullableText.optional(), username: nullableText.optional() }
const keyLabel = z.string().trim().max(256).transform(label => label || 'default')
const mutation = { requestId: RequestIdSchema, expectedRevision: RevisionSchema }
const fields = { name: title, description, level }
const slot = z.strictObject({ keyId: EntryIdSchema, fieldId: FieldIdSchema, label: title })

/** Saved address set derived by the host, not supplied by the form. Without a pin the transport remains public-only. */
export const PrivateOriginSchema = z.strictObject({ origin: z.string().max(2048), addresses: z.array(z.string().min(1).max(45)).min(1).max(64) })
export type PrivateOrigin = z.infer<typeof PrivateOriginSchema>

/** Non-secret type and slot identity stored with KDBX locators. */
export const EntryDescriptorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('account'), ...fields, updatedAt: z.iso.datetime(), ...identity }),
  z.strictObject({ kind: z.literal('api'), ...fields, updatedAt: z.iso.datetime(), ...identity, baseUrl: BaseUrlSchema.optional(), privateOrigin: PrivateOriginSchema.optional(), privateOriginAllowed: z.boolean().optional(), keys: z.array(slot).min(1).max(32), defaultKeyId: EntryIdSchema.optional() }),
])
export type EntryDescriptor = z.infer<typeof EntryDescriptorSchema>
export type TypedEntry = Omit<Extract<EntryDescriptor, { kind: 'account' }>, 'site' | 'username'> & { entryId: string; revision: string; site?: string; username?: string; password: { present: boolean } }
  | Omit<Extract<EntryDescriptor, { kind: 'api' }>, 'keys' | 'site' | 'username' | 'privateOrigin' | 'privateOriginAllowed'> & { entryId: string; revision: string; site?: string; username?: string; allowPrivateOrigin: boolean; keys: ApiKeySummary[] }
/** One saved key slot; `fieldId` names its policy field when the daemon reports it. */
export interface ApiKeySummary { keyId: string; fieldId?: string; label: string; present: boolean }
const newKey = z.strictObject({ label: keyLabel.optional().default('default'), value: secret, targets: targets.optional() })

/** The following inputs may contain credentials and belong only to the private RPC and worker channel. */
export const TypedCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...mutation, kind: z.literal('account'), ...fields, ...identity, alias: AliasSchema.optional(), password: secret, targets: targets.optional() }),
  z.strictObject({ ...mutation, kind: z.literal('api'), ...fields, ...identity, alias: AliasSchema.optional(), baseUrl: BaseUrlSchema.nullable().optional(), keys: z.array(newKey).min(1).max(32) }),
])
const editCommon = { ...mutation, entryId: EntryIdSchema, alias: AliasSchema.optional(), name: title.optional(), description: description.optional(), level: level.optional() }
const apiUpdate = z.strictObject({ ...editCommon, kind: z.literal('api'), ...identity, baseUrl: BaseUrlSchema.nullable().optional(), ops: z.array(z.discriminatedUnion('op', [
    newKey.extend({ op: z.literal('add') }),
    z.strictObject({ op: z.literal('remove'), keyId: EntryIdSchema }),
    z.strictObject({ op: z.literal('edit'), keyId: EntryIdSchema, label: keyLabel.optional(), value: secret.optional(), targets: targets.optional() }),
    z.strictObject({ op: z.literal('reorder'), keyIds: z.array(EntryIdSchema).min(1).max(32) }),
    z.strictObject({ op: z.literal('default'), keyId: EntryIdSchema.nullable() }),
  ])).max(128) })
export const TypedUpdateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...editCommon, kind: z.literal('account'), ...identity, password: secret.optional(), targets: targets.optional() }),
  apiUpdate,
])

/** Explicit switch writes require the authenticated same-origin browser RPC. */
export const PrivateOriginUpdateSchema = apiUpdate.extend({
  allowPrivateOrigin: z.boolean(),
  privateOriginMasterPassword: z.unknown().optional(),
}).transform(({ privateOriginMasterPassword: _legacyIgnored, ...update }) => update)
export type PrivateOriginUpdate = z.infer<typeof PrivateOriginUpdateSchema>
export type TypedCreate = z.infer<typeof TypedCreateSchema>
export type TypedUpdate = z.infer<typeof TypedUpdateSchema>

/** Worker-local metadata used by execution admission; never a model DTO. */
export interface EntryDescriptors { revision: string; entries: Record<string, { typed: EntryDescriptor; policy: EntryPolicy; revision: string }> }
