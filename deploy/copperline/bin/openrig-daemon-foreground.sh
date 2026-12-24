#!/bin/bash
# Foreground launcher for ares-openrig-daemon.service. Sources the untracked private env
# (holds the seat model key) and execs the OpenRig daemon entry. All non-secret settings
# live in the systemd unit, the single knob for this service.
set -euo pipefail
ARES_P04="/home/copperadmin/ares-p04"
set -a
. "$ARES_P04/private/env"
set +a
exec /home/copperadmin/node24/bin/node "$ARES_P04/node_modules/@openrig/cli/daemon/dist/index.js"
