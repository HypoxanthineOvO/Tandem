/**
 * Graph view of the Tasks tree as horizontal lanes: one column per delegation level (Main,
 * direct subagents, the next level), curved edges from a parent to each child, blue for a
 * running child, red for a failed one, amber for one asking upward. Finished siblings are folded
 * by `buildCollabTree`; three or more idle leaf siblings collapse into one group. A narrow panel
 * scrolls horizontally instead of switching to another layout.
 */
import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import cx from 'clsx'
import type { CollabAgentItem, CollabFoldItem } from './collab-model.ts'
import { t } from '../locales.ts'
import { routeLabel } from '../agent-runtime.ts'
import { StateGlyph, nodeRoute, useRouteNames } from './bits.tsx'
import type { NodeRouteAccess } from './node-route.ts'
import { nodeTitle, stateText } from './labels.ts'
import { LANE_COL_GAP, LANE_COL_W, layoutLanes, type LaneEntry } from './collab-lanes.ts'
import css from './collab-graph.module.css'

export interface CollabGraphProps {
  root: CollabAgentItem
  now: number
  selectedId?: string
  collapsedIds?: ReadonlySet<string>
  lazyIds?: ReadonlySet<string>
  onToggleNode?(id: string): void
  /** Route access for the model line of each node. */
  routes?: NodeRouteAccess
  onSelect(item: CollabAgentItem, anchor: HTMLElement): void
  onMenu(item: CollabAgentItem, x: number, y: number): void
  onToggleFold(fold: CollabFoldItem): void
  onHover?(item: CollabAgentItem | undefined, anchor?: HTMLElement): void
}

export function CollabGraph(props: CollabGraphProps): ReactNode {
  useRouteNames()
  const bodyRef = useRef<HTMLDivElement>(null)
  const [groups, setGroups] = useState<ReadonlySet<string>>(() => new Set())
  const layout = useMemo(() => layoutLanes(props.root, groups, props.collapsedIds), [props.root, groups, props.collapsedIds])
  const toggleGroup = useCallback((id: string) => setGroups(current => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  }), [])
  const focusAt = useCallback((index: number) => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    if (rows.length > 0) rows[(index + rows.length) % rows.length]?.focus()
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    const index = Array.prototype.indexOf.call(rows, document.activeElement) as number
    if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index + 1) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index - 1) }
    else if (event.key === 'Home') { event.preventDefault(); focusAt(0) }
    else if (event.key === 'End') { event.preventDefault(); focusAt(rows.length - 1) }
  }
  const headers = layout.columns.map((count, depth) => depth === 0 ? t('collabLaneMain') : depth === 1 ? t('collabLaneDirect', { count }) : t('collabLaneNested', { level: depth }))
  return (
    <div className={css.lanesScroll} data-graph-scroll>
      <div ref={bodyRef} className={css.lanes} role="tree" aria-label={t('collabGraphTitle')} data-graph-mode="lanes"
        style={{ width: layout.width, height: layout.height }} onKeyDown={onKeyDown}>
        {headers.map((label, depth) => <span key={depth} className={css.laneHead} style={{ left: depth * (LANE_COL_W + LANE_COL_GAP) }}>{label}</span>)}
        <svg className={css.laneEdges} width={layout.width} height={layout.height} aria-hidden="true">
          {layout.trunks.map(trunk => <path key={`trunk:${trunk.from}`} d={trunk.path} data-trunk />)}
          {layout.edges.map(edge => <path key={`${edge.from}>${edge.to}`} d={edge.path} data-edge={edge.tone} data-to={edge.to} />)}
        </svg>
        {layout.entries.map(entry => <LaneNode key={entry.id} entry={entry} {...props} onToggleGroup={toggleGroup} />)}
      </div>
    </div>
  )
}

