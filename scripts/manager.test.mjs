import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'
import { redact } from './redact-output.cjs'

const source = fs.readFileSync(new URL('./manager.mjs', import.meta.url), 'utf8')
const marker = 'tandem-core-01234567-89ab-4cde-8fab-0123456789ab'
const started = 'Sun Nov 15 10:20:30 2026'
const record = { pid: 123, port: 3190, instanceMarker: marker, processStartedAt: started }
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-manager-test-'))
  t.after(() => {
    assert.ok(path.isAbsolute(root) && path.basename(root).startsWith('tandem-manager-test-'))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}
function fixture(t, platform = 'linux', query = { status: 0, stdout: '', stderr: '' }) {
  const root = temporary(t)
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.writeFileSync(path.join(root, 'brand.json'), JSON.stringify({ productName: 'Test Brand', basePort: 3190 }))
  const calls = []
  const kills = []
  const output = []
  const context = {
    Buffer, crypto, fs, http, net, os, path, fileURLToPath, redact, console: { log: value => output.push(value) }, setTimeout,
    process: { platform, arch: 'x64', env: { TANDEM_HOME: root, Path: '/system/bin', TANDEM_NO_BROWSER: '1' }, kill: (...args) => kills.push(args) },
    spawnSync: (...args) => { calls.push(args); return typeof query === 'function' ? query(...args) : query },
    spawn: () => { throw Error('Unexpected process launch') },
  }
  const code = source.replace(/^import .*$/gm, '')
    .replace('fileURLToPath(import.meta.url)', JSON.stringify(path.join(root, 'scripts/manager.mjs')))
    .replace(/main\(\)\.catch[^\n]+/, 'globalThis.api = { install, childEnv, processMatches, posixProcessIdentity, start, stop, launchUrlSince, health, startTimeoutMs, logTail, windowsLaunchSpec, spawnWindowsDetached, validateWindowsValues, showLaunchUrl, publicOutput }')
  vm.runInNewContext(code, context)
  return { root, api: context.api, calls, kills, env: context.process.env, context, output }
}
function saveRecord(root, value = record) {
  fs.mkdirSync(path.join(root, 'state'), { recursive: true })
  const file = path.join(root, 'state/web.json')
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}
function posixQuery(command = marker, state = 'Ss') { return { status: 0, stdout: `${state}   ${started} ${command}\n`, stderr: '' } }

test('NO_BROWSER first start and reuse print the authenticated URL with a private-link warning', async t => {
  const { root, api, output } = fixture(t, 'linux', posixQuery())
  const url = 'http://127.0.0.1:3190/?' + new URLSearchParams({ token: crypto.randomUUID() })
  api.showLaunchUrl('服务已启动', url)
  assert.ok(output[0].includes(url))
  assert.match(output[1], /不要分享.*共享日志/u)
  saveRecord(root, { ...record, url })
  await api.start()
  assert.ok(output[2].includes(url))
  assert.match(output[3], /不要分享.*共享日志/u)
})

for (const [key, value] of [['CI', 'true'], ['GITHUB_ACTIONS', 'true'], ['TANDEM_REDACT_URL', '1']]) test(`${key} redacts launch and error-log-tail URLs`, t => {
  const { api, env, output } = fixture(t)
  env[key] = value
  const token = crypto.randomUUID()
  const url = 'http://127.0.0.1:3190/?' + new URLSearchParams({ token })
  api.showLaunchUrl('服务已启动', url)
  assert.ok(!output.join('\n').includes(token))
  assert.match(output[0], /token=<redacted>/u)
  assert.ok(!api.publicOutput(`startup failed; log tail: dsh web: ${url}`).includes(token))
})

test('portable runtime leads inherited PATH and keeps DSH_HOME', t => {
  const { root, api } = fixture(t)
  const env = api.childEnv({ DSH_HOME: '/isolated/home' })
  assert.equal(env.PATH, `${path.join(root, 'runtime/bin')}${path.delimiter}/system/bin`)
  assert.equal(env.Path, undefined)
  assert.equal(env.DSH_HOME, '/isolated/home')
})

test('Windows lifecycle PATH prefers safe Tandem shims over npm-generated cmd files', t => {
  const { root, api } = fixture(t, 'win32')
  const entries = api.childEnv().PATH.split(path.delimiter)
  assert.deepEqual(entries.slice(0, 2), [path.join(root, 'shims'), path.join(root, 'runtime')])
})

for (const platform of ['linux', 'darwin']) {
  test(`${platform} uses LC_ALL=C, ASCII title and lstart instead of Unicode paths`, t => {
    const { api, calls } = fixture(t, platform, posixQuery())
    assert.equal(api.processMatches({ ...record, entry: '/中文 space/cli.js' }), true)
    assert.equal(calls[0][0], 'ps')
    assert.equal(calls[0][2].env.LC_ALL, 'C')
    assert.deepEqual(Array.from(calls[0][1]), ['-ww', '-p', '123', '-o', 'stat=', '-o', 'lstart=', '-o', 'command='])
  })
}

for (const change of [{ processStartedAt: 'wrong' }, { instanceMarker: undefined }, { processStartedAt: undefined }]) {
  test(`mismatched/legacy POSIX identity preserves record in Start and Stop: ${JSON.stringify(change)}`, async t => {
    const { root, api, kills } = fixture(t, 'linux', posixQuery())
    const file = saveRecord(root, { ...record, ...change })
    const before = fs.readFileSync(file, 'utf8')
    await assert.rejects(api.stop(), /PID 记录已保留.*kill -TERM 123/u)
    await assert.rejects(api.start(), /PID 记录已保留/u)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(kills.length, 0)
  })
}

test('another live POSIX process is never treated as a stale record', async t => {
  const { root, api, kills } = fixture(t, 'linux', posixQuery('/escaped/Chinese/path node'))
  const file = saveRecord(root)
  await assert.rejects(api.stop(), /身份不匹配/u)
  assert.ok(fs.existsSync(file))
  assert.equal(kills.length, 0)
})

test('POSIX zombie means exited and Stop removes its stale record without signaling', async t => {
  const { root, api, kills } = fixture(t, 'linux', posixQuery('[node] <defunct>', 'Zs'))
  const file = saveRecord(root)
  assert.equal(api.processMatches(record), false)
  await api.stop()
  assert.equal(fs.existsSync(file), false)
  assert.equal(kills.length, 0)
})

test('POSIX rechecks a torn ps snapshot but never authorizes mismatched identity', t => {
  let count = 0
  const { api, calls } = fixture(t, 'linux', () => ++count === 1 ? posixQuery('[MainThread] <defunct>', 'Sl') : posixQuery('[MainThread] <defunct>', 'Z'))
  assert.equal(api.processMatches(record), false)
  assert.equal(calls.length, 2)
})

test('failed POSIX query preserves state', async t => {
  const { root, api } = fixture(t, 'darwin', { status: 2, stdout: '', stderr: 'ps denied' })
  const file = saveRecord(root)
  await assert.rejects(api.stop(), /ps denied/u)
  assert.ok(fs.existsSync(file))
})

test('Windows CIM UTF-8 query matches only the exact ASCII title argument', t => {
  const entry = 'C:\\安装 space%PATH%\\core\\apps\\cli\\lib\\bin.js'
  const { api, calls } = fixture(t, 'win32', { status: 0, stdout: `node "--title=${marker}" "${entry}" web --host 127.0.0.1 --port 3190`, stderr: '' })
  assert.equal(api.processMatches({ ...record, entry }), true)
  assert.match(calls[0][1].join(' '), /Console\]::OutputEncoding=.*::UTF8/u)
})

