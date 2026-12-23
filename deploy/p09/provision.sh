#!/usr/bin/env bash
# Provision the disposable P09 live payment-path lab on pinned images pulled by digest:
#   - Kill Bill 0.24.22 + Payment Test plugin 8.0.1 (derived image)
#   - Formance Stack v3.2.11 / Ledger v2.4.12 (Ledger v2 API only) + gateway + PostgreSQL
#   - operator ERPNext v16.64.0 on Frappe v16.66.0 (derived image) + MariaDB + Redis
#   - bridge correlation PostgreSQL
#
# Loopback-only ports: 127.0.0.1:18080 ERPNext, 18081 Kill Bill, 18082 Formance gateway,
# 18083 Formance ledger, 18084 bridge PostgreSQL. Ports 3101/3102 are never touched.
# Requires an owner-private secrets file (default $OUT_DIR/secrets.env, mode 0600 in 0700 dir;
# create with ./make-secrets.sh). Secrets are never printed or passed on the command line.
set -u
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$HERE/.p09-private}"
SECRETS_FILE="${P09_SECRETS_FILE:-$OUT_DIR/secrets.env}"
BENCH="/home/frappe/frappe-bench"
LABEL_TASK="ares.task=p09-live"
LABEL_PASS="ares.pass=p09-live"

KB_REF="killbill/killbill@sha256:e135615bd14f8ff52d258a4b6a936b4cd0276e30a874a7e2c4690f7a1e28f7f1"
KB_DB_REF="killbill/mariadb@sha256:ae4b7531c932b24e19bf48481865cae8af02a6cfce285bf3d10bffe8ea887d08"
LEDGER_REF="ghcr.io/formancehq/ledger@sha256:4d72bd5cbf0a83a0cce9b37ea96a376ba33197517e40b97d16c43c36753727df"
GATEWAY_REF="ghcr.io/formancehq/gateway@sha256:239926753312410ee9a602aa0bffe1e5c89cd340540a98a6df58694f3d6e4165"
ERPNEXT_BASE_REF="frappe/erpnext@sha256:12344f66d69c50183c6873a2cd0a20f0377b9e3945fde724e958a3ee43cb0fde"
ERP_DB_REF="mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8"
REDIS_REF="redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738"
PG_REF="postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d"
KB_APP_IMAGE="ares-p09-killbill-pinned:0.24.22-plugin-8.0.1"
ERP_APP_IMAGE="ares-p09-erpnext-pinned:v16.64.0-f16.66.0"
PLUGIN_JAR="$HERE/plugin/payment-test-plugin-8.0.1.jar"
PLUGIN_SHA256="abbe777d512eb7f7e11443bd073500ae35d4c618c841408a921f3277c8b32774"

NET="ares-p09-net"
KB_DB="ares-p09-kb-db"
KB_APP="ares-p09-kb-app"
FMT_DB="ares-p09-formance-db"
FMT_LEDGER="ares-p09-formance-ledger"
FMT_GW="ares-p09-formance-gateway"
ERP_DB="ares-p09-erp-db"
ERP_APP="ares-p09-erp-app"
BRIDGE_DB="ares-p09-bridge-db"
ERP_REDIS="ares-p09-erp-redis-cache ares-p09-erp-redis-queue ares-p09-erp-redis-socketio"
KB_PORT="${P09_KB_PORT:-18081}"
FMT_GW_PORT="${P09_FMT_GW_PORT:-18082}"
FMT_LEDGER_PORT="${P09_FMT_LEDGER_PORT:-18083}"
ERP_PORT="${P09_ERP_PORT:-18080}"
BRIDGE_PORT="${P09_BRIDGE_DB_PORT:-18084}"
PORTS="$ERP_PORT $KB_PORT $FMT_GW_PORT $FMT_LEDGER_PORT $BRIDGE_PORT"
OWNED_IMAGES="$OUT_DIR/owned-images.txt"

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "== $* =="; }

