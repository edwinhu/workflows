---
name: work
description: "Use when the user says \"work this\", \"run a work loop\", \"do this properly\", \"take this through clarify plan and verify\", \"run it through the gate\", \"/work\", or hands over a substantial change that has no domain workflow of its own and should be planned, approved and independently verified before it lands. NEGATIVE ROUTING: a code change or bug fix is /dev; a dataset, table, figure or number is /ds; long-form prose is /writing; a talk built from a research paper is /workshop; lecture notes or course slides are teaching:notes and teaching:slides; a skill, workflow or plugin in this repo is skill-creator, workflow-creator or plugin-creator. Each of those is this loop plus a domain gate, and work is only the fallback when none of them fits."
argument-hint: 'the task to run through the loop'
allowed-tools: [Bash, Read, Edit, Write, Grep, Glob, AskUserQuestion, EnterPlanMode, ExitPlanMode, Agent, Monitor, PushNotification]
metadata:
  rule-skills: none
---

# `work` — clarify → plan → goal → workflow → human review

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

A structured loop for tasks worth doing properly: clarify with the user, draft a plan they
edit and approve, self-set a goal, run `workflow.js` — dispatched through farm-out — to implement
and independently verify, then put the result in front of the human in tuicr. Human rejection
routes back to CLARIFY.

```
CLARIFY ─► PLAN ─► GOAL ─► workflow.js ──PASS──► HUMAN REVIEW (tuicr)
   ▲                           ▲    │              │
   └── human REJECT ────────────┼────┼──────────────┤
                               └─fix┘ FAIL        └─ findings → fix → re-run
```

The round pipeline inside each dispatch, and why no agent runs a command: `references/engine.md`.

**Plan review is computed and happens before dispatch, not inside it** — `plan-lint.ts` over the
built args and `plan-preflight.ts` executing their commands at baseline, enforced by
`work-dispatch.sh` while the run is still armed. No agent reads the plan markdown for defects
(see *Plan review* in `references/plan-lint.md`).

Everything lives in this skill directory — `workflow.js`, `scripts/work-dispatch.sh` (Phase 3+4 in
one call), `scripts/work-pending.sh` (is a dispatch owed?), `scripts/compose-goal.sh` (the objective
and its ceiling), `scripts/human-review-gate.sh`, `scripts/work-result.sh`.
Nothing here depends on any plugin.

Before editing `workflow.js`, load `Skill(skill="workflow-authoring")`; after, run the gate's own test suite: `references/engine.md`.

## State

Two locations, one owner each:

| Path | Holds | Owner |
|---|---|---|
| `<plansDirectory>/<slug>.md` | the approved plan — **the run's authority**, the file that gets hashed | plan mode (native); `work` only reads and hashes it |
| `.work/<run-id>/` | args, verdict JSON, and `plan-<hash12>.md` — the archived bytes each round ran under | `work` |

Before a first run in a repo — `plansDirectory`, gitignore, cleanup, the plan archive: `references/engine.md`.

## Phase 1 — CLARIFY

**Take a bounded first look, then ask.** The first look is the files and paths the request names plus the project README, manifest and test config: at most 6 files, read in this session with Read, Grep or Glob, no subagent, no command that runs project code. The repo never answers outcome or exclusions: ask them unless the request states them.
Task reconnaissance (a scout subagent, data flow, the wider tree) waits for the answers. AskUserQuestion on the axes that shape the plan (skip each axis the request or the first look already answers, and say in one line each answer taken from the repo so the user can overrule it; batch up to 4 per call):

1. Desired outcome — what does done look like?
2. Exclusions — what must NOT change?
3. Constraints — style, deps, compatibility.
4. Observable success criteria — what command/check proves it? *A command with a meaningful
   exit code becomes a `mechanicalChecks` entry in the plan's Run sizing block.*
5. Review surface — working tree (default), commit range, or PR? For the plan and prose output,
   pre-select the doc `surface` that `python3 ${CLAUDE_PLUGIN_ROOT}/scripts/lib/workflows_config.py surface` prints.
6. **Which provider runs the review lens?** — routed (default: `kinds.review` in `routing.json`) /
   claude / codex / gemini. *A non-routed answer sets `args.lensProvider`, which the dispatcher
   resolves through `route.ts` to that provider's review candidate. It cannot be combined with an
   explicit `lens.model` or `lensModel`.*
7. **Read-only runs only — use an agent team for discovery? (default yes.)** Ask this axis only
   when the run is an audit (`readOnly: true`); for a run that writes, the answer is always no and
   the axis is skipped. The tradeoff, and where the team runs: `references/readonly-audit.md`.

Gate: you can plan without guessing. If answers surface a trivial task, say so and exit the
loop — see red flags.

## Phase 2 — PLAN

EnterPlanMode. Explore, then draft a plan that must contain:

- **Task table**: `(id, name, work, writable paths, acceptance)` — acceptance is a checkable
  criterion per task, not a vibe. IMPLEMENT edges are **derived**: task B depends on A when B's
  `refs` or `inputs` overlap A's `writablePaths` (prefix-aware). Add **`inputs`** for files a task
  reads that an earlier task writes, and hand **`dependsOn`** only for ordering with no file behind
  it; a cycle across the two is refused. Rows with no ordering between them run concurrently (so
  their `writablePaths` must be disjoint). `plan-lint.ts --graph` and the `ExitPlanMode` hook print
  the generated Mermaid wave diagram.
