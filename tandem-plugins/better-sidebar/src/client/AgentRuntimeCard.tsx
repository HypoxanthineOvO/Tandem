import { phaseClass } from './tasks-card.tsx'
import type { ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconRightUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TasksAgentNode } from './tasks-model.ts'
import { AgentModelLine } from './AgentModelLine.tsx'
import { activityLine, flatten, stateLabel, TaskLine } from './tasks-shared.tsx'
import { t } from './locales.ts'
import css from './tasks-graph.module.css'

/** Compact graph identity and progress; the detail popover owns statistics and routing history. */
export function AgentRuntimeCard({ node, onOpen, onInfo, onOpenTask, onFold }: {
  node: TasksAgentNode
  onOpen(anchor: HTMLElement): void
  onInfo(anchor: HTMLElement): void
  onOpenTask(taskId: string, anchor: HTMLElement): void
  onFold?: () => void
}): ReactNode {
  const runtime = node.runtime
  const root = node.parentId === undefined
  const role = runtime?.role?.label ?? node.team?.name ?? t(root ? 'subagentMainAgent' : 'tasksKindSubagent')
  const state = (node.state === 'done' || node.state === 'idle') && (node.runningDescendants ?? 0) > 0
    ? t('runtimeChildrenActive', { count: node.runningDescendants! }) : stateLabel(node.state)
  const text = runtime?.lastUpdate ?? node.live?.text
  const progress = [runtime?.lastTool?.name ?? activityLine(node), text ? flatten(text) : undefined].filter(Boolean).join(' · ')
  return <div className={css.agentGlassBody}>
    <div className={css.agentIdentity}>
      <span className={css.agentRole} title={role}>{role}</span>
      {node.phase && <span className={`${css.phaseBadge} ${phaseClass(node.phase.index)}`} data-card-phase={node.phase.index} title={node.phase.title}>{node.phase.title ?? node.phase.key}</span>}
      <span className={css.agentState} data-state={node.state} data-running={node.state === 'running' || (node.runningDescendants ?? 0) > 0}>{state}</span>
    </div>
    <strong className={css.agentTitle} title={node.label}>{node.label}</strong>
    <AgentModelLine runtime={runtime} />
    {progress ? <button type="button" className={css.agentProgress} title={progress} aria-label={t('runtimeProgressDetails')} onClick={event => { event.stopPropagation(); onInfo(event.currentTarget) }}>
      <span>{progress}</span><IconChevronDownOutlineRegular size={12} />
    </button> : <div className={css.agentProgress} />}
    {(node.tasks?.length ?? 0) > 0 && <TaskLine tasks={node.tasks} onOpenTask={onOpenTask} />}
    <div className={css.agentActions}>
      <button type="button" onClick={event => { event.stopPropagation(); onOpen(event.currentTarget) }}><IconRightUpOutlineRegular size={12} />{t('runtimeOpen')}</button>
      <button type="button" onClick={event => { event.stopPropagation(); onInfo(event.currentTarget) }}>{t('runtimeDetails')}</button>
      {onFold && <button type="button" onClick={event => { event.stopPropagation(); onFold() }}>{t('runtimeFold')}</button>}
    </div>
  </div>
}
