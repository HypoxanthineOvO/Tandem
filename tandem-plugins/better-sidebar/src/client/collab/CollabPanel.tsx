/**
 * The "协作情况" panel: inspection one-liner + "等你决定 N", the decision
 * queue, the tree/graph, the node card, the node menu (open / details /
 * message / stop) and their dialogs. Used by the Tasks page (desktop) and by
 * the "● N" drawer (side on desktop, bottom on phones).
 *
 * Click = node details; right click / ⋯ =
 * menu. Stop is disabled with "只有上级能停止" unless the current session is
 * the node's direct parent (capabilities.interrupt; the service re-checks).
 *
 * Opening a child transcript belongs to the right column: `openAside` hands
 * the child to the host's own subagent-chat tab (one tab per child) and keeps
 * the main conversation where it is; only when the deployment cannot host that
 * tab, or when the reader picks the menu's explicit "在主区域打开", does the
 * pane call the data source's `openSession` (the old main-view jump).
 */
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { Button, ErrorState, Skeleton, SkeletonGate, useOverlayLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import { isZh, t } from '../locales.ts'
import { DetailPopover } from './DetailPopover.tsx'
import { NodeHover } from './NodeHover.tsx'
import type { CollabActions, CollabNode, CollabSnapshot, CollabDetailLease } from './collab-snapshot.ts'
import {
  buildCollabTree, collabCounts, findItem, foldId, healthSummary, snapshotStale, type CollabAgentItem, type CollabFoldItem,
} from './collab-model.ts'
import { CollabTree } from './CollabTree.tsx'
import { CollabGraph } from './CollabGraph.tsx'
import { DecisionBadge, DecisionQueue } from './DecisionQueue.tsx'
import { NodeDetail, stopDisabledReason, type NodeActionKind } from './NodeDetail.tsx'
import { useModelChangeReason, type NodeRouteAccess } from './node-route.ts'
import { clockTimeSeconds, healthLine, nodeTitle } from './labels.ts'
import type { CollabRead } from './collab-source.ts'
import { useCollabPreferences } from './preferences.tsx'
import css from './collab.module.css'

/** Re-render relative times every `interval` ms while mounted and active. */
export function useNow(active: boolean, interval = 15_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return now
}

export interface CollabPanelProps {
  snapshot: CollabSnapshot | undefined
  read?: CollabRead
  actions: CollabActions | undefined
  /** Visible on screen (gates the clock). */
  active: boolean
  density?: 'desktop' | 'mobile'
  view?: 'tree' | 'graph'
  /** Extra controls at the right end of the header (e.g. the view switch). */
  headExtra?: ReactNode
  /** Open the decision queue initially (drawer with pending questions). */
  initialQueueOpen?: boolean
  /** Fixed clock for screenshots/tests. */
  now?: number
  /**
   * Open the node's transcript in the right column's subagent tab. Returns
   * whether the host took it; `false` (or absent) falls back to the data
   * source's main-view `openSession`.
   */
  openAside?(node: CollabNode): boolean
  /** Verified-empty first level (PERF-002 contract); the empty line shows only when true. */
  confirmedEmpty?: boolean
  /** Contract status of the first level; `partial` never reads as empty. */
  treeStatus?: 'loading' | 'ready' | 'partial' | 'stale' | 'error'
  /**
   * PERF-002 parent metadata: which nodes have children on the Host. A node
   * whose children are not in the snapshot yet starts collapsed; expanding it
   * calls `retainParent` once (one `children` read) and collapsing releases it.
   */
  parents?: ReadonlyMap<string, { hasChildren: boolean | 'unknown'; knownChildCount: number }>
  /** Per-session route access for the node "change model" action (P1-8). */
  routes?: NodeRouteAccess
  retainParent?: (parentId: string) => () => void
}

/** Error codes that mean "the connection is being re-established", not a failure (H-10). */
const RECONNECTING_CODES = new Set(['collab-disconnected', 'gateway/starting'])

/** Tree-shaped skeleton matching the row geometry (no layout jump on arrival). */
function TreeSkeleton(): ReactNode {
  return (
    <div className={css.treeSkeleton} aria-hidden="true" data-collab-skeleton>
      {[0, 1, 1, 2, 1].map((depth, index) => (
        <div key={index} className={css.treeSkeletonRow} style={{ paddingInlineStart: `calc(${depth} * var(--dsh-space-4))` }}>
          <Skeleton shape="circle" width={12} height={12} />
          <Skeleton width={index % 2 === 0 ? '55%' : '40%'} height={12} />
        </div>
      ))}
    </div>
  )
}

/** Localized "n seconds/minutes ago" for the footer. */
function agoLabel(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  const format = new Intl.RelativeTimeFormat(isZh() ? 'zh-CN' : 'en', { numeric: 'auto' })
  return seconds < 60 ? format.format(-seconds, 'second') : format.format(-Math.round(seconds / 60), 'minute')
}

type Dialog = { kind: 'message' | 'stop'; node: CollabNode }

export function CollabPanel(props: CollabPanelProps): ReactNode {
  const { snapshot, read, actions } = props
  const preferences = useCollabPreferences()
  const density = props.density ?? 'desktop'
  const clock = useNow(props.active)
  const now = Math.max(props.now ?? clock, snapshot?.at ?? 0)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pendingFocus, setPendingFocus] = useState<string>()
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedDetails, setExpandedDetails] = useState<ReadonlySet<string>>(() => new Set())
  const toggleNode = (id: string): void => {
    if (lazyIds.has(id) && !openedLazy.has(id)) {
      setOpenedLazy(current => new Set([...current, id]))
      setCollapsedIds(current => { const next = new Set(current); next.delete(id); return next })
      return
    }
    if (openedLazy.has(id)) {
      setOpenedLazy(current => { const next = new Set(current); next.delete(id); return next })
      setCollapsedIds(current => new Set([...current, id]))
      return
    }
    const expanding = collapsedIds.has(id)
    setExpandedDetails(current => { const next = new Set(current); if (expanding) next.add(id); else next.delete(id); return next })
    setCollapsedIds(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })
  }
  const [expandedFolds, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  // Lazy parents (PERF-002): children known on the Host but absent from the
  // snapshot. They read as collapsed until the reader opens them.
  const [openedLazy, setOpenedLazy] = useState<ReadonlySet<string>>(() => new Set())
  const lazyIds = useMemo(() => {
    const ids = new Set<string>()
    if (!snapshot || !props.parents || !props.retainParent) return ids
    const withChildren = new Set(Object.values(snapshot.nodes).map(node => node.parentId).filter((id): id is string => id !== undefined))
    for (const [id, parent] of props.parents) {
      if (id === snapshot.rootId || parent.hasChildren === false || withChildren.has(id) || !Object.hasOwn(snapshot.nodes, id)) continue
      if (parent.hasChildren === 'unknown' || parent.knownChildCount > 0) ids.add(id)
    }
    return ids
  }, [snapshot, props.parents, props.retainParent])
  useEffect(() => {
    if (!props.retainParent || !props.active) return
    const releases = [...openedLazy].map(id => props.retainParent!(id))
    return () => { for (const release of releases) release() }
  }, [openedLazy, props.retainParent, props.active])
  const [queueOpen, setQueueOpen] = useState(props.initialQueueOpen ?? false)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; opener: HTMLElement | null } | undefined>()
  /** Open (or, from the same node's trigger, close) the node menu; the opener gets focus back on Escape (H-4/A-2). */
  const openMenu = (id: string, x: number, y: number): void => {
    const focused = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    const opener = focused ?? [...document.querySelectorAll<HTMLElement>('[data-node-anchor]')].find(node => node.dataset.nodeAnchor === id) ?? null
    setMenu(current => (current?.id === id ? undefined : { id, x, y, opener }))
  }
  const [detail, setDetail] = useState<{ id: string; anchor: HTMLElement | null } | undefined>()
  const [dialog, setDialog] = useState<Dialog | undefined>()
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | undefined>()
  useEffect(() => {
    const id = detail?.id
    if (!id || !actions?.acquireDetail || !props.active || snapshot?.nodes[id]?.backend.kind === 'external') return
    let alive = true
    let lease: CollabDetailLease
    try { lease = actions.acquireDetail(id) }
    catch (error) { setNotice({ ok: false, text: String(error) }); return }
    void lease.ready.catch(error => { if (alive) setNotice({ ok: false, text: String(error) }) })
    return () => { alive = false; lease.release() }
  }, [detail?.id, actions, props.active])

  const expandedLeases = useRef(new Map<string, CollabDetailLease>())
  useEffect(() => {
    const wanted = props.active ? expandedDetails : new Set<string>()
    for (const [id, lease] of expandedLeases.current) if (!wanted.has(id)) { lease.release(); expandedLeases.current.delete(id) }
    for (const id of wanted) if (!expandedLeases.current.has(id) && snapshot?.nodes[id]?.backend.kind !== 'external' && actions?.acquireDetail) {
      try {
        const lease = actions.acquireDetail(id)
        expandedLeases.current.set(id, lease)
        void lease.ready.catch(error => setNotice({ ok: false, text: String(error) }))
      } catch (error) { setNotice({ ok: false, text: String(error) }) }
    }
  }, [expandedDetails, props.active, actions])
  useEffect(() => () => { for (const lease of expandedLeases.current.values()) lease.release(); expandedLeases.current.clear() }, [actions])

  const effectiveCollapsed = useMemo(() => {
    if (lazyIds.size === 0) return collapsedIds
    const next = new Set(collapsedIds)
    for (const id of lazyIds) if (!openedLazy.has(id)) next.add(id)
    return next
  }, [collapsedIds, lazyIds, openedLazy])
  const tree = useMemo(() => (snapshot ? buildCollabTree(snapshot, { expandedFolds, folded: preferences.autoFold }) : undefined), [snapshot, expandedFolds, preferences.autoFold])
  const counts = useMemo(() => (snapshot ? collabCounts(snapshot) : { running: 0, total: 0, decisions: 0 }), [snapshot])
  const health = useMemo(() => (snapshot ? healthSummary(snapshot) : undefined), [snapshot])

  // Hover cards open after a short rest on a row and close on leave; they never take focus.
  const [hover, setHover] = useState<{ id: string; anchor: HTMLElement } | undefined>()
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onHover = useCallback((item: CollabAgentItem | undefined, anchor?: HTMLElement) => {
    clearTimeout(hoverTimer.current)
    if (!item || !anchor) { setHover(undefined); return }
    hoverTimer.current = setTimeout(() => setHover({ id: item.node.id, anchor }), 350)
  }, [])
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  const toggleFold = useCallback((fold: CollabFoldItem) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(fold.id)) next.add(fold.id)
      return next
    })
  }, [])

  const focusNode = (id: string): void => {
    const ancestors = new Set<string>()
    let parentId = snapshot?.nodes[id]?.parentId
    while (parentId && !ancestors.has(parentId)) { ancestors.add(parentId); parentId = snapshot?.nodes[parentId]?.parentId }
    setCollapsedIds(current => new Set([...current].filter(value => !ancestors.has(value))))
    setExpanded(current => new Set([...current, ...[...ancestors].map(foldId)]))
    setDetail({ id, anchor: null })
    setPendingFocus(id)
  }
  // Expanded rows must exist before locating their scroll position and card anchor.
  useLayoutEffect(() => {
    if (!pendingFocus) return
    const row = [...panelRef.current?.querySelectorAll<HTMLElement>('[data-node-anchor]') ?? []].find(element => element.dataset.nodeAnchor === pendingFocus)
    if (!row) return
    row.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    row.focus({ preventScroll: true })
    setDetail({ id: pendingFocus, anchor: row })
    setPendingFocus(undefined)
  }, [pendingFocus, tree, collapsedIds])

  const report = (result: { ok: boolean; message?: string }): void => {
    if (!result.ok || result.message) setNotice({ ok: result.ok, text: result.message ?? '' })
  }
  const run = (kind: NodeActionKind, node: CollabNode): void => {
    setMenu(undefined)
    if (kind === 'open' || kind === 'open-main') {
      if (!node.capabilities.open || actions === undefined) return
      setDetail(undefined)
      // The default verb keeps the main conversation in place; the right
      // column already holds the same transcript when it can host one.
      if (kind === 'open' && props.openAside?.(node) === true) return
      void actions.openSession(node.id).then(report, () => {})
      return
    }
    if (kind === 'model') {
      setDetail(undefined)
      props.routes?.changeModel(node)
      return
    }
    if (kind === 'message' && !node.capabilities.send) return
    if (kind === 'stop' && stopDisabledReason(node) !== undefined) return
    setDialog({ kind, node })
  }

  const menuItem = menu && tree ? findItem(tree, menu.id) : undefined
  const detailItem = detail && tree ? findItem(tree, detail.id) : undefined
  const alerting = health !== undefined && (health.abnormal > 0 || health.network > 0)
  const reconnecting = read?.lastError?.code !== undefined && RECONNECTING_CODES.has(read.lastError.code)
    && (read.status === 'error' || read.status === 'stale')
  const loadFailed = read?.status === 'error' && snapshot === undefined && !reconnecting
  // First paint: the skeleton only once the read takes longer than 300 ms; a
  // reconnect without any tree yet keeps the skeleton under the neutral line.
  const waiting = snapshot === undefined && (read === undefined || read.status === 'loading' || reconnecting)

  const head = (
    <div className={css.panelHead}>
      <span className={clsx(css.healthLine, alerting && css.healthAlert)} data-collab-health title={health ? healthLine(health) : undefined}>
        {health ? healthLine(health) : null}
      </span>
      <DecisionBadge count={counts.decisions} open={queueOpen} onToggle={() => setQueueOpen(open => !open)} />
      {props.headExtra}
    </div>
  )

  const body = detailItem && density === 'mobile' && snapshot
    ? (
      <NodeDetail item={detailItem} now={now} snapshot={snapshot} actions={actions} onAction={run} onClose={() => setDetail(undefined)} routes={props.routes} />
    )
    : (
      <>
        {queueOpen && snapshot && <DecisionQueue snapshot={snapshot} now={now} actions={actions} onFocusNode={focusNode} />}
        {!!snapshot?.partial?.length && read?.refreshState === undefined && read?.status !== 'stale' && (
          <p className={css.nativeHint} data-collab-partial>
            <span>{t('collabPartialLoading')}</span>
            {read?.status === 'partial' && read.retryable && <Button size="sm" variant="ghost" disabled={read.retrying} onClick={read.retry}>{t('retry')}</Button>}
          </p>
        )}
        {snapshot?.source === 'native' && <p className={css.nativeHint}>{t('collabNativeHint')}</p>}
        {tree && tree.children.length === 0 && (props.confirmedEmpty ?? true) && <p className={css.empty} data-collab-empty>{t('collabEmpty')}</p>}
        {tree && (
          (props.view ?? preferences.view) === 'graph' ? <CollabGraph root={tree} now={now} selectedId={detail?.id} collapsedIds={effectiveCollapsed} lazyIds={lazyIds} onToggleNode={toggleNode} routes={props.routes}
            onSelect={(item, anchor) => setDetail(current => current?.id === item.node.id ? undefined : { id: item.node.id, anchor })}
            onMenu={(item, x, y) => { openMenu(item.node.id, x, y) }} onToggleFold={toggleFold}
            onHover={density === 'desktop' ? onHover : undefined} /> : <CollabTree
            root={tree}
            now={now}
            routes={props.routes}
            density={density}
            collapsedIds={effectiveCollapsed}
            lazyIds={lazyIds}
            onToggleNode={toggleNode}
            selectedId={detail?.id}
            onOpen={(item, anchor) => {
              setDetail(current => current?.id === item.node.id ? undefined : { id: item.node.id, anchor })
            }}
            onMenu={(item, x, y) => { openMenu(item.node.id, x, y) }}
            onToggleFold={toggleFold}
            onHover={density === 'desktop' ? onHover : undefined}
          />
        )}
      </>
    )

  return (
    <div ref={panelRef} className={css.panel} data-collab-panel data-density={density} data-collab-state={read?.status}>
      {head}
      <div className={css.panelBody}>
        {reconnecting ? (
          <p className={css.nativeHint} role="status" data-collab-reconnecting>{t('collabReconnecting')}</p>
        ) : snapshot && (read?.status === 'stale' || (props.treeStatus === undefined && snapshotStale(snapshot, now) !== undefined)) ? (
          <p className={css.nativeHint} data-collab-stale>
            <span>{read?.refreshState === 'refreshing' ? t('collabRefreshing') : read?.refreshState === 'failed' ? t('collabRefreshFailed')
              : t('collabStaleData', { time: clockTimeSeconds(read?.lastSuccessAt ?? snapshot.at) })}</span>
            {read?.retryable && read.refreshState !== 'refreshing' && <Button size="sm" variant="ghost" disabled={read.retrying} onClick={read.retry}>{t('retry')}</Button>}
          </p>
        ) : null}
        {loadFailed && read?.lastError && (
          <ErrorState
            message={t('collabLoadFailed')}
            details={[read.lastError.code, read.lastError.message].filter(Boolean).join(': ') || undefined}
            actions={read.retryable ? [{ label: t('retry'), onClick: read.retry }] : []}
            labels={{ details: t('errorDetails'), copy: t('copy'), copied: t('copied') }}
          />
        )}
        <SkeletonGate
          loading={waiting}
          skeleton={<TreeSkeleton />}
          slowLabel={t('stillLoading')}
          busyLabel={t('collabTitle')}
          timing={{ delayMs: 300 }}
        >
          {body}
        </SkeletonGate>
      </div>
      {/* TODO(backend-06): the footer goes away once the tree is pushed. */}
      {read?.pollMs !== undefined && read.lastSuccessAt !== undefined && !reconnecting && (
        <p className={css.pollFoot} data-collab-poll>{t('collabPollFoot', { seconds: Math.round(read.pollMs / 1000), ago: agoLabel(read.lastSuccessAt, clock) })}</p>
      )}
      {notice && (
        <p className={clsx(css.panelFoot, css.statusLine, !notice.ok && css['statusLine-error'])} role="status" onClick={() => setNotice(undefined)}>{notice.text}</p>
      )}
      {menuItem && menu && (
        <NodeMenu
          node={menuItem.node}
          x={menu.x}
          y={menu.y}
          opener={menu.opener}
          routes={props.routes}
          onClose={() => setMenu(undefined)}
          onDetail={() => {
            setDetail({ id: menuItem.node.id, anchor: document.querySelector<HTMLElement>(`[data-node-anchor="${CSS.escape(menuItem.node.id)}"]`) })
            setMenu(undefined)
          }}
          onAction={run}
        />
      )}
      {density === 'desktop' && detailItem && detail && snapshot && (
        <DetailPopover id={detail.id} onClose={() => setDetail(undefined)}>
            <NodeDetail item={detailItem} now={now} snapshot={snapshot} actions={actions} onAction={run} onClose={() => setDetail(undefined)} routes={props.routes} />
        </DetailPopover>
      )}
      {hover && hover.id !== detail?.id && !menu && snapshot?.nodes[hover.id] && hover.anchor.isConnected && (
        <NodeHover node={snapshot.nodes[hover.id]!} anchor={hover.anchor} now={now} />
      )}
      {dialog && (
        <ActionDialog
          dialog={dialog}
          onClose={() => setDialog(undefined)}
          onConfirm={(text) => {
            const target = dialog.node
            setDialog(undefined)
            if (actions === undefined) return
            const pending = dialog.kind === 'message' ? actions.sendMessage(target.id, text) : actions.stop(target.id)
            pending.then(report, (error: unknown) => report({ ok: false, message: error instanceof Error ? error.message : String(error) }))
          }}
        />
      )}
    </div>
  )
}

