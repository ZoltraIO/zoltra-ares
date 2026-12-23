#!/usr/bin/env bash
# Provision a disposable P03 three-site ERPNext bench on one pinned image:
#   org-a               -> company "Org A Customer Books"      (database org_a)
#   org-b               -> company "Org B Customer Books"      (database org_b)
#   copperline-operator -> company "Copperline Financial Technologies" (database copperline_operator)
#
# Loopback-only: binds 127.0.0.1:${P03_BIND_PORT:-18080}. No public port.
# Requires an operator-owned secrets file (mode 0600 inside a 0700 directory, default
# $OUT_DIR/secrets.env) containing:
#   MARIADB_ROOT_PASSWORD, ORG_A_DB_PASSWORD, ORG_A_ADMIN_PASSWORD,
#   ORG_B_DB_PASSWORD, ORG_B_ADMIN_PASSWORD, OPERATOR_DB_PASSWORD, OPERATOR_ADMIN_PASSWORD
# Never pass secrets on the command line or write them into logs.
set -u
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
OUT_DIR="${P03_OUTPUT_DIR:-$HERE/.p03-private}"
SECRETS_FILE="${P03_SECRETS_FILE:-$OUT_DIR/secrets.env}"
BIND_PORT="${P03_BIND_PORT:-18080}"
APP_IMAGE="ares-p03-erpnext-pinned:v16.64.0-f16.66.0"
BASE_IMAGE="frappe/erpnext:v16.64.0"
# Official Docker Hub tag digests observed 2026-12-22; both tags were re-pushed
# upstream (erpnext 2026-12-22, redis 2026-12-19) after earlier pins were recorded.
BASE_ID="sha256:84fe6a72aad9f0c43dd3244c6e8c49365cee34c8f193b5d42ab2121a757b0a00"
MARIADB_IMAGE="mariadb:11.8"
MARIADB_ID="sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8"
REDIS_IMAGE="redis:7"
REDIS_ID="sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669"
NET="ares-p03-three-net"
APP="ares-p03-three-app"
DB="ares-p03-three-db"
BENCH="/home/frappe/frappe-bench"
OWNED_IMAGES="$OUT_DIR/owned-images.txt"

die() { echo "ERROR: $*" >&2; exit 1; }

case "$BIND_PORT" in
  ''|*[!0-9]*) die "P03_BIND_PORT must be a numeric TCP port" ;;
esac
if [ "$BIND_PORT" = "3101" ] || [ "$BIND_PORT" = "3102" ]; then
  die "ports 3101 and 3102 are reserved live-proof ports"
fi

file_mode() {
  # GNU stat (Linux lab hosts) and BSD stat (macOS workstations) differ on -f/-c.
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}
[ -f "$SECRETS_FILE" ] || die "secrets file not found: $SECRETS_FILE"
[ "$(file_mode "$(dirname "$SECRETS_FILE")")" = "700" ] || die "secrets directory must be mode 0700"
[ "$(file_mode "$SECRETS_FILE")" = "600" ] || die "secrets file must be mode 0600"
set -a
# shellcheck disable=SC1090
. "$SECRETS_FILE"
set +a
for key in MARIADB_ROOT_PASSWORD ORG_A_DB_PASSWORD ORG_A_ADMIN_PASSWORD ORG_B_DB_PASSWORD ORG_B_ADMIN_PASSWORD OPERATOR_DB_PASSWORD OPERATOR_ADMIN_PASSWORD; do
  [ -n "${!key:-}" ] || die "missing $key in $SECRETS_FILE"
done

for tool in docker curl lsof python3; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required command: $tool"
done

mkdir -p "$OUT_DIR/receipts" "$OUT_DIR/logs"
chmod 700 "$OUT_DIR"
: > "$OWNED_IMAGES"
chmod 600 "$OWNED_IMAGES"

