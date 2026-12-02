import type { FakeSeed } from '../contract/modules.ts'
import { formatRef } from '../contract/common.ts'

export const FAKE_ENTRY_IDS = {
  api: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  login: '33333333-3333-4333-8333-333333333333',
} as const
/** All entries are synthetic; no fixture loader reads files, environment, CLI or keyring. */
export function fakeVaultFixture(): FakeSeed[] {
  const field = (id: string, fieldId: string, level: 'visible' | 'self' | 'request', programAccess: Record<string, Array<'read' | 'write'>> = {}) => ({
    fieldId, ref: formatRef(id, fieldId), level, targets: [], programAccess,
  })
  return [
    { metadata: {
      entryId: FAKE_ENTRY_IDS.api, alias: 'fake-api', publicName: '假 API', publicPurpose: '假数据开发', category: 'api', audience: 'ai-and-program', revision: 'fake-1',
      fields: [field(FAKE_ENTRY_IDS.api, 'api_key', 'self', { 'dsh.llm.pi-ai': ['read'], 'dsh.vsp': ['read'] }), field(FAKE_ENTRY_IDS.api, 'base_url', 'visible')],
    }, values: { api_key: 'FAKE-API-KEY-NOT-A-CREDENTIAL', base_url: 'https://fake.example.invalid' } },
    { metadata: {
      entryId: FAKE_ENTRY_IDS.admin, alias: 'fake-admin', publicName: '假管理员', category: 'account', audience: 'ai-and-program', revision: 'fake-1',
      fields: [field(FAKE_ENTRY_IDS.admin, 'password', 'request')],
    }, values: { password: 'FAKE-ADMIN-PASSWORD' } },
    { metadata: {
      entryId: FAKE_ENTRY_IDS.login, alias: 'fake-login', publicName: '假登录态', category: 'login', audience: 'program-only', ownerProgram: 'fake-refresh', revision: 'fake-1',
      fields: ['access_token', 'refresh_token', 'cookie', 'expires_at', 'refreshed_at'].map(f => field(FAKE_ENTRY_IDS.login, f, 'self', { 'fake-refresh': ['read', 'write'] })),
      loginStatus: { expiresAt: '2099-01-01T00:00:00Z', refreshedAt: '2026-11-16T00:00:00Z' },
    }, values: { access_token: 'FAKE-ACCESS-TOKEN', refresh_token: 'FAKE-REFRESH-TOKEN', cookie: 'fake_cookie=FAKE-COOKIE', expires_at: '2099-01-01T00:00:00Z', refreshed_at: '2026-11-16T00:00:00Z' } },
  ]
}