for p in $PORTS; do
  case "$p" in 3101|3102) die "reserved live-proof port $p";; esac
done
for tool in docker curl lsof python3 openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required command: $tool"
done

mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

[ -f "$SECRETS_FILE" ] || die "secrets file not found: $SECRETS_FILE (run ./make-secrets.sh)"
[ "$(cd "$(dirname "$SECRETS_FILE")" && mode_of .)" = "700" ] || die "secrets directory must be mode 0700"
[ "$(mode_of "$SECRETS_FILE")" = "600" ] || die "secrets file must be mode 0600"
set -a
# shellcheck disable=SC1090
. "$SECRETS_FILE"
set +a
for key in KB_MARIADB_ROOT_PASSWORD FORMANCE_DB_PASSWORD BRIDGE_DB_PASSWORD ERP_MARIADB_ROOT_PASSWORD ERP_DB_PASSWORD ERP_ADMIN_PASSWORD KB_ADMIN_PASSWORD KB_API_KEY KB_API_SECRET FORMANCE_TOKEN; do
  [ -n "${!key:-}" ] || die "missing $key in $SECRETS_FILE"
done

mkdir -p "$OUT_DIR/receipts" "$OUT_DIR/logs"
chmod 700 "$OUT_DIR"
: > "$OWNED_IMAGES"
chmod 600 "$OWNED_IMAGES"

for p in $PORTS; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then die "port $p already has a listener"; fi
done
if docker network inspect "$NET" >/dev/null 2>&1; then die "network $NET already exists"; fi
for c in "$KB_DB" "$KB_APP" "$FMT_DB" "$FMT_LEDGER" "$FMT_GW" "$ERP_DB" "$ERP_APP" "$BRIDGE_DB" $ERP_REDIS; do
  if docker container inspect "$c" >/dev/null 2>&1; then die "container $c already exists"; fi
done

record_image() {
  local ref="$1" id="$2"
  printf '%s|%s\n' "$ref" "$id" >> "$OWNED_IMAGES"
}

ensure_pinned_image() {
  local ref="$1" want="${2:-}" existed=0 got
  if docker image inspect "$ref" >/dev/null 2>&1; then existed=1; fi
  if [ "$existed" = "0" ]; then
    docker pull "$ref" >/dev/null || die "pull failed: $ref"
  fi
  got=$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null) || die "image inspect failed: $ref"
  if [ -n "$want" ] && [ "$got" != "$want" ]; then die "image ID mismatch for $ref: $got"; fi
  # Recorded so teardown removes this task's pinned images only when IDs still match.
  record_image "$ref" "$got"
  if [ "$existed" = "0" ]; then echo "pulled pinned image $ref"; else echo "reusing pinned image $ref ($got)"; fi
}

log "verify or pull pinned digest images"
[ -f "$PLUGIN_JAR" ] || die "missing plugin jar $PLUGIN_JAR"
actual_sha=$(sha256_of "$PLUGIN_JAR")
[ "$actual_sha" = "$PLUGIN_SHA256" ] || die "plugin jar SHA-256 mismatch: $actual_sha"
echo "plugin jar sha256 ok $PLUGIN_SHA256"
ensure_pinned_image "$KB_REF" "sha256:e135615bd14f8ff52d258a4b6a936b4cd0276e30a874a7e2c4690f7a1e28f7f1"
ensure_pinned_image "$KB_DB_REF" "sha256:ae4b7531c932b24e19bf48481865cae8af02a6cfce285bf3d10bffe8ea887d08"
ensure_pinned_image "$LEDGER_REF" "sha256:4d72bd5cbf0a83a0cce9b37ea96a376ba33197517e40b97d16c43c36753727df"
ensure_pinned_image "$GATEWAY_REF" "sha256:239926753312410ee9a602aa0bffe1e5c89cd340540a98a6df58694f3d6e4165"
ensure_pinned_image "$ERPNEXT_BASE_REF" "sha256:12344f66d69c50183c6873a2cd0a20f0377b9e3945fde724e958a3ee43cb0fde"
ensure_pinned_image "$ERP_DB_REF" "sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8"
ensure_pinned_image "$REDIS_REF" "sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738"
ensure_pinned_image "$PG_REF" "sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d"

