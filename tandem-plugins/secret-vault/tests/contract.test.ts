import { describe, expect, it } from 'vitest'
import {
  parseRef, formatRef, parseGrantTerm, parseGrantFlags, RFC3339Schema, VaultUseParamsSchema,
  VaultRequestParamsSchema, VaultListParamsSchema, VaultUseResultSchema, PublicEntrySchema,
  parseConfig, parsePolicy, validateConfiguration, TargetSchema, ERROR_CODES, toolJSONSchemas,
  VaultPolicySchema, VaultConfigSchema,
} from '../src/contract/index.ts'
import { FAKE_ENTRY_IDS } from '../src/store/fixtures.ts'
import type { GrantStore, RequestCardStore, VaultStore } from '../src/contract/modules.ts'

// Compile-time regressions: required fingerprint and independently typed user decision channel.
function contractTypeChecks(grants: GrantStore, cards: RequestCardStore, vault: VaultStore) {
  type Caller = Parameters<GrantStore['lookupRequest']>[2]
  const caller = null as unknown as Caller
  // @ts-expect-error G1 forbids old lookup without a host-computed fingerprint
  void grants.lookupRequest('FAKE-request', caller)
  // @ts-expect-error G1 fingerprint cannot be omitted when reserving any use
  void grants.reserve({ requestId: 'FAKE', operationId: 'FAKE', refs: [], requiresGrant: false, target: { kind: 'local-env' }, policyRevision: 'FAKE-policy' }, caller)
  // @ts-expect-error AI identity is not a user decision capability
  void cards.decide({ requestId: 'FAKE', expectedRevision: 'FAKE-grants', cardRef: 'FAKE-card', expectedCardRevision: 'FAKE-policy', decision: 'deny' }, caller)
  void vault.setup; void vault.rebindMaster
}
void contractTypeChecks

const id = FAKE_ENTRY_IDS.api, ref = formatRef(id, 'api_key')
function policy() { return { schemaVersion: 1, revision: 1, entries: {
  [id]: { alias: 'fake-api', category: 'api', publicName: 'FAKE', audience: 'ai-and-program', fields: {
    api_key: { level: 'self', targets: [], programAccess: { 'dsh.vsp': ['read'] } },
    base_url: { level: 'visible', programAccess: { 'dsh.vsp': ['read'] } },
  } },
} } }
function config() { return {
  schemaVersion: 1, backend: { kind: 'keepassxc-cli', database: '/FAKE/vault.kdbx', executable: '/FAKE/keepassxc-cli', vaultId: FAKE_ENTRY_IDS.login, keyFile: null,
    keyring: { backend: 'secret-service', application: 'hypo-dsh', purpose: 'vault-master' }, autoUnlockOnStart: true },
  policyFile: '/FAKE/policy.yml', programs: { 'dsh.vsp': { kind: 'in-process' } },
  credentialBindings: { EXAMPLE_API_KEY: { ref, consumers: ['dsh.vsp'] } }, connectionBindings: { fake: { baseURLRef: formatRef(id, 'base_url') } },
} }
const use = () => ({ bindings: [{ ref, destination: 'env:EXAMPLE_API_KEY' }], purpose: 'FAKE test', target: { kind: 'local-env', command: 'echo FAKE' }, request_id: 'fake-request-1' })

