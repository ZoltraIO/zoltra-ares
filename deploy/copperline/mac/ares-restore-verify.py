#!/usr/bin/env python3
"""Rehearse a restore of one encrypted backup into an isolated local target.

Runs on the backup Mac. Decrypts the selected snapshot into a private temporary
directory, verifies the manifest and every file checksum again, loads each
database dump into a throwaway Docker database container with --network none
using the same pinned database images as the lab, and compares real restored
row/table counts against MANIFEST state_counts. The OpenRig SQLite copy is
checked with sqlite integrity_check and table counts. All throwaway containers
and plaintext temporary files are removed afterwards.

A failure records environment_available=false in state/restore-status.json and
alerts through restore_verification_failure. No partially restored system may
accept actions; retry from another snapshot into a clean destination.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_MARIADB_IMAGE = (
    "mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8"
)
DEFAULT_POSTGRES_IMAGE = (
    "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d"
)
SAFE_SQL_IDENT = re.compile(r"^[A-Za-z0-9_.]+$")
PG_TABLES_SQL = (
    "SELECT COUNT(*) FROM information_schema.tables "
    "WHERE table_schema NOT IN ('pg_catalog','information_schema')"
)


class RestoreError(RuntimeError):
    pass


def mariadb_ident(name):
    """Quote a MariaDB identifier such as Frappe's 'tabPurchase Invoice'."""
    if not isinstance(name, str) or not name or any(ord(ch) < 32 for ch in name):
        raise RestoreError("unsafe MariaDB identifier in manifest")
    return "`" + name.replace("`", "``") + "`"


