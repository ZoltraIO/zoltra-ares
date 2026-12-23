#!/usr/bin/env bash
# Seed the P09 live payment-path lab after provision.sh:
#   - operator ERPNext: timezone, P09 operator role + bridge user + tokens, customer/item,
#     Processor Clearing and Synthetic Bank links; copies tokens/receipts owner-privately
#   - bridge PostgreSQL: P01/P02 + P09 migrations, lab copperline, memberships
#   - Kill Bill: synthetic tenant, org-a and org-b accounts, default Payment Test 8.0.1
#     payment methods, one org-b COMMITTED invoice for isolation readback
#   - Formance Ledger v2: ledger copperline-platform-settlement (clean baseline)
# Requires provision.sh completed. Never prints secrets.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$HERE/.p09-private}"
SECRETS_FILE="${P09_SECRETS_FILE:-$OUT_DIR/secrets.env}"
ENV_FILE="$OUT_DIR/p09.env"
BENCH="/home/frappe/frappe-bench"

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "== $* =="; }

[ -f "$SECRETS_FILE" ] || die "secrets file not found: $SECRETS_FILE"
[ -f "$ENV_FILE" ] || die "environment file not found: $ENV_FILE (run provision.sh first)"
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
[ "$(mode_of "$SECRETS_FILE")" = "600" ] || die "secrets file must be mode 0600"
set -a
# shellcheck disable=SC1090
. "$SECRETS_FILE"
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

ERP_APP="${P09_ERP_APP_CONTAINER:-ares-p09-erp-app}"
KB_PORT="${P09_KB_PORT:-18081}"
FMT_GW_PORT="${P09_FMT_GW_PORT:-18082}"
BRIDGE_PORT="${P09_BRIDGE_DB_PORT:-18084}"
mkdir -p "$OUT_DIR/receipts" "$OUT_DIR/logs"
chmod 700 "$OUT_DIR"

log "seed operator ERPNext site copperline-operator"
docker exec -w "$BENCH" "$ERP_APP" ./env/bin/python p09/seed-erp.py \
  > "$OUT_DIR/logs/seed-erp.log" 2>&1 || die "ERPNext seed failed (see logs/seed-erp.log)"
docker cp "$ERP_APP:$BENCH/p09/seed-erp.json" "$OUT_DIR/receipts/seed-erp.json" >/dev/null || die "copy seed-erp.json failed"
docker cp "$ERP_APP:$BENCH/p09/tokens-erp.json" "$OUT_DIR/tokens-erp.json" >/dev/null || die "copy tokens-erp.json failed"
chmod 600 "$OUT_DIR/tokens-erp.json"
echo "erp seed ok (see receipts/seed-erp.json; tokens-erp.json mode 0600, not printed)"

log "seed bridge PostgreSQL (migrations + lab copperline + memberships)"
P09_BRIDGE_DB_HOST=127.0.0.1 P09_BRIDGE_DB_PORT="$BRIDGE_PORT" P09_BRIDGE_DB_USER=bridge P09_BRIDGE_DB_NAME=ares_bridge \
  BRIDGE_DB_PASSWORD="$BRIDGE_DB_PASSWORD" \
  node "$HERE/seed-bridge.mjs" > "$OUT_DIR/logs/seed-bridge.log" 2>&1 || die "bridge DB seed failed (see logs/seed-bridge.log)"
cp "$OUT_DIR/logs/seed-bridge.log" "$OUT_DIR/receipts/seed-bridge.json"
echo "bridge db seed ok"

log "seed Kill Bill tenant, org-a/org-b accounts, payment methods and org-b invoice"
P09_KB_URL="http://127.0.0.1:${KB_PORT}" KB_API_KEY="$KB_API_KEY" KB_API_SECRET="$KB_API_SECRET" \
  P09_SEED_OUT="$OUT_DIR/receipts/seed-killbill.json" \
  node "$HERE/seed-killbill.mjs" > "$OUT_DIR/logs/seed-killbill.log" 2>&1 || die "Kill Bill seed failed (see logs/seed-killbill.log; receipts/seed-killbill.json has the error)"
echo "kill bill seed ok"

log "seed Formance Ledger v2 ledger copperline-platform-settlement"
P09_FORMANCE_URL="http://127.0.0.1:${FMT_GW_PORT}" FORMANCE_TOKEN="$FORMANCE_TOKEN" \
  P09_SEED_OUT="$OUT_DIR/receipts/seed-formance.json" \
  node "$HERE/seed-formance.mjs" > "$OUT_DIR/logs/seed-formance.log" 2>&1 || die "Formance seed failed (see logs/seed-formance.log; receipts/seed-formance.json has the error)"
echo "formance seed ok"

chmod 600 "$OUT_DIR/receipts/seed-killbill.json" "$OUT_DIR/receipts/seed-formance.json" "$OUT_DIR/receipts/seed-bridge.json" "$OUT_DIR/receipts/seed-erp.json" 2>/dev/null || true
echo "SEED READY (receipts under $OUT_DIR/receipts; no secrets printed)"
