#!/usr/bin/env node
// Linux-only, credential-free installer regression. Uses fresh disposable homes and real artifacts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'linux', 'Run this lifecycle regression on Linux')
const repo = fileURLToPath(new URL('..', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-posix-'))
const bin = path.join(root, 'system-bin')
fs.mkdirSync(bin)
const excluded = new Set(['node', 'nodejs', 'npm', 'npx', 'pnpm', 'pnpx', 'corepack'])
for (const name of fs.readdirSync('/usr/bin')) if (!excluded.has(name)) fs.symlinkSync(path.join('/usr/bin', name), path.join(bin, name))
const results = []
const owned = new Map()
let activeEnv
function redact(text) { return text.replace(/http:\/\/127\.0\.0\.1:\d+\/[^\s"']*/gu, 'http://127.0.0.1:<port>/<redacted>') }
function run(script, args, env, expected = 0) {
  const result = spawnSync('/bin/bash', [script, ...args], { cwd: repo, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 })
  if (result.status !== expected) throw Error(`${script}: expected ${expected}, got ${result.status}; ${result.error?.message || ''}\n${redact((result.stdout + result.stderr).slice(-16000))}`)
  return result
}
function loadRecord(env) { return JSON.parse(fs.readFileSync(path.join(env.TANDEM_HOME, 'state/web.json'), 'utf8')) }
function pidExists(pid) { try { process.kill(pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error } }
async function listening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.setTimeout(500)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
  })
}
async function stopped(record) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && (pidExists(record.pid) || await listening(record.port))) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(pidExists(record.pid), false, `PID ${record.pid} must disappear, not just become a zombie`)
  assert.equal(await listening(record.port), false, `Port ${record.port} must close`)
  owned.delete(record.pid)
}
function homepage(record, env) {
  const cookies = path.join(env.HOME, 'cookies')
  const result = spawnSync('curl', ['--silent', '--show-error', '--max-time', '10', '-L', '-c', cookies, '-b', cookies, '-o', '/dev/null', '-w', '%{http_code}', record.url], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '200')
}
try {
  for (const locale of ['unset', 'C']) {
    const home = path.join(root, locale, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      HOME: home, PATH: bin, TMPDIR: root,
      npm_config_cache: path.join(root, 'npm-cache'),
      TANDEM_HOME: path.join(root, locale, '安装 中文 space 100% & (!)'),
      TANDEM_ARTIFACTS: path.join(repo, 'artifacts'),
      TANDEM_PORT: '3190', TANDEM_PORT_MAX: '3199', TANDEM_NO_BROWSER: '1',
      ...(locale === 'C' ? { LC_ALL: 'C' } : {}),
    }
    activeEnv = env
    const check = spawnSync('/bin/bash', ['-c', 'test -z "$(command -v node)" && test -z "$(command -v pnpm)" && test -z "${LANG-}${LC_CTYPE-}"'], { env })
    assert.equal(check.status, 0)
    const begin = Date.now()
    run('./install.sh', [], env)
    const installMs = Date.now() - begin
    fs.mkdirSync(path.join(env.TANDEM_HOME, 'state'), { recursive: true })
    fs.writeFileSync(path.join(env.TANDEM_HOME, 'state/web.log'), '预置中文日志'.repeat(10000) + '\n')
    run('./start.sh', [], env)
    const first = loadRecord(env)
    owned.set(first.pid, first.port)
    assert.match(first.instanceMarker, /^tandem-core-[a-f0-9-]{36}$/u)
    assert.ok(first.processStartedAt)
    homepage(first, env)
    run('./start.sh', [], env)
    assert.equal(loadRecord(env).pid, first.pid)
    const pidFile = path.join(env.TANDEM_HOME, 'state/web.json')
    const original = fs.readFileSync(pidFile, 'utf8')
    const corrupt = JSON.stringify({ ...first, processStartedAt: 'deliberately wrong' })
    fs.writeFileSync(pidFile, corrupt)
    for (const script of ['./stop.sh', './start.sh']) {
      const negative = run(script, [], env, 1)
      assert.match(negative.stderr, /PID 记录已保留/u)
      assert.equal(fs.readFileSync(pidFile, 'utf8'), corrupt)
      assert.equal(pidExists(first.pid), true)
      homepage(first, env)
    }
    fs.writeFileSync(pidFile, original)
    run('./stop.sh', [], env)
    await stopped(first)
    assert.equal(fs.existsSync(pidFile), false)
    run('./start.sh', [], env)
    const second = loadRecord(env)
    owned.set(second.pid, second.port)
    homepage(second, env)
    run('./stop.sh', [], env)
    await stopped(second)
    assert.equal(fs.existsSync(pidFile), false)
    results.push({ locale, installMs, firstPid: first.pid, secondPid: second.pid, port: first.port, homepage: 200, reuse: true, corruptStart: 1, corruptStop: 1, recordPreserved: true, bothPidsGone: true, portClosed: true })
    console.log(JSON.stringify(results.at(-1)))
  }
} finally {
  if (owned.size && activeEnv) {
    try { run('./stop.sh', [], activeEnv) } catch (error) { console.error(redact(error.message)) }
  }
  // Only our explicitly captured PIDs, never broad process matching.
  for (const pid of owned.keys()) if (pidExists(pid)) process.kill(pid, 'SIGTERM')
  for (const [pid, port] of owned) await stopped({ pid, port })
  const resolved = fs.realpathSync(root)
  assert.equal(resolved, root)
  assert.ok(path.isAbsolute(resolved) && path.basename(resolved).startsWith('tandem-posix-'))
  fs.rmSync(resolved, { recursive: true, force: true })
  console.log(`CLEANED ${resolved}`)
}
