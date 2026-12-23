#!/usr/bin/env python3
"""Install the Copperline watcher and backup scripts on the backup Mac.

Copies ares-alert, ares-hostwatch.py, ares-backup.py and ares-restore-verify.py
into <root>/bin, creates the root layout, renders the two launchd agents with
this Mac's Python/gpg paths (no personal paths are stored in the templates) and
optionally bootstraps both agents into the current GUI session.
"""

from __future__ import annotations

import argparse
import json
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

SCRIPTS = (
    "ares-alert",
    "ares-hostwatch.py",
    "ares-backup.py",
    "ares-restore-verify.py",
)
AGENTS = ("com.ares.copperline.hostwatch", "com.ares.copperline.backup")


def find_gpg():
    for candidate in ("/opt/homebrew/bin/gpg", "/usr/local/bin/gpg"):
        if Path(candidate).is_file():
            return candidate
    found = shutil.which("gpg")
    if not found:
        raise SystemExit("gpg not found; install GPG or pass --gpg")
    return found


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
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--gpg", default=None)
    parser.add_argument(
        "--agents-dir",
        default=str(Path.home() / "Library" / "LaunchAgents"),
    )
    parser.add_argument("--load", action="store_true")
    parser.add_argument("--unload", action="store_true")
    args = parser.parse_args()

    source_dir = Path(__file__).resolve().parent
    root = Path(args.root).expanduser()
    bin_dir = root / "bin"
    logs_dir = root / "logs"
    for path in (root, bin_dir, logs_dir, root / "snapshots", root / "alerts", root / "state"):
        path.mkdir(parents=True, exist_ok=True)
        os.chmod(path, 0o700)

    installed = []
    for name in SCRIPTS:
        source = source_dir / name
        if not source.is_file():
            raise SystemExit(f"missing script: {source}")
        target = bin_dir / name
        shutil.copyfile(source, target)
        os.chmod(target, 0o755)
        installed.append(str(target))

    gpg = args.gpg or find_gpg()
    python = str(Path(args.python).resolve())
    path_env = os.environ.get(
        "PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    )
    agents_dir = Path(args.agents_dir)
    agents_dir.mkdir(parents=True, exist_ok=True)
    uid = os.getuid()
    values = {
        "PYTHON": python,
        "BIN": str(bin_dir),
        "ROOT": str(root),
        "LOGS": str(logs_dir),
        "HOST": args.host,
        "GPG": gpg,
        "PATH": path_env,
    }
    rendered = {}
    for label in AGENTS:
        template = source_dir / f"{label}.plist.in"
        text = template.read_text()
        for key, value in values.items():
            text = text.replace(f"__{key}__", value)
        try:
            plistlib.loads(text.encode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise SystemExit(f"rendered plist invalid for {label}: {exc}") from exc
        target = agents_dir / f"{label}.plist"
        target.write_text(text)
        rendered[str(target)] = label

    real_agents = Path.home() / "Library" / "LaunchAgents"
    agents_dir_is_real = agents_dir.resolve() == real_agents.resolve()
    if agents_dir_is_real:
        for label in AGENTS:
            subprocess.run(
                ["/bin/launchctl", "bootout", f"gui/{uid}/{label}"],
                capture_output=True,
                text=True,
            )

    if args.unload:
        print(
            json.dumps(
                {"installed": installed, "unloaded": list(rendered), "root": str(root)},
                indent=1,
                sort_keys=True,
            )
        )
        return 0

    loaded = []
    if args.load and not agents_dir_is_real:
        raise SystemExit("--load requires the real LaunchAgents directory")
    if args.load:
        for plist_path, label in rendered.items():
            domain = f"gui/{uid}"
            proc = subprocess.run(
                ["/bin/launchctl", "bootstrap", domain, plist_path],
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                raise SystemExit(
                    f"launchctl bootstrap failed for {label}: "
                    + (proc.stderr or proc.stdout).strip()
                )
            loaded.append(label)
    print(
        json.dumps(
            {
                "installed": installed,
                "plists": rendered,
                "loaded": loaded,
                "root": str(root),
                "host": args.host,
                "python": python,
                "gpg": gpg,
                "schedule": {
                    "hostwatch_seconds": 300,
                    "backup": "daily 03:15 local time",
                },
            },
            indent=1,
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