- **Every claim is a `tasks[].acceptance` clause or a `mechanicalChecks` entry**, plus the review
  surface. A criterion belonging to no task belongs nowhere: it is a sentence nothing runs, and it is
  the largest defect surface a plan has. Whole-deliverable facts become a mechanicalCheck; per-task
  facts become that task's acceptance. Prose may explain WHY, never assert WHAT — the moment prose
  states a criterion there are two representations of one fact, and they drift within one amendment.
  `plan-lint`'s `prose-command` rule enforces the executable half: a command in prose that no
  acceptance, redCommand or mechanicalCheck runs is a MAJOR (inline spans under Context are exempt).
- **Run sizing** — the scrutiny the gate will apply (`references/args.md` documents what each knob costs):

  ```
  ## Run sizing
  Review lens:       <the dimensions the ONE lens judges — merge every named risk into that one prompt>
  Mechanical checks: <name> — `<exact command>`              (omit the section if none)
  Rule checks:       <name> — `<exact command>` blockAt <val> (opt-in, omit if none)
  Scored checks:     <key> — <what it scores>, ADVISORY: never gates  (opt-in, no default; omit if none)
  Test-first:        <task id> — `<redCommand>`               (one line per red-gated task; omit if none)
  Red dispositions:  <task id> — <why this task carries no red gate>  (one line per dispositioned task; omit if none)
  Lens provider:     <provider>                              (only when axis 6 is not routed)
  ```

Each active task costs 1 implementer, plus 1 verifier only if it has no `acceptanceCmd`. **The
review lens is exactly 1 agent**; it rules on both `carriedFindings` and external `priorFindings`
without additional agents. Red probes, `acceptanceCmd`s, mechanical checks and rule checks cost
**no** agent — scripts run them. Each scored item and attempt costs one agent. Above ~50, split the
plan into sequenced work runs. Four acceptanceCmd tasks: 4 implementers + 1 lens = 5 agents.

**This is enforced, not advised.** `workflow.js` computes the fan-out
(`activeTasks + tasksWithoutAcceptanceCmd + 1 (the lens) + scoredItems + attempts`;
task counts are zero under `readOnly` or `onlyTasks: []`)
at arg-validation and **throws before dispatching anything** if it exceeds `maxAgents` (default 50);
the error prints the per-dimension breakdown. Raising `maxAgents` is legitimate; raising it silently
at dispatch time is what the throw prevents, because sizing is the user's call at approval time.

**Sizing lives in the plan because it shapes the gate.** Rewriting the lens or dropping a mechanical
check after approval would weaken the verdict without changing a byte the user signed off on — the
hash covers the `work:dispatch` spec block, so anything that decides PASS/FAIL has to be inside it.

**An audit needs a plan too.** `readOnly` still requires `planPath` + `specHash`, and the plan it
hashes is a **charter**, not a work order: what is being audited, what the lens judges it against, which
mechanical checks run, and the standing instruction that nothing may be written. The task table may
be empty. Do **not** shortcut by hashing the artifact under audit instead: the AUTHORITY block tells
every agent the hashed file is its *only authority*, so hashing the audited file would tell each lens
that the thing it is judging is the standard it judges against.

**A domain workflow's plan opens with YAML frontmatter `workflow: <name>`** (`dev`, `ds`, `writing`,
`workshop`, or plugin-qualified like `teaching:notes`) — it is what the re-seeded `Implement the
following plan:` prompt shows first, and what routes that session back to the owning skill.

**Arm the run before calling ExitPlanMode.** The plan must carry a dispatch block — every
`workflow.js` arg except `planPath`/`specHash`, which `work-dispatch.sh` injects because a block
cannot state its own hash:

```
<!-- work:dispatch
{
  "runId": "0813-slug",
  "goalTurns": 12,
  "args": { … }
}
-->
```

Pretty-print the `work:dispatch` JSON one key per line and keep every plan line under 4000 characters — Claude Code withholds approval of a plan with a line over 4096, and `plan-display-guard` refuses `ExitPlanMode` first.

Writing it is what arms the run, and the plan is the only file plan mode may write — which is also
the only thing that survives approval. **Claude Code clears the context when a plan is approved near
the ceiling** and re-seeds a bare `Implement the following plan:` session with no `work` in it, which
will otherwise implement in the main thread.
When an Edit, Write or Agent call is denied for an armed run, the guard is in `references/engine.md`.
Derive the prose Run sizing block from the JSON;
`work-dispatch.sh` prints the fan-out it computes, so drift shows up before anything is dispatched.

**With `reviewProvider` set in `.claude-workflows.json`**, run `bash ${CLAUDE_SKILL_DIR}/scripts/plan-review.sh <plan>` once on the
written plan, address its findings in the plan, then continue. Advisory: never re-run it on the amended plan.

On a non-`local` surface, plan review on the doc is the last step before ExitPlanMode: `references/doc-surfaces.md`.

The user edits the plan file and approves via ExitPlanMode. Then **hash the plan where plan mode
actually wrote it** — resolve the path, don't assume it:

