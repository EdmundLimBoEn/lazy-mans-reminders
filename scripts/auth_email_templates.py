#!/usr/bin/env python3
"""Render or push the Notepad sign-in email.

  python3 scripts/auth_email_templates.py render [--out FILE]
  python3 scripts/auth_email_templates.py push --project-ref REF           (dry run)
  SUPABASE_ACCESS_TOKEN=... python3 scripts/auth_email_templates.py push --project-ref REF --apply

`push` patches only the sign-in email subjects and bodies (and, with --site-url, the Site URL) through the
Supabase Management API. It never runs `supabase config push`, so dashboard-only
settings (SMTP, redirect allow-list, rate limits) are left alone.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tomllib
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "supabase/config.toml"

SAMPLE = {
    "Token": "482913",
    "ConfirmationURL": "https://example.supabase.co/auth/v1/verify?token=sample&type=magiclink"
    "&redirect_to=https://app.notepads.dev/auth/ios",
    "SiteURL": "https://app.notepads.dev",
    "Email": "you@example.com",
}

# GoTrue template name -> Management API field prefix.
TEMPLATES = {"magic_link": "magic_link", "confirmation": "confirmation"}


def load_templates() -> dict[str, tuple[str, str]]:
    config = tomllib.loads(CONFIG.read_text())
    found = config["auth"]["email"]["template"]
    out = {}
    for name in TEMPLATES:
        entry = found[name]
        body = (ROOT / entry["content_path"]).read_text()
        out[name] = (entry["subject"], body)
    return out


def render(body: str, values: dict[str, str] = SAMPLE) -> str:
    def swap(match: re.Match[str]) -> str:
        return values[match.group(1)]

    return re.sub(r"\{\{\s*\.(\w+)\s*\}\}", swap, body)


def payload(include_site_url: bool = False) -> dict[str, str]:
    result: dict[str, str] = {}
    if include_site_url:
        result["site_url"] = tomllib.loads(CONFIG.read_text())["auth"]["site_url"]
    for name, (subject, body) in load_templates().items():
        result[f"mailer_subjects_{TEMPLATES[name]}"] = subject
        result[f"mailer_templates_{TEMPLATES[name]}_content"] = body
    return result


def push(project_ref: str, apply: bool, include_site_url: bool) -> int:
    data = payload(include_site_url)
    print("Would patch:", ", ".join(sorted(data)))
    if not apply:
        print("Dry run. Add --apply (and SUPABASE_ACCESS_TOKEN) to send it.")
        return 0
    token = os.environ.get("SUPABASE_ACCESS_TOKEN")
    if not token:
        print("SUPABASE_ACCESS_TOKEN is not set.", file=sys.stderr)
        return 2
    request = urllib.request.Request(
        f"https://api.supabase.com/v1/projects/{project_ref}/config/auth",
        data=json.dumps(data).encode(),
        method="PATCH",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        print("Supabase answered", response.status)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    render_cmd = sub.add_parser("render")
    render_cmd.add_argument("--out")
    push_cmd = sub.add_parser("push")
    push_cmd.add_argument("--project-ref", required=True)
    push_cmd.add_argument("--apply", action="store_true")
    push_cmd.add_argument(
        "--site-url", action="store_true", help="also set the Auth Site URL from config.toml"
    )
    args = parser.parse_args()
    if args.command == "render":
        html = render(load_templates()["magic_link"][1])
        if args.out:
            Path(args.out).write_text(html)
        else:
            print(html)
        return 0
    return push(args.project_ref, args.apply, args.site_url)


if __name__ == "__main__":
    raise SystemExit(main())
