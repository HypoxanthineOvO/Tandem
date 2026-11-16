/**
 * Node detail: the task card, recent activity, inspection, model and route,
 * the node's own pending questions, and the action buttons. `TaskCardBody`
 * also feeds the tree's hover card.
 */
import { useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locales.ts'
import { markdownTextProps } from '../markdown-labels.tsx'
import type { CollabActions, CollabNode, CollabSnapshot, CollabTaskCard } from './collab-snapshot.ts'
import { canStop, type CollabAgentItem } from './collab-model.ts'
import { ContextMeter, StateGlyph, actualRoute, routeLong, sameRoute } from './bits.tsx'
import { DecisionQueue } from './DecisionQueue.tsx'
import {
  clockTime, compactTokens, dependencyText, healthLabel, money, nodeTitle, relativeTime,
  stateLabel, stateText, summaryText, taskStatusLabel,
} from './labels.ts'
import css from './collab.module.css'

export type NodeActionKind = 'open' | 'open-main' | 'message' | 'stop'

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
}): ReactNode {
  const { item, now } = props
  const node = item.node
  const status = stateText(node, item.runningDescendants, now)
  const parent = node.parentId === undefined ? undefined : props.snapshot.nodes[node.parentId]
  const stopReason = stopDisabledReason(node)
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
            {node.role && <span>{node.role.label}</span>}
            {node.startedAt > 1_000_000_000_000 && <span>{t('collabDetailStarted', { time: clockTime(node.startedAt) })}</span>}
          </div>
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
        <p className={css.nativeHint}>{t('collabDetailPartial', { parts: node.partial.join('、') })}</p>
      )}

      <div className={css.actions}>
        <Button variant="primary" size="sm" disabled={!node.capabilities.open} title={node.capabilities.open ? undefined : t('collabOpenUnavailable')} onClick={() => props.onAction('open', node)}>{t('collabMenuOpen')}</Button>
        <Button size="sm" variant="outline" disabled={!node.capabilities.send} title={node.capabilities.send ? undefined : t('collabSendUnavailable')} onClick={() => props.onAction('message', node)}>{t('collabMenuMessage')}</Button>
        <Button size="sm" variant="outline" disabled title={t('collabNextRelease')}>{t('collabMenuModel')}</Button>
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
  const actual = actualRoute(node)
  return (
    <section className={css.section}>
      <h4 className={css.sectionTitle}><span>{t('collabDetailRoute')}</span></h4>
      <dl className={css.kv}>
        <dt>{t('collabDetailActual')}</dt>
        <dd data-collab-actual>{actual ? routeLong(actual) : <span className={css.muted}>{t('collabModelUnknown')} · {t('collabModelUnknownHint')}</span>}</dd>
        <dt>{t('collabDetailAssigned')}</dt>
        <dd>{runtime?.assigned ? routeLong(runtime.assigned) : <span className={css.muted}>{t('collabModelUnknown')}</span>}{actual && runtime?.assigned && !sameRoute(actual, runtime.assigned) && <> · {t('collabFallbackChip')}</>}</dd>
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
