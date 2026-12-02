import { z } from 'zod'
import { EntryIdSchema, FieldIdSchema, CategorySchema, AudienceSchema, LevelSchema, RefSchema } from './common.ts'

/** YAML-free schemas; safe to import from the browser client bundle. */
export const ProgramIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
export const ProgramDefinitionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('in-process') }),
  z.strictObject({ kind: z.literal('unix-socket'), allowedUid: z.number().int().nonnegative(), capabilityRef: z.string().min(1) }),
])
/** Empty targets deny only controlled HTTP; they do not deny local-env. */
export const PolicyTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('network'), scheme: z.enum(['https', 'http']),
    host: z.string().min(1).refine(value => {
      try {
        const u = new URL(`https://${value}`)
        return !/[\s/*?#@]/.test(value) && !u.port && u.pathname === '/' && !u.username && !!u.hostname
      } catch { return false }
    }, 'Expected exact host, no wildcard, path or port'), port: z.number().int().min(1).max(65535) }),
  z.strictObject({ kind: z.literal('local'), hostId: z.string().min(1), use: z.literal('sudo') }),
])
export const FieldPolicySchema = z.strictObject({
  level: LevelSchema,
  targets: z.array(PolicyTargetSchema).default([]),
  programAccess: z.record(ProgramIdSchema, z.array(z.enum(['read', 'write'])).min(1).refine(v => new Set(v).size === v.length, 'Duplicate ACL operation')).default({}),
})
export const EntryPolicySchema = z.strictObject({
  alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/), category: CategorySchema, publicName: z.string().optional(),
  publicPurpose: z.string().optional(), audience: AudienceSchema, ownerProgram: ProgramIdSchema.optional(),
  fields: z.record(FieldIdSchema, FieldPolicySchema).refine(v => Object.keys(v).length > 0, 'Entry must define fields'),
}).superRefine((entry, ctx) => {
  if (entry.audience === 'program-only') {
    if (!entry.ownerProgram) ctx.addIssue({ code: 'custom', path: ['ownerProgram'], message: 'program-only requires an explicit ownerProgram' })
    if (!Object.values(entry.fields).some(f => entry.ownerProgram && f.programAccess[entry.ownerProgram]?.includes('read')))
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'program-only owner requires explicit read ACL' })
  } else if (entry.ownerProgram !== undefined) ctx.addIssue({ code: 'custom', path: ['ownerProgram'], message: 'ownerProgram is reserved for program-only entries' })
  if (entry.category === 'login' && entry.audience !== 'program-only') ctx.addIssue({ code: 'custom', path: ['audience'], message: 'v1 login state is program-only' })
})
export const VaultPolicySchema = z.strictObject({
  schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), entries: z.record(EntryIdSchema, EntryPolicySchema),
}).superRefine((value, ctx) => {
  const aliases = new Set<string>()
  for (const [id, entry] of Object.entries(value.entries)) {
    if (aliases.has(entry.alias)) ctx.addIssue({ code: 'custom', path: ['entries', id, 'alias'], message: 'Duplicate alias' })
    aliases.add(entry.alias)
  }
})
export const VaultConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  backend: z.strictObject({
    kind: z.literal('keepassxc-cli'), database: z.string().min(1), executable: z.string().min(1), vaultId: EntryIdSchema,
    keyFile: z.string().min(1).nullable(),
    keyring: z.strictObject({ backend: z.literal('secret-service'), application: z.literal('hypo-dsh'), purpose: z.literal('vault-master') }),
    autoUnlockOnStart: z.boolean().default(true),
  }),
  policyFile: z.string().min(1), stateDirectory: z.string().min(1).optional(),
  limits: z.strictObject({ fieldBytes: z.number().int().positive().default(262144), loginStateBytes: z.number().int().positive().default(1048576), operationTimeoutMs: z.number().int().positive().default(120000) }).default({ fieldBytes: 262144, loginStateBytes: 1048576, operationTimeoutMs: 120000 }),
  audit: z.strictObject({ retentionDays: z.number().int().positive().default(90), maxBytes: z.number().int().positive().default(104857600) }).default({ retentionDays: 90, maxBytes: 104857600 }),
  credentialBindings: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.strictObject({ ref: RefSchema, consumers: z.array(ProgramIdSchema).min(1) })).default({}),
  connectionBindings: z.record(z.string().min(1), z.union([
    z.strictObject({ baseURLRef: RefSchema }), z.strictObject({ baseURL: z.url() }),
  ])).default({}),
  programs: z.record(ProgramIdSchema, ProgramDefinitionSchema).default({}),
}).superRefine((value, ctx) => {
  for (const [alias, binding] of Object.entries(value.credentialBindings)) for (const consumer of binding.consumers)
    if (!value.programs[consumer]) ctx.addIssue({ code: 'custom', path: ['credentialBindings', alias, 'consumers'], message: 'Unknown consumer' })
})
export type VaultConfig = z.infer<typeof VaultConfigSchema>
export type VaultPolicy = z.infer<typeof VaultPolicySchema>
export type EntryPolicy = z.infer<typeof EntryPolicySchema>
export type FieldPolicy = z.infer<typeof FieldPolicySchema>
export type PolicyTarget = z.infer<typeof PolicyTargetSchema>
