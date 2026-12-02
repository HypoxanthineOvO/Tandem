import type { CollabSnapshot, CollabTaskCard } from './collab-snapshot.ts'
import { TASK_V2_KEYS, type TaskV2Facts } from './task-v2.ts'

const brief = (text: string) => text.length <= 100 ? text : `${text.slice(0, 100)}…`

/** Project a bounded set of work facts; undefined fields have not been reviewed. */
export function taskStatusText(snapshot: CollabSnapshot): string {
  const nodes = Object.values(snapshot.nodes)
  const current = nodes.find(node => node.current)
  return [current, ...nodes.filter(node => !node.current && node.task?.source).slice(0, 5)].flatMap(node => {
    const task: (CollabTaskCard & TaskV2Facts) | undefined = node?.task
    if (!node || !task?.source) return []
    const fields = Object.fromEntries(TASK_V2_KEYS.map(key => {
      if (key === 'baseline') return [key, task.baseline ? brief(task.baseline.text) : '未记录']
      const list = task[key]
      if (!list) return [key, '未记录']
      return [key, list.slice(0, 3).map(item => 'text' in item ? { id: item.id, text: brief(item.text) } : { id: item.id, option: brief(item.option), reason: brief(item.reason) })]
    }))
    return [`卡片要点 ${node.id}：${JSON.stringify({ ...fields, artifacts: task.artifacts.slice(0, 3).map(item => ({ label: brief(item.label), ...(item.path ? { path: brief(item.path) } : {}) })) })}`]
  }).join('\n')
}
