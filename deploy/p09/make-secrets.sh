#!/usr/bin/env bash
# Create the synthetic-only secrets file for the P09 live payment-path lab.
# Never reuse these values outside this disposable local lab. Never commit them.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$HERE/.p09-private}"
SECRETS_FILE="${P09_SECRETS_FILE:-$OUT_DIR/secrets.env}"
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
if [ -f "$SECRETS_FILE" ]; then
  chmod 600 "$SECRETS_FILE"
  echo "secrets file already exists: $SECRETS_FILE (unchanged)"
  exit 0
fi
randhex() { openssl rand -hex "${1:-18}"; }
cat > "$SECRETS_FILE" <<EOF
# Synthetic-only P09 live lab secrets (Kill Bill, Formance, ERPNext, bridge DB).
KB_MARIADB_ROOT_PASSWORD=$(randhex 18)
FORMANCE_DB_PASSWORD=$(randhex 18)
BRIDGE_DB_PASSWORD=$(randhex 18)
ERP_MARIADB_ROOT_PASSWORD=$(randhex 18)
ERP_DB_PASSWORD=$(randhex 18)
ERP_ADMIN_PASSWORD=$(randhex 18)
KB_ADMIN_PASSWORD=$(randhex 18)
KB_API_KEY=p09kb$(randhex 8)
KB_API_SECRET=$(randhex 24)
FORMANCE_TOKEN=p09fmt_$(randhex 16)
EOF
chmod 600 "$SECRETS_FILE"
echo "created secrets file: $SECRETS_FILE (mode 0600, directory 0700)"
