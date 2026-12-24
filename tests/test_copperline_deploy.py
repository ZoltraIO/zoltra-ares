"""Tests for the Copperline deployment config, watcher, backup and restore helpers.

Everything here is stdlib-only and runs in disposable temp directories. No test
touches Copperline, Docker, SSH, GPG keyrings outside a temp fixture or launchd.
"""

import importlib.machinery
import importlib.util
import io
import json
import os
import plistlib
import re
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEPLOY = ROOT / "deploy/copperline"
BIN = DEPLOY / "bin"
MAC = DEPLOY / "mac"


def load_module(path, name):
    path = Path(path)
    if path.suffix == ".py":
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


hostwatch = load_module(MAC / "ares-hostwatch.py", "ares_hostwatch_test")
backup = load_module(MAC / "ares-backup.py", "ares_backup_test")
restore = load_module(MAC / "ares-restore-verify.py", "ares_restore_test")
hoststatus = load_module(BIN / "ares-host-status.py", "ares_host_status_test")
export = load_module(BIN / "ares-backup-export.py", "ares_backup_export_test")


def make_manifest_tar(files, links=None, tamper=None):
    """Build a plaintext backup tar.gz stream in memory."""
    files = dict(files)
    links = dict(links or {})
    tamper = dict(tamper or {})
    manifest_files = []
    for rel, data in sorted(files.items()):
        manifest_files.append(
            {
                "path": rel,
                "bytes": len(data),
                "sha256": backup.hashlib.sha256(data).hexdigest(),
            }
        )
    for rel, target in sorted(links.items()):
        manifest_files.append({"path": rel, "type": "symlink", "target": target})
    manifest = {
        "schema": 1,
        "project": "ares-copperline",
        "created_at": "2026-12-23T00:00:00Z",
        "boot_id": "boot-a",
        "platform": {"os": "Test", "kernel": "test"},
        "versions": {"p03_frappe": "16.68.0"},
        "containers": [],
        "databases": {
            "bridge": {"engine": "postgres", "dump": "db/bridge.sql", "bytes": 10}
        },
        "volumes": {},
        "state_counts": {"bridge": {"tables": 1, "cases": 2}},
        "notes": [],
        "files": manifest_files,
    }
    manifest_bytes = json.dumps(manifest, sort_keys=True, indent=1).encode()
    manifest_sha = backup.hashlib.sha256(manifest_bytes).hexdigest()
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        def add(name, data, mode=0o600):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            archive.addfile(info, io.BytesIO(data))

        add("MANIFEST.json", manifest_bytes)
        add("manifest.sha256", f"{manifest_sha}  MANIFEST.json\n".encode())
        for rel, data in sorted(files.items()):
            add(rel, tamper.get(rel, data))
        for rel, target in sorted(links.items()):
            info = tarfile.TarInfo(rel)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            archive.addfile(info)
    return buffer.getvalue(), manifest_sha


