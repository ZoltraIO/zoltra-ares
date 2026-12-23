#!/usr/bin/env bash
# Create synthetic-only credentials and a disposable self-signed TLS certificate
# for the P09 internal-mail lab. Values live only under .p09-private/mail/
# (directory 0700, files 0600) and are never printed or committed.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
P09_DIR=$(cd "$HERE/.." && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$P09_DIR/.p09-private}"
MAIL_DIR="$OUT_DIR/mail"
SECRETS_ENV="$MAIL_DIR/mail-secrets.env"
PROOF_ENV="$MAIL_DIR/proof.env"
RECOVERY_ENV="$MAIL_DIR/stalwart-recovery.env"
CERT="$MAIL_DIR/tls-cert.pem"
KEY="$MAIL_DIR/tls-key.pem"
META="$MAIL_DIR/tls-cert-metadata.txt"

mkdir -p "$MAIL_DIR/logs" "$MAIL_DIR/receipts"
chmod 700 "$OUT_DIR" "$MAIL_DIR" "$MAIL_DIR/logs" "$MAIL_DIR/receipts"

if [ -f "$SECRETS_ENV" ] && [ -f "$PROOF_ENV" ] && [ -f "$RECOVERY_ENV" ] && [ -f "$CERT" ] && [ -f "$KEY" ]; then
  chmod 600 "$SECRETS_ENV" "$PROOF_ENV" "$RECOVERY_ENV" "$CERT" "$KEY"
  [ -f "$META" ] && chmod 600 "$META"
  echo "mail secrets already exist under $MAIL_DIR (unchanged)"
  exit 0
fi

randhex() { openssl rand -hex "${1:-20}"; }
RECOVERY_PW="$(randhex 20)"
ADMIN_PW="$(randhex 20)"
BILLING_PW="$(randhex 20)"
CUSTOMER_A_PW="$(randhex 20)"
CUSTOMER_B_PW="$(randhex 20)"
TEMP_STAFF_PW="$(randhex 20)"

cat > "$SECRETS_ENV" <<EOF
# Synthetic-only P09 internal-mail lab credentials (FICTIONAL identities).
STALWART_RECOVERY_ADMIN=admin:${RECOVERY_PW}
MAIL_ADMIN=postmaster@ares.test
MAIL_ADMIN_PASSWORD=${ADMIN_PW}
MAIL_BILLING=billing.operator@ares.test
MAIL_BILLING_PASSWORD=${BILLING_PW}
MAIL_CUSTOMER_A=customer.a1@ares.test
MAIL_CUSTOMER_A_PASSWORD=${CUSTOMER_A_PW}
MAIL_CUSTOMER_B=customer.b1@ares.test
MAIL_CUSTOMER_B_PASSWORD=${CUSTOMER_B_PW}
MAIL_TEMP_STAFF=temp.staff@ares.test
MAIL_TEMP_STAFF_PASSWORD=${TEMP_STAFF_PW}
EOF
cat > "$PROOF_ENV" <<EOF
# Synthetic identity credentials only (no recovery admin) for readback/proof clients.
MAIL_ADMIN=postmaster@ares.test
MAIL_ADMIN_PASSWORD=${ADMIN_PW}
MAIL_BILLING=billing.operator@ares.test
MAIL_BILLING_PASSWORD=${BILLING_PW}
MAIL_CUSTOMER_A=customer.a1@ares.test
MAIL_CUSTOMER_A_PASSWORD=${CUSTOMER_A_PW}
MAIL_CUSTOMER_B=customer.b1@ares.test
MAIL_CUSTOMER_B_PASSWORD=${CUSTOMER_B_PW}
MAIL_TEMP_STAFF=temp.staff@ares.test
MAIL_TEMP_STAFF_PASSWORD=${TEMP_STAFF_PW}
EOF
cat > "$RECOVERY_ENV" <<EOF
# Recovery-mode management credential for declarative seeding only.
STALWART_RECOVERY_ADMIN=admin:${RECOVERY_PW}
EOF
chmod 600 "$SECRETS_ENV" "$PROOF_ENV" "$RECOVERY_ENV"

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 45 \
  -keyout "$KEY" -out "$CERT" \
  -subj "/CN=mail.ares.test" \
  -addext "subjectAltName=DNS:mail.ares.test,DNS:stalwart,DNS:localhost,IP:127.0.0.1" \
  >/dev/null 2>&1
chmod 600 "$KEY" "$CERT"
{
  openssl x509 -in "$CERT" -noout -subject -issuer -dates -ext subjectAltName -fingerprint -sha256
} > "$META"
chmod 600 "$META"

echo "created mail lab secrets and self-signed certificate under $MAIL_DIR (dir 0700, files 0600)"
