import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foldFailureDetail, parseFailureDetailRequest } from '../src/failure-detail.ts'
import { failureCause, failureStatus, projectRouteFailure } from '../src/route-events-contract.ts'

const tls = 'example-codex-gateway API error (500): {"message":"Post \\"https://chatgpt.com/backend-api/codex/responses?token=abc\\": utls: TLS handshake: EOF","type":"server_error"}'
const attempt = (turn: number, step: number, message: string) => ({ type: 'assistant/attempt', data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { message, code: 'SERVER' } } } }] } })

test('route records keep a fixed cause and the HTTP status, never the provider text', () => {
  const projected = projectRouteFailure({ code: 'SERVER', message: tls })
  assert.equal(projected.code, 'PROVIDER_FAILURE')
  assert.equal(projected.status, 500)
  assert.equal(projected.cause, 'tls-handshake')
  assert.doesNotMatch(JSON.stringify(projected), /chatgpt|handshake: EOF/)
  // A stored record keeps its cause when re-read after its text was replaced.
  assert.equal(projectRouteFailure({ code: 'PROVIDER_FAILURE', message: 'The operation failed.', cause: 'tls-handshake' }).cause, 'tls-handshake')
  assert.equal(projectRouteFailure({ code: 'PROVIDER_FAILURE', cause: 'not-a-cause' }).cause, undefined)
})

test('causes and statuses are recognised from common provider texts', () => {
  assert.equal(failureStatus('429 Too Many Requests'), 429)
  assert.equal(failureStatus('no status here'), undefined)
  assert.equal(failureCause('connect ETIMEDOUT 1.2.3.4:443'), 'connect-timeout')
  assert.equal(failureCause('rate limit exceeded'), 'rate-limit')
  assert.equal(failureCause('plain words', 503), 'server')
  assert.equal(failureCause('plain words'), undefined)
})

test('the failing step yields its redacted text; a later completed turn marks recovery', () => {
  const failed = [attempt(3, 40, tls), { type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: { message: tls } } } }]
  const open = foldFailureDetail(failed, 3, 40)
  assert.equal(open.recovered, false)
  assert.equal(open.status, 500)
  assert.equal(open.cause, 'tls-handshake')
  assert.match(open.message!, /token=\[redacted\]/)
  const later = foldFailureDetail([...failed, { type: 'turn/start', data: { turn: 4 } }, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } }], 3, 40)
  assert.equal(later.recovered, true)
  // A completed turn before the failure is not a recovery.
  assert.equal(foldFailureDetail([{ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }, ...failed], 3, 40).recovered, false)
  // Only the turn end names the error: it is used.
  assert.equal(foldFailureDetail([failed[1]!], 3, 40).cause, 'tls-handshake')
  assert.deepEqual(foldFailureDetail([], 3, 40), { recovered: false })
})

test('the request accepts only a session id and a step position', () => {
  assert.deepEqual(parseFailureDetailRequest({ sessionId: 'bcef8e3a-7c36', turn: 3, step: 40 }), { sessionId: 'bcef8e3a-7c36', turn: 3, step: 40 })
  for (const bad of [{ sessionId: '../x', turn: 1, step: 1 }, { sessionId: 'a', turn: -1, step: 1 }, { sessionId: 'a', turn: 1, step: 1, extra: 1 }]) {
    assert.throws(() => parseFailureDetailRequest(bad), /failureDetailInvalidInput/)
  }
})
