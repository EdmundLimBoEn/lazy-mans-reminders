"""Exercise the audit CLI with reports captured from npm 10.9.11."""
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check_npm_audit.py"
FIXTURES = Path(__file__).with_name("fixtures")


def audit(report, project="web", *options):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--report",
         str(FIXTURES / f"npm-audit-{report}.json"), *options, project],
        cwd=ROOT, capture_output=True, text=True,
    )


class NpmAuditGateTests(unittest.TestCase):
    def test_dev_reports_reject_critical_and_high_findings(self):
        for project in ("web", "mcp"):
            with self.subTest(project=project):
                result = audit(f"dev-{project}", project)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f"{project}: vite (critical)", result.stderr)
                self.assertIn("https://github.com/advisories/GHSA-p4f5-76q4-ffq7",
                              result.stderr)
                for package in ("miniflare", "wrangler", "ws"):
                    self.assertIn(f"{project}: {package} (high) | "
                                  "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
                                  result.stderr)
                if project == "web":
                    self.assertIn("web: minimatch (high)", result.stderr)
                self.assertNotIn("semver (moderate)", result.stderr)
                self.assertIn(f"Raise vite in {project}/package.json", result.stderr)
                self.assertIn(f"Add or update a ws override in {project}/package.json",
                              result.stderr)
                self.assertIn(f"cd {project} && npm install --package-lock-only --ignore-scripts",
                              result.stderr)
                self.assertIn(f"Commit {project}/package.json and {project}/package-lock.json",
                              result.stderr)

    def test_clean_report_passes(self):
        result = audit("clean")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_moderate_report_fails_only_at_moderate_threshold(self):
        result = audit("moderate", "mcp")
        self.assertEqual(result.returncode, 0, result.stderr)
        result = audit("moderate", "mcp", "--min-severity", "moderate")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("mcp: semver (moderate)", result.stderr)

    def test_npm_error_report_is_distinct_from_advisory_failure(self):
        result = audit("error")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("web: npm audit failed:", result.stderr)
        self.assertIn("ECONNREFUSED", result.stderr)
