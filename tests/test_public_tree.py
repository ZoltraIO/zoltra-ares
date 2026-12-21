import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / "scripts/check-public-tree.py"


class PublicTreeTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(prefix="ares-boundary-fixture-")
        self.addCleanup(scratch.cleanup)
        self.repo = Path(scratch.name)
        self.env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        local_vars = subprocess.check_output(["git", "rev-parse", "--local-env-vars"], text=True)
        for key in local_vars.splitlines():
            self.env.pop(key, None)
        self.git("init", "-q")
        (self.repo / "config").mkdir()
        for path in (".gitignore", "config/gitleaks.toml"):
            shutil.copyfile(ROOT / path, self.repo / path)
        self.git("add", "--", ".gitignore", "config/gitleaks.toml")

    def git(self, *args, check=True):
        return subprocess.run(
            ["git", *args], cwd=self.repo, env=self.env, capture_output=True, check=check
        )

    def fixture(self, path, value="Synthetic fixture only.\n"):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(value, encoding="utf-8")
        return file

    def gate(self, code, message):
        result = subprocess.run(
            [sys.executable, "-B", str(CHECK)],
            cwd=self.repo, env=self.env, capture_output=True, text=True,
        )
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, code, output)
        self.assertIn(message, output)
        return output

    def test_public_candidate_passes_and_unstaged_ledger_is_ignored(self):
        self.fixture("public-example.txt")
        self.git("add", "--", "public-example.txt")
        ledger = "artifacts/ares-v1/handoff-thread.md"
        self.fixture(ledger)
        self.assertEqual(self.git("check-ignore", "--", ledger).stdout.decode().strip(), ledger)
        self.gate(0, "Public tree checked: 3 staged files.")

    def assert_intent_to_add_rejected(self, path):
        self.git("update-index", "--force-remove", "--", path)
        self.git("add", "-N", "--", path)
        self.assertTrue(self.git("ls-files", "--stage", "--", path).stdout)
        tree = self.git("write-tree").stdout.decode().strip()
        self.assertFalse(self.git("ls-tree", "-r", tree, "--", path).stdout)
        self.gate(2, f"Intent-to-add entry is not staged: {path!r}")
        self.git("add", "--", path)
        self.gate(0, "Public tree checked: 2 staged files.")

    def test_intent_to_add_ignore_policy_is_rejected(self):
        self.assert_intent_to_add_rejected(".gitignore")

    def test_intent_to_add_secret_policy_is_rejected(self):
        self.assert_intent_to_add_rejected("config/gitleaks.toml")

    def test_force_staged_private_ledger_fails(self):
        ledger = "artifacts/ares-v1/handoff-thread.md"
        self.fixture(ledger)
        self.git("add", "-f", "--", ledger)
        (self.repo / ".gitignore").write_text("", encoding="utf-8")
        self.gate(1, f"Blocked private/ignored path: {ledger!r}")

    def test_force_staged_local_config_fails(self):
        local = "config/.env.local"
        self.fixture(local)
        self.git("add", "-f", "--", local)
        self.gate(1, f"Blocked private/ignored path: {local!r}")

    def test_force_staged_private_directory_case_variant_fails(self):
        path = "Private/copy.txt"
        self.fixture(path)
        self.git("add", "-f", "--", path)
        self.gate(1, f"Blocked private/ignored path: {path!r}")

    def test_link_fails_without_following_target(self):
        (self.repo / "external-link").symlink_to("../nonexistent-synthetic-target")
        self.git("add", "--", "external-link")
        self.gate(2, "Not a resolved regular file: 'external-link'")

    def test_synthetic_token_fails_even_if_unstaged_copy_is_clean(self):
        # Deliberately generated dummy token; never issued by any service.
        dummy = "gh" + "p_" + "q8zV7Cx9pLmK4sN6fD2JrW0hY5aU3eBtG1oX"
        file = self.fixture("public-example.txt", f"token = {dummy}\n")
        self.git("add", "--", file.name)
        file.write_text("clean unstaged copy\n", encoding="utf-8")
        output = self.gate(3, "Blocked: potential secret in candidate public tree.")
        self.assertNotIn(dummy, output)


if __name__ == "__main__":
    unittest.main()
