#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/tandem-local.sh"

command -v node >/dev/null && command -v pnpm >/dev/null ||
  die 'Install Node.js and pnpm at the versions required by package.json.'
cd "$repo"
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
const { engines } = JSON.parse(readFileSync('package.json', 'utf8'))
const [major, minor, patch] = process.versions.node.split('.').map(Number)
if (!((major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
  (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) || major > 26)) {
  console.error(`Tandem: Node.js ${engines.node} required (found ${process.version}).`)
  process.exitCode = 1
}
JS

lock_home
web_running && die 'Stop Tandem before installing into this home.'
if [[ ! -e "$state/installed" && ( -e "$home_dir/core" || -e "$home_dir/home" ) ]]; then
  die 'TANDEM_HOME contains a v0.1 installation. Choose a fresh home for v0.2.'
fi
export DSH_HOME="$home_dir"
export LEFTHOOK=0
if ! cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml; then
  pnpm install --frozen-lockfile
fi
# The locked workspace has been installed above or already matches its lockfile.
export pnpm_config_verify_deps_before_run=
pnpm run build:artifacts
pnpm --filter './tandem-plugins/*' --recursive --workspace-concurrency=1 --if-present run build

archives=$(mktemp -d "$home_dir/plugin-packs.XXXXXXXX")
pnpm --filter './tandem-plugins/*' --recursive pack --pack-destination "$archives"
shopt -s nullglob
packs=("$archives/"*.tgz)
((${#packs[@]} == 8)) || die "Expected 8 plugin archives, found ${#packs[@]}."
node "$cli" plugin --profile web list >/dev/null
node --input-type=module - "$home_dir/profiles/web" <<'JS'
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import yaml from 'js-yaml'

const profile = process.argv[2]
const workspacePath = join(profile, 'pnpm-workspace.yaml')
const settings = yaml.load(readFileSync(workspacePath, 'utf8'))
// Reuse the locked checkout dependencies, including the fork's built exports.
const shared = {
  '@deepseek-ai/dsh-util-values': `link:${resolve('packages/util/values')}`,
  '@deepseek-ai/schemastery': `link:${resolve('vendor/schemastery')}`,
}
const overrides = { ...settings.overrides, ...shared }
for (const folder of readdirSync('tandem-plugins', { withFileTypes: true })) {
  if (!folder.isDirectory()) continue
  const dir = join('tandem-plugins', folder.name)
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) continue
  const { name, dependencies } = JSON.parse(readFileSync(manifest, 'utf8'))
  for (const dependency of Object.keys(dependencies ?? {})) {
    if (Object.hasOwn(shared, dependency)) continue
    overrides[`${name}>${dependency}`] = `link:${realpathSync(join(dir, 'node_modules', dependency))}`
  }
}
settings.overrides = overrides
// Keep per-plugin links beside the bundles that import them.
settings.nodeLinker = 'isolated'
settings.storeDir ??= resolve(profile, '../../pnpm-store')
writeFileSync(workspacePath, yaml.dump(settings))
JS
node "$cli" plugin --profile web add --save-exact --ignore-scripts --prefer-offline "${packs[@]}"
printf '%s\n' "$repo" > "$state/installed"
printf 'Tandem installed. Run ./start.sh.\n'
