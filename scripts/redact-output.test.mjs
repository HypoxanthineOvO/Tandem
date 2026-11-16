import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { redact } from './redact-output.cjs'
const script = fileURLToPath(new URL('./redact-output.cjs', import.meta.url))
const url = token => 'http://localhost/?' + new URLSearchParams({ token })
test('CI sanitizer redacts URLs in stdout, stderr and startup log tails', () => {
  const input = `dsh web: ${url('private-secret')}\nError tail: ${url('other-secret')}&safe=1\n`
  assert.equal(redact(input), 'dsh web: http://localhost/?token=<redacted>\nError tail: http://localhost/?token=<redacted>&safe=1\n')
  const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, redact(input))
})
test('CI upload includes sanitized copies only and excludes credentials', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-redact-'))
  t.after(() => { assert.ok(path.isAbsolute(root) && path.basename(root).startsWith('tandem-redact-')); fs.rmSync(root, { recursive: true, force: true }) })
  const fixture = path.join(root, 'tandem-ci-abc123'), state = path.join(fixture, 'app 中文/state'), out = path.join(root, 'tandem-ci-sanitized')
  fs.mkdirSync(state, { recursive: true })
  fs.mkdirSync(path.join(fixture, 'home'))
  fs.writeFileSync(path.join(fixture, 'home/.credentials.yaml'), 'must not be copied')
  fs.writeFileSync(path.join(state, 'web.log'), url('private-secret'))
  fs.writeFileSync(path.join(fixture, 'last-service.json'), '{"pid":123}')
  const result = spawnSync(process.execPath, [script, '--failure-logs', root, out], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(fs.readFileSync(path.join(out, 'tandem-ci-abc123/app 中文/state/web.log'), 'utf8'), /token=<redacted>/)
  assert.equal(fs.existsSync(path.join(out, 'tandem-ci-abc123', 'home', '.credentials.yaml')), false)
  assert.equal(fs.existsSync(path.join(out, 'tandem-ci-sanitized')), false)
  assert.equal(fs.readFileSync(path.join(state, 'web.log'), 'utf8'), url('private-secret'))
})
