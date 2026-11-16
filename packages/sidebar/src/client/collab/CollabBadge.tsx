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
 * Steady-state cost: closed, it reads only the session list snapshot (no
 * request); the native feeds poll only while the drawer is open. A Host
 * source, when present, is subscribed (push) to keep the decision count live.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { Context, SidebarSubagentAddress } from '../../context-types.ts'
import { t } from '../locales.ts'
import { useNarrowViewport } from '../breakpoints.ts'
import { rootAncestor } from '../subagent-detect.ts'
import { countSubagentDescendants, treeSessionIds } from '../subagent-lineage.ts'
import { subagentCatalogs } from '../subagent-catalog.ts'
import { sessionMetrics } from '../session-metrics.ts'
import { teamMembersOf, teamProjectionOf } from '../team-projection.ts'
import { useAgentRuntime } from '../use-agent-runtime.ts'
import { openTranscriptAside } from '../subagent-chat.ts'
import type { CollabActions, CollabNode, CollabSnapshot } from './collab-snapshot.ts'
import { collabCounts } from './collab-model.ts'
import { useCollabSnapshot, useHostCollab } from './collab-source.ts'
import { nativeSnapshotFrom } from './native-adapter.ts'
import { nativeCollabActions } from './native-actions.ts'
import { useSubagentLive, useWorkflowRuns } from './native-feeds.ts'
import { CollabPanel } from './CollabPanel.tsx'
import css from './collab.module.css'

interface WorkspaceNavigation { openSession?(target: SidebarSubagentAddress | string): void }

/** Show one conversation in the main view (same face the Tasks page uses). */
function openConversation(ctx: Context, target: SidebarSubagentAddress | string): void {
  const workspace = ctx.get('uiWorkspace') as unknown as WorkspaceNavigation | undefined
  if (typeof workspace?.openSession === 'function') { workspace.openSession(target); return }
  if (typeof target === 'string') ctx.sessions.open?.(target)
}

/** The pure button: "● N" plus the decision count. */
export function RunBadgeButton(props: { running: number; decisions: number; open: boolean; onClick(): void }): ReactNode {
  const label = props.decisions > 0
    ? `${t('collabBadgeLabel', { running: props.running })}, ${t('collabBadgeDecisions', { count: props.decisions })}`
    : t('collabBadgeLabel', { running: props.running })
  return (
    <button type="button" className={css.runBadge} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={props.open} data-collab-badge={props.running} onClick={props.onClick}>
      <span className={clsx(css.runDot, props.running > 0 && css.runDotLive)} aria-hidden="true" />
      {props.running}
      {props.decisions > 0 && <span className={css.runAsk}>{props.decisions}</span>}
    </button>
  )
}

/** The drawer frame: side (desktop) or bottom (phone) with mask, Esc and a focus trap. */
export function CollabDrawer(props: { placement: 'side' | 'bottom'; onClose(): void; children?: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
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
      if (opener instanceof HTMLElement) opener.focus()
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
function useNativeCollab(ctx: Context, sessionId: string, active: boolean, enabled: boolean): CollabSnapshot | undefined {
  const sessions = ctx.sessions
  const list = useSyncExternalStore(
    useMemo(() => (callback: () => void) => sessions.list.subscribe(callback), [sessions]),
    useCallback(() => sessions.list.getSnapshot(), [sessions]),
  )
  const byId = list.byId
  const rootId = useMemo(() => rootAncestor(byId, sessionId), [byId, sessionId])
  const polling = active && enabled
  const live = useSubagentLive(polling ? rootId : undefined, polling)
  const runs = useWorkflowRuns(polling ? rootId : undefined, polling)
  const catalogs = useMemo(() => subagentCatalogs(list.projectionsBySession), [list.projectionsBySession])
  const metrics = useMemo(() => sessionMetrics(list.projectionsBySession), [list.projectionsBySession])
  const team = useMemo(() => teamProjectionOf(list.projectionsBySession, rootId), [list.projectionsBySession, rootId])
  const teamMembers = useMemo(() => teamMembersOf(team, live, byId), [team, live, byId])
  const ids = useMemo(() => (rootId === undefined ? [] : [...treeSessionIds(byId, rootId)]), [byId, rootId])
  const runtime = useAgentRuntime(ctx.connection?.rpc, ids, polling)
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
  const totals = useMemo(() => (rootId === undefined ? { count: 0, runningCount: 0 } : countSubagentDescendants(list.byId, rootId)), [list.byId, rootId])
  const [open, setOpen] = useState(false)
  const narrow = useNarrowViewport()
  const host = useHostCollab(ctx, sessionId)
  const hostSnapshot = useCollabSnapshot(host?.source, true)
  const nativeSnapshot = useNativeCollab(ctx, sessionId, open, host === undefined)
  const snapshot = hostSnapshot ?? nativeSnapshot
  const counts = hostSnapshot ? collabCounts(hostSnapshot) : undefined
  const running = counts?.running ?? totals.runningCount
  const decisions = counts?.decisions ?? 0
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
  if (totals.count === 0 && decisions === 0 && (hostSnapshot === undefined || Object.keys(hostSnapshot.nodes).length <= 1)) return null
  return (
    <>
      <RunBadgeButton running={running} decisions={decisions} open={open} onClick={() => setOpen(value => !value)} />
      {open && (
        <CollabDrawer placement={narrow ? 'bottom' : 'side'} onClose={close}>
          <CollabPanel snapshot={snapshot} actions={actions} active={open} density={narrow ? 'mobile' : 'desktop'} initialQueueOpen={decisions > 0} openAside={openAside} />
        </CollabDrawer>
      )}
    </>
  )
}
