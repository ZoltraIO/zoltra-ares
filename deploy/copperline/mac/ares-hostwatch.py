#!/usr/bin/env python3
"""Periodic host watcher for the ARES Copperline lab.

Runs on the backup Mac (launchd every 5 minutes). Reads one host-status JSON
snapshot over SSH (or from --status-file), evaluates the single alert path
requirements (host availability, disk/inodes, OOM, persistent service failure,
checkpoint lag, backup age) and records every alert through ares-alert.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

REMOTE_STATUS = "python3 /opt/ares/copperline/bin/ares-host-status.py"
SSH_BIN = "/usr/bin/ssh"
LOG_LIMIT_BYTES = 1_000_000

EXPECTED_SERVICES = (
    "ares-p03-three-db",
    "ares-p03-three-redis-cache",
    "ares-p03-three-redis-queue",
    "ares-p03-three-redis-socketio",
    "ares-p03-three-app",
    "ares-p03-zammad-pg",
    "ares-p03-zammad-redis",
    "ares-p03-zammad-memcached",
    "ares-p03-zammad-railsserver",
    "ares-p04-pg",
    "ares-p09-erp-db",
    "ares-p09-erp-redis-cache",
    "ares-p09-erp-redis-queue",
    "ares-p09-erp-redis-socketio",
    "ares-p09-erp-app",
    "ares-p09-kb-db",
    "ares-p09-kb-app",
    "ares-p09-formance-db",
    "ares-p09-formance-ledger",
    "ares-p09-formance-gateway",
    "ares-p09-bridge-db",
    "ares-p09-mail-stalwart",
    "ares-p09-mail-mailpit",
)

DISK_WARN = 70
DISK_CRITICAL = 80
HERMES_LAG_SECONDS = 600
BACKUP_AGE_SECONDS = 26 * 3600
SERVICE_CONFIRM_CHECKS = 2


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


def _alert(checks, alerts, key, category, message, details, now, level="active", repeat=43200):
    entry = checks.get(key)
    if (
        entry
        and entry.get("level") == level
        and now - float(entry.get("last_alert_ts", 0)) < repeat
    ):
        return
    checks[key] = {
        "level": level,
        "last_alert_ts": now,
        "category": category,
        "message": message[:240],
    }
    alerts.append(
        {
            "key": key,
            "category": category,
            "message": message,
            "details": details or {},
        }
    )


def evaluate_checks(status, state, now, backup_root):
    """Pure check evaluation. Returns (new_state, alerts)."""
    st = copy.deepcopy(state or {})
    st.setdefault("schema", 1)
    checks = st.setdefault("checks", {})
    alerts = []

    def clear(key):
        checks.pop(key, None)

    # Root disk and inodes.
    disk = status.get("disk") or {}
    used = disk.get("used_percent")
    if isinstance(used, (int, float)):
        if used >= DISK_CRITICAL:
            _alert(
                checks,
                alerts,
                "disk:root",
                "disk",
                f"host root disk {used}% used (>= {DISK_CRITICAL}%: defer nonessential imports and image refreshes, rotate disposable logs, check growth; never delete business history)",
                {"used_percent": used, "disk": disk},
                now,
                level="critical",
                repeat=21600,
            )
        elif used >= DISK_WARN:
            _alert(
                checks,
                alerts,
                "disk:root",
                "disk",
                f"host root disk {used}% used (>= {DISK_WARN}% alert threshold)",
                {"used_percent": used, "disk": disk},
                now,
                level="warn",
                repeat=21600,
            )
        else:
            clear("disk:root")
    inodes = disk.get("inodes_used_percent")
    if isinstance(inodes, (int, float)):
        if inodes >= DISK_CRITICAL:
            _alert(
                checks,
                alerts,
                "inodes:root",
                "inodes",
                f"host root inodes {inodes}% used (>= {DISK_CRITICAL}%: check inode growth, rotate disposable logs)",
                {"inodes_used_percent": inodes},
                now,
                level="critical",
                repeat=21600,
            )
        elif inodes >= DISK_WARN:
            _alert(
                checks,
                alerts,
                "inodes:root",
                "inodes",
                f"host root inodes {inodes}% used (>= {DISK_WARN}% alert threshold)",
                {"inodes_used_percent": inodes},
                now,
                level="warn",
                repeat=21600,
            )
        else:
            clear("inodes:root")

    # Kernel OOM events.
    oom = status.get("oom") or {}
    if not oom.get("available"):
        _alert(
            checks,
            alerts,
            "oom:unavailable",
            "oom",
            "kernel OOM journal status unavailable: " + str(oom.get("error") or "unknown error")[:160],
            {"oom": oom},
            now,
            level="unavailable",
            repeat=86400,
        )
    else:
        clear("oom:unavailable")
        boot_id = status.get("boot_id") or "unknown"
        since = oom.get("since_boot")
        recent = oom.get("recent_15m")
        since_i = int(since) if isinstance(since, (int, float)) else 0
        recent_i = int(recent) if isinstance(recent, (int, float)) else 0
        seen = st.get("oom") or {}
        baseline = int(seen.get("since_boot") or 0) if seen.get("boot_id") == boot_id else 0
        if recent_i > 0 or since_i > baseline:
            level = f"{boot_id}:{since_i}:{recent_i > 0}"
            _alert(
                checks,
                alerts,
                "oom:kernel",
                "oom",
                f"kernel OOM observed: {recent_i} in last 15m, {since_i} since boot",
                {"boot_id": boot_id, "since_boot": since_i, "recent_15m": recent_i},
                now,
                level=level,
                repeat=21600,
            )
        st["oom"] = {"boot_id": boot_id, "since_boot": max(baseline, since_i)}

    # Persistent compose service failures.
    compose = status.get("compose") or {}
    if not compose.get("available"):
        _alert(
            checks,
            alerts,
            "compose:unavailable",
            "service_failure",
            "compose container state unavailable: " + str(compose.get("error") or "unknown error")[:160],
            {"compose": {"error": compose.get("error")}},
            now,
            level="unavailable",
            repeat=21600,
        )
    else:
        clear("compose:unavailable")
        containers = {
            c.get("name"): c for c in (compose.get("containers") or []) if isinstance(c, dict)
        }
        services_state = st.setdefault("services", {})
        for svc in EXPECTED_SERVICES:
            c = containers.get(svc)
            prev = services_state.get(svc) or {"fail_streak": 0, "restart_count": None}
            if c is None:
                failing = True
                reason = "missing"
                cur_restart = None
            else:
                running = bool(c.get("running"))
                health = c.get("health")
                if not running:
                    failing = True
                    reason = f"state={c.get('state')}"
                elif health != "healthy":
                    failing = True
                    reason = f"health={health}"
                else:
                    failing = False
                    reason = "healthy"
                cur_restart = c.get("restart_count")
            if failing:
                prev["fail_streak"] = int(prev.get("fail_streak") or 0) + 1
                if prev["fail_streak"] >= SERVICE_CONFIRM_CHECKS:
                    _alert(
                        checks,
                        alerts,
                        f"service:{svc}",
                        "service_failure",
                        f"{svc} not healthy ({reason}) for {prev['fail_streak']} consecutive checks",
                        {
                            "service": svc,
                            "reason": reason,
                            "state": (c or {}).get("state"),
                            "health": (c or {}).get("health"),
                            "restart_count": cur_restart,
                        },
                        now,
                        level=reason,
                        repeat=43200,
                    )
            else:
                prev["fail_streak"] = 0
                clear(f"service:{svc}")
            if c is not None and cur_restart is not None:
                old_restart = prev.get("restart_count")
                if (
                    old_restart is not None
                    and isinstance(cur_restart, int)
                    and cur_restart > old_restart
                ):
                    _alert(
                        checks,
                        alerts,
                        f"service:{svc}:restart",
                        "service_failure",
                        f"{svc} restarted {cur_restart - old_restart} time(s) (restart_count={cur_restart})",
                        {
                            "service": svc,
                            "restart_count": cur_restart,
                            "previous_restart_count": old_restart,
                        },
                        now,
                        level=f"restart:{cur_restart}",
                        repeat=43200,
                    )
                prev["restart_count"] = cur_restart
            services_state[svc] = prev

    # Checkpoint lag: Hermes timer jobs, crontab line, host workers, OpenRig.
    checkpoint = status.get("checkpoint") or {}
    hermes = checkpoint.get("hermes") or {}
    if not hermes.get("available"):
        _alert(
            checks,
            alerts,
            "checkpoint:hermes_file",
            "checkpoint_lag",
            "Hermes timer jobs file unreadable: " + str(hermes.get("error") or "missing")[:160],
            {"hermes": {"error": hermes.get("error")}},
            now,
            level="unavailable",
            repeat=21600,
        )
    else:
        clear("checkpoint:hermes_file")
        jobs = [j for j in (hermes.get("jobs") or []) if isinstance(j, dict) and j.get("enabled")]
        if not jobs:
            _alert(
                checks,
                alerts,
                "checkpoint:hermes_jobs",
                "checkpoint_lag",
                "no enabled Hermes timer jobs found",
                {},
                now,
                level="empty",
                repeat=21600,
            )
        else:
            clear("checkpoint:hermes_jobs")
        for job in jobs:
            jid = str(job.get("id") or job.get("name") or "unknown")
            label = job.get("name") or jid
            age = job.get("last_run_age_seconds")
            details = {
                "job_id": job.get("id"),
                "name": job.get("name"),
                "script": job.get("script"),
                "last_run": job.get("last_run"),
                "last_run_age_seconds": age,
                "last_status": job.get("last_status"),
            }
            if not isinstance(age, (int, float)):
                _alert(
                    checks,
                    alerts,
                    f"checkpoint:hermes_job:{jid}",
                    "checkpoint_lag",
                    f"Hermes job {label} has no readable last run time",
                    details,
                    now,
                    level="no_run",
                    repeat=21600,
                )
            elif age > HERMES_LAG_SECONDS:
                _alert(
                    checks,
                    alerts,
                    f"checkpoint:hermes_job:{jid}",
                    "checkpoint_lag",
                    f"Hermes job {label} last run {int(age)}s ago (threshold {HERMES_LAG_SECONDS}s)",
                    details,
                    now,
                    level="age",
                    repeat=21600,
                )
            else:
                clear(f"checkpoint:hermes_job:{jid}")
            status_text = job.get("last_status")
            if status_text not in (None, "ok", "completed", "success"):
                _alert(
                    checks,
                    alerts,
                    f"checkpoint:hermes_status:{jid}",
                    "checkpoint_lag",
                    f"Hermes job {label} last status {status_text}",
                    details,
                    now,
                    level=str(status_text),
                    repeat=21600,
                )
            else:
                clear(f"checkpoint:hermes_status:{jid}")

    scheduler = status.get("scheduler") or {}
    if scheduler.get("hermes_cron_installed") is not True:
        _alert(
            checks,
            alerts,
            "checkpoint:hermes_cron",
            "checkpoint_lag",
            "Hermes timer crontab line is not installed",
            {"scheduler": scheduler},
            now,
            level="missing",
            repeat=21600,
        )
    else:
        clear("checkpoint:hermes_cron")

    workers = checkpoint.get("workers") or {}
    for role in ("connector", "settlement"):
        info = workers.get(role) or {}
        if not info.get("present"):
            _alert(
                checks,
                alerts,
                f"checkpoint:worker:{role}",
                "checkpoint_lag",
                f"host {role} worker process is not running",
                {"role": role, "workers": info},
                now,
                level="down",
                repeat=21600,
            )
        else:
            clear(f"checkpoint:worker:{role}")

    openrig = checkpoint.get("openrig") or {}
    if not openrig.get("present") or not openrig.get("port_open"):
        _alert(
            checks,
            alerts,
            "checkpoint:openrig",
            "checkpoint_lag",
            f"OpenRig daemon not ready (process={openrig.get('present')}, port_open={openrig.get('port_open')})",
            {"openrig": openrig},
            now,
            level="down",
            repeat=21600,
        )
    else:
        clear("checkpoint:openrig")

    # Encrypted off-provider backup age.
    snapshots_dir = Path(backup_root) / "snapshots"
    newest = None
    if snapshots_dir.is_dir():
        for entry in snapshots_dir.iterdir():
            if entry.name.startswith(".") or not entry.is_dir():
                continue
            meta = entry / "snapshot.json"
            if not meta.is_file():
                continue
            try:
                data = json.loads(meta.read_text())
            except (OSError, ValueError):
                continue
            created = parse_iso(data.get("created_at"))
            if created is None:
                continue
            if newest is None or created > newest[0]:
                newest = (created, entry.name, data)
    if newest is None:
        _alert(
            checks,
            alerts,
            "backup:missing",
            "backup_age",
            "no completed encrypted backup snapshot found",
            {"snapshots_dir": str(snapshots_dir)},
            now,
            level="missing",
            repeat=43200,
        )
        clear("backup:age")
    else:
        clear("backup:missing")
        created, snap_id, data = newest
        age = max(0.0, now - created)
        if age > BACKUP_AGE_SECONDS:
            _alert(
                checks,
                alerts,
                "backup:age",
                "backup_age",
                f"newest encrypted backup is {age / 3600:.1f}h old (threshold {BACKUP_AGE_SECONDS / 3600:.0f}h)",
                {
                    "snapshot": snap_id,
                    "created_at": data.get("created_at"),
                    "age_hours": round(age / 3600, 2),
                },
                now,
                level="age",
                repeat=21600,
            )
        else:
            clear("backup:age")

    st["updated_at"] = iso_now(now)
    return st, alerts


def evaluate_host_failure(state, message, now):
    st = copy.deepcopy(state or {})
    st.setdefault("schema", 1)
    checks = st.setdefault("checks", {})
    alerts = []
    _alert(
        checks,
        alerts,
        "host:availability",
        "host_availability",
        "lab host unreachable: " + str(message)[:180],
        {"error": str(message)[:300]},
        now,
        level="down",
        repeat=21600,
    )
    availability = st.setdefault("availability", {})
    availability["ok"] = False
    availability["last_failure_at"] = iso_now(now)
    st["updated_at"] = iso_now(now)
    return st, alerts


def evaluate_host_success(state, now):
    st = copy.deepcopy(state or {})
    st.setdefault("schema", 1)
    checks = st.setdefault("checks", {})
    checks.pop("host:availability", None)
    availability = st.setdefault("availability", {})
    was_ok = availability.get("ok")
    availability["ok"] = True
    availability["last_ok_at"] = iso_now(now)
    st["updated_at"] = iso_now(now)
    return st, bool(was_ok is False)


def load_state(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {"schema": 1, "checks": {}, "services": {}}


def save_state(path, state):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(state, indent=1, sort_keys=True) + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, path)


def append_log(root, line):
    logs = Path(root) / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    path = logs / "hostwatch.log"
    if path.exists() and path.stat().st_size > LOG_LIMIT_BYTES:
        os.replace(path, logs / "hostwatch.log.1")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (line.rstrip("\n") + "\n").encode("utf-8"))
    finally:
        os.close(fd)


def send_alerts(root, alerts):
    failures = []
    if not alerts:
        return failures
    bin_dir = Path(root) / "bin"
    alert_bin = bin_dir / "ares-alert"
    if not alert_bin.is_file():
        alert_bin = Path(__file__).resolve().with_name("ares-alert")
    env = os.environ.copy()
    env["ARES_P02_BACKUP_ROOT"] = str(root)
    for alert in alerts:
        try:
            proc = subprocess.run(
                [
                    str(alert_bin),
                    alert["category"],
                    alert["message"],
                    "--details",
                    json.dumps(alert.get("details") or {}, separators=(",", ":"), sort_keys=True),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                failures.append(f"alert sink exit {proc.returncode}")
        except Exception as exc:  # noqa: BLE001
            failures.append(str(exc))
    return failures


def fetch_status(host, status_file):
    if status_file:
        return Path(status_file).read_text()
    proc = subprocess.run(
        [
            SSH_BIN,
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            host,
            REMOTE_STATUS,
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        raise RuntimeError(
            f"ssh status failed rc={proc.returncode}: " + (detail[-1] if detail else "")
        )
    return proc.stdout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--root",
        default=os.environ.get("ARES_P02_BACKUP_ROOT") or str(Path.home() / ".ares-p02-backup"),
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("ARES_COPPERLINE_HOST") or "copperline",
    )
    parser.add_argument("--status-file", default=None)
    args = parser.parse_args()

    root = Path(args.root)
    state_path = root / "state" / "hostwatch.json"
    state = load_state(state_path)
    now = datetime.now(timezone.utc).timestamp()
    stamp = iso_now(now)

    try:
        raw = fetch_status(args.host, args.status_file)
        status = json.loads(raw)
        state, recovered = evaluate_host_success(state, now)
        state, alerts = evaluate_checks(status, state, now, root)
        save_state(state_path, state)
        failures = send_alerts(root, alerts)
        containers = status.get("compose", {}).get("containers", [])
        healthy = sum(
            1
            for c in containers
            if c.get("running") and c.get("health") == "healthy"
        )
        detail = {
            "event": "hostwatch",
            "at": stamp,
            "ok": not alerts and not failures,
            "alerts": [
                {"key": a["key"], "category": a["category"], "message": a["message"]}
                for a in alerts
            ],
            "containers_healthy": healthy,
            "containers_total": len(containers),
            "disk_used_percent": status.get("disk", {}).get("used_percent"),
            "inodes_used_percent": status.get("disk", {}).get("inodes_used_percent"),
            "boot_id": status.get("boot_id"),
            "recovered": recovered,
            "alert_sink_failures": failures,
        }
        append_log(root, json.dumps(detail, separators=(",", ":"), sort_keys=True))
        print(json.dumps(detail, separators=(",", ":"), sort_keys=True))
        return 1 if failures else 0
    except Exception as exc:  # noqa: BLE001
        state, alerts = evaluate_host_failure(state, str(exc), now)
        save_state(state_path, state)
        failures = send_alerts(root, alerts)
        append_log(
            root,
            json.dumps(
                {
                    "event": "hostwatch_fetch_failure",
                    "at": stamp,
                    "error": str(exc)[:300],
                    "alerts": [a["message"] for a in alerts],
                    "alert_sink_failures": failures,
                },
                separators=(",", ":"),
                sort_keys=True,
            ),
        )
        return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
