#!/bin/bash
# Start one Frappe/ERPNext bench container for the ARES Copperline lab:
# flow serve in the background, gunicorn in the foreground as container PID 1.
# Logs go to stdout/stderr so the Docker json-file log rotation bounds them.
set -euo pipefail

BENCH=/home/frappe/frappe-bench
cd "$BENCH"
mkdir -p "$BENCH/logs" "$BENCH/flow-server" "$BENCH/sites/flow-server/data"

"$BENCH/env/bin/python" "$BENCH/env/bin/flow" serve \
  --uds "$BENCH/flow-server/flow.sock" \
  --data-dir "$BENCH/sites/flow-server/data" \
  --profile deployed &

export PYTHONPATH="$BENCH/apps/frappe:$BENCH/apps/erpnext"
export SITES_PATH="$BENCH/sites"
exec "$BENCH/env/bin/gunicorn" \
  --chdir "$BENCH/apps/frappe" \
  --bind 0.0.0.0:8000 \
  --workers 1 \
  --threads 4 \
  --timeout 120 \
  --access-logfile - \
  --error-logfile - \
  --pid "$BENCH/logs/gunicorn.pid" \
  frappe.app:application