/** Clamp a floating box into the viewport. */
function useClampedPosition(x: number, y: number): [RefObject<HTMLDivElement | null>, { left: number; top: number }] {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect()
    const width = rect?.width ?? 0
    const height = rect?.height ?? 0
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    })
  }, [x, y])
  return [ref, pos]
}

function NodeMenu(props: {
  node: CollabNode
  x: number
  y: number
  /** The trigger that opened the menu; focus returns there on Escape. */
  opener: HTMLElement | null
  routes: NodeRouteAccess | undefined
  onClose(): void
  onDetail(): void
  onAction(kind: NodeActionKind, node: CollabNode): void
}): ReactNode {
  const { node } = props
  const [ref, pos] = useClampedPosition(props.x, props.y)
  const stopReason = stopDisabledReason(node)
  const modelReason = useModelChangeReason(props.routes, node, true)
  const owner = useRef<HTMLElement | null>(props.opener)
  owner.current = props.opener
  // One document-wide overlay stack (H-4): opening this menu closes a sibling
  // popover or menu; a pointer outside (but not on the trigger) dismisses it.
  useOverlayLayer({ open: true, surface: ref as RefObject<HTMLElement | null>, owner, dismissOnOutsidePointer: true, onClose: props.onClose })
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      props.onClose()
      owner.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
  return createPortal(
    <div ref={ref} className={clsx(css.floating, css.menu)} style={pos} role="menu" aria-label={nodeTitle(node)} onKeyDown={onMenuKey} data-collab-menu={node.id}>
      <div className={css.menuTitle}>{nodeTitle(node)}</div>
      <button type="button" role="menuitem" className={css.menuItem} disabled={!node.capabilities.open} onClick={() => props.onAction('open', node)}>
        {t('collabMenuOpen')}
        {!node.capabilities.open && <small>{t('collabOpenUnavailable')}</small>}
      </button>
      {node.parentId !== undefined && (
        <button type="button" role="menuitem" className={css.menuItem} disabled={!node.capabilities.open} data-collab-open-main onClick={() => props.onAction('open-main', node)}>
          {t('collabMenuOpenMain')}
        </button>
      )}
      <button type="button" role="menuitem" className={css.menuItem} onClick={props.onDetail}>{t('collabMenuDetail')}</button>
      <button type="button" role="menuitem" className={css.menuItem} disabled={!node.capabilities.send} onClick={() => props.onAction('message', node)}>
        {t('collabMenuMessage')}
        {!node.capabilities.send && <small>{t('collabSendUnavailable')}</small>}
      </button>
      <button type="button" role="menuitem" className={css.menuItem} disabled={modelReason !== undefined} data-collab-model-change onClick={() => props.onAction('model', node)}>
        {t('collabMenuModel')}
        {modelReason !== undefined && <small>{modelReason}</small>}
      </button>
      <button type="button" role="menuitem" className={clsx(css.menuItem, css.menuDanger)} disabled={stopReason !== undefined} data-collab-stop onClick={() => props.onAction('stop', node)}>
        {t('collabMenuStop')}
        {stopReason !== undefined && <small>{stopReason}</small>}
      </button>
    </div>,
    document.body,
  )
}

