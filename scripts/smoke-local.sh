#!/usr/bin/env bash
# Verify the complete portable installer in a new, disposable Node-free environment.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d /tmp/tandem-integration-XXXXXXXX)"
EVIDENCE="$REPO/artifacts/validation"
mkdir -p "$WORK/system-bin" "$WORK/home" "$EVIDENCE"
python3 - "$WORK/system-bin" <<'PY'
from pathlib import Path
import sys
out = Path(sys.argv[1])
for base in ['/usr/bin', '/bin', '/usr/sbin', '/sbin']:
    for p in Path(base).iterdir():
        target = out / p.name
        if p.name not in {'node', 'nodejs', 'npm', 'npx', 'pnpm', 'pnpx', 'corepack'} and not target.exists() and not target.is_symlink():
            target.symlink_to(p)
PY
export TANDEM_HOME="$WORK/app & % ! ( ) 中文 space"
cleanup() {
  result=$?
  trap - EXIT
  set +e
  if [[ -x "$TANDEM_HOME/runtime/bin/node" ]]; then
    env -i HOME="$WORK/home" PATH="$WORK/system-bin" TANDEM_HOME="$TANDEM_HOME" /bin/bash "$REPO/stop.sh" >> "$WORK/smoke.log" 2>&1 || result=1
  fi
  python3 - "$WORK" "$EVIDENCE" <<'PY' || result=1
from pathlib import Path
import re, shutil, sys
root = Path(sys.argv[1]).resolve()
assert root.parent == Path('/tmp') and root.name.startswith('tandem-integration-')
out = Path(sys.argv[2])
for source, name in [(root / 'smoke.log', 'smoke.log'), (root / 'app & % ! ( ) 中文 space/state/web.log', 'web-startup.log'), (root / 'composition.txt', 'composition.txt'), (root / 'service.json', 'service.json')]:
    if source.is_file():
        text = source.read_text(errors='replace')
        text = re.sub(r'([?&]token=)[A-Za-z0-9_-]+', r'\1[redacted]', text)
        (out / name).write_text(text)
# Exact owned mktemp root was validated above; no existing installation is deleted.
shutil.rmtree(root)
PY
  echo "smoke exit=$result; temporary install cleaned; evidence=$EVIDENCE"
  exit "$result"
}
trap cleanup EXIT
# shellcheck disable=SC2016 # Variables expand in the inner bash, not in this shell.
env -i HOME="$WORK/home" PATH="$WORK/system-bin" TANDEM_HOME="$TANDEM_HOME" TANDEM_PORT=3190 TANDEM_PORT_MAX=3199 TANDEM_NO_BROWSER=1 /bin/bash -c '
  set -euo pipefail
  cd "$1"
  ! command -v node
  ! command -v pnpm
  ./install.sh --manifest "$1/manifest.lock.json" --local-artifacts "$1/artifacts"
  ./start.sh
  runtime="$TANDEM_HOME/runtime/bin/node"
  # Direct CLI inspection also needs the portable runtime on PATH, just like manager childEnv.
  export PATH="$TANDEM_HOME/runtime/bin:$PATH"
  "$runtime" scripts/verify-installer-service.cjs capture "$TANDEM_HOME/state/web.json" "$2/service.json"
  "$runtime" scripts/probe-installed.mjs
  "$runtime" scripts/verify-lifecycle-pnpm.mjs "$2/lifecycle-plugin"
  DSH_HOME="$TANDEM_HOME/home" "$runtime" scripts/core-cli.mjs "$TANDEM_HOME/core/apps/cli/lib/bin.js" plugin --profile web list
  DSH_HOME="$TANDEM_HOME/home" "$runtime" scripts/core-cli.mjs "$TANDEM_HOME/core/apps/cli/lib/bin.js" --profile web --dump-config > "$2/composition.txt"
  ./stop.sh
  "$runtime" scripts/verify-installer-service.cjs stopped "$2/service.json"
' bash "$REPO" "$WORK" > "$WORK/smoke.log" 2>&1
