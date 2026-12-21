#!/usr/bin/env python3
"""run-tree.py — run a work round in a run-level git worktree when projectDir is a shared dirty tree.

  run-tree.py prepare ARGS RUN   prints TREE<TAB>ARGS' (ARGS' a temp copy of ARGS pointed at the tree), or
                                 nothing when the round runs in projectDir as before
  run-tree.py land ARGS RUN [RESULT]
                                 work-result.sh, on an adjudicated PASS: the tree's diff is applied to
                                 projectDir and the tree removed. Exit 1 when it does not apply: the tree is
                                 kept, and RESULT becomes a FAIL with a plan-routed `isolation:land` finding.
                                 A FAIL never lands: the next round continues in the tree.

Why: the run baseline excludes edits made before dispatch from the scope leg, but not edits another
session makes during the round, and nothing stops the project's own test suite reading either. The
round is isolated when args.isolate is true, or (args.isolate not false) when projectDir's repo is a
known shared tree (WORK_SHARED_TREES, colon-separated; default ~/dotfiles) or git status shows a changed
path that is the run's by no rule below. One tree per run, at RUN/tree, detached at HEAD; nothing is
merged between tasks. See docs/DESIGN-run-tree.md.

Copied into the tree from projectDir's working copy: changed paths under a task's writablePaths or
scaffoldPaths, the red suite (redSuiteHashes), task `inputs`, and the plan. Those are committed on
the tree's detached HEAD, which is the run baseline the scope leg diffs against. Top-level ignored
entries (dependency dirs, .planning) are linked in, never copied; .work and the run dir never.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SHA = re.compile(r"[0-9a-f]{40,64}")
BOOKKEEPING = (".work/", ".planning/")


def git(cwd, *a, check=True, env=None):
    p = subprocess.run(["git", "-C", cwd, *a], capture_output=True, text=True, env=env)
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(a)}: {p.stderr.strip()}")
    return p


def toplevel(d):
    p = git(d, "rev-parse", "--show-toplevel", check=False)
    return os.path.realpath(p.stdout.strip()) if p.returncode == 0 and p.stdout.strip() else None


def changed(top):
    """Paths (relative to top) git status reports changed, untracked included; rename sources too."""
    out = git(top, "status", "--porcelain=v1", "-z", "--untracked-files=all").stdout.split("\0")
    paths, i = [], 0
    while i < len(out):
        e = out[i]
        i += 1
        if len(e) < 4:
            continue
        paths.append(e[3:])
        if e[0] in "RC" and i < len(out):
            paths.append(out[i])
            i += 1
    return paths


def stray(args, abs_paths):
    """work-dispatch.sh --stray, the scope leg's containment, over a temp plan holding ARGS."""
    if not abs_paths:
        return []
    fd, plan = tempfile.mkstemp(prefix="run-tree-plan.", suffix=".md")
    try:
        with os.fdopen(fd, "w") as fh:
            fh.write("<!-- work:dispatch\n" + json.dumps({"args": args}) + "\n-->\n")
        p = subprocess.run(["bash", os.path.join(HERE, "work-dispatch.sh"), "--stray", plan],
                           input="\0".join(abs_paths), capture_output=True, text=True)
    finally:
        os.unlink(plan)
    if p.returncode != 0:   # undecidable: treat every path as the run's own, so it is not isolated for it
        return []
    return [line for line in p.stdout.splitlines() if line]


def own_extras(args, proj):
    """Changed paths that are the run's own though no task writes them: red suite, inputs, plan."""
    keep = set()
    for k in (args.get("redSuiteHashes") or {}):
        keep.add(os.path.normpath(os.path.join(proj, k)))
    for t in args.get("tasks") or []:
        for i in (t.get("inputs") or []) if isinstance(t, dict) else []:
            if isinstance(i, str):
                keep.add(os.path.normpath(os.path.join(proj, i)))
    if isinstance(args.get("planPath"), str):
        keep.add(os.path.normpath(os.path.join(proj, args["planPath"])))
    return keep


def shared(top):
    env = os.environ.get("WORK_SHARED_TREES")
    trees = env.split(":") if env is not None else [os.path.expanduser("~/dotfiles")]
    return any(t and os.path.realpath(t) == top for t in trees)


