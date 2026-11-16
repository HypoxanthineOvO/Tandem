/**
 * “协作情况”图模式。输入和树模式同一棵 CollabAgentItem（buildCollabTree 已经排好序、折叠好），
 * 按容器宽度自动选两种形态（规格见 demo/GRAPH-SPEC.md）：
 *
 * - 分支图（宽度 < 720px，右栏 360px 的默认形态）：每个节点是一张卡片；子节点挂在父卡片
 *   状态图标正下方伸出的竖干上，用圆角肘线接到子卡片左边。肘线颜色 = 子节点状态；
 *   有下级在“问上级”时，从父卡片到那个下级的一段竖干变成琥珀色（问题沿这条线往上走）。
 * - 嵌套卡片（宽度 ≥ 720px）：有下级的节点是一个大卡片（容器），下级放在它里面；
 *   Manager 并排成列，Executor 等叶子在 Manager 里排成小卡片网格。派活关系 = 包含关系，不画线。
 *
 * 两种形态都不画兄弟之间的线，同层兄弟永远是“同一根干上的并列分支”或“同一个容器里的格子”，
 * 不会被读成时间线。依赖仍然用文字写在卡片上（设计稿 5.5：不画依赖图）。
 */
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { CollabNode } from './collab-snapshot.ts'
import type { CollabAgentItem, CollabFoldItem, CollabItem } from './collab-model.ts'
import { dependencyText, compactTokens } from './labels.ts'
import { t } from '../locales.ts'
import cx from 'clsx'
import { ContextMeter, ModelTag, StateGlyph } from './bits.tsx'
import { money, nodeTitle, relativeTime, roleHint, stateText, summaryText } from './labels.ts'
import tree from './collab.module.css'
import css from './collab-graph.module.css'

/** 宽度 ≥ 这个值用嵌套卡片，否则用分支图。 */
export const GRAPH_NEST_MIN_WIDTH = 720

export type GraphLayoutMode = 'branch' | 'nest'

export interface CollabGraphProps {
  root: CollabAgentItem
  now: number
  selectedId?: string
  /** 不传则按容器宽度自动选。 */
  mode?: GraphLayoutMode
  collapsedIds?: ReadonlySet<string>
  onToggleNode?(id: string): void
  onSelect(item: CollabAgentItem, anchor: HTMLElement): void
  onMenu(item: CollabAgentItem, x: number, y: number): void
  onToggleFold(fold: CollabFoldItem): void
}

