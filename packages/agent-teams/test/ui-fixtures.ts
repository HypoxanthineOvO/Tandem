import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session'
import { registerRecovery } from '../src/recovery.ts'
/** Capture the actual Host stop writer, without a previous field or model request. */
export async function hostStopFixture(input = { code: 'AUTH', status: 401, message: 'fixture authorization rejected' }) {
  const context = new Context(), store = new SessionStore(context), session = store.create(SessionId('ui-fixture'))
  appendPluginRecord(session, 'plugin:agent-teams/policy-settings' as any, { allowFallback: false, retry: { maxRetries: 0 } } as any)
  const handlers = new Map<string, any>()
  const route = { provider: 'fixture', model: 'model' }
  const ctx: any = { llm: { listProviders: () => [{ id: 'fixture' }], listModels: async () => [{ id: 'model' }], resolveModelInfo: async () => ({}) }, sessions: { flush: async () => true }, on: (name: string, fn: any) => handlers.set(name, fn), effect: () => {} }
  const gate = registerRecovery(ctx, {}), event = { agent: { id: session.id, session }, turn: 1, step: 1, signal: new AbortController().signal }
  try {
    await handlers.get('agent/request')(event, async () => route)
    await handlers.get('agent/request-error')({ ...event, failure: input }, async () => undefined)
    return session.snapshotEvents().findLast(item => String(item.type) === 'plugin:agent-teams/model-route')!
  } finally { gate.close(); await context.fiber.dispose() }
}
