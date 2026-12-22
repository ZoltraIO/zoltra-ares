from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[1]
TIMER = ROOT / "deploy/p04/timer"
ADAPTER = TIMER / "tick-to-queue-cron.sh"
EXAMPLE = TIMER / "tick-to-queue.env.example"
BASH = "/bin/bash" if Path("/bin/bash").exists() else "bash"
REQUIRED_KEYS = (
    "ARES_P04_REPO",
    "ARES_P04_DB_SOCKET",
    "ARES_P04_DB_PORT",
    "ARES_P04_DB_USER",
    "ARES_P04_DB_NAME",
    "ARES_P04_LAB_ID",
    "ARES_P04_RIG_BIN",
)


class TickToQueueTimerTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(prefix="ares-p04-timer-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.repo = self.root / "repo"
        self.entry = self.repo / "dist/apps/p04/tick-to-queue.js"
        self.entry.parent.mkdir(parents=True)
        self.entry.write_text("// stub compiled entrypoint\n", encoding="utf-8")
        self.scripts = self.root / "hermes/scripts"
        self.scripts.mkdir(parents=True)
        self.adapter = self.scripts / "tick-to-queue-cron.sh"
        shutil.copyfile(ADAPTER, self.adapter)
        self.adapter.chmod(0o755)
        self.argv_file = self.root / "argv.txt"
        self.path_file = self.root / "path.txt"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.node = self.bin_dir / "node"
        self.rig = self.bin_dir / "tools/rig"
        self.rig.parent.mkdir(parents=True)
        self.rig.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        self.rig.chmod(0o755)
        self.write_node(0)
        self.env_file = self.scripts / "tick-to-queue.env"
        self.write_env()

    def write_node(self, exit_code):
        self.node.write_text(
            "#!/bin/bash\n"
            f"printf '%s\\n' \"$@\" > '{self.argv_file}'\n"
            f"printf '%s\\n' \"$PATH\" > '{self.path_file}'\n"
            f"exit {exit_code}\n",
            encoding="utf-8",
        )
        self.node.chmod(0o755)

    def write_env(self, extra=""):
        values = {
            "ARES_P04_REPO": str(self.repo),
            "ARES_P04_NODE": str(self.node),
            "ARES_P04_DB_SOCKET": "/var/run/postgresql",
            "ARES_P04_DB_PORT": "5432",
            "ARES_P04_DB_USER": "ares_p04",
            "ARES_P04_DB_NAME": "ares",
            "ARES_P04_LAB_ID": "lab-p04-copperline",
            "ARES_P04_RIG_BIN": str(self.rig),
        }
        lines = [f"{key}='{value}'" for key, value in values.items()]
        if extra:
            lines.append(extra)
        self.env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def run_adapter(self, **kwargs):
        return subprocess.run(
            [BASH, str(kwargs.pop("script", self.adapter))],
            env={"PATH": "/usr/bin:/bin", "HOME": str(self.home), **kwargs},
            capture_output=True, text=True, check=False,
        )

    def test_example_env_declares_paths_only(self):
        entries = {}
        for line in EXAMPLE.read_text(encoding="utf-8").splitlines():
            if not line or line.startswith("#"):
                continue
            key, _, value = line.partition("=")
            entries[key] = value.strip("'")
        for key in REQUIRED_KEYS:
            self.assertIn(key, entries)
            self.assertTrue(entries[key], key)
        for key in ("ARES_P04_REPO", "ARES_P04_NODE", "ARES_P04_DB_SOCKET", "ARES_P04_RIG_BIN"):
            self.assertTrue(entries[key].startswith("/"), key)
        text = EXAMPLE.read_text(encoding="utf-8").lower()
        for banned in ("api_key", "token", "password", "secret", "/users/", "/home/", "zoltra"):
            self.assertNotIn(banned, text)

    def test_adapter_forwards_reviewed_flags_and_defaults(self):
        result = self.run_adapter()
        self.assertEqual(result.returncode, 0, result.stderr)
        argv = self.argv_file.read_text(encoding="utf-8").splitlines()
        self.assertEqual(argv, [
            str(self.entry),
            "--db-socket", "/var/run/postgresql",
            "--db-port", "5432",
            "--db-user", "ares_p04",
            "--db-name", "ares",
            "--lab-id", "lab-p04-copperline",
            "--rig-bin", str(self.rig),
        ])
        path = self.path_file.read_text(encoding="utf-8").splitlines()[0]
        self.assertEqual(path.split(":")[:2], [str(self.rig.parent), str(self.bin_dir)])
        self.assertNotIn("--model", argv)
        self.assertNotIn("--provider", argv)

    def test_adapter_passes_optional_seats_and_source(self):
        self.write_env(
            "ARES_P04_SEATS_FILE='/etc/ares/p04-seats.json'\n"
            "ARES_P04_QUEUE_SOURCE='ares-p04-tick-to-queue@hermes-cron'"
        )
        result = self.run_adapter()
        self.assertEqual(result.returncode, 0, result.stderr)
        argv = self.argv_file.read_text(encoding="utf-8").splitlines()
        self.assertEqual(argv[-4:], [
            "--seats-file", "/etc/ares/p04-seats.json",
            "--source", "ares-p04-tick-to-queue@hermes-cron",
        ])

    def test_adapter_propagates_entrypoint_failure(self):
        self.write_node(7)
        result = self.run_adapter()
        self.assertEqual(result.returncode, 7)
        self.assertEqual(len(self.argv_file.read_text(encoding="utf-8").splitlines()), 13)

    def test_missing_config_key_or_entrypoint_fails_without_running_node(self):
        missing_config = self.root / "elsewhere/tick-to-queue-cron.sh"
        missing_config.parent.mkdir()
        shutil.copyfile(ADAPTER, missing_config)
        result = self.run_adapter(script=missing_config)
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing operator config", result.stderr)

        self.write_env()
        self.env_file.write_text(
            self.env_file.read_text(encoding="utf-8").replace("ARES_P04_RIG_BIN=", "OTHER_RIG="),
            encoding="utf-8",
        )
        result = self.run_adapter()
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing ARES_P04_RIG_BIN", result.stderr)

        self.write_env()
        self.entry.unlink()
        result = self.run_adapter()
        self.assertEqual(result.returncode, 2)
        self.assertIn("compiled entrypoint missing", result.stderr)
        self.assertFalse(self.argv_file.exists())

    def test_timer_env_override_is_read(self):
        custom = self.root / "operator-timer.env"
        custom.write_text(self.env_file.read_text(encoding="utf-8"), encoding="utf-8")
        self.env_file.unlink()
        result = self.run_adapter(ARES_P04_TIMER_ENV=str(custom))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.argv_file.read_text(encoding="utf-8").splitlines()[-1], str(self.rig)
        )


if __name__ == "__main__":
    unittest.main()
