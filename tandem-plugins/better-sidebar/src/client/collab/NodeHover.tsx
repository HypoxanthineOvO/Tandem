/**
 * Hover card of a task row: the secondary facts the two-line row leaves out (account, pending
 * model, workload, latest action). Only measured values appear; nothing is shown as "unknown".
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { routeLabel, routeParts } from '../agent-runtime.ts'
import { isZh, t } from '../locales.ts'
import type { CollabNode } from './collab-snapshot.ts'
import { nodeRoute, useRouteNames } from './bits.tsx'
import { nodeTitle, relativeTime, summaryText } from './labels.ts'
import css from './collab.module.css'

function tokens(amount: number): string {
  return amount >= 1_000_000 ? `${Math.round(amount / 100_000) / 10}M` : amount >= 1_000 ? `${Math.round(amount / 1_000)}K` : String(amount)
}

/** @param ms - duration. @returns hours and minutes, or minutes and seconds under an hour. */
export function durationText(ms: number): string {
  const total = Math.floor(ms / 1000), h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60
  if (isZh()) return h ? `${h} 小时${m ? ` ${m} 分` : ''}` : m ? `${m} 分${s ? ` ${s} 秒` : ''}` : `${s} 秒`
  return h ? `${h}h${m ? ` ${m}m` : ''}` : m ? `${m}m${s ? ` ${s}s` : ''}` : `${s}s`
}

/**
 * @param node - the task node. @param now - render clock.
 * @returns label/value pairs in display order; absent facts are omitted.
 */
export function hoverFacts(node: CollabNode, now: number): Array<[string, string]> {
  const facts: Array<[string, string]> = []
  const { route } = nodeRoute(node)
  if (route) {
    facts.push([t('collabHoverModel'), routeLabel(route)])
    const account = routeParts(route).account
    if (account) facts.push([t('collabHoverAccount'), account])
  }
  const next = node.runtime?.nextModel
  if (next && (!route || routeLabel(next) !== routeLabel(route))) facts.push([t('collabHoverNext'), t('collabHoverNextApplies', { model: routeLabel(next) })])
  const w = node.workload
  if (w && w.v === 1) {
    const progress = [
      w.steps ? t('collabHoverSteps', { count: w.steps }) : '',
      w.toolCalls ? t('collabHoverToolCalls', { count: w.toolCalls }) : '',
      w.compactions ? t('collabHoverCompactions', { count: w.compactions }) : '',
    ].filter(Boolean)
    if (progress.length) facts.push([t('collabHoverProgress'), progress.join(' · ')])
    if (w.tokens) facts.push([t('collabHoverTokens'), t('collabHoverTokenValue', { input: tokens(w.tokens.input), output: tokens(w.tokens.output) })])
    if (w.context) facts.push([t('collabHoverContext'), `${tokens(w.context.usedTokens)}${w.context.windowTokens ? ` / ${tokens(w.context.windowTokens)}` : ''}`])
    if (w.elapsedMs !== null) facts.push([t(w.elapsedKind === 'task-wall' ? 'collabHoverElapsed' : 'collabHoverTurnElapsed'), durationText(w.elapsedMs)])
  }
  const action = node.lastAction
  if (action) facts.push([t('collabHoverLatest'), `${summaryText(action.text)} · ${relativeTime(action.at, now)}`])
  return facts
}

/** Floating card beside the hovered row; it never takes focus or pointer events. */
export function NodeHover({ node, anchor, now }: { node: CollabNode; anchor: HTMLElement; now: number }): ReactNode {
  useRouteNames()
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | undefined>()
  const facts = hoverFacts(node, now)
  // The card is placed from the anchor's rendered box, which CSS alone cannot read across the portal.
  useLayoutEffect(() => {
    const row = anchor.getBoundingClientRect(), panel = anchor.closest('[data-collab-panel]')?.getBoundingClientRect()
    const width = ref.current?.offsetWidth ?? 280, height = ref.current?.offsetHeight ?? 160
    const left = panel && panel.left >= width + 16 ? panel.left - width - 8 : Math.min(row.left + 24, window.innerWidth - width - 8)
    const top = panel && panel.left >= width + 16 ? row.top : row.bottom + 4
    setPosition({ left: Math.max(8, left), top: Math.max(8, Math.min(top, window.innerHeight - height - 8)) })
  }, [anchor, facts.length])
  // A card that would only repeat the row's model line adds nothing.
  if (facts.length === 0 || (facts.length === 1 && facts[0]![0] === t('collabHoverModel'))) return null
  return createPortal(
    <div ref={ref} className={css.hoverCard} style={{ position: 'fixed', zIndex: 2147481000, left: position?.left ?? -9999, top: position?.top ?? 0 }} role="tooltip" data-collab-hover>
      <p className={css.hoverTitle}>{nodeTitle(node)}</p>
      <dl className={css.hoverFacts}>{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </div>,
    document.body,
  )
}