function ActionDialog({ dialog, onClose, onConfirm }: { dialog: Dialog; onClose(): void; onConfirm(text: string): void }): ReactNode {
  const [text, setText] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const opener = useRef<Element | null>(null)
  useOverlayLayer({ open: true, kind: 'modal', surface: ref as RefObject<HTMLElement | null>, onClose })
  useEffect(() => {
    opener.current = document.activeElement
    ref.current?.querySelector<HTMLElement>('textarea, button')?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return }
      // Focus trap: Tab cycles inside the dialog only.
      if (event.key !== 'Tab' || ref.current === null) return
      const focusable = [...ref.current.querySelectorAll<HTMLElement>('textarea, input:not(:disabled), button:not(:disabled)')]
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const inside = ref.current.contains(document.activeElement)
      if (event.shiftKey && (!inside || document.activeElement === first)) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (!inside || document.activeElement === last)) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (opener.current instanceof HTMLElement) opener.current.focus()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const name = nodeTitle(dialog.node)
  const message = dialog.kind === 'message'
  return createPortal(
    <>
      <div className={css.drawerMask} onClick={onClose} />
      <div
        ref={ref}
        className={clsx(css.floating, css.dialog)}
        style={{ left: '50%', top: '20vh', transform: 'translateX(-50%)' }}
        role="dialog"
        aria-modal="true"
        data-collab-action-dialog={dialog.kind}
        aria-label={message ? t('collabMessageTitle', { name }) : t('collabStopTitle', { name })}
      >
        <h3 className={css.dialogTitle}>{message ? t('collabMessageTitle', { name }) : t('collabStopTitle', { name })}</h3>
        <p className={css.hintLine}>{message ? t('collabMessageHint') : t('collabStopHint')}</p>
        {message && (
          <textarea className={css.textarea} rows={4} value={text} placeholder={t('collabMessagePlaceholder')} onChange={event => setText(event.target.value)} />
        )}
        <div className={css.dialogFoot}>
          <Button size="sm" variant="outline" onClick={onClose}>{t('collabCancel')}</Button>
          <Button size="sm" variant="primary" disabled={message && text.trim() === ''} onClick={() => onConfirm(text.trim())}>
            {message ? t('collabSend') : t('collabMenuStop')}
          </Button>
        </div>
      </div>
    </>,
    document.body,
  )
}
