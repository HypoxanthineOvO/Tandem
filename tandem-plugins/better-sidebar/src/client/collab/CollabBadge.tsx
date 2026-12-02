import type { AgentRuntime } from '../agent-runtime.ts'
/**
 * The conversation-top "● N" entry (设计稿 5.5 对话顶部): N = running nodes of
 * the current tree; a warn number follows when questions wait for the user.
 * Clicking opens the collaboration drawer — from the side on desktop, from the
 * bottom on narrow viewports — with Esc, mask click, focus trap and focus
 * restore.
 *
 * Mounted into the host's `conversation.session.header.utilities` slot (see
 * register-collab-badge.tsx). Whether it REPLACES the native subagent header
 * readout is a later core setting (`headerPresentation`); this component never
 * hides host DOM.
 *
 * Closed drawers use the Host lightweight count source (or the native list
 * projection). Full tree subscriptions and native feeds run only while open.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useOverlayLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context, SidebarSubagentAddress } from '../../context-types.ts'
import { t } from '../locales.ts'
import { useNarrowViewport } from '../breakpoints.ts'
import { rootAncestor } from '../subagent-detect.ts'
import { countSubagentDescendants, treeSessionIds } from '../subagent-lineage.ts'
import { subagentCatalogs } from '../subagent-catalog.ts'
import { sessionMetrics } from '../session-metrics.ts'
import { teamMembersOf, teamProjectionOf } from '../team-projection.ts'
import { useAgentRuntime, withLiveRoutes } from '../use-agent-runtime.ts'
import { openTranscriptAside } from '../subagent-chat.ts'
import type { CollabActions, CollabNode, CollabSnapshot } from './collab-snapshot.ts'
import { collabCounts } from './collab-model.ts'
import { collabService, useCollabSnapshot, useHostCollab, useCollabBadge, usePageVisible } from './collab-source.ts'
import { badgeCountsOf, storePanelRead, useStoreSnapshot, useTreeBinding } from './tree-read.ts'
import { nativeSnapshotFrom } from './native-adapter.ts'
import { nativeCollabActions } from './native-actions.ts'
import { useSubagentLive, useWorkflowRuns } from './native-feeds.ts'
import { CollabPanel } from './CollabPanel.tsx'
import { nodeRouteAccess } from './node-route.ts'
import css from './collab.module.css'

interface WorkspaceNavigation { openSession?(target: SidebarSubagentAddress | string): void }

/** Show one conversation in the main view (same face the Tasks page uses). */
function openConversation(ctx: Context, target: SidebarSubagentAddress | string): void {
  const workspace = ctx.get('uiWorkspace') as unknown as WorkspaceNavigation | undefined
  if (typeof workspace?.openSession === 'function') { workspace.openSession(target); return }
  if (typeof target === 'string') ctx.sessions.open?.(target)
}

/**
 * The header status button: a blue dot with the running count, a red dot with the failed count, and
 * the pending decision count. Renders nothing when nothing runs, failed or waits for the user.
 */
export function RunBadgeButton(props: { running: number; decisions: number; failed?: number; open: boolean; partial?: boolean; onClick(): void }): ReactNode {
  const failed = props.failed ?? 0
  if (props.running === 0 && failed === 0 && props.decisions === 0) return null
  const parts = [
    props.running > 0 ? t('collabBadgeLabel', { running: props.running }) : '',
    failed > 0 ? t('collabBadgeFailed', { count: failed }) : '',
    props.decisions > 0 ? t('collabBadgeDecisions', { count: props.decisions }) : '',
  ].filter(Boolean)
  const label = props.partial ? `${parts.join(', ')} · ${t('collabPartialLoading')}` : parts.join(', ')
  return (
    <button type="button" className={css.runBadge} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={props.open} data-collab-badge={props.running} onClick={props.onClick}>
      {props.running > 0 && <><span className={clsx(css.runDot, css.runDotLive)} aria-hidden="true" />{props.partial ? `${props.running}+` : props.running}</>}
      {failed > 0 && <span className={css.runFailed} data-collab-badge-failed={failed}><span className={css.runDotFailed} aria-hidden="true" />{failed}</span>}
      {props.decisions > 0 && <span className={css.runAsk}>{props.decisions}</span>}
    </button>
  )
}

/**
 * The drawer frame: side (desktop) or bottom (phone) with mask, Esc and a focus trap.
 * It registers in the shared overlay stack (H-4) with the badge as its owner, so
 * opening it closes sibling popups (the header 「…」 panel), `closeTopOverlay`
 * and system back close it, and closing returns focus to the badge.
 */
