/**
 * The right column's subagent dialog page (spec 04 §3.3, replaces Side Chat).
 *
 * One page holds several child conversations behind a switch bar. Each child
 * is the host's own `subagentchat` resource (it retains the child Session for
 * as long as this page subscribes) shown through the host's shared embedded
 * Conversation (`conversation.content`, variant `embedded`) — the same
 * component as the main conversation; its composer, model picker and locks are
 * the Conversation's. Unselected children stay mounted but hidden, so switching
 * keeps messages, scroll and draft without a reload or a skeleton; at most
 * {@link MAX_CHILDREN} are kept, and closing a chip releases its Session.
 *
 * Opening: `openTab('subagent-dialog', { params: { address } })` with the
 * child's `dsh-resource://subagentchat/session/<id>?parent=…&mode=…` address;
 * every navigation adds or re-selects that child.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { IconChevronDownOutlineRegular, IconCloseFillRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locales.ts'
import { displayTaskLabel } from '../display-label.ts'
import { closeChip, loadChips, openChip, saveChips, VISIBLE_CHIPS, type DialogChips } from './model.ts'
import css from './subagent-dialog.module.css'

/** The child slot this page declares for one embedded Conversation. */
export const DIALOG_CONVERSATION_SLOT = 'better-sidebar.subagent.conversation'

/** A session-list row as the chip reads it. */
interface ChipSession {
  title?: string
  displayTitle?: string
  running?: boolean
  projectionValues?: { subagent?: { label?: string } }
}

/** The host framework seats and injected callbacks the page body receives. */
export interface SubagentDialogProps {
  useTabInfo: () => { tab: { id: string; navigation: { params?: unknown; revision: number } } }
  useResource: (address: string) => { status: string; value?: { reference: unknown } }
  useSessions: <T>(select: (state: { byId: Record<string, ChipSession | undefined> }) => T) => T
  SessionProvider: (props: { session: unknown; children: ReactNode }) => ReactNode
  renderSlot: (name: string, owner: Record<string, never>) => ReactNode
  /** Open the child in the main column (breadcrumb back to its parent). */
  openMain: (address: string) => void
}

/**
 * The child session id named by a chat address.
 * @param address - a `dsh-resource://subagentchat/session/<id>?…` address.
 */
export function childIdOf(address: string): string {
  try {
    const url = new URL(address)
    return decodeURIComponent(url.pathname.split('/').filter(Boolean)[1] ?? '')
  } catch {
    return ''
  }
}

/** One child conversation, mounted while its chip exists (holds the Session open). */
function ChildConversation({ address, hidden, props }: { address: string; hidden: boolean; props: SubagentDialogProps }): ReactNode {
  const resource = props.useResource(address)
  const { SessionProvider } = props
  return (
    <div className={css.child} hidden={hidden} data-subagent-dialog-child={childIdOf(address)}>
      {resource.value === undefined
        ? null
        : <SessionProvider session={resource.value.reference}>{props.renderSlot(DIALOG_CONVERSATION_SLOT, {})}</SessionProvider>}
    </div>
  )
}

function chipLabelOf(row: ChipSession | undefined, child: string): string {
  const raw = row?.projectionValues?.subagent?.label ?? row?.title ?? row?.displayTitle ?? child
  return displayTaskLabel(raw) || child
}

/** One chip: role initial, name, running dot, close. */
function Chip({ address, selected, props, onSelect, onClose }: {
  address: string
  selected: boolean
  props: SubagentDialogProps
  onSelect: () => void
  onClose: () => void
}): ReactNode {
  const child = childIdOf(address)
  const label = props.useSessions(state => chipLabelOf(state.byId[child], child))
  const running = props.useSessions(state => state.byId[child]?.running === true)
  return (
    <span className={clsx(css.chip, selected && css.chipSelected)} data-subagent-chip={child}>
      <button type="button" role="tab" aria-selected={selected} className={css.chipMain} title={label} onClick={onSelect}>
        <span className={css.avatar} aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span>
        <span className={css.chipLabel}>{label}</span>
        {running && <span className={css.runningDot} role="img" aria-label={t('subagentDialogRunning')} />}
      </button>
      <button type="button" className={css.chipClose} aria-label={t('subagentDialogClose', { name: label })} onClick={onClose}>
        <IconCloseFillRegular size={12} />
      </button>
    </span>
  )
}

