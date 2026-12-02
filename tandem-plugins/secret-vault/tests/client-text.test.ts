import { describe, expect, it } from 'vitest'
import { DICTS, I18n, redactionNoticeKey, type VaultLocaleRuntime } from '../src/client/text.ts'

function runtime(active: string): VaultLocaleRuntime & { set(next: string): void; dicts: string[] } {
  let current = active
  const listeners = new Set<() => void>()
  return {
    dicts: [],
    register(namespace: string, locale: string) {
      this.dicts.push(`${namespace}:${locale}`)
      return () => {}
    },
    getLocale: () => ({ active: current }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next) { current = next; for (const listener of listeners) listener() },
  }
}

describe('bilingual dictionaries', () => {
  it('owns first-setup warning and state copy in both locales', () => {
    expect(redactionNoticeKey('MASTER_NOT_CONFIGURED')).toBe('redactionSetupRequired')
    expect(DICTS.zh['redactionSetupRequired']).toContain('尚未设置主密码')
    expect(DICTS.en['redactionSetupRequired']).toContain('no master password has been set')
    expect(DICTS.zh['notConfigured']).toBe('未设置')
    expect(DICTS.en['notConfigured']).toBe('Not set up')
  })
  it('keeps identical key sets in both locales', () => {
    expect(Object.keys(DICTS.zh).sort()).toEqual(Object.keys(DICTS.en).sort())
  })

  it('translates and interpolates in the active locale, switching live', () => {
    const locale = runtime('zh-CN')
    const i18n = new I18n(locale)
    expect(i18n.t('tabTitle')).toBe('密钥')
    expect(i18n.t('hoursAndMinutes', { hours: 3, minutes: 5 })).toBe('3 小时 5 分')
    let changes = 0
    i18n.subscribe(() => { changes += 1 })
    locale.set('en')
    expect(i18n.t('tabTitle')).toBe('Secrets')
    expect(changes).toBe(1)
    locale.set('en-US')
    expect(changes).toBe(1)
    i18n.dispose()
  })

  it('falls back to Chinese then the key for a missing entry', () => {
    const i18n = new I18n(runtime('en'))
    expect(i18n.t('noSuchKey')).toBe('noSuchKey')
    expect(i18n.t('cardSessionRadio')).toBe('Allow for this session')
  })
})
