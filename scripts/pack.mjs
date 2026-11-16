#!/usr/bin/env node
/** Package the four distribution plugins after the workspace build. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(root, 'artifacts')
mkdirSync(output, { recursive: true })
const results = []
for (const name of ['agent-teams', 'sidebar', 'sidebar-audio', 'sidebar-video']) {
  const cwd = join(root, 'packages', name)
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  const result = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['pack', '--pack-destination', output], { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
  const filename = pkg.name.replace('@', '').replace('/', '-') + '-' + pkg.version + '.tgz'
  const bytes = readFileSync(join(output, filename))
  results.push(`${createHash('sha256').update(bytes).digest('hex')}  ${filename}`)
}
writeFileSync(join(output, 'plugins.sha256'), results.join('\n') + '\n')
console.log(results.join('\n'))
