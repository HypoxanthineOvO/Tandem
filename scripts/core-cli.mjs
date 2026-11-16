#!/usr/bin/env node
/** Installation-owned Core CLI carrier: invoke pnpm through Node, never a shell shim. */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export function packageManagerInvocation(runtimeDir, command = process.execPath, platform = process.platform, env = process.env) {
  const roots = platform === 'win32' ? ['node_modules', 'lib/node_modules'] : ['lib/node_modules', 'node_modules']
  const candidates = roots.flatMap(root => ['pnpm.mjs', 'pnpm.cjs'].map(file => path.join(runtimeDir, root, 'pnpm/bin', file)))
  const entry = candidates.find(candidate => fs.existsSync(candidate))
  if (!entry) throw new Error('Portable pnpm JavaScript entry not found')
  return { command, args: [entry], env: { ...env } }
}

export async function runCoreCli(entry, args, runtimeDir = path.dirname(process.execPath).replace(/[\\/]bin$/u, ''), command = process.execPath) {
  process.argv = [command, entry, ...args]
  const { runCli } = await import(pathToFileURL(path.resolve(entry)).href)
  if (typeof runCli !== 'function') throw new Error('Core CLI library does not export runCli')
  await runCli({ packageManager: packageManagerInvocation(runtimeDir, command) })
}

if (import.meta.main) {
  const [entry, ...args] = process.argv.slice(2)
  if (!entry) throw new Error('Usage: core-cli.mjs <Core CLI library> [CLI arguments]')
  await runCoreCli(entry, args)
}
