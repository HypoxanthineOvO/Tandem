import { z } from 'zod'
import { CategorySchema, EntryIdSchema, RefSchema, RequestIdSchema, PurposeIdSchema, VaultErrorSchema, JsonValueSchema } from './common.ts'
import { BindingSchema, ScopedHttpBindingSchema, ScopedHttpTargetSchema, TargetSchema, TargetSummarySchema, bindingMatchesTarget, type Binding, type Target } from './targets.ts'
import { GrantTermSchema } from './grants.ts'
import { PublicDiscoveryEntrySchema } from './public.ts'

export const TOOL_NAMES = ['vault_list', 'vault_resolve', 'vault_use', 'vault_request'] as const
export const VaultListParamsSchema = z.strictObject({
  query: z.string().optional(), entry_ids: z.array(EntryIdSchema).optional(), category: CategorySchema.optional(),
  cursor: z.string().optional(), limit: z.number().int().min(1).max(100).default(30),
})
export const VaultListResultSchema = z.strictObject({
  entries: z.array(PublicDiscoveryEntrySchema), nextCursor: z.string().optional(),
})
export const VaultResolveParamsSchema = z.strictObject({ name: z.string().min(1) })
export const VaultResolveResultSchema = z.strictObject({ ref: RefSchema })
const requestFields = {
  refs: z.array(RefSchema).min(1), purpose: z.string().min(1),
  requested: GrantTermSchema.default({ kind: 'session' }),
  operation_digest: z.string().optional(), request_id: RequestIdSchema,
}
export const VaultRequestParamsSchema = z.strictObject({ ...requestFields, target: TargetSummarySchema.optional() })
export const InlineRequestParamsSchema = z.strictObject({
  request_id: RequestIdSchema, execution_id: RequestIdSchema, purpose: z.string().min(1), timeout_ms: z.number().int().positive().max(2_147_483_647).optional(),
  bindings: z.array(ScopedHttpBindingSchema).length(1), target: ScopedHttpTargetSchema,
})
export type InlineRequestParams = z.infer<typeof InlineRequestParamsSchema>
export const VaultRequestResultSchema = z.union([
  z.strictObject({ requestId: RequestIdSchema, status: z.enum(['pending_user_confirmation', 'approved', 'denied', 'expired', 'stale', 'used']), cardRef: z.string().min(1), reasonCode: VaultErrorSchema.shape.code.optional() }),
  z.strictObject({ requestId: RequestIdSchema, status: z.literal('denied'), error: VaultErrorSchema }),
])
const useFields = {
  purpose: z.string().min(1), purpose_id: PurposeIdSchema.optional(), grant_id: z.string().optional(),
  request_id: RequestIdSchema, timeout_ms: z.number().int().min(1).max(2_147_483_647).optional(),
}
export const VaultUseParamsSchema = z.strictObject({ ...useFields, bindings: z.array(BindingSchema).min(1), target: TargetSchema }).superRefine(checkBindings)
const ModelUseParamsSchema = z.strictObject({ purpose: useFields.purpose, request_id: useFields.request_id, timeout_ms: useFields.timeout_ms, bindings: z.array(ScopedHttpBindingSchema).length(1), target: ScopedHttpTargetSchema }).superRefine(checkBindings)
function checkBindings(value: { bindings: Binding[]; target: Target }, ctx: z.RefinementCtx) {
  for (const [i, binding] of value.bindings.entries()) {
    if (!bindingMatchesTarget(binding, value.target)) ctx.addIssue({ code: 'custom', path: ['bindings', i, 'destination'], message: 'Binding does not match target' })
  }
  const destinations = value.bindings.map(b => b.destination.startsWith('header:') ? b.destination.toLowerCase() : b.destination)
  if (new Set(destinations).size !== destinations.length) ctx.addIssue({ code: 'custom', path: ['bindings'], message: 'Duplicate binding destination' })
  if ((value.target.kind === 'http' && 'url' in value.target) || value.target.kind === 'cli-http') {
    const headerNames = new Set(destinations.filter(d => d.startsWith('header:')).map(d => d.slice(7)))
    const basicAuth = destinations.some(d => d.startsWith('basic-auth:'))
    const plainHeaders = value.target.kind === 'http' && 'url' in value.target ? Object.keys(value.target.headers ?? {}).map(name => name.toLowerCase()) : []
    if (plainHeaders.some(name => headerNames.has(name)) || (basicAuth && (headerNames.has('authorization') || plainHeaders.includes('authorization'))))
      ctx.addIssue({ code: 'custom', path: ['bindings'], message: 'Conflicting HTTP authentication/header destinations' })
  }
}
/** Contains only sanitized producer output; no raw/stderr/secret sidecar allowed. */
export const ExecutionResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('process'), exitCode: z.number().int().nullable(), stdout: z.string(), stderr: z.string() }),
  z.strictObject({ kind: z.literal('http'), status: z.number().int(), body: JsonValueSchema, headers: z.record(z.string(), z.string()) }),
  z.strictObject({ kind: z.literal('browser-fill'), filled: z.number().int().nonnegative() }),
])
export const VaultUseResultSchema = z.strictObject({
  operationId: z.string().min(1), status: z.enum(['completed', 'denied', 'failed', 'unknown']),
  grantId: z.string().optional(), redactedFields: z.array(RefSchema), result: ExecutionResultSchema.optional(), error: VaultErrorSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.status === 'completed' ? v.result === undefined || v.error !== undefined : v.error === undefined || v.result !== undefined)
    ctx.addIssue({ code: 'custom', message: 'Completed requires result only; other statuses require error only' })
})
export type VaultListParams = z.infer<typeof VaultListParamsSchema>
export type VaultListResult = z.infer<typeof VaultListResultSchema>
export type VaultRequestParams = z.infer<typeof VaultRequestParamsSchema>
export type VaultRequestResult = z.infer<typeof VaultRequestResultSchema>
export type VaultUseParams = z.infer<typeof VaultUseParamsSchema>
export type VaultUseResult = z.infer<typeof VaultUseResultSchema>
export type ExecutionResult = z.infer<typeof ExecutionResultSchema>
export const VaultUseStatusParamsSchema = z.strictObject({ request_id: RequestIdSchema })
export const VaultUseStatusResultSchema = z.union([VaultUseResultSchema, z.strictObject({ status: z.enum(['not-found', 'in-flight']) })])
export type VaultUseStatusResult = z.infer<typeof VaultUseStatusResultSchema>
export const TOOL_SCHEMAS = {
  vault_list: { input: VaultListParamsSchema, output: VaultListResultSchema },
  vault_resolve: { input: VaultResolveParamsSchema, output: VaultResolveResultSchema },
  vault_use: { input: ModelUseParamsSchema, output: VaultUseResultSchema },
  vault_request: { input: InlineRequestParamsSchema, output: VaultRequestResultSchema },
  vault_use_status: { input: VaultUseStatusParamsSchema, output: VaultUseStatusResultSchema },
} as const
/** JSON schemas shared by native tools and the session-bound MCP adapter. */
export function toolJSONSchemas() {
  return Object.fromEntries(TOOL_NAMES.map(name => [name, {
    inputSchema: z.toJSONSchema(TOOL_SCHEMAS[name].input), outputSchema: z.toJSONSchema(TOOL_SCHEMAS[name].output),
  }]))
}
