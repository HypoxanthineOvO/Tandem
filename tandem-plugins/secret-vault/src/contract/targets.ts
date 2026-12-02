import { z } from 'zod'
import { RefSchema } from './common.ts'

export const OriginSchema = z.string().refine(value => {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.origin === value }
  catch { return false }
}, 'Expected an http(s) origin without credentials, path, query or fragment')
export const RequestURLSchema = z.string().refine(value => {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.hash }
  catch { return false }
}, 'Expected http(s) URL without userinfo or fragment')
const TimeoutSchema = z.number().int().min(1).max(2_147_483_647)
const CommandFields = { command: z.string().min(1), workdir: z.string().min(1).optional(), timeout_ms: TimeoutSchema.optional() }
export const LocalEnvTargetSchema = z.strictObject({ kind: z.literal('local-env'), ...CommandFields })
export const LocalSudoTargetSchema = z.strictObject({ kind: z.literal('local-sudo'), host_id: z.string().min(1), ...CommandFields })
/** Carrier names this release actually supports, not the historical target vocabulary. */
export const EnabledTargetSchema = z.discriminatedUnion('kind', [LocalEnvTargetSchema, LocalSudoTargetSchema])
export type EnabledTargetKind = z.infer<typeof EnabledTargetSchema>['kind']
export const ScopedHttpTargetSchema = z.strictObject({
  kind: z.literal('http'), operationKey: z.literal('openai.models.list'), args: z.strictObject({}),
})
export const HttpTargetSchema = z.strictObject({
  kind: z.literal('http'), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
  url: RequestURLSchema, headers: z.record(z.string(), z.string()).refine(headers =>
    new Set(Object.keys(headers).map(name => name.toLowerCase())).size === Object.keys(headers).length
      && Object.entries(headers).every(([name, value]) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
      && name.toLowerCase() !== 'host' && !/[\r\n]/.test(value)), 'Invalid, duplicate header or Host override').optional(),
  body: z.string().optional(), response_mode: z.enum(['text', 'json']).optional(),
})
export const CliHttpTargetSchema = z.strictObject({ kind: z.literal('cli-http'), upstream_origin: OriginSchema, ...CommandFields })
export const BrowserFillTargetSchema = z.strictObject({
  kind: z.literal('browser-fill'), page_id: z.string().min(1), frame_id: z.string().min(1).optional(),
  expected_origin: OriginSchema,
  fields: z.array(z.strictObject({ locator_id: z.string().min(1), selector: z.string().min(1) })).min(1),
}).refine(value => new Set(value.fields.map(f => f.locator_id)).size === value.fields.length, 'Duplicate locator_id')
/** page_id verifies the current session current tab; it is never a tabId/CDP selector. */
export const TargetSchema = z.union([ScopedHttpTargetSchema, LocalEnvTargetSchema, LocalSudoTargetSchema, HttpTargetSchema, CliHttpTargetSchema, BrowserFillTargetSchema])
export type Target = z.infer<typeof TargetSchema>
const LocalSudoTargetSummarySchema = z.strictObject({ kind: z.literal('local'), hostId: z.string().min(1), use: z.literal('sudo') })
const LocalEnvTargetSummarySchema = z.strictObject({ kind: z.literal('local-env') })
export const EnabledTargetSummarySchema = z.discriminatedUnion('kind', [LocalSudoTargetSummarySchema, LocalEnvTargetSummarySchema])
export const TargetSummarySchema = z.discriminatedUnion('kind', [
  LocalSudoTargetSummarySchema,
  z.strictObject({ kind: z.literal('network'), origin: OriginSchema }),
  z.strictObject({ kind: z.literal('browser'), origin: OriginSchema }),
  LocalEnvTargetSummarySchema,
])
export type TargetSummary = z.infer<typeof TargetSummarySchema>
export const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).refine(value =>
  !/^(?:DSH_.*|PATH|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|IFS|SHELL|COMSPEC|PATHEXT)$/i.test(value),
'Execution-control environment variables are reserved')
export const DestinationSchema = z.string().refine(value => {
  if (value.startsWith('env:')) return EnvNameSchema.safeParse(value.slice(4)).success
  if (value === 'sudo-auth-stdin' || /^basic-auth:(username|password)$/.test(value)) return true
  if (value.startsWith('header:')) return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value.slice(7)) && value.slice(7).toLowerCase() !== 'host'
  if (value.startsWith('json:')) return /^(?:\/(?:[^~]|~[01])*)*$/.test(value.slice(5))
  return /^browser:[A-Za-z0-9_.:-]+$/.test(value)
}, 'Invalid binding destination')
const destination = <T extends 'env:' | 'header:' | 'json:' | 'browser:'>(prefix: T) => z.templateLiteral([prefix, z.string()]).refine(value => DestinationSchema.safeParse(value).success, 'Invalid destination')
const EnvBindingSchema = z.strictObject({ ref: RefSchema, destination: destination('env:') })
const SudoBindingSchema = z.strictObject({ ref: RefSchema, destination: z.literal('sudo-auth-stdin') })
export const ScopedHttpBindingSchema = z.strictObject({ ref: RefSchema, destination: z.literal('api-key') })
export const EnabledBindingSchema = z.union([EnvBindingSchema, SudoBindingSchema])
/** Destination-tagged binding union. Prefix is available only on header bindings. */
export const BindingSchema = z.union([
  ScopedHttpBindingSchema,
  EnvBindingSchema,
  SudoBindingSchema,
  z.strictObject({ ref: RefSchema, destination: destination('header:'), prefix: z.string().refine(v => !/[\r\n]/.test(v)).optional() }),
  z.strictObject({ ref: RefSchema, destination: destination('json:') }),
  z.strictObject({ ref: RefSchema, destination: z.enum(['basic-auth:username', 'basic-auth:password']) }),
  z.strictObject({ ref: RefSchema, destination: destination('browser:') }),
])
export type Binding = z.infer<typeof BindingSchema>
/** Validate per-target destinations without enforcing policy/ACL business rules. */
export function bindingMatchesTarget(binding: Binding, target: Target): boolean {
  const d = binding.destination
  switch (target.kind) {
    case 'local-env': return d.startsWith('env:')
    case 'local-sudo': return d === 'sudo-auth-stdin'
    case 'http': return 'operationKey' in target ? d === 'api-key' : /^(header:|json:|basic-auth:)/.test(d)
    case 'cli-http': return /^(header:|json:|basic-auth:)/.test(d)
    case 'browser-fill': return target.fields.some(f => d === `browser:${f.locator_id}`)
  }
}
export function parseTarget(value: unknown): Target { return TargetSchema.parse(value) }
