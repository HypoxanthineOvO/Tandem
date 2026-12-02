import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const workspace = fileURLToPath(new URL('../../../', import.meta.url))
const pnpm = fileURLToPath(new URL('../../../node_modules/pnpm/bin/pnpm.cjs', import.meta.url))

/** Pack the already-built plugin with the workspace's installed pnpm, without registry access. */
export function packWorkspaceSidebar(destination: string): void {
  execFileSync(process.execPath, [pnpm, '--config.offline=true', '--config.ignore-scripts=true',
    '--filter', './tandem-plugins/better-sidebar', '--fail-if-no-match', 'pack', '--pack-destination', destination], {
    cwd: workspace,
    stdio: 'pipe',
  })
}
