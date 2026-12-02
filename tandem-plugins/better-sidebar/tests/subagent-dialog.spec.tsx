// @vitest-environment jsdom
/**
 * Subagent dialog page (spec 04 §3.3): navigations add or re-select chips,
 * unselected children stay mounted (no reload, draft kept), the list is
 * bounded, closing a chip releases its child, and Tasks opens land here.
 */
import { describe, expect, it, vi } from 'vitest'
import { act, createElement, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { closeChip, MAX_CHILDREN, NO_CHIPS, openChip } from '../src/client/subagent-dialog/model.ts'
import { SubagentDialog, childIdOf, type SubagentDialogProps } from '../src/client/subagent-dialog/SubagentDialog.tsx'
import { openInSubagentDialog } from '../src/client/subagent-dialog/register.ts'
import type { Context } from '../src/context-types.ts'
import { setupReactAct } from './test-utils.ts'
setupReactAct()

const address = (id: string): string => `dsh-resource://subagentchat/session/${id}?parent=root&mode=continuable`

describe('chip model', () => {
  it('adds, re-selects, closes and bounds the list', () => {
    let chips = openChip(NO_CHIPS, address('a'))
    chips = openChip(chips, address('b'))
    expect(chips.selected).toBe(address('b'))
    chips = openChip(chips, address('a'))
    expect(chips.addresses).toEqual([address('a'), address('b')])
    expect(chips.selected).toBe(address('a'))
    chips = closeChip(chips, address('a'))
    expect(chips).toEqual({ addresses: [address('b')], selected: address('b') })
    for (let index = 0; index < MAX_CHILDREN + 3; index += 1) chips = openChip(chips, address(`c${index}`))
    expect(chips.addresses).toHaveLength(MAX_CHILDREN)
    expect(chips.selected).toBe(address(`c${MAX_CHILDREN + 2}`))
    expect(childIdOf(address('x y'))).toBe('x y')
  })
})

describe('page body', () => {
  function harness() {
    localStorage.clear()
    let navigation = { params: undefined as unknown, revision: 0 }
    const listeners = new Set<() => void>()
    const held = new Map<string, number>()
    const mounts: string[] = []
    function Conversation({ child }: { child: string }): ReactNode {
      const [draft, setDraft] = useState('')
      return <textarea data-draft={child} value={draft} onChange={event => setDraft(event.target.value)} />
    }
    const props: SubagentDialogProps = {
      useTabInfo: () => {
        const [, force] = useState(0)
        listeners.add(() => force(value => value + 1))
        return { tab: { id: 'dialog-tab', navigation } }
      },
      useResource: (target: string) => {
        const [id] = useState(() => { mounts.push(target); return target })
        held.set(id, (held.get(id) ?? 0) + 1)
        return { status: 'live', value: { reference: childIdOf(target) } }
      },
      useSessions: select => select({
        byId: {
          a: { displayTitle: 'Alpha', running: true },
          b: { projectionValues: { subagent: { label: 'Beta' } } },
          c: { displayTitle: 'Gamma' },
          d: { displayTitle: 'Delta' },
          e: { displayTitle: 'Epsilon' },
          f: { displayTitle: 'Zeta' },
          'g-uuid-12345678': { projectionValues: { subagent: { label: 'Overflow Worker [executor/hard:12345678-abcd]' } } },
        },
      }),
      SessionProvider: ({ session, children }) => <div data-session={String(session)}>{children}</div>,
      renderSlot: () => null,
      openMain: vi.fn(),
    }
    const Body = (): ReactNode => (
      <SubagentDialog {...props} renderSlot={() => <Conversation child="x" />} />
    )
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => { root.render(createElement(Body)) })
    return {
      host, props, mounts,
      navigate(target: string) {
        navigation = { params: { address: target }, revision: navigation.revision + 1 }
        act(() => { for (const listener of [...listeners]) listener() })
      },
      unmount() { act(() => { root.unmount() }); host.remove() },
    }
  }

  it('shows the start hint, then one chip per child with the selected one visible', () => {
    const h = harness()
    try {
      expect(h.host.querySelector('[data-subagent-dialog-empty]')?.textContent).toBe('Open a conversation from a node in Tasks')
      h.navigate(address('a'))
      h.navigate(address('b'))
      const chips = [...h.host.querySelectorAll('[data-subagent-chip]')].map(chip => chip.textContent)
      expect(chips).toEqual(['AAlpha', 'BBeta'])
      const children = [...h.host.querySelectorAll<HTMLElement>('[data-subagent-dialog-child]')]
      expect(children.map(child => child.hidden)).toEqual([true, false])
    } finally { h.unmount() }
  })

  it('switching keeps the other child mounted with its draft, without re-reading it', () => {
    const h = harness()
    try {
      h.navigate(address('a'))
      const draft = h.host.querySelector<HTMLTextAreaElement>('[data-subagent-dialog-child="a"] textarea')!
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(draft, 'half typed')
        draft.dispatchEvent(new Event('input', { bubbles: true }))
      })
      h.navigate(address('b'))
      act(() => { h.host.querySelector<HTMLButtonElement>('[data-subagent-chip="a"] [role="tab"]')!.click() })
      expect(h.host.querySelector<HTMLTextAreaElement>('[data-subagent-dialog-child="a"] textarea')!.value).toBe('half typed')
      expect(h.mounts.filter(target => target === address('a'))).toHaveLength(1)
      act(() => { h.host.querySelector<HTMLButtonElement>('[data-subagent-chip="a"] button[aria-label^="Close"]')!.click() })
      expect(h.host.querySelector('[data-subagent-dialog-child="a"]')).toBeNull()
      act(() => { h.host.querySelector<HTMLButtonElement>('button:not([role])[class*="openMain"]')?.click() })
    } finally { h.unmount() }
  })

  it('resolves human display titles instead of raw UUIDs in the overflow menu', () => {
    const h = harness()
    try {
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g-uuid-12345678']) h.navigate(address(id))
      const overflowBtn = h.host.querySelector<HTMLButtonElement>('button[aria-label*="More"]')!
      expect(overflowBtn).not.toBeNull()
      act(() => { overflowBtn.click() })
      const menuItems = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)
      expect(menuItems).toContain('Overflow Worker')
      expect(menuItems.join(' ')).not.toContain('g-uuid-12345678')
      expect(menuItems.join(' ')).not.toContain('executor/hard')
    } finally { h.unmount() }
  })
})