log "build or reuse derived pinned images"
if ! docker image inspect "$KB_APP_IMAGE" >/dev/null 2>&1; then
  DOCKER_BUILDKIT=1 docker build -t "$KB_APP_IMAGE" -f "$HERE/Dockerfile.killbill" "$HERE" > "$OUT_DIR/logs/build-killbill.log" 2>&1 || die "derived Kill Bill image build failed"
  echo "built derived image $KB_APP_IMAGE"
fi
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.killbill"}}' "$KB_APP_IMAGE")" = "0.24.22" ] || die "derived Kill Bill label mismatch"
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.payment-test-plugin"}}' "$KB_APP_IMAGE")" = "8.0.1" ] || die "derived Kill Bill plugin label mismatch"
record_image "$KB_APP_IMAGE" "$(docker image inspect --format '{{.Id}}' "$KB_APP_IMAGE")"

if ! docker image inspect "$ERP_APP_IMAGE" >/dev/null 2>&1; then
  [ -d "$HERE/frappe" ] || die "pinned Frappe v16.66.0 source directory missing at $HERE/frappe"
  DOCKER_BUILDKIT=1 docker build -t "$ERP_APP_IMAGE" -f "$HERE/Dockerfile.erpnext" "$HERE" > "$OUT_DIR/logs/build-erpnext.log" 2>&1 || die "derived ERPNext image build failed"
  echo "built derived image $ERP_APP_IMAGE"
fi
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.frappe"}}' "$ERP_APP_IMAGE")" = "v16.66.0" ] || die "derived ERPNext Frappe label mismatch"
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.erpnext"}}' "$ERP_APP_IMAGE")" = "v16.64.0" ] || die "derived ERPNext label mismatch"
record_image "$ERP_APP_IMAGE" "$(docker image inspect --format '{{.Id}}' "$ERP_APP_IMAGE")"

log "start owned loopback network and databases"
docker network create --label "$LABEL_TASK" --label "$LABEL_PASS" "$NET" >/dev/null || die "network create failed"

run_owned() {
  docker run -d --network "$NET" --label "$LABEL_TASK" --label "$LABEL_PASS" "$@" >/dev/null
}

run_owned --name "$KB_DB" -e MARIADB_ROOT_PASSWORD="$KB_MARIADB_ROOT_PASSWORD" -e MYSQL_ROOT_PASSWORD="$KB_MARIADB_ROOT_PASSWORD" "$KB_DB_REF" || die "killbill db start failed"
for i in $(seq 1 60); do
  docker exec "$KB_DB" sh -lc 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-admin -h 127.0.0.1 --protocol=TCP -uroot ping --silent' >/dev/null 2>&1 && break
  [ "$i" = 60 ] && die "killbill database did not become ready"
  sleep 1
done

run_owned --name "$FMT_DB" -e POSTGRES_USER=ledger -e POSTGRES_PASSWORD="$FORMANCE_DB_PASSWORD" -e POSTGRES_DB=ledger "$PG_REF" || die "formance db start failed"
for i in $(seq 1 60); do
  docker exec "$FMT_DB" pg_isready -U ledger -d ledger >/dev/null 2>&1 && break
  [ "$i" = 60 ] && die "formance database did not become ready"
  sleep 1
done

