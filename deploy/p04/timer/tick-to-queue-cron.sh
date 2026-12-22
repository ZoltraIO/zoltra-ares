#!/bin/bash
# P04 tick-to-queue adapter for the native Hermes cron no-agent job.
# Copy this file and tick-to-queue.env into $HERMES_HOME/scripts/, then register
# the job described in deploy/p04/timer/README.md. Hermes runs it with bash and
# no LLM; the adapter only forwards the reviewed flags to the compiled entrypoint.
set -euo pipefail

dir_of() {
  case "$1" in
    */*) printf '%s\n' "${1%/*}" ;;
    *) printf '%s\n' "." ;;
  esac
}

script_dir="$(CDPATH= cd -- "$(dir_of "${BASH_SOURCE[0]}")" && pwd)"
env_file="${ARES_P04_TIMER_ENV:-$script_dir/tick-to-queue.env}"
if [ ! -f "$env_file" ]; then
  echo "ares-p04 timer: missing operator config $env_file" >&2
  exit 2
fi
# shellcheck disable=SC1090
. "$env_file"

require() {
  local name="$1"
  local value
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "ares-p04 timer: missing $name in $env_file" >&2
    exit 2
  fi
}

require ARES_P04_REPO
require ARES_P04_DB_SOCKET
require ARES_P04_DB_PORT
require ARES_P04_DB_USER
require ARES_P04_DB_NAME
require ARES_P04_LAB_ID
require ARES_P04_RIG_BIN

node_bin="${ARES_P04_NODE:-node}"
entry="$ARES_P04_REPO/dist/apps/p04/tick-to-queue.js"
if [ ! -f "$entry" ]; then
  echo "ares-p04 timer: compiled entrypoint missing at $entry (run npm run build)" >&2
  exit 2
fi

# Hermes gives cron scripts a sanitized environment; put the configured node and
# rig CLI directories first so `env node` shebangs resolve inside the job.
if [ "${node_bin#*/}" != "$node_bin" ]; then
  PATH="$(dir_of "$node_bin"):${PATH:-/usr/bin:/bin}"
fi
PATH="$(dir_of "$ARES_P04_RIG_BIN"):${PATH:-/usr/bin:/bin}"
export PATH

args=(
  --db-socket "$ARES_P04_DB_SOCKET"
  --db-port "$ARES_P04_DB_PORT"
  --db-user "$ARES_P04_DB_USER"
  --db-name "$ARES_P04_DB_NAME"
  --lab-id "$ARES_P04_LAB_ID"
  --rig-bin "$ARES_P04_RIG_BIN"
)
if [ -n "${ARES_P04_SEATS_FILE:-}" ]; then
  args+=(--seats-file "$ARES_P04_SEATS_FILE")
fi
if [ -n "${ARES_P04_QUEUE_SOURCE:-}" ]; then
  args+=(--source "$ARES_P04_QUEUE_SOURCE")
fi

exec "$node_bin" "$entry" "${args[@]}"