def link_ignored(top, tree, run):
    """Top-level ignored entries are linked in, so dependency dirs and the workflow cursor resolve.
    A directory becomes a real directory of per-child links, which a `dir/` ignore pattern still matches."""
    out = git(top, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z").stdout
    run = os.path.realpath(run)
    for e in sorted({p.rstrip("/").split("/")[0] for p in out.split("\0") if p}):
        src = os.path.join(top, e)
        if e in (".work", ".git") or run == src or run.startswith(src + os.sep) or os.path.lexists(os.path.join(tree, e)):
            continue
        dst = os.path.join(tree, e)
        if os.path.isdir(src) and not os.path.islink(src):
            os.mkdir(dst)
            for c in os.listdir(src):
                if not (os.path.realpath(os.path.join(src, c)) == run or run.startswith(os.path.realpath(os.path.join(src, c)) + os.sep)):
                    os.symlink(os.path.join(src, c), os.path.join(dst, c))
        else:
            os.symlink(src, dst)
        if git(tree, "check-ignore", "-q", e, check=False).returncode != 0:
            shutil.rmtree(dst) if os.path.isdir(dst) and not os.path.islink(dst) else os.unlink(dst)


def rewrite(v, proj, tree_proj):
    """Every projectDir path in a string value points into the tree where the tree has it, or where it
    is a new file the tree can hold; a path only projectDir has (an ignored plan, the run dir) stays."""
    if isinstance(v, dict):
        return {k: rewrite(x, proj, tree_proj) for k, x in v.items()}
    if isinstance(v, list):
        return [rewrite(x, proj, tree_proj) for x in v]
    if not isinstance(v, str):
        return v
    pat = re.compile("(" + "|".join(sorted({re.escape(proj)}, key=len, reverse=True)) + r")((?:/[^\s'\"`;|&<>()]*)?)(?![\w.\-])")

    def sub(m):
        rest = m.group(2)
        orig, mapped = m.group(1) + rest, tree_proj + rest
        if os.path.lexists(mapped) or (not os.path.lexists(orig) and os.path.isdir(os.path.dirname(mapped))):
            return mapped
        return m.group(0)
    return pat.sub(sub, v)


def snapshot(d):
    return subprocess.run(["bash", os.path.join(HERE, "tree-snapshot.sh"), d], capture_output=True, text=True).stdout.strip()


def prepare(args_path, run):
    a = json.load(open(args_path))
    if a.get("readOnly") or a.get("isolate") is False or not isinstance(a.get("projectDir"), str):
        return 0
    proj = os.path.realpath(a["projectDir"])
    top = toplevel(proj)
    if not top:
        return 0
    tree = os.path.join(os.path.realpath(run), "tree")
    tree_proj = os.path.normpath(os.path.join(tree, os.path.relpath(proj, top)))
    fresh = not os.path.exists(os.path.join(tree, ".git"))
    if fresh:
        dirty = [os.path.join(top, p) for p in changed(top)]
        dirty = [p for p in dirty if not any(os.path.relpath(p, top).startswith(b) for b in BOOKKEEPING)
                 and not (p == os.path.realpath(run) or p.startswith(os.path.realpath(run) + os.sep))]
        extras = own_extras(a, proj)
        foreign = [p for p in stray(a, [p for p in dirty if p.startswith(proj + os.sep)]) if os.path.normpath(p) not in extras]
        foreign += [p for p in dirty if not p.startswith(proj + os.sep)]
        if not (a.get("isolate") is True or shared(top) or foreign):
            return 0
        why = "args.isolate" if a.get("isolate") is True else "shared tree" if shared(top) else \
            f"{len(foreign)} changed path(s) no task covers, e.g. {os.path.relpath(foreign[0], top)}"
        git(top, "worktree", "add", "--detach", "--quiet", tree, "HEAD")
        foreign_set = set(foreign)
        mine = [p for p in dirty if p not in foreign_set]
        for p in mine:
            dst = os.path.join(tree, os.path.relpath(p, top))
            if os.path.lexists(p):
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                if os.path.lexists(dst) and not os.path.isdir(dst):
                    os.unlink(dst)
                shutil.copy2(p, dst, follow_symlinks=False)
            elif os.path.lexists(dst):
                os.unlink(dst)
        if mine:
            git(tree, "add", "-A", "--", *[os.path.relpath(p, top) for p in mine])
        git(tree, "-c", "user.name=work", "-c", "user.email=work@localhost", "commit", "--quiet", "--no-verify",
            "--allow-empty", "-m", "work: run baseline (projectDir's changes this run owns)")
        link_ignored(top, tree, run)
        print(f"run-tree: isolated ({why}) in {tree}; copied {len(mine)} changed path(s) the run owns", file=sys.stderr)
    b = rewrite(a, proj, tree_proj)
    b["projectDir"] = tree_proj
    b["isolatedFrom"] = proj
    b["runBaseline"] = git(tree, "rev-parse", "HEAD^{tree}").stdout.strip()
    if "roundBaseline" in a:
        s = snapshot(tree)
        b["roundBaseline"] = s if SHA.fullmatch(s) else b.pop("roundBaseline")
    if fresh:
        b.pop("priorRoundEnd", None)   # it was recorded in projectDir, not in this tree
    fd, out = tempfile.mkstemp(prefix="work-round-args.", suffix=".json")
    with os.fdopen(fd, "w") as fh:
        json.dump(b, fh, indent=2, ensure_ascii=False)
    print(f"{tree_proj}\t{out}")
    return 0


def fail_result(args_path, result_path, tree, top, err):
    """A PASS that cannot land is a FAIL only the plan can close: result.json says so, with a plan-routed
    finding, and args.json's provenance is re-stamped so the amended result is still adjudicated as trusted."""
    import hashlib
    r = json.load(open(result_path))
    item = {"ownerTask": "plan", "failure": "isolation:land",
            "cause": f"The round passed in the run tree {tree}, but its diff did not apply to {top}: {err}",
            "fix": f"Another session changed the same path in projectDir. Land `git -C {tree} diff HEAD` by hand, "
                   "or take the other edit into account and re-dispatch."}
    r.update(verdict="FAIL", overallPass=False)
    for k in ("planFindings", "routes"):
        r[k] = [*(r.get(k) or []), item]
    if isinstance(r.get("scoreTable"), dict):
        r["scoreTable"]["planFindings"] = len(r["planFindings"])
        r["scoreTable"]["routes"] = len(r["routes"])
    text = json.dumps(r, indent=2) + "\n"
    with open(result_path + ".tmp", "w") as fh:
        fh.write(text)
    a = json.load(open(args_path))
    if isinstance(a.get("resultProvenance"), dict):
        a["resultProvenance"]["outSha256"] = hashlib.sha256(text.encode()).hexdigest()
        with open(args_path + ".tmp", "w") as fh:
            json.dump(a, fh, indent=2)
            fh.write("\n")
        os.replace(args_path + ".tmp", args_path)
    os.replace(result_path + ".tmp", result_path)


def land(args_path, run, result_path=None):
    """Apply the tree's diff (against its run-baseline commit) to projectDir's working tree, then remove it."""
    tree = os.path.join(os.path.realpath(run), "tree")
    if not os.path.exists(os.path.join(tree, ".git")):
        return 0
    top = toplevel(os.path.realpath(json.load(open(args_path))["projectDir"]))
    try:
        git(tree, "add", "-A")
        patch = git(tree, "diff", "--cached", "--binary", "HEAD").stdout
        if patch.strip():
            p = subprocess.run(["git", "-C", top, "apply", "--binary", "--whitespace=nowarn", "-"], input=patch,
                               capture_output=True, text=True)
            if p.returncode != 0:
                raise RuntimeError(p.stderr.strip() or f"git apply exited {p.returncode}")
        git(top, "worktree", "remove", "--force", tree)
    except RuntimeError as e:
        print(f"run-tree: the round passed in {tree} but its diff did not land in {top}: {e}\n"
              f"  The tree is kept; land it by hand (git -C {tree} diff HEAD).", file=sys.stderr)
        if result_path:
            fail_result(args_path, result_path, tree, top, e)
        return 1
    print(f"run-tree: landed the round's diff in {top} and removed {tree}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "prepare":
        sys.exit(prepare(sys.argv[2], sys.argv[3]))
    if len(sys.argv) in (4, 5) and sys.argv[1] == "land":
        sys.exit(land(*sys.argv[2:]))
    print(__doc__.split("\n\n")[1], file=sys.stderr)
    sys.exit(2)