run_owned --name "$ERP_DB" -e MARIADB_ROOT_PASSWORD="$ERP_MARIADB_ROOT_PASSWORD" "$ERP_DB_REF" || die "erpnext db start failed"
for i in $(seq 1 60); do
  docker exec "$ERP_DB" sh -lc 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-admin -h 127.0.0.1 --protocol=TCP -uroot ping --silent' >/dev/null 2>&1 && break
  [ "$i" = 60 ] && die "erpnext database did not become ready"
  sleep 1
done

run_owned --name "$BRIDGE_DB" -e POSTGRES_USER=bridge -e POSTGRES_PASSWORD="$BRIDGE_DB_PASSWORD" -e POSTGRES_DB=ares_bridge -p "127.0.0.1:${BRIDGE_PORT}:5432" "$PG_REF" || die "bridge db start failed"
for i in $(seq 1 60); do
  docker exec "$BRIDGE_DB" pg_isready -U bridge -d ares_bridge >/dev/null 2>&1 && break
  [ "$i" = 60 ] && die "bridge database did not become ready"
  sleep 1
done

for name in $ERP_REDIS; do
  run_owned --name "$name" "$REDIS_REF" redis-server --save "" --appendonly no || die "redis $name start failed"
done

log "apply Payment Test 8.0.1 plugin DDL to Kill Bill database"
python3 - "$PLUGIN_JAR" "$OUT_DIR/logs/payment-test-plugin-ddl.sql" <<'PY' || die "plugin ddl extract failed"
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as jar, open(sys.argv[2], "wb") as out:
    out.write(jar.read("ddl.sql"))
