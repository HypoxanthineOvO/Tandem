import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writeWindowsPnpmShims } from './runtime-shims.mjs'

test('Windows lifecycle shims quote the runtime and JS paths without SET dp0', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-shims-'))
  t.after(() => { assert.ok(path.isAbsolute(root) && path.basename(root).startsWith('tandem-shims-')); fs.rmSync(root, { recursive: true, force: true }) })
  const app = path.join(root, 'app & % ! ( ) 中文 space')
  for (const name of ['pnpm', 'pnpx']) {
    const entry = path.join(app, 'runtime/node_modules/pnpm/bin', `${name}.mjs`)
    fs.mkdirSync(path.dirname(entry), { recursive: true }); fs.writeFileSync(entry, '')
  }
  writeWindowsPnpmShims(app)
  for (const name of ['pnpm', 'pnpx']) {
    const script = fs.readFileSync(path.join(app, 'shims', `${name}.cmd`), 'utf8')
    assert.match(script, /setlocal DisableDelayedExpansion\r\n/u)
    assert.match(script, /@"%~dp0\.\.\\runtime\\node\.exe" "%~dp0\.\.\\runtime\\node_modules\\pnpm\\bin\\pnpm?x?\.mjs" %\*\r\n/u)
    assert.doesNotMatch(script, /SET dp0|\bCALL\b/iu)
  }
})