class ComposeDeployTest(unittest.TestCase):
    def setUp(self):
        self.compose = (DEPLOY / "compose.yaml").read_text()

    def service_blocks(self):
        blocks = {}
        current = None
        in_services = False
        for line in self.compose.splitlines():
            if line.startswith("services:"):
                in_services = True
                continue
            if in_services and re.match(r"^[a-z]+:$", line):
                break
            if not in_services:
                continue
            match = re.match(r"^  ([a-z0-9-]+):$", line)
            if match:
                current = match.group(1)
                blocks[current] = []
            elif current is not None:
                blocks[current].append(line)
        return blocks

    def test_every_service_is_pinned_and_constrained(self):
        blocks = self.service_blocks()
        # 24 before P15, plus Keycloak, Keycloak PostgreSQL, the Zammad scheduler and Elasticsearch.
        self.assertEqual(len(blocks), 28)
        for name, lines in blocks.items():
            text = "\n".join(lines)
            self.assertIn("pull_policy: never", text, name)
            image = next(l for l in lines if l.strip().startswith("image:"))
            self.assertRegex(image, r"@sha256:[0-9a-f]{64}\s*$", name)
            for field in ("restart:", "mem_limit:", "cpus:", "pids_limit:"):
                self.assertIn(field, text, f"{name} missing {field}")
            self.assertIn("logging: *default-logging", text, name)
            if name != "ares-p03-zammad-init":
                self.assertIn("healthcheck:", text, name)

    def test_no_public_ports_privileged_or_host_socket(self):
        self.assertNotIn("privileged: true", self.compose)
        self.assertNotIn("docker.sock", self.compose)
        port_lines = [
            line.strip()
            for line in self.compose.splitlines()
            if re.match(r'^\s+- "\d+:\d+"', line)
            or re.match(r'^\s+- "\d+\.\d+\.\d+\.\d+:\d+:\d+"', line)
            or re.match(r'^\s+- "[^"]*:\d+"$', line)
        ]
        self.assertTrue(port_lines)
        for line in port_lines:
            self.assertRegex(line, r'^\- "127\.0\.0\.1:\d+:\d+"$')
        published = re.findall(r'^\s+- "([^"]+)"$', self.compose, re.M)
        for entry in published:
            if re.match(r"^[\d.]+:\d+", entry) or re.match(r"^[\d.]+:\d+:\d+$", entry):
                self.assertTrue(entry.startswith("127.0.0.1:"), entry)

    def test_health_dependencies_and_logging_defaults(self):
        self.assertIn('max-size: "10m"', self.compose)
        self.assertIn('max-file: "3"', self.compose)
        for dep in (
            "ares-p03-three-db:\n        condition: service_healthy",
            "ares-p03-zammad-pg:\n        condition: service_healthy",
            "ares-p09-erp-db:\n        condition: service_healthy",
            "ares-p09-kb-db:\n        condition: service_healthy",
            "ares-p09-formance-db:\n        condition: service_healthy",
            "ares-p09-formance-ledger:\n        condition: service_healthy",
        ):
            self.assertIn(dep, self.compose)
        self.assertIn('healthz/live', self.compose)
        self.assertNotIn("/dev/tcp/127.0.0.1/1143", self.compose)
        # Container-shell variables in healthchecks must escape Compose interpolation.
        for var in ("MARIADB_ROOT_PASSWORD", "POSTGRES_USER", "POSTGRES_DB", "body"):
            self.assertIn(f"$${var}", self.compose)
            self.assertNotRegex(self.compose, rf"(?<!\$)\${var}\b")

    def test_memory_and_cpu_groups_stay_inside_envelope(self):
        blocks = self.service_blocks()

        def total(names):
            mem = 0.0
            cpu = 0.0
            for name in names:
                text = "\n".join(blocks[name])
                match = re.search(r"mem_limit: (\d+)m", text)
                self.assertIsNotNone(match, name)
                mem += int(match.group(1))
                match = re.search(r"cpus: ([0-9.]+)", text)
                self.assertIsNotNone(match, name)
                cpu += float(match.group(1))
            return mem, cpu

        erp = [n for n in blocks if n.startswith("ares-p03-three") or n.startswith("ares-p09-erp")]
        mem, cpu = total(erp)
        self.assertLessEqual(mem, 8 * 1024)
        self.assertLessEqual(round(cpu, 6), 4.0)
        zammad = [n for n in blocks if "zammad" in n and n != "ares-p03-zammad-init"]
        mem, cpu = total(zammad)
        self.assertLessEqual(mem, 10 * 1024)
        # 2.35 cores: Zammad Redis was raised from 0.15 to 0.5 after it starved and crashed Rails and the scheduler.
        self.assertLessEqual(round(cpu, 6), 2.4)
        payments = [n for n in blocks if "kb" in n or "formance" in n]
        mem, cpu = total(payments)
        self.assertLessEqual(mem, 4 * 1024)
        self.assertLessEqual(round(cpu, 6), 2.0)
        mail = [n for n in blocks if "mail" in n]
        mem, cpu = total(mail)
        self.assertLessEqual(mem, 1536)
        self.assertLessEqual(round(cpu, 6), 1.0)
        agent = blocks["ares-p04-pg"]
        shares = int(re.search(r"cpu_shares: (\d+)", "\n".join(agent)).group(1))
        self.assertLess(shares, 512)

    def test_env_example_has_placeholders_only_and_host_units(self):
        env = (DEPLOY / "env.example").read_text()
        self.assertIn("P09_FORMANCE_DB_PASSWORD=<", env)
        self.assertNotRegex(env, r"P09_FORMANCE_DB_PASSWORD=\S{16,}")
        self.assertIn("ARES_COPPERLINE_HOME=/opt/ares/copperline", env)
        daemon = json.loads((DEPLOY / "daemon.json").read_text())
        self.assertEqual(daemon["log-driver"], "json-file")
        self.assertEqual(daemon["log-opts"], {"max-size": "10m", "max-file": "3"})
        unit = (DEPLOY / "ares-copperline.service").read_text()
        self.assertIn("ExecStart=/usr/bin/docker compose up -d --remove-orphans", unit)
        self.assertIn("Requires=docker.service", unit)
        self.assertIn("WantedBy=multi-user.target", unit)
        result = subprocess.run(
            ["bash", "-n", str(BIN / "bench-start.sh")], capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 0, result.stderr)


