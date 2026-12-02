import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: [{
      find: /^@deepseek-ai\/dsh-client-ui-primitives$/,
      replacement: fileURLToPath(new URL('../../packages/client/ui-primitives/src/client/index.ts', import.meta.url)),
    }],
  },
  test: { include: ['tests/**/*.test.ts'], maxWorkers: 1, fileParallelism: false },
})
