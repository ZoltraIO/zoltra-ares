#!/usr/bin/env python3
"""Daily encrypted off-host backup for the ARES Copperline lab.

Runs on the backup Mac (launchd daily or on demand). The host export streams
over SSH and is encrypted with the existing GPG recipient before anything is
written to local disk. The ciphertext is then verified by decrypting it in
memory, checking MANIFEST.json and every recorded file checksum, and only then
published atomically as snapshots/<stamp>/ with snapshot.json.

Retention keeps the latest snapshot in each of the last 7 daily, 4 weekly and
3 monthly buckets. Any failure is reported through the single alert path
(category backup_failure).
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = 1
MAX_MANIFEST_BYTES = 64 * 1024 * 1024
LOG_LIMIT_BYTES = 1_000_000
EXPORT_TIMEOUT = 1800
VERIFY_TIMEOUT = 900
DAILY_KEEP = 7
WEEKLY_KEEP = 4
MONTHLY_KEEP = 3
REMOTE_EXPORT = "python3 /opt/ares/copperline/bin/ares-backup-export.py"


class BackupError(RuntimeError):
    pass


def iso_now(now=None):
    ts = now if now is not None else datetime.now(timezone.utc).timestamp()
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(value):
    if not value:
        return None
    text = str(value).strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _normalize_member(name):
    while name.startswith("./"):
        name = name[2:]
    return name.strip("/")


def verify_plaintext_stream(fileobj):
    """Verify a plaintext backup tar.gz stream against its embedded manifest.

    Nothing is written to disk. Returns a JSON-serializable summary.
    """
    manifest_bytes = None
    manifest_digest_text = None
    actual = {}
    symlinks = {}
    try:
        archive = tarfile.open(fileobj=fileobj, mode="r|gz")
    except (tarfile.TarError, OSError) as exc:
        raise BackupError(f"cannot open backup tar stream: {exc}") from exc
    try:
        for member in archive:
            rel = _normalize_member(member.name)
            if not rel or rel == ".":
                continue
            if member.isdir():
                continue
            if member.issym():
                symlinks[rel] = member.linkname
                continue
            if member.islnk():
                raise BackupError(f"unexpected hard link in backup: {rel}")
            if not member.isfile():
                raise BackupError(f"unexpected non-regular file in backup: {rel}")
            handle = archive.extractfile(member)
            if handle is None:
                raise BackupError(f"cannot read backup entry: {rel}")
            digest = hashlib.sha256()
            size = 0
            if rel == "MANIFEST.json":
                chunks = []
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    size += len(chunk)
                    if size > MAX_MANIFEST_BYTES:
                        raise BackupError("MANIFEST.json too large")
                    chunks.append(chunk)
                manifest_bytes = b"".join(chunks)
                continue
            if rel == "manifest.sha256":
                data = handle.read(4097)
                size = len(data)
                if size > 4096:
                    raise BackupError("manifest.sha256 too large")
                manifest_digest_text = data.decode("utf-8", "replace")
                continue
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                size += len(chunk)
                digest.update(chunk)
            actual[rel] = {"bytes": size, "sha256": digest.hexdigest()}
    finally:
        archive.close()

    if manifest_bytes is None:
        raise BackupError("backup stream has no MANIFEST.json")
    if manifest_digest_text is None:
        raise BackupError("backup stream has no manifest.sha256")
    manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
    expected_line = f"{manifest_sha256}  MANIFEST.json"
    lines = [line.strip() for line in manifest_digest_text.splitlines() if line.strip()]
    if lines != [expected_line]:
        raise BackupError("manifest.sha256 does not match MANIFEST.json")
    try:
        manifest = json.loads(manifest_bytes)
    except ValueError as exc:
        raise BackupError(f"MANIFEST.json invalid: {exc}") from exc
    if manifest.get("schema") != 1:
        raise BackupError(f"unsupported manifest schema: {manifest.get('schema')}")
    listed = {}
    listed_links = {}
    for entry in manifest.get("files") or []:
        if not isinstance(entry, dict) or not entry.get("path"):
            raise BackupError("manifest file entry invalid")
        if entry.get("type") == "symlink":
            listed_links[entry["path"]] = entry.get("target")
        else:
            listed[entry["path"]] = {
                "bytes": entry.get("bytes"),
                "sha256": entry.get("sha256"),
            }
    missing = sorted(set(listed) - set(actual))
    extra = sorted(set(actual) - set(listed))
    if missing:
        raise BackupError(f"manifest lists files missing from archive: {missing[:5]}")
    if extra:
        raise BackupError(f"archive has files missing from manifest: {extra[:5]}")
    for rel, expected in listed.items():
        got = actual[rel]
        if got["sha256"] != expected["sha256"] or got["bytes"] != expected["bytes"]:
            raise BackupError(f"checksum mismatch for {rel}")
    if symlinks != listed_links:
        raise BackupError("symlink entries do not match manifest")

    summary = {
        "manifest_sha256": manifest_sha256,
        "created_at": manifest.get("created_at"),
        "boot_id": manifest.get("boot_id"),
        "platform": manifest.get("platform"),
        "versions": manifest.get("versions") or {},
        "containers": manifest.get("containers") or [],
        "databases": manifest.get("databases") or {},
        "volumes": manifest.get("volumes") or {},
        "state_counts": manifest.get("state_counts") or {},
        "notes": manifest.get("notes") or [],
        "files": len(listed),
        "file_bytes": sum(v["bytes"] or 0 for v in actual.values()),
        "symlinks": len(symlinks),
    }
    return summary


def _bucket_keys(ts):
    dt = datetime.fromtimestamp(ts, timezone.utc)
    iso = dt.isocalendar()
    return {
        "day": dt.date().isoformat(),
        "week": f"{iso.year}-W{iso.week:02d}",
        "month": dt.strftime("%Y-%m"),
    }


def select_retention(snapshots):
    """Choose snapshots to keep: latest per bucket for 7 daily/4 weekly/3 monthly.

    snapshots: iterable of {"id": str, "created_ts": float}.
    Returns (keep_ids, selected_buckets).
    """
    ordered = sorted(snapshots, key=lambda s: (-float(s["created_ts"]), str(s["id"])))
    limits = (("day", DAILY_KEEP, "daily"), ("week", WEEKLY_KEEP, "weekly"), ("month", MONTHLY_KEEP, "monthly"))
    selected = {"daily": [], "weekly": [], "monthly": []}
    for bucket, limit, name in limits:
        seen = set()
        for snap in ordered:
            key = _bucket_keys(float(snap["created_ts"]))[bucket]
            if key in seen:
                continue
            seen.add(key)
            selected[name].append(snap["id"])
            if len(seen) >= limit:
                break
    keep = sorted(set(selected["daily"]) | set(selected["weekly"]) | set(selected["monthly"]))
    return keep, selected


def snapshot_entries(root):
    snapshots_dir = Path(root) / "snapshots"
    entries = []
    if not snapshots_dir.is_dir():
        return entries
    for entry in sorted(snapshots_dir.iterdir()):
        if entry.name.startswith(".") or not entry.is_dir():
            continue
        meta_path = entry / "snapshot.json"
        if not meta_path.is_file():
            continue
        try:
            meta = json.loads(meta_path.read_text())
        except (OSError, ValueError):
            continue
        created_ts = parse_iso(meta.get("created_at")) or parse_iso(meta.get("completed_at"))
        if created_ts is None:
            continue
        entries.append(
            {
                "id": entry.name,
                "created_ts": created_ts,
                "created_at": meta.get("created_at"),
                "path": entry,
            }
        )
    return entries


def prune_snapshots(root, now, keep_id=None, dry_run=False):
    entries = snapshot_entries(root)
    info = [{"id": e["id"], "created_ts": e["created_ts"]} for e in entries]
    keep, buckets = select_retention(info)
    if keep_id and keep_id not in keep:
        keep.append(keep_id)
    keep_set = set(keep)
    removed = []
    for entry in entries:
        if entry["id"] in keep_set:
            continue
        removed.append(entry["id"])
        if not dry_run:
            shutil.rmtree(entry["path"])
    # Remove stale incomplete partial snapshots older than one day.
    snapshots_dir = Path(root) / "snapshots"
    stale_partials = []
    if snapshots_dir.is_dir():
        for entry in snapshots_dir.iterdir():
            if not entry.name.startswith(".partial-") or not entry.is_dir():
                continue
            try:
                age = now - entry.stat().st_mtime
            except OSError:
                continue
            if age > 86400:
                stale_partials.append(entry.name)
                if not dry_run:
                    shutil.rmtree(entry, ignore_errors=True)
    return {"kept": keep, "removed": removed, "buckets": buckets, "stale_partials": stale_partials}


def append_log(root, line):
    logs = Path(root) / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    path = logs / "backup.log"
    if path.exists() and path.stat().st_size > LOG_LIMIT_BYTES:
        os.replace(path, logs / "backup.log.1")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (line.rstrip("\n") + "\n").encode("utf-8"))
    finally:
        os.close(fd)


def send_alert(root, message, details):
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
                "backup_failure",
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


def read_recipient(root, override):
    if override:
        return override.strip()
    path = Path(root) / "recipient.fpr"
    if not path.is_file():
        raise BackupError(f"GPG recipient fingerprint missing at {path}")
    value = path.read_text().strip()
    if not value:
        raise BackupError("GPG recipient fingerprint file is empty")
    return value


def gpg_env(root):
    env = os.environ.copy()
    gnupg_home = Path(root) / "gnupg"
    if gnupg_home.is_dir():
        env["GNUPGHOME"] = str(gnupg_home)
    return env


def encrypt_export(ssh_bin, host, remote_export, gpg_bin, recipient, root, out_path):
    """Stream SSH export stdout into gpg encryption without plaintext on disk."""
    env = gpg_env(root)
    ssh_cmd = [
        ssh_bin,
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        host,
        remote_export,
    ]
    gpg_cmd = [
        gpg_bin,
        "--batch",
        "--yes",
        "--trust-model",
        "always",
        "--recipient",
        recipient,
        "--output",
        str(out_path),
        "--encrypt",
    ]
    with open(os.devnull, "rb") as devnull:
        ssh = subprocess.Popen(
            ssh_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=devnull
        )
        gpg = subprocess.Popen(
            gpg_cmd,
            stdin=ssh.stdout,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert ssh.stdout is not None
        ssh.stdout.close()
        try:
            _, gpg_err = gpg.communicate(timeout=EXPORT_TIMEOUT)
        except subprocess.TimeoutExpired:
            gpg.kill()
            ssh.kill()
            gpg.communicate()
            ssh.wait()
            raise BackupError("backup export timed out")
        try:
            ssh.wait(timeout=30)
        except subprocess.TimeoutExpired:
            ssh.kill()
            ssh.wait()
            raise BackupError("ssh export did not exit after encryption")
        ssh_err = ssh.stderr.read() if ssh.stderr else b""
        if ssh.stderr:
            ssh.stderr.close()
        if gpg.stderr:
            gpg.stderr.close()
        ssh_rc = ssh.returncode
        gpg_rc = gpg.returncode
    if ssh_rc != 0:
        tail = ssh_err.decode("utf-8", "replace").strip().splitlines()
        message = tail[-1][:300] if tail else ""
        raise BackupError(f"host export failed rc={ssh_rc}: {message}")
    if gpg_rc != 0:
        tail = gpg_err.decode("utf-8", "replace").strip().splitlines()
        message = tail[-1][:300] if tail else ""
        raise BackupError(f"gpg encryption failed rc={gpg_rc}: {message}")
    if not out_path.is_file() or out_path.stat().st_size == 0:
        raise BackupError("encrypted archive was not written")


def verify_encrypted(gpg_bin, root, cipher_path):
    env = gpg_env(root)
    cmd = [gpg_bin, "--batch", "--quiet", "--no-tty", "--decrypt", str(cipher_path)]
    with open(os.devnull, "rb") as devnull, tempfile.TemporaryFile() as errfile:
        proc = subprocess.Popen(
            cmd,
            stdin=devnull,
            stdout=subprocess.PIPE,
            stderr=errfile,
            env=env,
        )
        assert proc.stdout is not None
        try:
            summary = verify_plaintext_stream(proc.stdout)
        except BaseException:
            proc.kill()
            proc.wait()
            raise
        finally:
            proc.stdout.close()
        try:
            proc.wait(timeout=VERIFY_TIMEOUT)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise BackupError("gpg verification timed out")
        errfile.seek(0)
        err = errfile.read()
    if proc.returncode != 0:
        tail = err.decode("utf-8", "replace").strip().splitlines()
        message = tail[-1][:300] if tail else ""
        raise BackupError(f"gpg decryption failed rc={proc.returncode}: {message}")
    return summary


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_snapshot_meta(partial, meta):
    path = partial / "snapshot.json"
    tmp = partial / "snapshot.json.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(meta, indent=1, sort_keys=True) + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, path)


def run_backup(args):
    root = Path(args.root)
    snapshots = root / "snapshots"
    snapshots.mkdir(parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    os.chmod(snapshots, 0o700)
    now = datetime.now(timezone.utc).timestamp()
    stamp = datetime.fromtimestamp(now, timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    existing = {e["id"] for e in snapshot_entries(root)}
    candidate = stamp
    suffix = 1
    while candidate in existing or (snapshots / candidate).exists():
        suffix += 1
        candidate = f"{stamp}-{suffix}"
    partial = snapshots / f".partial-{candidate}"
    partial.mkdir(mode=0o700)
    cipher_path = partial / "backup.tar.gpg"
    recipient = read_recipient(root, args.recipient)
    result = {
        "event": "backup",
        "started_at": iso_now(now),
        "host": args.host,
        "snapshot": candidate,
    }
    try:
        encrypt_export(
            args.ssh,
            args.host,
            args.remote_export,
            args.gpg,
            recipient,
            root,
            cipher_path,
        )
        cipher_bytes = cipher_path.stat().st_size
        cipher_sha = sha256_file(cipher_path)
        summary = verify_encrypted(args.gpg, root, cipher_path)
        completed = datetime.now(timezone.utc).timestamp()
        if not summary.get("created_at"):
            raise BackupError("manifest has no created_at")
        meta = {
            "schema": SCHEMA,
            "snapshot": candidate,
            "host": args.host,
            "recipient": recipient,
            "created_at": summary["created_at"],
            "completed_at": iso_now(completed),
            "ciphertext": "backup.tar.gpg",
            "ciphertext_bytes": cipher_bytes,
            "ciphertext_sha256": cipher_sha,
            "manifest_sha256": summary["manifest_sha256"],
            "boot_id": summary.get("boot_id"),
            "platform": summary.get("platform"),
            "files": summary["files"],
            "file_bytes": summary["file_bytes"],
            "databases": {
                key: {
                    "engine": value.get("engine"),
                    "dump": value.get("dump"),
                    "users_dump": value.get("users_dump"),
                    "bytes": value.get("bytes"),
                }
                for key, value in (summary.get("databases") or {}).items()
            },
            "volumes": summary.get("volumes") or {},
            "state_counts": summary.get("state_counts") or {},
            "versions": summary.get("versions") or {},
            "containers": [
                {
                    "name": c.get("name"),
                    "service": c.get("service"),
                    "image": c.get("image"),
                    "state": c.get("state"),
                    "health": c.get("health"),
                }
                for c in (summary.get("containers") or [])
            ],
            "notes": summary.get("notes") or [],
        }
        write_snapshot_meta(partial, meta)
        final = snapshots / candidate
        os.replace(partial, final)
        retention = None
        if not args.no_prune:
            retention = prune_snapshots(root, completed, keep_id=candidate)
        result.update(
            {
                "ok": True,
                "completed_at": meta["completed_at"],
                "ciphertext_bytes": cipher_bytes,
                "ciphertext_sha256": cipher_sha,
                "manifest_sha256": summary["manifest_sha256"],
                "files": summary["files"],
                "file_bytes": summary["file_bytes"],
                "databases": meta["databases"],
                "volumes": {k: v.get("files") for k, v in meta["volumes"].items()},
                "retention": retention,
            }
        )
        append_log(root, json.dumps(result, separators=(",", ":"), sort_keys=True))
        return result, None
    except Exception as exc:  # noqa: BLE001
        shutil.rmtree(partial, ignore_errors=True)
        message = str(exc)[:300]
        result.update({"ok": False, "error": message, "failed_at": iso_now()})
        append_log(root, json.dumps(result, separators=(",", ":"), sort_keys=True))
        send_alert(root, f"Copperline backup failed: {message}", {"host": args.host})
        return result, exc


def default_gpg():
    for candidate in ("/opt/homebrew/bin/gpg", "/usr/local/bin/gpg"):
        if Path(candidate).is_file():
            return candidate
    return shutil.which("gpg") or "gpg"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--root",
        default=os.environ.get("ARES_P02_BACKUP_ROOT")
        or str(Path.home() / ".ares-p02-backup"),
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("ARES_COPPERLINE_HOST") or "copperline",
    )
    parser.add_argument("--recipient", default=None)
    parser.add_argument("--gpg", default=default_gpg())
    parser.add_argument("--ssh", default="/usr/bin/ssh")
    parser.add_argument("--remote-export", default=REMOTE_EXPORT)
    parser.add_argument("--no-prune", action="store_true")
    parser.add_argument("--prune-only", action="store_true")
    args = parser.parse_args()

    root = Path(args.root)
    root.mkdir(parents=True, exist_ok=True)
    state_dir = root / "state"
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / "backup.lock"
    lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print(json.dumps({"ok": True, "skipped": "backup already running"}))
            return 0
        if args.prune_only:
            now = datetime.now(timezone.utc).timestamp()
            report = prune_snapshots(root, now)
            append_log(
                root,
                json.dumps(
                    {"event": "prune", "at": iso_now(now), **report},
                    separators=(",", ":"),
                    sort_keys=True,
                ),
            )
            print(json.dumps(report, indent=1, sort_keys=True))
            return 0
        result, error = run_backup(args)
        print(json.dumps(result, indent=1, sort_keys=True))
        return 1 if error is not None else 0
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


if __name__ == "__main__":
    sys.exit(main())
