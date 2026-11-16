/** Check nested pnpm lookup from a disposable local package's lifecycle scripts. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { packageManagerInvocation } from './core-cli.mjs'
const [fixture] = process.argv.slice(2)
assert.ok(fixture && path.isAbsolute(fixture), 'Pass an absolute disposable fixture directory')
const root = process.env.TANDEM_HOME
assert.ok(root, 'Set the isolated TANDEM_HOME')
fs.mkdirSync(fixture, { recursive: true })
assert.ok(!fs.existsSync(path.join(fixture, 'package.json')), 'Fixture must be new')
fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'tandem-lifecycle-pnpm-fixture', version: '1.0.0', private: true, scripts: { prepare: 'pnpm --version', install: 'pnpm --version' } }, null, 2) + '\n')
const runtime = path.join(root, 'runtime')
const env = { ...process.env, PATH: [...(process.platform === 'win32' ? [path.join(root, 'shims'), runtime] : [path.join(runtime, 'bin')]), process.env.PATH].join(path.delimiter) }
const invocation = packageManagerInvocation(runtime, process.execPath, process.platform, env)
for (const script of ['prepare', 'install']) {
  const result = spawnSync(invocation.command, [...invocation.args, '--dir', fixture, 'run', script], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^\d+\.\d+\.\d+$/mu)
  console.log(`Nested pnpm ${script}: passed`)
}
