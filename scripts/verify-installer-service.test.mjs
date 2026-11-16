import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const entry = fileURLToPath(new URL('./verify-installer-service.cjs', import.meta.url))
test('CI service snapshot retains only PID and allowed port', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-service-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const record = path.join(root, 'record.json')
  const snapshot = path.join(root, 'snapshot.json')
  fs.writeFileSync(record, JSON.stringify({ pid: process.pid, port: 3190, url: 'token-not-to-persist' }))
  const result = spawnSync(process.execPath, [entry, 'capture', record, snapshot], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')), { pid: process.pid, port: 3190 })
})

test('CI service verifier rejects ports outside the isolated test range', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-service-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const record = path.join(root, 'record.json')
  fs.writeFileSync(record, JSON.stringify({ pid: process.pid, port: 3200 }))
  const result = spawnSync(process.execPath, [entry, 'stopped', record], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /3190-3199/)
})
