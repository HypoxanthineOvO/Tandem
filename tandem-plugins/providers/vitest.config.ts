import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin, vitestExecArgv } from '../../vitest.shared.ts'

const workspace = fileURLToPath(new URL('../../', import.meta.url))
const tsconfig = fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url))

export default defineConfig({
  plugins: [tsconfigPaths({ projects: [tsconfig] }), standardDecoratorPlugin()],
  resolve: {
    alias: [
      { find: '@dsh-source', replacement: workspace },
      {
        find: /^@deepseek-ai\/dsh-client-ui-primitives$/,
        replacement: fileURLToPath(new URL('../../packages/client/ui-primitives/src/client/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    include: ['test/*.client.spec.tsx', 'src/**/*.client.spec.tsx'],
    execArgv: vitestExecArgv,
    pool: 'forks',
  },
})
