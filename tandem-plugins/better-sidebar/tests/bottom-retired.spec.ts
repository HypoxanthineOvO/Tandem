// @vitest-environment jsdom
/**
 * The retired bottom workbench (spec 04 §2.1 C-05, B-13): only saved tabs keep
 * it reachable; with none left it offers nothing.
 */
import { describe, expect, it } from 'vitest'
import { createSidebarStore, legacyBottomTabs } from '../src/client/state.ts'
import { withLegacyBottomTab } from './test-utils.ts'

describe('retired bottom workbench', () => {
  it('reports saved bottom tabs only', () => {
    const store = createSidebarStore()
    store.setSession('s1')
    expect(legacyBottomTabs(store.getSnapshot().state)).toEqual([])
    store.reduce(withLegacyBottomTab)
    expect(legacyBottomTabs(store.getSnapshot().state).map(tab => tab.type)).toEqual(['terminal-bottom'])
    expect(legacyBottomTabs(undefined)).toEqual([])
  })
})
