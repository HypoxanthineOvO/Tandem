import { VaultError, VaultStatusSchema, formatRef, type VaultStatus } from '../contract/common.ts'
import type { VaultStore, FakeSeed } from '../contract/modules.ts'
import type { ReadFieldsRequest, WriteFieldsRequest, UpdateLoginStateRequest, EntryCreateInput } from '../contract/private.ts'
import type { Mutation } from '../contract/user.ts'
import { fakeVaultFixture } from './fixtures.ts'
import { validateVisibleFields, type VisibleFieldsRequest } from './visible.ts'
export { fakeVaultFixture, FAKE_ENTRY_IDS } from './fixtures.ts'

/** In-memory development adapter, never selected by the shipped skeleton automatically. Not a security backend. */
export class FakeVaultStore implements VaultStore {
  private entries = new Map<string, FakeSeed>()
  private counter = 1
  private locked = false
  private editing = false
  private disposed = false
  private requests = new Map<string, { digest: string; revision: string }>()
  constructor(seed: FakeSeed[] = fakeVaultFixture()) { for (const entry of seed) this.entries.set(entry.metadata.entryId, structuredClone(entry)) }
  private live() { if (this.disposed) throw new VaultError('VAULT_UNAVAILABLE'); if (this.locked) throw new VaultError('VAULT_LOCKED') }
  private get(id: string) { const entry = this.entries.get(id); if (!entry) throw new VaultError('ENTRY_NOT_FOUND'); return entry }
  private cas(id: string, revision?: string) { const entry = this.get(id); if (revision !== undefined && entry.metadata.revision !== revision) throw new VaultError('REVISION_CONFLICT'); return entry }
  private next() { return `fake-${++this.counter}` }
  private writeReady() { this.live(); if (this.editing) throw new VaultError('EXTERNAL_EDIT_ACTIVE') }
  async status(): Promise<VaultStatus> {
    const status = this.disposed ? 'VAULT_UNAVAILABLE' : this.locked ? 'VAULT_LOCKED' : this.editing ? 'EXTERNAL_EDIT_ACTIVE' : 'READY'
    return VaultStatusSchema.parse({ configured: true, available: !this.locked && !this.disposed, ready: !this.disposed, status, revision: `fake-${this.counter}`, externalEdit: this.editing, writingPaused: this.editing || this.locked || this.disposed })
  }
  async list(input: { cursor?: string; limit?: number } = {}) {
    this.live()
    const offset = input.cursor === undefined ? 0 : Number(input.cursor), limit = input.limit ?? 30
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new VaultError('INVALID_REQUEST')
    const entries = [...this.entries.values()], next = offset + limit
    return { items: structuredClone(entries.slice(offset, next).map(e => e.metadata)), revision: `fake-${this.counter}`, ...(next < entries.length ? { nextCursor: String(next) } : {}) }
  }
  async readVisibleFields(input: VisibleFieldsRequest) {
    const read = validateVisibleFields(input)
    if (this.get(read.entryId).metadata.audience === 'program-only') throw new VaultError('PROGRAM_ONLY')
    return this.readFields(read)
  }
  async readFields(input: ReadFieldsRequest) {
    this.live(); const entry = this.cas(input.entryId, input.expectedRevision)
    const values: Record<string, string> = {}
    for (const field of input.fieldIds) {
      if (!Object.hasOwn(entry.values, field)) throw new VaultError('FIELD_NOT_FOUND', [formatRef(input.entryId, field)])
      values[field] = entry.values[field]
    }
    return { values, revision: entry.metadata.revision, ...(entry.metadata.loginStatus?.expiresAt ? { expiresAt: entry.metadata.loginStatus.expiresAt } : {}) }
  }
  async writeFields(input: WriteFieldsRequest) {
    this.writeReady()
    const digest = JSON.stringify(input), prior = this.requests.get(input.requestId)
    if (prior) { if (prior.digest !== digest) throw new VaultError('REQUEST_ID_CONFLICT'); return { revision: prior.revision } }
    const entry = this.cas(input.entryId, input.expectedRevision)
    for (const change of input.patch) if (!entry.metadata.fields.some(f => f.fieldId === change.fieldId)) throw new VaultError('FIELD_NOT_FOUND')
    const values = { ...entry.values }
    for (const patch of input.patch) { if (patch.op === 'delete') delete values[patch.fieldId]; else values[patch.fieldId] = patch.value }
    const revision = this.next()
    this.entries.set(input.entryId, { metadata: { ...entry.metadata, revision }, values })
    this.requests.set(input.requestId, { digest, revision })
    return { revision }
  }
  async updateLoginState(input: UpdateLoginStateRequest): Promise<{ revision: string; persisted: true }> {
    this.writeReady(); const entry = this.get(input.entryId)
    if (entry.metadata.category !== 'login') throw new VaultError('INVALID_REQUEST')
    const names: Record<string, string> = { accessToken: 'access_token', refreshToken: 'refresh_token', cookie: 'cookie', expiresAt: 'expires_at', refreshedAt: 'refreshed_at' }
    const patch: WriteFieldsRequest['patch'] = Object.entries(names).map(([key, fieldId]) => {
      const value = input.state[key as 'accessToken' | 'refreshToken' | 'cookie' | 'expiresAt' | 'refreshedAt']
      return typeof value === 'string' ? { op: 'set', fieldId, value } : { op: 'delete', fieldId }
    })
    const result = await this.writeFields({ entryId: input.entryId, patch, expectedRevision: input.expectedRevision, requestId: input.requestId })
    this.get(input.entryId).metadata.loginStatus = { expiresAt: input.state.expiresAt, refreshedAt: input.state.refreshedAt }
    return { ...result, persisted: true }
  }
  async createEntry(input: EntryCreateInput) {
    this.writeReady(); if (input.expectedRevision !== `fake-${this.counter}`) throw new VaultError('REVISION_CONFLICT')
    if (this.entries.has(input.entryId)) throw new VaultError('REVISION_CONFLICT')
    const metadata: FakeSeed['metadata'] = {
      entryId: input.entryId, alias: input.policy.alias, category: input.policy.category, audience: input.policy.audience,
      publicName: input.policy.publicName ?? '', publicPurpose: input.policy.publicPurpose, ownerProgram: input.policy.ownerProgram,
      revision: this.next(), fields: Object.entries(input.policy.fields).map(([fieldId, field]) => ({
        fieldId, ref: formatRef(input.entryId, fieldId), level: field.level, programAccess: field.programAccess,
        targets: field.targets.map(t => t.kind === 'local' ? t : { kind: 'network', origin: new URL(`${t.scheme}://${t.host}:${t.port}`).origin }),
      })),
    }
    this.entries.set(input.entryId, { metadata: structuredClone(metadata), values: structuredClone(input.values) })
    return structuredClone(metadata)
  }
  async deleteEntry(input: Mutation & { entryId: string }) { this.writeReady(); this.cas(input.entryId, input.expectedRevision); this.entries.delete(input.entryId); return { revision: this.next() } }
  async externalEdit(input: Mutation & { action: 'begin' | 'end' }) {
    this.live(); if (input.expectedRevision !== `fake-${this.counter}`) throw new VaultError('REVISION_CONFLICT')
    this.editing = input.action === 'begin'; this.next(); return this.status()
  }
  async setup(input: import('../contract/private.ts').SetupInput) { if (input.expectedRevision !== `fake-${this.counter}`) throw new VaultError('REVISION_CONFLICT'); return this.unlock() }
  async rebindMaster(input: import('../contract/private.ts').RebindMasterRequest) { if (input.expectedRevision !== `fake-${this.counter}`) throw new VaultError('REVISION_CONFLICT'); return this.unlock() }
  async lock() { this.locked = true; return this.status() }
  async unlock() { if (this.disposed) throw new VaultError('VAULT_UNAVAILABLE'); this.locked = false; return this.status() }
  async dispose() { this.disposed = true; this.entries.clear(); this.requests.clear() }
}
