#!/usr/bin/env bash
# Run the P09 internal-mail live proof in an ephemeral client on the private
# internal Docker network. Writes receipts/mail-live-proof.json and logs/live-proof.log.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
P09_DIR=$(cd "$HERE/.." && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$P09_DIR/.p09-private}"
MAIL_DIR="$OUT_DIR/mail"
LOG_DIR="$MAIL_DIR/logs"
RECEIPTS_DIR="$MAIL_DIR/receipts"
LOG="$LOG_DIR/live-proof.log"
PROOF_ENV="$MAIL_DIR/proof.env"
CLIENT_IMAGE='python:3.12-alpine'

mkdir -p "$LOG_DIR" "$RECEIPTS_DIR"
chmod 700 "$OUT_DIR" "$MAIL_DIR" "$LOG_DIR" "$RECEIPTS_DIR" 2>/dev/null || true

(
  set -e
  echo "started_at=$(date -u +%FT%TZ)"
  [ -f "$PROOF_ENV" ] || { echo "missing $PROOF_ENV"; exit 1; }
  [ -f "$MAIL_DIR/tls-cert.pem" ] || { echo "missing $MAIL_DIR/tls-cert.pem"; exit 1; }
  docker run --rm \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    --network ares-p09-mail-net \
    --env-file "$PROOF_ENV" \
    -e RECEIPTS_DIR=/receipts \
    -v "$HERE/live-proof.py:/live-proof.py:ro" \
    -v "$MAIL_DIR/tls-cert.pem:/tls/cert.pem:ro" \
    -v "$RECEIPTS_DIR:/receipts" \
    "$CLIENT_IMAGE" python /live-proof.py
  echo "finished_at=$(date -u +%FT%TZ)"
) > "$LOG" 2>&1
EC=$?
echo "exit=$EC" >> "$LOG"
cat "$LOG"
exit $EC