it('a Tasks open lands in the dialog page when it is registered, else reports false', () => {
  const openTab = vi.fn()
  const withPage = { get: (name: string) => (name === 'sidebarRightTabs' ? { get: (kind: string) => (kind === 'subagent-dialog' ? {} : undefined) } : { openTab }) } as unknown as Context
  expect(openInSubagentDialog(withPage, { parentSessionId: 'root', childSessionId: 'a', mode: 'continuable' } as never)).toBe(true)
  expect(openTab).toHaveBeenCalledWith('subagent-dialog', { params: { address: address('a') } })
  const without = { get: () => undefined } as unknown as Context
  expect(openInSubagentDialog(without, { parentSessionId: 'root', childSessionId: 'a', mode: 'continuable' } as never)).toBe(false)
})

it('saves the chip list per page and restores only chat addresses', async () => {
  const { loadChips, saveChips } = await import('../src/client/subagent-dialog/model.ts')
  saveChips('t1', { addresses: [address('a'), address('b')], selected: address('b') })
  expect(loadChips('t1')).toEqual({ addresses: [address('a'), address('b')], selected: address('b') })
  localStorage.setItem('dsh-better-sidebar.subagent-dialog.v1.t2', JSON.stringify({ addresses: ['https://x', address('c')], selected: 'nope' }))
  expect(loadChips('t2')).toEqual({ addresses: [address('c')], selected: address('c') })
  saveChips('t1', { addresses: [], selected: undefined })
  expect(loadChips('t1').addresses).toEqual([])
})
