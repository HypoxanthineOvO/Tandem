/** Context-owned browser service consumed by Better Sidebar; one poll per visible source. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { CollabSnapshot, CollabDataSource, CollabActions, CollabActionResult, HypoCollaborationService } from '../collab-snapshot.ts'
interface Rpc { call(channel: string, method: string, payload: unknown): Promise<{ ok: boolean; value?: unknown; error?: { message?: string } }> }
interface Workspace { openSession?(target: string | { parentSessionId: string; childSessionId: string; mode: 'one-shot' | 'continuable' | 'unknown' }): Promise<unknown> | unknown }
class Source implements CollabDataSource {
  private readonly listeners = new Set<(snapshot: CollabSnapshot) => void>()
  private timer?: ReturnType<typeof setTimeout>
  private pending?: Promise<CollabSnapshot>
  latest?: CollabSnapshot
  constructor(private readonly service: CollaborationClient, readonly id: string) {}
  getSnapshot(): Promise<CollabSnapshot> {
    if (this.pending) return this.pending
    this.pending = this.service.call<CollabSnapshot>('snapshot', { sessionId: this.id }).then(snapshot => { this.latest = snapshot; return snapshot }).catch(error => {
      if(this.latest){
        this.latest={...this.latest,nodes:Object.fromEntries(Object.entries(this.latest.nodes).map(([id,node])=>[id,{...node,...(node.runtime?{runtime:{...node.runtime,actual:undefined,actualState:'unavailable' as const,unavailable:true as const}}:{}),partial:['Collaboration RPC unavailable']}]))}
        for(const listener of this.listeners)listener(this.latest)
      }
      throw error
    }).finally(() => { this.pending = undefined })
    return this.pending
  }
  subscribe(listener: (snapshot: CollabSnapshot) => void): () => void {
    this.listeners.add(listener)
    if (this.listeners.size === 1) this.schedule()
    return () => { this.listeners.delete(listener); if (!this.listeners.size) this.stop() }
  }
  private schedule(): void {
    if (this.timer || !this.listeners.size) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.listeners.size) return
      void this.getSnapshot().then(snapshot => { for (const listener of this.listeners) listener(snapshot) }, () => { /* getSnapshot already clears stale actual evidence; retry on the next visible poll. */ }).finally(() => this.schedule())
    }, this.service.pollMs)
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined }
  dispose(): void { this.listeners.clear(); this.stop() }
  get active(): boolean { return this.listeners.size > 0 || this.pending !== undefined }
}
export class CollaborationClient extends Service implements HypoCollaborationService {
  private readonly sources = new Map<string, Source>()
  pollMs = 3000
  constructor(ctx: Context) {
    super(ctx, 'hypoCollaboration')
    ctx.effect(() => () => { for (const source of this.sources.values()) source.dispose(); this.sources.clear() }, 'hypo-collab: browser sources')
    void this.call<{ pollMs: number }>('config', {}).then(config => { if (Number.isSafeInteger(config.pollMs) && config.pollMs >= 1000) this.pollMs = config.pollMs }, () => { /* Host can be absent during HMR; source calls expose real failures. */ })
  }
  async call<T>(method: string, payload: unknown): Promise<T> {
    const rpc = (this.ctx.get('connection') as { rpc: Rpc }).rpc
    const reply = await rpc.call('/api', `collab.${method}`, payload)
    if (!reply.ok) throw new Error(reply.error?.message ?? 'collaboration unavailable')
    return reply.value as T
  }
  source(sessionId: string): CollabDataSource {
    let source = this.sources.get(sessionId)
    if (!source) {
      // Inactive keys only are evicted; mounted visible consumers never lose their source.
      for (const [key, value] of this.sources) { if (this.sources.size < 128) break; if (!value.active) { value.dispose(); this.sources.delete(key) } }
      source = new Source(this, sessionId); this.sources.set(sessionId, source)
    }
    return source
  }
  actions(sessionId: string): CollabActions {
    const action = (method: string, targetId: string, payload: Record<string, unknown> = {}) => this.call<CollabActionResult>(method, { ...payload, sessionId, targetId })
    return {
      openSession: async nodeId => {
        const workspace = this.ctx.get('uiWorkspace') as Workspace | undefined
        // Navigation uses the same already-displayed address; opening a card or
        // conversation must not wait for another full-tree cold-session scan.
        const snapshot = this.sources.get(sessionId)?.latest ?? await this.source(sessionId).getSnapshot()
        const node = snapshot.nodes[nodeId]
        if (!node) return { ok: false, message: '会话不在当前树中' }
        if (!workspace?.openSession) return { ok: false, message: '当前界面没有会话导航服务' }
        await workspace.openSession(node.childAddress ?? nodeId)
        return { ok: true }
      },
      sendMessage: (nodeId, text) => action('sendMessage', nodeId, { text }),
      stop: nodeId => action('interrupt', nodeId),
      answerQuestions: batch => action('answerQuestion', batch.sessionId, { callId: batch.callId, answers: batch.answers, expectedRevision: batch.expectedRevision }),
      stageAnswer: input => {
        if (input.sessionId !== sessionId) return Promise.resolve({ ok: false, message: '暂存会话与当前查看会话不一致' })
        return action('stageAnswer', input.targetId, { callId: input.callId, questionId: input.questionId, selected: input.selected, ...(input.custom !== undefined ? { custom: input.custom } : {}), ...(input.skipped !== undefined ? { skipped: input.skipped } : {}), expectedRevision: input.expectedRevision })
      },
    }
  }
}
import { installExperts } from './experts.tsx'
import { installModelPicker } from './model-picker.tsx'
import { installRouteVisibility } from './route-visibility.tsx'
export const name = 'tandem-agent-teams-client'
export const inject = ['connection', 'slots', 'modelDirectories', 'sessions', 'uiConversation', 'locale']
import { uiZh, uiEn } from './copy.ts'
export function apply(ctx: Context): void { ctx.effect(() => (ctx.get('locale') as any).register('agent-teams.ui', { zh: uiZh, en: uiEn }), 'AgentTeams UI copy'); ctx.plugin(CollaborationClient); installExperts(ctx); installModelPicker(ctx); installRouteVisibility(ctx) }
