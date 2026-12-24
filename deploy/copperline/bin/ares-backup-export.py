#!/usr/bin/env python3
"""Stream one consistent off-host backup for the ARES Copperline lab.

Runs on the lab host as the operator user with Docker access. Progress and
errors go to stderr only; stdout is a single gzip-compressed tar stream with:

  db/<state-owner>.sql          application-consistent database exports
  volumes/<name>.tar            persistent volume files captured while the
                                owning application container is stopped
  host/...                      host-owned state files (OpenRig SQLite via the
                                online backup API; connector/Hermes/stage state;
                                composition and host configuration)
  MANIFEST.json                 app/image versions, counts and file checksums
  manifest.sha256               checksum of MANIFEST.json

No live database directory is copied. The Mac backup job encrypts this stream
before writing ciphertext to disk.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

PROJECT = "ares-copperline"
DEFAULT_OPT_HOME = Path("/opt/ares")
DEFAULT_COMPOSE = DEFAULT_OPT_HOME / "copperline" / "compose.yaml"

# Containers that share another container's network namespace (`network_mode: service:<x>`).
# They must be restarted whenever <x> restarts, or they keep a dead namespace.
NETNS_DEPENDENTS = {
    "ares-p03-zammad-railsserver": ["ares-p03-keycloak"],
}

P03_DBS = ("org_a", "org_b", "copperline_operator")
P09_DBS = ("copperline_operator",)
KB_DBS = ("killbill", "kaui")


def log(message):
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"{stamp} {message}", file=sys.stderr, flush=True)


def iso_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run(cmd, check=True, timeout=60, label=None):
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except Exception as exc:  # noqa: BLE001
        if check:
            raise RuntimeError(f"{label or cmd[0]} failed: {exc}") from exc
        return 127, "", str(exc)
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        tail = detail[-1][:300] if detail else ""
        raise RuntimeError(
            f"{label or ' '.join(cmd[:4])} failed rc={proc.returncode}: {tail}"
        )
    return proc.returncode, proc.stdout, proc.stderr


class Backup:
    def __init__(self, opt_home, compose_file, stage_root):
        self.opt_home = Path(opt_home)
        self.compose_file = Path(compose_file)
        self.stage_root = Path(stage_root)
        self.home = Path.home()
        self.created_at = iso_now()
        self.stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.stage = self.stage_root / self.stamp
        self.notes = []
        self.databases = {}
        self.volumes = {}
        self.counts = {}
        self.versions = {}
        self.containers = []
        self.helper_image = None
        self.boot_id = self.read_boot_id()

    @staticmethod
    def read_boot_id():
        try:
            return Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        except OSError:
            return None

    def compose(self, *args, timeout=180):
        return run(
            ["docker", "compose", "-f", str(self.compose_file), *args],
            timeout=timeout,
            label=f"docker compose {' '.join(args)}",
        )

    def container_volume(self, container, target):
        rc, out, _ = run(["docker", "inspect", "-f", "{{json .Mounts}}", container], timeout=20)
        for mount in json.loads(out):
            if (
                mount.get("Destination") == target
                and mount.get("Type") == "volume"
                and mount.get("Name")
            ):
                return mount["Name"]
        raise RuntimeError(f"no volume mounted at {target} on {container}")

    def get_helper_image(self):
        if self.helper_image is None:
            rc, out, _ = run(
                ["docker", "inspect", "-f", "{{.Image}}", "ares-p03-three-db"], timeout=20
            )
            self.helper_image = out.strip()
        return self.helper_image

    def wait_healthy(self, service, timeout=300):
        deadline = time.monotonic() + timeout
        value = "unknown"
        while time.monotonic() < deadline:
            rc, out, _ = run(
                [
                    "docker",
                    "inspect",
                    "-f",
                    "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
                    service,
                ],
                check=False,
                timeout=15,
            )
            value = out.strip()
            if rc == 0 and value == "healthy":
                log(f"{service} healthy")
                return
            if rc == 0 and value in {"exited", "dead"}:
                raise RuntimeError(f"{service} exited after start")
            time.sleep(3)
        raise RuntimeError(f"{service} did not become healthy within {timeout}s (last={value})")

    @contextlib.contextmanager
    def stopped_service(self, service, timeout=300):
        log(f"stopping {service} for a consistent export window")
        self.compose("stop", service, timeout=120)
        log(f"stopped {service}")
        body_error = None
        try:
            yield
        except BaseException as exc:  # noqa: BLE001
            body_error = exc
            raise
        finally:
            try:
                self.compose("start", service, timeout=120)
                self.wait_healthy(service, timeout=timeout)
                # A container on `network_mode: service:<x>` stays attached to the old
                # network namespace after <x> restarts (DNS and the shared port break).
                # Restart each such dependent so it re-joins the live namespace.
                for dependent in NETNS_DEPENDENTS.get(service, []):
                    log(f"re-attaching {dependent} to restarted {service}")
                    self.compose("restart", dependent, timeout=120)
                    self.wait_healthy(dependent, timeout=600)
            except Exception as exc:  # noqa: BLE001
                log(f"ERROR restarting {service}: {exc}")
                if body_error is None:
                    raise

    def export_volume(self, key, container, target):
        volume = self.container_volume(container, target)
        out_path = self.stage / "volumes" / f"{key}.tar"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        log(f"archiving volume {key} from {container}:{target}")
        cmd = [
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "--pull=never",
            "--entrypoint",
            "tar",
            "-v",
            f"{volume}:/src:ro",
            self.get_helper_image(),
            "-C",
            "/src",
            "-cf",
            "-",
            ".",
        ]
        with out_path.open("wb") as handle:
            proc = subprocess.Popen(cmd, stdout=handle, stderr=subprocess.PIPE)
            _, err = proc.communicate(timeout=900)
            if proc.returncode != 0:
                tail = err.decode("utf-8", "replace").strip().splitlines()
                raise RuntimeError(
                    f"volume archive {key} failed rc={proc.returncode}: "
                    + (tail[-1][:300] if tail else "")
                )
        files = 0
        total = 0
        with tarfile.open(out_path, "r:") as archive:
            for member in archive:
                if member.isfile():
                    files += 1
                    total += member.size
        self.volumes[key] = {
            "container": container,
            "target": target,
            "archive": f"volumes/{key}.tar",
            "files": files,
            "file_bytes": total,
            "tar_bytes": out_path.stat().st_size,
        }
        log(f"volume {key}: files={files} bytes={total}")

    def dump_mariadb(self, key, container, databases):
        out_path = self.stage / "db" / f"{key}.sql"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        log(f"dumping MariaDB databases {','.join(databases)} from {container}")
        script = (
            'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot '
            "--single-transaction --routines --triggers --events --quick "
            "--default-character-set=utf8mb4 --databases " + " ".join(databases)
        )
        cmd = ["docker", "exec", container, "sh", "-c", script]
        with out_path.open("wb") as handle:
            proc = subprocess.Popen(cmd, stdout=handle, stderr=subprocess.PIPE)
            _, err = proc.communicate(timeout=900)
            if proc.returncode != 0:
                tail = err.decode("utf-8", "replace").strip().splitlines()
                raise RuntimeError(
                    f"mariadb-dump {key} failed rc={proc.returncode}: "
                    + (tail[-1][:300] if tail else "")
                )
        users_rel = self.dump_mariadb_users(key, container)
        self.databases[key] = {
            "engine": "mariadb",
            "container": container,
            "databases": list(databases),
            "dump": f"db/{key}.sql",
            "users_dump": users_rel,
            "bytes": out_path.stat().st_size,
        }
        log(f"dump {key}: {out_path.stat().st_size} bytes")

    def dump_mariadb_users(self, key, container):
        """Database accounts, host patterns and grants (with password hashes), not table data."""
        out_path = self.stage / "db" / f"{key}.users.sql"
        script = 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot --system=users'
        cmd = ["docker", "exec", container, "sh", "-c", script]
        with out_path.open("wb") as handle:
            proc = subprocess.Popen(cmd, stdout=handle, stderr=subprocess.PIPE)
            _, err = proc.communicate(timeout=300)
            if proc.returncode != 0:
                tail = err.decode("utf-8", "replace").strip().splitlines()
                raise RuntimeError(
                    f"mariadb users dump {key} failed rc={proc.returncode}: "
                    + (tail[-1][:300] if tail else "")
                )
        log(f"dump {key} users: {out_path.stat().st_size} bytes")
        return f"db/{key}.users.sql"

    def dump_postgres(self, key, container, socket=False):
        out_path = self.stage / "db" / f"{key}.sql"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        log(f"dumping PostgreSQL database from {container}")
        prefix = "exec pg_dump -h /var/run/postgresql" if socket else "exec pg_dump"
        script = (
            f'{prefix} -U "$POSTGRES_USER" -d "$POSTGRES_DB" '
            "--no-owner --no-privileges --format=plain"
        )
        cmd = ["docker", "exec", container, "sh", "-c", script]
        with out_path.open("wb") as handle:
            proc = subprocess.Popen(cmd, stdout=handle, stderr=subprocess.PIPE)
            _, err = proc.communicate(timeout=900)
            if proc.returncode != 0:
                tail = err.decode("utf-8", "replace").strip().splitlines()
                raise RuntimeError(
                    f"pg_dump {key} failed rc={proc.returncode}: "
                    + (tail[-1][:300] if tail else "")
                )
        self.databases[key] = {
            "engine": "postgres",
            "container": container,
            "socket": socket,
            "dump": f"db/{key}.sql",
            "bytes": out_path.stat().st_size,
        }
        log(f"dump {key}: {out_path.stat().st_size} bytes")

    def mariadb_int(self, container, sql):
        rc, out, _ = run(
            [
                "docker",
                "exec",
                container,
                "sh",
                "-c",
                'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot -N -B -e "$1"',
                "sh",
                sql,
            ],
            check=False,
            timeout=45,
        )
        if rc != 0:
            return None
        try:
            return int(out.strip().splitlines()[0])
        except (ValueError, IndexError):
            return None

    def mariadb_counts(self, container, database, tables):
        result = {
            "tables": self.mariadb_int(
                container,
                "SELECT COUNT(*) FROM information_schema.tables "
                f"WHERE table_schema='{database}'",
            )
        }
        for table in tables:
            value = self.mariadb_int(
                container, f"SELECT COUNT(*) FROM `{database}`.`{table}`"
            )
            if value is not None:
                result[table] = value
        return result

    def pg_scalar(self, container, sql, socket=False):
        host = "-h /var/run/postgresql " if socket else ""
        script = f'exec psql {host}-U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "$1"'
        rc, out, _ = run(
            ["docker", "exec", container, "sh", "-c", script, "sh", sql],
            check=False,
            timeout=45,
        )
        if rc != 0:
            return None
        lines = out.strip().splitlines()
        return lines[0].strip() if lines else None

    def pg_counts(self, container, tables, socket=False):
        total = self.pg_scalar(
            container,
            "SELECT COUNT(*) FROM information_schema.tables "
            "WHERE table_schema NOT IN ('pg_catalog','information_schema')",
            socket=socket,
        )
        result = {"tables": int(total) if total and total.isdigit() else None}
        for table in tables:
            value = self.pg_scalar(container, f"SELECT COUNT(*) FROM {table}", socket=socket)
            if value is not None and value.isdigit():
                result[table] = int(value)
        return result

    def copy_tree(
        self,
        src,
        rel_dst,
        exclude_names=(),
        exclude_prefixes=(),
        exclude_suffixes=(),
        missing_ok=False,
    ):
        src = Path(src)
        dst = self.stage / rel_dst
        if not src.exists():
            if missing_ok:
                note = f"missing optional host path: {src}"
                self.notes.append(note)
                log(note)
                return False
            raise RuntimeError(f"missing required state path: {src}")
        ex_names = set(exclude_names)
        ex_prefixes = tuple(exclude_prefixes)
        ex_suffixes = tuple(exclude_suffixes)

        def excluded(rel: Path):
            if rel.name in ex_names:
                return True
            posix = rel.as_posix()
            if any(posix == p or posix.startswith(p + "/") for p in ex_prefixes):
                return True
            if any(posix.endswith(suffix) for suffix in ex_suffixes):
                return True
            return False

        def copy_dir(source: Path, target: Path, rel: Path):
            target.mkdir(parents=True, exist_ok=True)
            with os.scandir(source) as entries:
                for entry in entries:
                    child_rel = rel / entry.name if str(rel) != "." else Path(entry.name)
                    if excluded(child_rel):
                        continue
                    child_target = target / entry.name
                    if entry.is_symlink():
                        link = os.readlink(entry.path)
                        if child_target.exists() or child_target.is_symlink():
                            child_target.unlink()
                        os.symlink(link, child_target)
                    elif entry.is_dir(follow_symlinks=False):
                        copy_dir(Path(entry.path), child_target, child_rel)
                    elif entry.is_file(follow_symlinks=False):
                        shutil.copy2(entry.path, child_target, follow_symlinks=False)
                    else:
                        # Sockets/FIFOs are runtime-only and not state.
                        continue
            try:
                info = os.stat(source, follow_symlinks=False)
                os.chmod(target, stat.S_IMODE(info.st_mode))
                os.utime(target, (info.st_atime, info.st_mtime))
            except OSError:
                pass

        if src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        else:
            copy_dir(src, dst, Path("."))
        log(f"copied host state {src} -> {rel_dst}")
        return True

    def copy_file(self, src, rel_dst, missing_ok=True):
        src = Path(src)
        dst = self.stage / rel_dst
        if not src.is_file():
            if missing_ok:
                note = f"missing optional host file: {src}"
                self.notes.append(note)
                log(note)
                return False
            raise RuntimeError(f"missing required host file: {src}")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        return True

    def sqlite_backup(self, src, rel_dst):
        src = Path(src)
        dst = self.stage / rel_dst
        if not src.is_file():
            raise RuntimeError(f"missing SQLite database: {src}")
        dst.parent.mkdir(parents=True, exist_ok=True)
        source = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=30)
        target = sqlite3.connect(str(dst))
        try:
            source.backup(target)
        finally:
            target.close()
            source.close()
        os.chmod(dst, 0o600)
        info = sqlite3.connect(f"file:{dst}?mode=ro", uri=True)
        try:
            integrity = info.execute("PRAGMA integrity_check").fetchone()[0]
            tables = info.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
            ).fetchall()
            counts = {}
            for (table,) in tables:
                try:
                    counts[table] = info.execute(
                        f'SELECT COUNT(*) FROM "{table}"'
                    ).fetchone()[0]
                except sqlite3.Error:
                    continue
        finally:
            info.close()
        summary = {"tables": len(tables), "integrity_check": integrity, "counts": counts}
        log(
            f"sqlite backup {src.name}: tables={len(tables)} integrity={integrity} "
            f"bytes={dst.stat().st_size}"
        )
        return summary

    def collect_versions(self):
        def exec_text(container, args, timeout=20):
            rc, out, err = run(
                ["docker", "exec", container, *args], check=False, timeout=timeout
            )
            if rc != 0:
                return None
            text = (out or "").strip()
            return text[:400] if text else None

        def first_line(value):
            if not value:
                return None
            return value.splitlines()[0].strip()

        self.versions = {
            "p03_frappe": first_line(
                exec_text(
                    "ares-p03-three-app",
                    ["sh", "-c", "grep -m1 '__version__' apps/frappe/frappe/__init__.py"],
                )
            ),
            "p03_erpnext": first_line(
                exec_text(
                    "ares-p03-three-app",
                    ["sh", "-c", "grep -m1 '__version__' apps/erpnext/erpnext/__init__.py"],
                )
            ),
            "p09_frappe": first_line(
                exec_text(
                    "ares-p09-erp-app",
                    ["sh", "-c", "grep -m1 '__version__' apps/frappe/frappe/__init__.py"],
                )
            ),
            "p09_erpnext": first_line(
                exec_text(
                    "ares-p09-erp-app",
                    ["sh", "-c", "grep -m1 '__version__' apps/erpnext/erpnext/__init__.py"],
                )
            ),
            "zammad": first_line(
                exec_text(
                    "ares-p03-zammad-railsserver",
                    ["sh", "-c", "cat /opt/zammad/VERSION 2>/dev/null || true"],
                )
            ),
            "p03_keycloak": first_line(
                exec_text(
                    "ares-p03-keycloak",
                    ["sh", "-c", "/opt/keycloak/bin/kc.sh --version 2>/dev/null | tail -n 1"],
                )
            ),
            "p03_elasticsearch": first_line(
                exec_text(
                    "ares-p03-zammad-elasticsearch",
                    ["sh", "-c", "curl -s -m 5 http://127.0.0.1:9200/ | grep -o '\"number\" *: *\"[0-9.]*\"' | head -n1"],
                )
            ),
            "killbill_properties": first_line(
                exec_text(
                    "ares-p09-kb-app",
                    ["sh", "-c", "cat /var/lib/killbill/killbill.properties 2>/dev/null || true"],
                )
            ),
            "killbill_bundles_sha1": first_line(
                exec_text(
                    "ares-p09-kb-app",
                    ["sh", "-c", "head -3 /var/lib/killbill/bundles/sha1.yml 2>/dev/null || true"],
                )
            ),
            "formance_ledger_cli": first_line(
                exec_text("ares-p09-formance-ledger", ["/usr/bin/ledger", "--version"])
            ),
            "formance_gateway_cli": first_line(
                exec_text("ares-p09-formance-gateway", ["/usr/bin/caddy", "version"])
            ),
            "stalwart_cli": first_line(
                exec_text("ares-p09-mail-stalwart", ["/usr/local/bin/stalwart", "--version"])
            ),
            "mailpit_cli": first_line(
                exec_text("ares-p09-mail-mailpit", ["/mailpit", "version"])
            ),
            "p03_mariadb": first_line(
                exec_text("ares-p03-three-db", ["mariadb", "--version"])
            ),
            "p09_mariadb": first_line(
                exec_text("ares-p09-erp-db", ["mariadb", "--version"])
            ),
            "kb_mariadb": first_line(
                exec_text("ares-p09-kb-db", ["mariadb", "--version"])
            ),
            "zammad_postgres": first_line(
                exec_text("ares-p03-zammad-pg", ["postgres", "--version"])
            ),
            "formance_postgres": first_line(
                exec_text("ares-p09-formance-db", ["postgres", "--version"])
            ),
            "bridge_postgres": first_line(
                exec_text("ares-p09-bridge-db", ["postgres", "--version"])
            ),
            "p04_postgres": first_line(exec_text("ares-p04-pg", ["postgres", "--version"])),
            "p03_redis": first_line(
                exec_text("ares-p03-three-redis-cache", ["redis-server", "--version"])
            ),
            "p09_redis": first_line(
                exec_text("ares-p09-erp-redis-cache", ["redis-server", "--version"])
            ),
            "zammad_redis": first_line(
                exec_text("ares-p03-zammad-redis", ["redis-server", "--version"])
            ),
            "memcached": first_line(
                exec_text(
                    "ares-p03-zammad-memcached",
                    ["sh", "-c", "memcached -h 2>&1 | head -1"],
                )
            ),
        }
        self.versions = {k: v for k, v in self.versions.items() if v}

    def collect_containers(self):
        rc, out, _ = run(
            [
                "docker",
                "ps",
                "-aq",
                "--filter",
                f"label=com.docker.compose.project={PROJECT}",
            ],
            timeout=20,
        )
        ids = [line.strip() for line in out.splitlines() if line.strip()]
        if not ids:
            return
        rc, out, _ = run(["docker", "inspect", *ids], timeout=30)
        for item in json.loads(out):
            config = item.get("Config") or {}
            host = item.get("HostConfig") or {}
            labels = config.get("Labels") or {}
            log_config = host.get("LogConfig") or {}
            state = item.get("State") or {}
            self.containers.append(
                {
                    "name": (item.get("Name") or "").lstrip("/"),
                    "service": labels.get("com.docker.compose.service"),
                    "image": config.get("Image"),
                    "image_id": item.get("Image"),
                    "repo_digests": item.get("RepoDigests") or [],
                    "state": state.get("Status"),
                    "health": (state.get("Health") or {}).get("Status"),
                    "restart_policy": (host.get("RestartPolicy") or {}).get("Name"),
                    "memory_limit_bytes": host.get("Memory"),
                    "nano_cpus": host.get("NanoCpus"),
                    "pids_limit": host.get("PidsLimit"),
                    "cpu_shares": host.get("CpuShares"),
                    "privileged": host.get("Privileged"),
                    "log_driver": log_config.get("Type"),
                    "log_max_size": (log_config.get("Config") or {}).get("max-size"),
                    "log_max_file": (log_config.get("Config") or {}).get("max-file"),
                }
            )
        self.containers.sort(key=lambda c: c["name"])

    def stage_databases_and_volumes(self):
        # P03 ERPNext: app + its MariaDB + sites/logs/bench-state volumes.
        with self.stopped_service("ares-p03-three-app"):
            self.dump_mariadb("p03_three", "ares-p03-three-db", P03_DBS)
            self.counts["p03_three"] = {
                db: self.mariadb_counts(
                    "ares-p03-three-db",
                    db,
                    (
                        "tabUser",
                        "tabCustomer",
                        "tabSupplier",
                        "tabSales Invoice",
                        "tabPurchase Invoice",
                    ),
                )
                for db in P03_DBS
            }
            self.export_volume(
                "p03_sites",
                "ares-p03-three-app",
                "/home/frappe/frappe-bench/sites",
            )
            self.export_volume(
                "p03_logs",
                "ares-p03-three-app",
                "/home/frappe/frappe-bench/logs",
            )
            self.export_volume(
                "p03_bench_state",
                "ares-p03-three-app",
                "/home/frappe/frappe-bench/p03",
            )

        # P03 Zammad: stop railsserver for DB dump + storage volume.
        with self.stopped_service("ares-p03-zammad-railsserver", timeout=300):
            self.dump_postgres("zammad", "ares-p03-zammad-pg")
            self.counts["zammad"] = self.pg_counts(
                "ares-p03-zammad-pg",
                ("tickets", "users", "ticket_articles", "groups", "roles"),
            )
            self.export_volume(
                "zammad_storage",
                "ares-p03-zammad-railsserver",
                "/opt/zammad/storage",
            )

        # P03 Keycloak staff identity: its own PostgreSQL. The dump is MVCC-consistent,
        # so Keycloak keeps running. Realm, client, user and group state lives only here.
        self.dump_postgres("keycloak", "ares-p03-keycloak-pg")
        self.counts["keycloak"] = self.pg_counts(
            "ares-p03-keycloak-pg",
            ("realm", "client", "user_entity", "keycloak_group"),
        )
        # Static identity material the restored world cannot start without: the Keycloak
        # TLS certificate and the lab CA bundle Zammad trusts. Archived read-only, no stop.
        self.export_volume("keycloak_tls", "ares-p03-keycloak", "/opt/keycloak/conf/tls")
        self.export_volume("zammad_ca", "ares-p03-zammad-railsserver", "/opt/zammad/ca")

        # P09 ERPNext.
        with self.stopped_service("ares-p09-erp-app"):
            self.dump_mariadb("p09_erp", "ares-p09-erp-db", P09_DBS)
            self.counts["p09_erp"] = {
                db: self.mariadb_counts(
                    "ares-p09-erp-db",
                    db,
                    (
                        "tabUser",
                        "tabCustomer",
                        "tabSupplier",
                        "tabSales Invoice",
                        "tabPurchase Invoice",
                    ),
                )
                for db in P09_DBS
            }
            self.export_volume(
                "p09_sites",
                "ares-p09-erp-app",
                "/home/frappe/frappe-bench/sites",
            )
            self.export_volume(
                "p09_logs",
                "ares-p09-erp-app",
                "/home/frappe/frappe-bench/logs",
            )
            self.export_volume(
                "p09_bench_state",
                "ares-p09-erp-app",
                "/home/frappe/frappe-bench/p09",
            )

        # P09 Kill Bill: stop app for DB dump + bundles/config/tomcat volumes.
        with self.stopped_service("ares-p09-kb-app", timeout=300):
            self.dump_mariadb("kb", "ares-p09-kb-db", KB_DBS)
            self.counts["kb"] = {
                "killbill": self.mariadb_counts(
                    "ares-p09-kb-db",
                    "killbill",
                    ("accounts", "invoices", "payments", "subscriptions"),
                ),
                "kaui": self.mariadb_counts("ares-p09-kb-db", "kaui", ()),
            }
            self.export_volume(
                "kb_bundles", "ares-p09-kb-app", "/var/lib/killbill/bundles"
            )
            self.export_volume(
                "kb_config", "ares-p09-kb-app", "/var/lib/killbill/config"
            )
            self.export_volume(
                "kb_tomcat_conf", "ares-p09-kb-app", "/var/lib/tomcat/conf"
            )

        # P09 Formance ledger: stop ledger for its database dump.
        with self.stopped_service("ares-p09-formance-ledger", timeout=240):
            self.dump_postgres("formance", "ares-p09-formance-db")
            self.counts["formance"] = self.pg_counts(
                "ares-p09-formance-db", ("_default.transactions",)
            )

        # P09 bridge DB: MVCC-consistent dump without stopping the worker.
        self.dump_postgres("bridge", "ares-p09-bridge-db")
        self.counts["bridge"] = self.pg_counts(
            "ares-p09-bridge-db",
            (
                "cases",
                "observations",
                "connector_cursors",
                "p09_payments",
                "p09_settlement_jobs",
            ),
        )

        # P04 PostgreSQL over its private Unix socket.
        self.dump_postgres("p04", "ares-p04-pg", socket=True)
        self.counts["p04"] = self.pg_counts(
            "ares-p04-pg",
            (
                "cases",
                "observations",
                "connector_cursors",
                "p04_assignments",
                "p04_work_steps",
                "p04_messages",
            ),
            socket=True,
        )

        # P09 internal mail: Stalwart is the state owner; Mailpit is an
        # ephemeral bounded sink and is intentionally not backed up.
        with self.stopped_service("ares-p09-mail-stalwart", timeout=180):
            self.export_volume(
                "stalwart_data", "ares-p09-mail-stalwart", "/var/lib/stalwart"
            )
            self.export_volume(
                "stalwart_etc", "ares-p09-mail-stalwart", "/etc/stalwart"
            )

    def stage_host_state(self):
        home = self.home
        # OpenRig: consistent SQLite copy plus the rest of its home, skipping
        # WAL/SHM files and runtime sockets.
        openrig_src = home / "ares-p04" / "openrig"
        self.copy_tree(
            openrig_src,
            "host/home/ares-p04/openrig",
            exclude_names={
                "openrig.sqlite",
                "openrig.sqlite-wal",
                "openrig.sqlite-shm",
            },
        )
        self.counts["openrig_sqlite"] = self.sqlite_backup(
            openrig_src / "openrig.sqlite",
            "host/home/ares-p04/openrig/openrig.sqlite",
        )

        self.copy_tree(
            home / "ares-p04",
            "host/home/ares-p04",
            exclude_names={
                "node_modules",
                "hermes-src",
                "hermes-venv",
                "hermes-venv314",
                "hermes-venv312-old",
                "pg-socket",
            },
            exclude_prefixes=("openrig",),
        )
        self.copy_tree(
            home / "ares-connector",
            "host/home/ares-connector",
            exclude_names={"node_modules"},
        )
        self.copy_tree(
            home / "ares-stage",
            "host/home/ares-stage",
            exclude_names={"node_modules"},
            exclude_prefixes=("p03/frappe", "p09/frappe", "p09/plugin"),
            exclude_suffixes=(".tgz",),
        )
        self.copy_file(home / "seed-p08-ares.py", "host/home/seed-p08-ares.py")
        self.copy_tree(self.opt_home / "zammad", "host/opt/ares/zammad")
        self.copy_tree(
            self.opt_home / "copperline",
            "host/opt/ares/copperline",
            exclude_prefixes=("backup-stage",),
        )

        # Host configuration and scheduler state.
        self.copy_file(Path("/etc/docker/daemon.json"), "host/etc/docker-daemon.json")
        self.copy_file(
            Path("/etc/systemd/system/ares-copperline.service"),
            "host/etc/ares-copperline.service",
        )
        self.copy_file(Path("/etc/hosts"), "host/etc/hosts")
        self.copy_file(
            Path("/etc/logrotate.d/ares-copperline"),
            "host/etc/logrotate-ares-copperline",
        )
        self.copy_file(
            Path("/etc/systemd/journald.conf.d/ares.conf"),
            "host/etc/journald-ares.conf",
        )
        rc, out, _ = run(["crontab", "-l"], check=False, timeout=15)
        crontab_path = self.stage / "host" / "etc" / "crontab.txt"
        crontab_path.parent.mkdir(parents=True, exist_ok=True)
        crontab_path.write_text(out if rc == 0 else "")
        os.chmod(crontab_path, 0o600)
        lines = []
        for unit in ("docker.service", "containerd.service", "ares-copperline.service"):
            rc, out, _ = run(["systemctl", "is-enabled", unit], check=False, timeout=10)
            lines.append(f"{unit} {out.strip() or f'rc={rc}'}")
        enabled_path = self.stage / "host" / "etc" / "systemd-enabled.txt"
        enabled_path.write_text("\n".join(lines) + "\n")

    def write_manifest(self):
        files = []
        for root, dirs, names in os.walk(self.stage, followlinks=False):
            dirs.sort()
            names.sort()
            link_dirs = [
                d for d in dirs if os.path.islink(os.path.join(root, d))
            ]
            for d in link_dirs:
                dirs.remove(d)
            entries = sorted(names + link_dirs)
            for name in entries:
                path = Path(root) / name
                rel = path.relative_to(self.stage).as_posix()
                if rel in {"MANIFEST.json", "manifest.sha256"}:
                    continue
                if path.is_symlink():
                    files.append(
                        {"path": rel, "type": "symlink", "target": os.readlink(path)}
                    )
                    continue
                if not path.is_file():
                    continue
                digest = hashlib.sha256()
                with path.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                        digest.update(chunk)
                files.append(
                    {"path": rel, "bytes": path.stat().st_size, "sha256": digest.hexdigest()}
                )
        files.sort(key=lambda item: item["path"])
        platform = {}
        try:
            for line in Path("/etc/os-release").read_text().splitlines():
                if line.startswith("PRETTY_NAME="):
                    platform["os"] = line.split("=", 1)[1].strip().strip('"')
        except OSError:
            pass
        platform["kernel"] = os.uname().release
        manifest = {
            "schema": 1,
            "project": PROJECT,
            "created_at": self.created_at,
            "boot_id": self.boot_id,
            "platform": platform,
            "versions": self.versions,
            "containers": self.containers,
            "databases": self.databases,
            "volumes": self.volumes,
            "state_counts": self.counts,
            "notes": self.notes,
            "files": files,
        }
        manifest_path = self.stage / "MANIFEST.json"
        manifest_bytes = (json.dumps(manifest, indent=1, sort_keys=True) + "\n").encode("utf-8")
        manifest_path.write_bytes(manifest_bytes)
        digest = hashlib.sha256(manifest_bytes).hexdigest()
        (self.stage / "manifest.sha256").write_text(f"{digest}  MANIFEST.json\n")
        log(f"manifest files={len(files)} sha256={digest}")
        return digest

    def run(self):
        import fcntl

        self.stage_root.mkdir(parents=True, exist_ok=True)
        os.chmod(self.stage_root, 0o700)
        lock_path = self.home / ".ares-backup-export.lock"
        lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise RuntimeError("another backup export is already running")
            self.stage.mkdir(mode=0o700)
            log(f"backup staging {self.stage} created_at={self.created_at}")
            try:
                self.collect_versions()
                self.collect_containers()
                self.stage_databases_and_volumes()
                self.stage_host_state()
                self.write_manifest()
                log("streaming tar.gz to stdout")
                proc = subprocess.run(["tar", "-C", str(self.stage), "-czf", "-", "."])
                if proc.returncode != 0:
                    raise RuntimeError(f"tar stream failed rc={proc.returncode}")
                log("backup export complete")
            finally:
                shutil.rmtree(self.stage, ignore_errors=True)
                try:
                    self.stage_root.rmdir()
                except OSError:
                    pass
        finally:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--opt-home", default=str(DEFAULT_OPT_HOME))
    parser.add_argument("--compose-file", default=str(DEFAULT_COMPOSE))
    parser.add_argument(
        "--stage-root",
        default=os.environ.get("ARES_BACKUP_STAGE_ROOT")
        or str(Path.home() / "ares-backup-stage"),
    )
    args = parser.parse_args()
    try:
        Backup(args.opt_home, args.compose_file, args.stage_root).run()
    except Exception as exc:  # noqa: BLE001
        log(f"BACKUP FAILED: {exc}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