function LaneNode(props: CollabGraphProps & { entry: LaneEntry; onToggleGroup(id: string): void }): ReactNode {
  const { entry } = props
  const style = { left: entry.x, top: entry.y, width: LANE_COL_W, height: entry.h }
  if (entry.kind === 'fold') {
    const fold = entry.item
    const label = fold.expanded ? t('collabFoldCollapse') : [fold.doneCount > 0 ? t('collabFoldDone', { count: fold.doneCount }) : '', fold.cancelledCount > 0 ? t('collabFoldCancelled', { count: fold.cancelledCount }) : ''].filter(Boolean).join(' · ')
    return (
      <div data-collab-row data-collab-fold={fold.id} role="treeitem" aria-level={entry.depth + 1} aria-expanded={fold.expanded} tabIndex={0}
        className={cx(css.laneNode, css.laneChip)} style={style} title={fold.previews.join('、')}
        onClick={() => props.onToggleFold(fold)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onToggleFold(fold) } }}>
        <span className={css.laneTitle}>{label}</span><span className={css.chipChevron}>{fold.expanded ? '▾' : '▸'}</span>
      </div>
    )
  }
  if (entry.kind === 'idle-group') {
    const first = entry.members[0]!
    return (
      <div data-collab-row data-collab-idle-group={entry.id} role="treeitem" aria-level={entry.depth + 1} aria-expanded={false} tabIndex={0}
        className={cx(css.laneNode, css.laneChip, css.laneGroup)} style={style} title={entry.members.map(item => nodeTitle(item.node)).join('、')}
        onClick={() => props.onToggleGroup(entry.id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onToggleGroup(entry.id) } }}>
        <span className={css.chipCheck}><StateGlyph state="idle" size={12} /></span>
        <span className={css.laneTitle}>{t('collabLaneIdleGroup', { name: nodeTitle(first.node), count: entry.members.length })}</span><span className={css.chipChevron}>▸</span>
      </div>
    )
  }
  const { item } = entry, node = item.node
  const { route } = nodeRoute(node)
  const modelLine = route ? routeLabel(route) : undefined
  const status = stateText(node, item.runningDescendants, props.now)
  const openMenu = (event: MouseEvent): void => { event.preventDefault(); event.stopPropagation(); props.onHover?.(undefined); props.onMenu(item, event.clientX, event.clientY) }
  const hasKids = item.children.length > 0 || props.lazyIds?.has(node.id) === true
  const collapsed = props.collapsedIds?.has(node.id) ?? false
  return (
    <div data-collab-row role="treeitem" aria-level={entry.depth + 1} aria-selected={props.selectedId === node.id} aria-expanded={hasKids ? !collapsed : undefined}
      tabIndex={0} data-state={node.state} data-node-anchor={node.id}
      className={cx(css.laneNode, css[`lane-${node.state}`], props.selectedId === node.id && css.laneSelected, node.kind === 'main' && css.laneMain)}
      style={style}
      onClick={event => { props.onHover?.(undefined); props.onSelect(item, event.currentTarget) }}
      onContextMenu={openMenu}
      onMouseEnter={event => props.onHover?.(item, event.currentTarget)}
      onMouseLeave={() => props.onHover?.(undefined)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onHover?.(undefined); props.onSelect(item, event.currentTarget) }
        if (event.key === 'ArrowLeft' && hasKids && !collapsed) { event.preventDefault(); props.onToggleNode?.(node.id) }
        if (event.key === 'ArrowRight' && hasKids && collapsed) { event.preventDefault(); props.onToggleNode?.(node.id) }
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          props.onHover?.(undefined)
          const rect = event.currentTarget.getBoundingClientRect()
          props.onMenu(item, rect.right - 160, rect.top + 28)
        }
      }}>
      <div className={css.laneLine1}>
        <span className={css.laneGlyph}><StateGlyph state={node.state} size={12} /></span>
        <span className={css.laneTitle} title={nodeTitle(node)}>{nodeTitle(node)}</span>
        {node.backend.kind === 'external' && <span className={css.laneExt} title={t('collabExternal', { agent: node.backend.agent })}>↗</span>}
        {hasKids && <button type="button" className={css.laneToggle} aria-expanded={!collapsed} aria-label={t(collapsed ? 'collabExpandContent' : 'collabCollapseContent')}
          onClick={event => { event.stopPropagation(); props.onToggleNode?.(node.id) }}>{collapsed ? '▸' : '▾'}</button>}
      </div>
      <div className={css.laneLine2}>
        {modelLine && <span className={css.laneModel} title={modelLine}>{modelLine}</span>}
        {modelLine && status && <span className={css.laneSep} aria-hidden="true">·</span>}
        <span className={css.laneState}>{status}</span>
      </div>
    </div>
  )
}