if lsof -nP -iTCP:"$BIND_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  die "port $BIND_PORT already has a listener"
fi
if docker network inspect "$NET" >/dev/null 2>&1; then
  die "network $NET already exists"
fi
for c in "$DB" "$APP" ares-p03-three-redis-cache ares-p03-three-redis-queue ares-p03-three-redis-socketio; do
  if docker container inspect "$c" >/dev/null 2>&1; then
    die "container $c already exists"
  fi
done

ensure_pinned_image() {
  local ref="$1" want="$2" existed=0 got
  if docker image inspect "$ref" >/dev/null 2>&1; then
    existed=1
  fi
  if [ "$existed" = "0" ]; then
    docker pull "$ref" >/dev/null || die "pull failed: $ref"
  fi
  got=$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null) || die "image inspect failed: $ref"
  [ "$got" = "$want" ] || die "image digest mismatch for $ref: $got"
  if [ "$existed" = "0" ]; then
    printf '%s|%s\n' "$ref" "$got" >> "$OWNED_IMAGES"
    echo "pulled new pinned image $ref"
  else
    echo "reusing existing pinned image $ref"
  fi
}

echo "== verify or pull pinned base images =="
ensure_pinned_image "$BASE_IMAGE" "$BASE_ID"
ensure_pinned_image "$MARIADB_IMAGE" "$MARIADB_ID"
ensure_pinned_image "$REDIS_IMAGE" "$REDIS_ID"

if ! docker image inspect "$APP_IMAGE" >/dev/null 2>&1; then
  [ -d "$HERE/frappe" ] || die "pinned Frappe v16.66.0 source directory missing at $HERE/frappe"
  echo "== build derived pinned ERPNext/Frappe image =="
  DOCKER_BUILDKIT=1 docker build -t "$APP_IMAGE" -f "$HERE/Dockerfile" "$HERE" >/dev/null || die "derived image build failed"
  got=$(docker image inspect --format '{{.Id}}' "$APP_IMAGE" 2>/dev/null) || die "derived image inspect failed"
  printf '%s|%s\n' "$APP_IMAGE" "$got" >> "$OWNED_IMAGES"
  echo "built derived image $APP_IMAGE"
else
  echo "reusing existing derived image $APP_IMAGE"
fi
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.frappe"}}' "$APP_IMAGE")" = "v16.66.0" ] || die "derived image Frappe pin label mismatch"
[ "$(docker image inspect --format '{{index .Config.Labels "ares.pin.erpnext"}}' "$APP_IMAGE")" = "v16.64.0" ] || die "derived image ERPNext pin label mismatch"

echo "== start owned loopback stack =="
docker network create --label ares.task=p03-three-site --label ares.pass=p03-three-site "$NET" >/dev/null || die "network create failed"
docker run -d --name "$DB" --network "$NET" \
  --label ares.task=p03-three-site --label ares.pass=p03-three-site \
  -e MARIADB_ROOT_PASSWORD="$MARIADB_ROOT_PASSWORD" "$MARIADB_ID" >/dev/null || die "database container start failed"
for i in $(seq 1 60); do
  if docker exec "$DB" sh -lc 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-admin -uroot ping --silent' >/dev/null 2>&1; then
    break
  fi
  [ "$i" = 60 ] && die "database did not become ready"
  sleep 1
done
for name in redis-cache redis-queue redis-socketio; do
  docker run -d --name "ares-p03-three-$name" --network "$NET" \
    --label ares.task=p03-three-site --label ares.pass=p03-three-site \
    "$REDIS_ID" redis-server --save "" --appendonly no >/dev/null || die "redis $name start failed"
done
docker run -d --name "$APP" --network "$NET" \
  --label ares.task=p03-three-site --label ares.pass=p03-three-site \
  -p "127.0.0.1:${BIND_PORT}:8000" "$APP_IMAGE" sleep infinity >/dev/null || die "app container start failed"
sleep 2

