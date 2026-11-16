#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { redact } from './redact-output.cjs'
import { writeWindowsPnpmShims } from './runtime-shims.mjs'

const managerDir = path.dirname(fileURLToPath(import.meta.url))
const repo = path.basename(managerDir) === 'scripts' || path.basename(managerDir) === 'tools' ? path.resolve(managerDir, '..') : managerDir
const brand = JSON.parse(fs.readFileSync(path.join(repo, 'brand.json'), 'utf8'))
const manifestFile = path.join(repo, 'manifest.lock.json')
const cliCarrier = path.join(repo, 'scripts/core-cli.mjs')
const installDir = process.env.TANDEM_HOME || defaultHome()
let coreDir = path.join(installDir, 'core')
let dshHome = path.join(installDir, 'home')
const runtimeDir = path.join(installDir, 'runtime')
const nodeExe = path.join(runtimeDir, process.platform === 'win32' ? 'node.exe' : 'bin/node')
const pnpmExe = path.join(runtimeDir, process.platform === 'win32' ? 'pnpm.cmd' : 'bin/pnpm')
const stateDir = path.join(installDir, 'state')
const pidFile = path.join(stateDir, 'web.json')
const logFile = path.join(stateDir, 'web.log')
let webEntry = path.join(coreDir, 'apps/cli/lib/bin.js')
let declaredStartArgs = null