PY
# The database container already holds MARIADB_ROOT_PASSWORD in its own env;
# read it inside the container so it never appears in docker exec argv.
existing=$(docker exec "$KB_DB" sh -lc 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -h 127.0.0.1 --protocol=TCP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='"'"'killbill'"'"' AND table_name='"'"'testpayment_responses'"'"'"' 2>/dev/null || echo 0)
if [ "$existing" = "0" ]; then
  docker exec -i "$KB_DB" sh -lc 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -h 127.0.0.1 --protocol=TCP -uroot killbill' < "$OUT_DIR/logs/payment-test-plugin-ddl.sql" > "$OUT_DIR/logs/killbill-plugin-ddl.log" 2>&1 || die "plugin DDL apply failed"
else
  echo "plugin tables already present; skipping DDL" > "$OUT_DIR/logs/killbill-plugin-ddl.log"
fi

log "start Kill Bill 0.24.22 + Payment Test 8.0.1"
run_owned --name "$KB_APP" \
  -p "127.0.0.1:${KB_PORT}:8080" \
  -e JAVA_OPTS="-Dkillbill.server.rbac=false" \
  -e KB_ADMIN_PASSWORD="$KB_ADMIN_PASSWORD" \
  -e KB_org_killbill_dao_url="jdbc:mysql://ares-p09-kb-db:3306/killbill?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC" \
  -e KB_org_killbill_dao_user=root \
  -e KB_org_killbill_dao_password="$KB_MARIADB_ROOT_PASSWORD" \
  -e KB_org_killbill_billing_osgi_dao_url="jdbc:mysql://ares-p09-kb-db:3306/killbill?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC" \
  -e KB_org_killbill_billing_osgi_dao_user=root \
  -e KB_org_killbill_billing_osgi_dao_password="$KB_MARIADB_ROOT_PASSWORD" \
  -e KB_org_killbill_server_baseUrl="http://127.0.0.1:${KB_PORT}" \
  -e KB_org_killbill_payment_retry_days="3650,3650,3650" \
  -e KB_org_killbill_payment_failure_retry_max_attempts="0" \
  -e KB_org_killbill_payment_janitor_unknown_retries="3650d" \
  -e KB_org_killbill_payment_janitor_pending_retries="3650d" \
  -e KILLBILL_METRICS_INFLUXDB=false \
  "$KB_APP_IMAGE" || die "killbill app start failed"

log "start Formance Ledger v2.4.12 + gateway"
run_owned --name "$FMT_LEDGER" \
  -p "127.0.0.1:${FMT_LEDGER_PORT}:3068" \
  "$LEDGER_REF" serve \
  --postgres-uri "postgresql://ledger:${FORMANCE_DB_PASSWORD}@ares-p09-formance-db:5432/ledger?sslmode=disable" \
  --auto-upgrade --experimental-features || die "formance ledger start failed"
run_owned --name "$FMT_GW" \
  -p "127.0.0.1:${FMT_GW_PORT}:80" \
  -v "$HERE/formance/Caddyfile:/etc/caddy/Caddyfile:ro" \
  "$GATEWAY_REF" || die "formance gateway start failed"

log "start operator ERPNext v16.64.0 bench container"
run_owned --name "$ERP_APP" -p "127.0.0.1:${ERP_PORT}:8000" "$ERP_APP_IMAGE" sleep infinity || die "erpnext app start failed"
sleep 2

log "configure shared Redis and repair pinned Frappe metadata"
docker exec "$ERP_APP" bash -lc "cd $BENCH && bench set-config -g redis_cache redis://ares-p09-erp-redis-cache:6379 && bench set-config -g redis_queue redis://ares-p09-erp-redis-queue:6379 && bench set-config -g redis_socketio redis://ares-p09-erp-redis-socketio:6379 && bench set-config -g developer_mode 0" > "$OUT_DIR/logs/erp-common-config.log" 2>&1 || die "common site config failed"
docker exec "$ERP_APP" bash -lc "cd $BENCH && timeout 120 uv pip install --python env/bin/python --no-deps -e $BENCH/apps/frappe >/dev/null" > "$OUT_DIR/logs/erp-editable-install.log" 2>&1 || die "Frappe editable install refresh failed"
docker exec "$ERP_APP" bash -lc "cd $BENCH && ./env/bin/python - <<'PY'
import json
from importlib.metadata import version
apps_path = '$BENCH/sites/apps.json'
with open(apps_path) as fh:
    apps = json.load(fh)
apps['frappe']['version'] = version('frappe')
apps['frappe']['resolution'] = {'commit_hash': 'e3c5247fffaa20697c84d6acbda7e3d493c01d21', 'branch': 'v16.66.0'}
apps['erpnext']['version'] = version('erpnext')
with open(apps_path, 'w') as fh:
    json.dump(apps, fh, indent=4)
PY" > "$OUT_DIR/logs/erp-apps-json.log" 2>&1 || die "apps.json pin repair failed"

docker exec --user root "$ERP_APP" bash -lc "mkdir -p $BENCH/p09 && chown 1000:0 $BENCH/p09" || die "bench script directory setup failed"
docker cp "$HERE/seed-setup.py" "$ERP_APP:$BENCH/p09/seed-setup.py" || die "copy seed-setup.py failed"
docker cp "$HERE/seed-erp.py" "$ERP_APP:$BENCH/p09/seed-erp.py" || die "copy seed-erp.py failed"
docker cp "$HERE/runtime-readback.py" "$ERP_APP:$BENCH/p09/runtime-readback.py" || die "copy runtime-readback.py failed"
docker exec --user root "$ERP_APP" bash -lc "chown -R 1000:0 $BENCH/p09" || die "bench script ownership setup failed"

log "create operator site copperline-operator"
# Secrets travel over stdin as NUL-delimited fields; never in docker exec -e argv.
{
  printf '%s\0' "$ERP_DB_PASSWORD" "$ERP_ADMIN_PASSWORD" "$ERP_MARIADB_ROOT_PASSWORD"
} | docker exec -i -w "$BENCH" "$ERP_APP" \
  bash -lc 'IFS= read -r -d "" DB_PASSWORD; IFS= read -r -d "" ADMIN_PASSWORD; IFS= read -r -d "" MARIADB_ROOT_PASSWORD
    export DB_PASSWORD ADMIN_PASSWORD MARIADB_ROOT_PASSWORD
    bench new-site copperline-operator --db-type mariadb --db-name copperline_operator --db-password "$DB_PASSWORD" --db-host ares-p09-erp-db --db-port 3306 --mariadb-root-username root --mariadb-root-password "$MARIADB_ROOT_PASSWORD" --admin-password "$ADMIN_PASSWORD" --install-app erpnext' \
  > "$OUT_DIR/logs/site-create-copperline-operator.log" 2>&1 || die "site create failed (see logs/site-create-copperline-operator.log)"
docker exec "$ERP_APP" bash -lc "cd $BENCH && bench --site copperline-operator set-config developer_mode 0" > "$OUT_DIR/logs/erp-site-config.log" 2>&1 || die "site config failed"

log "run ERPNext setup wizard"
docker exec -w "$BENCH" "$ERP_APP" ./env/bin/python p09/seed-setup.py copperline-operator "Copperline Financial Technologies" CFT "Copperline Synthetic Bank" \
  > "$OUT_DIR/logs/seed-setup-copperline-operator.log" 2>&1 || die "setup wizard failed (see logs/seed-setup-copperline-operator.log)"
docker cp "$ERP_APP:$BENCH/p09/seed-setup-copperline-operator.json" "$OUT_DIR/receipts/seed-setup-copperline-operator.json" >/dev/null || die "copy setup receipt failed"

log "start gunicorn for copperline-operator"
docker exec -d "$ERP_APP" bash -lc "cd $BENCH && PYTHONPATH=\$PWD/apps/frappe:\$PWD/apps/erpnext SITES_PATH=\$PWD/sites ./env/bin/gunicorn --chdir apps/frappe --bind 0.0.0.0:8000 --workers 1 --threads 4 --timeout 120 --access-logfile $BENCH/logs/gunicorn-access.log --error-logfile $BENCH/logs/gunicorn-error.log --pid $BENCH/logs/gunicorn.pid frappe.app:application > $BENCH/logs/gunicorn.out 2>&1" || die "gunicorn start failed"

wait_http() {
  local name="$1" url="$2" tries="$3" ok_codes="$4" i code
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 4 "$url" 2>/dev/null || true)
    case " $ok_codes " in *" $code "*) echo "$name ready (HTTP $code)"; return 0;; esac
    sleep 2
  done
  return 1
}

