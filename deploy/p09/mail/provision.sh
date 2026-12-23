#!/usr/bin/env bash
# Provision the disposable, private, no-egress P09 internal-mail lab:
#   - Mailpit 1.35.1 (SMTP sink + API, no relay/release configuration)
#   - Stalwart 1.3.1 (recovery mode for declarative seeding, then normal mode)
# Images are pulled by immutable digest. Network is Docker --internal (no default
# route, no host-published ports). Never prunes, never touches pre-existing
# resources, never prints secrets.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
P09_DIR=$(cd "$HERE/.." && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$P09_DIR/.p09-private}"
MAIL_DIR="$OUT_DIR/mail"
LOG_DIR="$MAIL_DIR/logs"
RECEIPTS_DIR="$MAIL_DIR/receipts"
LOG="$LOG_DIR/provision.log"
SECRETS_ENV="$MAIL_DIR/mail-secrets.env"
RECOVERY_ENV="$MAIL_DIR/stalwart-recovery.env"
OWNED_IMAGES="$MAIL_DIR/owned-images.txt"
VOLUME_BASELINE="$MAIL_DIR/volume-baseline.txt"

STALWART_REF='stalwartlabs/stalwart@sha256:da0483a0799aee8ceba5233e85c89ca7aff26ad07c4b14aeab4c56a2e37d402a'
STALWART_ID='sha256:da0483a0799aee8ceba5233e85c89ca7aff26ad07c4b14aeab4c56a2e37d402a'
MAILPIT_REF='axllent/mailpit@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721'
MAILPIT_ID='sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721'
CLIENT_IMAGE='python:3.12-alpine'

mkdir -p "$LOG_DIR" "$RECEIPTS_DIR"
chmod 700 "$OUT_DIR" "$MAIL_DIR" "$LOG_DIR" "$RECEIPTS_DIR" 2>/dev/null || true

listing_ports_bash='
for f in /proc/net/tcp /proc/net/tcp6; do
  [ -r "$f" ] || continue
  while read -r sl local rem st rest; do
    [ "$st" = "0A" ] || continue
    phex="${local##*:}"
    printf "%s %d\n" "$f" "$((16#$phex))"
  done < <(tail -n +2 "$f")
done | sort -u -k2,2n
'

ensure_pin() {
  local ref="$1" expected="$2" label="$3"
  local present_id
  present_id=$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)
  if [ -z "$present_id" ]; then
    echo "pulling_by_digest $label $ref"
    docker pull "$ref"
    present_id=$(docker image inspect -f '{{.Id}}' "$ref")
    echo "newly_pulled $label id=$present_id"
    printf '%s|%s\n' "$ref" "$present_id" >> "$OWNED_IMAGES"
  else
    echo "already_present $label $ref id=$present_id"
  fi
  if [ "$present_id" != "$expected" ]; then
    echo "REFUSING image digest mismatch for $label: expected=$expected actual=$present_id"
    exit 1
  fi
}

