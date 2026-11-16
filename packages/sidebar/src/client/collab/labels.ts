/** Localized wording of the collaboration views (all copy goes through `t()`). */
import { t, type CopyKey } from '../locales.ts'
import { displayTaskLabel } from '../display-label.ts'
import type { CollabHealth, CollabNode, CollabNodeState, CollabQuestionStatus, CollabTaskCard } from './collab-snapshot.ts'
import type { CollabDependency, HealthSummary } from './collab-model.ts'

const STATE_KEYS: Record<CollabNodeState, CopyKey> = {
  running: 'collabStateRunning',
  'waiting-children': 'collabStateWaitingChildren',
  'waiting-user': 'collabStateWaitingUser',
  'asking-parent': 'collabStateAskingParent',
  queued: 'collabStateQueued',
  idle: 'collabStateIdle',
  done: 'collabStateDone',
  error: 'collabStateError',
  cancelled: 'collabStateCancelled',
}

export function stateLabel(state: CollabNodeState): string { return t(STATE_KEYS[state]) }

const TASK_KEYS: Record<CollabTaskCard['status'], CopyKey> = {
  pending: 'collabTaskPending', in_progress: 'collabTaskInProgress', blocked: 'collabTaskBlocked',
  completed: 'collabTaskCompleted', failed: 'collabTaskFailed',
}
export function taskStatusLabel(status: CollabTaskCard['status']): string { return t(TASK_KEYS[status]) }

const HEALTH_KEYS: Record<CollabHealth['state'], CopyKey> = {
  working: 'collabHealthStateWorking', waiting: 'collabHealthStateWaiting', retrying: 'collabHealthStateRetrying',
  network: 'collabHealthStateNetwork', abnormal: 'collabHealthStateAbnormal', recovering: 'collabHealthStateRecovering',
}
export function healthLabel(state: CollabHealth['state']): string { return t(HEALTH_KEYS[state]) }

const QUESTION_STATUS_KEYS: Record<CollabQuestionStatus, CopyKey> = {
  open: 'collabStatusOpen', continued: 'collabStatusContinued', partial: 'collabStatusPartial',
  'answer-queued': 'collabStatusQueued', answered: 'collabStatusAnswered', skipped: 'collabStatusSkipped',
  cancelled: 'collabStatusCancelled',
}
export function questionStatusLabel(status: CollabQuestionStatus): string { return t(QUESTION_STATUS_KEYS[status]) }

/**
 * A node's last activity is shown as one plain line: the raw text may carry
 * Markdown structure (table pipes, heading marks, emphasis, list bullets) that
 * only makes noise there.
 */
export function summaryText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w_])_([^_\n]+)_(?![\w_])/g, '$1$2')
    .replace(/\|/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n+/g, ' ')
    .trim()
}

/** Epoch-ms relative time ("刚刚" / "4 分钟前" / "2 小时前"). */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 45) return t('timeJustNow')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('timeMinutesAgo', { n: minutes })
  return t('timeHoursAgo', { n: Math.round(minutes / 60) })
}

export function clockTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Tree name: Main is its own label; a Manager reads "Manager · 任务名". */
export function nodeTitle(node: CollabNode): string {
  const label = displayTaskLabel(node.label)
  if (node.kind === 'manager') return /^Manager\s*[·•]/.test(label) ? label : t('collabManagerTitle', { name: label })
  return label
}

/** Small role word next to a worker's name (omitted when it repeats the name). */
export function roleHint(node: CollabNode): string | undefined {
  if (node.kind !== 'worker' || !node.role) return undefined
  return node.role.label === node.label ? undefined : node.role.label
}

export function stateText(node: CollabNode, runningDescendants: number, now: number): string {
  if (node.stateDetail !== undefined && node.stateDetail !== '' && node.state !== 'done') return node.stateDetail
  if (node.state === 'waiting-children') {
    return runningDescendants > 0 ? t('collabStateWaitingChildrenCount', { count: runningDescendants }) : stateLabel(node.state)
  }
  if (node.state === 'done' && node.endedAt !== undefined) return t('collabStateDoneAgo', { time: relativeTime(node.endedAt, now) })
  if (node.kind === 'main' && node.state === 'running') return t('collabMainTalking')
  return stateLabel(node.state)
}

export function dependencyText(dep: CollabDependency): string {
  return dep.kind === 'above'
    ? t('collabWaitAbove', { count: dep.count })
    : t('collabWaitNames', { names: dep.names.join('、') })
}

export function money(cost: { amount: number; currency: 'CNY' | 'USD' }): string {
  const symbol = cost.currency === 'CNY' ? '¥' : '$'
  return `${symbol}${cost.amount < 1 ? cost.amount.toFixed(2) : cost.amount.toFixed(1)}`
}

export function compactTokens(count: number): string {
  const text = count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count)
  return t('collabTokens', { count: text })
}

/** "4 个节点正常工作 · 1 个等重试 · 14:30 巡检". */
export function healthLine(summary: HealthSummary): string {
  const parts: string[] = []
  if (summary.working > 0) parts.push(t('collabHealthWorking', { count: summary.working }))
  if (summary.waiting > 0) parts.push(t('collabHealthWaiting', { count: summary.waiting }))
  if (summary.retrying > 0) parts.push(t('collabHealthRetrying', { count: summary.retrying }))
  if (summary.network > 0) parts.push(t('collabHealthNetwork', { count: summary.network }))
  if (summary.recovering > 0) parts.push(t('collabHealthRecovering', { count: summary.recovering }))
  if (summary.abnormal > 0) parts.push(t('collabHealthAbnormal', { count: summary.abnormal }))
  if (parts.length === 0) parts.push(t('collabHealthIdle'))
  parts.push(summary.at === undefined ? t('collabHealthNoInspection') : t('collabHealthAt', { time: clockTime(summary.at) }))
  return parts.join(' · ')
}
