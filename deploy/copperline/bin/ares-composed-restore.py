#!/usr/bin/env python3
"""Composed-world restore rehearsal for the Copperline lab. Runs on the Copperline host.

Builds one isolated copy of the compose world from one verified snapshot, starts it,
proves real readbacks, and tears down everything it created. The live project
(`ares-copperline`), the live volumes, the live networks, the live ports (18090, 18185,
18180-18184, ...), the live connector and the live OpenRig socket are never touched.

Isolation rules (each one is checked and recorded in the receipt):
- Every restored volume and network is named `ares-restore-<run>-<name>`.
- Restored services publish no host ports. Restored networks are `internal: true`.
- Every bind mount is rewritten to a snapshot copy or a run-local directory. A bind that
  would point at live state is refused. The live OpenRig/pg socket is replaced by a
  run-local directory.
- `container_name` is dropped, so Compose names the containers under the run project.
- `ares-p03-zammad-elasticsearch` is excluded. It is derived search state and is rebuilt
  only in the live world. Search is not claimed for the restored world.
- The connector is not part of this compose project and is never started here.

Subcommands:
  run       --run-id ID --snapshot-dir DIR [--expect-manifest-sha SHA]   (prints receipt JSON)
  teardown  --run-id ID                                                  (prints teardown JSON)

Plaintext snapshot material is moved (never deleted) into the junk drawer on teardown.
Waits are bounded by the --*-timeout flags below. They are new flags for this tool,
not changes to existing service timeouts.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import yaml

LIVE_PREFIX = "/opt/ares/copperline/"
LIVE_PROJECT_ROOT = Path("/opt/ares/copperline")
RESTORE_ROOT = Path("/home/copperadmin/ares-restore")
JUNK_ROOT = Path("/home/copperadmin/junk-drawer/ares-restore")
EXCLUDED_SERVICES = {"ares-p03-zammad-elasticsearch"}
PGSOCKET_LIVE = "/home/copperadmin/ares-p04/pg-socket"
CONNECTOR_UNIT = "ares-connector-worker"
RUN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,40}$")

# Readbacks: (label, container, shell command, expected substring in stdout)
READBACKS = [
    (
        "keycloak_oidc_discovery",
        "ares-p03-zammad-railsserver",
        "curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:18185/realms/copperline-staff/.well-known/openid-configuration",
        "200",
    ),
    (
        "zammad_root_http",
        "ares-p03-zammad-railsserver",
        "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/",
        "200",
    ),
    (
        "p03_erpnext_ping",
        "ares-p03-three-app",
        "curl -fsS -H 'Host: copperline-operator' http://127.0.0.1:8000/api/method/ping",
        "pong",
    ),
    (
        "p09_erpnext_ping",
        "ares-p09-erp-app",
        "curl -fsS -H 'Host: copperline-operator' http://127.0.0.1:8000/api/method/ping",
        "pong",
    ),
    (
        "formance_ledger_healthcheck",
        "ares-p09-formance-ledger",
        "curl -fsS http://127.0.0.1:3068/_healthcheck",
        "OK",
    ),
    (
        "formance_gateway_ledger_health",
        "ares-p09-formance-gateway",
        "curl -fsS http://127.0.0.1/api/ledger/_healthcheck",
        "OK",
    ),
]

HEALTH_REQUIRED_EXTRA = ("ares-p09-kb-app", "ares-p09-mail-stalwart")


def log(message: str) -> None:
    print(f"[composed-restore] {message}", file=sys.stderr, flush=True)


def sh(args, *, input_bytes=None, timeout=120, check=False):
    proc = subprocess.run(
        args,
        input=input_bytes,
        capture_output=True,
        timeout=timeout,
    )
    out = proc.stdout.decode("utf-8", "replace")
    err = proc.stderr.decode("utf-8", "replace")
    if check and proc.returncode != 0:
        tail = (err.strip().splitlines() or [""])[-1][:300]
        raise RuntimeError(f"{args[0]} {args[1] if len(args) > 1 else ''} rc={proc.returncode}: {tail}")
    return proc.returncode, out, err


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def project_name(run_id: str) -> str:
    return f"ares-restore-{run_id}"


def check_run_id(run_id: str) -> None:
    if not RUN_ID_RE.match(run_id):
        raise SystemExit(f"run id must match {RUN_ID_RE.pattern}")


def compose_args(run_id: str, compose_file: Path, snap_proj: Path):
    return [
        "docker", "compose",
        "-p", project_name(run_id),
        "-f", str(compose_file),
        "--project-directory", str(snap_proj),
        "--env-file", str(snap_proj / ".env"),
    ]


def docker_containers_for(run_id: str):
    rc, out, _ = sh(
        ["docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={project_name(run_id)}"],
        timeout=60,
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def inspect(container_id: str, fmt: str) -> str:
    rc, out, _ = sh(["docker", "inspect", "-f", fmt, container_id], timeout=30)
    return out.strip() if rc == 0 else ""


def container_for_service(run_id: str, service: str) -> str | None:
    for cid in docker_containers_for(run_id):
        if inspect(cid, '{{index .Config.Labels "com.docker.compose.service"}}') == service:
            return cid
    return None


def wait_health(run_id: str, services, timeout: int) -> dict:
    deadline = time.monotonic() + timeout
    status = {}
    while True:
        status = {}
        for svc in services:
            cid = container_for_service(run_id, svc)
            if cid is None:
                status[svc] = "missing"
                continue
            state = inspect(cid, "{{.State.Status}}")
            health = inspect(cid, "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}")
            status[svc] = f"{state}/{health}"
        pending = [s for s, v in status.items() if v not in ("running/healthy", "running/none")]
        if not pending or time.monotonic() >= deadline:
            return status
        time.sleep(5)


def load_manifest(snap: Path):
    manifest_path = snap / "MANIFEST.json"
    if not manifest_path.is_file():
        raise RuntimeError("snapshot has no MANIFEST.json")
    return json.loads(manifest_path.read_text(encoding="utf-8")), sha256_file(manifest_path)


ENV_REF = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[?-][^}]*)?\}")


def load_dotenv(path: Path) -> dict:
    """Read KEY=VALUE pairs from the project .env. Values are used for bind paths only, never printed."""
    values = {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8").splitlines():
            match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.strip())
            if match:
                values[match.group(1)] = match.group(2).strip().strip('"').strip("'")
    return values


def expand_bind(source: str, env: dict) -> str:
    def repl(match):
        key = match.group(1)
        if key not in env:
            raise KeyError(key)
        return env[key]

    return ENV_REF.sub(repl, source)


def transform_compose(src: Path, run_id: str, snap_proj: Path, run_dir: Path) -> dict:
    data = yaml.safe_load(src.read_text(encoding="utf-8"))
    services = data.get("services") or {}
    env = load_dotenv(snap_proj / ".env")
    for name in list(services):
        # Profile-gated services (zammad-init) are not part of the default world, so they are not restored.
        if name in EXCLUDED_SERVICES or services[name].get("profiles"):
            del services[name]
    referenced_networks = set()
    referenced_volumes = set()
    refused = []
    for name, svc in services.items():
        svc.pop("container_name", None)
        svc.pop("ports", None)
        svc["restart"] = "no"
        svc.setdefault("labels", {})
        if isinstance(svc["labels"], dict):
            svc["labels"]["ares.restore.run"] = run_id
        deps = svc.get("depends_on")
        if isinstance(deps, dict):
            for dep in list(deps):
                if dep in EXCLUDED_SERVICES:
                    del deps[dep]
        nets = svc.get("networks")
        if isinstance(nets, dict):
            for net, cfg in list(nets.items()):
                referenced_networks.add(net)
                if isinstance(cfg, dict):
                    cfg.pop("ipv4_address", None)
                    cfg.pop("ipv6_address", None)
                    nets[net] = cfg
                else:
                    nets[net] = {}
        elif isinstance(nets, list):
            referenced_networks.update(nets)
        new_vols = []
        for vol in svc.get("volumes") or []:
            if isinstance(vol, str):
                parts = vol.split(":")
                src_name, rest = parts[0], parts[1:]
                entry = {"type": "volume", "source": src_name, "target": rest[0] if rest else None}
                if src_name.startswith("/") or src_name.startswith("."):
                    entry = {"type": "bind", "source": src_name, "target": rest[0] if rest else None}
                if rest[1:] and rest[1] == "ro":
                    entry["read_only"] = True
            else:
                entry = dict(vol)
            if entry.get("type") == "bind":
                try:
                    source = expand_bind(str(entry["source"]), env)
                except KeyError as missing:
                    refused.append(f"{name}: bind source needs unset variable {missing.args[0]}")
                    source = ""
                if not source:
                    pass
                elif source.startswith("./") or not source.startswith("/"):
                    entry["source"] = str(snap_proj / source[2:] if source.startswith("./") else snap_proj / source)
                elif source.startswith(LIVE_PREFIX):
                    entry["source"] = str(snap_proj / source[len(LIVE_PREFIX):])
                elif source == PGSOCKET_LIVE:
                    local = run_dir / "pg-socket"
                    local.mkdir(parents=True, exist_ok=True)
                    entry["source"] = str(local)
                else:
                    refused.append(f"{name}: bind {source} is live state and is not rewritten")
            else:
                source = entry.get("source")
                if source:
                    referenced_volumes.add(source)
            new_vols.append(entry)
        if new_vols:
            svc["volumes"] = [
                {k: v for k, v in e.items() if v is not None} for e in new_vols
            ]
    if refused:
        raise RuntimeError("refusing to restore with live binds: " + "; ".join(refused))
    run = run_id
    data["networks"] = {
        net: {"name": f"ares-restore-{run}-{net}", "internal": True, "driver": "bridge"}
        for net in sorted(referenced_networks)
    }
    top_vols = data.get("volumes") or {}
    data["volumes"] = {
        name: {"name": f"ares-restore-{run}-{name}"}
        for name in sorted(set(top_vols) | referenced_volumes)
        if name not in {"p03_zammad_es_data"}
    }
    data.pop("name", None)
    data["services"] = services
    return data


def volume_for_mount(services: dict, service: str, target: str):
    for vol in services[service].get("volumes") or []:
        if vol.get("type") == "volume" and vol.get("target") == target:
            return vol["source"]
    return None


def restore_file_volumes(run_id, manifest, snap: Path, services: dict, helper_image: str, log_lines: list):
    volumes = manifest.get("volumes") or {}
    restored = []
    for key, info in sorted(volumes.items()):
        container = info["container"]
        target = info["target"]
        if container in EXCLUDED_SERVICES or container not in services:
            log_lines.append(f"skip volume {key}: service {container} not in restored world")
            continue
        src = volume_for_mount(services, container, target)
        if not src:
            raise RuntimeError(f"no restored mount for {key} at {target} on {container}")
        vol_name = f"ares-restore-{run_id}-{src}"
        archive = snap / info["archive"]
        if not archive.is_file():
            raise RuntimeError(f"archive missing for {key}: {info['archive']}")
        rc, out, err = sh(
            [
                "docker", "run", "--rm", "--network", "none", "--pull=never",
                "--entrypoint", "tar",
                "-v", f"{vol_name}:/dst",
                "-v", f"{archive.parent}:/src:ro",
                helper_image,
                "-C", "/dst", "-xf", f"/src/{archive.name}",
            ],
            timeout=900,
        )
        if rc != 0:
            raise RuntimeError(f"extract {key} failed rc={rc}: {(err.strip().splitlines() or [''])[-1][:200]}")
        restored.append({"key": key, "service": container, "target": target, "volume": vol_name, "files": info.get("files")})
    return restored


def pg_exec(compose_argv_prefix, service, sql=None, socket=False, stdin_path=None, timeout=900):
    host = "-h /var/run/postgresql " if socket else ""
    if stdin_path is None:
        script = f'exec psql {host}-v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"'
        rc, out, err = sh(compose_argv_prefix + ["exec", "-T", service, "sh", "-c", script, "sh", sql], timeout=120)
        return rc, out.strip(), err
    script = f'exec psql {host}-v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    with open(stdin_path, "rb") as handle:
        proc = subprocess.run(
            compose_argv_prefix + ["exec", "-T", service, "sh", "-c", script],
            stdin=handle, capture_output=True, timeout=timeout,
        )
    return proc.returncode, "", proc.stderr.decode("utf-8", "replace")


def maria_exec(compose_argv_prefix, service, sql=None, stdin_path=None, timeout=900):
    base = 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot -N -B'
    if stdin_path is None:
        script = base + ' -e "$1"'
        rc, out, err = sh(compose_argv_prefix + ["exec", "-T", service, "sh", "-c", script, "sh", sql], timeout=120)
        return rc, out.strip(), err
    with open(stdin_path, "rb") as handle:
        proc = subprocess.run(
            compose_argv_prefix + ["exec", "-T", service, "sh", "-c", base.replace(" -N -B", " --default-character-set=utf8mb4")],
            stdin=handle, capture_output=True, timeout=timeout,
        )
    return proc.returncode, "", proc.stderr.decode("utf-8", "replace")


# Same expressions the export uses, so the restored counts are compared like for like.
PG_TABLE_COUNT_SQL = (
    "SELECT COUNT(*) FROM information_schema.tables "
    "WHERE table_schema NOT IN ('pg_catalog','information_schema')"
)


def pg_scalar_count(compose_argv_prefix, service, sql, socket=False):
    rc, out, _ = pg_exec(compose_argv_prefix, service, sql=sql, socket=socket)
    try:
        return int(out.splitlines()[0]) if rc == 0 else None
    except (ValueError, IndexError):
        return None


def pg_count(compose_argv_prefix, service, table, socket=False):
    return pg_scalar_count(compose_argv_prefix, service, f"SELECT COUNT(*) FROM {table}", socket=socket)


# Database accounts are bound to the live app network's addresses (for example copperline_operator@172.20.0.12).
# The isolated restore network has new addresses, so IPv4 host patterns other than loopback become '%'.
# The network has no published ports, so this widens access only inside the rehearsal.
USER_HOST_IPV4 = re.compile(r"`@`(?!127\.0\.0\.1`)(\d{1,3}(?:\.\d{1,3}){3})`")
CREATE_USER_RE = re.compile(r"CREATE USER `([^`]+)`@`([^`]+)`")
IMAGE_SYSTEM_USERS = {"root", "mariadb.sys", "healthcheck"}


def rewrite_user_hosts(src: Path, dst: Path) -> None:
    dst.write_text(USER_HOST_IPV4.sub("`@`%`", src.read_text(encoding="utf-8")), encoding="utf-8")


def expected_app_users(path: Path) -> set:
    """Application accounts named in a users dump. Image-created accounts are excluded."""
    found = set()
    for user, host in CREATE_USER_RE.findall(path.read_text(encoding="utf-8")):
        if user not in IMAGE_SYSTEM_USERS:
            found.add((user, host))
    return found


def maria_users_load(compose_argv_prefix, service, path, timeout=300):
    # --force: the image already creates root and healthcheck, so some CREATE USER lines are expected
    # to fail. Success is judged by the account check below, not by the exit code.
    script = 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot --force --default-character-set=utf8mb4'
    with open(path, "rb") as handle:
        proc = subprocess.run(
            compose_argv_prefix + ["exec", "-T", service, "sh", "-c", script],
            stdin=handle, capture_output=True, timeout=timeout,
        )
    return proc.returncode, proc.stderr.decode("utf-8", "replace")


def maria_users_missing(compose_argv_prefix, service, wanted):
    """Return the wanted account names that are absent, or None if the account list cannot be read."""
    rc, out, _ = maria_exec(
        compose_argv_prefix, service,
        sql="SELECT user, host FROM mysql.user WHERE user NOT IN ('root','mariadb.sys','healthcheck')",
    )
    if rc != 0:
        return None
    present = {tuple(line.split("\t", 1)) for line in out.splitlines() if "\t" in line}
    return sorted(f"{user}@{host}" for user, host in wanted - present)


def maria_count(compose_argv_prefix, service, database, table=None):
    if table is None:
        sql = f"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='{database}'"
    else:
        sql = f"SELECT COUNT(*) FROM `{database}`.`{table}`"
    rc, out, _ = maria_exec(compose_argv_prefix, service, sql=sql)
    try:
        return int(out.splitlines()[0]) if rc == 0 else None
    except (ValueError, IndexError):
        return None


def compare_counts(expected, actual, prefix=""):
    mismatches = []
    for key, value in (expected or {}).items():
        path = f"{prefix}{key}"
        if isinstance(value, dict):
            mismatches.extend(compare_counts(value, (actual or {}).get(key, {}), path + "."))
        elif (actual or {}).get(key) != value:
            mismatches.append({"path": path, "expected": value, "restored": (actual or {}).get(key)})
    return mismatches


def run_command(args):
    check_run_id(args.run_id)
    snap = Path(args.snapshot_dir).resolve()
    run_dir = RESTORE_ROOT / args.run_id
    snap_proj = snap / "host" / "opt" / "ares" / "copperline"
    receipt = {
        "schema": 1,
        "run_id": args.run_id,
        "project": project_name(args.run_id),
        "snapshot": args.snapshot_id,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "checks": {},
        "readbacks": {},
        "counts": {},
        "errors": [],
        "composed_world_ok": False,
    }
    details = []
    try:
        manifest, manifest_sha = load_manifest(snap)
        receipt["manifest_created_at"] = manifest.get("created_at")
        receipt["manifest_sha256"] = manifest_sha
        if args.expect_manifest_sha and args.expect_manifest_sha != manifest_sha:
            raise RuntimeError("manifest sha does not match the verified snapshot")
        if not snap_proj.is_dir():
            raise RuntimeError("snapshot has no project directory")
        run_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(run_dir, 0o700)

        compose_src = snap_proj / "compose.yaml"
        restored_doc = transform_compose(compose_src, args.run_id, snap_proj, run_dir)
        compose_file = run_dir / "compose.restore.yaml"
        compose_file.write_text(yaml.safe_dump(restored_doc, sort_keys=True), encoding="utf-8")
        os.chmod(compose_file, 0o600)
        services = restored_doc["services"]
        receipt["services_restored"] = sorted(services)
        receipt["services_excluded"] = sorted(EXCLUDED_SERVICES)
        receipt["networks_restored"] = sorted(restored_doc["networks"])
        receipt["volumes_restored"] = sorted(restored_doc["volumes"])

        argv = compose_args(args.run_id, compose_file, snap_proj)
        rc, out, err = sh(argv + ["up", "--no-start", "--pull", "never"], timeout=600)
        if rc != 0:
            raise RuntimeError("compose up --no-start failed: " + (err.strip().splitlines() or [""])[-1][:300])

        helper_rc, helper_image, _ = sh(["docker", "inspect", "-f", "{{.Image}}", "ares-p03-three-db"], timeout=30)
        helper_image = helper_image.strip()
        restored_files = restore_file_volumes(args.run_id, manifest, snap, services, helper_image, details)
        receipt["volumes_extracted"] = len(restored_files)

        db_services = dict(manifest.get("databases") or {})
        receipt["databases_restored"] = sorted(db_services)
        db_service_names = sorted({info["container"] for info in db_services.values() if info["container"] in services})
        rc, out, err = sh(argv + ["up", "-d", "--no-deps", *db_service_names], timeout=600)
        if rc != 0:
            raise RuntimeError("starting databases failed: " + (err.strip().splitlines() or [""])[-1][:300])
        db_health = wait_health(args.run_id, db_service_names, args.db_health_timeout)
        receipt["db_health"] = db_health
        not_ready = [s for s, v in db_health.items() if v != "running/healthy"]
        if not_ready:
            raise RuntimeError(f"database services not healthy: {not_ready}")

        for key, info in db_services.items():
            service = info["container"]
            dump = snap / info["dump"]
            if info["engine"] == "postgres":
                rc, _, err = pg_exec(argv, service, socket=bool(info.get("socket")), stdin_path=dump)
            elif info["engine"] == "mariadb":
                if info.get("users_dump"):
                    # Accounts go in before data so grants exist for the app's first connection.
                    users_sql = run_dir / f"{key}.users.restore.sql"
                    rewrite_user_hosts(snap / info["users_dump"], users_sql)
                    _, users_err = maria_users_load(argv, service, users_sql)
                    receipt.setdefault("db_users_load_errors", {})[key] = sum(
                        1 for line in users_err.splitlines() if line.startswith("ERROR")
                    )
                rc, _, err = maria_exec(argv, service, stdin_path=dump)
            else:
                raise RuntimeError(f"unknown engine for {key}: {info['engine']}")
            if rc != 0:
                raise RuntimeError(f"load {key} failed: " + (err.strip().splitlines() or [""])[-1][:300])
            details.append(f"loaded {key}")

        expected = manifest.get("state_counts") or {}
        counts = {}
        for key, tables in expected.items():
            info = db_services.get(key)
            if not info:
                continue
            service = info["container"]
            got = {}
            if info["engine"] == "postgres":
                socket = bool(info.get("socket"))
                got["tables"] = pg_scalar_count(argv, service, PG_TABLE_COUNT_SQL, socket=socket)
                for table in tables:
                    if table != "tables":
                        got[table] = pg_count(argv, service, table, socket=socket)
            else:
                for database, dbtables in tables.items():
                    got[database] = {}
                    got[database]["tables"] = maria_count(argv, service, database)
                    for table in dbtables:
                        if table == "tables":
                            continue
                        got[database][table] = maria_count(argv, service, database, table)
            counts[key] = got
        # Only containerized databases are compared here. OpenRig SQLite counts are host files and are
        # verified by the database-only pass against the snapshot itself.
        mismatches = compare_counts({k: v for k, v in expected.items() if k in db_services}, counts)
        # Database accounts are native records too: every application account in the dump must exist.
        users_missing = {}
        for key, info in db_services.items():
            if info["engine"] == "mariadb" and info.get("users_dump"):
                wanted = expected_app_users(run_dir / f"{key}.users.restore.sql")
                users_missing[key] = maria_users_missing(argv, info["container"], wanted)
        receipt["db_users_missing"] = users_missing
        users_ok = all(missing == [] for missing in users_missing.values())
        receipt["counts"] = {"keys": sorted(counts), "mismatches": mismatches}
        receipt["checks"]["native_records_match"] = not mismatches and bool(counts) and users_ok

        # No --no-deps here: apps depend on redis/memcached, which are not database services.
        rc, out, err = sh(argv + ["up", "-d", "--pull", "never"], timeout=900)
        if rc != 0:
            raise RuntimeError("starting apps failed: " + (err.strip().splitlines() or [""])[-1][:300])
        app_services = [s for s in services if s not in db_service_names]
        app_health = wait_health(args.run_id, app_services, args.app_health_timeout)
        receipt["app_health"] = app_health
        receipt["checks"]["apps_started"] = all(v in ("running/healthy", "running/none") for v in app_health.values())

        readback_results = {}
        for label, container, cmd, expect in READBACKS:
            if container not in services:
                readback_results[label] = {"ok": False, "reason": "service not restored"}
                continue
            cid = container_for_service(args.run_id, container)
            rc, out, err = sh(["docker", "exec", cid, "sh", "-c", cmd], timeout=60) if cid else (1, "", "no container")
            ok = rc == 0 and expect in out
            readback_results[label] = {"ok": ok, "rc": rc, "out": out.strip()[:80]}
        for svc in HEALTH_REQUIRED_EXTRA:
            if svc in services:
                readback_results[f"{svc}_healthy"] = {"ok": app_health.get(svc) == "running/healthy"}
        receipt["readbacks"] = readback_results
        receipt["checks"]["app_readback_ok"] = all(r.get("ok") for r in readback_results.values()) and receipt["checks"]["apps_started"]

        bridge_ok = receipt["counts"]["mismatches"] == []
        formance_ok = readback_results.get("formance_gateway_ledger_health", {}).get("ok") is True
        receipt["checks"]["reconciliation_available"] = bool(formance_ok and bridge_ok and "bridge" in counts)

        bad_publish = []
        for cid in docker_containers_for(args.run_id):
            ports = inspect(cid, "{{json .NetworkSettings.Ports}}")
            if ports and ports not in ("{}", "null"):
                try:
                    values = json.loads(ports)
                except ValueError:
                    values = {}
                if any(v for v in values.values()):
                    bad_publish.append(inspect(cid, "{{.Name}}"))
        nets_ok = True
        for net in restored_doc["networks"].values():
            rc, out, _ = sh(["docker", "network", "inspect", "-f", "{{.Internal}}", net["name"]], timeout=30)
            nets_ok = nets_ok and rc == 0 and out.strip() == "true"
        live_mounts = []
        for cid in docker_containers_for(args.run_id):
            mounts = inspect(cid, "{{range .Mounts}}{{.Source}} {{end}}")
            for src in mounts.split():
                if src.startswith(LIVE_PREFIX) or src.startswith("/home/copperadmin/ares-p04"):
                    live_mounts.append(src)
        receipt["isolation"] = {
            "published_ports": bad_publish,
            "networks_internal": nets_ok,
            "live_bind_mounts": sorted(set(live_mounts)),
        }
        receipt["checks"]["no_split_state_actions"] = not bad_publish and nets_ok and not live_mounts
        receipt["checks"]["connector_paused"] = CONNECTOR_UNIT not in " ".join(services) and not any(
            "connector" in s for s in services
        )
        # Every symlink recorded in the manifest must exist as a link in the restored tree.
        # Links under the compose project tree are required by this world. Links elsewhere (for example
        # the OpenRig Studio release links) belong to OpenRig, which is not in this compose project. They
        # are counted and reported as outside scope, not silently dropped.
        link_entries = [f for f in (manifest.get("files") or []) if f.get("type") == "symlink"]
        in_scope = [f for f in link_entries if f["path"].startswith("host/opt/ares/copperline/")]
        missing_links = [f["path"] for f in in_scope if not os.path.islink(snap / f["path"])]
        receipt["links"] = {
            "in_manifest": len(link_entries),
            "in_composed_scope": len(in_scope),
            "outside_composed_scope": len(link_entries) - len(in_scope),
            "missing": missing_links,
        }
        receipt["checks"]["files_and_links_restored"] = (
            bool(restored_files) and len(restored_files) == len(manifest.get("volumes") or {})
            and not missing_links
        )
        receipt["composed_world_ok"] = all(
            receipt["checks"].get(name) is True
            for name in (
                "apps_started", "app_readback_ok", "reconciliation_available", "connector_paused",
                "no_split_state_actions", "native_records_match", "files_and_links_restored",
            )
        )
        receipt["readbacks_ok"] = [k for k, v in readback_results.items() if v.get("ok")]
        receipt["details"] = details
    except Exception as exc:  # noqa: BLE001
        receipt["errors"].append(str(exc)[:400])
        receipt["details"] = details
        receipt["composed_world_ok"] = False
    receipt["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    text = json.dumps(receipt, indent=1, sort_keys=True)
    # Keep a copy in the run folder. An ssh session can hang after the remote exits, and the verifier
    # fetches this file when stdout is lost. Teardown moves the folder only after that fetch.
    (run_dir / "receipt.json").write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0 if receipt["composed_world_ok"] else 1


def teardown_command(args):
    check_run_id(args.run_id)
    run_dir = RESTORE_ROOT / args.run_id
    project = project_name(args.run_id)
    result = {"run_id": args.run_id, "project": project, "steps": []}
    compose_file = run_dir / "compose.restore.yaml"
    snap_proj = run_dir / "snapshot" / "host" / "opt" / "ares" / "copperline"
    if compose_file.is_file():
        rc, out, err = sh(
            compose_args(args.run_id, compose_file, snap_proj) + ["down", "--remove-orphans", "--timeout", "60"],
            timeout=600,
        )
        result["steps"].append({"compose_down_rc": rc})
    cids = docker_containers_for(args.run_id)
    for cid in cids:
        sh(["docker", "rm", "-f", cid], timeout=120)
    result["containers_left"] = len(docker_containers_for(args.run_id))
    rc, out, _ = sh(["docker", "volume", "ls", "-q", "--filter", f"name=ares-restore-{args.run_id}-"], timeout=60)
    vols = [v.strip() for v in out.splitlines() if v.strip().startswith(f"ares-restore-{args.run_id}-")]
    for vol in vols:
        sh(["docker", "volume", "rm", vol], timeout=120)
    rc, out, _ = sh(["docker", "volume", "ls", "-q", "--filter", f"name=ares-restore-{args.run_id}-"], timeout=60)
    result["volumes_left"] = [v for v in out.splitlines() if v.strip().startswith(f"ares-restore-{args.run_id}-")]
    rc, out, _ = sh(["docker", "network", "ls", "-q", "--filter", f"name=ares-restore-{args.run_id}-"], timeout=60)
    nets = [n.strip() for n in out.splitlines() if n.strip()]
    for net in nets:
        sh(["docker", "network", "rm", net], timeout=60)
    rc, out, _ = sh(["docker", "network", "ls", "--format", "{{.Name}}"], timeout=60)
    result["networks_left"] = [n for n in out.splitlines() if n.startswith(f"ares-restore-{args.run_id}-")]
    # Move (never delete) the plaintext run directory into the junk drawer.
    if run_dir.is_dir():
        JUNK_ROOT.mkdir(parents=True, exist_ok=True)
        target = JUNK_ROOT / args.run_id
        if target.exists():
            target = JUNK_ROOT / f"{args.run_id}-{int(time.time())}"
        shutil.move(str(run_dir), str(target))
        result["plaintext_moved_to"] = str(target)
    result["clean"] = not result["containers_left"] and not result["volumes_left"] and not result["networks_left"]
    print(json.dumps(result, indent=1, sort_keys=True))
    return 0 if result["clean"] else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    run_p = sub.add_parser("run")
    run_p.add_argument("--run-id", required=True)
    run_p.add_argument("--snapshot-dir", required=True)
    run_p.add_argument("--snapshot-id", required=True, help="snapshot folder name the receipt is bound to")
    run_p.add_argument("--expect-manifest-sha", default=None)
    run_p.add_argument("--db-health-timeout", type=int, default=600)
    run_p.add_argument("--app-health-timeout", type=int, default=1500)
    td = sub.add_parser("teardown")
    td.add_argument("--run-id", required=True)
    args = parser.parse_args()
    if args.cmd == "run":
        return run_command(args)
    return teardown_command(args)


if __name__ == "__main__":
    sys.exit(main())