def iso_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_backup_module():
    path = Path(__file__).resolve().with_name("ares-backup.py")
    spec = importlib.util.spec_from_file_location("ares_backup", path)
    if spec is None or spec.loader is None:
        raise RestoreError("cannot load ares-backup.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(cmd, timeout=120, stdin=None, text=True, env=None):
    try:
        return subprocess.run(
            cmd,
            capture_output=True,
            text=text,
            stdin=stdin,
            timeout=timeout,
            env=env,
        )
    except Exception as exc:  # noqa: BLE001
        raise RestoreError(f"{cmd[0]} failed: {exc}") from exc


def require_ok(proc, label):
    if proc.returncode != 0:
        err = proc.stderr or b""
        if isinstance(err, bytes):
            err = err.decode("utf-8", "replace")
        tail = err.strip().splitlines()
        raise RestoreError(
            f"{label} failed rc={proc.returncode}: {tail[-1][:300] if tail else ''}"
        )
    return proc


def pick_snapshot(root, snapshot_id=None):
    snapshots = Path(root) / "snapshots"
    if not snapshots.is_dir():
        raise RestoreError(f"snapshots directory missing: {snapshots}")
    if snapshot_id:
        if "/" in snapshot_id or snapshot_id.startswith("."):
            raise RestoreError("invalid snapshot id")
        entry = snapshots / snapshot_id
        if not (entry / "snapshot.json").is_file():
            raise RestoreError(f"snapshot not found: {snapshot_id}")
        return entry, json.loads((entry / "snapshot.json").read_text())
    candidates = []
    for entry in snapshots.iterdir():
        if entry.name.startswith(".") or not entry.is_dir():
            continue
        meta_path = entry / "snapshot.json"
        if not meta_path.is_file():
            continue
        try:
            meta = json.loads(meta_path.read_text())
        except (OSError, ValueError):
            continue
        created = meta.get("created_at") or ""
        candidates.append((created, entry.name, entry, meta))
    if not candidates:
        raise RestoreError("no completed snapshots found")
    candidates.sort()
    _, _, entry, meta = candidates[-1]
    return entry, meta


def decrypt_snapshot(gpg, env, cipher_path, plain_path):
    proc = run(
        [
            gpg,
            "--batch",
            "--quiet",
            "--no-tty",
            "--yes",
            "--output",
            str(plain_path),
            "--decrypt",
            str(cipher_path),
        ],
        timeout=1800,
        env=env,
    )
    if proc.returncode != 0:
        tail = (proc.stderr or "").strip().splitlines()
        raise RestoreError(
            "gpg decrypt failed: " + (tail[-1][:300] if tail else f"rc={proc.returncode}")
        )
    if not plain_path.is_file():
        raise RestoreError("gpg produced no plaintext archive")


def extract_regular_files(plain_path, destination):
    """Extract regular files and directories safely; symlinks are not needed."""
    skipped_links = 0
    destination = Path(destination)
    with tarfile.open(plain_path, "r:gz") as archive:
        for member in archive:
            name = member.name
            while name.startswith("./"):
                name = name[2:]
            name = name.strip("/")
            if not name or name == ".":
                continue
            parts = Path(name).parts
            if any(part in ("..", "") for part in parts) or os.path.isabs(member.name):
                raise RestoreError(f"unsafe archive member path: {member.name}")
            target = destination / name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if member.issym():
                skipped_links += 1
                continue
            if not member.isfile():
                raise RestoreError(f"unexpected archive member type: {name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            source = archive.extractfile(member)
            if source is None:
                raise RestoreError(f"cannot extract {name}")
            with target.open("wb") as handle:
                shutil.copyfileobj(source, handle)
            os.chmod(target, 0o600)
    return skipped_links


def wait_ready(container, check_script, timeout=150):
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        state = run(["docker", "inspect", "-f", "{{.State.Running}}", container], timeout=15)
        if state.returncode != 0 or state.stdout.strip() != "true":
            logs = run(["docker", "logs", "--tail", "20", container], timeout=15)
            detail = ((logs.stdout or "") + (logs.stderr or "")).strip().splitlines()
            raise RestoreError(
                f"container {container} exited during startup: "
                + (detail[-1][:300] if detail else "no logs")
            )
        proc = run(["docker", "exec", container, "sh", "-c", check_script], timeout=20)
        if proc.returncode == 0:
            return
        last = (proc.stderr or proc.stdout or "").strip()[:200]
        time.sleep(2)
    raise RestoreError(f"container {container} not ready within {timeout}s: {last}")


def check_expected_counts(expected, got, prefix=""):
    mismatches = []
    for key, value in expected.items():
        path = f"{prefix}{key}"
        if isinstance(value, dict):
            actual = got.get(key, {})
            mismatches.extend(check_expected_counts(value, actual, path + "."))
        else:
            actual = got.get(key)
            if actual != value:
                mismatches.append({"path": path, "expected": value, "restored": actual})
    return mismatches


def restore_mariadb(key, dump_path, expected, image, prefix):
    results = {}
    expected_dbs = expected if isinstance(expected, dict) else {}
    container = f"{prefix}mdb-{key.replace('_', '-')}-{secrets.token_hex(3)}"
    password = secrets.token_hex(24)
    dump_dir = str(dump_path.parent.resolve())
    started = False
    try:
        proc = run(
            [
                "docker",
                "run",
                "-d",
                "--rm",
                "--network",
                "none",
                "--name",
                container,
                "-e",
                f"MARIADB_ROOT_PASSWORD={password}",
                "-v",
                f"{dump_dir}:/restore:ro",
                image,
            ],
            timeout=120,
        )
        require_ok(proc, f"docker run mariadb for {key}")
        started = True
        wait_ready(
            container,
            'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-admin ping '
            "-h 127.0.0.1 --protocol=TCP -uroot --silent",
        )
        with dump_path.open("rb") as handle:
            load = run(
                [
                    "docker",
                    "exec",
                    "-i",
                    container,
                    "sh",
                    "-c",
                    'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot --batch',
                ],
                stdin=handle,
                timeout=900,
            )
        require_ok(load, f"mariadb restore {key}")

        def count(sql):
            proc = run(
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
                timeout=60,
            )
            if proc.returncode != 0:
                return None
            lines = proc.stdout.strip().splitlines()
            if not lines:
                return None
            value = lines[0].strip()
            return int(value) if value.lstrip("-").isdigit() else None

        restored = {}
        for database in expected_dbs:
            if not SAFE_SQL_IDENT.match(database):
                raise RestoreError(f"unsafe database name in manifest: {database}")
            db_info = {}
            db_info["tables"] = count(
                "SELECT COUNT(*) FROM information_schema.tables "
                f"WHERE table_schema='{database}'"
            )
            expected_db = expected_dbs[database]
            if isinstance(expected_db, dict):
                for table, value in expected_db.items():
                    if table == "tables" or not isinstance(value, int):
                        continue
                    db_info[table] = count(
                        "SELECT COUNT(*) FROM "
                        f"{mariadb_ident(database)}.{mariadb_ident(table)}"
                    )
            restored[database] = db_info
        mismatches = check_expected_counts(expected_dbs, restored)
        results = {
            "engine": "mariadb",
            "image": image,
            "dump": dump_path.name,
            "expected": expected_dbs,
            "restored": restored,
            "mismatches": mismatches,
            "matches": not mismatches,
        }
        return results
    finally:
        if started:
            run(["docker", "rm", "-f", container], timeout=60)


def restore_postgres(key, dump_path, expected, image, prefix):
    container = f"{prefix}pg-{key.replace('_', '-')}-{secrets.token_hex(3)}"
    password = secrets.token_hex(24)
    dump_dir = str(dump_path.parent.resolve())
    started = False
    try:
        proc = run(
            [
                "docker",
                "run",
                "-d",
                "--rm",
                "--network",
                "none",
                "--name",
                container,
                "-e",
                f"POSTGRES_PASSWORD={password}",
                "-e",
                "POSTGRES_USER=postgres",
                "-e",
                "POSTGRES_DB=restore",
                "-v",
                f"{dump_dir}:/restore:ro",
                image,
            ],
            timeout=120,
        )
        require_ok(proc, f"docker run postgres for {key}")
        started = True
        wait_ready(container, "pg_isready -U postgres -d restore")
        with dump_path.open("rb") as handle:
            load = run(
                [
                    "docker",
                    "exec",
                    "-i",
                    container,
                    "sh",
                    "-c",
                    "exec psql -v ON_ERROR_STOP=1 -U postgres -d restore -q -f -",
                ],
                stdin=handle,
                timeout=900,
            )
        require_ok(load, f"postgres restore {key}")

        def scalar(sql):
            proc = run(
                [
                    "docker",
                    "exec",
                    container,
                    "sh",
                    "-c",
                    'exec psql -U postgres -d restore -At -c "$1"',
                    "sh",
                    sql,
                ],
                timeout=60,
            )
            if proc.returncode != 0:
                return None
            lines = proc.stdout.strip().splitlines()
            if not lines:
                return None
            value = lines[0].strip()
            return int(value) if value.lstrip("-").isdigit() else None

        restored = {"tables": scalar(PG_TABLES_SQL)}
        for table, value in expected.items():
            if table == "tables" or not isinstance(value, int):
                continue
            if not SAFE_SQL_IDENT.match(table):
                raise RestoreError(f"unsafe table name in manifest: {table}")
            restored[table] = scalar(f"SELECT COUNT(*) FROM {table}")
        mismatches = check_expected_counts(expected, restored)
        return {
            "engine": "postgres",
            "image": image,
            "dump": dump_path.name,
            "expected": expected,
            "restored": restored,
            "mismatches": mismatches,
            "matches": not mismatches,
        }
    finally:
        if started:
            run(["docker", "rm", "-f", container], timeout=60)


def verify_sqlite(path, expected):
    uri = f"file:{path}?mode=ro"
    source = sqlite3.connect(uri, uri=True)
    try:
        integrity = source.execute("PRAGMA integrity_check").fetchone()[0]
        tables = [
            row[0]
            for row in source.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
            ).fetchall()
        ]
        counts = {}
        for table in tables:
            counts[table] = source.execute(
                f'SELECT COUNT(*) FROM "{table}"'
            ).fetchone()[0]
    finally:
        source.close()
    restored = {
        "tables": len(tables),
        "integrity_check": integrity,
        "counts": counts,
    }
    mismatches = check_expected_counts(expected or {}, restored)
    if integrity != "ok":
        mismatches.append(
            {"path": "integrity_check", "expected": "ok", "restored": integrity}
        )
    return {
        "restored": restored,
        "expected": expected,
        "mismatches": mismatches,
        "matches": not mismatches,
    }


def send_restore_alert(root, message, details):
    bin_dir = Path(root) / "bin"
    alert_bin = bin_dir / "ares-alert"
    if not alert_bin.is_file():
        alert_bin = Path(__file__).resolve().with_name("ares-alert")
    env = os.environ.copy()
    env["ARES_P02_BACKUP_ROOT"] = str(root)
    try:
        subprocess.run(
            [
                str(alert_bin),
                "restore_verification_failure",
                message,
                "--details",
                json.dumps(details or {}, separators=(",", ":"), sort_keys=True),
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except Exception:  # noqa: BLE001
        pass


def write_status(root, receipt):
    state_dir = Path(root) / "state"
    state_dir.mkdir(parents=True, exist_ok=True)
    path = state_dir / "restore-status.json"
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(receipt, indent=1, sort_keys=True) + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, path)


def verify_restore(args):
    root = Path(args.root)
    (root / "state").mkdir(parents=True, exist_ok=True)
    backup = load_backup_module()
    started_at = iso_now()
    entry, meta = pick_snapshot(root, args.snapshot)
    cipher_path = entry / (meta.get("ciphertext") or "backup.tar.gpg")
    receipt = {
        "schema": 1,
        "restore_ok": False,
        "environment_available": None,
        "started_at": started_at,
        "snapshot": entry.name,
        "snapshot_created_at": meta.get("created_at"),
        "expected_ciphertext_sha256": meta.get("ciphertext_sha256"),
        "target": "isolated local Docker containers (--network none) on the backup Mac",
    }
    work = Path(tempfile.mkdtemp(prefix="ares-restore-verify-", dir=str(root / "state")))
    os.chmod(work, 0o700)
    prefix = f"ares-restore-verify-{secrets.token_hex(3)}-"
    try:
        if not cipher_path.is_file():
            raise RestoreError(f"ciphertext missing: {cipher_path}")
        cipher_sha = sha256_file(cipher_path)
        receipt["ciphertext_sha256"] = cipher_sha
        if meta.get("ciphertext_sha256") and cipher_sha != meta["ciphertext_sha256"]:
            raise RestoreError("ciphertext checksum does not match snapshot.json")
        plain_path = work / "backup.tar.gz"
        decrypt_snapshot(args.gpg, backup.gpg_env(root), cipher_path, plain_path)
        with plain_path.open("rb") as handle:
            summary = backup.verify_plaintext_stream(handle)
        receipt["manifest_sha256"] = summary["manifest_sha256"]
        receipt["files_verified"] = summary["files"]
        receipt["file_bytes"] = summary["file_bytes"]
        receipt["snapshot_created_at"] = summary.get("created_at")
        if meta.get("manifest_sha256") and summary["manifest_sha256"] != meta["manifest_sha256"]:
            raise RestoreError("manifest checksum does not match snapshot.json")
        extract_dir = work / "extracted"
        extract_dir.mkdir(mode=0o700)
        skipped_links = extract_regular_files(plain_path, extract_dir)
        receipt["symlinks_skipped"] = skipped_links
        plain_path.unlink()
        extracted_files = sum(1 for p in extract_dir.rglob("*") if p.is_file())
        if extracted_files != summary["files"] + 2:
            raise RestoreError(
                f"extracted file count {extracted_files} does not match manifest "
                f"({summary['files']} listed + 2 manifest files)"
            )
        receipt["extracted_files"] = extracted_files
        receipt["versions"] = summary.get("versions") or {}
        receipt["volumes"] = {
            key: value.get("files", 0)
            for key, value in (summary.get("volumes") or {}).items()
        }

        databases = summary.get("databases") or {}
        counts = summary.get("state_counts") or {}
        db_results = {}
        for key in sorted(databases):
            info = databases[key]
            dump_rel = info.get("dump")
            if not dump_rel:
                raise RestoreError(f"manifest database entry {key} has no dump path")
            dump_path = extract_dir / dump_rel
            if not dump_path.is_file():
                raise RestoreError(f"dump missing after extract: {dump_rel}")
            expected = counts.get(key) or {}
            if info.get("engine") == "mariadb":
                db_results[key] = restore_mariadb(
                    key, dump_path, expected, args.mariadb_image, prefix
                )
            elif info.get("engine") == "postgres":
                db_results[key] = restore_postgres(
                    key, dump_path, expected, args.postgres_image, prefix
                )
            else:
                raise RestoreError(f"unknown engine for {key}: {info.get('engine')}")
        receipt["databases"] = db_results
        for key, value in db_results.items():
            if not value.get("matches"):
                raise RestoreError(f"restored counts mismatch for {key}: {value['mismatches']}")

        sqlite_rel = "host/home/ares-p04/openrig/openrig.sqlite"
        sqlite_path = extract_dir / sqlite_rel
        if not sqlite_path.is_file():
            raise RestoreError("OpenRig SQLite copy missing from backup")
        sqlite_check = verify_sqlite(sqlite_path, counts.get("openrig_sqlite"))
        receipt["openrig_sqlite"] = sqlite_check
        if not sqlite_check["matches"]:
            raise RestoreError(
                f"OpenRig SQLite mismatch: {sqlite_check['mismatches']}"
            )

        native_dir = extract_dir / "host" / "home" / "ares-connector" / "native-state"
        ledgers = {}
        if native_dir.is_dir():
            for ledger in sorted(native_dir.glob("*/ledger.json")):
                ledgers[ledger.parent.name] = sha256_file(ledger)
        receipt["connector_native_ledgers"] = ledgers
        if not ledgers:
            raise RestoreError("connector native-state ledgers missing from backup")
        receipt["connector_state"] = {
            "ledger_count": len(ledgers),
            "accepted_files": len(
                list((native_dir).glob("*/accepted.json")) if native_dir.is_dir() else []
            ),
        }
        receipt["restore_ok"] = True
        receipt["environment_available"] = True
        receipt["completed_at"] = iso_now()
        write_status(root, receipt)
        return receipt, None
    except Exception as exc:  # noqa: BLE001
        message = str(exc)[:400]
        receipt["error"] = message
        receipt["completed_at"] = iso_now()
        receipt["environment_available"] = False
        receipt["note"] = (
            "Restore verification failed. Treat the restored world as unavailable: "
            "do not allow agents, connector or hosted ARES to act on it. Keep the "
            "failed receipt and ciphertext for diagnosis and retry from a known-good "
            "snapshot into a clean destination."
        )
        write_status(root, receipt)
        send_restore_alert(
            root,
            f"Copperline restore verification failed for {entry.name}: {message}",
            {"snapshot": entry.name},
        )
        return receipt, exc
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--root",
        default=os.environ.get("ARES_P02_BACKUP_ROOT")
        or str(Path.home() / ".ares-p02-backup"),
    )
    parser.add_argument("--snapshot", default=None)
    parser.add_argument("--gpg", default=None)
    parser.add_argument("--mariadb-image", default=DEFAULT_MARIADB_IMAGE)
    parser.add_argument("--postgres-image", default=DEFAULT_POSTGRES_IMAGE)
    parser.add_argument("--output", default=None)
    args = parser.parse_args()
    if not args.gpg:
        for candidate in ("/opt/homebrew/bin/gpg", "/usr/local/bin/gpg"):
            if Path(candidate).is_file():
                args.gpg = candidate
                break
        else:
            args.gpg = shutil.which("gpg") or "gpg"
    root = Path(args.root)
    (root / "state").mkdir(parents=True, exist_ok=True)
    receipt, error = verify_restore(args)
    text = json.dumps(receipt, indent=1, sort_keys=True) + "\n"
    if args.output:
        Path(args.output).write_text(text)
    sys.stdout.write(text)
    return 1 if error is not None else 0


if __name__ == "__main__":
    sys.exit(main())
