#!/bin/bash
# P02 native sensor collector adapter for the native Hermes cron no-agent job.
# Copy this file and native-collect.env into $HERMES_HOME/scripts/, then
# register the job described in deploy/p02/timer/README.md. Hermes runs it with
# bash and no LLM; the adapter only runs the reviewed collector entrypoint
# against the private native config.
set -euo pipefail

dir_of() {
  case "$1" in
    */*) printf '%s\n' "${1%/*}" ;;
    *) printf '%s\n' "." ;;
  esac
}

script_dir="$(CDPATH= cd -- "$(dir_of "${BASH_SOURCE[0]}")" && pwd)"
env_file="${ARES_P02_TIMER_ENV:-$script_dir/native-collect.env}"
if [ ! -f "$env_file" ]; then
  echo "ares-p02 timer: missing operator config $env_file" >&2
  exit 2
fi
# shellcheck disable=SC1090
. "$env_file"

require() {
  local name="$1"
  local value
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "ares-p02 timer: missing $name in $env_file" >&2
    exit 2
  fi
}

require ARES_P02_REPO
require ARES_P02_CONFIG

node_bin="${ARES_P02_NODE:-node}"
entry="$ARES_P02_REPO/dist/apps/p02/native-collect.js"
if [ ! -f "$entry" ]; then
  echo "ares-p02 timer: compiled entrypoint missing at $entry (run npm run build)" >&2
  exit 2
fi

# Hermes gives cron scripts a sanitized environment; put the configured node
# directory first so any `env node` resolution works inside the job.
if [ "${node_bin#*/}" != "$node_bin" ]; then
  PATH="$(dir_of "$node_bin"):${PATH:-/usr/bin:/bin}"
fi
export PATH

exec "$node_bin" "$entry" "$ARES_P02_CONFIG"
