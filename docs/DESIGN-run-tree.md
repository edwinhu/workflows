# Run tree: one worktree per work run in a shared dirty project

Design record, 2026-12-20. Code: `skills/work/scripts/run-tree.py`, called from `work-round.sh` (prepare)
and `work-result.sh` (adjudicate, land). Test: `tests/work-dispatch-isolation.test.ts`.

## The problem

A work round ran its agents, its tests and its scope leg in `projectDir`, which other sessions edit at
the same time (`~/dotfiles`, this repo's main checkout). The run baseline (`args.runBaseline`) keeps
edits made *before* dispatch out of the scope leg. It does nothing for an edit another session makes
*during* the round, and nothing stops the project's test suite from reading either. Three rounds in
one week passed every task and then failed the mechanical leg on a file no task touched: a mid-round
config edit, a mid-round commit of another tool's files, and a pre-dirty agent file a test compared
to HEAD.

## The design

When a round's `projectDir` is shared and dirty, the round runs in `.work/<run-id>/tree`, a detached
worktree at HEAD (`<run-dir>/tree` when `--run-dir` is given). One tree per run, so nothing is merged
between tasks. This is not the per-task worktrees that the `work` skill's red flags rule out.

- **When.** `args.isolate: true` forces it and `false` forbids it. Otherwise a round is isolated when
  the repo is listed in `WORK_SHARED_TREES` (colon-separated; default `~/dotfiles`), or when
  `git status` shows a changed path that no task covers. Coverage is `work-dispatch.sh --stray`, the
  same test the scope leg uses. A readOnly run is never isolated.
- **What goes in.** HEAD, plus the changed paths the run owns: those under a task's `writablePaths`
  or `scaffoldPaths`, the red suite (`redSuiteHashes`), task `inputs`, and the plan. These are
  committed on the tree's detached HEAD, and that commit's tree is the round's `runBaseline`.
  Top-level ignored entries (dependency directories, `.planning/`) are linked, never copied.
  A directory is rebuilt as a real directory of per-child links, so a `dir/` ignore pattern still
  matches it. Nested ignored directories are not linked.
- **How the round sees it.** `run-tree.py prepare` writes a temp copy of `args.json`. That copy has
  `projectDir` set to the tree, every projectDir path in a string value pointed into the tree where
  the tree holds it, `isolatedFrom` set to the original, and the tree's own baselines. `args.json`
  itself is unchanged. `work-checks.sh` exports `WORK_ISOLATED_FROM`, so `scope-check.sh` judges tree
  paths against the plan's own `writablePaths` root.
- **Landing.** `work-result.sh` adjudicates in the tree while it exists. On an adjudicated PASS it
  applies the tree's diff to `projectDir` with `git apply` and removes the tree. If the diff does
  not apply, the verdict is FAIL and the tree is kept. A FAIL round never lands, and the next round
  continues in the same tree.

## State

There is one new run-scoped artifact, `.work/<run-id>/tree`. It lives only while the run is
unfinished or failed. The temp args copy is session-scoped (`$TMPDIR`) and deleted on exit.
Whether a round is isolated is derived from whether the tree exists, so no file records it.

## Limits

- A test that reads an ignored path writes through the link into the shared original.
- A run that ends FAIL leaves its edits in the tree, not in `projectDir`. They are reviewed there.
- When `git apply` refuses (another session edited the same path), the user lands the diff by hand.
