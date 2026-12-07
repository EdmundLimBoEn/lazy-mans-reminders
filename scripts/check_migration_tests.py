"""Require a SQL fixture for new Supabase migrations in a pull request."""
import argparse
import subprocess
import sys


EXEMPT_PREFIX = "-- test-exempt: "


def changed_files(base, head, status, pathspec):
    result = subprocess.check_output(
        ["git", "diff", "--name-only", "-z", "--find-renames=100%",
         f"--diff-filter={status}", base, head, "--", pathspec], text=True)
    return result.rstrip("\0").split("\0") if result else []


def is_exempt(head, path):
    contents = subprocess.check_output(["git", "show", f"{head}:{path}"],
                                       text=True, encoding="utf-8", errors="replace")
    first_line = contents.partition("\n")[0]
    return first_line.startswith(EXEMPT_PREFIX) and bool(first_line[len(EXEMPT_PREFIX):].strip())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", help="PR base revision")
    parser.add_argument("head", nargs="?", default="HEAD", help="PR merge revision (default: HEAD)")
    args = parser.parse_args()

    migrations = changed_files(args.base, args.head, "A", "supabase/migrations/")
    if not migrations:
        print("No new Supabase migrations.")
        return 0

    if changed_files(args.base, args.head, "AM", ":(glob)supabase/tests/**/*.sql"):
        print("New Supabase migrations have a SQL fixture change in this PR.")
        return 0

    missing = [path for path in migrations if not is_exempt(args.head, path)]
    for path in missing:
        print(f"{path}: add or extend a supabase/tests/*.sql test that exercises this migration; "
              "or, only for pure no-behaviour changes, put `-- test-exempt: <reason>` "
              "on the migration's first line.", file=sys.stderr)
    if missing:
        return 1

    print("All new Supabase migrations have first-line test exemptions.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
