import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, type UserMessage, type ToolResultMessage } from '@deepseek-ai/dsh-session'
import { test, expect, vi } from 'vitest'
import { createRedactor, installCoreRedaction } from '../src/redactor/index.ts'

const id = '11111111-1111-4111-8111-111111111111'
test('explicit sanitizer faults fail closed while registered old values remain private', () => {
  const redactor = createRedactor({ fieldBytes: 1024, maxPatternChars: 12288, initialReady: false })
  const policy = redactor.publicationPolicy()
  expect(redactor.ready()).toBe(false)
  expect(() => redactor.sanitizeText('unrelated output')).toThrow('REDACTION_UNAVAILABLE')
  expect(() => policy.sanitize('unrelated output', { producer: 'tool', contentPaths: [[]] })).toThrow('REDACTION_UNAVAILABLE')
  redactor.register(id, 'api_key', 'FAKE-OLD-CURRENT-98234')
  redactor.setReady(true)
  expect(redactor.sanitizeText('FAKE-OLD-CURRENT-98234')).toContain('[vault:')
  const stream = redactor.createStream()
  redactor.setReady(false)
  expect(() => stream.push(Buffer.from('unrelated'))).toThrow('REDACTION_UNAVAILABLE')
  redactor.register(id, 'api_key', 'FAKE-NEW-CURRENT-82934')
  redactor.setReady(true)
  expect(redactor.sanitizeText('FAKE-OLD-CURRENT-98234 FAKE-NEW-CURRENT-82934')).not.toMatch(/FAKE-(?:OLD|NEW)-CURRENT/)
  redactor.dispose()
  expect(redactor.ready()).toBe(false)
})

test('core installs fail-closed policies before preload and removes every registration on teardown', async () => {
  const redactor = createRedactor({ fieldBytes: 1024, maxPatternChars: 12288, initialReady: false })
  const dispose = vi.fn(), register = vi.fn(() => dispose)
  const stop = await installCoreRedaction(redactor, { tools: { registerPolicy: register }, sessions: { registerPolicy: register, registerContentPaths: register }, subprocess: { registerOutputSanitizer: register } })
  expect(register).toHaveBeenCalledTimes(5)
  expect(redactor.ready()).toBe(false)
  await stop()
  expect(dispose).toHaveBeenCalledTimes(5)
  redactor.dispose()
})


test('short cookie subvalues do not block ordinary publication while long subvalues stay masked', () => {
  const redactor = createRedactor({ fieldBytes: 1024, maxPatternChars: 12288 })
  const cookie = 'sid=FAKE-LONG-TOKEN-9823471; logged_in=1'
  redactor.register(id, 'cookie', cookie)
  // The complete header is masked, and so is the long subvalue on its own.
  expect(redactor.sanitizeText(cookie)).not.toContain('FAKE-LONG-TOKEN-9823471')
  expect(redactor.sanitizeText('token FAKE-LONG-TOKEN-9823471 end')).toContain('[vault:')
  // A short subvalue is not registered alone: ordinary numbers keep publishing.
  expect(redactor.sanitizeText('1')).toBe('1')
  expect(redactor.sanitizeText('1731820600')).toBe('1731820600')
  const policy = redactor.publicationPolicy()
  expect(policy.sanitize({ seq: 1, time: 1731820600, text: 'done at 1731820600' }, { producer: 'tool', contentPaths: [] })).toEqual({ seq: 1, time: 1731820600, text: 'done at 1731820600' })
  redactor.dispose()
})

test('ordinary Session prompts and tool results publish with the retained dictionary while vault access is locked', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const redactor = createRedactor({ fieldBytes: 1024, maxPatternChars: 12288 })
  try {
    redactor.register(id, 'api_key', 'FAKE-LOCK-RETAINED-19824')
    ctx.sessions.registerPolicy(redactor.publicationPolicy())
    const session = ctx.sessions.create(SessionId('locked-vault-normal-session'))
    const prompt = session.append('user/message', { id: 'ordinary-prompt' as UserMessage['id'], role: 'user', content: [{ type: 'text', text: 'normal prompt FAKE-LOCK-RETAINED-19824' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    expect(JSON.stringify(prompt)).toContain('normal prompt [vault:')
    const result = session.append('tool/result', { turn: 1, step: 1, message: { id: 'ordinary-result' as ToolResultMessage['id'], role: 'tool', toolCallId: 'ordinary-tool' as ToolResultMessage['toolCallId'], source: { kind: 'tool', callId: 'ordinary-tool' as ToolResultMessage['toolCallId'] }, isError: false, content: [{ type: 'text', text: 'normal output FAKE-LOCK-RETAINED-19824' }] } }, { surfaceOp: 'append' })
    expect(JSON.stringify(result)).toContain('normal output [vault:')
    expect(JSON.stringify(session.snapshotEvents())).not.toContain('FAKE-LOCK-RETAINED-19824')
    expect(session.seq).toBe(2)
  } finally { await ctx.fiber.dispose(); redactor.dispose() }
})


test('a shipped Host must register every publication sink before secret admission', async () => {
  const redactor = createRedactor({ fieldBytes: 1024, maxPatternChars: 12288 })
  const dispose = vi.fn(), register = vi.fn(() => dispose)
  const minimal = { tools: { registerPolicy: register }, sessions: { registerPolicy: register, registerContentPaths: register }, subprocess: { registerOutputSanitizer: register } }
  const optional = { jobs: { registerOutputSanitizer: register }, spillStore: { registerTextSanitizer: register }, attachments: { registerOutputSanitizer: register } }
  try {
    for (const missing of Object.keys(optional)) {
      const targets = { ...minimal, ...optional, [missing]: undefined }
      await expect(installCoreRedaction(redactor, targets, true)).rejects.toThrow('REDACTION_UNAVAILABLE')
    }
    expect(register).not.toHaveBeenCalled()
    const stop = await installCoreRedaction(redactor, { ...minimal, ...optional }, true)
    expect(register).toHaveBeenCalledTimes(8)
    await stop()
    expect(dispose).toHaveBeenCalledTimes(8)
  } finally { redactor.dispose() }
})
