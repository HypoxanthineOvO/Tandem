import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { packageManagerInvocation } from './core-cli.mjs'

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`${platform} carrier uses Node and pnpm JavaScript even with shell metacharacters`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-carrier-'))
    t.after(() => {
      assert.ok(path.isAbsolute(root) && path.basename(root).startsWith('tandem-carrier-'))
      fs.rmSync(root, { recursive: true, force: true })
    })
    const runtime = path.join(root, '中文 & % ! ( ) space/runtime')
    const entry = path.join(runtime, platform === 'win32' ? 'node_modules' : 'lib/node_modules', 'pnpm/bin/pnpm.mjs')
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.writeFileSync(entry, '')
    const node = path.join(runtime, platform === 'win32' ? 'node.exe' : 'bin/node')
    const invocation = packageManagerInvocation(runtime, node, platform, { MARKER: 'preserved' })
    assert.equal(invocation.command, node)
    assert.deepEqual(invocation.args, [entry])
    assert.equal(invocation.env.MARKER, 'preserved')
    assert.ok(![invocation.command, ...invocation.args].some(arg => /\.cmd$/iu.test(arg)))
    const library = path.join(root, 'core.mjs')
    fs.writeFileSync(library, 'export async function runCli(options) { console.log(JSON.stringify({options, argv:process.argv.slice(2)})) }\n')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import {runCoreCli} from ${JSON.stringify(new URL('./core-cli.mjs', import.meta.url).href)}; await runCoreCli(...JSON.parse(process.argv[1]))`, JSON.stringify([library, ['plugin', 'remove', 'fixture'], runtime, node])], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.options.packageManager.command, node)
    assert.deepEqual(output.options.packageManager.args, [entry])
    assert.deepEqual(output.argv, ['plugin', 'remove', 'fixture'])
  })
}

test('all manager Core CLI executions use the carrier', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./manager.mjs', import.meta.url)), 'utf8')
  assert.match(source, /\[cliCarrier, cli, 'plugin'/u)
  assert.match(source, /\[cliCarrier, cli, '--profile', 'web', '--dump-config'\]/u)
  assert.match(source, /spawnWindowsDetached\(cliCarrier, \[webEntry, \.\.\.startArgs\]/u)
  assert.match(source, /cliCarrier, webEntry, \.\.\.startArgs/u)
})