log "wait for Kill Bill"
if ! wait_http killbill "http://127.0.0.1:${KB_PORT}/1.0/kb/accounts?externalKey=p09-readiness" 90 "200 400 401 404"; then
  docker logs --tail 120 "$KB_APP" > "$OUT_DIR/logs/killbill-startup-failure.log" 2>&1 || true
  die "Kill Bill did not become ready (see logs/killbill-startup-failure.log)"
fi

log "wait for Formance ledger and gateway"
if ! wait_http formance-ledger "http://127.0.0.1:${FMT_LEDGER_PORT}/_healthcheck" 90 "200"; then
  docker logs --tail 120 "$FMT_LEDGER" > "$OUT_DIR/logs/formance-startup-failure.log" 2>&1 || true
  die "Formance ledger did not become ready (see logs/formance-startup-failure.log)"
fi
if ! wait_http formance-gateway "http://127.0.0.1:${FMT_GW_PORT}/api/ledger/_healthcheck" 30 "200"; then
  docker logs --tail 120 "$FMT_GW" > "$OUT_DIR/logs/formance-gateway-startup-failure.log" 2>&1 || true
  die "Formance gateway did not become ready (see logs/formance-gateway-startup-failure.log)"
fi

log "wait for ERPNext gunicorn"
ready=0
for i in $(seq 1 30); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 4 -H "Host: copperline-operator" "http://127.0.0.1:${ERP_PORT}/api/method/ping" 2>/dev/null || true)
  if [ "$code" = "200" ]; then ready=1; break; fi
  sleep 2