test('Windows title substring does not authorize Stop or discard the record', async t => {
  const { root, api, kills } = fixture(t, 'win32', { status: 0, stdout: `node --title=${marker}-other`, stderr: '' })
  const file = saveRecord(root)
  await assert.rejects(api.stop(), /身份不匹配/u)
  assert.ok(fs.existsSync(file))
  assert.equal(kills.length, 0)
})

test('failed Windows query preserves the PID file instead of reporting stopped', async t => {
  const { root, api } = fixture(t, 'win32', { status: 2, stdout: '', stderr: 'CIM unavailable' })
  const file = saveRecord(root)
  await assert.rejects(api.stop(), /CIM unavailable/u)
  assert.equal(fs.existsSync(file), true)
})

test('successful empty Windows query means absent process', t => {
  const { api } = fixture(t, 'win32')
  assert.equal(api.processMatches(record), false)
})

test('malformed PID record is retained rather than silently discarded', async t => {
  const { root, api } = fixture(t)
  const file = saveRecord(root)
  fs.writeFileSync(file, '{broken')
  await assert.rejects(api.stop(), /有效 JSON/u)
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken')
})

test('readiness offset counts UTF-8 bytes after old Chinese log entries', async t => {
  const { root, api } = fixture(t)
  fs.mkdirSync(path.join(root, 'state'))
  const log = path.join(root, 'state/web.log')
  fs.writeFileSync(log, '原有中文日志'.repeat(1000) + '\n')
  const offset = fs.statSync(log).size
  fs.appendFileSync(log, 'dsh web: http://127.0.0.1:3190/test-token\n')
  assert.equal(await api.launchUrlSince(offset, 100), 'http://127.0.0.1:3190/test-token')
})

