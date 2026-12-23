#!/usr/bin/env bash
# Independent readback of the seeded P09 live lab. Produces receipts under $OUT_DIR/receipts:
#   - runtime-readback.json  (Frappe/ERPNext runtime, pins, permissions, accounts)
#   - stack-readback.json    (Kill Bill accounts/invoices, Formance ledger/transactions,
#                             operator ERPNext API state, bridge PostgreSQL tables)
#   - containers.json / images.json (live Docker identities of the owned stack)
# Never prints secrets. Exit non-zero if any readback check fails.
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
[ -f "$ENV_FILE" ] || die "environment file not found: $ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$SECRETS_FILE"
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

ERP_APP="${P09_ERP_APP_CONTAINER:-ares-p09-erp-app}"
KB_PORT="${P09_KB_PORT:-18081}"
FMT_GW_PORT="${P09_FMT_GW_PORT:-18082}"
ERP_PORT="${P09_ERP_PORT:-18080}"
BRIDGE_PORT="${P09_BRIDGE_DB_PORT:-18084}"

log "ERPNext runtime readback"
docker exec -w "$BENCH" "$ERP_APP" ./env/bin/python p09/runtime-readback.py > "$OUT_DIR/logs/runtime-readback.log" 2>&1 \
  || die "ERPNext runtime readback failed (see logs/runtime-readback.log)"
docker cp "$ERP_APP:$BENCH/p09/runtime-readback.json" "$OUT_DIR/receipts/runtime-readback.json" >/dev/null || die "copy runtime readback failed"
chmod 600 "$OUT_DIR/receipts/runtime-readback.json"
echo "runtime readback ok"

log "stack readback (Kill Bill, Formance Ledger v2, ERPNext API, bridge PostgreSQL)"
P09_OUT_DIR="$OUT_DIR" P09_KB_PORT="$KB_PORT" P09_FMT_GW_PORT="$FMT_GW_PORT" P09_ERP_PORT="$ERP_PORT" P09_BRIDGE_DB_PORT="$BRIDGE_PORT" \
  node "$HERE/readback-stack.mjs" > "$OUT_DIR/receipts/stack-readback.json" 2> "$OUT_DIR/logs/stack-readback.err" \
  || die "stack readback failed (see receipts/stack-readback.json and logs/stack-readback.err)"
rm_err="$OUT_DIR/logs/stack-readback.err"
[ -s "$rm_err" ] || [ ! -f "$rm_err" ] || true
echo "stack readback ok"

log "live Docker container and image readback"
python3 - "$OUT_DIR" <<'PY' || die "container readback failed"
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

image_records = []
for ref in ["killbill/killbill@sha256:e135615bd14f8ff52d258a4b6a936b4cd0276e30a874a7e2c4690f7a1e28f7f1",
            "killbill/mariadb@sha256:ae4b7531c932b24e19bf48481865cae8af02a6cfce285bf3d10bffe8ea887d08",
            "ghcr.io/formancehq/ledger@sha256:4d72bd5cbf0a83a0cce9b37ea96a376ba33197517e40b97d16c43c36753727df",
            "ghcr.io/formancehq/gateway@sha256:239926753312410ee9a602aa0bffe1e5c89cd340540a98a6df58694f3d6e4165",
            "frappe/erpnext@sha256:12344f66d69c50183c6873a2cd0a20f0377b9e3945fde724e958a3ee43cb0fde",
            "mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8",
            "redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738",
            "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d",
            "ares-p09-killbill-pinned:0.24.22-plugin-8.0.1",
            "ares-p09-erpnext-pinned:v16.64.0-f16.66.0"]:
    p = subprocess.run(["docker", "image", "inspect", ref],
                       capture_output=True, text=True)
    if p.returncode != 0:
        image_records.append({"ref": ref, "present": False})
        continue
    rec = json.loads(p.stdout)[0]
    image_records.append({"ref": ref, "present": True, "id": rec.get("Id"),
                          "labels": (rec.get("Config") or {}).get("Labels") or {},
                          "repo_digests": rec.get("RepoDigests") or []})
(out / "receipts" / "images.json").write_text(json.dumps({"images": image_records}, indent=2) + "\n")
print(json.dumps({"containers": len(rows), "images_present": sum(1 for i in image_records if i["present"])}))
PY
chmod 600 "$OUT_DIR/receipts/containers.json" "$OUT_DIR/receipts/images.json"
echo "READBACK OK"
