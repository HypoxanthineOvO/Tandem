/**
 * Node detail: the task card, recent activity, inspection, model and route,
 * the node's own pending questions, and the action buttons. `TaskCardBody`
 * also feeds the tree's hover card.
 */
import { useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { isZh, t } from '../locales.ts'
import { markdownTextProps } from '../markdown-labels.tsx'
import type { CollabActions, CollabNode, CollabSnapshot, CollabTaskCard } from './collab-snapshot.ts'
import { canStop, type CollabAgentItem } from './collab-model.ts'
import { ContextMeter, StateGlyph, routeLong } from './bits.tsx'
import { fallbackTookOver, observedModel } from '../agent-runtime.ts'
import { useModelChangeReason, type NodeRouteAccess } from './node-route.ts'
import { DecisionQueue } from './DecisionQueue.tsx'
import { WorkloadLabel } from './WorkloadLabel.tsx'
import {
  clockTime, compactTokens, dependencyText, healthLabel, money, nodeTitle, relativeTime, roleHint,
  stateLabel, stateText, summaryText, taskStatusLabel,
} from './labels.ts'
import css from './collab.module.css'

export type NodeActionKind = 'open' | 'open-main' | 'message' | 'stop' | 'model'

/** Why the stop control is disabled (undefined = enabled). */
export function stopDisabledReason(node: CollabNode): string | undefined {
  if (!node.capabilities.interrupt) return t('collabStopOnlyParent')
  if (!canStop(node)) return t('collabStopNothing')
  return undefined
}

export function NodeDetail(props: {
  item: CollabAgentItem
  now: number
  snapshot: CollabSnapshot
  actions: CollabActions | undefined
  onAction(kind: NodeActionKind, node: CollabNode): void
  onClose?: () => void
  /** The client's per-session route access (P1-8); absent = model change unavailable. */
  routes?: NodeRouteAccess
}): ReactNode {
  const { item, now } = props
  const node = item.node
  const hint = roleHint(node)
  const status = stateText(node, item.runningDescendants, now)
  const parent = node.parentId === undefined ? undefined : props.snapshot.nodes[node.parentId]
  const stopReason = stopDisabledReason(node)
  const modelReason = useModelChangeReason(props.routes, node, true)
  const hasQuestions = props.snapshot.questions.some(question => question.askerId === node.id)
  return (
    <div className={css.detail} data-collab-detail={node.id}>
      <header className={css.detailHead}>
        <span className={css.detailGlyph}><StateGlyph state={node.state} size={16} /></span>
        <div className={css.detailTitleBox}>
          <h3 className={css.detailTitle}>{nodeTitle(node)}</h3>
          <div className={css.detailSub}>
            <span className={clsx(css.pill, css[`pill-${node.state}`])}>{stateLabel(node.state)}</span>
            {status !== stateLabel(node.state) && <span>{status}</span>}
            {hint && <span>{hint}</span>}
            {node.startedAt > 1_000_000_000_000 && <span>{t('collabDetailStarted', { time: clockTime(node.startedAt) })}</span>}
          </div>
          <WorkloadLabel node={node} />
        </div>
        {props.onClose && (
          <button type="button" className={css.closeButton} aria-label={t('collabClose')} onClick={props.onClose}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8m0-8l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          </button>
        )}
      </header>

      {hasQuestions && (
        <div className={css.detailQuestion}>
          <DecisionQueue snapshot={props.snapshot} now={now} actions={props.actions} filter={batch => batch.askerId === node.id} settledLimit={1} />
        </div>
      )}
      {node.state === 'asking-parent' && (
        <div className={css.parentAsk}>
          <strong>{t('collabDetailAskParent', { name: parent ? nodeTitle(parent) : '' })}</strong>
          {node.parentQuestion?.text ?? (node.lastAction === undefined ? undefined : summaryText(node.lastAction.text))}
        </div>
      )}
      {node.partial !== undefined && node.partial.length > 0 && (
        <p className={css.nativeHint}>{node.partial.every(part => ['summary-pending', 'detail-not-loaded', 'topology-incomplete'].includes(part)) ? t('collabDetailLoading') : t('collabDetailPartial', { parts: node.partial.join(isZh() ? '、' : ', ') })}</p>
      )}

      <div className={css.actions}>
        <Button variant="primary" size="sm" disabled={!node.capabilities.open} title={node.capabilities.open ? undefined : t('collabOpenUnavailable')} onClick={() => props.onAction('open', node)}>{t('collabMenuOpen')}</Button>
        <Button size="sm" variant="outline" disabled={!node.capabilities.send} title={node.capabilities.send ? undefined : t('collabSendUnavailable')} onClick={() => props.onAction('message', node)}>{t('collabMenuMessage')}</Button>
        <Button size="sm" variant="outline" disabled={modelReason !== undefined} title={modelReason} data-collab-model-change onClick={() => props.onAction('model', node)}>{t('collabMenuModel')}</Button>
        <Button size="sm" variant="outline" disabled={stopReason !== undefined} title={stopReason} onClick={() => props.onAction('stop', node)}>{t('collabMenuStop')}</Button>
      </div>
      {node.parentId !== undefined && node.capabilities.open && (
        <button type="button" className={css.detailLink} data-collab-open-main onClick={() => props.onAction('open-main', node)}>{t('collabMenuOpenMain')}</button>
      )}

      <section className={css.section}>
        <h4 className={css.sectionTitle}>
          <span>{t('collabDetailTask')}</span>
          {node.task?.progress && node.task.progress.total > 0 && (
            <span className={css.sectionNote}>{t('collabTaskProgress', { done: node.task.progress.done, total: node.task.progress.total })} · {t('collabTaskProgressSource')}</span>
          )}
        </h4>
        {node.task
          ? <TaskCardBody task={node.task} dependency={item.dependency === undefined ? undefined : dependencyText(item.dependency)} />
          : <p className={clsx(css.goal, css.muted)}>{t('collabDetailNoTask')}</p>}
      </section>
      <ActivitySection node={node} now={now} />
      <RouteSection node={node} />
    </div>
  )
}

/** Goal, acceptance, status, dependency, artifacts, source. */
export function TaskCardBody({ task, dependency }: { task: CollabTaskCard; dependency?: string }): ReactNode {
  return (
    <>
      <div className={css.goal}><CollabMarkdown text={task.goal} /></div>
      <dl className={css.kv}>
        {task.acceptance.length > 0 && (
          <>
            <dt>{t('collabDetailAcceptance')}</dt>
            <dd>
              <ul className={css.checks}>
                {task.acceptance.map((line, index) => (
                  <li key={`${index}-${line}`}><span className={clsx(css.checkBox, task.status === 'completed' && css.checkDone)} /><CollabMarkdown text={line} /></li>
                ))}
              </ul>
            </dd>
          </>
        )}
        <dt>{t('collabDetailStatus')}</dt>
        <dd>{taskStatusLabel(task.status)}{task.stale && <> · <span className={css.chipStale}>{t('collabTaskStale')}</span></>}</dd>
        {dependency !== undefined && <><dt>{t('collabDetailDepends')}</dt><dd>{dependency}</dd></>}
        <dt>{t('collabDetailArtifacts')}</dt>
        <dd>
          {task.artifacts.length === 0
            ? <span className={css.muted}>{t('collabDetailNoArtifacts')}</span>
            : task.artifacts.map(artifact => (
              <div key={`${artifact.label}-${artifact.path ?? ''}`}>{artifact.label}{artifact.path && <> · <span className={css.artifact}>{artifact.path}</span></>}</div>
            ))}
        </dd>
        {task.source && (
          <>
            <dt>{t('collabDetailSource')}</dt>
            <dd><span className={css.artifact}>{task.source.path}</span> · r{task.source.revision} · {clockTime(task.source.observedAt)}</dd>
          </>
        )}
      </dl>
    </>
  )
}

function ActivitySection({ node, now }: { node: CollabNode; now: number }): ReactNode {
  const last = node.lastAction
  const list = last ? [...node.activity.filter(entry => !(entry.at === last.at && entry.text === last.text)), last] : [...node.activity]
  const recent = list.sort((a, b) => b.at - a.at).slice(0, 6)
  if (recent.length === 0 && node.health === undefined) return null
  return (
    <section className={css.section}>
      <h4 className={css.sectionTitle}><span>{t('collabDetailActivity')}</span>{recent[0] && <span className={css.sectionNote}>{relativeTime(recent[0].at, now)}</span>}</h4>
      {node.health && node.health.state !== 'recovering' && (
        <p className={css.statusLine}>
          {t('collabDetailHealth')}：{healthLabel(node.health.state)}
          {node.health.detail ? ` · ${node.health.detail}` : ''}
          {node.health.retry ? ` · ${node.health.retry.nextAt === undefined
            ? t('collabDetailRetryNoTime', { attempt: node.health.retry.attempt })
            : t('collabDetailRetry', { attempt: node.health.retry.attempt, time: clockTime(node.health.retry.nextAt) })}` : ''}
        </p>
      )}
      <ol className={css.timeline}>
        {recent.map((entry, index) => (
          <li key={`${entry.at}-${index}`} className={index === 0 ? css.timelineLatest : undefined}>
            <time>{clockTime(entry.at)}</time>
            <CollabMarkdown text={entry.text} />
          </li>
        ))}
      </ol>
    </section>
  )
}

function RouteSection({ node }: { node: CollabNode }): ReactNode {
  const runtime = node.runtime
  const model = node.backend.kind === 'external' && runtime?.actual
    ? { route: runtime.actual, evidence: 'actual' as const } : observedModel(runtime)
  const pendingRoute = runtime?.execution?.route ?? runtime?.prepared
  return (
    <section className={css.section}>
      <h4 className={css.sectionTitle}><span>{t('collabDetailRoute')}</span></h4>
      <dl className={css.kv}>
        {(model || pendingRoute) && <>
          <dt>{t(model?.evidence === 'dispatched' ? 'collabModelDispatched' : 'collabDetailActual')}</dt>
          <dd data-collab-actual={model?.evidence === 'actual' ? '' : undefined}>{model ? routeLong(model.route)
            : <span className={css.muted}>{t('collabModelPreparing', { model: routeLong(pendingRoute!) })}</span>}</dd>
        </>}
        {runtime?.prepared && <><dt>{t('runtimePrepared')}</dt><dd>{routeLong(runtime.prepared)}</dd></>}
        {runtime?.dispatched && model?.evidence !== 'dispatched' && <><dt>{t('collabModelDispatched')}</dt><dd>{routeLong(runtime.dispatched)}</dd></>}
        {node.backend.kind === 'external' && runtime?.configured && <><dt>{t('collabExternalConfigured')}</dt><dd>{routeLong(runtime.configured)}</dd></>}
        {runtime?.assigned && <><dt>{t('collabDetailAssigned')}</dt>
          <dd>{routeLong(runtime.assigned)}{fallbackTookOver(runtime) && <> · {t('collabFallbackChip')}</>}</dd></>}
        <dt>{t('collabDetailBackend')}</dt>
        <dd>{node.backend.kind === 'external' ? t('collabExternal', { agent: node.backend.agent }) : t('collabDetailNative')}</dd>
        {node.metrics?.contextPercent !== undefined && <><dt>{t('collabDetailContext')}</dt><dd><ContextMeter percent={node.metrics.contextPercent} /></dd></>}
        {(runtime?.history.length ?? 0) > 0 && <><dt>{t('collabRouteHistory')}</dt><dd>{runtime?.history.filter(event => event.sessionId === node.id).map((event, index) => <CollabMarkdown key={`${event.at}-${index}`} text={`${clockTime(event.at)} · ${event.reasonCode}: ${routeLong(event.previous)} → ${routeLong(event.actual)}`} />)}</dd></>}
        {(node.metrics?.cost !== undefined || node.metrics?.tokens !== undefined) && (
          <>
            <dt>{t('collabDetailCost')}</dt>
            <dd>{node.metrics.cost !== undefined ? money(node.metrics.cost) : compactTokens(node.metrics.tokens ?? 0)}</dd>
          </>
        )}
      </dl>
    </section>
  )
}

/** Long Markdown can be opened without truncating the original content. */
export function CollabMarkdown({ text }: { text: string }): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const long = text.length > 320 || text.split('\n').length > 6
  return <div className={css.markdownBlock}>
    <div className={clsx(css.markdownText, long && !expanded && css.markdownCollapsed)}><MarkdownText {...markdownTextProps(text, {
      copyLabel: t('copy'), copiedLabel: t('copied'), codeLabel: t('codeBlockTitle'), wrapLabel: t('codeBlockWrap'), unwrapLabel: t('codeBlockUnwrap'),
    })} /></div>
    {long && <button type="button" className={css.contentToggle} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{t(expanded ? 'collabCollapseContent' : 'collabExpandContent')}</button>}
  </div>
}
