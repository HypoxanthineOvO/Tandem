/** Controller-owned writer reclamation, through the original AgentHandle disposer. */
import type {} from '@deepseek-ai/dsh-workspace'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** @mode waterfall Plugins retain idle Sessions with durable task responsibilities. */
    'api-session/retain-idle'(session: Session, next: () => Promise<boolean>): Promise<boolean>
  }
}
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {} }
/** Unknown/open turns, pending input, goals, questions and continuity keep the writer. */
export function hasIdleResponsibility(session: Session): boolean {
  let open = false, pending = 0, goal = false
  const compactions = new Set<string>()
  const ledgerItems = new Set<string>()
  const ledgerWork = new Set<string>()
  const questions = new Map<string, boolean>()
  for (const event of session.snapshotEvents(session.inheritedEventCount)) {
    const d = object(event.data)
    if (event.type === 'turn/start') { open = true }
    if (event.type === 'turn/end') { open = false }
    if (event.type === 'agent/inbox/spliced') pending += (Array.isArray(d.inserted) ? d.inserted.length : 0) - (typeof d.removedCount === 'number' ? d.removedCount : 0)
    if (String(event.type) === 'goal/change') goal = d.operation !== 'clear' && !['complete','paused','blocked'].includes(String(object(d.goal).phase))
    if (String(event.type) === 'compaction/start' && typeof d.compactionId === 'string') compactions.add(d.compactionId)
    if (String(event.type) === 'compaction/end' && typeof d.compactionId === 'string') compactions.delete(d.compactionId)
    if (event.type === 'continuity/transaction') {
      ledgerItems.clear()
      ledgerWork.clear()
      for (const id of event.data.activeView.pendingInboxIds) ledgerItems.add(id)
      for (const id of event.data.activeView.openWorkItemIds) ledgerWork.add(id)
    }
    if (event.type === 'continuity/delivery') for (const id of event.data.inboxIds) ledgerItems.add(id)
    if (event.type === 'continuity/ack') for (const id of event.data.inboxIds) ledgerItems.delete(id)
    if (String(event.type) === 'user-question/batch') questions.set(String(d.callId), !['answered','skipped','cancelled'].includes(String(d.status)))
  }
  return open || pending !== 0 || goal || compactions.size > 0 || ledgerItems.size > 0 || ledgerWork.size > 0
    || [...questions.values()].some(Boolean)
}
/** Only this controller's acquired handles can be reclaimed. Other owners are untouched. */
export class IdleSessionRetention {
  private readonly owned = new Map<SessionId, { handle: AgentHandle; touched: number; retryAfter?: number }>()
  private readonly closing = new Map<SessionId, Promise<void>>()
  constructor(private readonly ctx: Context) {}
  own(handle: AgentHandle): AgentHandle { this.owned.set(handle.agent.id, { handle, touched: Date.now() }); return handle }
  touch(id: SessionId): void { const entry = this.owned.get(id); if (entry) entry.touched = Date.now() }
  ready(id: SessionId): Promise<void> | undefined { return this.closing.get(id) }
  async sweep(ttlMs: number, viewed: (id: SessionId) => boolean, now = Date.now()): Promise<void> {
    for (const [id, entry] of this.owned) {
      const agent = entry.handle.agent
      if (this.ctx.agents.get(id) !== agent) { this.owned.delete(id); continue }
      const maintenance = () => agent.maintenanceActive === true
        || this.ctx.get('hostMaintenance')?.protects(this.ctx.agents.rootOf(agent).id) === true
      if (viewed(id) || maintenance() || agent.status !== 'idle') { entry.touched = now; continue }
      if (now - entry.touched < ttlMs || now < (entry.retryAfter ?? 0) || this.closing.has(id) || hasIdleResponsibility(agent.session)) continue
      const seq = agent.session.seq, touched = entry.touched
      if ((await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))).length
        || await this.ctx.waterfall('api-session/retain-idle', agent.session, () => Promise.resolve(false))) continue
      // Reclamation is optional: a failed durability barrier must retain the only live copy and its writer lease.
      try {
        if (!await this.ctx.sessions.flush(agent.session)) throw new Error('no durability listener acknowledged this Session')
      } catch (error) {
        entry.retryAfter = now + Math.max(1, Math.min(ttlMs, 60000))
        this.ctx.logger.warn('session-controller: retaining idle Session %s after flush failure; retry deferred: %s', id, String(error))
        continue
      }
      const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
      const retained = await this.ctx.waterfall('api-session/retain-idle', agent.session, () => Promise.resolve(false))
      // No await separates the post-flush admission check from invoking the owned disposer.
      if (activity.length || retained || viewed(id) || maintenance() || this.closing.has(id) || agent.status !== 'idle' || agent.session.seq !== seq || entry.touched !== touched
        || this.ctx.agents.get(id) !== agent || this.owned.get(id) !== entry || hasIdleResponsibility(agent.session)) continue
      const task = entry.handle.dispose().finally(() => { this.closing.delete(id); if (this.owned.get(id) === entry) this.owned.delete(id) })
      this.closing.set(id, task)
      await task
    }
  }
}
