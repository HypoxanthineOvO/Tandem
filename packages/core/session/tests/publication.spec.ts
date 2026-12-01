import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'

it('publishes no members when a policy rejects a Session append batch', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('FAKE-session'))
    const published: string[] = []
    ctx.on('session/event', (_session, event) => { published.push(event.type) })
    ctx.sessions.registerPolicy({
      sanitize(value) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value) && value['type'] === 'user/message') {
          throw new Error('FAKE-policy-failure')
        }
        return value
      },
    })
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'FAKE-unsafe-payload' }] })
    expect(() => session.append([
      ['turn/start', { turn: 1 }],
      ['user/message', message, { surfaceOp: 'append' }],
    ])).toThrow(/^REDACTION_UNAVAILABLE$/)
    expect(session.seq).toBe(0)
    expect(session.surface.nodes).toEqual([])
    expect(published).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})
