from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
P04 = ROOT / "deploy/p04"
RIG = P04 / "rig"
STAFF = {
    "support": ("roles/maya-brooks.md", "skills/support.md"),
    "billing": ("roles/finch.md", "skills/billing.md"),
    "finance": ("roles/imani-reed.md", "skills/finance.md"),
}
CUSTOMERS = ("customers/northbank-studio.md", "customers/cinder-works.md")
SHARED = ("staff/culture.md", "skills/continuity.md")
# OpenRig v0.8.0 folds startup text into a first input of at most 100 KiB, alongside its own identity text.
FIRST_INPUT_BUDGET = 100 * 1024


def members(text):
    """Each member's id and its startup files, read from the plain YAML layout used in rig.yaml."""
    found = {}
    for block in re.split(r"\n      - id: ", text)[1:]:
        seat = block.split("\n", 1)[0].strip()
        files = []
        for entry in re.split(r"\n            - path: ", block)[1:]:
            lines = entry.split("\n")
            fields = {}
            for line in lines[1:]:
                field = re.match(r"\s{14}(\w+): (.+)", line)
                if field:
                    fields[field.group(1)] = field.group(2)
            files.append({"path": lines[0].strip(), **fields})
        found[seat] = files
    return found


def material():
    return sorted([*RIG.glob("**/*.md"), *(P04 / "customers").glob("*.md")])


class RoleMaterialTest(unittest.TestCase):
    def setUp(self):
        self.rig = (RIG / "rig.yaml").read_text(encoding="utf-8")
        self.members = members(self.rig)

    def test_staff_seats_are_hermes_with_their_own_role_first(self):
        self.assertEqual(set(self.members), set(STAFF))
        self.assertEqual(self.rig.count("runtime: hermes"), 3)
        for seat, (role, skill) in STAFF.items():
            files = self.members[seat]
            self.assertEqual([f["path"] for f in files], [role, SHARED[0], skill, SHARED[1]], seat)
            self.assertEqual([f.get("orientation") for f in files], ["role", None, None, None], seat)
            for f in files:
                self.assertEqual(f.get("delivery_hint"), "send_text", (seat, f))
                self.assertEqual(f.get("required"), "true", (seat, f))

    def test_every_startup_file_exists_inside_the_rig_and_fits_the_first_input(self):
        for seat, files in self.members.items():
            size = 0
            for f in files:
                path = f["path"]
                self.assertFalse(path.startswith("/") or ".." in Path(path).parts, path)
                file = RIG / path
                self.assertTrue(file.is_file(), path)
                self.assertTrue(file.read_text(encoding="utf-8").strip(), path)
                size += file.stat().st_size
            self.assertLess(size, FIRST_INPUT_BUDGET // 4, seat)

    def test_customers_are_outside_the_staff_rig(self):
        for name in ("northbank", "cinder", "customers/"):
            self.assertNotIn(name, self.rig.lower())
        for path in CUSTOMERS:
            text = (P04 / path).read_text(encoding="utf-8")
            self.assertNotIn("rig queue", text)
            self.assertNotIn("@copperline", text)
            self.assertIn("Support tickets", text)

    def test_material_does_not_script_decisions_or_leak(self):
        scripted = re.compile(
            r"true duplicate|exactly one invoice|later-issued|duplicate of|correct outcome|expected (verdict|outcome)"
            r"|must (hold|release|approve|reject)|you will find|the answer is", re.I)
        record_ids = re.compile(r"\bACC-PINV-|\bP0\d-SYN-|\bINV-\d|\bticket[- ]\d", re.I)
        private = re.compile(r"zoltra|/Users/|/home/|/run/ares|\bapi[_-]?key\b|password|token=", re.I)
        files = material()
        self.assertEqual(len(files), 10)
        for file in files:
            text = file.read_text(encoding="utf-8")
            self.assertIsNone(scripted.search(text), file)
            self.assertIsNone(record_ids.search(text), file)
            self.assertIsNone(private.search(text), file)

    def test_each_person_or_worker_is_declared_as_such(self):
        self.assertIn("fictional", (RIG / SHARED[0]).read_text(encoding="utf-8"))
        self.assertIn("declared AI worker", (RIG / "roles/finch.md").read_text(encoding="utf-8"))
        self.assertIn("supervises", (RIG / "roles/finch.md").read_text(encoding="utf-8"))
        for path in CUSTOMERS:
            self.assertIn("fictional", (P04 / path).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
