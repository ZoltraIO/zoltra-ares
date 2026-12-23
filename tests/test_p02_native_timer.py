from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[1]
TIMER = ROOT / "deploy/p02/timer"
ADAPTER = TIMER / "native-collect-cron.sh"
EXAMPLE = TIMER / "native-collect.env.example"
BASH = "/bin/bash" if Path("/bin/bash").exists() else "bash"
REQUIRED_KEYS = (
    "ARES_P02_REPO",
    "ARES_P02_CONFIG",
)


class NativeCollectTimerTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(prefix="ares-p02-timer-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.repo = self.root / "repo"
        self.entry = self.repo / "dist/apps/p02/native-collect.js"
        self.entry.parent.mkdir(parents=True)
        self.entry.write_text("// stub compiled entrypoint\n", encoding="utf-8")
        self.scripts = self.root / "hermes/scripts"
        self.scripts.mkdir(parents=True)
        self.adapter = self.scripts / "native-collect-cron.sh"
        shutil.copyfile(ADAPTER, self.adapter)
        self.adapter.chmod(0o755)
        self.argv_file = self.root / "argv.txt"
        self.path_file = self.root / "path.txt"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.node = self.bin_dir / "node"
        self.write_node(0)
        self.env_file = self.scripts / "native-collect.env"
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
            "ARES_P02_REPO": str(self.repo),
            "ARES_P02_NODE": str(self.node),
            "ARES_P02_CONFIG": "/etc/ares/native-config.json",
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
        for key in REQUIRED_KEYS:
            self.assertTrue(entries[key].startswith("/"), key)
        text = EXAMPLE.read_text(encoding="utf-8").lower()
        for banned in ("api_key", "token", "password", "secret", "/users/", "/home/", "zoltra"):
            self.assertNotIn(banned, text)

    def test_adapter_forwards_config_and_sets_node_path(self):
        result = self.run_adapter()
        self.assertEqual(result.returncode, 0, result.stderr)
        argv = self.argv_file.read_text(encoding="utf-8").splitlines()
        self.assertEqual(argv, [str(self.entry), "/etc/ares/native-config.json"])
        path = self.path_file.read_text(encoding="utf-8").splitlines()[0]
        self.assertEqual(path.split(":")[0], str(self.bin_dir))
        self.assertNotIn("--model", argv)
        self.assertNotIn("--provider", argv)

    def test_adapter_uses_node_from_path_when_not_configured(self):
        self.env_file.write_text(
            "\n".join([
                f"ARES_P02_REPO='{self.repo}'",
                "ARES_P02_CONFIG='/etc/ares/native-config.json'",
            ]) + "\n",
            encoding="utf-8",
        )
        fake_bin = self.root / "path-bin"
        fake_bin.mkdir()
        shutil.copyfile(self.node, fake_bin / "node")
        (fake_bin / "node").chmod(0o755)
        result = self.run_adapter(PATH=f"{fake_bin}:/usr/bin:/bin")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.argv_file.read_text(encoding="utf-8").splitlines(),
            [str(self.entry), "/etc/ares/native-config.json"],
        )

    def test_adapter_propagates_entrypoint_failure(self):
        self.write_node(9)
        result = self.run_adapter()
        self.assertEqual(result.returncode, 9)
        self.assertEqual(
            self.argv_file.read_text(encoding="utf-8").splitlines(),
            [str(self.entry), "/etc/ares/native-config.json"],
        )

    def test_missing_config_key_or_entrypoint_fails_without_running_node(self):
        missing_config = self.root / "elsewhere/native-collect-cron.sh"
        missing_config.parent.mkdir()
        shutil.copyfile(ADAPTER, missing_config)
        result = self.run_adapter(script=missing_config)
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing operator config", result.stderr)

        self.write_env()
        self.env_file.write_text(
            self.env_file.read_text(encoding="utf-8").replace("ARES_P02_CONFIG=", "OTHER_CONFIG="),
            encoding="utf-8",
        )
        result = self.run_adapter()
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing ARES_P02_CONFIG", result.stderr)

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
        result = self.run_adapter(ARES_P02_TIMER_ENV=str(custom))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.argv_file.read_text(encoding="utf-8").splitlines()[-1],
            "/etc/ares/native-config.json",
        )


if __name__ == "__main__":
    unittest.main()
