# Shared Linux launcher state. Source this file from a launcher script.
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
umask 077

die() {
  printf 'Tandem: %s\n' "$*" >&2
  exit 1
}

[[ $OSTYPE == linux* ]] || die 'These launchers require Linux.'
(($# == 0)) || die 'These launchers take no arguments. Use TANDEM_HOME and TANDEM_PORT.'
home_dir=${TANDEM_HOME:-"$HOME/.local/share/tandem"}
[[ "$home_dir" == /* && "$home_dir" != / ]] || die 'TANDEM_HOME must be an absolute path other than /.'
state="$home_dir/state"
web_pid="$state/web.pid"
web_log="$state/web.log"
login_file="$state/web-login.url"
cli="$repo/apps/cli/lib/bin.js"

lock_home() {
  mkdir -p -- "$state"
  exec {lock_fd}>"$state/launcher.lock"
  flock "$lock_fd"
}

# Linux stat field 22 stays fixed for a process lifetime. Ignore zombies.
process_started_at() {
  local stat
  IFS= read -r stat 2>/dev/null < "/proc/$1/stat" || return 1
  local fields
  read -ra fields <<< "${stat##*) }"
  [[ ${fields[0]:-Z} != Z && ${fields[19]:-} =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "${fields[19]}"
}

web_running() {
  local started
  [[ -f "$web_pid" ]] && read -r pid started < "$web_pid" &&
    [[ "$pid" =~ ^[1-9][0-9]*$ && "$started" =~ ^[0-9]+$ ]] &&
    [[ $(process_started_at "$pid") == "$started" ]]
}

wait_for_stop() {
  local attempt
  for ((attempt = 0; attempt < 100; attempt++)); do
    web_running || return 0
    sleep 0.1
  done
  return 1
}
