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
GIT_TIMEOUT = 10


def git_run(
    repo: str,
    *args: str,
    input_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes] | None:
    try:
        return subprocess.run(
            ["git", "-C", repo, *args],
            input=input_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def git_out(repo: str, *args: str) -> str:
    r = git_run(repo, *args)
    return r.stdout.decode("utf-8", "replace").strip() if (r and r.returncode == 0) else ""


def git_ignored(repo: str, rel_paths: list[str]) -> set[str]:
    """Return the subset of repo-relative paths reported as ignored by git."""
    if not repo or not rel_paths:
        return set()
    payload = b"\0".join(p.encode("utf-8", "surrogateescape") for p in rel_paths) + b"\0"
    r = git_run(repo, "check-ignore", "--stdin", "-z", input_bytes=payload)
    if not r or r.returncode not in (0, 1) or not r.stdout:
        return set()
    return {p.decode("utf-8", "surrogateescape") for p in r.stdout.split(b"\0") if p}


def get_remote_refs(git_repo: str, cache: dict[str, list[str]]) -> list[str]:
    refs = cache.get(git_repo)
    if refs is None:
        out = git_out(git_repo, "for-each-ref", "--format=%(refname)", "refs/remotes/")
        refs = [line for line in out.splitlines() if line]
        cache[git_repo] = refs
    return refs


def matches_remote_blob(
    git_repo: str,
    rel_git: str,
    content: bytes,
    refs_cache: dict[str, list[str]],
) -> bool:
    """True if content matches the blob at rel_git on any remote-tracking ref."""
    if "\n" in rel_git:
        return False
    refs = get_remote_refs(git_repo, refs_cache)
    if not refs:
        return False
    r_hash = git_run(git_repo, "hash-object", "--no-filters", "--stdin", input_bytes=content)
    if not r_hash or r_hash.returncode != 0:
        return False
    blob_oid = r_hash.stdout.decode("utf-8", "replace").strip()
    if not blob_oid:
        return False
    batch_in = "".join(f"{ref}:{rel_git}\n" for ref in refs).encode("utf-8")
    r_check = git_run(
        git_repo,
        "cat-file",
        "--batch-check=%(objecttype) %(objectname)",
        input_bytes=batch_in,
    )
    if not r_check or r_check.returncode != 0:
        return False
    target = f"blob {blob_oid}"
    return any(line == target for line in r_check.stdout.decode("utf-8", "replace").splitlines())


def worktree_creation_commit(wt_path: str) -> str:
    """Oldest reflog commit of wt_path's branch (or HEAD when detached) for a linked worktree."""
    if not os.path.isfile(os.path.join(wt_path, ".git")):
        return ""
    sym = git_out(wt_path, "symbolic-ref", "-q", "HEAD")
    ref = sym if sym.startswith("refs/heads/") else "HEAD"
    out = git_out(wt_path, "reflog", "show", "--format=%H %gs", ref)
    if not out:
        return ""
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if not lines:
        return ""
    sha = lines[-1].split()[0]
    return git_out(wt_path, "rev-parse", "--verify", "-q", f"{sha}^{{commit}}")


def read_log_text(log_path: str) -> str:
    try:
        with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().replace("\\/", "/")
    except OSError:
        return ""


def log_names_worktree(log_text: str, wt_path: str, cwd_real: str) -> bool:
    """True if log_text mentions wt_path (cwd-relative or realpath) at path boundaries."""
    if not log_text:
        return False
    wt_real = os.path.realpath(wt_path)
    rel = os.path.relpath(wt_real, cwd_real).replace(os.sep, "/")
    for cand in (rel, wt_real):
        if cand and cand != ".":
            if re.search(r"(?<![A-Za-z0-9._-])" + re.escape(cand) + r"(?![A-Za-z0-9._-])", log_text):
                return True
    return False


def nested_scope(wt_path: str, parent_git: str, start_head: str) -> tuple[str, str, str]:
    creation = worktree_creation_commit(wt_path)
    if creation:
        return (wt_path, wt_path, creation)
    wt_head = git_out(wt_path, "rev-parse", "--verify", "HEAD")
    if wt_head:
        if parent_git and start_head:
            mb = git_out(parent_git, "merge-base", wt_head, start_head)
            if mb:
                return (wt_path, parent_git, mb)
        return (wt_path, wt_path, wt_head)
    wt_top = git_out(wt_path, "rev-parse", "--show-toplevel")
    if wt_top:
        return (os.path.realpath(wt_top), "", "")
    return ("", "", "")


def main() -> int:
    if len(sys.argv) < 3:
        return 0
    cwd = sys.argv[1]
    stamp_path = sys.argv[2]
    start_head = sys.argv[3] if len(sys.argv) > 3 else ""
    log_path = sys.argv[4] if len(sys.argv) > 4 else ""

    cwd_real = os.path.realpath(cwd)
    try:
        stamp_ns = os.stat(stamp_path).st_mtime_ns
    except OSError:
        return 0

    log_text = read_log_text(log_path) if log_path else ""

    git_top = git_out(cwd_real, "rev-parse", "--show-toplevel")
    git_real = os.path.realpath(git_top) if git_top else ""

    root_scope = (git_real, git_real, start_head) if git_real else ("", "", "")
    scopes: dict[str, tuple[str, str, str]] = {cwd_real: root_scope}

    candidates: list[tuple[str, tuple[str, str, str], str]] = []
    paths_by_repo: dict[str, list[str]] = collections.defaultdict(list)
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
            # Pre-existing nested worktrees/repos stay pruned; walk only ones created this row
            # and (when a row stream log is given) named in that row's own log.
            if dg_st.st_mtime_ns < stamp_ns:
                continue
            if log_path and not log_names_worktree(log_text, child, cwd_real):
                continue
            kept.append(d)
            scopes[child] = nested_scope(child, git_real, start_head)
        dirnames[:] = kept

        tree_root = cur_scope[0]
        for fn in sorted(filenames):
            fpath = os.path.join(dirpath, fn)
            try:
                st = os.lstat(fpath)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_mtime_ns < stamp_ns:
                continue
            rel_tree = ""
            if tree_root:
                cand = os.path.relpath(fpath, tree_root).replace(os.sep, "/")
                if cand != ".." and not cand.startswith("../"):
                    rel_tree = cand
                    paths_by_repo[tree_root].append(rel_tree)
            candidates.append((fpath, cur_scope, rel_tree))

    ignored_by_repo = {
        repo: git_ignored(repo, rel_paths)
        for repo, rel_paths in paths_by_repo.items()
    }

    remote_refs_cache: dict[str, list[str]] = {}
    hits: list[str] = []
    for fpath, (tree_root, git_repo, base_rev), rel_tree in candidates:
        if tree_root and rel_tree and rel_tree in ignored_by_repo.get(tree_root, ()):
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
        rel_git = ""
        if tree_root and git_repo and base_rev and rel_tree:
            rel_git = rel_tree
            r = git_run(git_repo, "show", f"{base_rev}:{rel_git}")
            if r and r.returncode == 0:
                prev_c = collections.Counter(PAT.findall(r.stdout))
        added = [t.decode() for t in TOKENS if now_c[t] > prev_c[t]]
        if added:
            if git_repo and rel_git and matches_remote_blob(git_repo, rel_git, cur, remote_refs_cache):
                continue
            rel_cwd = os.path.relpath(fpath, cwd_real).replace(os.sep, "/")
            hits.append(f"{rel_cwd} added {', '.join(added)}")

    if hits:
        sys.stdout.write("cross-provider: " + "; ".join(hits))
    return 0


if __name__ == "__main__":
    sys.exit(main())
