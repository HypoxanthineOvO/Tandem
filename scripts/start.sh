#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/tandem-local.sh"

lock_home
[[ -f "$state/installed" && $(<"$state/installed") == "$repo" && -f "$cli" ]] ||
  die 'Run ./install.sh from this checkout first.'
if web_running; then
  printf 'Tandem is already running. The browser login URL is in %s\n' "$login_file"
  exit 0
fi

port=${TANDEM_PORT:-3080}
[[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) ||
  die 'TANDEM_PORT must be an integer from 1 to 65535.'
command -v node >/dev/null || die 'Node.js is required on PATH.'
export DSH_HOME="$home_dir"
# An explicit socket wins. The plugin checks its owner and permissions before connecting.
if [[ -z ${PASSBRIDGE_SOCKET:-} ]]; then
  if [[ -n ${XDG_RUNTIME_DIR:-} && -S "$XDG_RUNTIME_DIR/passbridge/api.sock" ]]; then
    export PASSBRIDGE_SOCKET="$XDG_RUNTIME_DIR/passbridge/api.sock"
  elif [[ -S "${TMPDIR:-/tmp}/passbridge-$UID/api.sock" ]]; then
    export PASSBRIDGE_SOCKET="${TMPDIR:-/tmp}/passbridge-$UID/api.sock"
  fi
fi
origin="http://127.0.0.1:$port"
: > "$login_file"
: > "$web_log"
(
  exec {lock_fd}>&-
  exec nohup node "$cli" web --host 127.0.0.1 --port "$port" --no-open
) </dev/null > >(
  exec {lock_fd}>&-
  exec >> "$web_log" 2>&1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "dsh web: $origin/"* && "$line" == *'?token='* ]]; then
      printf '%s\n' "${line#dsh web: }" > "$login_file"
      printf 'dsh web: %s/\n' "$origin"
    elif [[ "$line" != *'token='* ]]; then
      printf '%s\n' "$line"
    fi
  done
) 2>&1 &
pid=$!
started=$(process_started_at "$pid") || die "Web exited before startup. See $web_log."
printf '%s %s\n' "$pid" "$started" > "$web_pid"
for ((attempt = 0; attempt < 120; attempt++)); do
  web_running || die "Web exited before startup. See $web_log."
  if [[ -s "$login_file" ]]; then
    printf 'Tandem is listening at %s. The browser login URL is in %s\n' "$origin" "$login_file"
    exit 0
  fi
  sleep 0.5
done
kill -TERM "$pid"
wait_for_stop || die "Web startup timed out and the process is still running. See $web_log."
: > "$login_file"
die "Web startup timed out. See $web_log."
