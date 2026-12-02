import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  computeRequestFingerprint, NormalizedExecutionRequestSchema, formatRef, ERROR_CODES,
  GrantCardDecisionSchema, USER_RPC_METHODS, SECRET_USER_RPC_METHODS, TOOL_NAMES,
  TargetSchema, VaultUseParamsSchema,
} from '../src/contract/index.ts'
import type { NormalizedExecutionRequest } from '../src/contract/index.ts'
import type { SecretWorkerRequest, SecretWorkerReply } from '../src/contract/private.ts'

const entryId = '11111111-1111-4111-8111-111111111111', ref = formatRef(entryId, 'api_key')
const normalized = (): NormalizedExecutionRequest => ({ sessionId: 'FAKE-session',
  bindings: [{ ref, destination: 'env:EXAMPLE_API_KEY' }],
  target: { kind: 'local-env', command: 'echo FAKE', workdir: '/FAKE/work' },
  purposeId: null, purpose: 'FAKE test', timeoutMs: 1000 })

describe('rev2 host request fingerprint', () => {
  it('uses SHA-256 over key-sorted canonical JSON, independent of insertion order', async () => {
    const input = normalized()
    const canonical = JSON.stringify({ bindings: [{ destination: 'env:EXAMPLE_API_KEY', ref }],
      purpose: 'FAKE test', purposeId: null, sessionId: 'FAKE-session',
      target: { command: 'echo FAKE', kind: 'local-env', workdir: '/FAKE/work' }, timeoutMs: 1000 })
    const expected = createHash('sha256').update(canonical).digest('hex')
    expect(await computeRequestFingerprint(input)).toBe(expected)
    expect(await computeRequestFingerprint({ ...input, target: { workdir: '/FAKE/work', command: 'echo FAKE', kind: 'local-env' } })).toBe(expected)
    expect(input).toEqual(normalized())
  })
  it('binds real session, ref/destination, command/workdir, purpose, grant and timeout', async () => {
    const input = normalized(), original = await computeRequestFingerprint(input)
    const variants: NormalizedExecutionRequest[] = [
      { ...input, sessionId: 'FAKE-other-session' },
      { ...input, bindings: [{ ref: formatRef(entryId, 'other_key'), destination: 'env:EXAMPLE_API_KEY' }] },
      { ...input, bindings: [{ ref, destination: 'env:OTHER_KEY' }] },
      { ...input, target: { kind: 'local-env', command: 'echo OTHER', workdir: '/FAKE/work' } },
      { ...input, target: { kind: 'local-env', command: 'echo FAKE', workdir: '/FAKE/other' } },
      { ...input, purposeId: 'FAKE-approved-purpose' }, { ...input, timeoutMs: 2000 },
      { ...input, grantId: 'FAKE-other-grant' },
    ]
    for (const candidate of variants) expect(await computeRequestFingerprint(candidate)).not.toBe(original)
  })
  it('binds complete HTTP structure and browser page identity, not their audit summary', async () => {
    const target = { kind: 'http', method: 'POST', url: 'https://fake.invalid/path?a=1', headers: { 'X-Public': 'FAKE' }, body: 'FAKE body' } as const
    const input: NormalizedExecutionRequest = { ...normalized(), bindings: [{ ref, destination: 'header:X-Fake' }], target }
    const hash = await computeRequestFingerprint(input)
    for (const candidate of [{ ...target, method: 'PUT' as const }, { ...target, url: 'https://fake.invalid/path?a=2' },
      { ...target, headers: { 'X-Public': 'OTHER' } }, { ...target, body: 'OTHER body' }])
      expect(await computeRequestFingerprint({ ...input, target: candidate })).not.toBe(hash)
    const page = { kind: 'browser-fill', page_id: 'FAKE-page', expected_origin: 'https://fake.invalid', fields: [{ locator_id: 'key', selector: '#key' }] } as const
    const browser: NormalizedExecutionRequest = { ...normalized(), bindings: [{ ref, destination: 'browser:key' }], target: { ...page, fields: [...page.fields] } }
    expect(await computeRequestFingerprint({ ...browser, target: { ...browser.target, ...page, page_id: 'FAKE-other-page', fields: [...page.fields] } })).not.toBe(await computeRequestFingerprint(browser))
  })
  it('rejects AI digest/secret extras and summary-only targets without echoing payloads', async () => {
    expect(NormalizedExecutionRequestSchema.safeParse({ ...normalized(), operation_digest: 'FAKE' }).success).toBe(false)
    await expect(computeRequestFingerprint({ ...normalized(), values: { api_key: 'FAKE-NOT-PUBLIC' } } as unknown as NormalizedExecutionRequest)).rejects.toThrow('INVALID_REQUEST')
    expect(NormalizedExecutionRequestSchema.safeParse({ ...normalized(), target: { kind: 'local-env' } }).success).toBe(false)
    expect(ERROR_CODES).toContain('REQUEST_ID_CONFLICT')
  })
})

