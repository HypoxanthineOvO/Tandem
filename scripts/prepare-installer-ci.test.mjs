import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const entry = fileURLToPath(new URL('./prepare-installer-ci.cjs', import.meta.url))
test('CI preparation uses a native Core hash and materializes plugin artifacts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-ci-helper-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const core = path.join(root, '.ci-core/artifacts')
  fs.mkdirSync(core, { recursive: true })
  const runner = path.join(root, 'runner space 中文')
  fs.mkdirSync(runner)
  const artifact = 'tandem-core-0.1.0-win32-x64.tar.gz'
  fs.writeFileSync(path.join(core, artifact), 'native core fixture')
  const original = JSON.stringify({ components: [
    { kind: 'core', url: 'https://example.invalid/core' },
    { artifact: 'plugin.tgz', url: 'https://example.invalid/plugin' },
  ] })
  const manifestPath = path.join(root, 'manifest.lock.json')
  fs.writeFileSync(manifestPath, original)
  const preload = path.join(root, 'mock-fetch.cjs')
  fs.writeFileSync(preload, 'global.fetch = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("plugin fixture") });\n')
  const result = spawnSync(process.execPath, ['--require', preload, entry], {
    cwd: root,
    env: { ...process.env, TARGET: 'win32-x64', RUNNER_TEMP: runner },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const output = path.join(runner, 'tandem-ci-artifacts')
  const manifest = JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'), 'utf8'))
  assert.equal(manifest.components[0].platformArtifacts['win32-x64'].sha256,
    crypto.createHash('sha256').update('native core fixture').digest('hex'))
  assert.equal(fs.readFileSync(path.join(output, artifact), 'utf8'), 'native core fixture')
  assert.equal(fs.readFileSync(path.join(output, 'plugin.tgz'), 'utf8'), 'plugin fixture')
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), original)
})
