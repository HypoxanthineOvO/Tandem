import { createRequire } from 'node:module'
import { mkdir, symlink, lstat, realpath } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceRoot = process.env.DSH_SOURCE_ROOT
if (!sourceRoot) throw new Error('Set DSH_SOURCE_ROOT to the local Tandem checkout')
const root = await realpath(sourceRoot)
const require = createRequire(await realpath(resolve(root, 'node_modules/vite/package.json')))
const packageRoot = name => dirname(require.resolve(`${name}/package.json`))
const links = {
  typescript: resolve(root, 'node_modules/typescript'),
  vitest: resolve(root, 'node_modules/vitest'),
  esbuild: packageRoot('esbuild'),
  yaml: packageRoot('yaml'),
  zod: resolve(root, 'node_modules/zod'),
  react: resolve(root, 'apps/web/node_modules/react'),
  'react-dom': resolve(root, 'apps/web/node_modules/react-dom'),
  jsdom: resolve(root, 'node_modules/jsdom'),
  '@types/node': resolve(root, 'node_modules/@types/node'),
  '@types/react': resolve(root, 'node_modules/@types/react'),
  '@testing-library/dom': resolve(root, 'node_modules/@testing-library/dom'),
  '@deepseek-ai/cordis': resolve(root, 'vendor/cordis'),
  '@deepseek-ai/cordis-plugin-loader': resolve(root, 'vendor/loader'),
  '@deepseek-ai/dsh-client-ui-primitives': resolve(root, 'packages/client/ui-primitives'),
  '@deepseek-ai/dsh-agent-loop-testkit': resolve(root, 'packages/test-support/agent-loop-testkit'),
  '@deepseek-ai/dsh-llm': resolve(root, 'packages/llm/llm'),
  '@deepseek-ai/dsh-agent': resolve(root, 'packages/core/agent'),
  '@deepseek-ai/dsh-session': resolve(root, 'packages/core/session'),
  '@deepseek-ai/dsh-tools': resolve(root, 'packages/core/tools'),
  '@deepseek-ai/dsh-shell': resolve(root, 'packages/shell/shell'),
  '@deepseek-ai/dsh-sandbox-policy': resolve(root, 'packages/sandbox/sandbox-policy'),
}
for (const [name, source] of Object.entries(links)) {
  const target = resolve(here, 'node_modules', name)
  const actualSource = await realpath(source)
  await mkdir(dirname(target), { recursive: true })
  const existing = await lstat(target).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
  if (existing) {
    if (await realpath(target) !== actualSource) throw new Error(`Existing dependency differs: ${name}; use a fresh package-local node_modules, never replace release files`)
  } else await symlink(actualSource, target, 'dir')
}
console.log(`Linked ${Object.keys(links).length} read-only dependencies from ${root}; no install/build in source root`)
