/**
 * Register the subagent dialog page in the native right column: the tab type
 * (no guide entry — it opens from the Tasks page's "open conversation"), its
 * body with the one child slot it renders per child, and that slot's embedded
 * Conversation panel. Each part lives for the calling plugin's fiber.
 */
import type { Context, SidebarSubagentAddress } from '../../context-types.ts'
import { t } from '../locales.ts'
import { subagentChatAddress } from '../subagent-chat.ts'
import { DIALOG_CONVERSATION_SLOT, DialogConversation, SubagentDialog, childIdOf } from './SubagentDialog.tsx'

/** The page kind. */
export const SUBAGENT_DIALOG_KIND = 'subagent-dialog'

/** The page's implementation id. */
const SUBAGENT_DIALOG_ID = 'dsh-better-sidebar:subagent-dialog'

interface TabsFace {
  register(definition: { id: string; kind: string; keepMounted?: boolean; priority?: string; title: (address: string) => string }): () => void
  get?(kind: string): unknown
}

interface RightFace {
  openTab?(kind: string, options?: { params?: Record<string, unknown> }): void
}

/** Workspace navigation face (main-column open). */
interface WorkspaceFace {
  openSession?(target: SidebarSubagentAddress | string): void
}

/**
 * Register the page.
 * @param ctx - the client context.
 * @returns the disposer.
 */
export function registerSubagentDialog(ctx: Context): () => void {
  const disposers: Array<() => void> = []
  const seat = (ctx as unknown as { inject(names: string[], body: (injected: Context) => () => void): { dispose(): unknown } }).inject(['sidebarRightTabs'], (injected) => {
    const tabs = injected.get('sidebarRightTabs') as unknown as TabsFace | undefined
    if (tabs === undefined) return () => {}
    const own: Array<() => void> = []
    own.push(tabs.register({ id: SUBAGENT_DIALOG_ID, kind: SUBAGENT_DIALOG_KIND, keepMounted: true, priority: 'extension', title: () => t('subagentDialog') }))
    own.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: SUBAGENT_DIALOG_ID,
      children: { [DIALOG_CONVERSATION_SLOT]: { kind: 'single', scope: 'session' } },
      inject: () => ({
        openMain: (address: string) => {
          const parsed = new URL(address)
          const parentSessionId = parsed.searchParams.get('parent') ?? ''
          const mode = parsed.searchParams.get('mode') ?? 'unknown'
          const target = { parentSessionId, childSessionId: childIdOf(address), mode } as SidebarSubagentAddress
          ;(ctx.get('uiWorkspace') as unknown as WorkspaceFace | undefined)?.openSession?.(target)
        },
      }),
    }, SubagentDialog)))
    own.push(ctx.slots.inject(DIALOG_CONVERSATION_SLOT, () => ctx.slots.register({ name: DIALOG_CONVERSATION_SLOT }, DialogConversation)))
    return () => { for (const dispose of own.reverse()) dispose() }
  })
  disposers.push(() => { void seat.dispose() })
  return () => { for (const dispose of disposers) dispose() }
}

/**
 * Open (or re-select) one child in the subagent dialog page.
 * @param ctx - the client context.
 * @param address - the child's lineage.
 * @returns whether the page took it; `false` when the page type is absent.
 */
export function openInSubagentDialog(ctx: Context, address: SidebarSubagentAddress): boolean {
  try {
    const tabs = ctx.get('sidebarRightTabs') as unknown as TabsFace | undefined
    const right = ctx.get('sidebarRight') as unknown as RightFace | undefined
    if (tabs?.get?.(SUBAGENT_DIALOG_KIND) === undefined || typeof right?.openTab !== 'function') return false
    right.openTab(SUBAGENT_DIALOG_KIND, { params: { address: subagentChatAddress(address) } })
    return true
  } catch (error) {
    console.error('[dsh-better-sidebar] open the subagent dialog failed:', error)
    return false
  }
}