echo "== configure shared Redis and repair pinned Frappe metadata =="
docker exec "$APP" bash -lc "cd $BENCH && bench set-config -g redis_cache redis://ares-p03-three-redis-cache:6379 && bench set-config -g redis_queue redis://ares-p03-three-redis-queue:6379 && bench set-config -g redis_socketio redis://ares-p03-three-redis-socketio:6379 && bench set-config -g developer_mode 0" >/dev/null || die "common site config failed"
docker exec "$APP" bash -lc "cd $BENCH && timeout 120 uv pip install --python env/bin/python --no-deps -e $BENCH/apps/frappe >/dev/null" || die "Frappe editable install refresh failed"
docker exec "$APP" bash -lc "cd $BENCH && ./env/bin/python - <<'PY'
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
PY" || die "apps.json pin repair failed"

docker exec --user root "$APP" bash -lc "mkdir -p $BENCH/p03 && chown 1000:0 $BENCH/p03" || die "bench script directory setup failed"
docker cp "$HERE/seed-setup.py" "$APP:$BENCH/p03/seed-setup.py" || die "copy seed-setup.py failed"
docker cp "$HERE/seed-site.py" "$APP:$BENCH/p03/seed-site.py" || die "copy seed-site.py failed"
docker cp "$HERE/runtime-readback.py" "$APP:$BENCH/p03/runtime-readback.py" || die "copy runtime-readback.py failed"
docker exec --user root "$APP" bash -lc "chown -R 1000:0 $BENCH/p03" || die "bench script ownership setup failed"

create_site() {
  local site="$1" db="$2" dbpw="$3" adminpw="$4"
  if docker exec "$APP" test -d "$BENCH/sites/$site"; then
    echo "site $site already exists; skipping create"
    return 0
  fi
  echo "== create site $site (database $db) =="
  # Secrets travel over stdin as NUL-delimited fields; never in docker exec -e
  # argv or environment metadata visible outside the container.
  {
    printf '%s\0' "$dbpw" "$adminpw" "$MARIADB_ROOT_PASSWORD"
  } | docker exec -i -w "$BENCH" "$APP" \
    bash -lc 'IFS= read -r -d "" DB_PASSWORD; IFS= read -r -d "" ADMIN_PASSWORD; IFS= read -r -d "" MARIADB_ROOT_PASSWORD
      export DB_PASSWORD ADMIN_PASSWORD MARIADB_ROOT_PASSWORD
      bench new-site "$1" --db-type mariadb --db-name "$2" --db-password "$DB_PASSWORD" --db-host ares-p03-three-db --db-port 3306 --mariadb-root-username root --mariadb-root-password "$MARIADB_ROOT_PASSWORD" --admin-password "$ADMIN_PASSWORD" --install-app erpnext' _ "$site" "$db" \
    > "$OUT_DIR/logs/site-create-$site.log" 2>&1 || die "site create failed for $site (see $OUT_DIR/logs/site-create-$site.log)"
  docker exec "$APP" bash -lc "cd $BENCH && bench --site '$site' set-config developer_mode 0" >/dev/null || die "site config failed for $site"
}

create_site org-a org_a "$ORG_A_DB_PASSWORD" "$ORG_A_ADMIN_PASSWORD"
create_site org-b org_b "$ORG_B_DB_PASSWORD" "$ORG_B_ADMIN_PASSWORD"
create_site copperline-operator copperline_operator "$OPERATOR_DB_PASSWORD" "$OPERATOR_ADMIN_PASSWORD"

run_setup() {
  local site="$1" company="$2" abbr="$3" bank="$4"
  echo "== setup wizard $site =="
  docker exec -w "$BENCH" "$APP" ./env/bin/python p03/seed-setup.py "$site" "$company" "$abbr" "$bank" \
    > "$OUT_DIR/logs/seed-setup-$site.log" 2>&1 || die "setup wizard failed for $site (see $OUT_DIR/logs/seed-setup-$site.log)"
  docker cp "$APP:$BENCH/p03/seed-setup-$site.json" "$OUT_DIR/receipts/seed-setup-$site.json" >/dev/null || die "copy setup receipt failed for $site"
}