export function CollabDrawer(props: {
  placement: 'side' | 'bottom'
  onClose(): void
  owner?: RefObject<HTMLElement | null>
  children?: ReactNode
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  useOverlayLayer({ open: true, kind: 'modal', surface: ref, owner: props.owner, onClose: props.onClose })
  useEffect(() => {
    const opener = document.activeElement
    ref.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      // A nested menu / dialog owns Escape and Tab while it is open.
      if (document.querySelector('[role="menu"], [role="dialog"][aria-modal="true"]:not([data-collab-drawer])')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab' || ref.current === null) return
      const focusable = [...ref.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea, [tabindex="0"]')]
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      const badge = props.owner?.current?.querySelector<HTMLElement>('button') ?? props.owner?.current
      const target = badge instanceof HTMLElement && badge.isConnected ? badge : opener
      if (target instanceof HTMLElement) target.focus()
    }
  }, [])
  return createPortal(
    <>
      <div className={css.drawerMask} onClick={props.onClose} data-collab-mask />
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('collabTitle')}
        data-collab-drawer={props.placement}
        className={clsx(css.drawer, props.placement === 'side' ? css.drawerSide : css.drawerBottom)}
      >
        {props.placement === 'bottom' && <button type="button" className={css.grabber} aria-label={t('collabClose')} onClick={props.onClose} />}
        <div className={css.drawerHead}>
          <span className={css.drawerTitle}>{t('collabTitle')}</span>
          <button type="button" className={css.closeButton} aria-label={t('collabClose')} onClick={props.onClose}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8m0-8l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          </button>
        </div>
        {props.children}
      </div>
    </>,
    document.body,
  )
}

/** Native feeds → snapshot, polled only while `active` (the drawer is open). */
function useNativeCollab(ctx: Context, sessionId: string, active: boolean, enabled: boolean, runtime: Readonly<Record<string, AgentRuntime>>): CollabSnapshot | undefined {
  const sessions = ctx.sessions
  const list = useSyncExternalStore(
    useMemo(() => (callback: () => void) => sessions.list.subscribe(callback), [sessions]),
    useCallback(() => sessions.list.getSnapshot(), [sessions]),
  )
  const byId = list.byId
  const rootId = useMemo(() => rootAncestor(byId, sessionId), [byId, sessionId])
  const hasRunning = useMemo(() => {
    if (rootId === undefined) return false
    if (byId[rootId]?.running === true) return true
    return countSubagentDescendants(byId, rootId).runningCount > 0
  }, [byId, rootId])
  const polling = active && enabled
  const live = useSubagentLive(polling ? rootId : undefined, polling, { hasRunning })
  const runs = useWorkflowRuns(polling ? rootId : undefined, polling, { hasRunning })
  const catalogs = useMemo(() => subagentCatalogs(list.projectionsBySession), [list.projectionsBySession])
  const metrics = useMemo(() => sessionMetrics(list.projectionsBySession), [list.projectionsBySession])
  const team = useMemo(() => teamProjectionOf(list.projectionsBySession, rootId), [list.projectionsBySession, rootId])
  const teamMembers = useMemo(() => teamMembersOf(team, live, byId), [team, live, byId])
  return useMemo(() => (rootId === undefined || !polling
    ? undefined
    : nativeSnapshotFrom({
      byId, catalogs, rootId, currentSessionId: sessionId, live, metrics, runs, teamMembers,
      teamTasks: team?.tasks ?? [], runtime, now: Date.now(), canSend: false, canInterrupt: false,
    })), [rootId, polling, byId, catalogs, sessionId, live, metrics, runs, teamMembers, team, runtime])
}

/** The header entry for one session. Renders nothing for a tree without subagents. */
export function CollabRunBadge(props: { ctx: Context; sessionId: string }): ReactNode {
  const { ctx, sessionId } = props
  const sessions = ctx.sessions
  const list = useSyncExternalStore(
    useMemo(() => (callback: () => void) => sessions.list.subscribe(callback), [sessions]),
    useCallback(() => sessions.list.getSnapshot(), [sessions]),
  )
  const rootId = useMemo(() => rootAncestor(list.byId, sessionId), [list.byId, sessionId])
  const treeIds = useMemo(() => rootId === undefined ? new Set<string>() : treeSessionIds(list.byId, rootId), [list.byId, rootId])
  const totals = useMemo(() => (rootId === undefined ? { count: 0, runningCount: 0 } : countSubagentDescendants(list.byId, rootId)), [list.byId, rootId])
  const [open, setOpen] = useState(false)
  const badgeRef = useRef<HTMLSpanElement>(null)
  const narrow = useNarrowViewport()
  const visible = usePageVisible()
  // One PERF-002 binding per viewer feeds the badge and the drawer; the
  // transitional poll runs only while no store is bound (TODO backend-06).
  const binding = useTreeBinding(ctx, sessionId)
  const host = useHostCollab(ctx, sessionId, binding)
  // Host stores are push-only; they follow in a hidden document too (polls below stay visibility-gated).
  const storeRead = useStoreSnapshot(binding?.tree, open)
  const legacyRead = useCollabSnapshot(binding === undefined ? host?.source : undefined, sessionId, open && visible)
  const hostRead = binding !== undefined && storeRead !== undefined ? storePanelRead(binding.tree, storeRead) : legacyRead
  const hostSnapshot = hostRead?.snapshot
  const { rows: runtime } = useAgentRuntime(ctx, sessionId, open && visible && binding === undefined)
  const hasHostCollab = binding !== undefined || host !== undefined || collabService(ctx) !== undefined
  const nativeSnapshot = useNativeCollab(ctx, sessionId, open && visible, !hasHostCollab, runtime)
  const snapshot = useMemo(() => withLiveRoutes(hostSnapshot ?? nativeSnapshot, runtime), [hostSnapshot, nativeSnapshot, runtime])
  const storeBadge = badgeCountsOf(useStoreSnapshot(binding?.badge, true))
  const legacyBadge = useCollabBadge(binding === undefined ? host?.badge : undefined, visible)
  const badge = binding !== undefined ? storeBadge : legacyBadge
  const counts = open && hostSnapshot ? collabCounts(hostSnapshot) : undefined
  const running = badge?.running ?? counts?.running ?? totals.runningCount
  const failed = badge?.failed ?? (hostSnapshot ? Object.values(hostSnapshot.nodes).filter(node => node.parentId !== undefined && node.state === 'error').length : 0)
  const decisions = badge?.decisions ?? counts?.decisions ?? Object.entries(list.projectionsBySession ?? {}).reduce((sum, [id, block]) => {
    if (rootId === undefined || !treeIds.has(id)) return sum
    const value = block.values.userQuestions
    if (value?.batches) return sum + value.batches.reduce((n, batch) => n + (['open','continued','partial'].includes(batch.status)
      ? batch.questions.length : 0), 0)
    return sum + (value?.active?.reduce((n, batch) => n + batch.questions.length, 0) ?? 0)
  }, 0)
  const close = useCallback(() => setOpen(false), [])
  // The drawer's default "open" verb: the child transcript opens in the host's
  // right-column subagent tab, so the conversation behind the drawer stays put;
  // the drawer closes once the host took it.
  const openAside = useCallback((node: CollabNode): boolean => {
    if (node.childAddress === undefined) return false
    const handled = openTranscriptAside(ctx, node.childAddress)
    if (handled) setOpen(false)
    return handled
  }, [ctx])
  const routes = useMemo(() => nodeRouteAccess(ctx, node => node.childAddress !== undefined && openTranscriptAside(ctx, node.childAddress)), [ctx])
  const actions: CollabActions = useMemo(() => {
    if (host?.actions) return host.actions
    return nativeCollabActions({
      rootId,
      addressOf: id => nativeSnapshot?.nodes[id]?.childAddress,
      openChild: (address) => { if (!openTranscriptAside(ctx, address)) openConversation(ctx, address); setOpen(false) },
      openRoot: () => { if (rootId !== undefined) openConversation(ctx, rootId); setOpen(false) },
    })
  }, [host, rootId, nativeSnapshot, ctx])
  // No subagents AND nothing waiting for the user: no entry. Pending
  // questions keep it visible (Main can ask without any child).
  // Collapsed, the header names only live facts: running, failed, waiting for the user.
  if (running === 0 && failed === 0 && decisions === 0 && !open) return null
  return (
    <>
      <span ref={badgeRef} className={css.badgeOwner}>
        <RunBadgeButton running={running} failed={failed} decisions={decisions} partial={badge?.partial ?? (open ? !!hostSnapshot?.partial?.length : undefined)} open={open} onClick={() => setOpen(value => !value)} />
      </span>
      {open && (
        <CollabDrawer placement={narrow ? 'bottom' : 'side'} onClose={close} owner={badgeRef}>
          <CollabPanel routes={routes} snapshot={snapshot} read={hostRead} parents={storeRead?.parents} retainParent={binding?.tree.retainParent} actions={actions} active={open} density={narrow ? 'mobile' : 'desktop'} initialQueueOpen={decisions > 0} openAside={openAside} />
        </CollabDrawer>
      )}
    </>
  )
}
