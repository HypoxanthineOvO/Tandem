#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/tandem-local.sh"

if [[ -d "$state" ]]; then
  lock_home
  if web_running; then
    kill -TERM "$pid"
    wait_for_stop || die "Web is still running. See $web_log."
    printf 'Tandem stopped.\n'
  else
    printf 'Tandem is already stopped.\n'
  fi
  [[ ! -e "$web_pid" ]] || rm -- "$web_pid"
  [[ ! -e "$login_file" ]] || rm -- "$login_file"
else
  printf 'Tandem is already stopped.\n'
fi
