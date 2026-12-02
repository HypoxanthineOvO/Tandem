#!/usr/bin/env bash
# Install into an isolated profile and check the running Web process.
set -euo pipefail
umask 077
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
work="/tmp/tandem-clean-smoke-$$"
mkdir -- "$work"
sandbox=(env -i "HOME=$work/user" "PATH=$PATH" "TANDEM_HOME=$work/profile"
  TANDEM_PORT=3099 "TMPDIR=$work/run" "DSH_AGENTS_HOME=$work/agents"
  DSH_TELEMETRY_DISABLED=1 "PASSBRIDGE_SOCKET=$work/run/no-passbridge.sock")
cleanup() {
  local result=$?
  trap - EXIT
  if ! "${sandbox[@]}" "$repo/stop.sh" >/dev/null; then
    printf 'Smoke cleanup could not stop Web. Kept %s\n' "$work" >&2
    exit 1
  fi
  if ((result != 0)) && [[ -f "$work/profile/state/web.log" ]]; then
    tail -n 35 "$work/profile/state/web.log" >&2
  fi
  rm -rf -- "$work"
  printf 'Removed smoke directory %s\n' "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -- "$work/user" "$work/run"
cd "$work"

# Retain the workspace toolchain cache for the build.
env -i "HOME=$HOME" "PATH=$PATH" "TANDEM_HOME=$work/profile" "TMPDIR=$work/run" \
  NPM_CONFIG_USERCONFIG=/dev/null CI=true DSH_TELEMETRY_DISABLED=1 "$repo/install.sh"

cat > roster.mjs <<'JS'
import { writeFileSync } from 'node:fs'
export const inject = ['loader', 'webServer']
export function apply(ctx, config) {
  ctx.on('webserver/entry-url', () => {
    const active = [...ctx.loader.entries()]
      .filter(entry => entry.fiber?.state === 2) // Cordis FiberState.ACTIVE
      .map(entry => entry.options.name)
    writeFileSync(config.output, JSON.stringify(active))
  })
}
JS
python3 - "$work" <<'PY'
import json
import sys
from pathlib import Path
work = Path(sys.argv[1])
patch = [{"insert": [{"name": (work / "roster.mjs").as_uri(), "id": "smoke-roster",
                      "config": {"output": str(work / "active.json")}}]}]
(work / "profile/profiles/web/cordis.patch.yml").write_text(json.dumps(patch))
PY

"${sandbox[@]}" "$repo/start.sh"
python3 - "$work" <<'PY'
import http.cookiejar
import json
import sys
import urllib.request
from pathlib import Path

work = Path(sys.argv[1])
expected = {
    "tandem-providers", "dsh-hypo-collaboration", "dsh-better-sidebar",
    "dsh-secret-vault", "dsh-hypo-network-transport", "dsh-hypo-audio-preview",
    "dsh-video-preview", "dsh-workspace-file-links",
}
try:
    url = (work / "profile/state/web-login.url").read_text().strip()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
    )
    with opener.open(url, timeout=10) as response:
        if response.status != 200 or response.url != "http://127.0.0.1:3099/":
            raise RuntimeError("unexpected Web response")
        print(f"Authenticated Web HTTP {response.status}")
except (OSError, ValueError, RuntimeError):
    sys.exit("Authenticated Web request failed.")
active = json.loads((work / "active.json").read_text())
missing = sorted(expected.difference(active))
if missing:
    sys.exit("Inactive plugins: " + ", ".join(missing))
print(f"Active plugins ({len(expected)}/8): " + ", ".join(sorted(expected)))
PY

"${sandbox[@]}" "$repo/stop.sh"
if curl --noproxy '*' -s --max-time 2 -o /dev/null http://127.0.0.1:3099/; then
  printf 'Port 3099 still accepts HTTP after stop.\n' >&2
  exit 1
fi
printf 'Port 3099 closed after stop.\n'