done
if [ "$ready" != "1" ]; then
  docker exec "$ERP_APP" bash -lc "tail -60 $BENCH/logs/gunicorn.out 2>/dev/null; tail -60 $BENCH/logs/gunicorn-error.log 2>/dev/null" > "$OUT_DIR/logs/erpnext-gunicorn-failure.log" 2>&1 || true
  die "ERPNext gunicorn did not answer (see logs/erpnext-gunicorn-failure.log)"
fi
echo "erpnext ready (HTTP 200 ping)"

cat > "$OUT_DIR/p09.env" <<EOF
P09_NET=$NET
P09_KB_PORT=$KB_PORT
P09_FMT_GW_PORT=$FMT_GW_PORT
P09_FMT_LEDGER_PORT=$FMT_LEDGER_PORT
P09_ERP_PORT=$ERP_PORT
P09_BRIDGE_DB_PORT=$BRIDGE_PORT
P09_KB_CONTAINER=$KB_APP
P09_KB_DB_CONTAINER=$KB_DB
P09_FMT_GW_CONTAINER=$FMT_GW
P09_FMT_LEDGER_CONTAINER=$FMT_LEDGER
P09_FMT_DB_CONTAINER=$FMT_DB
P09_ERP_APP_CONTAINER=$ERP_APP
P09_ERP_DB_CONTAINER=$ERP_DB
P09_BRIDGE_DB_CONTAINER=$BRIDGE_DB
P09_OWNED_IMAGE_RECORD=$OWNED_IMAGES
EOF
chmod 600 "$OUT_DIR/p09.env"

python3 - "$OUT_DIR" <<'PY' || die "pin receipt write failed"
import json, pathlib, sys
out = pathlib.Path(sys.argv[1])
pins = {
    "components": [
        {"component": "Kill Bill", "pin": "0.24.22", "image": "killbill/killbill@sha256:e135615bd14f8ff52d258a4b6a936b4cd0276e30a874a7e2c4690f7a1e28f7f1", "source": "Docker Hub killbill/killbill, pulled by immutable digest", "theme": "private synthetic lab tenant only"},
        {"component": "Payment Test plugin", "pin": "8.0.1", "artifact": "https://repo1.maven.org/maven2/org/kill-bill/billing/plugin/java/payment-test-plugin/8.0.1/payment-test-plugin-8.0.1.jar", "sha256": "abbe777d512eb7f7e11443bd073500ae35d4c618c841408a921f3277c8b32774", "compatibility": "8.x.y for Kill Bill 0.24.z"},
        {"component": "Kill Bill MariaDB", "pin": "killbill/mariadb image", "image": "killbill/mariadb@sha256:ae4b7531c932b24e19bf48481865cae8af02a6cfce285bf3d10bffe8ea887d08", "source": "Docker Hub killbill/mariadb, pulled by immutable digest"},
        {"component": "Formance Stack", "pin": "v3.2.11", "note": "release set containing Ledger v2.4.12; Ledger v2 API only"},
        {"component": "Formance Ledger", "pin": "v2.4.12", "image": "ghcr.io/formancehq/ledger@sha256:4d72bd5cbf0a83a0cce9b37ea96a376ba33197517e40b97d16c43c36753727df", "source": "ghcr.io/formancehq/ledger, pulled by immutable digest"},
        {"component": "Formance Gateway", "pin": "v3.2.11", "image": "ghcr.io/formancehq/gateway@sha256:239926753312410ee9a602aa0bffe1e5c89cd340540a98a6df58694f3d6e4165", "source": "ghcr.io/formancehq/gateway, pulled by immutable digest"},
        {"component": "Formance PostgreSQL", "image": "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d", "source": "Docker Hub postgres, pulled by immutable digest"},
        {"component": "ERPNext", "pin": "v16.64.0", "commit": "d22758970c61af330a666f1e2720eb8ed78750c4", "base_image": "frappe/erpnext@sha256:12344f66d69c50183c6873a2cd0a20f0377b9e3945fde724e958a3ee43cb0fde", "source": "Docker Hub frappe/erpnext, pulled by immutable digest; derived image overlays pinned Frappe source", "theme": "operator site only; Python 3.14 belongs to this separate ERPNext bench"},
        {"component": "Frappe", "pin": "v16.66.0", "commit": "e3c5247fffaa20697c84d6acbda7e3d493c01d21", "source": "pinned Frappe source overlay in Dockerfile.erpnext"},
        {"component": "ERPNext MariaDB", "image": "mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8", "source": "Docker Hub mariadb, pulled by immutable digest"},
        {"component": "ERPNext Redis", "image": "redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738", "source": "Docker Hub redis, pulled by immutable digest"},
        {"component": "Bridge PostgreSQL", "image": "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d", "source": "Docker Hub postgres, pulled by immutable digest"}
    ],
    "derived_images": ["ares-p09-killbill-pinned:0.24.22-plugin-8.0.1", "ares-p09-erpnext-pinned:v16.64.0-f16.66.0"],
    "killbill_runtime_retry_config": {
        "org.killbill.payment.retry.days": "3650,3650,3650",
        "org.killbill.payment.failure.retry.max.attempts": "0",
        "org.killbill.payment.janitor.unknown.retries": "3650d",
        "org.killbill.payment.janitor.pending.retries": "3650d",
        "note": "No unplanned background retry/Janitor attempt inside the lab window; plugin global configure endpoint is never used or exposed."
    },
    "killbill_runtime_rbac": {
        "jvm_system_property": "killbill.server.rbac=false",
        "note": "Kill Bill 0.24.22 enables Shiro HTTP Basic RBAC on /1.0/kb/** by default; the bridge contract authenticates with the tenant X-Killbill-ApiKey/X-Killbill-ApiSecret headers via TenantFilter, which stays enforced when RBAC is disabled. No JAX-RS resource carries @RequiresPermissions annotations."
    }
}
(out / "receipts" / "pins.json").write_text(json.dumps(pins, indent=2) + "\n")
PY