function defaultHome() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), brand.productName)
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support', brand.productName)
  return path.join(os.homedir(), '.local/share', brand.productName.toLowerCase())
}
function fail(message) { throw new Error(message) }
function publicOutput(message) { return process.env.TANDEM_REDACT_URL === '1' || process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true' ? redact(message) : message }
function say(message) { console.log(`[${brand.productName}] ${publicOutput(message)}`) }
function argValue(args, name, fallback) { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
function has(args, name) { return args.includes(name) }
function expandHome(value) { return value === '~' ? os.homedir() : value.startsWith(`~${path.sep}`) ? path.join(os.homedir(), value.slice(2)) : value }
function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  const pathKeys = Object.keys(env).filter(key => key.toLowerCase() === 'path')
  const inheritedPath = pathKeys.map(key => env[key]).filter(Boolean).join(path.delimiter)
  for (const key of pathKeys) delete env[key]
  env.PATH = [...(process.platform === 'win32' ? [path.join(installDir, 'shims'), runtimeDir] : [path.join(runtimeDir, 'bin')]), inheritedPath].filter(Boolean).join(path.delimiter)
  return env
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options, env: childEnv(options.env) })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`${command} 退出码 ${result.status}`)
}
function platformKey() {
  const osName = process.platform === 'win32' ? 'win32' : process.platform
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  return `${osName}-${arch}`
}
function fetch(url, target) {
  if (!url.startsWith('https://')) fail(`仅允许 HTTPS 下载: ${url}`)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (process.platform === 'win32') {
    const script = `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile '${target.replaceAll("'", "''")}'`
    run('powershell.exe', ['-NoProfile', '-Command', script])
  } else run('curl', ['--fail', '--location', '--proto', '=https', '--proto-redir', '=https', '--retry', '3', '--connect-timeout', '30', '--output', target, url])
}
function nodeArchive() {
  const key = platformKey()
  const names = { 'linux-x64': `node-v${brand.nodeVersion}-linux-x64.tar.xz`, 'linux-arm64': `node-v${brand.nodeVersion}-linux-arm64.tar.xz`, 'darwin-x64': `node-v${brand.nodeVersion}-darwin-x64.tar.gz`, 'darwin-arm64': `node-v${brand.nodeVersion}-darwin-arm64.tar.gz`, 'win32-x64': `node-v${brand.nodeVersion}-win-x64.zip` }
  if (!names[key]) fail(`Node ${brand.nodeVersion} 暂不支持平台 ${key}`)
  return names[key]
}
function setupRuntime() {
  fs.mkdirSync(runtimeDir, { recursive: true })
  if (!fs.existsSync(nodeExe)) {
    const archive = nodeArchive()
    const base = `https://nodejs.org/dist/v${brand.nodeVersion}`
    const archivePath = path.join(installDir, 'downloads', archive)
    const sumsPath = path.join(installDir, 'downloads', 'SHASUMS256.txt')
    if (!fs.existsSync(archivePath)) fetch(`${base}/${archive}`, archivePath)
    fetch(`${base}/SHASUMS256.txt`, sumsPath)
    const line = fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).find(row => row.trim().endsWith(archive))
    if (!line) fail(`SHASUMS256.txt 缺少 ${archive}`)
    const expected = line.trim().split(/\s+/)[0].toLowerCase()
    const actual = sha256(archivePath)
    if (actual !== expected) fail(`Node 归档 SHA256 不匹配: expected ${expected}, got ${actual}`)
    const stage = fs.mkdtempSync(path.join(installDir, '.staging-node-'))
    if (archive.endsWith('.zip')) {
      if (process.platform === 'win32') run('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${stage.replaceAll("'", "''")}'`])
      else run('unzip', ['-q', archivePath, '-d', stage])
    } else run('tar', ['-xf', archivePath, '-C', stage])
    const extracted = path.join(stage, archive.replace(/\.(tar\.xz|tar\.gz|zip)$/, ''))
    if (!fs.existsSync(extracted)) fail('Node 归档目录结构异常')
    fs.cpSync(extracted, runtimeDir, { recursive: true })
    fs.rmSync(stage, { recursive: true, force: true })
  }
  if (!fs.existsSync(pnpmExe)) {
    const npm = path.join(runtimeDir, process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : 'lib/node_modules/npm/bin/npm-cli.js')
    run(nodeExe, [npm, 'install', '--global', `pnpm@${brand.pnpmVersion}`, '--prefix', runtimeDir])
  }
  if (process.platform === 'win32') writeWindowsPnpmShims(installDir)
}
function coreArtifact(core, key) {
  const mapping = core.platformArtifacts?.[key]
  if (mapping) return { ...core, ...mapping, platform: key }
  if (key === 'linux-x64') return { ...core, artifact: 'tandem-core-0.1.0-linux-x64.tar.gz', platform: key, legacyArtifact: core.artifact }
  fail(`manifest 尚未提供 ${key} Core 包。只支持对应平台 fork Core，不会使用官方桌面端或其他平台包。`)
}
function artifactPath(component, args) {
  const local = argValue(args, '--local-artifacts', process.env.TANDEM_ARTIFACTS)
  const artifactNames = [component.artifact, component.legacyArtifact].filter(Boolean)
  const candidates = []
  if (local) for (const name of artifactNames) candidates.push(path.join(path.resolve(expandHome(local)), name))
  for (const name of artifactNames) {
    candidates.push(path.join(repo, 'artifacts', name))
    const shortName = component.package.split('/').at(-1)
    candidates.push(path.join(repo, 'packages', shortName, 'artifacts', name))
  }
  const found = candidates.find(candidate => fs.existsSync(candidate))
  if (found) return found
  if (local) fail(`本地产物不存在: ${component.artifact}（已检查指定目录和平铺 monorepo package artifacts）`)
  const target = path.join(installDir, 'downloads', component.artifact)
  if (!fs.existsSync(target) || sha256(target) !== component.sha256) {
    const downloadUrl = component.legacyArtifact ? (component.legacyUrl || component.url.replace(component.artifact, component.legacyArtifact)) : component.url
    fetch(downloadUrl, target)
  }
  return target
}
function tarList(file) {
  const result = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-tzf', file], { env: childEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) fail(`无法读取归档: ${result.error?.message || result.stderr || `tar 退出码 ${result.status}`}`)
  const names = result.stdout.split(/\r?\n/).filter(Boolean)
  if (names.some(name => path.posix.isAbsolute(name) || name.split('/').includes('..'))) fail('归档包含越界路径')
  return names
}
function unpack(file, destination, expectedRoot) {
  const entries = tarList(file)
  if (!entries.length || entries.some(name => name.replace(/\/$/, '').split('/')[0] !== expectedRoot)) fail('归档顶层目录不符合清单')
  fs.mkdirSync(destination, { recursive: true })
  run(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xzf', file, '-C', destination])
  return path.join(destination, expectedRoot)
}
function archivePackageJson(file) {
  const entries = tarList(file)
  const entry = entries.filter(name => name.replace(/\/$/, '').endsWith('/package.json')).sort((a, b) => a.split('/').length - b.split('/').length)[0]
  if (!entry) fail('插件归档缺少 package.json')
  const result = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xOzf', file, entry], { env: childEnv(), encoding: 'utf8' })
  if (result.status !== 0) fail(`无法读取插件身份: ${result.stderr}`)
  return JSON.parse(result.stdout)
}
function verifyArtifact(component, file) {
  const digest = sha256(file)
  if (digest.toLowerCase() !== component.sha256.toLowerCase()) fail(`${component.name}: SHA256 不匹配，期望 ${component.sha256}，实际 ${digest}`)
  if (component.kind !== 'core') {
    const pkg = archivePackageJson(file)
    if (pkg.name !== component.package || String(pkg.version) !== String(component.version)) fail(`${component.name}: 包内身份和 manifest 不一致`)
  } else tarList(file)
  say(`SHA256 通过: ${component.name}`)
}
function copyIfExists(source, destination) {
  fs.rmSync(destination, { recursive: true, force: true })
  if (fs.existsSync(source)) fs.cpSync(source, destination, { recursive: true, dereference: false })
}
function install(args) {
  coreDir = path.resolve(expandHome(argValue(args, '--prefix', coreDir)))
  dshHome = path.resolve(expandHome(argValue(args, '--dsh-home', dshHome)))
  if (coreDir === dshHome || coreDir.startsWith(`${dshHome}${path.sep}`) || dshHome.startsWith(`${coreDir}${path.sep}`)) fail('--prefix 与 --dsh-home 必须是互不包含的目录')
  if (process.platform === 'win32') validateWindowsValues([installDir, coreDir, dshHome, nodeExe, logFile])
  const manifestPath = argValue(args, '--manifest', manifestFile)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const key = platformKey()
  const originalCore = manifest.components.find(component => component.kind === 'core')
  if (!originalCore) fail('manifest 缺少 kind=core')
  const core = coreArtifact(originalCore, key)
  if (process.platform === 'win32') {
    validateWindowsValues([core.entrypoint || 'apps/cli/lib/bin.js', ...(core.startArgs || [])])
  }
  setupRuntime()
  const components = [core, ...manifest.components.filter(component => component.kind !== 'core')]
  const files = components.map(component => { const file = artifactPath(component, args); verifyArtifact(component, file); return [component, file] })
  const replace = has(args, '--replace')
  if (fs.existsSync(coreDir) && !replace) fail(`Core 已存在: ${coreDir}（覆盖需 --replace）`)
  const profileDir = path.join(dshHome, 'profiles/web')
  if (fs.existsSync(profileDir) && !replace) {
    const pj = path.join(profileDir, 'package.json')
    if (fs.existsSync(pj)) {
      const current = JSON.parse(fs.readFileSync(pj, 'utf8')).dependencies || {}
      const collision = components.slice(1).filter(component => current[component.package])
      if (collision.length) fail(`插件已安装（覆盖需 --replace）: ${collision.map(component => component.package).join(', ')}`)
    }
  }
  fs.mkdirSync(installDir, { recursive: true })
  const coreParent = path.dirname(coreDir)
  fs.mkdirSync(coreParent, { recursive: true })
  const backup = fs.mkdtempSync(path.join(coreParent, '.transaction-'))
  const stage = fs.mkdtempSync(path.join(coreParent, '.staging-core-'))
  const coreBackup = path.join(backup, 'core')
  const profileBackup = path.join(backup, 'profile')
  const oldCore = fs.existsSync(coreDir)
  const oldProfile = fs.existsSync(profileDir)
  if (oldCore) fs.cpSync(coreDir, coreBackup, { recursive: true })
  if (oldProfile) fs.cpSync(profileDir, profileBackup, { recursive: true })
  try {
    const unpacked = unpack(files[0][1], stage, core.root)
    fs.rmSync(coreDir, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(coreDir), { recursive: true })
    fs.renameSync(unpacked, coreDir)
    fs.mkdirSync(dshHome, { recursive: true })
    const installSpecPath = path.join(coreDir, 'tandem-install.json')
    const installSpec = fs.existsSync(installSpecPath) ? JSON.parse(fs.readFileSync(installSpecPath, 'utf8')) : null
    const entrypoint = installSpec?.entrypoint || core.entrypoint || 'apps/cli/lib/bin.js'
    webEntry = path.join(coreDir, entrypoint)
    const startArgs = installSpec?.startArgs || core.startArgs || ['web', '--host', '127.0.0.1', '--port', '${PORT}', '--no-open']
    if (process.platform === 'win32') validateWindowsValues([webEntry, ...startArgs])
    const env = childEnv({ DSH_HOME: dshHome })
    const pnpmCandidates = [
      path.join(runtimeDir, 'lib/node_modules/pnpm/bin/pnpm.mjs'),
      path.join(runtimeDir, 'lib/node_modules/pnpm/bin/pnpm.cjs'),
      path.join(runtimeDir, 'node_modules/pnpm/bin/pnpm.mjs'),
      path.join(runtimeDir, 'node_modules/pnpm/bin/pnpm.cjs'),
    ]
    const pnpmEntry = pnpmCandidates.find(candidate => fs.existsSync(candidate))
    if (!pnpmEntry) fail('便携 pnpm JS 入口不存在')
    const declaredInstall = installSpec?.installArgs || core.install?.[0] || ['install', '--filter', '@deepseek-ai/dsh...', '--frozen-lockfile', '--ignore-scripts']
    const installArgs = [...declaredInstall]
    if (installArgs[0] === 'pnpm') installArgs.shift()
    run(nodeExe, [pnpmEntry, ...installArgs], { cwd: coreDir, env })
    const postInstall = installSpec?.postInstall || core.postInstall || [{ command: 'node', args: ['packages/subprocess/subprocess-local/scripts/ensure-spawn-helper.mjs'] }]
    for (const post of postInstall) {
      if (post.command === 'node') run(nodeExe, post.args, { cwd: coreDir, env })
      else fail(`不支持 Core postInstall 命令: ${post.command}`)
    }
    const cli = webEntry
    const cache = path.join(dshHome, `cache/${brand.productName.toLowerCase()}/artifacts`)
    for (const [component, source] of files.slice(1)) {
      const cached = path.join(cache, component.sha256.toLowerCase(), component.artifact)
      fs.mkdirSync(path.dirname(cached), { recursive: true })
      fs.copyFileSync(source, cached)
      run(nodeExe, [cliCarrier, cli, 'plugin', '--profile', 'web', 'add', '--save-exact', cached], { cwd: coreDir, env })
    }
    const dump = spawnSync(nodeExe, [cliCarrier, cli, '--profile', 'web', '--dump-config'], { cwd: coreDir, env, encoding: 'utf8' })
    if (dump.status !== 0) fail(`插件加载验收失败: ${dump.stderr}`)
    for (const component of components.slice(1)) if (!(dump.stdout + dump.stderr).includes(component.package)) fail(`插件未加载: ${component.package}`)
    fs.writeFileSync(path.join(installDir, 'installed.json'), JSON.stringify({ platform: key, coreVersion: core.version, coreDir, dshHome, entrypoint, startArgs, installedAt: new Date().toISOString() }, null, 2))
    say(`安装完成。Core 与插件已安装；DSH_HOME=${dshHome}`)
  } catch (error) {
    copyIfExists(coreBackup, coreDir)
    copyIfExists(profileBackup, profileDir)
    if (!oldCore) fs.rmSync(coreDir, { recursive: true, force: true })
    if (!oldProfile) fs.rmSync(profileDir, { recursive: true, force: true })
    fail(`安装失败，Core/profile 已恢复。事务备份保留于 ${backup}。${error.message}`)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
  fs.rmSync(backup, { recursive: true, force: true })
}
function posixProcessIdentity(pid) {
  const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'lstart=', '-o', 'command='], {
    env: childEnv({ LC_ALL: 'C' }), encoding: 'utf8',
  })
  if (result.status === 1 && !result.stdout?.trim() && !result.stderr?.trim()) return null
  if (result.error || result.status !== 0) fail(`无法核验 PID ${pid}，保留 PID 文件：${result.error?.message || result.stderr || `退出码 ${result.status}`}`)
  const match = /^\s*(\S+)\s+(.{24})\s+(.+?)\s*$/u.exec(result.stdout)
  if (!match) fail(`无法解析 PID ${pid} 的 POSIX 启动时间与 ASCII 进程标记，保留 PID 文件`)
  if (match[1].startsWith('Z')) return null
  return { started: match[2], command: match[3] }
}
function validMarker(marker) { return typeof marker === 'string' && /^tandem-core-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(marker) }
function identityMismatch(record) {
  const hint = process.platform === 'win32'
    ? `请用 Get-CimInstance Win32_Process -Filter 'ProcessId=${record.pid}' 人工核对，确认属于 Tandem 后执行 Stop-Process -Id ${record.pid}`
    : `请运行 ps -p ${record.pid} -o lstart= -o command= 人工核对，确认属于 Tandem 后执行 kill -TERM ${record.pid}`
  fail(`PID ${record.pid} 仍存在但身份不匹配（或旧记录缺少实例标记/启动时间）；PID 记录已保留。${hint}`)
}
function processMatches(record) {
  if (process.platform !== 'win32') {
    let identity = posixProcessIdentity(record.pid)
    if (!identity) return false
    const matches = value => validMarker(record.instanceMarker) && record.processStartedAt && value.command === record.instanceMarker && value.started === record.processStartedAt
    if (!matches(identity)) {
      // ps reads stat and command separately; an exiting process may lose its command
      // after stat was read but before ps observes Z. Re-query, never authorize a mismatch.
      identity = posixProcessIdentity(record.pid)
      if (!identity) return false
      if (!matches(identity)) identityMismatch(record)
    }
    return true
  }
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; try { $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${record.pid}'; if ($null -ne $p) { if ($null -eq $p.CommandLine) { throw 'CommandLine unavailable' }; $p.CommandLine } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 2 }`], { env: childEnv(), encoding: 'utf8', windowsHide: true })
  if (result.error || result.status !== 0) fail(`无法核验 PID ${record.pid}，保留 PID 文件：${result.error?.message || result.stderr || `退出码 ${result.status}`}`)
  if (!result.stdout.trim()) return false
  if (!validMarker(record.instanceMarker) || !new RegExp(`(?:^|[\\s"])--title=${record.instanceMarker}(?=$|[\\s"])`, 'u').test(result.stdout)) identityMismatch(record)
  return true
}
function readRecord() {
  let text
  try { text = fs.readFileSync(pidFile, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    fail(`无法读取 PID 文件，保留记录：${error.message}`)
  }
  let record
  try { record = JSON.parse(text) } catch { fail('PID 文件不是有效 JSON，保留记录，请人工核对') }
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) fail('PID 文件缺少有效的正整数 PID，保留记录，请人工核对')
  return record
}
function alive(record) {
  if (!record || !processMatches(record)) return false
  try { process.kill(record.pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    fail(`无法查询 PID ${record.pid}，保留 PID 文件：${error.message}`)
  }
}
async function availablePort(port) {
  const lastPort = Number(process.env.TANDEM_PORT_MAX || Math.min(port + 99, 65535))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(lastPort) || lastPort < port || lastPort > 65535) fail('端口范围无效')
  for (let candidate = port; candidate <= lastPort; candidate++) {
    const free = await new Promise(resolve => {
      const server = net.createServer()
      server.once('error', () => resolve(false))
      server.listen(candidate, '127.0.0.1', () => server.close(() => resolve(true)))
    })
    if (free) return candidate
  }
  fail(`端口 ${port}-${lastPort} 均不可用`)
}
function openBrowser(url) {
  if (process.env.TANDEM_NO_BROWSER === '1') return
  const [command, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  const child = spawn(command, args, { env: childEnv(), detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
}
function startTimeoutMs() {
  const seconds = Number(process.env.TANDEM_START_TIMEOUT ?? 120)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > Number.MAX_SAFE_INTEGER) fail('TANDEM_START_TIMEOUT 必须是正数，单位为秒（默认 120）')
  return seconds * 1000
}
function logTail(offset = 0) {
  try { return fs.readFileSync(logFile).subarray(offset).toString('utf8').trim().split(/\r?\n/u).slice(-20).join('\n') || '(本次启动无日志)' }
  catch { return '(无法读取日志)' }
}
function ensureRunning(record) { if (record && !alive(record)) fail('Core 在就绪前提前退出') }
async function launchUrlSince(offset, timeoutMs = startTimeoutMs(), record) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    ensureRunning(record)
    let text = ''
    try { text = fs.readFileSync(logFile).subarray(offset).toString('utf8') } catch {}
    const match = /dsh web: (http:\/\/[^\s]+)/u.exec(text)
    if (match?.[1]) return match[1]
    if (Date.now() >= deadline) fail('Core 未输出 Web 就绪 URL（启动等待超时）')
    await new Promise(resolve => setTimeout(resolve, Math.min(150, Math.max(1, deadline - Date.now()))))
  }
}
function requestStatus(url, cookie) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = http.get({ host: '127.0.0.1', port: Number(target.port), path: `${target.pathname}${target.search}`, headers: cookie ? { Cookie: cookie } : {}, timeout: 2000 }, response => {
      response.resume()
      resolve({ status: response.statusCode || 0, cookie: response.headers['set-cookie']?.[0]?.split(';', 1)[0] })
    })
    request.on('error', reject)
    request.on('timeout', () => request.destroy(new Error('健康检查请求超时')))
  })
}
async function health(url, timeoutMs = 30000, record) {
  const deadline = Date.now() + timeoutMs
  let cookie
  while (Date.now() < deadline) {
    ensureRunning(record)
    try {
      const exchange = await requestStatus(url)
      if (exchange.status === 303 && exchange.cookie) {
        cookie = exchange.cookie
        const home = await requestStatus(new URL(url).origin + '/', cookie)
        if (home.status === 200) return cookie
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  throw new Error('Web 首页健康检查超时')
}
function validateWindowsValues(values) {
  if (values.some(value => /["\r\n\0]/u.test(value))) fail('Windows 启动路径/参数不能包含双引号、换行或 NUL；请更换安装目录/启动参数（百分号 % 可用）')
}
function windowsLaunchSpec(entry, args, env, instanceMarker) {
  // cmd performs one percent expansion only: values containing %NAME% are not re-expanded.
  // No CALL or delayed expansion; metacharacters remain inside quoted variable references.
  const shell = process.env.ComSpec || path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  if (!validMarker(instanceMarker)) fail('Windows 启动缺少有效 ASCII 实例标记')
  const values = [nodeExe, `--title=${instanceMarker}`, entry, ...args]
  validateWindowsValues([shell, coreDir, dshHome, logFile, ...values])
  const launchEnv = { ...env }
  for (const key of Object.keys(launchEnv)) if (key.toUpperCase().startsWith('TANDEM_LAUNCH_')) delete launchEnv[key]
  const refs = values.map((value, index) => {
    if (index === 1) return `"${value}"` // ASCII-only title also identifies the WMI wrapper for failure cleanup.
    const key = `TANDEM_LAUNCH_ARG_${index}`
    // CommandLineToArgvW treats backslashes before the closing quote specially.
    launchEnv[key] = value.replace(/(\\+)$/u, '$1$1')
    return `"%${key}%"`
  })
  launchEnv.TANDEM_LAUNCH_LOG = logFile
  return { commandLine: `"${shell}" /d /v:off /s /c "${refs.join(' ')} >>"%TANDEM_LAUNCH_LOG%" 2>&1"`, cwd: coreDir, instanceMarker, env: launchEnv }
}
function windowsScript(script, spec, env) {
  const prelude = `
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$spec=[Console]::In.ReadToEnd() | ConvertFrom-Json
`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prelude + script, 'utf16le').toString('base64')], {
    env, input: JSON.stringify(spec), encoding: 'utf8', windowsHide: true,
  })
  if (result.error || result.status !== 0) fail(result.error?.message || result.stderr || `PowerShell 退出码 ${result.status}`)
  return JSON.parse(result.stdout.trim())
}
function cleanupWindowsLaunch(spec, wrapperPid, corePid, env) {
  return windowsScript(`
$titlePattern='(?:^|[\\s"])--title='+[regex]::Escape([string]$spec.instanceMarker)+'(?=$|[\\s"])'
function OwnedChildren {
  @(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$spec.wrapperPid) | Where-Object {$_.Name -eq 'node.exe' -and $_.CommandLine -match $titlePattern})
}
$wrapper=Get-CimInstance Win32_Process -Filter ('ProcessId='+$spec.wrapperPid)
$children=OwnedChildren
if($null -ne $wrapper) {
  if($wrapper.CommandLine -cne [string]$spec.commandLine -or $wrapper.CommandLine -notmatch $titlePattern){throw 'Wrapper identity differs; refusing taskkill'}
  & taskkill.exe /PID $spec.wrapperPid /T /F | Out-Null
  if($LASTEXITCODE -ne 0){throw ('Wrapper taskkill failed: '+$LASTEXITCODE)}
} else {
  foreach($child in $children) {
    & taskkill.exe /PID $child.ProcessId /T /F | Out-Null
    if($LASTEXITCODE -ne 0){throw ('Core taskkill failed: '+$LASTEXITCODE)}
  }
}
$deadline=[DateTime]::UtcNow.AddSeconds(3)
do {
  $remaining=Get-CimInstance Win32_Process -Filter ('ProcessId='+$spec.wrapperPid)
  if($null -ne $remaining -and $remaining.CommandLine -cne [string]$spec.commandLine){throw 'Wrapper PID changed during cleanup'}
  $children=OwnedChildren
  if($null -eq $remaining -and $children.Count -eq 0){@{cleaned=$true} | ConvertTo-Json -Compress; exit 0}
  Start-Sleep -Milliseconds 100
} while([DateTime]::UtcNow -lt $deadline)
throw 'WMI wrapper/Core exit could not be confirmed'
`, { commandLine: spec.commandLine, wrapperPid, corePid, instanceMarker: spec.instanceMarker }, env)
}
async function spawnWindowsDetached(entry, args, env, instanceMarker) {
  // WMI creates the wrapper outside Windows OpenSSH/command-tool KILL_ON_JOB_CLOSE jobs.
  const spec = windowsLaunchSpec(entry, args, env, instanceMarker)
  const created = windowsScript(`
$variables=[string[]]@($spec.env.PSObject.Properties | ForEach-Object {$_.Name+'='+[string]$_.Value})
$startup=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0;CreateFlags=[uint32]16;EnvironmentVariables=$variables}
$result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=[string]$spec.commandLine;CurrentDirectory=[string]$spec.cwd;ProcessStartupInformation=$startup}
if($result.ReturnValue -ne 0){throw ('Win32_Process.Create failed: '+$result.ReturnValue)}
@{wrapperPid=[int]$result.ProcessId} | ConvertTo-Json -Compress
`, spec, env)
  const wrapperPid = created.wrapperPid
  if (!Number.isInteger(wrapperPid) || wrapperPid <= 0) fail('Windows WMI 未返回 wrapper PID')
  let delivered = false
  let corePid
  let failure
  try {
    const deadline = Date.now() + 10000
    do {
      const queried = windowsScript(`
$titlePattern='(?:^|[\\s"])--title='+[regex]::Escape([string]$spec.instanceMarker)+'(?=$|[\\s"])'
$child=Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$spec.wrapperPid) | Where-Object {$_.Name -eq 'node.exe' -and $_.CommandLine -match $titlePattern} | Select-Object -First 1
$wrapper=Get-CimInstance Win32_Process -Filter ('ProcessId='+$spec.wrapperPid)
if($child){@{pid=[int]$child.ProcessId;wrapperAlive=($null -ne $wrapper)} | ConvertTo-Json -Compress}
else {@{wrapperAlive=($null -ne $wrapper)} | ConvertTo-Json -Compress}
`, { wrapperPid, instanceMarker }, env)
      if (Number.isInteger(queried.pid) && queried.pid > 0) {
        corePid = queried.pid
        delivered = true
        return { pid: corePid, unref() {} }
      }
      if (!queried.wrapperAlive) fail('WMI wrapper 在发现 Core Node 前退出')
      await new Promise(resolve => setTimeout(resolve, 100))
    } while (Date.now() < deadline)
    fail('WMI wrapper 在 10 秒内未创建预期 Core Node')
  } catch (error) {
    failure = error
    throw error
  } finally {
    if (!delivered) {
      try {
        const cleanup = cleanupWindowsLaunch(spec, wrapperPid, corePid, env)
        if (cleanup.cleaned !== true) fail('WMI cleanup 未确认退出')
      } catch (error) {
        fail(`${failure?.message || 'WMI 启动失败'}；WMI 清理未确认：${error.message}；wrapper PID=${wrapperPid}，Core PID=${corePid || '未知'}，实例 title=${instanceMarker}。请用 Get-CimInstance Win32_Process 人工核对这些 PID/title 后清理，禁止直接重试安装或忽略残留进程`)
      }
    }
  }
}
async function capturePosixIdentity(child, instanceMarker) {
  // Node sets its title shortly after spawn; do not mistake that short interval for PID reuse.
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) fail('Core 在记录进程身份前提前退出')
    const identity = posixProcessIdentity(child.pid)
    if (!identity) fail('Core 在记录进程身份前提前退出')
    if (identity.command === instanceMarker) return identity.started
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  fail('Core 未设置 ASCII 实例标记')
}
function showLaunchUrl(status, url) {
  say(`${status}: ${url}`)
  say('此链接包含本机认证信息，请私下打开，不要分享或贴到共享日志。')
}
async function start() {
  const timeoutMs = startTimeoutMs()
  const installedPath = path.join(installDir, 'installed.json')
  if (fs.existsSync(installedPath)) {
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'))
    coreDir = installed.coreDir || coreDir
    dshHome = installed.dshHome || dshHome
    webEntry = path.join(coreDir, installed.entrypoint || 'apps/cli/lib/bin.js')
    declaredStartArgs = installed.startArgs || null
  }
  const current = readRecord()
  if (alive(current)) { showLaunchUrl('服务已运行', current.url); openBrowser(current.url); return }
  if (!fs.existsSync(nodeExe) || !fs.existsSync(webEntry)) fail(`未安装 ${brand.productName}，请先运行 Install`)
  const port = await availablePort(Number(process.env.TANDEM_PORT || brand.basePort))
  const startArgs = (declaredStartArgs || ['web', '--host', '127.0.0.1', '--port', '${PORT}', '--no-open'])
    .map(value => value === '${PORT}' ? String(port) : value)
  if (!startArgs.includes('--host') || !startArgs.includes('127.0.0.1') || !startArgs.includes('--port') || !startArgs.includes(String(port))) {
    fail('Core 启动声明必须绑定 127.0.0.1 并包含动态端口')
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(stateDir, 0o700) } catch {}
  const logOffset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0
  const log = fs.openSync(logFile, 'a', 0o600)
  try { fs.chmodSync(logFile, 0o600) } catch {}
  const env = childEnv({ DSH_HOME: dshHome })
  delete env.DSH_TELEMETRY_DISABLED
  const instanceMarker = `tandem-core-${crypto.randomUUID()}`
  let child
  let spawnError
  if (process.platform === 'win32') {
    // Close our handle before cmd reopens the file (Windows sharing modes).
    fs.closeSync(log)
    try { child = await spawnWindowsDetached(cliCarrier, [webEntry, ...startArgs], env, instanceMarker) }
    catch (error) { fail(`${error.message}；日志尾部：\n${logTail(logOffset)}`) }
  } else {
    try {
      child = spawn(nodeExe, [`--title=${instanceMarker}`, cliCarrier, webEntry, ...startArgs], {
        cwd: coreDir, env, detached: true, stdio: ['ignore', log, log], windowsHide: true,
      })
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', error => { spawnError = error; reject(error) }) })
    } finally { fs.closeSync(log) }
  }
  child.unref()
  const record = { pid: child.pid, port, url: `http://127.0.0.1:${port}/`, entry: webEntry, instanceMarker, startedAt: new Date().toISOString() }
  try {
    if (process.platform !== 'win32') record.processStartedAt = await capturePosixIdentity(child, instanceMarker)
  } catch (error) {
    // This is our direct child, not a PID loaded from disk.
    child.kill('SIGTERM')
    fail(`${error.message}；日志尾部：\n${logTail(logOffset)}`)
  }
  fs.writeFileSync(pidFile, JSON.stringify(record, null, 2), { mode: 0o600 })
  const deadline = Date.now() + timeoutMs
  try {
    if (spawnError) throw spawnError
    record.url = await launchUrlSince(logOffset, Math.max(1, deadline - Date.now()), record)
    await health(record.url, Math.max(1, deadline - Date.now()), record)
  } catch (error) {
    const tail = logTail(logOffset)
    try { await stop() } catch (stopError) { fail(`${error.message}；清理失败：${stopError.message}；日志尾部：\n${tail}`) }
    fail(`${error.message}；查看日志 ${logFile}；日志尾部：\n${tail}`)
  }
  fs.writeFileSync(pidFile, JSON.stringify(record, null, 2), { mode: 0o600 })
  showLaunchUrl('服务已启动', record.url)
  say('填写 API key：浏览器中打开 Settings → Models，选择或添加 provider 并保存 API key。')
  say(`日志: ${logFile}`)
  openBrowser(record.url)
}
async function stop() {
  const record = readRecord()
  if (!record || !alive(record)) { fs.rmSync(pidFile, { force: true }); say('服务当前未运行。'); return }
  process.kill(record.pid, 'SIGTERM')
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && alive(record)) await new Promise(resolve => setTimeout(resolve, 150))
  if (alive(record)) {
    if (process.platform === 'win32') run('taskkill.exe', ['/PID', String(record.pid), '/T', '/F'])
    else process.kill(record.pid, 'SIGKILL')
  }
  fs.rmSync(pidFile, { force: true })
  say('服务已停止。')
}
async function main() {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'install') install(args)
  else if (action === 'start') await start()
  else if (action === 'stop') await stop()
  else fail('用法: manager.mjs install|start|stop [选项]')
}
main().catch(error => { console.error(`[${brand.productName}] ${publicOutput(error.stack || error.message)}`); process.exitCode = 1 })
