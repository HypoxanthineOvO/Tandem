import { z } from 'zod'
import { parseDocument } from 'yaml'
import { VaultError } from './common.ts'
import { VaultConfigSchema, VaultPolicySchema, type VaultConfig, type VaultPolicy } from './config-schema.ts'

export * from './config-schema.ts'

export type ConfigurationIssue = 'syntax' | 'schema' | 'duplicate-alias' | 'audience-acl' | 'target' | 'reference'
/** Configuration diagnostics contain only fixed categories and schema-defined expectations. */
export class ConfigurationError extends VaultError {
  constructor(readonly issue: ConfigurationIssue, readonly field?: 'backend.keyring.application') {
    super('INVALID_CONFIG', [], field ? `${field} must be "hypo-dsh"` : undefined)
  }
}
function schemaFailure(error: unknown): never {
  if (error instanceof ConfigurationError) throw error
  if (error instanceof z.ZodError) {
    if (error.issues.some(i => i.message === 'Duplicate alias')) throw new ConfigurationError('duplicate-alias')
    if (error.issues.some(i => i.path.includes('targets'))) throw new ConfigurationError('target')
    if (error.issues.some(i => i.path.some(p => ['audience', 'ownerProgram', 'programAccess', 'consumers'].includes(String(p))))) throw new ConfigurationError('audience-acl')
  }
  throw new ConfigurationError('schema')
}
/** YAML parser rejects syntax errors and duplicate mapping keys. Errors never echo input. */
function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const doc = parseDocument(value, { uniqueKeys: true, customTags: [] })
    if (doc.errors.length || doc.warnings.length) throw new ConfigurationError('syntax')
    return doc.toJS({ maxAliasCount: 100 })
  } catch { throw new ConfigurationError('syntax') }
}
/** Parse JSON-compatible data or YAML text; failures expose only fixed codes. */
export function parseConfig(value: unknown): VaultConfig {
  try { return VaultConfigSchema.parse(decode(value)) } catch (error) {
    if (error instanceof z.ZodError && error.issues.some(({ path }) =>
      path.length === 3 && path[0] === 'backend' && path[1] === 'keyring' && path[2] === 'application')) {
      throw new ConfigurationError('schema', 'backend.keyring.application')
    }
    return schemaFailure(error)
  }
}
export function parsePolicy(value: unknown): VaultPolicy {
  try { return VaultPolicySchema.parse(decode(value)) } catch (error) { return schemaFailure(error) }
}
/** Validate referents and ACLs after both files are loaded, before activating either revision. */
export function validateConfiguration(configInput: unknown, policyInput: unknown): { config: VaultConfig; policy: VaultPolicy } {
  const config = parseConfig(configInput), policy = parsePolicy(policyInput)
  for (const entry of Object.values(policy.entries)) {
    if (entry.ownerProgram && !config.programs[entry.ownerProgram]) throw new ConfigurationError('audience-acl')
    for (const field of Object.values(entry.fields)) for (const program of Object.keys(field.programAccess))
      if (!config.programs[program]) throw new ConfigurationError('audience-acl')
  }
  for (const binding of Object.values(config.credentialBindings)) {
    const [, id, fieldId] = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(binding.ref)!
    const field = policy.entries[id]?.fields[fieldId]
    if (!field) throw new ConfigurationError('reference')
    if (binding.consumers.some(consumer => !field.programAccess[consumer]?.includes('read'))) throw new ConfigurationError('audience-acl')
  }
  for (const binding of Object.values(config.connectionBindings)) if ('baseURLRef' in binding) {
    const [, id, fieldId] = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(binding.baseURLRef)!
    if (!policy.entries[id]?.fields[fieldId]) throw new ConfigurationError('reference')
  }
  return { config, policy }
}