python3 - "$OUT_DIR" <<'PY' || die "container receipt write failed"
import json, pathlib, subprocess, sys
out = pathlib.Path(sys.argv[1])
names = ["ares-p09-kb-db", "ares-p09-kb-app", "ares-p09-formance-db", "ares-p09-formance-ledger",
         "ares-p09-formance-gateway", "ares-p09-erp-db", "ares-p09-erp-app",
         "ares-p09-erp-redis-cache", "ares-p09-erp-redis-queue", "ares-p09-erp-redis-socketio",
         "ares-p09-bridge-db"]
rows = []
for name in names:
    fmt = '{{.Id}}|{{.Name}}|{{.Config.Image}}|{{json .Config.Labels}}|{{json .NetworkSettings.Ports}}|{{.State.Status}}'
    raw = subprocess.run(["docker", "inspect", "--format", fmt, name], check=True, capture_output=True, text=True).stdout.strip()
    cid, cname, image, labels, ports, status = raw.split("|", 5)
    rows.append({"name": cname, "container_id": cid, "image": image, "labels": json.loads(labels),
                 "ports": json.loads(ports), "status": status})
(out / "receipts" / "containers.json").write_text(json.dumps({"network": "ares-p09-net", "containers": rows}, indent=2) + "\n")
PY
chmod 600 "$OUT_DIR/receipts/pins.json" "$OUT_DIR/receipts/containers.json"

echo "READY p09 lab on loopback ports 18080 ERPNext, 18081 Kill Bill, 18082 Formance gateway, 18083 Formance ledger, 18084 bridge DB"
echo "Next: ./seed.sh (owner-private output under $OUT_DIR; no secrets printed)"