```bash
# The configured location — plansDirectory, project-root-relative, default .claude/plans.
PLANS=$(jq -r '.plansDirectory // empty' .claude/settings.local.json .claude/settings.json \
  ~/.claude/settings.json 2>/dev/null | head -1); PLANS=${PLANS:-.claude/plans}
PLAN=$(ls -t "$PLANS"/*.md 2>/dev/null | head -1)
[ -n "$PLAN" ] || PLAN=$(ls -t ~/.claude/plans/*.md | head -1)   # fallback: a pre-setting session
bash ~/.claude/skills/workflows/skills/work/scripts/work-dispatch.sh --spec-hash "$PLAN"   # 64-hex spec hash
```

Whichever it resolves to is `planPath`. **Never copy the plan** — one file, hashed in place, is the
run's authority. A copy creates a second file that can drift from the one the user edits. (The run
dir's `plan-<hash12>.md` is not that: it is a dead snapshot named by its own hash, written by
dispatch and never read as authority, so nothing can edit it or drift from it.)

When the resolved plan is not where you expect, `plansDirectory` and its precedence: `references/engine.md`.

The plan's `work:dispatch` spec block is the sole authority every dispatched agent gets; the prose
around it explains but never binds. Each round's checks re-run `--spec-hash` and a mismatch fails
the round, so an amended spec halts the run instead of silently changing the contract,
while fixing a typo in the rationale costs nothing.

## Phase 3 — THE HOLD

**The dispatch arms a hold ON THIS SESSION** — in the main chat, not in the farmed child, which
runs one `workflow.js` and exits. The hold is what carries the outer loop (gate FAIL → fix → re-run;
tuicr findings → fix → re-review): on every Stop it blocks while the goal is not met, and it survives a
run that dies.

Do not use the native `/goal` command with a work run — it is incompatible with the work hold, which is the run's stopping condition.

| | |
|---|---|
| **`args.goalCheck`** (optional) | the ONE command that settles the whole plan. Armed as the hold's check. When it exits 0 over a run whose `loop.exit` is 0, the hold releases `passed-goal-met` (the run passed its gate; no judge is asked). Never a round verdict — `plan-lint` runs it through `hold-lint.ts` and a CRITICAL blocks the dispatch |
| no `goalCheck` | the hold is **check-less**: the judge alone on `args.goal`, bounded by `maxRounds` and `compose-goal.sh --minutes` |
| **`args.goalSettledBy`** (optional) | the facts that settle `args.goal` with no judge: `red:ID`, `mechanical:NAME`, `lens`, `rules`. All settled releases; any unsettled blocks naming it |
| `--run <run-dir>` | recorded by the arm. While the round is in flight a stop is ALLOWED and costs no round: a detached process is doing the work. Once its verdict lands the judge reads only that `result.json`'s named facts (failing legs, `survivingBlocking`, failed rules) against the goal's own conditions, never the transcript |

**Under the hold, a failed round advances with `work-redispatch.sh <plan> <run>/args.json --dispatch`,
never a fresh `work-dispatch.sh`** — the first re-runs only the tasks that flagged and their dependents
and carries the rest; the second re-runs every task, throwing away the round's verified work. The
hold's first counted block and its `--brief` say so with the paths filled in — or, when the redispatch
would be refused at its Tier 1 gate (plan-routed items with an unchanged spec hash, or an amended spec that did not address a mapped item), say that the plan blocks instead.

Before writing a `goalCheck` or arming a hold by hand, and on who may release it: `references/hold-templates.md`.

**Done means the goal is met, not that the check is green.** The hold releases `passed-goal-met` only
when the judge agreed, the run's `goalSettledBy` facts hold, or the check exits 0 over a run whose
`loop.exit` is 0 (the run passed its gate; no judge is asked, and a check-less hold is still judged);
`passed-unjudged` (no goal, or the judge was unreachable with a check to fall
back on) means nobody confirmed the objective — say so rather than reporting it as done, and leave any
heartbeat cron alive.

**The continuation rule, which the arm states on the first counted block and in `--brief`: when a
sub-run returns and the check still fails, TAKE the next action — do not propose it.** Every measured
stall happened at a moment of legitimate completion, which is the moment with the most information the
session will ever have. Two branches open: pick one, say why in a line, do it. The arm states the
standing authority with it — what the session may decide alone, unasked — because every decision left
open becomes a question asked into an empty room.

**`work-dispatch.sh` does Phase 3 and Phase 4 in one call** — it reads the armed plan's dispatch
block, injects `planPath`/`specHash`, writes `args.json`, starts `workflow.js` detached and arms the
hold. Run it, then skip to the Monitor; the rest of these two phases is what it does and why,
and what to check when it reports something odd:

```bash
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-dispatch.sh                    # armed plan; or pass one
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-dispatch.sh --provider codex   # "run work through codex"
```

**The provider comes from the invocation, and every skill that wraps `work` forwards it.** A provider
named in `$ARGUMENTS`, however it is spelled — `--provider codex`, `--dispatch codex`, "run this on
gpt" — is `--provider codex` on the dispatch line, whether `work` was invoked directly or through `/dev`,
`/ds`, `/writing`, `/notes`, `/slides` or `/exams`. Those skills print their own dispatch recipe, so
each carries the flag too; dropping it silently routes the run by kind instead of on the named provider.
`--provider` is the ONE spelling: `work-dispatch.sh --dispatch` and `work-redispatch.sh --dispatch
codex` each exit 2 naming it, rather than dying on "unknown flag" or accepting a synonym.

