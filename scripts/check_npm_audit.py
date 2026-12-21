"""Fail on npm dependency advisories at or above the chosen severity."""
import argparse
import json
from pathlib import Path
import shlex
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SEVERITIES = ("info", "low", "moderate", "high", "critical")


def read_audit(project, report):
    status, stderr = 0, ""
    if report is None:
        result = subprocess.run(["npm", "audit", "--json"], cwd=ROOT / project,
                                capture_output=True, text=True, timeout=120)
        raw, status, stderr = result.stdout, result.returncode, result.stderr.strip()
    else:
        raw = report.read_text(encoding="utf-8")

    if not raw.strip():
        raise ValueError(stderr or "npm returned an empty report")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("expected an npm audit report object")
    if "error" in data:
        error = data["error"]
        if isinstance(error, dict):
            error = error.get("summary") or error.get("detail") or error.get("code")
        raise ValueError(error or data.get("message") or stderr or "npm reported an audit error")
    findings = data.get("vulnerabilities")
    if data.get("auditReportVersion") != 2 or not isinstance(findings, dict):
        raise ValueError("expected a version 2 npm report with a vulnerabilities object")
    # npm uses exit 1 for findings as well as errors. Only accept it with findings.
    if status not in (0, 1) or (status == 1 and not findings):
        raise ValueError(stderr or f"npm exited {status} without a usable audit result")
    for package, finding in findings.items():
        if (not isinstance(finding, dict) or finding.get("severity") not in SEVERITIES
                or not isinstance(finding.get("isDirect"), bool)
                or not isinstance(finding.get("via"), list)):
            raise ValueError(f"invalid vulnerability record for {package}")
        fix = finding.get("fixAvailable")
        if isinstance(fix, dict) and not all(isinstance(fix.get(key), str) and fix[key]
                                             for key in ("name", "version")):
            raise ValueError(f"invalid fix target for {package}")
    return findings


def advisory_urls(package, findings):
    pending = [package]
    seen = set()
    urls = set()
    while pending:
        name = pending.pop()
        if name in seen or name not in findings:
            continue
        seen.add(name)
        for via in findings[name]["via"]:
            if isinstance(via, str):
                pending.append(via)
            elif isinstance(via, dict) and isinstance(via.get("url"), str):
                urls.add(via["url"])
    return sorted(urls)


def print_finding(project, package, findings):
    finding = findings[package]
    urls = ", ".join(advisory_urls(package, findings)) or "no URL in npm report"
    print(f"{project}: {package} ({finding['severity']}) | {urls}", file=sys.stderr)

    fix = finding.get("fixAvailable")
    target, version = package, "a patched version"
    if isinstance(fix, dict):
        target, version = fix["name"], fix["version"]
        if fix.get("isSemVerMajor"):
            version = f"{version} (major upgrade)"
    direct = findings.get(target, finding)["isDirect"]
    manifest = project / "package.json"
    if not fix:
        print("  npm did not suggest a fix. Check the advisory for a patched release; "
              "if none exists, remove or replace the dependency that brings it in.",
              file=sys.stderr)
    if direct:
        print(f"  Raise {target} in {manifest} to {version}.", file=sys.stderr)
    else:
        print(f"  Add or update a {target} override in {manifest} to use {version}, "
              "or upgrade the parent dependency.", file=sys.stderr)
    print(f"  Run: cd {shlex.quote(str(project))} && npm install --package-lock-only --ignore-scripts\n"
          f"  Commit {manifest} and {project / 'package-lock.json'} together.", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("projects", nargs="*", type=Path, help="project directories (default: web mcp)")
    parser.add_argument("--min-severity", choices=SEVERITIES, default="high",
                        help="lowest severity to fail on (default: high)")
    parser.add_argument("--report", type=Path, help="read a saved report for one project (default: web)")
    args = parser.parse_args()
    if args.report and len(args.projects) > 1:
        parser.error("--report accepts at most one project directory")
    projects = args.projects or ([Path("web")] if args.report else [Path("web"), Path("mcp")])

    status = 0
    minimum = SEVERITIES.index(args.min_severity)
    for project in projects:
        try:
            findings = read_audit(project, args.report)
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            print(f"{project}: npm audit failed: {error}", file=sys.stderr)
            status = 2
            continue
        blocked = [package for package, finding in findings.items()
                   if SEVERITIES.index(finding["severity"]) >= minimum]
        for package in sorted(blocked):
            print_finding(project, package, findings)
        if blocked:
            status = max(status, 1)
        else:
            print(f"{project}: no npm advisories at {args.min_severity} or above")
    return status


if __name__ == "__main__":
    sys.exit(main())