export function CollabGraph(props: CollabGraphProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    setWidth(el.getBoundingClientRect().width)
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      // The mode changes padding; only the border box is a stable breakpoint input.
      setWidth(entry?.borderBoxSize?.[0]?.inlineSize ?? (el.getBoundingClientRect().width || entry?.contentRect.width || 0))
    })
    observer.observe(el, { box: 'border-box' })
    return () => observer.disconnect()
  }, [])
  const maxDepth = (item: CollabAgentItem): number => Math.max(item.depth, ...item.children.filter((kid): kid is CollabAgentItem => kid.kind === 'agent').map(maxDepth))
  const mode: GraphLayoutMode = props.mode ?? (width >= GRAPH_NEST_MIN_WIDTH ? 'nest' : 'branch')

  const focusAt = useCallback((index: number) => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    if (rows.length === 0) return
    rows[(index + rows.length) % rows.length]?.focus()
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    const index = Array.prototype.indexOf.call(rows, document.activeElement)
    if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index + 1) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index - 1) }
    else if (event.key === 'Home') { event.preventDefault(); focusAt(0) }
    else if (event.key === 'End') { event.preventDefault(); focusAt(rows.length - 1) }
  }

  const card = (item: CollabAgentItem, level: number, variant: CardVariant) => (
    <GraphCard
      item={item}
      level={level}
      variant={variant}
      now={props.now}
      selected={props.selectedId === item.node.id}
      onSelect={props.onSelect}
      onMenu={props.onMenu}
      collapsed={props.collapsedIds?.has(item.node.id) ?? false}
      onToggleNode={() => props.onToggleNode?.(item.node.id)}
    />
  )

  // ── 分支图 ─────────────────────────────────────
  const renderBranch = (item: CollabItem, level: number): ReactNode => {
    if (item.kind === 'fold') return <FoldChip item={item} level={level} onToggle={props.onToggleFold} />
    const kids = props.collapsedIds?.has(item.node.id) ? [] : item.children
    // 最后一个“问上级”的下级的位置：它和它上面的竖干染成琥珀色。
    let askUntil = -1
    kids.forEach((kid, index) => { if (kid.kind === 'agent' && kid.node.state === 'asking-parent') askUntil = index })
    return (
      <div className={css.bNode}>
        {card(item, level, 'branch')}
        {kids.length > 0 && (
          <div className={css.bKids} role="group">
            {kids.map((kid, index) => (
              <div
                key={kid.kind === 'fold' ? kid.id : kid.node.id}
                className={cx(css.bSlot, kid.kind === 'fold' && css.bSlotFold, index < askUntil && css.bAskThrough, index === askUntil && css.bAskEnd, index === kids.length - 1 && css.bSlotLast)}
              >
                <span className={css.bElbow} data-edge={edgeOf(kid)} aria-hidden="true" />
                {renderBranch(kid, level + 1)}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // ── 嵌套卡片 ───────────────────────────────────
  const renderNest = (item: CollabAgentItem, level: number): ReactNode => {
    const containers = item.children.filter((kid): kid is CollabAgentItem => kid.kind === 'agent' && kid.children.length > 0)
    const tiles = item.children.filter(kid => !(kid.kind === 'agent' && kid.children.length > 0))
    return (
      <section
        key={item.node.id}
        className={cx(css.nBox, level === 1 && css.nBoxRoot, item.node.state === 'waiting-user' && css.nBoxAsk, props.selectedId === item.node.id && css.nBoxSelected)}
        data-state={item.node.state}
      >
        {card(item, level, 'header')}
        {!props.collapsedIds?.has(item.node.id) && <div className={css.nBody} role="group">
          <div className={css.nCaption}>{dispatchCaption(item)}</div>
          {containers.length > 0 && (
            <div className={css.nCols}>{containers.map(kid => renderNest(kid, level + 1))}</div>
          )}
          {tiles.length > 0 && (
            <div className={css.nGrid}>
              {tiles.map(kid => kid.kind === 'fold'
                ? <FoldChip key={kid.id} item={kid} level={level + 1} onToggle={props.onToggleFold} />
                : <div key={kid.node.id} className={css.nTileWrap}>{card(kid, level + 1, 'tile')}</div>)}
            </div>
          )}
        </div>}
      </section>
    )
  }

  return (
    <div
      ref={bodyRef}
      className={cx(css.graph, mode === 'nest' ? css.graphNest : css.graphBranch)}
      role="tree"
      aria-label={t('collabGraphTitle')}
      data-graph-mode={mode}
      style={mode === 'branch' ? { minWidth: maxDepth(props.root) * 28 + 238 } : undefined}
      onKeyDown={onKeyDown}
    >
      {width > 0 && (mode === 'nest' ? renderNest(props.root, 1) : renderBranch(props.root, 1))}
    </div>
  )
}

/** 肘线样式：由子节点状态决定（规格“边线样式”一节）。 */
function edgeOf(item: CollabItem): string {
  if (item.kind === 'fold') return 'fold'
  switch (item.node.state) {
    case 'running': case 'waiting-children': return 'active'
    case 'waiting-user': case 'asking-parent': return 'ask'
    case 'queued': return 'queued'
    case 'error': return 'error'
    case 'done': case 'cancelled': return 'settled'
    case 'idle': return 'idle'
  }
}

/** 容器里“派出 N · 2 运行 · 1 问上级 · 4 已完成”。只数直接下级。 */
function dispatchCaption(item: CollabAgentItem): string {
  let total = 0; let running = 0; let asking = 0; let queued = 0; let failed = 0; let settled = 0
  for (const kid of item.children) {
    if (kid.kind === 'fold') {
      if (!kid.expanded) { total += kid.memberIds.length; settled += kid.memberIds.length }
      continue
    }
    total += 1
    const state = kid.node.state
    if (state === 'running' || state === 'waiting-children') running += 1
    else if (state === 'asking-parent' || state === 'waiting-user') asking += 1
    else if (state === 'queued') queued += 1
    else if (state === 'error') failed += 1
    else if (state === 'done' || state === 'cancelled') settled += 1
  }
  const parts = [t('collabDispatched', { count: total })]
  if (running) parts.push(t('collabGraphRunning', { count: running }))
  if (asking) parts.push(t('collabGraphAsking', { count: asking }))
  if (queued) parts.push(t('collabGraphQueued', { count: queued }))
  if (failed) parts.push(t('collabGraphFailed', { count: failed }))
  if (settled) parts.push(t('collabGraphSettled', { count: settled }))
  return parts.join(' · ')
}

type CardVariant = 'branch' | 'header' | 'tile'

function GraphCard(props: {
  item: CollabAgentItem
  level: number
  variant: CardVariant
  now: number
  selected: boolean
  collapsed: boolean
  onToggleNode(): void
  onSelect: CollabGraphProps['onSelect']
  onMenu: CollabGraphProps['onMenu']
}) {
  const { item, now, variant } = props
  const node: CollabNode = item.node
  const hint = roleHint(node)
  const status = stateText(node, item.runningDescendants, now)
  const progress = node.task?.progress
  const settled = node.state === 'done' || node.state === 'cancelled'
  const action = node.lastAction
  const actionText = action === undefined ? undefined : summaryText(action.text)
  const openMenu = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    props.onMenu(item, event.clientX, event.clientY)
  }
  const showLine3 = Boolean(item.dependency || action || item.askingChildren > 0)
  return (
    <div
      data-collab-row
      role="treeitem"
      aria-level={props.level}
      aria-selected={props.selected}
      aria-expanded={item.children.length > 0 ? !props.collapsed : undefined}
      tabIndex={0}
      data-state={node.state}
      data-node-anchor={node.id}
      className={cx(
        css.card,
        css[`card-${variant}`],
        props.selected && css.cardSelected,
        node.current && css.cardCurrent,
        node.state === 'waiting-user' && variant !== 'header' && css.cardAsk,
        node.state === 'asking-parent' && css.cardAskParent,
        node.state === 'error' && css.cardError,
        settled && css.cardSettled,
        settled && tree.rowSettled,
        node.kind === 'main' && tree.rowMain,
      )}
      onClick={event => props.onSelect(item, event.currentTarget)}
      onContextMenu={openMenu}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onSelect(item, event.currentTarget) }
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          props.onMenu(item, rect.right - 160, rect.top + 28)
        }
      }}
    >
      <div className={css.cLine1}>
        <span className={css.cGlyph}><StateGlyph state={node.state} size={14} /></span>
        {item.children.length > 0 && <button type="button" className={tree.nodeToggle} aria-expanded={!props.collapsed} aria-label={t(props.collapsed ? 'collabExpandContent' : 'collabCollapseContent')} onClick={event => { event.stopPropagation(); props.onToggleNode() }}>{props.collapsed ? '▸' : '▾'}</button>}
        <span className={tree.title} title={nodeTitle(node)}>{nodeTitle(node)}</span>
        {hint && <span className={tree.roleHint}>{hint}</span>}
        <span className={cx(tree.state, tree[`state-${node.state}`])} title={node.stateDetail ?? status}>{status}</span>
        <button
          type="button"
          className={cx(tree.more, css.cMore)}
          aria-label={t('collabMore', { name: nodeTitle(node) })}
          onClick={event => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            props.onMenu(item, rect.left - 140, rect.bottom + 4)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor" /><circle cx="8" cy="8" r="1.3" fill="currentColor" /><circle cx="12.5" cy="8" r="1.3" fill="currentColor" /></svg>
        </button>
      </div>
      <div className={cx(tree.meta, css.cIndent)}>
        <ModelTag node={node} />
        {node.metrics?.contextPercent !== undefined && !settled && <><span className={tree.sep}>·</span><ContextMeter percent={node.metrics.contextPercent} /></>}
        {node.metrics?.cost !== undefined && node.metrics.cost.amount > 0 && <><span className={tree.sep}>·</span><span>{money(node.metrics.cost)}</span></>}
        {node.metrics?.tokens !== undefined && !node.metrics.cost && <span>{compactTokens(node.metrics.tokens)}</span>}
        {progress && <span className={cx(tree.progress, css.cProgress)} title={t('collabTaskProgressSource')}>{t('collabTaskProgress', { done: progress.done, total: progress.total })}</span>}
      </div>
      {showLine3 && (
        <div className={cx(tree.line3, css.cIndent)}>
          {item.askingChildren > 0 && (
            <span className={tree.askingChip} >{t('collabAskingChildren', { count: item.askingChildren })}</span>
          )}
          {item.dependency
            ? <span className={tree.dep}>{dependencyText(item.dependency)}</span>
            : action && actionText && (
              <>
                <span
                  className={cx(tree.action, (node.state === 'waiting-user' || node.state === 'asking-parent') && tree.actionAsk, node.state === 'error' && tree.actionError)}
                  title={actionText}
                >
                  {actionText}
                </span>
                {variant !== 'tile' && <span className={tree.when}>{relativeTime(action.at, now)}</span>}
              </>
            )}
        </div>
      )}
    </div>
  )
}

function FoldChip({ item, level, onToggle }: { item: CollabFoldItem; level: number; onToggle(item: CollabFoldItem): void }) {
  return (
    <div
      data-collab-row
      data-collab-fold={item.id}
      role="treeitem"
      aria-level={level}
      aria-expanded={item.expanded}
      tabIndex={0}
      className={css.fold}
      onClick={() => onToggle(item)}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(item) } }}
      title={item.previews.join('、')}
    >
      <span className={css.foldLabel}>{item.expanded ? t('collabFoldCollapse') : [item.doneCount > 0 ? t('collabFoldDone', { count: item.doneCount }) : '', item.cancelledCount > 0 ? t('collabFoldCancelled', { count: item.cancelledCount }) : ''].filter(Boolean).join(' · ')}</span>
      {!item.expanded && <span className={css.foldPreview}>{item.previews.join('、')}{item.memberIds.length > item.previews.length ? ' 等' : ''}</span>}
      <svg className={cx(css.foldChevron, item.expanded && css.foldChevronOpen)} width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </div>
  )
}
