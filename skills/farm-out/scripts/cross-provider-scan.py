#!/usr/bin/env python3
"""Flag cross-provider token occurrences added during a gemini/codex row."""
import collections
import os
import re
import stat
import subprocess
import sys

PAT = re.compile(rb"v1/messages|ANTHROPIC_AUTH_TOKEN")
TOKENS = (b"v1/messages", b"ANTHROPIC_AUTH_TOKEN")


def git_out(repo: str, *args: str) -> str:
    r = subprocess.run(
        ["git", "-C", repo, *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    return r.stdout.decode("utf-8", "replace").strip() if r.returncode == 0 else ""


def nested_scope(wt_path: str, parent_git: str, start_head: str) -> tuple[str, str, str]:
    wt_head = git_out(wt_path, "rev-parse", "--verify", "HEAD")
    if wt_head:
        if parent_git and start_head:
            mb = git_out(parent_git, "merge-base", wt_head, start_head)
            if mb:
                return (wt_path, parent_git, mb)
        return (wt_path, wt_path, wt_head)
    return ("", "", "")


def main() -> int:
    if len(sys.argv) < 3:
        return 0
    cwd = sys.argv[1]
    stamp_path = sys.argv[2]
    start_head = sys.argv[3] if len(sys.argv) > 3 else ""

    cwd_real = os.path.realpath(cwd)
    try:
        stamp_ns = os.stat(stamp_path).st_mtime_ns
    except OSError:
        return 0

    git_top = git_out(cwd_real, "rev-parse", "--show-toplevel") if start_head else ""
    git_real = os.path.realpath(git_top) if git_top else ""

    root_scope = (git_real, git_real, start_head) if (git_real and start_head) else ("", "", "")
    scopes: dict[str, tuple[str, str, str]] = {cwd_real: root_scope}

    hits: list[str] = []
    for dirpath, dirnames, filenames in os.walk(cwd_real, topdown=True, followlinks=False):
        cur_scope = scopes.pop(dirpath, root_scope)
        kept: list[str] = []
        for d in sorted(dirnames):
            if d in (".git", "node_modules"):
                continue
            child = os.path.join(dirpath, d)
            dot_git = os.path.join(child, ".git")
            try:
                dg_st = os.lstat(dot_git)
            except OSError:
                kept.append(d)
                scopes[child] = cur_scope
                continue
            # Pre-existing nested worktrees/repos stay pruned; walk only ones created this row.
            if dg_st.st_mtime_ns < stamp_ns:
                continue
            kept.append(d)
            scopes[child] = nested_scope(child, git_real, start_head)
        dirnames[:] = kept

        tree_root, git_repo, base_rev = cur_scope
        for fn in sorted(filenames):
            fpath = os.path.join(dirpath, fn)
            try:
                st = os.lstat(fpath)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_mtime_ns < stamp_ns:
                continue
            try:
                with open(fpath, "rb") as fh:
                    cur = fh.read()
            except OSError:
                continue
            now_c = collections.Counter(PAT.findall(cur))
            if not now_c:
                continue
            prev_c: collections.Counter[bytes] = collections.Counter()
            if tree_root and git_repo and base_rev:
                rel_git = os.path.relpath(fpath, tree_root).replace(os.sep, "/")
                if not rel_git.startswith("../"):
                    r = subprocess.run(
                        ["git", "-C", git_repo, "show", f"{base_rev}:{rel_git}"],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                    )
                    if r.returncode == 0:
                        prev_c = collections.Counter(PAT.findall(r.stdout))
            added = [t.decode() for t in TOKENS if now_c[t] > prev_c[t]]
            if added:
                rel_cwd = os.path.relpath(fpath, cwd_real).replace(os.sep, "/")
                hits.append(f"{rel_cwd} added {', '.join(added)}")

    if hits:
        sys.stdout.write("cross-provider: " + "; ".join(hits))
    return 0


if __name__ == "__main__":
    sys.exit(main())
