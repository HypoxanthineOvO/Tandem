import { describe, expect, it } from 'vitest'
import { FakeVaultStore, FAKE_ENTRY_IDS } from '../src/store/fake.ts'
import { registerVaultTab } from '../src/client/index.tsx'
import { createUnavailableRedactor } from '../src/redactor/index.ts'

const id = FAKE_ENTRY_IDS.api

describe('FakeVaultStore development adapter', () => {
  it('lists metadata without values and returns defensive snapshots', async () => {
    const store = new FakeVaultStore()
    const page = await store.list(); expect(page.items).toHaveLength(3)
    expect(JSON.stringify(page)).not.toContain('FAKE-API-KEY')
    page.items[0].alias = 'changed'
    expect((await store.list()).items[0].alias).toBe('fake-api')
    await store.dispose()
  })
  it('reads selected fake fields and rejects unknown fields', async () => {
    const store = new FakeVaultStore()
    expect((await store.readFields({ entryId: id, fieldIds: ['api_key'] })).values).toEqual({ api_key: 'FAKE-API-KEY-NOT-A-CREDENTIAL' })
    await expect(store.readFields({ entryId: id, fieldIds: ['missing'] })).rejects.toThrow('FIELD_NOT_FOUND')
    await store.dispose()
  })
  it('uses CAS and idempotent requestId without replaying mutation', async () => {
    const store = new FakeVaultStore()
    const input = { entryId: id, patch: [{ op: 'set' as const, fieldId: 'api_key', value: 'FAKE-ROTATED' }], expectedRevision: 'fake-1', requestId: 'fake-write' }
    const first = await store.writeFields(input)
    expect(await store.writeFields(input)).toEqual(first)
    await expect(store.writeFields({ ...input, requestId: 'another-write' })).rejects.toThrow('REVISION_CONFLICT')
    await expect(store.writeFields({ ...input, patch: [{ op: 'set', fieldId: 'api_key', value: 'FAKE-DIFFERENT' }] })).rejects.toThrow('REQUEST_ID_CONFLICT')
    expect((await store.readFields({ entryId: id, fieldIds: ['api_key'] })).values.api_key).toBe('FAKE-ROTATED')
    await store.dispose()
  })
  it('explicit delete is distinct from undefined and writes all fields atomically', async () => {
    const store = new FakeVaultStore()
    await expect(store.writeFields({ entryId: id, patch: [{ op: 'set', fieldId: 'api_key', value: 'FAKE-CHANGED' }, { op: 'set', fieldId: 'unknown', value: 'FAKE' }], expectedRevision: 'fake-1', requestId: 'invalid' })).rejects.toThrow('FIELD_NOT_FOUND')
    expect((await store.readFields({ entryId: id, fieldIds: ['api_key'] })).values.api_key).toBe('FAKE-API-KEY-NOT-A-CREDENTIAL')
    await store.writeFields({ entryId: id, patch: [{ op: 'delete', fieldId: 'api_key' }], expectedRevision: 'fake-1', requestId: 'delete' })
    await expect(store.readFields({ entryId: id, fieldIds: ['api_key'] })).rejects.toThrow('FIELD_NOT_FOUND')
    await store.dispose()
  })
  it('writes login state in one revision and rejects stale refresh', async () => {
    const store = new FakeVaultStore()
    const input = { entryId: FAKE_ENTRY_IDS.login, state: { schemaVersion: 1 as const, accessToken: 'FAKE-ACCESS-NEW', refreshToken: 'FAKE-REFRESH-NEW', expiresAt: '2099-01-02T00:00:00Z' }, expectedRevision: 'fake-1', requestId: 'refresh' }
    const result = await store.updateLoginState(input)
    expect(result.persisted).toBe(true)
    const read = await store.readFields({ entryId: FAKE_ENTRY_IDS.login, fieldIds: ['access_token', 'refresh_token'] })
    expect(read.values).toEqual({ access_token: 'FAKE-ACCESS-NEW', refresh_token: 'FAKE-REFRESH-NEW' }); expect(read.revision).toBe(result.revision)
    await expect(store.updateLoginState({ ...input, requestId: 'stale' })).rejects.toThrow('REVISION_CONFLICT')
    await store.dispose()
  })
  it('pauses writes in external edit mode and denies reads while locked', async () => {
    const store = new FakeVaultStore()
    const status = await store.externalEdit({ action: 'begin', requestId: 'begin', expectedRevision: 'fake-1' })
    expect(status.writingPaused).toBe(true)
    await expect(store.writeFields({ entryId: id, patch: [{ op: 'delete', fieldId: 'api_key' }], expectedRevision: 'fake-1', requestId: 'paused' })).rejects.toThrow('EXTERNAL_EDIT_ACTIVE')
    expect((await store.readFields({ entryId: id, fieldIds: ['api_key'] })).values.api_key).toContain('FAKE-')
    await store.externalEdit({ action: 'end', requestId: 'end', expectedRevision: status.revision })
    await store.lock(); await expect(store.readFields({ entryId: id, fieldIds: ['api_key'] })).rejects.toThrow('VAULT_LOCKED')
    await store.unlock(); expect((await store.status()).available).toBe(true)
    await store.dispose(); expect((await store.status()).available).toBe(false)
  })
})
describe('skeleton registration and fail-closed defaults', () => {
  it('registers one single-instance 密钥 tab and forwards disposal', () => {
    let registered = 0
    const dispose = registerVaultTab({ registerTab(descriptor) { expect(descriptor.id).toBe('secret-vault'); expect(typeof descriptor.title === 'function' ? descriptor.title() : descriptor.title).toBe('密钥'); expect(descriptor.single).toBe(true); registered++; return () => { registered-- } } }, { i18n: { t: (key: string) => key === 'tabTitle' ? '密钥' : '' } } as unknown as Parameters<typeof registerVaultTab>[1])
    expect(registered).toBe(1); dispose(); expect(registered).toBe(0)
  })
  it('cannot silently redact before implementation', async () => {
    const redactor = createUnavailableRedactor(); expect(redactor.ready()).toBe(false)
    expect(() => redactor.register(id, 'api_key', 'FAKE')).toThrow('REDACTION_UNAVAILABLE')
  })
})
