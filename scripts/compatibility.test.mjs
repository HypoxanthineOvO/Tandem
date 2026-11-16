/** Pin the renamed audio manifest to the actual Core compatibility evaluator. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
test('audio range admits supported prereleases and rejects earlier or next-minor stable Core', () => {
  const pkg = JSON.parse(readFileSync(new URL('../packages/sidebar-audio/package.json', import.meta.url)))
  assert.equal(pkg.name, '@tandem-dsh/sidebar-audio')
  assert.equal(pkg.engines.dsh, '>=0.2.1-rc.2 <0.3.0')
  assert.equal(pkg.dsh.engines.dsh, pkg.engines.dsh)
  const code = `
    import assert from 'node:assert/strict';
    import { evaluatePluginCompatibility } from '../Tandem-Core/packages/boot/app-boot/src/plugin-compatibility.ts';
    const pkg = ${JSON.stringify(pkg)};
    for (const version of ['0.2.1-rc.2','0.2.1','0.2.2-rc.1','0.2.9']) assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, version);
    for (const version of ['0.2.1-rc.1','0.1.9','0.3.0','0.3.1']) assert.notEqual(evaluatePluginCompatibility(pkg, {}, version), undefined, version);
    // includePrerelease:true and <0.3.0 also admit 0.3.0-rc.1; this matches Core's deliberate semver policy.
    assert.equal(evaluatePluginCompatibility(pkg, {}, '0.3.0-rc.1'), undefined);
  `
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