(
  set -e
  echo "started_at=$(date -u +%FT%TZ)"
  for r in ares-p09-mail-stalwart ares-p09-mail-mailpit; do
    if docker container inspect "$r" >/dev/null 2>&1; then echo "CONTAINER_EXISTS $r"; exit 1; fi
  done
  if docker network inspect ares-p09-mail-net >/dev/null 2>&1; then echo 'NETWORK_EXISTS ares-p09-mail-net'; exit 1; fi
  if docker volume inspect ares-p09-mail-data >/dev/null 2>&1; then echo 'VOLUME_EXISTS ares-p09-mail-data'; exit 1; fi
  if [ -n "$(docker ps -aq --filter 'label=ares.pass=p09-mail')" ]; then echo 'LABELED_CONTAINERS_EXIST'; exit 1; fi
  if [ ! -f "$VOLUME_BASELINE" ]; then
    docker volume ls -q | sort > "$VOLUME_BASELINE"
    echo "recorded_volume_baseline=$(wc -l < "$VOLUME_BASELINE" | tr -d ' ')"
  fi

  echo '== host ports before =='
  for p in 1025 8025 1587 1143 8443 3101 3102; do
    line=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | tail -n +2 || true)
    if [ -n "$line" ]; then echo "host_port_${p}=BUSY: $line"; exit 1; else echo "host_port_${p}=free"; fi
  done

  if [ ! -f "$SECRETS_ENV" ] || [ ! -f "$RECOVERY_ENV" ] || [ ! -f "$MAIL_DIR/tls-cert.pem" ] || [ ! -f "$MAIL_DIR/tls-key.pem" ]; then
    bash "$HERE/make-secrets.sh"
  fi
  chmod 700 "$OUT_DIR" "$MAIL_DIR"
  chmod 600 "$SECRETS_ENV" "$RECOVERY_ENV" "$MAIL_DIR/tls-cert.pem" "$MAIL_DIR/tls-key.pem"

  # Pinned images by immutable digest only.
  ensure_pin "$STALWART_REF" "$STALWART_ID" stalwart
  ensure_pin "$MAILPIT_REF" "$MAILPIT_ID" mailpit
  touch "$OWNED_IMAGES"
  chmod 600 "$OWNED_IMAGES"
  {
    echo "recorded_at=$(date -u +%FT%TZ)"
    echo "pin_stalwart_ref=$STALWART_REF"
    echo "pin_stalwart_id=$STALWART_ID"
    echo "pin_stalwart_version=v1.3.1"
    echo "pin_mailpit_ref=$MAILPIT_REF"
    echo "pin_mailpit_id=$MAILPIT_ID"
    echo "pin_mailpit_version=v1.35.1"
    for ref in "$STALWART_REF" "$MAILPIT_REF"; do
      docker image inspect "$ref" --format 'image={{.Id}} size_bytes={{.Size}} arch={{.Architecture}}/{{.Os}} repo_digests={{json .RepoDigests}} labels={{json .Config.Labels}}'
    done
  } > "$LOG_DIR/pinned-images.txt"

  docker network create --internal \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    ares-p09-mail-net
  docker volume create \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    ares-p09-mail-data

  # Mailpit is only an SMTP sink/API on the private network: no ports published,
  # no relay/forward/send-auth configuration, no release path, no version check.
  docker run -d --name ares-p09-mail-mailpit \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    --network ares-p09-mail-net --network-alias mailpit \
    --no-healthcheck \
    -e MP_DATABASE=/tmp/mailpit.db \
    -e MP_MAX_MESSAGES=100 \
    -e MP_SMTP_DISABLE_RDNS=true \
    -e MP_DISABLE_VERSION_CHECK=true \
    -e MP_UI_BIND_ADDR=0.0.0.0:8025 \
    -e MP_SMTP_BIND_ADDR=0.0.0.0:1025 \
    "$MAILPIT_REF" >/dev/null
  echo "mailpit_container_id=$(docker inspect -f '{{.Id}}' ares-p09-mail-mailpit)"

  docker run -d --name ares-p09-mail-stalwart \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    --network ares-p09-mail-net --network-alias stalwart \
    --no-healthcheck \
    --env-file "$RECOVERY_ENV" \
    -e STALWART_RECOVERY_MODE=1 \
    -e STALWART_RECOVERY_MODE_BIND=0.0.0.0 \
    -e STALWART_RECOVERY_MODE_PORT=8080 \
    -v "$HERE/stalwart-config.json:/etc/stalwart/config.json:ro" \
    -v ares-p09-mail-data:/var/lib/stalwart \
    "$STALWART_REF" >/dev/null
  echo "stalwart_recovery_container_id=$(docker inspect -f '{{.Id}}' ares-p09-mail-stalwart)"

  ready=0
  for i in $(seq 1 40); do
    if docker exec ares-p09-mail-stalwart bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080' 2>/dev/null; then
      ready=1; echo "stalwart_recovery_http_ready_at_attempt=$i"; break
    fi
    sleep 1
  done
  echo "stalwart_recovery_ready=$ready"
  if [ "$ready" != 1 ]; then
    echo '== stalwart logs tail =='; docker logs --tail 80 ares-p09-mail-stalwart 2>&1 | tail -80
    exit 1
  fi

  echo '== declarative seed through management JMAP API =='
  docker run --rm \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    --network ares-p09-mail-net \
    --env-file "$SECRETS_ENV" \
    -e STALWART_URL=http://stalwart:8080 \
    -v "$HERE/seed-mail.py:/seed-mail.py:ro" \
    -v "$MAIL_DIR/tls-cert.pem:/tls/cert.pem:ro" \
    -v "$MAIL_DIR/tls-key.pem:/tls/key.pem:ro" \
    -v "$RECEIPTS_DIR:/receipts" \
    "$CLIENT_IMAGE" python /seed-mail.py

  echo '== replace recovery container with normal-mode Stalwart =='
  cid=$(docker inspect -f '{{.Id}}' ares-p09-mail-stalwart)
  labels=$(docker inspect -f '{{json .Config.Labels}}' ares-p09-mail-stalwart)
  case "$labels" in
    *'"ares.pass":"p09-mail"'*) ;;
    *) echo "REFUSING container label mismatch"; exit 1 ;;
  esac
  echo "removing_recovery_container=$cid"
  docker rm -f ares-p09-mail-stalwart >/dev/null
  docker run -d --name ares-p09-mail-stalwart \
    --label ares.task=p09-mail --label ares.pass=p09-mail \
    --network ares-p09-mail-net --network-alias stalwart --network-alias mail.ares.test \
    --no-healthcheck \
    -v "$HERE/stalwart-config.json:/etc/stalwart/config.json:ro" \
    -v ares-p09-mail-data:/var/lib/stalwart \
    "$STALWART_REF" >/dev/null
  echo "normal_container_id=$(docker inspect -f '{{.Id}}' ares-p09-mail-stalwart)"

  ready=0
  sockets=''
  for i in $(seq 1 60); do
    sockets=$(docker exec ares-p09-mail-stalwart bash -c "$listing_ports_bash" 2>/dev/null || true)
    if echo "$sockets" | grep -q ' 1143$' && echo "$sockets" | grep -q ' 1587$' && echo "$sockets" | grep -q ' 8443$'; then
      ready=1; echo "stalwart_normal_ready_at_attempt=$i"; break
    fi
    sleep 1
  done
  echo "stalwart_normal_ready=$ready"
  if [ "$ready" != 1 ]; then
    echo '== stalwart logs tail =='; docker logs --tail 120 ares-p09-mail-stalwart 2>&1 | tail -120
    exit 1
  fi

  echo '== listening sockets in Stalwart container =='
  docker exec ares-p09-mail-stalwart bash -c "$listing_ports_bash"
  echo '== published ports =='
  echo "stalwart_docker_port=[$(docker port ares-p09-mail-stalwart 2>&1 | tr '\n' ' ')]"
  echo "mailpit_docker_port=[$(docker port ares-p09-mail-mailpit 2>&1 | tr '\n' ' ')]"
  echo '== resources =='
  docker ps --filter label=ares.pass=p09-mail --format '{{.ID}} {{.Names}} {{.Image}} {{.Status}} {{.Ports}}'
  echo '== network =='
  docker network inspect ares-p09-mail-net --format '{{.Id}} internal={{.Internal}} labels={{json .Labels}}'
  echo '== volume =='
  docker volume inspect ares-p09-mail-data --format '{{.Name}} labels={{json .Labels}}'
  echo "ready_at=$(date -u +%FT%TZ)"
) > "$LOG" 2>&1
EC=$?
echo "exit=$EC" >> "$LOG"
cat "$LOG"
exit $EC
