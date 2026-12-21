"""Check the whole candidate Git index, not unstaged files or ignored local state."""

import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


class BoundaryError(Exception):
    pass


def git(*args, input_bytes=None):
    return subprocess.run(
        ["git", "--no-replace-objects", "-c", "core.ignoreCase=true", *args],
        input=input_bytes,
        stdout=subprocess.PIPE,
        check=True,
    ).stdout


def index_entries():
    entries = {}
    for entry in git("ls-files", "--stage", "-z").rstrip(b"\0").split(b"\0"):
        if not entry:
            continue
        metadata, raw_path = entry.split(b"\t", 1)
        mode, object_id, stage = metadata.split()
        path = raw_path.decode("utf-8")
        if stage != b"0" or mode not in {b"100644", b"100755"}:
            raise BoundaryError(f"Not a resolved regular file: {path!r}")
        if any(part.casefold() in {"", ".", "..", ".git"} for part in path.split("/")) or (
            "\\" in path or not path.isprintable()
        ):
            raise BoundaryError(f"Unsafe public path: {path!r}")
        entries[path] = object_id.decode("ascii")

    # ls-files includes git add -N placeholders, but a commit omits them.
    # Compare with the cached diff from an empty tree without writing any objects.
    empty_tree = git("hash-object", "-t", "tree", "--stdin", input_bytes=b"").strip()
    staged = git(
        "diff", "--cached", "--ita-invisible-in-index", "--name-only", "--no-renames",
        "--no-ext-diff", "--no-textconv", "-z", empty_tree.decode("ascii"), "--",
    )
    staged_paths = {path.decode("utf-8") for path in staged.split(b"\0") if path}
    not_staged = entries.keys() - staged_paths
    if not_staged:
        raise BoundaryError(f"Intent-to-add entry is not staged: {min(not_staged)!r}")
    if staged_paths - entries.keys():
        raise BoundaryError("Git index changed while checking; retry.")

    if not {".gitignore", "config/gitleaks.toml"} <= entries.keys():
        raise BoundaryError("Stage .gitignore and config/gitleaks.toml before checking.")
    return entries


def check():
    if git("rev-parse", "--show-prefix") != b"\n":
        raise BoundaryError("Run at the candidate Git root.")
    entries = index_entries()

    with TemporaryDirectory(prefix="ares-public-tree-") as temp:
        base = Path(temp)
        policy = base / "public.ignore"
        policy.write_bytes(git("cat-file", "blob", entries[".gitignore"]))
        blocked = git("ls-files", "-ci", "-z", f"--exclude-from={policy}")
        if blocked:
            for path in blocked.rstrip(b"\0").split(b"\0"):
                print(f"Blocked private/ignored path: {os.fsdecode(path)!r}", file=sys.stderr)
            return 1

        # Read exact Git blobs: no worktree copies, checkout filters or symlink following.
        snapshot = base / "snapshot"
        snapshot.mkdir()
        for path, object_id in entries.items():
            target = snapshot / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as output:
                subprocess.run(
                    ["git", "--no-replace-objects", "cat-file", "blob", object_id],
                    stdout=output,
                    check=True,
                )
        result = subprocess.run(
            [
                "gitleaks", "dir", "--config", str(snapshot / "config/gitleaks.toml"),
                "--gitleaks-ignore-path", str(base), "--ignore-gitleaks-allow",
                "--redact=100", "--exit-code=3", "--no-banner", str(snapshot),
            ],
            cwd=base,
        )
        if result.returncode == 3:
            print("Blocked: potential secret in candidate public tree.", file=sys.stderr)
            return 3
        if result.returncode:
            raise BoundaryError(f"Gitleaks failed (exit {result.returncode}).")
    print(f"Public tree checked: {len(entries)} staged files.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(check())
    except (BoundaryError, OSError, subprocess.CalledProcessError, ValueError) as error:
        print(f"Public tree check failed: {error}", file=sys.stderr)
        sys.exit(2)
