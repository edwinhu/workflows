# The engine — how a round runs, and what the dispatcher does around it

`SKILL.md` keeps what the main session acts on; this file explains the machinery behind it.

## The round pipeline

```
work-round.sh (agents only where judgement is needed; every exit code is a script):
dispatch: red-before + red-suite hashes (work-dispatch.sh, no agent)
  ─► workflow.js AGENTS: IMPLEMENT waves ─► [VERIFY (no-acceptanceCmd tasks) ∥ RULE ∥ SCORED ∥ ATTEMPTS]
  ─► work-checks.sh: red-after ∥ acceptanceCmds ∥ mechanicalChecks ∥ red-suite re-hash
  ─► work-stage.mjs digest ─► ONE lens = one farm.sh --tasks row, kind review ─► workflow.js gate
                                 RED: diagnose and route; GREEN: open-ended pass
FAIL selectors: tasksThatFlagged + mechanicalThatFailed + rulesThatFailed + lensesThatFlagged + planFindings
```

No agent runs a command. The red probes, every `acceptanceCmd` (which replaces that task's verifier)
and every mechanical check are exit codes recorded by scripts; a red-suite file whose hash moved
between dispatch and the checks is a CRITICAL owned by the task whose `writablePaths` reach it, else
`plan`. The lens reads a digest — failures first with command, exit, tail and owner; green checks
marked settled and never re-run; a per-task `git diff --stat`; out-of-scope paths pre-flagged — and
runs as ONE `farm.sh --tasks` row of kind review on the routed provider and `lens.model`. RED means a
task flagged or a check failed: the lens diagnoses each failure into `routes`, naming its
owner task or `"plan"`. GREEN means those checks passed: the lens makes one open-ended pass. Both
modes rule on carried findings. Scored results are advisory; they do not choose the mode or decide
the gate. There is no refuter leg.

## The gate has a test suite

**The gate has a test suite; run it after touching `workflow.js`** — `node --check` proves only that
the file parses. `scripts/workflow-harness.mjs` executes the script for real against stubbed hooks,
and `scripts/workflow.test.ts` asserts the invariants that decide PASS/FAIL: fail-closed on every
dead agent, the three `redCommand` verdicts, `overallPass === false` implying a non-empty selector,
the `readOnly` n/a dimensions. `scripts/plan-review.test.ts` guards the computed plan-review rules
and the absence of the judged layer. Add both to `mechanicalChecks` on a run that edits the spine:

```bash
${CLAUDE_PLUGIN_ROOT}/scripts/test.sh ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/   # absolute path:
# a bare relative path is read as a NAME FILTER and exits 1 having matched nothing
```

`${CLAUDE_PLUGIN_ROOT}/scripts/test.sh` runs test files in parallel with a per-run TMPDIR; with no argument it runs the
whole suite (~1 min).

## The plan file, the archive and `plansDirectory`

`plansDirectory` decides where that plan lives, and `work` **honours whatever it is set to** —
`"./.claude/plans"` and `"./.planning"` (what the domain workflows use) are
equally valid. The value is resolved relative to the project root, so the plan is project-local and
`work` hashes it in place — no copy. Unset at every tier, the default is `.claude/plans`. `run-id` is
a short date-slug like `0806-fix-auth`. Both `.work/` and the plans directory want to be
gitignored — add them before the
first run if the repo would otherwise track them. Clean up `.work/<run-id>/` when the run
completes, unless the user wants provenance kept; leave the plan file alone either way, it's plan
mode's. **The plan file is not durable and `work` does not own it** — plan mode memoizes one slug per
session, so re-entering plan mode overwrites the plan in place, and the directory is gitignored. So
dispatch archives the bytes it hashed to `.work/<run-id>/plan-<hash12>.md` (content-addressed: an
amended round adds one, never overwrites). That archive is the only copy of what a run was approved
with — if the plan matters beyond the run, `git add -f` it before cleaning the run dir. There is no `goal.md`: the plan holds the success criteria, and the goal is a
session-level condition (Phase 3), not a file.

**Ensure `plansDirectory` is set.** Plans belong inside `projectDir`, alongside the work and the
agents. `plansDirectory` is [relative to the project
root](https://code.claude.com/docs/en/settings), so any project-relative value puts them there —
`"./.claude/plans"` and `"./.planning"` both work, and `work` resolves whichever is set:

```bash
rg -n '"plansDirectory"' .claude/settings.local.json .claude/settings.json ~/.claude/settings.json 2>/dev/null
```

If no tier sets it, add one — `"plansDirectory": "./.claude/plans"` is this skill's default,
`"./.planning"` is what the domain workflows use — to the project's
`.claude/settings.json`, and gitignore that directory. Setting it at the user tier covers every
project at once, which is usually what you want. Precedence is Claude Code's own:
`.claude/settings.local.json` beats `.claude/settings.json` beats `~/.claude/settings.json`.

**It takes effect next session, not this one.** Plan mode fixes the plan's path when you enter it, so
a session that started before the setting was live still writes to `~/.claude/plans/` — which is why
the hashing snippet in `SKILL.md` (Phase 2) resolves the real path instead of asserting one. Do not stop the run over it, and
do not copy the file to make the path look right.

## The main-thread guard while a plan is armed

While a plan is armed AND APPROVED — an ExitPlanMode
for that file returned without error in this session's transcript, or in the one a re-seeded session
names (`work-pending.sh`) — and no run dir records its hash (`.work/`, the block's `projectDir`, or
any `--run-dir`, found through `$TMPDIR/work-dispatch.log`), `~/.claude/hooks/main-thread-guard.sh`
denies Edit/Write/Agent in that project —
resolving the project from the nearest ancestor of `cwd`, so a `cd` cannot disarm it — and blocks the
turn from ending once; both name the dispatch command. It denies only what some task's
`writablePaths` covers (`work-dispatch.sh --covers`, failing closed when the spec cannot decide):
a path no implementer may write is not the run's output, which is what leaves the **red suite
authorable** here and nowhere else. For the one case that rule cannot reach — a path that IS a
task's output and must still exist before wave 1 — the plan declares `scaffoldPaths`, and
`work-dispatch.sh --scaffold` tells the guard to allow it. Without that list the only exit was
`--abandon`, which releases the guard for the **whole rest of the session** and silences the Stop
nudge along with it, so a plan defect became a disarmed run. A `readOnly` run never writes, so
there the Stop nudge is the only thing that fires. **A plan written but not approved is staged**: no
guard, no nudge, until ExitPlanMode or an explicit `work-dispatch.sh <plan>`. `--abandon` un-stages
an approved one and records that in `$TMPDIR/work-dispatch.log`, never in the project tree.

## Routing by kind

**With no `--provider`, each step routes by kind through `${CLAUDE_PLUGIN_ROOT}/scripts/lib/routing.json`.** Before
`args.json` is written the dispatcher calls `route.ts --row` once per kind and injects the kind map
as `args.routing` (`kindModels`, `source`, per-kind `decisions`); the claude wrapper hosts the run and
`workflow.js` gives each step its kind's full model id — an implementer `judgement` or its task's
`kind`, the verifier and every probe `script`, the lens `review`. An explicit model arg still wins
(the model rows in `references/args.md`). A `route.ts` refusal for any kind blocks the dispatch before anything runs.
**`--provider claude|codex|gemini` is the whole-run override**: that wrapper hosts every step,
`route.ts` is not consulted, `args.routing` is `{source: 'flag', provider}`, and the wrapper remaps
the tier names so every `'sonnet'` default follows — bar a `lensProvider` plan, whose review row is
the one `route.ts` call, recorded as `args.routing.lens` with its model in `args.lens.model`.
`work-redispatch.sh` takes the same flag and re-resolves `args.routing` every round, so a refreshed
table takes effect next round, and when a round repeats its predecessor's failure exactly, a different
provider is the lever for framing lock-in — `lensProvider` on the judge side
(`references/convergence.md`). Design: `docs/DESIGN-routing.md`.

It needs nothing from the session's context, which is the point: a run whose context was cleared at
plan approval is recovered by this one command, with no re-exploration.

## What WAKES the session, once it has gone quiet

A Stop hook reaches nothing when no turn is running, so the hold alone cannot restart a session that
has gone quiet. The **watcher mod** (`hooks/watch/watcher.ts`) does: it reads
`$TMPDIR/farm-events/$CLAUDE_CODE_SESSION_ID`, where `work-round.sh`, `work-loop.sh` and their
`farm.sh` file themselves, and wakes the main chat ONCE on the loop's exit (the round's verdict when
no loop runs) and on a run that dies without one. `farm-status`, run as a statusLine command, prints
the round and phase from the same files; set it with
`{"statusLine":{"type":"command","command":"farm-status","refreshInterval":5}}`, or a composing
script that calls it. `/farm` prints the table.

Nothing is typed into this session and nothing is queued, so there is no send to verify, no transport
to fall back to, and no ordering constraint against Phase 4.

## The raw dispatch — `farm.sh` and the wait loop

`work-dispatch.sh` runs exactly this and prints the wait loop with the run's paths filled in; what
follows is what it does, for when you are reading its output or a dispatch has gone wrong.

```bash
R=.work/<run-id>; mkdir -p "$R"          # the runner refuses if --out's directory does not exist
# write the args object above to "$R/args.json" as JSON
# DETACHED, never foreground: a real gate runs 20-60 min and a foreground tool call caps out
# and kills it mid-run, as does a harness-tracked background task.
setsid nohup bash ${CLAUDE_PLUGIN_ROOT}/skills/farm-out/scripts/farm.sh \
  --workflow ${CLAUDE_PLUGIN_ROOT}/skills/work/workflow.js \
  --args "$PWD/$R/args.json" --out "$PWD/$R/result.json" --cwd "$PWD" \
  > "$R/run.log" 2>&1 < /dev/null &
# Wait for it: work-result.sh is one-shot and knows nothing about the dispatch. Watch BOTH the
# artifact and the process — a watcher that only greps for success is silent through a crash — and
# key liveness on THIS run's --out path, or a concurrent dispatch reads as proof ours is alive.
# farm-alive.sh keys on the RUN, not the runner's filename: the runner's event file carries
# out=<this run's --out> and its filename is the pid, so a rename cannot break the check.
while :; do
  [ -s "$PWD/$R/result.json" ] && break
  bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/farm-alive.sh "$PWD/$R/result.json" > /dev/null \
    || { echo "dispatch died with no verdict — see $R/run.log" >&2; exit 1; }
  sleep 30
done
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-result.sh "$PWD/$R/result.json"
```

## What `farm.sh` and `work-result.sh` refuse

`farm.sh` exits 2 on a malformed call (`--workflow` without `--out`, an `--args` file that is not
readable JSON) and non-zero when `--out` came back missing or not a JSON object. `work-result.sh`
then refuses (exit 2) unless the file is one object carrying `overallPass`, `verdict`, `scoreTable`,
`findings`, `tasksThatFlagged`, `mechanicalThatFailed`, `lensesThatFlagged` and `rulesThatFailed`
with the right types, and prints the verdict and the score table on success. Those four selectors are
REQUIRED: a return dropping one channel would make a FAIL carried solely by that channel read as a
clean run. It also refuses (exit 2) an `overallPass: true` beside any non-empty selector. `routes`
and `planFindings` are **optional and type-checked when present**, so an older verdict on disk still
reads — but a FAIL with a non-empty `planFindings` is the one a re-dispatch cannot close, so consume
it too.

## What a rule check scores — the run baseline

Rules score only what this run changed: dispatch records `args.runBaseline` (a tree of the working tree, built in a throwaway index) and work-checks.sh appends it as `--since` to a command naming `rule-check.ts` or `workflow-check`, and exports it as `WORK_RUN_BASELINE` to every rule command (a wrapper script included) and every `mechanicalChecks` cmd, which `rule-check.ts` reads when `--since` is absent. With `--files` plus a baseline the scope is the lines changed since it within the named files.