class BackupVerificationTest(unittest.TestCase):
    def test_manifest_and_checksum_round_trip(self):
        data, manifest_sha = make_manifest_tar(
            {"db/bridge.sql": b"select 1;\n", "host/etc/hosts": b"127.0.0.1 localhost\n"},
            links={"host/link": "etc/hosts"},
        )
        summary = backup.verify_plaintext_stream(io.BytesIO(data))
        self.assertEqual(summary["manifest_sha256"], manifest_sha)
        self.assertEqual(summary["files"], 2)
        self.assertEqual(summary["symlinks"], 1)
        self.assertEqual(summary["databases"]["bridge"]["engine"], "postgres")
        self.assertEqual(summary["state_counts"]["bridge"]["cases"], 2)

    def test_tampered_file_and_missing_manifest_fail(self):
        data, _ = make_manifest_tar({"a.txt": b"hello"}, tamper={"a.txt": b"jello"})
        with self.assertRaises(backup.BackupError):
            backup.verify_plaintext_stream(io.BytesIO(data))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
            info = tarfile.TarInfo("a.txt")
            info.size = 1
            archive.addfile(info, io.BytesIO(b"x"))
        with self.assertRaises(backup.BackupError):
            backup.verify_plaintext_stream(io.BytesIO(buffer.getvalue()))

    def test_verify_encrypted_streams_and_reports_gpg_failure(self):
        data, manifest_sha = make_manifest_tar({"a.txt": b"hello"})
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            root = temp / "root"
            root.mkdir()
            fixture = temp / "fixture.tar.gz"
            fixture.write_bytes(data)
            fake = temp / "fake-gpg"
            fake.write_text(
                "#!/usr/bin/env python3\n"
                "import os, sys\n"
                "if os.environ.get('FAKE_GPG_RC'):\n"
                "    sys.stdout.buffer.write(open(os.environ['FAKE_GPG_TAR'],'rb').read())\n"
                "    sys.stderr.write('gpg: simulated failure\\n')\n"
                "    sys.exit(int(os.environ['FAKE_GPG_RC']))\n"
                "sys.stdout.buffer.write(open(os.environ['FAKE_GPG_TAR'],'rb').read())\n"
            )
            fake.chmod(0o755)
            cipher = temp / "backup.tar.gpg"
            cipher.write_bytes(b"ciphertext")
            os.environ["FAKE_GPG_TAR"] = str(fixture)
            try:
                os.environ.pop("FAKE_GPG_RC", None)
                summary = backup.verify_encrypted(str(fake), root, cipher)
                self.assertEqual(summary["manifest_sha256"], manifest_sha)
                os.environ["FAKE_GPG_RC"] = "2"
                with self.assertRaises(backup.BackupError) as ctx:
                    backup.verify_encrypted(str(fake), root, cipher)
                self.assertIn("simulated failure", str(ctx.exception))
            finally:
                os.environ.pop("FAKE_GPG_TAR", None)
                os.environ.pop("FAKE_GPG_RC", None)

    def test_retention_keeps_daily_weekly_monthly_and_prunes(self):
        base = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
        snaps = []
        for day in range(1, 21):
            ts = datetime(2026, 12, day, 12, 0, tzinfo=timezone.utc).timestamp()
            snaps.append({"id": f"2026-12-{day:02d}", "created_ts": ts})
        for name, dt in (
            ("2026-11-25", datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)),
            ("2026-11-10", datetime(2026, 11, 10, 12, 0, tzinfo=timezone.utc)),
            ("2026-10-15", datetime(2026, 10, 15, 12, 0, tzinfo=timezone.utc)),
            ("2026-10-01", datetime(2026, 10, 1, 12, 0, tzinfo=timezone.utc)),
            ("2026-09-10", datetime(2026, 9, 10, 12, 0, tzinfo=timezone.utc)),
            ("2026-08-05", datetime(2026, 8, 5, 12, 0, tzinfo=timezone.utc)),
        ):
            snaps.append({"id": name, "created_ts": dt.timestamp()})
        keep, buckets = backup.select_retention(snaps)
        expected = {f"2026-12-{d:02d}" for d in range(14, 21)}
        expected |= {"2026-12-13", "2026-12-06", "2026-11-25", "2026-10-15"}
        self.assertEqual(set(keep), expected)
        self.assertEqual(len(buckets["daily"]), 7)
        self.assertEqual(len(buckets["weekly"]), 4)
        self.assertEqual(len(buckets["monthly"]), 3)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            snapshots = root / "snapshots"
            snapshots.mkdir()
            created_map = {"2026-12-20-keep": base}
            for day in range(13, 20):
                created_map[f"2026-12-{day:02d}"] = datetime(
                    2026, 12, day, 12, tzinfo=timezone.utc
                )
            for name, month in (("2026-11-01", 11), ("2026-10-01", 10), ("2026-09-01", 9), ("2026-08-01", 8)):
                created_map[name] = datetime(2026, month, 1, 12, tzinfo=timezone.utc)
            for name, created in created_map.items():
                entry = snapshots / name
                entry.mkdir()
                (entry / "snapshot.json").write_text(
                    json.dumps({"created_at": backup.iso_now(created.timestamp())})
                )
            stale = snapshots / ".partial-old"
            stale.mkdir()
            fresh = snapshots / ".partial-new"
            fresh.mkdir()
            now = base.timestamp() + 3600
            old = now - 2 * 86400
            os.utime(stale, (old, old))
            report = backup.prune_snapshots(root, now, keep_id="2026-12-20-keep")
            self.assertIn("2026-12-20-keep", report["kept"])
            self.assertIn("2026-08-01", report["removed"])
            self.assertIn("2026-09-01", report["removed"])
            self.assertFalse((snapshots / "2026-08-01").exists())
            self.assertTrue((snapshots / "2026-10-01").exists())
            self.assertTrue((snapshots / "2026-12-13").exists())
            self.assertFalse(stale.exists())
            self.assertTrue(fresh.exists())
            self.assertIn(".partial-old", report["stale_partials"])


def healthy_status(now, root):
    snap = Path(root) / "snapshots" / "20261223T000000Z"
    snap.mkdir(parents=True, exist_ok=True)
    (snap / "snapshot.json").write_text(
        json.dumps({"created_at": backup.iso_now(now - 60)})
    )
    return {
        "schema": 1,
        "generated_at": backup.iso_now(now),
        "boot_id": "boot-a",
        "disk": {"used_percent": 15, "inodes_used_percent": 4},
        "oom": {"available": True, "since_boot": 0, "recent_15m": 0},
        "compose": {
            "available": True,
            "containers": [
                {
                    "name": name,
                    "state": "running",
                    "running": True,
                    "health": "healthy",
                    "restart_count": 1,
                }
                for name in hostwatch.EXPECTED_SERVICES
            ],
        },
        "scheduler": {"hermes_cron_installed": True},
        "checkpoint": {
            "hermes": {
                "available": True,
                "jobs": [
                    {
                        "id": "job1",
                        "name": "native-collect",
                        "enabled": True,
                        "script": "collect",
                        "schedule": "* * * * *",
                        "last_status": "ok",
                        "last_run_age_seconds": 30,
                    }
                ],
            },
            "workers": {
                "connector": {"present": True, "count": 1},
                "settlement": {"present": True, "count": 1},
            },
            "openrig": {"present": True, "port_open": True},
        },
    }


class HostwatchChecksTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "backup"
        self.root.mkdir()
        self.now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc).timestamp()

    def evaluate(self, status, state, now=None):
        return hostwatch.evaluate_checks(
            status, state, now if now is not None else self.now, self.root
        )

    def test_clean_status_produces_no_alerts(self):
        state, alerts = self.evaluate(healthy_status(self.now, self.root), {})
        self.assertEqual(alerts, [])
        self.assertEqual(state["checks"], {})

    def test_disk_and_inode_thresholds(self):
        status = healthy_status(self.now, self.root)
        status["disk"]["used_percent"] = 70
        status["disk"]["inodes_used_percent"] = 80
        _, alerts = self.evaluate(status, {})
        by_key = {a["key"]: a for a in alerts}
        self.assertEqual(by_key["disk:root"]["category"], "disk")
        self.assertEqual(by_key["inodes:root"]["category"], "inodes")
        status["disk"]["used_percent"] = 85
        state, _ = self.evaluate(status, {})
        self.assertEqual(state["checks"]["disk:root"]["level"], "critical")

    def test_oom_baseline_dedupe_and_reboot_reset(self):
        status = healthy_status(self.now, self.root)
        state, alerts = self.evaluate(status, {})
        self.assertEqual(alerts, [])
        status["oom"]["since_boot"] = 1
        state, alerts = self.evaluate(status, state)
        self.assertEqual([a["key"] for a in alerts], ["oom:kernel"])
        self.assertEqual(alerts[0]["category"], "oom")
        state, alerts = self.evaluate(status, state, self.now + 10)
        self.assertEqual(alerts, [])
        status["boot_id"] = "boot-b"
        status["oom"]["since_boot"] = 0
        status["boot_id"] = "boot-b"
        state["oom"] = {"boot_id": "boot-b", "since_boot": 0}
        _, alerts = self.evaluate(status, state)
        self.assertEqual(alerts, [])

    def test_service_failure_requires_two_checks_and_restart_alert(self):
        status = healthy_status(self.now, self.root)
        state, alerts = self.evaluate(status, {})
        self.assertEqual(alerts, [])
        target = next(c for c in status["compose"]["containers"] if c["name"] == "ares-p03-three-app")
        target["health"] = "starting"
        state, alerts = self.evaluate(status, state)
        self.assertEqual(alerts, [])
        self.assertEqual(state["services"]["ares-p03-three-app"]["fail_streak"], 1)
        state, alerts = self.evaluate(status, state, self.now + 300)
        self.assertEqual([a["key"] for a in alerts], ["service:ares-p03-three-app"])
        self.assertEqual(alerts[0]["category"], "service_failure")
        target["health"] = "healthy"
        state, alerts = self.evaluate(status, state, self.now + 600)
        self.assertEqual(alerts, [])
        self.assertEqual(state["services"]["ares-p03-three-app"]["fail_streak"], 0)
        target["restart_count"] = 2
        state, alerts = self.evaluate(status, state, self.now + 900)
        self.assertEqual([a["key"] for a in alerts], ["service:ares-p03-three-app:restart"])

    def test_checkpoint_lag_checks(self):
        status = healthy_status(self.now, self.root)
        status["checkpoint"]["hermes"]["jobs"][0]["last_run_age_seconds"] = 601
        status["scheduler"]["hermes_cron_installed"] = False
        status["checkpoint"]["workers"]["connector"]["present"] = False
        status["checkpoint"]["openrig"]["port_open"] = False
        _, alerts = self.evaluate(status, {})
        keys = {a["key"] for a in alerts}
        self.assertEqual(
            keys,
            {
                "checkpoint:hermes_job:job1",
                "checkpoint:hermes_cron",
                "checkpoint:worker:connector",
                "checkpoint:openrig",
            },
        )
        for alert in alerts:
            self.assertEqual(alert["category"], "checkpoint_lag")
        status = healthy_status(self.now, self.root)
        status["checkpoint"]["hermes"]["jobs"][0]["last_status"] = "error"
        _, alerts = self.evaluate(status, {})
        self.assertEqual([a["key"] for a in alerts], ["checkpoint:hermes_status:job1"])

    def test_backup_age_and_host_availability(self):
        empty = Path(self.tmp.name) / "empty"
        empty.mkdir()
        state, alerts = hostwatch.evaluate_checks(
            healthy_status(self.now, self.root), {}, self.now, empty
        )
        self.assertEqual([a["key"] for a in alerts], ["backup:missing"])
        self.assertEqual(alerts[0]["category"], "backup_age")
        old = Path(self.tmp.name) / "old"
        snap = old / "snapshots" / "old"
        snap.mkdir(parents=True)
        stale_at = self.now - 27 * 3600
        (snap / "snapshot.json").write_text(
            json.dumps({"created_at": backup.iso_now(stale_at)})
        )
        _, alerts = hostwatch.evaluate_checks(
            healthy_status(self.now, self.root), {}, self.now, old
        )
        self.assertEqual([a["key"] for a in alerts], ["backup:age"])
        state, alerts = hostwatch.evaluate_host_failure({}, "ssh timeout", self.now)
        self.assertEqual(alerts[0]["category"], "host_availability")
        state, recovered = hostwatch.evaluate_host_success(state, self.now + 300)
        self.assertTrue(recovered)
        self.assertTrue(state["availability"]["ok"])
        self.assertNotIn("host:availability", state["checks"])

    def test_alert_sink_records_jsonl_mode(self):
        with tempfile.TemporaryDirectory() as temp:
            env = dict(os.environ, ARES_P02_BACKUP_ROOT=temp, ARES_ALERT_DISABLE_UI="1")
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MAC / "ares-alert"),
                    "disk",
                    "root disk 80% used",
                    "--details",
                    '{"used_percent":80}',
                ],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            path = Path(temp) / "alerts" / "alerts.jsonl"
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            lines = path.read_text().splitlines()
            self.assertEqual(len(lines), 1)
            entry = json.loads(lines[0])
            self.assertEqual(entry["category"], "disk")
            self.assertEqual(entry["details"], {"used_percent": 80})
            bad = subprocess.run(
                [sys.executable, str(MAC / "ares-alert"), "nonsense", "x"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0)


class HostStatusParsingTest(unittest.TestCase):
    def test_age_parse_and_oom_pattern(self):
        now = 1000.0
        self.assertEqual(hoststatus.parse_age_seconds(940.0, now), 60.0)
        stamp = datetime.fromtimestamp(900, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.assertAlmostEqual(hoststatus.parse_age_seconds(stamp, now), 100.0, places=3)
        self.assertIsNone(hoststatus.parse_age_seconds("not a time", now))
        self.assertTrue(hoststatus.OOM_RE.search("Out of memory: Killed process 123 (java)"))
        self.assertFalse(hoststatus.OOM_RE.search("normal boot message"))

    def test_hermes_jobs_fixture(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            (home / "cron").mkdir()
            now = datetime.now(timezone.utc)
            (home / "cron" / "jobs.json").write_text(
                json.dumps(
                    {
                        "jobs": {
                            "4d91": {
                                "id": "4d91",
                                "name": "tick-to-queue",
                                "enabled": True,
                                "script": "tick",
                                "schedule": "* * * * *",
                                "last_status": "ok",
                                "last_run_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            },
                            "7baa": {
                                "id": "7baa",
                                "name": "native-collect",
                                "enabled": True,
                                "script": "collect",
                                "schedule": "* * * * *",
                                "last_status": "error",
                                "last_run_at": "2020-01-01T00:00:00Z",
                            },
                        }
                    }
                )
            )
            result = hoststatus.hermes_jobs(home)
            self.assertTrue(result["available"])
            by_id = {j["id"]: j for j in result["jobs"]}
            self.assertEqual(set(by_id), {"4d91", "7baa"})
            self.assertLess(by_id["4d91"]["last_run_age_seconds"], 120)
            self.assertEqual(by_id["7baa"]["last_status"], "error")
            self.assertIsInstance(by_id["7baa"]["last_run_age_seconds"], float)
            self.assertGreater(by_id["7baa"]["last_run_age_seconds"], 0)


class BackupExportHelperTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.b = export.Backup(
            self.base / "opt", self.base / "opt/copperline/compose.yaml", self.base / "stage"
        )
        self.b.stage.mkdir(parents=True)

    def test_copy_tree_filters_and_preserves_symlinks(self):
        src = self.base / "src"
        (src / "node_modules" / "pkg").mkdir(parents=True)
        (src / "node_modules" / "pkg" / "x.js").write_text("x")
        (src / "keep.txt").write_text("keep")
        (src / "nested").mkdir()
        (src / "nested" / "big.tgz").write_bytes(b"x")
        (src / "nested" / "node_modules").mkdir()
        (src / "nested" / "node_modules" / "y").write_text("y")
        os.symlink("keep.txt", src / "link.txt")
        ok = self.b.copy_tree(
            src,
            "host/src",
            exclude_names={"node_modules"},
            exclude_suffixes=(".tgz",),
        )
        self.assertTrue(ok)
        dst = self.b.stage / "host/src"
        self.assertEqual((dst / "keep.txt").read_text(), "keep")
        self.assertTrue((dst / "link.txt").is_symlink())
        self.assertEqual(os.readlink(dst / "link.txt"), "keep.txt")
        self.assertFalse((dst / "node_modules").exists())
        self.assertFalse((dst / "nested" / "node_modules").exists())
        self.assertFalse((dst / "nested" / "big.tgz").exists())

    def test_sqlite_backup_and_manifest_verification(self):
        db = self.base / "openrig.sqlite"
        conn = sqlite3.connect(db)
        conn.execute("CREATE TABLE seats (id INTEGER PRIMARY KEY, name TEXT)")
        conn.execute("INSERT INTO seats (id, name) VALUES (1, 'desk-support')")
        conn.execute("INSERT INTO seats (id, name) VALUES (2, 'desk-billing')")
        conn.commit()
        conn.close()
        summary = self.b.sqlite_backup(db, "host/openrig.sqlite")
        self.b.counts["openrig_sqlite"] = summary
        self.assertEqual(summary["tables"], 1)
        self.assertEqual(summary["integrity_check"], "ok")
        self.assertEqual(summary["counts"], {"seats": 2})
        dst = self.b.stage / "host/openrig.sqlite"
        self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o600)
        (self.b.stage / "host/note.txt").write_text("hello")
        os.symlink("note.txt", self.b.stage / "host/note-link")
        manifest_sha = self.b.write_manifest()
        manifest_bytes = (self.b.stage / "MANIFEST.json").read_bytes()
        self.assertEqual(backup.hashlib.sha256(manifest_bytes).hexdigest(), manifest_sha)
        self.assertEqual(
            (self.b.stage / "manifest.sha256").read_text(),
            f"{manifest_sha}  MANIFEST.json\n",
        )
        manifest = json.loads(manifest_bytes)
        paths = {entry["path"]: entry for entry in manifest["files"]}
        self.assertIn("host/note.txt", paths)
        self.assertEqual(paths["host/note-link"]["type"], "symlink")
        self.assertEqual(paths["host/note-link"]["target"], "note.txt")
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
            archive.add(self.b.stage, arcname=".", recursive=True)
        summary = backup.verify_plaintext_stream(io.BytesIO(buffer.getvalue()))
        self.assertEqual(summary["manifest_sha256"], manifest_sha)
        self.assertEqual(summary["files"], 2)
        self.assertEqual(summary["symlinks"], 1)
        self.assertEqual(summary["state_counts"]["openrig_sqlite"]["counts"], {"seats": 2})


class RestoreHelpersTest(unittest.TestCase):
    def test_mariadb_identifier_quotes_spaces_and_escapes(self):
        self.assertEqual(
            restore.mariadb_ident("tabPurchase Invoice"), "`tabPurchase Invoice`"
        )
        self.assertEqual(restore.mariadb_ident("we`ird"), "`we``ird`")
        for bad in ("", "bad\nname", "bad\x00name"):
            with self.assertRaises(restore.RestoreError):
                restore.mariadb_ident(bad)

    def test_counts_and_snapshot_pick(self):
        got = {"a": {"tables": 2, "t1": 3}, "b": {"tables": 1}}
        expected = {"a": {"tables": 2, "t1": 4}, "b": {"tables": 1}}
        mismatches = restore.check_expected_counts(expected, got)
        self.assertEqual(
            mismatches, [{"path": "a.t1", "expected": 4, "restored": 3}]
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name, created in (("a", "2026-12-22T00:00:00Z"), ("b", "2026-12-23T00:00:00Z")):
                d = root / "snapshots" / name
                d.mkdir(parents=True)
                (d / "snapshot.json").write_text(json.dumps({"created_at": created}))
            entry, meta = restore.pick_snapshot(root)
            self.assertEqual(entry.name, "b")
            self.assertEqual(meta["created_at"], "2026-12-23T00:00:00Z")
            entry, _ = restore.pick_snapshot(root, "a")
            self.assertEqual(entry.name, "a")
            with self.assertRaises(restore.RestoreError):
                restore.pick_snapshot(root, "../a")

    def test_extract_rejects_traversal_and_returns_symlinks(self):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            archive_path = temp / "a.tar.gz"
            with tarfile.open(archive_path, "w:gz") as archive:
                info = tarfile.TarInfo("dir/file.txt")
                info.size = 2
                archive.addfile(info, io.BytesIO(b"ok"))
                link = tarfile.TarInfo("dir/link")
                link.type = tarfile.SYMTYPE
                link.linkname = "file.txt"
                archive.addfile(link)
            dst = temp / "out"
            dst.mkdir(mode=0o700)
            links = restore.extract_regular_files(archive_path, dst)
            self.assertEqual(links, [("dir/link", "file.txt")])
            self.assertEqual((dst / "dir/file.txt").read_text(), "ok")
            self.assertFalse((dst / "dir/link").exists())
            restored, unresolved = restore.restore_links(dst, links)
            self.assertEqual([r["path"] for r in restored], ["dir/link"])
            self.assertEqual(unresolved, [])
            self.assertTrue((dst / "dir/link").is_symlink())
            self.assertEqual((dst / "dir/link").read_text(), "ok")
            bad = temp / "bad.tar.gz"
            with tarfile.open(bad, "w:gz") as archive:
                info = tarfile.TarInfo("../escape.txt")
                info.size = 2
                archive.addfile(info, io.BytesIO(b"no"))
            with self.assertRaises(restore.RestoreError):
                restore.extract_regular_files(bad, dst)

    def test_extract_keeps_captured_permission_bits_for_bind_mounted_files(self):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            archive_path = temp / "modes.tar.gz"
            modes = {"bin/bench-start.sh": 0o755, "config/stalwart-config.json": 0o644, "private/env/a.env": 0o600}
            with tarfile.open(archive_path, "w:gz") as archive:
                for name, mode in modes.items():
                    info = tarfile.TarInfo(name)
                    info.size = 2
                    info.mode = mode
                    archive.addfile(info, io.BytesIO(b"ok"))
            dst = temp / "out"
            dst.mkdir(mode=0o700)
            restore.extract_regular_files(archive_path, dst)
            for name, mode in modes.items():
                self.assertEqual((dst / name).stat().st_mode & 0o777, mode, name)

    def test_wait_for_runner_returns_normal_output_and_never_hangs_on_a_stuck_stream(self):
        import subprocess as sp
        import time

        def never_called():
            raise AssertionError("runner check must not run when the process exits on its own")

        normal = sp.Popen(["sh", "-c", "printf ok"], stdout=sp.PIPE, stderr=sp.PIPE, text=True)
        out, _, rc = restore.wait_for_runner(normal, never_called, interval=1, limit=30)
        self.assertEqual((out, rc), ("ok", 0))

        stuck = sp.Popen(["sleep", "60"], stdout=sp.PIPE, stderr=sp.PIPE, text=True)
        started = time.monotonic()
        _, _, rc = restore.wait_for_runner(stuck, lambda: True, interval=1, limit=30)
        self.assertLess(time.monotonic() - started, 20)
        self.assertNotEqual(rc, 0)

    def test_unresolved_links_are_reported_never_pointed_at_the_live_host(self):
        with tempfile.TemporaryDirectory() as temp:
            dst = Path(temp) / "out"
            (dst / "host/opt/app").mkdir(parents=True)
            (dst / "host/opt/app/real.txt").write_text("real")
            links = [
                ("host/opt/app/ok-link", "/opt/app/real.txt"),
                ("host/opt/app/outside", "/home/elsewhere/missing"),
                ("host/opt/app/escape", "../../../../etc/passwd"),
            ]
            restored, unresolved = restore.restore_links(dst, links)
            self.assertEqual([r["path"] for r in restored], ["host/opt/app/ok-link"])
            self.assertEqual(
                sorted(u["path"] for u in unresolved),
                ["host/opt/app/escape", "host/opt/app/outside"],
            )
            self.assertFalse((dst / "host/opt/app/outside").is_symlink())
            self.assertFalse((dst / "host/opt/app/escape").is_symlink())

    def test_composed_receipt_must_bind_snapshot_manifest_and_every_check(self):
        all_checks = {
            name: True
            for name in restore.REQUIRED_COMPOSED_CHECKS
        }
        good = {
            "schema": 1,
            "snapshot": "20261223T150000Z",
            "manifest_sha256": "abc",
            "composed_world_ok": True,
            "checks": all_checks,
            "readbacks": {"zammad_root_http": {"ok": True}},
        }
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "composed.json"

            def check(data):
                path.write_text(json.dumps(data))
                return restore.check_composed_receipt(path, "20261223T150000Z", "abc")

            accepted = check(good)
            self.assertTrue(accepted["checks"]["native_records_match"])
            with self.assertRaises(restore.RestoreError):
                check({**good, "snapshot": "older"})
            with self.assertRaises(restore.RestoreError):
                check({**good, "manifest_sha256": "other"})
            with self.assertRaises(restore.RestoreError):
                check({**good, "composed_world_ok": False})
            missing = {**all_checks, "connector_paused": False}
            with self.assertRaises(restore.RestoreError):
                check({**good, "checks": missing})

    def test_sqlite_verify_and_status_mode(self):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            db = temp / "openrig.sqlite"
            conn = sqlite3.connect(db)
            conn.execute("CREATE TABLE t (id INTEGER)")
            conn.execute("INSERT INTO t VALUES (1)")
            conn.commit()
            conn.close()
            ok = restore.verify_sqlite(
                db, {"tables": 1, "counts": {"t": 1}, "integrity_check": "ok"}
            )
            self.assertTrue(ok["matches"])
            bad = restore.verify_sqlite(
                db, {"tables": 1, "counts": {"t": 2}, "integrity_check": "ok"}
            )
            self.assertFalse(bad["matches"])
            root = temp / "root"
            restore.write_status(root, {"restore_ok": False})
            status = root / "state/restore-status.json"
            self.assertEqual(stat.S_IMODE(status.stat().st_mode), 0o600)
            self.assertFalse(json.loads(status.read_text())["restore_ok"])


@unittest.skipUnless(
    importlib.util.find_spec("yaml"),
    "PyYAML is needed for the composed transform; it is installed on the Copperline host",
)
class ComposedRestoreTransformTest(unittest.TestCase):
    def test_database_accounts_follow_the_restore_network_not_live_addresses(self):
        composed = load_module(BIN / "ares-composed-restore.py", "ares_composed_restore_users")
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            src = temp / "users.sql"
            src.write_text(
                "CREATE USER `root`@`localhost` IDENTIFIED BY PASSWORD '*X';\n"
                "CREATE USER `healthcheck`@`127.0.0.1` IDENTIFIED BY PASSWORD '*Y';\n"
                "CREATE USER `copperline_operator`@`172.20.0.12` IDENTIFIED BY PASSWORD '*Z';\n"
                "GRANT SELECT ON `erp`.* TO `copperline_operator`@`172.20.0.12`;\n",
                encoding="utf-8",
            )
            dst = temp / "users.restore.sql"
            composed.rewrite_user_hosts(src, dst)
            text = dst.read_text(encoding="utf-8")
            self.assertIn("CREATE USER `copperline_operator`@`%`", text)
            self.assertIn("GRANT SELECT ON `erp`.* TO `copperline_operator`@`%`;", text)
            self.assertIn("`healthcheck`@`127.0.0.1`", text)
            self.assertIn("`root`@`localhost`", text)
            self.assertNotIn("172.20.0.12", text)
            self.assertEqual(composed.expected_app_users(dst), {("copperline_operator", "%")})

    def test_transform_drops_live_identity_and_refuses_live_binds(self):
        import yaml

        composed = load_module(BIN / "ares-composed-restore.py", "ares_composed_restore")
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            snap_proj = temp / "snap/host/opt/ares/copperline"
            snap_proj.mkdir(parents=True)
            run_dir = temp / "run"
            run_dir.mkdir()
            src = snap_proj / "compose.yaml"
            (snap_proj / ".env").write_text("ARES_COPPERLINE_HOME=/opt/ares/copperline\n")
            doc = {
                "services": {
                    "ares-bench": {
                        "image": "frappe@sha256:x",
                        "volumes": [
                            {
                                "type": "bind",
                                "source": "${ARES_COPPERLINE_HOME:?operator project directory required}/bin/bench-start.sh",
                                "target": "/usr/local/bin/bench-start.sh",
                            }
                        ],
                    },
                    "ares-p03-zammad-pg": {
                        "image": "postgres@sha256:x",
                        "container_name": "ares-p03-zammad-pg",
                        "networks": {"ares-p03-zammad-net": {}},
                        "volumes": [
                            {"type": "volume", "source": "p03_zammad_pgdata", "target": "/var/lib/postgresql/data"}
                        ],
                    },
                    "ares-p03-zammad-railsserver": {
                        "image": "zammad@sha256:x",
                        "container_name": "ares-p03-zammad-railsserver",
                        "ports": ["127.0.0.1:18090:3000"],
                        "networks": {"ares-p03-zammad-net": {"ipv4_address": "172.19.0.5"}},
                        "volumes": [
                            {"type": "volume", "source": "p03_zammad_storage", "target": "/opt/zammad/storage"},
                            {"type": "bind", "source": "/opt/ares/copperline/config/x.json", "target": "/etc/x.json", "read_only": True},
                        ],
                    },
                    "ares-p04-pg": {
                        "image": "postgres@sha256:y",
                        "network_mode": "none",
                        "volumes": [
                            {"type": "bind", "source": "/home/copperadmin/ares-p04/pg-socket", "target": "/var/run/postgresql"}
                        ],
                    },
                    "ares-p03-zammad-elasticsearch": {"image": "es@sha256:z", "networks": {"ares-p03-zammad-net": {}}},
                    "ares-p03-zammad-init": {"image": "zammad@sha256:x", "profiles": ["init"]},
                },
                "volumes": {
                    "p03_zammad_pgdata": {"external": True, "name": "live-pg"},
                    "p03_zammad_storage": {"external": True, "name": "live-storage"},
                },
                "networks": {"ares-p03-zammad-net": {"external": True, "name": "live-net"}},
            }
            src.write_text(yaml.safe_dump(doc))
            out = composed.transform_compose(src, "p15-test01", snap_proj, run_dir)
            services = out["services"]
            self.assertEqual(
                sorted(services),
                ["ares-bench", "ares-p03-zammad-pg", "ares-p03-zammad-railsserver", "ares-p04-pg"],
            )
            self.assertEqual(services["ares-bench"]["volumes"][0]["source"], str(snap_proj / "bin/bench-start.sh"))
            for name, svc in services.items():
                self.assertNotIn("container_name", svc, name)
                self.assertNotIn("ports", svc, name)
                self.assertEqual(svc["restart"], "no", name)
            rails = services["ares-p03-zammad-railsserver"]
            self.assertEqual(rails["networks"]["ares-p03-zammad-net"], {})
            binds = [v for v in rails["volumes"] if v["type"] == "bind"]
            self.assertEqual(binds[0]["source"], str(snap_proj / "config/x.json"))
            socket = services["ares-p04-pg"]["volumes"][0]["source"]
            self.assertEqual(socket, str(run_dir / "pg-socket"))
            self.assertNotIn("/home/copperadmin/ares-p04", socket)
            self.assertEqual(out["networks"]["ares-p03-zammad-net"]["name"], "ares-restore-p15-test01-ares-p03-zammad-net")
            self.assertTrue(out["networks"]["ares-p03-zammad-net"]["internal"])
            self.assertEqual(out["volumes"]["p03_zammad_pgdata"], {"name": "ares-restore-p15-test01-p03_zammad_pgdata"})
            doc["services"]["ares-bad"] = {
                "image": "x",
                "volumes": [{"type": "bind", "source": "/home/copperadmin/ares-connector", "target": "/c"}],
            }
            src.write_text(yaml.safe_dump(doc))
            with self.assertRaises(RuntimeError):
                composed.transform_compose(src, "p15-test02", snap_proj, run_dir)


class InstallMacTest(unittest.TestCase):
    def test_install_renders_plists_into_agent_dir(self):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            root = temp / "backup-root"
            agents = temp / "agents"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MAC / "install-mac.py"),
                    "--root",
                    str(root),
                    "--agents-dir",
                    str(agents),
                    "--python",
                    sys.executable,
                    "--gpg",
                    "/usr/bin/true",
                    "--host",
                    "copperline-test",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            output = json.loads(proc.stdout)
            self.assertEqual(output["loaded"], [])
            for name in (
                "ares-alert",
                "ares-hostwatch.py",
                "ares-backup.py",
                "ares-restore-verify.py",
            ):
                path = root / "bin" / name
                self.assertTrue(path.is_file(), name)
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755)
            for label in ("com.ares.copperline.hostwatch", "com.ares.copperline.backup"):
                plist_path = agents / f"{label}.plist"
                self.assertTrue(plist_path.is_file())
                data = plistlib.loads(plist_path.read_bytes())
                self.assertEqual(data["Label"], label)
                joined = " ".join(data["ProgramArguments"])
                self.assertIn(str(root), joined)
                self.assertNotIn("__", joined)
                self.assertEqual(data["EnvironmentVariables"]["ARES_COPPERLINE_HOST"], "copperline-test")
            backup_plist = plistlib.loads(
                (agents / "com.ares.copperline.backup.plist").read_bytes()
            )
            self.assertEqual(backup_plist["StartCalendarInterval"], {"Hour": 3, "Minute": 15})
            watch_plist = plistlib.loads(
                (agents / "com.ares.copperline.hostwatch.plist").read_bytes()
            )
            self.assertEqual(watch_plist["StartInterval"], 300)


if __name__ == "__main__":
    unittest.main()
