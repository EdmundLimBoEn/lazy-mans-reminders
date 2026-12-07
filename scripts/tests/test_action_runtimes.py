"""Exercise the action runtime check through its CI command line."""
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check_action_runtimes.py"


class ActionRuntimeTests(unittest.TestCase):
    def check_workflow(self, steps):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "fixture.yaml").write_text(
                "jobs:\n  example:\n    steps:\n" + textwrap.indent(textwrap.dedent(steps), "      "),
                encoding="utf-8",
            )
            return subprocess.run([sys.executable, str(SCRIPT), directory],
                                  capture_output=True, text=True)

    def test_rejects_old_actions_and_names_replacements(self):
        result = self.check_workflow("""\
            - name: Upload build output
              uses: actions/upload-artifact@v5
            - uses: 'softprops/action-gh-release@v2.6.2'
            - {uses: actions/checkout@v4}
        """)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("fixture.yaml:5: actions/upload-artifact@v5", result.stderr)
        self.assertIn("use actions/upload-artifact@v6", result.stderr)
        self.assertIn("use softprops/action-gh-release@v3", result.stderr)
        self.assertIn("use actions/checkout@v5", result.stderr)

    def test_accepts_supported_actions_and_ignores_other_yaml(self):
        result = self.check_workflow("""\
            - uses: actions/setup-python@v6.0.0
            - uses: actions/checkout@v7
            - uses: softprops/action-gh-release@v3
            - uses: other-owner/unknown-action@v1
            - run: |
                echo 'uses: actions/checkout@v4'
        """)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Checked 1 workflows", result.stdout)

    def test_checks_version_comments_on_sha_pins(self):
        sha = "0123456789abcdef0123456789abcdef01234567"
        for comment, code in [(" # v2.0.3", 1), ("", 1), (" # v2.0.5", 0)]:
            with self.subTest(comment=comment):
                result = self.check_workflow(f'- uses: "denoland/setup-deno@{sha}"{comment}\n')
                self.assertEqual(result.returncode, code, result.stderr + result.stdout)
                if code:
                    self.assertIn("pin denoland/setup-deno@v2.0.4", result.stderr)
                    self.assertIn("version comment", result.stderr)