test('readiness and homepage health abort immediately when Core exited', async t => {
  const { api } = fixture(t, 'linux', { status: 1, stdout: '', stderr: '' })
  const begin = Date.now()
  await assert.rejects(api.launchUrlSince(0, 120000, record), /提前退出/u)
  await assert.rejects(api.health('http://127.0.0.1:3190/', 120000, record), /提前退出/u)
  assert.ok(Date.now() - begin < 1000)
})

test('startup timeout defaults to 120 seconds, accepts seconds and rejects invalid budgets', async t => {
  const { api, env } = fixture(t)
  assert.equal(api.startTimeoutMs(), 120000)
  env.TANDEM_START_TIMEOUT = '0.025'
  assert.equal(api.startTimeoutMs(), 25)
  const begin = Date.now()
  await assert.rejects(api.launchUrlSince(0), /启动等待超时/u)
  assert.ok(Date.now() - begin < 1000)
  for (const value of ['0', '-1', 'NaN', '', 'Infinity']) {
    env.TANDEM_START_TIMEOUT = value
    assert.throws(api.startTimeoutMs, /TANDEM_START_TIMEOUT/u)
  }
})

test('Windows command carries percent paths via a single quoted environment expansion', t => {
  const { api } = fixture(t, 'win32')
  const entry = 'C:\\中文 space%PATH% & ! ^ (x)\\cli.js'
  const spec = api.windowsLaunchSpec(entry, ['web', '--path', 'C:\\100%\\'], { PATH: 'portable', SAFE_MARKER: '中文', TANDEM_LAUNCH_ARG_0: 'untrusted' }, marker)
  assert.match(spec.commandLine, /cmd\.exe" \/d \/v:off \/s \/c ""%TANDEM_LAUNCH_ARG_0%"/u)
  assert.match(spec.commandLine, />>"%TANDEM_LAUNCH_LOG%" 2>&1"$/u)
  assert.equal(spec.env.TANDEM_LAUNCH_ARG_2, entry)
  assert.equal(spec.env.TANDEM_LAUNCH_ARG_5, 'C:\\100%\\\\')
  assert.equal(spec.env.SAFE_MARKER, '中文')
  assert.ok(!spec.commandLine.includes(entry))
  assert.ok(!/\bcall\b/iu.test(spec.commandLine))
  // Model cmd's one-pass percent substitution: %PATH% inside a value stays literal.
  const expanded = spec.commandLine.replace(/%([^%]+)%/gu, (_, key) => spec.env[key])
  assert.ok(expanded.includes(`"${entry}"`))
  assert.throws(() => api.windowsLaunchSpec('C:\\bad"path', [], {}, marker), /双引号/u)
  assert.throws(() => api.validateWindowsValues(['bad\npath']), /换行/u)
})

test('WMI receives environment on stdin only and returns real Core PID', async t => {
  let call = 0
  const { api, calls } = fixture(t, 'win32', () => ({ status: 0, stdout: ++call === 1 ? '{"wrapperPid":789}' : '{"pid":456,"wrapperAlive":true}', stderr: '' }))
  const entry = 'C:\\中文 100%\\cli.js'
  const child = await api.spawnWindowsDetached(entry, ['web'], { SAFE_MARKER: 'private-environment-value' }, marker)
  assert.equal(child.pid, 456)
  const [exe, args, options] = calls[0]
  assert.equal(exe, 'powershell.exe')
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
  assert.match(script, /EnvironmentVariables=\$variables/u)
  assert.equal(calls.length, 2)
  const queryScript = Buffer.from(calls[1][1].at(-1), 'base64').toString('utf16le')
  assert.match(queryScript, /ParentProcessId=/u)
  assert.match(queryScript, /--title=/u)
  assert.match(script, /ShowWindow=\[uint16\]0/u)
  assert.ok(!args.join(' ').includes('private-environment-value'))
  assert.ok(!script.includes('private-environment-value'))
  const spec = JSON.parse(options.input)
  assert.equal(spec.env.SAFE_MARKER, 'private-environment-value')
  assert.equal(spec.env.TANDEM_LAUNCH_ARG_2, entry)
})

test('Windows batch entries avoid CALL double expansion and disable inherited delayed expansion', () => {
  for (const action of ['Install', 'Start', 'Stop']) {
    for (const location of ['../', './']) {
      const entry = fs.readFileSync(new URL(`${location}${action}.bat`, import.meta.url), 'utf8')
      assert.match(entry, /setlocal DisableDelayedExpansion\r\n/u)
      assert.doesNotMatch(entry, /\bcall\b/iu)
      assert.doesNotMatch(entry.replaceAll('\r\n', ''), /\n/u)
      assert.match(entry, /-File "(?:%~dp0|%ROOT%)/u)
    }
  }
})

test('Windows validates archive startup declarations before pnpm or postInstall', t => {
  const { root, api, context } = fixture(t, 'win32')
  const manifest = path.join(root, 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({ components: [{ kind: 'core', root: 'fixture-core', platformArtifacts: { 'win32-x64': { artifact: 'core.tar.gz' } } }] }))
  context.setupRuntime = () => {}
  context.artifactPath = () => 'unused.tar.gz'
  context.verifyArtifact = () => {}
  context.run = () => assert.fail('install command must not run before startup validation')
  context.unpack = (_file, stage) => {
    const unpacked = path.join(stage, 'fixture-core')
    fs.mkdirSync(unpacked)
    fs.writeFileSync(path.join(unpacked, 'tandem-install.json'), JSON.stringify({ startArgs: ['bad"argument'] }))
    return unpacked
  }
  assert.throws(() => api.install(['--manifest', manifest]), /启动路径\/参数不能包含双引号/u)
  assert.equal(fs.existsSync(path.join(root, 'core')), false)
})

test('WMI failure is explicit and cannot fall back into a Job-owned spawn', async t => {
  const { api } = fixture(t, 'win32', { status: 1, stdout: '', stderr: 'WMI unavailable' })
  await assert.rejects(api.spawnWindowsDetached('C:\\cli.js', [], {}, marker), /WMI unavailable/u)
})

for (const kind of ['query-error', 'timeout', 'cleanup-error']) {
  test(`WMI Create success then ${kind} always attempts identity-scoped cleanup`, async t => {
    let index = 0
    const responses = [
      { status: 0, stdout: '{"wrapperPid":789}', stderr: '' },
      kind === 'timeout' ? { status: 0, stdout: '{"wrapperAlive":true}', stderr: '' } : { status: 2, stdout: '', stderr: 'CIM query exploded' },
      kind === 'cleanup-error' ? { status: 2, stdout: '', stderr: 'taskkill failed: 5' } : { status: 0, stdout: '{"cleaned":true}', stderr: '' },
    ]
    const { api, calls, context } = fixture(t, 'win32', () => responses[index++])
    let clock = 0
    context.Date = class extends Date { static now() { return clock++ * 20000 } }
    const error = kind === 'cleanup-error' ? /CIM query exploded.*WMI 清理未确认.*taskkill failed: 5.*wrapper PID=789.*Core PID=未知.*title=tandem-core-/u
      : kind === 'timeout' ? /10 秒内未创建/u : /CIM query exploded/u
    await assert.rejects(api.spawnWindowsDetached('C:\\cli.js', [], {}, marker), error)
    assert.equal(calls.length, 3)
    const cleanupScript = Buffer.from(calls[2][1].at(-1), 'base64').toString('utf16le')
    assert.match(cleanupScript, /Wrapper identity differs; refusing taskkill/u)
    assert.match(cleanupScript, /taskkill\.exe \/PID \$spec\.wrapperPid \/T \/F/u)
    assert.match(cleanupScript, /\$LASTEXITCODE -ne 0/u)
    const cleanupSpec = JSON.parse(calls[2][2].input)
    assert.equal(cleanupSpec.wrapperPid, 789)
    assert.equal(cleanupSpec.instanceMarker, marker)
    assert.ok(cleanupSpec.commandLine.includes(`"--title=${marker}"`))
  })
}

for (const kind of ['exit', 'timeout']) {
  test(`real POSIX start reports ${kind} with log tail and cleans its child`, { skip: process.platform === 'win32' }, t => {
    const root = temporary(t)
    const home = path.join(root, '中文 space 100%')
    const core = path.join(home, 'core')
    fs.mkdirSync(path.join(home, 'runtime/bin'), { recursive: true })
    fs.mkdirSync(path.join(core, 'apps/cli/lib'), { recursive: true })
    fs.copyFileSync(process.execPath, path.join(home, 'runtime/bin/node'))
    fs.mkdirSync(path.join(home, 'runtime/lib/node_modules/pnpm/bin'), { recursive: true })
    fs.writeFileSync(path.join(home, 'runtime/lib/node_modules/pnpm/bin/pnpm.mjs'), '')
    fs.writeFileSync(path.join(core, 'package.json'), '{"type":"module"}')
    fs.writeFileSync(path.join(core, 'apps/cli/lib/bin.js'), 'export async function runCli() {}\n' + (kind === 'exit'
      ? "console.error('CORE_EXIT_DIAGNOSTIC'); setTimeout(() => process.exit(7), 300)\n"
      : "console.error('CORE_WAIT_DIAGNOSTIC'); setInterval(() => {}, 1000)\n"))
    const begin = Date.now()
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./manager.mjs', import.meta.url)), 'start'], {
      env: { ...process.env, TANDEM_HOME: home, TANDEM_PORT: '3198', TANDEM_PORT_MAX: '3199', TANDEM_NO_BROWSER: '1', TANDEM_START_TIMEOUT: kind === 'exit' ? '120' : '0.2', LC_ALL: 'C' },
      encoding: 'utf8', timeout: 10000,
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, kind === 'exit' ? /提前退出/u : /启动等待超时/u)
    assert.match(result.stderr, kind === 'exit' ? /CORE_EXIT_DIAGNOSTIC/u : /CORE_WAIT_DIAGNOSTIC/u)
    assert.ok(Date.now() - begin < 5000)
    assert.equal(fs.existsSync(path.join(home, 'state/web.json')), false)
  })
}