describe('reference grammar', () => {
  it('parses UUID and stable field without alias lookup', () => { expect(parseRef(ref)).toEqual({ ref, entryId: id, fieldId: 'api_key' }) })
  it.each(['vault://alias/api_key', `vault://${id}`, `vault://${id}/a/b`, `vault://${id}/a?x=1`, `vault://${id}/%61`, `https://${id}/api_key`, `vault://${id}/`, ` vault://${id}/api_key`])('rejects %s', value => { expect(() => parseRef(value)).toThrow() })
})
describe('grant terms', () => {
  it.each(['2026-11-17T08:00:00+08:00', '2026-11-17T00:00:00Z', '2026-11-17T00:00:00.123-05:30', '2028-02-29T00:00:00+00:00'])('accepts explicit absolute time %s', time => {
    expect(parseGrantTerm({ kind: 'until', expires_at: time })).toEqual({ kind: 'until', expires_at: time })
  })
  it.each(['08:00', '今晚', '8', '2026-11-17T08:00:00', '2026-02-29T00:00:00Z', '2026-02-30T00:00:00+08:00', '2026-11-17T24:00:00Z', '2026-11-17T00:00:00+24:00', '2026-11-17T00:00:00+08', '2026-11-17 08:00:00+08:00'])('rejects ambiguous or impossible time %s', value => { expect(RFC3339Schema.safeParse(value).success).toBe(false) })
  it('defaults to session and rejects extra term fields', () => {
    expect(parseGrantTerm()).toEqual({ kind: 'session' }); expect(parseGrantFlags({})).toEqual({ kind: 'session' })
    expect(() => parseGrantTerm({ kind: 'session', expires_at: '2026-11-17T00:00:00Z' })).toThrow()
    expect(() => parseGrantTerm({ kind: 'once', session: true })).toThrow()
    expect(() => parseGrantTerm({ kind: 'until' })).toThrow()
  })
  it.each([{ session: true, once: true }, { session: true, until: '2026-11-17T00:00:00Z' }, { once: true, until: '2026-11-17T00:00:00Z' }, { session: true, once: true, until: '2026-11-17T00:00:00Z' }])('rejects mutually exclusive flags %#', value => { expect(() => parseGrantFlags(value)).toThrow() })
  it('does not receive an arbitrary session id in grant term', () => { expect(() => parseGrantTerm({ kind: 'session', sessionId: 'spoofed' })).toThrow() })
})
describe('configuration files', () => {
  it('parses YAML and fills explicit defaults', () => {
    const parsed = parsePolicy(`schemaVersion: 1\nrevision: 1\nentries:\n  ${id}:\n    alias: fake\n    category: api\n    audience: ai-and-program\n    fields:\n      api_key: {level: self}\n`)
    expect(parsed.entries[id].fields.api_key.targets).toEqual([])
    expect(validateConfiguration(config(), policy()).config.audit.retentionDays).toBe(90)
  })
  it.each(['entries: [', 'schemaVersion: 1\nschemaVersion: 1', '!!js function(){}', 'schemaVersion: 2\nentries: {}'])('rejects malformed YAML/version/duplicate keys %#', text => { expect(() => parsePolicy(text)).toThrow('INVALID_CONFIG') })
  it('provides fixed safe diagnostics without echoing malformed input', () => {
    try { parsePolicy('entries: [FAKE-SECRET') } catch (error) {
      expect(error).toMatchObject({ code: 'INVALID_CONFIG', issue: 'syntax' })
      expect(JSON.stringify(error)).not.toContain('FAKE-SECRET')
    }
  })
  it('rejects duplicate aliases', () => {
    const p = policy()
    expect(() => parsePolicy({ ...p, entries: { ...p.entries, [FAKE_ENTRY_IDS.admin]: structuredClone(p.entries[id]) } })).toThrow('INVALID_CONFIG')
  })
  it('rejects missing owner and contradictory audience', () => {
    const p = policy(); p.entries[id].audience = 'program-only'
    expect(() => parsePolicy(p)).toThrow('INVALID_CONFIG')
    expect(VaultPolicySchema.safeParse({ ...p, entries: { [id]: { ...p.entries[id], ownerProgram: 'missing' } } }).success).toBe(false)
  })
  it('allows explicit program ACL for manual fields', () => {
    const p = policy(); p.entries[id].fields.api_key.level = 'manual'
    expect(validateConfiguration(config(), p).policy.entries[id].fields.api_key.level).toBe('manual')
  })
  it('rejects unknown program identities, unresolved refs and missing ACL', () => {
    const p = policy()
    const unknownAcl = { ...p, entries: { [id]: { ...p.entries[id], fields: { ...p.entries[id].fields, api_key: { ...p.entries[id].fields.api_key, programAccess: { unknown: ['read'] } } } } } }
    expect(() => validateConfiguration(config(), unknownAcl)).toThrow('INVALID_CONFIG')
    const c = config(); c.credentialBindings.EXAMPLE_API_KEY.ref = formatRef(id, 'missing')
    expect(() => validateConfiguration(c, policy())).toThrow('INVALID_CONFIG')
    const noAcl = policy(); noAcl.entries[id].fields.api_key.programAccess['dsh.vsp'] = []
    expect(() => validateConfiguration(config(), noAcl)).toThrow('INVALID_CONFIG')
  })
  it.each([{ kind: 'network', scheme: 'https', host: '*.example.invalid', port: 443 }, { kind: 'network', scheme: 'https', host: 'api.invalid/path', port: 443 }, { kind: 'network', scheme: 'https', host: 'api.invalid:80', port: 80 }, { kind: 'network', scheme: 'https', host: 'api.invalid', port: 0 }, { kind: 'local', hostId: 'example-host', use: 'ssh' }])('rejects invalid policy target %#', target => {
    const p = policy(); const input = structuredClone(p) as Record<string, unknown>
    const entry = { ...p.entries[id], fields: { ...p.entries[id].fields, api_key: { ...p.entries[id].fields.api_key, targets: [target] } } }
    input.entries = { [id]: entry }; expect(() => parsePolicy(input)).toThrow('INVALID_CONFIG')
  })
  it('rejects plaintext config fields and simultaneous BaseURL forms', () => {
    expect(() => parseConfig({ ...config(), masterPassword: 'FAKE-NOT-ALLOWED' })).toThrow('INVALID_CONFIG')
    const c = config(); expect(VaultConfigSchema.safeParse({ ...c, connectionBindings: { fake: { baseURLRef: ref, baseURL: 'https://fake.invalid' } } }).success).toBe(false)
  })
})
describe('model tools and targets', () => {
  it('defaults list size and request term', () => { expect(VaultListParamsSchema.parse({}).limit).toBe(30); expect(VaultRequestParamsSchema.parse({ refs: [ref], purpose: 'FAKE', request_id: 'r' }).requested.kind).toBe('session') })
  it('accepts empty-domain local-env, rejects detached, role/session spoofing and unsafe env', () => {
    expect(VaultUseParamsSchema.safeParse(use()).success).toBe(true)
    for (const name of ['PATH', 'DSH_HOME', 'LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV']) expect(VaultUseParamsSchema.safeParse({ ...use(), bindings: [{ ref, destination: `env:${name}` }] }).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse({ ...use(), session_id: 'spoofed' }).success).toBe(false)
    expect(TargetSchema.safeParse({ kind: 'local-env', command: 'echo', detached: true }).success).toBe(false)
  })
  it('does not allow binding destinations across execution types', () => {
    expect(VaultUseParamsSchema.safeParse({ ...use(), target: { kind: 'local-sudo', command: 'true', host_id: 'example-host' } }).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse({ ...use(), bindings: [{ ref, destination: 'sudo-auth-stdin' }], target: { kind: 'local-sudo', command: 'true', host_id: 'example-host' } }).success).toBe(true)
  })
  it('browser accepts only current-page verification fields, never tabId', () => {
    const target = { kind: 'browser-fill', page_id: 'current-page', expected_origin: 'https://fake.invalid', fields: [{ locator_id: 'password', selector: '#password' }] }
    const input = { ...use(), target, bindings: [{ ref, destination: 'browser:password' }] }
    expect(VaultUseParamsSchema.safeParse(input).success).toBe(true)
    expect(TargetSchema.safeParse({ ...target, tabId: 'borrowed-tab' }).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse({ ...input, bindings: [{ ref, destination: 'browser:unknown' }] }).success).toBe(false)
  })
  it('rejects HTTP userinfo/Host overrides and header line injection', () => {
    const target = { kind: 'http', method: 'GET', url: 'https://fake.invalid/path' }
    for (const bad of [{ ...target, url: 'https://u:p@fake.invalid' }, { ...target, headers: { Host: 'wrong.invalid' } }, { ...target, headers: { 'X-Key': 'a\r\nb' } }]) expect(TargetSchema.safeParse(bad).success).toBe(false)
  })
  it('does not put protected or program-only values into metadata', () => {
    const base = { entryId: id, alias: 'fake', publicName: 'FAKE', category: 'api', audience: 'ai-and-program', revision: '1' }
    const field = { fieldId: 'api_key', ref, level: 'self', eligibility: { usable: true, requestable: false }, targets: [], value: 'FAKE-SECRET' }
    expect(PublicEntrySchema.safeParse({ ...base, fields: [field] }).success).toBe(false)
    const { value: _secret, ...noValue } = field
    expect(PublicEntrySchema.safeParse({ ...base, fields: [{ ...noValue, level: 'manual' }] }).success).toBe(false)
    expect(PublicEntrySchema.safeParse({ ...base, audience: 'program-only', fields: [{ ...field, level: 'visible', visibleValue: 'FAKE' }] }).success).toBe(false)
  })
  it('checks use result states and exports all JSON tool schemas', () => {
    expect(VaultUseResultSchema.safeParse({ operationId: 'o', status: 'completed', redactedFields: [] }).success).toBe(false)
    expect(Object.keys(toolJSONSchemas())).toEqual(['vault_list', 'vault_resolve', 'vault_use', 'vault_request'])
    expect(ERROR_CODES).toContain('PAGE_QUARANTINED'); expect(ERROR_CODES).toContain('EXECUTION_CAPABILITY_DENIED')
  })
})
