/** Validate a Manager's structured parent report before it can wake the recipient. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { delegationParent, position } from './authority.ts'
import type { CollaborationHost } from './host.ts'
import { taskValidationText } from './task-files.ts'
import { runOutcome } from './task-facts.ts'
import { object } from './util.ts'

const categories = new Set(['plan', 'decision', 'blocked', 'over-budget', 'milestone', 'completed'])

export async function managerReportGuard(ctx: Context, host: CollaborationHost, exec: ToolExecution): Promise<string | undefined> {
  const { agent, signal } = exec, args = object(exec.arguments)
  if (exec.name !== 'send_message' || !agent || position(agent.session.header) !== 'manager') return undefined
  const kind = args.kind
  if (kind === 'report' && args.report_kind === 'human-summary') return '真人直聊请更新本人任务卡；不发送回合简报。'
  if (kind !== 'report' && kind !== 'result') return undefined
  const directParent = delegationParent(agent.session.header)
  const exact = typeof args.agent_id === 'string' && args.agent_id.trim() ? args.agent_id : undefined
  const to = typeof args.to === 'string' && args.to.trim() ? args.to : undefined
  const resolved = to ? await ctx.subagents.resolveTarget(agent, to, signal) : undefined
  const target = resolved?.kind === 'resolved' ? resolved.id : to ? undefined : exact
  if (!target || exact !== undefined && exact !== target) return undefined // Native tool reports invalid or conflicting addresses.
  if (kind === 'report') {
    if (typeof args.report_kind !== 'string' || !categories.has(args.report_kind)) return 'Manager report_kind 必须是 plan、decision、blocked、over-budget、milestone 或 completed。普通通信请使用 kind=message。'
    if (target !== directParent) return 'Manager 结构化上报只能发给直属上级；同级通信请使用 kind=message。'
    if (args.report_kind !== 'completed') return undefined
  } else if (target !== directParent || runOutcome(args.result_status ?? 'completed') !== 'completed') return undefined

  signal.throwIfAborted()
  try {
    const root = await host.rootId(agent.id, signal)
    const task = await host.tasks.refresh(agent.session, root)
    if (!await ctx.sessions.flush(agent.session)) return 'TASK.md 未确认保存；暂不能上报完成。'
    signal.throwIfAborted()
    const validation = host.tasks.card(agent.session)?.validation
    if (validation && validation.status !== 'valid') return `TASK.md 未被采纳：${taskValidationText(validation)}。修正任务卡后再上报完成。`
    if (!task || task.stale || !task.fields.goal.trim() || task.fields.status !== 'completed' || task.revision === 0) return '请先保存当前任务的目标，将 TASK.md 的 status 更新为 completed 并递增 revision，再上报完成。'
  } catch (error) {
    signal.throwIfAborted()
    ctx.logger.warn('Manager task-card validation checkpoint failed for %s: %s', agent.id, String(error))
    return 'TASK.md 未确认保存；暂不能上报完成。'
  }
  return undefined
}
