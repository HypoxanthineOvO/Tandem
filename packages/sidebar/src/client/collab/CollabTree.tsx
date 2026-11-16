/**
 * The collaboration tree: strict parent/child indentation (role="tree" /
 * "treeitem" + aria-level), arrow keys move focus, Enter opens the node's
 * conversation, right click / ContextMenu / Shift+F10 / ⋯ opens the menu,
 * hover shows the task card.
 */
import { useCallback, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import { t } from '../locales.ts'
import type { CollabAgentItem, CollabFoldItem, CollabItem } from './collab-model.ts'
import { ContextMeter, ModelTag, StateGlyph } from './bits.tsx'
import { compactTokens, dependencyText, healthLabel, money, nodeTitle, relativeTime, roleHint, stateText, summaryText } from './labels.ts'
import css from './collab.module.css'

export interface CollabTreeProps {
  root: CollabAgentItem
  now: number
  selectedId?: string
  density?: 'desktop' | 'mobile'
  collapsedIds?: ReadonlySet<string>
  onToggleNode?(id: string): void
  onOpen(item: CollabAgentItem, anchor: HTMLElement): void
  onMenu(item: CollabAgentItem, x: number, y: number): void
  onToggleFold(fold: CollabFoldItem): void
  onHover?(item: CollabAgentItem | undefined, anchor?: HTMLElement): void
}

export function CollabTree(props: CollabTreeProps): ReactNode {
  const bodyRef = useRef<HTMLDivElement>(null)
  const focusAt = useCallback((index: number) => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    if (rows.length === 0) return
    rows[(index + rows.length) % rows.length]?.focus()
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-collab-row]') ?? []
    const index = Array.prototype.indexOf.call(rows, document.activeElement) as number
    if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index + 1) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index - 1) }
    else if (event.key === 'Home') { event.preventDefault(); focusAt(0) }
    else if (event.key === 'End') { event.preventDefault(); focusAt(rows.length - 1) }
  }

  const renderItem = (item: CollabItem, level: number): ReactNode => {
    if (item.kind === 'fold') return <FoldRow key={item.id} item={item} level={level} onToggle={props.onToggleFold} />
    return (
      <div key={item.node.id} className={css.branch}>
        <AgentRow item={item} level={level} {...props} collapsed={props.collapsedIds?.has(item.node.id) ?? false} onToggleNode={() => props.onToggleNode?.(item.node.id)} />
        {item.children.length > 0 && !props.collapsedIds?.has(item.node.id) && (
          <div className={css.kids} role="group">
            {item.children.map(child => renderItem(child, level + 1))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div ref={bodyRef} className={clsx(css.tree, props.density === 'mobile' && css.treeMobile)} role="tree" aria-label={t('collabTitle')} onKeyDown={onKeyDown} data-collab-tree>
      {renderItem(props.root, 1)}
    </div>
  )
}

function AgentRow(props: CollabTreeProps & { item: CollabAgentItem; level: number; collapsed: boolean; onToggleNode(): void }): ReactNode {
  const { item, now } = props
  const node = item.node
  const hint = roleHint(node)
  const status = stateText(node, item.runningDescendants, now)
  const progress = node.task?.progress
  const settled = node.state === 'done' || node.state === 'cancelled'
  const action = node.lastAction
  const actionText = action === undefined ? undefined : summaryText(action.text)
  const density = props.density ?? 'desktop'
  const alert = node.health !== undefined && node.health.state !== 'working' && node.health.state !== 'waiting' && node.health.state !== 'recovering' ? node.health : undefined
  const openMenu = (event: MouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    props.onHover?.(undefined)
    props.onMenu(item, event.clientX, event.clientY)
  }
  return (
    <div
      data-collab-row
      role="treeitem"
      aria-level={props.level}
      aria-selected={props.selectedId === node.id}
      tabIndex={0}
      data-state={node.state}
      data-node-anchor={node.id}
      className={clsx(
        css.row,
        props.selectedId === node.id && css.rowSelected,
        node.current === true && css.rowCurrent,
        node.state === 'waiting-user' && css.rowAsk,
        settled && css.rowSettled,
        node.kind === 'main' && css.rowMain,
      )}
      onClick={(event) => { props.onHover?.(undefined); props.onOpen(item, event.currentTarget) }}
      onContextMenu={openMenu}
      onMouseEnter={event => props.onHover?.(item, event.currentTarget)}
      onMouseLeave={() => props.onHover?.(undefined)}
      onKeyDown={(event) => {
        // Keys inside the row's own controls (the ⋯ button) belong to them.
        if (event.target !== event.currentTarget) return
        if (event.key === 'ArrowLeft' && !props.collapsed && item.children.length) { event.preventDefault(); props.onToggleNode() }
        if (event.key === 'ArrowRight' && props.collapsed) { event.preventDefault(); props.onToggleNode() }
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onOpen(item, event.currentTarget) }
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          props.onMenu(item, rect.right - 160, rect.top + 28)
        }
      }}
    >
      {item.children.length > 0 && <button type="button" className={css.nodeToggle} aria-label={t(props.collapsed ? 'collabExpandContent' : 'collabCollapseContent')} aria-expanded={!props.collapsed} onClick={event => { event.stopPropagation(); props.onToggleNode() }}>{props.collapsed ? '▸' : '▾'}</button>}
      <span className={css.rowGlyph}><StateGlyph state={node.state} /></span>
      <div className={css.rowBody}>
        <div className={css.line1}>
          <span className={css.title} title={nodeTitle(node)}>{nodeTitle(node)}</span>
          {hint && <span className={css.roleHint}>{hint}</span>}
          <span className={clsx(css.state, css[`state-${node.state}`])} title={status}>{status}</span>
          <button
            type="button"
            className={css.more}
            aria-label={t('collabMore', { name: nodeTitle(node) })}
            onClick={(event) => {
              event.stopPropagation()
              props.onHover?.(undefined)
              const rect = event.currentTarget.getBoundingClientRect()
              props.onMenu(item, rect.left - 140, rect.bottom + 4)
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor" /><circle cx="8" cy="8" r="1.3" fill="currentColor" /><circle cx="12.5" cy="8" r="1.3" fill="currentColor" /></svg>
          </button>
        </div>
        <div className={css.meta}>
          <ModelTag node={node} />
          {node.metrics?.contextPercent !== undefined && !settled && <><span className={css.sep}>·</span><ContextMeter percent={node.metrics.contextPercent} /></>}
          {node.metrics?.cost !== undefined
            ? <><span className={css.sep}>·</span><span>{money(node.metrics.cost)}</span></>
            : node.metrics?.tokens !== undefined && node.metrics.tokens > 0 && <><span className={css.sep}>·</span><span>{compactTokens(node.metrics.tokens)}</span></>}
        </div>
        {(item.dependency || action || progress || item.askingChildren > 0 || alert || node.task?.stale) && (
          <div className={css.line3}>
            {alert && <span className={clsx(css.healthChip, css[`healthChip-${alert.state}`])} title={alert.detail}>{healthLabel(alert.state)}</span>}
            {item.askingChildren > 0 && <span className={css.askingChip}>{t('collabAskingChildren', { count: item.askingChildren })}</span>}
            {item.dependency
              ? <span className={css.dep}>{dependencyText(item.dependency)}</span>
              : action && actionText && (
                <>
                  <span className={clsx(css.action, (node.state === 'waiting-user' || node.state === 'asking-parent') && css.actionAsk, node.state === 'error' && css.actionError)} title={actionText}>{actionText}</span>
                  {density === 'desktop' && <span className={css.when}>{relativeTime(action.at, now)}</span>}
                </>
              )}
            {node.task?.stale && <span className={css.chipStale}>{t('collabTaskStale')}</span>}
            {progress && progress.total > 0 && <span className={css.progress} title={t('collabTaskProgressSource')}>{t('collabTaskProgress', { done: progress.done, total: progress.total })}</span>}
          </div>
        )}
      </div>
    </div>
  )
}

function FoldRow({ item, level, onToggle }: { item: CollabFoldItem; level: number; onToggle(item: CollabFoldItem): void }): ReactNode {
  const parts: string[] = []
  if (item.doneCount > 0) parts.push(t('collabFoldDone', { count: item.doneCount }))
  if (item.cancelledCount > 0) parts.push(t('collabFoldCancelled', { count: item.cancelledCount }))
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
      onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onToggle(item) } }}
      title={item.previews.join('、')}
    >
      <span className={css.foldLabel}>{item.expanded ? t('collabFoldCollapse') : parts.join(' · ')}</span>
      {!item.expanded && <span className={css.foldPreview}>{item.previews.join('、')}{item.memberIds.length > item.previews.length ? ' …' : ''}</span>}
      <svg className={clsx(css.foldChevron, item.expanded && css.foldChevronOpen)} width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </div>
  )
}