/** The page body. */
export function SubagentDialog(props: SubagentDialogProps): ReactNode {
  const { navigation, id: tabId } = props.useTabInfo().tab
  const [chips, setChips] = useState<DialogChips>(() => loadChips(tabId))
  useEffect(() => { saveChips(tabId, chips) }, [tabId, chips])
  const [overflowOpen, setOverflowOpen] = useState(false)
  const seen = useRef(-1)
  const requested = typeof (navigation.params as { address?: unknown } | undefined)?.address === 'string'
    ? (navigation.params as { address: string }).address
    : undefined
  useEffect(() => {
    if (navigation.revision === seen.current || requested === undefined) return
    seen.current = navigation.revision
    setChips(current => openChip(current, requested))
  }, [navigation.revision, requested])
  const byId = props.useSessions(state => state.byId)
  const visible = chips.addresses.slice(0, VISIBLE_CHIPS)
  const overflow = chips.addresses.slice(VISIBLE_CHIPS)
  if (chips.addresses.length === 0) {
    return <div className={css.empty} data-subagent-dialog-empty>{t('subagentDialogEmpty')}</div>
  }
  return (
    <div className={css.root} data-subagent-dialog>
      <div className={css.bar} role="tablist" aria-label={t('subagentDialog')}>
        {visible.map(address => (
          <Chip
            key={address}
            address={address}
            selected={address === chips.selected}
            props={props}
            onSelect={() => { setChips(current => ({ ...current, selected: address })) }}
            onClose={() => { setChips(current => closeChip(current, address)) }}
          />
        ))}
        {overflow.length > 0 && (
          <Menu
            open={overflowOpen}
            onClose={() => { setOverflowOpen(false) }}
            portal
            align="end"
            items={overflow.map(address => {
              const child = childIdOf(address)
              return { id: address, label: chipLabelOf(byId[child], child) }
            })}
            onSelect={(id) => { setOverflowOpen(false); setChips(current => ({ ...current, selected: id })) }}
            anchor={(
              <button type="button" className={css.overflow} aria-label={t('subagentDialogMore', { count: overflow.length })} onClick={() => { setOverflowOpen(open => !open) }}>
                +{overflow.length}<IconChevronDownOutlineRegular size={12} />
              </button>
            )}
          />
        )}
        <span className={css.barFill} />
        {chips.selected !== undefined && (
          <button type="button" className={css.openMain} onClick={() => { if (chips.selected !== undefined) props.openMain(chips.selected) }}>
            {t('subagentDialogOpenMain')}
          </button>
        )}
      </div>
      <div className={css.body}>
        {chips.addresses.map(address => (
          <ChildConversation key={address} address={address} hidden={address !== chips.selected} props={props} />
        ))}
      </div>
    </div>
  )
}

/** The props the embedded Conversation panel receives (host framework seats). */
export interface DialogConversationProps {
  useSession: <T>(select: (session: { blank?: boolean; awaitingFirstTurn?: boolean; running?: boolean; promptAttempted?: boolean; openState?: string }) => T) => T
  useConversation: <T>(select: (conversation: { activeTargets: { size: number } }) => T) => T
  renderFactorySlot: (name: string, owner: Record<string, unknown>, options: Record<string, unknown>) => ReactNode
}

/** The fixed Chat view of an embedded Conversation (no Trajectory switch). */
function ChatOnlyViews(props: { renderSlot: (name: string, owner: Record<string, unknown>) => ReactNode }): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/**
 * One child's embedded Conversation: the host's shared `conversation.content`
 * assembly, variant `embedded`, phase derived like the host's own embedded chat.
 */
export function DialogConversation({ useSession, useConversation, renderFactorySlot }: DialogConversationProps): ReactNode {
  const session = useSession(value => value)
  const activeTargets = useConversation(value => value.activeTargets.size)
  const active = activeTargets > 0 || (session.blank !== true && session.awaitingFirstTurn !== true) || session.running === true
  const phase = active ? 'active' : session.openState === 'loading' ? 'settling' : 'hero'
  return <>{renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: phase === 'hero' }, { slots: { views: ChatOnlyViews } })}</>
}
