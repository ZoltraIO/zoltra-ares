#!/usr/bin/env python3
"""Print one JSON host-status snapshot for the ARES Copperline lab.

Read-only. Run on the lab host by the alert watcher over SSH. Covers host
availability inputs, root disk and inode use, recent kernel OOM events, the
pinned Compose project containers and their limits/health, the Hermes timer
file and crontab line, host worker processes and the OpenRig daemon port.
Never prints secret values or container environment.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

PROJECT = "ares-copperline"
OPENRIG_PORT = 7433


def run(cmd, timeout=20):
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except Exception as exc:  # noqa: BLE001
        return 127, "", str(exc)


def run_privileged(cmd, timeout=20):
    rc, out, err = run(["sudo", "-n", *cmd], timeout=timeout)
    if rc == 0:
        return rc, out, err
    return run(cmd, timeout=timeout)


def iso_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def disk_status():
    rc, out, _ = run(["df", "-Pk", "/"])
    used_pct = None
    total_kb = avail_kb = used_kb = None
    if rc == 0 and len(out.strip().splitlines()) >= 2:
        fields = out.strip().splitlines()[-1].split()
        try:
            total_kb = int(fields[1])
            used_kb = int(fields[2])
            avail_kb = int(fields[3])
            used_pct = int(fields[4].rstrip("%"))
        except (IndexError, ValueError):
            pass
    if used_pct is None:
        stat = os.statvfs("/")
        used_pct = round(100 * (stat.f_blocks - stat.f_bfree) / max(stat.f_blocks, 1), 1)
        total_kb = stat.f_blocks * stat.f_frsize // 1024
        avail_kb = stat.f_bavail * stat.f_frsize // 1024
        used_kb = (stat.f_blocks - stat.f_bfree) * stat.f_frsize // 1024
    rc, out, _ = run(["df", "-Pi", "/"])
    inodes_pct = None
    if rc == 0 and len(out.strip().splitlines()) >= 2:
        fields = out.strip().splitlines()[-1].split()
        try:
            inodes_pct = int(fields[4].rstrip("%"))
        except (IndexError, ValueError):
            pass
    if inodes_pct is None:
        stat = os.statvfs("/")
        inodes_pct = round(100 * (stat.f_files - stat.f_ffree) / max(stat.f_files, 1), 1)
    return {
        "mount": "/",
        "used_percent": used_pct,
        "total_kb": total_kb,
        "used_kb": used_kb,
        "avail_kb": avail_kb,
        "inodes_used_percent": inodes_pct,
    }


def memory_status():
    mem = {}
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, _, value = line.partition(":")
            if key in {"MemTotal", "MemAvailable", "SwapTotal", "SwapFree"}:
                mem[key] = int(value.strip().split()[0]) * 1024
    except OSError:
        pass
    return {
        "total_bytes": mem.get("MemTotal"),
        "available_bytes": mem.get("MemAvailable"),
        "swap_total_bytes": mem.get("SwapTotal"),
        "swap_free_bytes": mem.get("SwapFree"),
    }


OOM_RE = re.compile(r"out of memory|oom-kill|killed process", re.IGNORECASE)


def oom_status():
    cmd = ["journalctl", "-k", "-b", "-o", "cat", "--no-pager"]
    rc, out, err = run_privileged(cmd, timeout=25)
    if rc != 0:
        return {"available": False, "error": err.strip()[:200], "since_boot": None, "recent_15m": None}
    since_boot = sum(1 for line in out.splitlines() if OOM_RE.search(line))
    rc2, out2, _ = run_privileged(
        ["journalctl", "-k", "-b", "--since", "-15 min", "-o", "cat", "--no-pager"],
        timeout=25,
    )
    recent = sum(1 for line in out2.splitlines() if OOM_RE.search(line)) if rc2 == 0 else None
    return {"available": True, "since_boot": since_boot, "recent_15m": recent}


def compose_containers(project):
    rc, out, err = run(
        ["docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={project}"],
        timeout=20,
    )
    ids = [line.strip() for line in out.splitlines() if line.strip()]
    if rc != 0:
        return {"available": False, "error": err.strip()[:200], "containers": []}
    if not ids:
        return {"available": True, "containers": []}
    rc, out, err = run(["docker", "inspect", *ids], timeout=30)
    if rc != 0:
        return {"available": False, "error": err.strip()[:200], "containers": []}
    try:
        data = json.loads(out)
    except ValueError as exc:
        return {"available": False, "error": str(exc), "containers": []}
    containers = []
    for item in data:
        state = item.get("State") or {}
        health = (state.get("Health") or {}).get("Status")
        host = item.get("HostConfig") or {}
        log = host.get("LogConfig") or {}
        labels = (item.get("Config") or {}).get("Labels") or {}
        containers.append(
            {
                "name": (item.get("Name") or "").lstrip("/"),
                "service": labels.get("com.docker.compose.service"),
                "image": (item.get("Config") or {}).get("Image"),
                "state": state.get("Status"),
                "running": bool(state.get("Running")),
                "health": health,
                "exit_code": state.get("ExitCode"),
                "restart_count": item.get("RestartCount"),
                "started_at": state.get("StartedAt"),
                "finished_at": state.get("FinishedAt"),
                "restart_policy": (host.get("RestartPolicy") or {}).get("Name"),
                "memory_limit_bytes": host.get("Memory"),
                "nano_cpus": host.get("NanoCpus"),
                "cpu_shares": host.get("CpuShares"),
                "pids_limit": host.get("PidsLimit"),
                "privileged": host.get("Privileged"),
                "log_driver": log.get("Type"),
                "log_max_size": (log.get("Config") or {}).get("max-size"),
                "log_max_file": (log.get("Config") or {}).get("max-file"),
            }
        )
    containers.sort(key=lambda c: c["name"])
    return {"available": True, "containers": containers}


def unit_status(unit):
    out = {}
    for action in ("is-active", "is-enabled"):
        rc, stdout, _ = run(["systemctl", action, unit], timeout=10)
        out[action.replace("-", "_")] = stdout.strip() or f"rc={rc}"
    return out


def _extract_jobs(data):
    if isinstance(data, list):
        return [j for j in data if isinstance(j, dict)]
    if isinstance(data, dict):
        for key in ("jobs", "items", "entries"):
            value = data.get(key)
            if isinstance(value, list):
                return [j for j in value if isinstance(j, dict)]
            if isinstance(value, dict):
                return [v for v in value.values() if isinstance(v, dict)]
        values = [v for v in data.values() if isinstance(v, dict)]
        if values and any("id" in v or "name" in v or "schedule" in v for v in values):
            return values
    return []


def parse_age_seconds(value, now):
    if not value:
        return None
    if isinstance(value, (int, float)):
        return max(0.0, now - float(value))
    text = str(value).strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        parsed = None
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
            try:
                parsed = datetime.strptime(text, fmt)
                break
            except ValueError:
                continue
        if parsed is None:
            return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return max(0.0, now - parsed.timestamp())


def hermes_jobs(hermes_home):
    candidates = [
        hermes_home / "cron" / "jobs.json",
        hermes_home / "jobs.json",
    ]
    path = next((p for p in candidates if p.is_file()), None)
    if path is None:
        return {"available": False, "error": "jobs.json not found", "jobs": []}
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as exc:
        return {"available": False, "error": str(exc), "jobs": []}
    now = datetime.now(timezone.utc).timestamp()
    jobs = []
    for job in _extract_jobs(data):
        last_run = job.get("last_run_at") or job.get("last_run") or job.get("lastRun")
        schedule = job.get("schedule")
        jobs.append(
            {
                "id": job.get("id") or job.get("job_id") or job.get("jobId"),
                "name": job.get("name"),
                "enabled": job.get("enabled"),
                "script": job.get("script"),
                "schedule": schedule,
                "last_status": job.get("last_status") or job.get("lastStatus"),
                "last_run": last_run,
                "last_run_age_seconds": parse_age_seconds(last_run, now),
            }
        )
    return {"available": True, "path": str(path), "jobs": jobs}


def scheduler_status():
    rc, out, _ = run(["crontab", "-l"], timeout=10)
    installed = rc == 0 and "hermes cron tick" in out
    return {"hermes_cron_installed": installed}


def worker_processes():
    roles = {"connector": [], "settlement": [], "openrig": []}
    proc = Path("/proc")
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        cmd = raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        if not cmd:
            continue
        if "connector.js" in cmd and " work " in f" {cmd} ":
            roles["connector"].append(int(entry.name))
        if "p09-settlement-worker.mjs" in cmd:
            roles["settlement"].append(int(entry.name))
        if "@openrig/cli/daemon/dist/index.js" in cmd and "daemon" in cmd:
            roles["openrig"].append(int(entry.name))
    return {
        role: {"present": bool(pids), "count": len(pids), "pids": sorted(pids)}
        for role, pids in roles.items()
    }


def tcp_open(host, port, timeout=2.0):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", default=PROJECT)
    parser.add_argument("--hermes-home", default=str(Path.home() / "ares-p04" / "timer-hermes"))
    parser.add_argument("--openrig-port", type=int, default=OPENRIG_PORT)
    args = parser.parse_args()

    boot_id = None
    try:
        boot_id = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    except OSError:
        pass
    uptime_s = None
    try:
        uptime_s = float(Path("/proc/uptime").read_text().split()[0])
    except (OSError, ValueError):
        pass
    workers = worker_processes()
    status = {
        "schema": 1,
        "generated_at": iso_now(),
        "boot_id": boot_id,
        "uptime_seconds": uptime_s,
        "disk": disk_status(),
        "memory": memory_status(),
        "oom": oom_status(),
        "systemd": {
            "docker.service": unit_status("docker.service"),
            "ares-copperline.service": unit_status("ares-copperline.service"),
        },
        "compose": compose_containers(args.project),
        "scheduler": scheduler_status(),
        "checkpoint": {
            "hermes": hermes_jobs(Path(args.hermes_home)),
            "workers": {
                "connector": workers["connector"],
                "settlement": workers["settlement"],
            },
            "openrig": {
                "present": workers["openrig"]["present"],
                "pids": workers["openrig"]["pids"],
                "port": args.openrig_port,
                "port_open": tcp_open("127.0.0.1", args.openrig_port),
            },
        },
    }
    json.dump(status, sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