With no `--provider`, how each step routes by kind and what `--provider` overrides: `references/engine.md`.

When the dispatch exits 3 at a plan-review gate: *The dispatch gates* in `references/plan-lint.md`.

The watcher mod and `farm-status`, which wake a quiet session: `references/engine.md`.

**Nothing wakes a session that is not running.** A run that finishes while no session is open is
reported only when the session next starts, so a restarted loop can sit with nothing
to wake. So the cron is the **backstop, on by default**: the dispatch
prints an hourly `CronCreate` call (`WORK_LOOP_INTERVAL_MINUTES` sets the period) whose prompt is a
nudge (`and? (work run <runid>)`) — a few words, and a tick mid-round is allowed through uncounted by
the hold, so it is cheap. **Make that call before your next action and report the job id**; `CronList`
is the only thing that proves it exists. `--no-cron` opts out, and then the dispatch says in one line
that the watcher mod is the only wake.

**`work-result.sh` is the round's verdict, and only the round's.** Exit 0 is PASS, 1 is FAIL, 2 is
could-not-run; a `readOnly` run closes on either verdict, because an audit's gate legitimately FAILs.
The escapes the objective states — the round counter and the wall clock — are read from `args.json`
and `work-elapsed.sh`.

**If the USER abandons the run**, retire it with
`bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-abandon.sh <run-dir> --why '<reason>'`: it writes
the run's verdict (`overallPass=false, abandoned=true`), releases that run's hold (others stay), and allows the `CronDelete`
a `cron-delete-guard` deny would otherwise refuse. It is the only sanctioned way out of an armed hold
short of the user confirming `work-hold.sh --disarm` at a terminal.

Phase 4 dispatches **in the same turn** — `work-dispatch.sh` does both, so there is nothing to
sequence and no queued message to wait out.

## Phase 4 — workflow.js

When writing the dispatch block or setting any arg, the schema and every parameter: `references/args.md`.
**`overallPass` in `result.json` is NOT the verdict and must never be read directly, without exception** — the
verdict is `work-result.sh`'s exit code (0 pass, 1 fail, 2 refused), and any caller that reads the file another
way is a defect. **A check's `cmd` must finish inside ~10 minutes, because it is run TWICE**: `work-checks.sh`
runs it (`WORK_CHECK_TIMEOUT`, default 1800s) and `work-result.sh` re-runs it to adjudicate the claim, capped
near 10 minutes.

**Dispatch through farm-out, never the built-in `Workflow` tool** — the guard at
`~/.claude/hooks/main-thread-guard.sh` denies it unconditionally, so an in-session call is
dead. `farm.sh` sets `FARM_OUT_CHILD=1`, which is what lets its child make the call.

`work-dispatch.sh` prints the wait loop filled in; the raw `farm.sh` line and loop: `references/engine.md`.

`--loops N` launches `work-loop.sh` detached to execute that wait and drive redispatch, recording
its exit code in `<run-dir>/loop.exit`. It checks liveness, adjudicates each verdict and consults
`converge-check.ts` each round, up to N rounds. N defaults to the args `maxRounds` value, or 6 when
absent; a non-numeric value is refused with exit 2 naming the flag. `--loops 0` prints the wait loop
instead and exits 0.

The driver's exit codes: **0** PASS; **exit 9** the dispatch died with no verdict (see the run log it
names; never 1, which is `work-result.sh`'s FAIL); **exit 2** `work-result.sh` refused the verdict; **exit 3** `work-redispatch.sh` refused the round at its Tier 1 gate (a human-owned plan decision); **exit 5** `converge-check.ts` reported NOT
CONVERGING, which is evidence about the BRIEF — re-plan rather than spend the remaining rounds;
**exit 6** the round cap was reached; **exit 7** a plan defect needs a scope decision, which is a
human's to make; **exit 8** a `readOnly` run reached its verdict on its first adjudicated round (an
audit's FAIL is its answer), and the hold releases on it.

