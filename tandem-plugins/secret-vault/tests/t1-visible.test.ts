import { describe, expect, it } from 'vitest'
import { FakeVaultStore } from '../src/store/fake.ts'
import type { EntryPolicy } from '../src/contract/config.ts'

const id = '11111111-1111-4111-8111-111111111111'
const policy: EntryPolicy = { alias: 'visible-fixture', category: 'api', audience: 'ai-and-program', fields: Object.fromEntries((['visible', 'self', 'request', 'manual'] as const).map(level => [level, { level, targets: [], programAccess: {} }])) }
async function fixture(programOnly = false) {
  const store = new FakeVaultStore([])
  const entryPolicy: EntryPolicy = programOnly ? { ...policy, audience: 'program-only', ownerProgram: 'fixture', fields: { visible: { ...policy.fields.visible, programAccess: { fixture: ['read'] } } } } : policy
  await store.createEntry({ entryId: id, policy: entryPolicy, values: { visible: 'https://visible.example.invalid', self: 'FAKE-self', request: 'FAKE-request', manual: 'FAKE-manual' }, requestId: 'create', expectedRevision: 'fake-1' })
  return store
}
const read = (fieldIds: string[], snapshot = policy) => ({ entryId: id, fieldIds, policyRevision: 'policy-submit-1', policy: snapshot })

describe('T1 checked host-only visible projection', () => {
  it('returns visible values unchanged', async () => { const store = await fixture(); expect((await store.readVisibleFields(read(['visible']))).values).toEqual({ visible: 'https://visible.example.invalid' }) })
  it.each(['self', 'request', 'manual'])('refuses %s even when batched with visible', async field => { const store = await fixture(); await expect(store.readVisibleFields(read(['visible', field]))).rejects.toMatchObject({ code: 'PROGRAM_ACCESS_DENIED' }) })
  it('rejects a program-only snapshot even for visible fields', async () => { const store = await fixture(); const program: EntryPolicy = { ...policy, audience: 'program-only', ownerProgram: 'fixture', fields: { visible: { ...policy.fields.visible, programAccess: { fixture: ['read'] } } } }; await expect(store.readVisibleFields(read(['visible'], program))).rejects.toMatchObject({ code: 'PROGRAM_ONLY' }) })
  it('rejects misbound public snapshot for an actual program-only entry', async () => { const store = await fixture(true); await expect(store.readVisibleFields(read(['visible']))).rejects.toMatchObject({ code: 'PROGRAM_ONLY' }) })
  it('requires policy revision and an existing allowed field', async () => { const store = await fixture(); await expect(store.readVisibleFields({ ...read(['visible']), policyRevision: '' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); await expect(store.readVisibleFields(read(['unknown']))).rejects.toMatchObject({ code: 'FIELD_NOT_FOUND' }) })
  it('retains entry revision checking', async () => { const store = await fixture(); await expect(store.readVisibleFields({ ...read(['visible']), expectedRevision: 'stale' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' }) })
})
