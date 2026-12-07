"""Check listed action versions. For SHA pins, read the inline version comment."""
import argparse
from pathlib import Path
import re
import sys

import yaml

ROOT = Path(__file__).resolve().parents[1]
MINIMUM = {
    "actions/cache": "v5",
    "actions/checkout": "v5",
    "actions/download-artifact": "v7",
    "actions/setup-go": "v6",
    "actions/setup-node": "v5",
    "actions/setup-python": "v6",
    "actions/upload-artifact": "v6",
    "apple-actions/import-codesign-certs": "v6",
    "denoland/setup-deno": "v2.0.4",
    "maxim-lobanov/setup-xcode": "v1.7.0",
    "rudrankriyam/setup-asc": "v1.0.2",
    "softprops/action-gh-release": "v3",
}


def version(ref):
    match = re.fullmatch(r"v(\d+)(?:\.(\d+))?(?:\.(\d+))?", ref)
    if match:
        return tuple(int(part or 0) for part in match.groups())
    return ()


def field(node, name):
    if isinstance(node, yaml.MappingNode):
        return next((value for key, value in node.value if key.value == name), None)
    return None


def check_workflow(path):
    source = path.read_text(encoding="utf-8")
    lines = source.splitlines()
    jobs = field(yaml.compose(source, Loader=yaml.SafeLoader), "jobs")
    if not isinstance(jobs, yaml.MappingNode):
        return
    for _, job in jobs.value:
        steps = field(job, "steps")
        if not isinstance(steps, yaml.SequenceNode):
            continue
        for step in steps.value:
            uses = field(step, "uses")
            if not isinstance(uses, yaml.ScalarNode):
                continue
            repo, _, ref = uses.value.partition("@")
            action = "/".join(repo.lower().split("/")[:2])
            minimum = MINIMUM.get(action)
            if not minimum:
                continue
            replacement = f"{repo}@{minimum}"
            mark = uses.end_mark
            if re.fullmatch(r"[0-9a-fA-F]{40}", ref):
                tail = lines[mark.line][mark.column:] if mark.line < len(lines) else ""
                comment = re.match(r"\s*#\s*(v[\d.]+)(?:\s|$)", tail)
                upgrade = f"pin {replacement} or newer by full SHA and add its version comment"
                ref = comment[1] if comment else ""
            else:
                upgrade = f"use {replacement} or newer"
            if version(ref) < version(minimum):
                yield (f"{path}:{uses.start_mark.line + 1}: {uses.value} does not meet the "
                       f"Node 24 version floor; {upgrade}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", nargs="?", type=Path, default=ROOT / ".github/workflows")
    directory = parser.parse_args().directory
    paths = sorted([*directory.glob("*.yml"), *directory.glob("*.yaml")])
    if not paths:
        print(f"No workflows found in {directory}. Pass the workflow directory.", file=sys.stderr)
        return 1
    errors = [error for path in paths for error in check_workflow(path)]
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Checked {len(paths)} workflows against known Node 24 action versions.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