**Run that wait as a `Monitor`, not a foreground Bash call** — Bash caps at 10 minutes and a gate
runs 20-60. Pass the loop body as Monitor's `command` with `persistent: true` (no deadline), keeping
both terminal states: result written, and process gone without one. Then call `work-result.sh` when
it fires. Fall back to the loop across turns only where Monitor is unavailable — Bedrock, Vertex,
Foundry, or `DISABLE_TELEMETRY`/`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set. A Monitor dies with
the session; the detached run does not, and the hold is a file, so the hold is what survives a restart.

**When `work-result.sh` returns the verdict, send a `PushNotification` carrying the OUTCOME** —
"elide gate PASS, 33pp, both readings", never "the run finished". A run is a deliverable and takes
up to an hour, so the user has probably walked away; a notification that only reports completion
makes them come back to ask what happened, which is the thing it was supposed to save them. Here
only — not at dispatch, not at round boundaries.

What `farm.sh` and `work-result.sh` refuse (exit 2), and the keys a verdict must carry: `references/engine.md`.

**State the residual plainly: mechanical claims are adjudicated, the rest is shape, not fidelity.**
A model transcribes the workflow's returned object into `--out`, so a fabricated object with the
right keys — outside the re-run mechanical claims — passes both checks. Reconcile the score table
against the plan's Run sizing: counts that cannot be squared with what the run was sized to dispatch
make the result unverified, not a PASS.

When a plan-lint finding or a preflight refusal needs reading, *Plan review*: `references/plan-lint.md`.

Read-only runs with an agent team: *Where the agent team lives* in `references/readonly-audit.md`.

### On the result

- Render the verdict and `scoreTable`, including task counts, `lensMode`, `routes`, `planFindings`,
  `carriedSubmitted`/`carriedOpen`, `survivingBlocking`, `survivingMinor`, and advisory counts.
  `mechanicalRun`/`mechanicalPassed` at `0/0` means the phase was skipped, not checked-and-clean.
- `scoreTable.lensesRun` is `1`; `lensesReported: 0` synthesizes a critical, fails the gate through
  `lensesThatFlagged`, and leaves every carried finding open. A lens that returned no findings is
  reported as `1`, not `0`. Show the actual `routes`, `planFindings` and carried rulings too.
- **On a `readOnly` run** `tasksJudgedThisRun`, `implementedDone` and `verifyPassed` are `null` — the
  dimension **does not apply**, nothing was dispatched along it. That is neither zero nor clean:
  render it as *n/a*, because a `0` printed beside real counts reads as "checked and clean".
  An audit with `tasks: []` has no task owners, so `tasksThatFlagged` is `[]`; any declared task
  owners can still appear through lens routing. Both verdicts go to Phase 5 via the findings file,
  not to the fix loop.
- **FAIL** → the selector is `tasksThatFlagged`, `mechanicalThatFailed`, `rulesThatFailed`,
  `lensesThatFlagged` **and `planFindings`**. Consume all five. See below. **PASS** → Phase 5.

### The FAIL fix loop — five selectors plus planFindings

The JS gate passes only when `tasksThatFlagged`, `mechanicalThatFailed`, `rulesThatFailed` and the
standing blocking finding set are empty. A FAIL therefore has at least one non-empty selector. Consume
all four selectors and `planFindings`; the latter names fixes outside every task's writable scope.

The lens routes RED failures and GREEN blocking findings by `ownerTask`. Valid task owners join
`tasksThatFlagged`; `"plan"` owners enter `planFindings`. Redispatch builds `taskFixes` from those
routes and blocking findings so each selected implementer sees why it is re-running. Task selection
includes transitive dependents and tasks with missing implemented/verified/red records.

| selector | what it names | next action |
|---|---|---|
| `tasksThatFlagged` | incomplete, unverified, unreported or red-failing tasks, plus valid lens-routed owners | Redispatch selects those tasks and their dependents; `priorResults` carries the rest and `taskFixes` supplies the fixes. |
| `mechanicalThatFailed` | `{name, exitCode, output}` for each failed check; `-1` means unchecked/dead, not passed | Fix the diagnosed cause. Checks always re-run; a lens route to a task narrows implementation to that owner. An unattributed mechanical failure forces FULL. |
| `rulesThatFailed` | rule ids (`DEN`, `M1`, …) whose Jev p >= `blockAt`, plus `ruleChecks:<name>` when the runner died, printed no parseable line, or reported a rule unavailable; per-rule p is in `ruleVerdicts` | Fix the diagnosed cause. Rules always re-run; a lens route to a task narrows implementation to that owner. A rule is wired only after `bun skills/work/scripts/rule-calibrate.ts` passes it (docs/DESIGN-routing.md). What a rule scores (the run baseline): `references/engine.md`. When `ruleChecks` is set, each implementer (never a verifier, scored check or the lens) is told to run `<ruleChecks.cmd> --files <its changed files>` before returning, fix VIOLATED verdicts on lines it wrote and list the rest in blockers; this leg still re-runs and gates. |
| `lensesThatFlagged` | `['lens']` when a blocking finding stands, including an open carried claim or a dead-lens critical | Act on the finding's owner; the lens always re-runs. Fresh findings held as residue do not set this selector. |
| `planFindings` | routes or standing blocking findings owned by `"plan"` | Amend the dispatch spec: add the required path to a task's `writablePaths`, or reword the requirement, then re-hash. Unchanged spec hash refuses redispatch with exit 3, spending no round or rotating the result — unless a failure is routed to a task and no plan-routed item is a mechanical check (`mechanical:`/`plan:mechanical:` refuses even alongside task-routed failures unless `--no-lint`): then the round runs for it and the plan items are reported and carried as `carriedFindings`. After an amendment, an all-plan failure permits `onlyTasks: []` when all task records are carried. |

Use `work-redispatch.sh <plan> <run>/args.json --dispatch`, not hand-written scope args. For a
lens-only failure lacking a valid owner, redispatch falls back to `file`→`writablePaths`, stripping
`:\d+(-\d+)?(:\d+)?$` first (`:135`, `:135-140`, `:135:8`). An unmapped finding forces FULL.
Proven `red-green` adjudications for the exact current command are carried on scoped and FULL rounds
from round 2; neither the dispatch-time before-run nor the after-run re-proves RED against already-fixed code.
Changed or commandless records are dropped; task-id equality alone never certifies an amended command.

An invalid owner is logged, not silently discarded. A FAIL with all four selectors and `planFindings` empty violates
the return contract; investigate it rather than treating it as clean. Pre-dispatch lint/probe
refusals are separate from returned `planFindings`, but both require correcting the plan and
re-hashing. Amend by replacement, not accretion: more than one `ROUND <n>` marker in a work cell is
`plan-lint`'s blocking `work-accretion` finding.

### The frozen finding set and the round cap

How the freeze derives the carried set and how the lens rules it: *The frozen finding set* in `references/convergence.md`.

`maxRounds` defaults to 6. Redispatch beyond that cap exits 4, spends no round, rotates no result,
and prints a paste-ready `priorFindings` block containing still-open claims and residue for a fresh
run. Raising the cap is a human decision, not the loop's.

At round ≥ 3, or with an archive older than 2 h, redispatch prints the `converge-check.ts` command.
Run it as `bun ~/.claude/skills/workflows/skills/work/scripts/converge-check.ts <run-dir> [--json]`:
exit 0 CONVERGING, 1 NOT CONVERGING with reasons, 2 too short to judge. The report itself is advisory;
`work-loop.sh` consumes it and stops with exit 5 on NOT CONVERGING.

When **every** standing finding is a text defect: *Text-only findings* in `references/convergence.md`.

## Phase 5 — HUMAN REVIEW

**Phase 5 runs AFTER the goal clears, and is no part of it.** The goal's terminal clause is `work`'s
own verdict; a human verdict is not something a session can work toward, so putting one in the goal
makes every run stoppable only by a person who may have walked away — a tested
and reversible bugfix sits behind that clause while the outage it repaired stays live.

Two consequences, and they are the whole of the change:

- **Deliver first.** A `work` PASS means the suite is green, which is not the same as done. Where the
  run has a real-world claim — the account ingests mail again, the endpoint answers — establish THAT
  before opening review, so the reviewer sees something whose central assertion already holds.
- **Never block delivery on the TUI.** Open review on work that is delivered, or offer it and move
  on. The one case that still argues for reviewing before you ship is work that cannot be undone —
  a one-way migration, a deletion — where there is no rollback to fall back on. That is a judgement
  the orchestrator makes out loud with the user, not a gate this file imposes on every run.

```bash
# 30-minute timeout; NEVER run_in_background; NEVER relaunch on timeout (the TUI is still open).
# stderr names the herdr tab before blocking; a tab closed unreviewed returns `unreviewed`, a failed
# launch exits 2, and TUICR_WAIT_MAX (1800 s) ends the wait with exit 3, leaving the TUI open.
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate.sh -w --no-update-check
# or: -r <range> / pr <N> per the plan's review surface
```

Reviewing away from the terminal, on a draft PR: *On the tablet* in `references/doc-surfaces.md`.

### On a doc surface — prose and document output

With a non-`local` surface, prose or document output is reviewed there and code diffs stay on tuicr:
save the doc's marks as doc-marks JSON (`doc-surface comments`, or `doc-marks --claude-docs`; steps in
[`references/doc-surfaces.md`](${CLAUDE_PLUGIN_ROOT}/skills/work/references/doc-surfaces.md)),
then run `bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate.sh --surface <surface> --marks <doc-marks.json>`.
No TUI opens; it prints the verdict JSON below plus `"surface"`. A mark carrying `APPROVE` or `LGTM`
approves, `REJECT` rejects.

On a `readOnly` run: *The read-only path* and *What the findings file must contain* in `references/readonly-audit.md`.

Blocks until the user quits tuicr, then prints one verdict JSON:

| verdict | meaning | action |
|---|---|---|
| `approved` | files marked reviewed, no new notes | clear goal, clean `.work/`, done — offer commit/ship |
| `findings` | new human annotations | tactical loop below |
| `rejected` | a note contains `REJECT`, or PR is request-changes | strategic loop below |
| `unreviewed` | opened-and-quit, nothing touched | **not approval** — ask the user what they want |

**Tactical loop (findings, plan unchanged):** convert each comment to a task; fix via
workflow.js re-run scoped with `onlyTasks` (or directly for one-liners, then still re-verify via
the workflow); reply to each annotation in-session:
`tuicr review add --username "Claude" --session <slug> --target-file <path> --line <n> "<reply>"`;
relaunch the gate script.

**Strategic loop (REJECT):** the interpretation was wrong, not the execution. Clear the goal,
keep `.work/<run>/` as provenance, start a fresh run-id, return to Phase 1 CLARIFY with the
rejection notes as input. **Cap: two rejections** → stop, summarize both misses, and escalate/
descope with the user rather than guessing a third time.

## Red flags

| Situation | Wrong move | Right move |
|---|---|---|
| Trivial edit (one file, obvious) | run the full loop | say it's overkill; just do it |
| Verifier needed for a task | let the implementer self-certify | separate verifier agent, blind to the report |
| Task is test-first | let the implementer report "RED confirmed", or make RED the review lens's job | give the task a `redCommand` — the dispatcher and `work-checks.sh` execute it on both sides of the implementer and the JS reads the two exit codes. A lens runs after the work and structurally cannot observe RED |
| Sizing not in the approved plan | write the lens prompt or pick the checks at dispatch time | it shapes the gate — put it in the plan, re-hash, then dispatch |
| Tasks feel like they could run in parallel | fan out implementers yourself, or give each a worktree | let IMPLEMENT wave them — edges are derived when `refs`/`inputs` overlap another task's `writablePaths` (add hand `dependsOn` only with no file behind it); arg-validation refuses same-wave overlapping `writablePaths`. Worktrees stay out: `workflow.js` cannot merge them (no filesystem), and a merge agent's silent slip reads as an implementer's omission |
| A task reads a file another task writes | rely on `tasks[]` array order | array order is not a contract — list the read files in `inputs` (or `refs` under `projectDir`) so the edge is derived, or use `dependsOn` when no file backs the ordering. Unknown ids, cycles across hand/derived edges, and unpassed carried dependencies throw before dispatch |
| Write `args.goalCheck` as this run's `work-result.sh` / `result.json` | "that is what settles the run" | a round verdict cannot certify the goal and outlives an abandoned run; `plan-lint` runs it through `hold-lint.ts` and blocks. State the plan's own measurement, or state none and let the judge rule on `args.goal` |
| Dispatch printed a `CronCreate` block (the default) | scroll past it; the monitor covers it | the monitor dies with the session and the cron does not. Call `CronCreate` this turn and report the job id; `CronList` is what proves it |
| A stop is allowed mid-round and you read that as the hold being broken | re-arm, or treat the run as over | the run is IN FLIGHT: `args.json` with no verdict beside it, worked by a detached process. The clock still runs and the next Stop after the verdict blocks again |
| About to self-send a `/goal` or `/loop` into this session | any transport — herdr, agent-msg, a drainer | none of them land: a typed send needs the pane IDLE and a dispatching session never is. `work-hold.sh` writes a file and `CronCreate` is a tool call; both land inside the turn |
| Session opens on `Implement the following plan:` | implement it in the main thread | the context was cleared at approval — this is Phase 4, not the work. The plan's frontmatter `workflow:` names the skill to invoke first; then dispatch. `work-dispatch.sh` needs nothing you lost. Same answer when an Edit is denied for an armed run |
| A stopping condition is a claim, not a command | "the tests in the plan pass" | a check is RUN — give it a command whose exit code is the verdict |
| Treat a stopping condition you WROTE DOWN as binding on yourself | prose you can re-adjudicate away | only the hook blocks a stop. A session that writes "I'm treating that as binding regardless" idles later. Arm it, confirm with `--status` |
| Arm a check that already exits 0 | it holds nothing, and teaches the session the hold is noise | `work-hold.sh` refuses it; pick the check that is red now |
| Disarm your own hold because the gate looks wrong | "this gate measures the wrong property" | that is the same sentence a session uses when the gate is merely hard. `--disarm` prompts the USER on every transport (tty, or the `permissions.ask` rule) and the hook restores a deleted state file — arm the RIGHT check, or ask the user to confirm |
| Arm a hold while a grind loop works the same objective | two drivers on one objective | the hold blocks this session's stop while grind's gate waits for no round in flight: each waits for the other. Pick one — grind for a long loop, the hold for short work this session drives |
| Arm a hold on YOUR OWN session to try the hook out | it then blocks your own stop until the check passes | read `tests/work-hold.test.ts`, or arm a check you can satisfy on demand |
| End a turn with a question mark under an armed hold | offer the user a menu | at 02:00 that is a five-hour pause — answer it in one line and act. Same for "when done or blocked, notify and stop": enumerate the terminal blockers; the rest is the next task |
| Finish the hunt with a report and stop, or stop at N of M rounds | "the check went green" / "the budget says N" | the hold self-cleared, so nothing gates stopping — arm the next red check before the turn ends. The budget was the authorization, not a ceiling on ambition: spend it, or say why the remainder is unusable |
| Put "and the user has approved" in the objective, or hold a green commit because the user is asleep | wait for the human | a session cannot close a human clause by working (measured 18h) — `hold-lint` refuses it; review after the hold releases. The standing authority pre-authorized the commit; it is reversible, the silence is not |
| Recon would flood the conversation | read every file into this context | scout with a subagent during CLARIFY/PLAN — graded work still goes through workflow.js |
| One small task, workflow feels heavy | dispatch a lone subagent and accept its report | still workflow.js with one task — a self-report is not a verification |
| Tasks look like they need to talk to each other | reach for agent teams | **On a run that writes, no teams** — for the mechanical reason given under *Where the agent team lives* in `references/readonly-audit.md`, not as a style preference. Tasks needing to talk means the plan under-specifies the boundary; fix the task table, re-hash. **The ban does not apply to `readOnly`**, where nothing writes and a team is the default (CLARIFY axis 7); see the same file |
| Fan-out estimate > ~50 agents | widen the workflow anyway | split into sequenced work runs, one gate each |
| Want a reviewer from another model family | bolt an advisory reviewer on beside the gate | answer CLARIFY axis 6 with that provider: `lensProvider` moves the lens itself, so its findings gate |
| Consume only `tasksThatFlagged` | treat an empty list on FAIL as nothing to fix | Consume `mechanicalThatFailed`, `rulesThatFailed`, `lensesThatFlagged` and `planFindings` too. An audit with `tasks: []` has no task owner channel. |
| A mechanical check failed | guess the nearest task, drop the check or force FULL | Follow the lens's route to its owner; checks always re-run. An unattributed failure falls back to FULL. |
| A blocking lens finding stands | scope by file before reading its owner | Prefer `ownerTask`: a task id enters `tasksThatFlagged`, `"plan"` enters `planFindings`. Redispatch supplies `taskFixes` to the selected implementer. |
| Pass an array of lenses | retain parallel readers and their refuters | Pass one `lens` object; merge the dimensions into its prompt. Arrays and the retired argument throw. Measurement: `references/convergence.md`. |
| A finding's `file` reads `src/a.go:135` | map the location as a path | Prefer `ownerTask`; separate `file` and `line`. Redispatch strips a trailing `:135`/`:135-140`/`:135:8` before its fallback path map. |
| `planFindings` is non-empty | redispatch the unchanged brief | Unchanged hash exits 3. Amend the dispatch spec's writable paths or requirement, re-hash, then redispatch; all-plan routing with carried task records permits a zero-implementer round. |
| A FULL fix round has proven RED records | re-probe an unchanged command, or trust an old proof for an amended command | Redispatch carries proven `red-green` adjudications from round 2 only when `record.command === task.redCommand`. Matching proofs skip both probe gates; changed or missing commands are re-probed. |
| The lens ruled a carried claim closed | drop it without reading the evidence | Only an evidenced closure removes it; silence or an empty closure remains open. Read `carried[]`, not just fresh findings. |
| A `scoredChecks` composite comes back low | add a threshold or `blockBelow` so it fails the run, or read the score into some other gate | no such knob exists and adding one is not a configuration choice this parameter left open — gating on a composite chases redundancy minors. Read the score; gate on `mechanicalChecks` and on `critical｜major` lens findings, which can be wrong in only one direction |
| `mechanicalRun: 0` in the score table | read it as "mechanics clean" | the phase was skipped; nothing was checked |
| `lensesReported: 0` in the score table | read its zero findings as a clean dimension | the one review never reported; the gate synthesizes a `critical`, fails, and leaves every carried finding open. Re-run it — an unreviewed deliverable is not a reviewed one |
| tuicr quit with 0 comments, 0 reviewed files | treat as approval | `unreviewed` — ask the user |
| Phase 5 on a `readOnly` run | `-w` over a tree nothing wrote to | there is no diff, so that always returns `unreviewed` — write `.work/<run-id>/findings.md` and review it with `--file`, per *The read-only path* in `references/readonly-audit.md` |
| A `readOnly` run returned FAIL | send it to the fix loop | that is the audit's successful outcome — it found defects. Take it to Phase 5; fixing is a separate writing run with its own plan and gate |
| PR review surface mid-loop | push new commits to the branch | don't — tuicr sessions key on head_sha; finish the loop first |
| Plan edited after approval | keep going | the round's checks fail on hash mismatch anyway — re-hash and restart Phase 4. `scripts/work-redispatch.sh <plan> <args.json> [--dispatch] [--full] [--no-lint] [--no-red-probe]` does the re-hash, refuses when the args name a different plan, and rotates a stale `result.json` so a previous verdict cannot be read as this run's. With `--dispatch` it runs both dispatch gates on the final args and exits 3 on a major/critical or a refused red probe, and exits 4 past `maxRounds`, spending no round and rotating nothing in either case |
| Change lens cost or coverage after approval | silently downgrade `lens.model` or drop a dimension | The lens counts as one agent. Model, effort and prompt changes belong in the dispatch spec and Run sizing before re-hashing. |
| A lens ref is huge and slow to read | distil it into a summary ref | a condensed copy of `work`'s doctrine drifts and is what `spine-fidelity` exists to catch — the optimisation flags itself. The lens reads its refs once per round; never fork what it reads |
| The plan looks wrong and you want an agent to review it | point the lens at the plan markdown and block on what it finds | that loop does not terminate — the fix for round *n* is new surface round *n+1* finds real defects in (see *Plan review* in `references/plan-lint.md`). Plan review is `plan-lint.ts` + `plan-preflight.ts` over the args, and anything a reader would have caught belongs there as a rule |
| An acceptance clause already passes at baseline | ship it — the criterion holds | `acceptance-green-at-baseline`: nothing distinguishes "the work landed" from "the work was never started". Give the task a `redCommand`, or state a clause the work has to make true |
| Red gate is `grep -q <thing that should not exist>` | call it red because it exits 1 | that is `could-not-run` — no test framework ran. A red gate must produce real test output; write the assertion as a test |
| workflow.js throws on args | patch args from memory | re-derive from `.claude/plans/<slug>.md` |
| `.claude/plans/<slug>.md` doesn't resolve | copy the plan in from `~/.claude/plans/`, or dispatch the path anyway | resolve the real path and hash it there — plan mode fixes the plan's path at entry, so a session predating the `plansDirectory` setting still writes to `~/.claude/plans/`. Set the setting for next session; never copy (two files drift), never dispatch a path you haven't confirmed resolves |