describe('rev2 user decision and private IPC', () => {
  const decision = { requestId: 'FAKE-user-action', expectedRevision: 'FAKE-grants:0', cardRef: 'FAKE-card', expectedCardRevision: 'FAKE-policy:1' }
  it.each([{ kind: 'session' }, { kind: 'once' }, { kind: 'until', expires_at: '2026-11-17T00:00:00Z' }])('approves with explicit user-selected term %#', term => {
    expect(GrantCardDecisionSchema.safeParse({ ...decision, decision: 'approve', term }).success).toBe(true)
  })
  it('requires independent revision tokens and forbids deny terms or forged session roots', () => {
    expect(GrantCardDecisionSchema.parse({ ...decision, decision: 'deny' })).toEqual({ ...decision, decision: 'deny' })
    const { expectedCardRevision: _, ...withoutCardRevision } = decision
    const { expectedRevision: __, ...withoutServiceRevision } = decision
    for (const input of [{ ...withoutCardRevision, decision: 'deny' }, { ...withoutServiceRevision, decision: 'deny' },
      { ...decision, decision: 'approve' }, { ...decision, decision: 'deny', term: { kind: 'once' } },
      { ...decision, decision: 'approve', term: { kind: 'once' }, sessionId: 'FORGED' }])
      expect(GrantCardDecisionSchema.safeParse(input).success).toBe(false)
  })
  it('keeps decisions user-only, classifies rebind as secret and removes cancelled migration', () => {
    for (const method of ['grants.decide', 'cards.get', 'cards.listPending', 'rebindMaster']) expect(USER_RPC_METHODS).toContain(method)
    expect(SECRET_USER_RPC_METHODS).toContain('rebindMaster')
    expect(USER_RPC_METHODS.some(method => method.startsWith('migration.'))).toBe(false)
    expect(TOOL_NAMES).toEqual(['vault_list', 'vault_resolve', 'vault_use', 'vault_request'])
  })
  it('covers setup/rebind/entry/external-edit without changing the legacy worker replies', () => {
    const mutation = { requestId: 'FAKE', expectedRevision: 'FAKE:0' }
    const requests: SecretWorkerRequest[] = [
      { id: 'FAKE', op: 'setup', input: { ...mutation, database: '/FAKE/new.kdbx', vaultId: entryId, masterPassword: 'FAKE-MASTER', keyFile: null, create: true } },
      { id: 'FAKE', op: 'rebindMaster', input: { ...mutation, master: new Uint8Array([70, 65, 75, 69]) } },
      { id: 'FAKE', op: 'list' },
      { id: 'FAKE', op: 'createEntry', input: { ...mutation, entryId, policy: { alias: 'fake', category: 'api', audience: 'ai-and-program', publicName: 'FAKE', fields: {} }, values: { api_key: 'FAKE-KEY' } } },
      { id: 'FAKE', op: 'deleteEntry', input: { ...mutation, entryId } },
      { id: 'FAKE', op: 'externalEdit', input: { ...mutation, action: 'begin' } },
    ]
    const reply: SecretWorkerReply = { id: 'FAKE', op: 'deleteEntry', ok: true, result: { revision: 'FAKE:1' } }
    expect(requests.map(item => item.op)).toEqual(['setup', 'rebindMaster', 'list', 'createEntry', 'deleteEntry', 'externalEdit'])
    expect(reply.result.revision).toBe('FAKE:1')
  })
})

describe('rev2 HTTP schema conflict checks (executor deferred)', () => {
  const target = { kind: 'http', method: 'POST', url: 'https://fake.invalid' }
  const use = (bindings: unknown[], headers?: Record<string, string>) => ({ bindings, purpose: 'FAKE', request_id: 'FAKE', target: { ...target, ...(headers ? { headers } : {}) } })
  it('deduplicates ordinary/secret header names case-insensitively', () => {
    expect(TargetSchema.safeParse({ ...target, headers: { 'X-Fake': 'one', 'x-fake': 'two' } }).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse(use([{ ref, destination: 'header:X-Fake' }, { ref, destination: 'header:x-fake' }])).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse(use([{ ref, destination: 'header:x-fake' }], { 'X-Fake': 'FAKE' })).success).toBe(false)
  })
  it('rejects Authorization versus basic-auth, allowing the username/password pair', () => {
    const basic = [{ ref, destination: 'basic-auth:username' }, { ref, destination: 'basic-auth:password' }]
    expect(VaultUseParamsSchema.safeParse(use(basic)).success).toBe(true)
    expect(VaultUseParamsSchema.safeParse(use([...basic, { ref, destination: 'header:AUTHORIZATION' }])).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse(use(basic, { aUtHoRiZaTiOn: 'FAKE' })).success).toBe(false)
    expect(VaultUseParamsSchema.safeParse(use([{ ref, destination: 'header:X-Fake' }])).success).toBe(true)
  })
})
