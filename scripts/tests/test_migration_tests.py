"""Exercise the migration fixture rule against real Git diffs."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "check_migration_tests.py"
MIGRATION = "supabase/migrations/20261207000100_add_title.sql"
FIXTURE = "supabase/tests/reminder_title.sql"
CHANGE = "alter table reminders add column title text;\n"


class MigrationFixtureTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q")
        self.base = self.git("write-tree")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def snapshot(self):
        self.git("add", "-A")
        return self.git("write-tree")

    def check_diff(self):
        return subprocess.run([sys.executable, str(SCRIPT), self.base, self.snapshot()],
                              cwd=self.root, capture_output=True, text=True)

    def assert_missing_fixture(self, result):
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"{MIGRATION}: add or extend a supabase/tests/*.sql test", result.stderr)
        self.assertIn("`-- test-exempt: <reason>` on the migration's first line", result.stderr)

    def test_new_migration_requires_sql_fixture(self):
        self.write(MIGRATION, CHANGE)
        self.assert_missing_fixture(self.check_diff())
        self.write("supabase/tests/README.md", "Notes\n")
        self.assert_missing_fixture(self.check_diff())
        self.write(FIXTURE, "select title from reminders;\n")
        result = self.check_diff()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_modifying_existing_fixture_counts(self):
        self.write(FIXTURE, "select id from reminders;\n")
        self.base = self.snapshot()
        self.write(MIGRATION, CHANGE)
        self.write(FIXTURE, "select id, title from reminders;\n")
        result = self.check_diff()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_first_line_exemption_requires_a_reason(self):
        for contents in ("-- test-exempt:   \nselect 1;\n", "\n-- test-exempt: comment only\n"):
            with self.subTest(contents=contents):
                self.write(MIGRATION, contents)
                self.assert_missing_fixture(self.check_diff())
        self.write(MIGRATION, "-- test-exempt: formatting only\n-- unchanged SQL\n")
        result = self.check_diff()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_fixture_only_passes(self):
        self.write(FIXTURE, "select id from reminders;\n")
        result = self.check_diff()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_unchanged_migration_rename_passes(self):
        self.write(MIGRATION, CHANGE)
        self.base = self.snapshot()
        (self.root / MIGRATION).rename(self.root / MIGRATION.replace("add_title", "reminder_title"))
        result = self.check_diff()
        self.assertEqual(result.returncode, 0, result.stderr)