run_seed() {
  local kind="$1"
  echo "== seed $kind =="
  docker exec -w "$BENCH" "$APP" ./env/bin/python p03/seed-site.py "$kind" \
    > "$OUT_DIR/logs/seed-$kind.log" 2>&1 || die "seed failed for $kind (see $OUT_DIR/logs/seed-$kind.log)"
  docker cp "$APP:$BENCH/p03/tokens-$kind.json" "$OUT_DIR/tokens-$kind.json" >/dev/null || die "copy tokens failed for $kind"
  docker cp "$APP:$BENCH/p03/seed-$kind.json" "$OUT_DIR/receipts/seed-$kind.json" >/dev/null || die "copy seed receipt failed for $kind"
  chmod 600 "$OUT_DIR/tokens-$kind.json"
}

run_setup org-a "Org A Customer Books" OGA "Org A Synthetic Bank"
run_setup org-b "Org B Customer Books" OGB "Org B Synthetic Bank"
run_setup copperline-operator "Copperline Financial Technologies" CFT "Copperline Synthetic Bank"
run_seed org-a
run_seed org-b
run_seed copperline-operator

python3 - "$OUT_DIR" <<'PY' || die "token combination failed"
import json, os, pathlib, sys
out = pathlib.Path(sys.argv[1])
combined = {}
for kind in ("org-a", "org-b", "copperline-operator"):
    data = json.loads((out / f"tokens-{kind}.json").read_text())
    for email, entry in data.items():
        combined[email] = {"site": kind, "api_key": entry["api_key"], "api_secret": entry["api_secret"]}
target = out / "tokens.json"
target.write_text(json.dumps(combined, indent=2) + "\n")
os.chmod(target, 0o600)
print(f"combined_tokens_actors={len(combined)}")
PY

echo "== runtime readback =="
docker exec -w "$BENCH" "$APP" ./env/bin/python p03/runtime-readback.py || die "runtime readback failed"
docker cp "$APP:$BENCH/p03/runtime-readback.json" "$OUT_DIR/receipts/runtime-readback.json" >/dev/null || die "copy runtime readback failed"

echo "== start gunicorn (single bench process serving all three sites by Host header) =="
docker exec -d "$APP" bash -lc "cd $BENCH && PYTHONPATH=\$PWD/apps/frappe:\$PWD/apps/erpnext SITES_PATH=\$PWD/sites ./env/bin/gunicorn --chdir apps/frappe --bind 0.0.0.0:8000 --workers 1 --threads 4 --timeout 120 --access-logfile $BENCH/logs/gunicorn-access.log --error-logfile $BENCH/logs/gunicorn-error.log --pid $BENCH/logs/gunicorn.pid frappe.app:application > $BENCH/logs/gunicorn.out 2>&1" || die "gunicorn start failed"
ready=0
for _ in $(seq 1 30); do
  ok=1
  for site in org-a org-b copperline-operator; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 4 -H "Host: $site" "http://127.0.0.1:${BIND_PORT}/api/method/ping" 2>/dev/null || true)
    [ "$code" = "200" ] || ok=0
  done
  if [ "$ok" = "1" ]; then ready=1; break; fi
  sleep 2
done
if [ "$ready" != "1" ]; then
  docker exec "$APP" bash -lc "tail -60 $BENCH/logs/gunicorn.out 2>/dev/null; tail -60 $BENCH/logs/gunicorn-error.log 2>/dev/null" || true
  die "gunicorn did not answer for all three sites"
fi

echo "READY http://127.0.0.1:${BIND_PORT} (Host: org-a | org-b | copperline-operator)"
echo "Tokens and receipts are under $OUT_DIR (mode 0700; token files mode 0600). No secrets were printed."
