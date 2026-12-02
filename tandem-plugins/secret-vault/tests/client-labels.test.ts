import { describe, expect, it } from 'vitest'
import type { UserEntryMetadata } from '../src/contract/index.ts'
import { categoryTitle, entryDisplayName, entryIdentity, entryKind, entryMatches, errorText } from '../src/client/labels.ts'
import type { VaultTranslator } from '../src/client/text.ts'

const t: VaultTranslator = {
  locale: 'zh',
  t: (key: string) => ({ categoryAccount: '账号密码', categoryApi: '密钥 / Token', categoryGeneric: '其他', errorUNKNOWN: '未知错误', errorVAULT_LOCKED: '已锁定' })[key] ?? key,
}

function entry(category: string, extra: Partial<UserEntryMetadata> = {}): UserEntryMetadata {
  return { entryId: `id-${category}`, alias: `${category}-alias`, category, audience: 'ai-and-program', publicName: '', revision: '1', fields: [], ...extra }
}

describe('entry kinds', () => {
  it('groups typed, account, key and unknown categories', () => {
    expect(entryKind(entry('account'))).toBe('account')
    expect(entryKind(entry('login'))).toBe('account')
    expect(entryKind(entry('api'))).toBe('api')
    expect(entryKind(entry('key'))).toBe('api')
    expect(entryKind(entry('generic'))).toBe('generic')
    expect(categoryTitle(t, 'generic')).toBe('其他')
  })
})

describe('public identity and search', () => {
  it('falls back to top-level site, username and baseUrl for untyped entries', () => {
    const untyped = entry('generic', { site: 'cli.example.invalid', username: 'cli-user', baseUrl: 'https://api.cli.example.invalid/' })
    expect(entryIdentity(untyped)).toEqual({ site: 'cli.example.invalid', username: 'cli-user', baseUrl: 'https://api.cli.example.invalid/' })
    expect(entryMatches(untyped, 'cli-user')).toBe(true)
    expect(entryMatches(untyped, 'api.cli')).toBe(true)
    expect(entryMatches(untyped, 'generic-alias')).toBe(true)
    expect(entryMatches(untyped, 'missing')).toBe(false)
  })
  it('prefers typed values over top-level metadata', () => {
    const typed = entry('api', { site: 'old.invalid', typed: { kind: 'api', entryId: 'id-api', revision: '1', name: 'n', description: '', level: 'self', updatedAt: '2026-11-20T00:00:00.000Z', site: 'new.invalid', baseUrl: 'https://typed.invalid/', allowPrivateOrigin: false, keys: [] } })
    expect(entryIdentity(typed)).toMatchObject({ site: 'new.invalid', baseUrl: 'https://typed.invalid/' })
  })
  it('names entries by public name, then alias, and maps unknown error codes', () => {
    expect(entryDisplayName(entry('api'))).toBe('api-alias')
    expect(entryDisplayName(entry('api', { publicName: 'Shown' }))).toBe('Shown')
    expect(errorText(t, 'VAULT_LOCKED')).toBe('已锁定')
    expect(errorText(t, 'NOPE')).toBe('未知错误')
  })
})
