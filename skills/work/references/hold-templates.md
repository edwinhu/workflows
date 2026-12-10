# Check, cron-prompt and brief templates, and the three rewrites

## The check command, and the goal beside it

```bash
bash ${CLAUDE_SKILL_DIR}/scripts/work-hold.sh '<CHECK>' --goal '<OBJECTIVE>' \
  [--run <run-dir>] --rounds <N> --minutes <M>
bash ${CLAUDE_SKILL_DIR}/scripts/work-hold.sh --goal '<OBJECTIVE>' [--run <run-dir>]   # check-less
```

`<CHECK>` is the floor: one clause per claim, red at the moment you arm it, runnable in this session's
cwd, no apostrophes. `<OBJECTIVE>` is what the judge rules on. Filled in, for an unattended night:

```bash
bash skills/work/scripts/work-hold.sh \
  'bash skills/wrds/scripts/parse_npx/measure.sh --xml-error-rate-below 0.01' \
  --goal 'the XML error rate is under 1 percent across the whole corpus' \
  --rounds 15 --minutes 480
```

The two ceilings are flags because the hook enforces them. Do not also write them into prose: two
ceilings that can disagree is a bug, and the prose one is the bug.

`--run <run-dir>` names a work run: while it is in flight (`args.json`, no non-empty `result.json`) a
stop is allowed and costs no round.

## The check command — the rules `hold-lint.ts` enforces

The check is the executable FLOOR; `args.goal` is the objective and the judge rules on it. Arm both
where both exist.

- **RED when armed, and able to run.** `work-hold.sh` refuses exit 0 (a hold on a passing check holds
  nothing) and exit above 1 (could-not-run is not a verdict, and would hold forever on a typo).
- **It names and prints the goal state** — a suite passing, a rate under a number, a count at zero —
  **never a milestone** (`test -f report.md` is true while the objective is unmet) and **never a round
  verdict** (`work-result.sh`, `result.json`: green on a FAIL the loop was going to fix, and it
  outlives an abandoned run).
- **One clause per claim**, so a failure names which half. **Runs in this session's own cwd** — a check
  whose paths live in another repo can only be released unmet. **Broad enough that one edit cannot
  close it.** **No apostrophes**: the check is one single-quoted argument.

`hold-lint.ts` settles the decidable part of that on the check and the goal text both; `plan-lint`
runs it one dispatch before the arm, and a CRITICAL blocks. `--probe` also RUNS the check twice —
two runs that disagree is an instrument, not a gate — and prices it, since the hook runs it on every Stop.

```bash
bun ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/hold-lint.ts '<CHECK>' --goal '<OBJECTIVE>' [--probe]
```

A round verdict is not the hold's business in either direction — it goes green on a FAIL the loop was
going to fix, and it outlives a run the user abandons. For a long loop whose target is
a computable command and needs no session, use grind instead.

**Name the plan by PATH, never by a fixed sha256.** A pinned digest self-invalidates the first time
the FAIL loop does what `SKILL.md` prescribes: fix, **amend the plan, re-hash**, re-dispatch. The run
then PASSes against a hash the condition does not name, and the evaluator correctly reports the goal
unmet on finished work. The path is stable; the hash is the thing the loop is expected to change.

**Write `args.goalCheck` so a COMMAND settles the PLAN, not the round.** Nothing reads the
conversation to decide whether the work is done, and `work-result.sh` settles one round only. A plan
that has no such command states none and gets the judge-only hold; what it must not state is a check
reading `result.json`, which `plan-lint` blocks.

## Arming by hand, when no dispatch is doing it

A session that is not dispatching — an overnight hunt, a spawned agent's caller, a `visual-verify`
loop — arms the same hold itself:

```bash
A=${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-hold.sh
bash $A '<CHECK>' --goal '<OBJECTIVE>' --rounds 4 --minutes 120
bash $A --goal '<OBJECTIVE>'    # CHECK-LESS: the judge alone, and an UNAVAILABLE judge BLOCKS
bash $A --status                # armed? check, run, rounds used, minutes left, recent exits, ledger
bash $A --disarm                # THE USER releases it: a tty prompt, or the permissions.ask prompt
```

Defaults are 4 rounds and 120 minutes; above either, the arm prints the per-wake context cost and the
equivalent `grind` command, then arms. A dispatch arms with `--rounds` = the block's `goalTurns`
(else `args.maxRounds`). A hold on a run counts the rounds the run DISPATCHED (`args.json` `rounds`),
never Stops; a hold with no run counts its red Stops. Each run keeps its
own hold in the one state object — a second dispatch queues the first run's hold rather than replacing
it, a re-dispatch of the SAME plan replaces its own, the Stop hook judges whichever held run is not in
flight, and a release promotes the next. A held run whose loop died without a verdict (its
farm-events pids all gone, no `result.json`) is dropped on the next Stop, said once, and holds nothing.
A hold writes nothing in a project tree, so it does not cap the auto-compact window: the only live cap
is the project's `.claude/settings.local.json` (managed needs root, `--settings` is startup-only).
`WORK_HOLD_COMPACT_WINDOW=250000` at arm time opts into that write, restored at release. Templates for the check, the nudge and an unattended brief:
the other sections of this file.

## Release is not the session's to take

**Release is not the session's to take.** Three layers, none sufficient alone:

| layer | reaches | the residual hole |
|---|---|---|
| `--disarm` — the tty prompt when there is a terminal, otherwise the `permissions.ask` rule `Bash(*work-hold.sh --disarm*)`, which prompts on phone and Remote Control too and records the verb `released by user (permission prompt)` | a human, wherever they are | the ask rule matches the command text AS WRITTEN, so a variable-indirected call slips past it — a tripwire, not a lock |
| the hook restoring a state file deleted without a sanctioned release | a `rm` instead of an argument | the ledger must be readable |
| `permissions.ask` on `*work-hold-*.json*` / `*work-hold-*.releases.log*` | an edit in place | same text-matching hole |

The honest move for a gate you think is wrong is to arm the right one, not to stop.

**A hold frozen at rounds 0 that never releases is usually version skew, not a stuck check.**
`--status` reports `never evaluated since arm Nm ago` when no Stop has reached `hooks/work-hold.ts`
since the arm — the session's Stop registration points somewhere else. `/reload-plugins`. Until then
`cron-delete-guard.ts` keeps refusing the heartbeat deletes, and says the same thing in its refusal.

## The cron prompt — a nudge, and armed by default

A `work` dispatch is watched by the watcher mod (`/farm`), but it runs only while a session does, so an
hourly cron is armed as the backstop unless `--no-cron` is passed. The whole template is:

```
and? (<run id or one-line subject>)
```

The tick's own Stop runs the check, so the prompt need not name it; the authority, continuation rule
and budget reach the session from the first counted block and from `--brief`; the teardown reaches it
from the hook's release message. Anything else re-briefs a session that has just re-entered its whole
context. No lint.

**Teardown is still not optional**, it is merely elsewhere. A cron outlives the work, `CronDelete` is a
model tool with no CLI, a session-scoped cron lives in memory rather than on disk, and no hook event
fires when the objective is met. Measured 2026-09-16: a heartbeat with nothing telling it to stop
re-ran a satisfied check twice more before a human noticed. The hook says it on release — on
`passed-goal-met` — the judge agreed, the run's `goalSettledBy` facts hold, or the check exits 0 over a
run whose `loop.exit` is 0 (the run passed its gate; no judge is asked) — or expiry, never on `passed-unjudged`, where a green check is all
that happened.
The release says to leave the heartbeat in place while the session has other open work or a standing
(overnight/autonomous) mandate, and to retire it only when nothing else is owed; `CronDelete` then asks
the user to confirm. `cron-delete-guard.ts` denies `CronDelete` while the hold is still ARMED, and
`work-abandon.sh` is the user's way out.

## The unattended-brief template

A brief is the one text a spawned agent has instead of a hold, so it carries what the hold would.
The four sections below are the ones the failing briefs were missing.

```markdown
## What done looks like
<the command that settles it, and the number it must print>

## Standing authority
You may <commit / push / re-dispatch / choose scope / spend the round budget> without asking.
Do not ask about <the decisions that recur>: <the answer>.

## Terminal blockers — the complete list
<missing credential> / <network or grid down> / <an irreversible or outward-facing action>.
Nothing else is terminal. A hard problem is the next task, not a blocker.

## When you finish the stated scope and budget remains
<the named next thing>, or: pick the largest open item you found while working, say in one line
why you picked it, and start it. Report at the ceiling, not at the first stopping point.
```

**Do not write "when done or blocked, notify."** That sentence produced a 5-hour idle: the session
hit a fixture it could not cut cleanly, correctly refused to ship a test that did not reproduce the
defect, and — having no list of what counts as a blocker — filed the difficulty as one.

## The three rewrites

### 1. `npx-reconcile` — the milestone objective

Was: hold until `the work run has returned a verdict for .planning/npx-iss-reconciliation.md`.

It closed on `overallPass=false`, 0 of 5 tasks implemented, 20 blocking findings. The session then
asked whether to amend and re-dispatch or read the findings first, and slept 4h10m.

Rewrite — the verdict file, read for PASS rather than for existence:

```bash
bash skills/work/scripts/work-hold.sh \
  'bash skills/wrds/scripts/parse_npx/measure.sh --unreconciled-below 5000' \
  --goal 'fewer than 5000 rows are unreconciled' --run .work/npx-reconcile \
  --rounds 6 --minutes 480
```

The run verdict is not the check — `hold-lint.ts` refuses one as CRITICAL — and the continuation
clause the hold states is: *on FAIL, read the surviving blocking findings, amend the plan,
re-dispatch — in that order, without asking.*

Would have bought: the four hours, plus the round-2 amendment the session had already written out
in full (promote `run3/converted/` rather than re-parse; declare the partitioned directory rather
than a single file).

### 2. `mail-bridge` — nothing armed at the moment of stopping

The previous hold had released when its run returned a verdict. The session finished a recon, wrote
"Writing the plan now", and ended the turn. 5h26m later a human typed `status` and got two
questions: push three green commits, and how far to take a fix already diagnosed to the line.

Rewrite — armed when the recon is dispatched, not after it lands:

```bash
bash skills/work/scripts/work-hold.sh \
  'bun test tests/ambiguous-settlement.test.ts' --rounds 4 --minutes 300
```

with the hold carrying: *standing authority — commit and push green work, bump the patch
version, plan the next round yourself. A recon landing is not a stopping point: write the plan and
dispatch it in the same turn.*

That last sentence is the whole fix. The session did not lack information; it lacked an instruction
that the recon's arrival was a middle, not an end.

### 3. `npx-iss-reconcile` — the brief with a blocked-clause

Was, in `BRIEF.md`:

```
When done or blocked, notify the session that spawned you by running: herdr agent prompt ...
```

Rewrite:

```markdown
## Standing authority
Commit each green round on this branch. Do not push, do not switch branches. Choose the next defect
yourself and start it without asking.

## Terminal blockers — the complete list
WRDS credentials rejected; the grid unreachable; a change that would touch anything outside this
worktree. Nothing else. A fixture you cannot cut cleanly is the next task — widen the excerpt until
it reproduces, or build the fixture from the filing itself.

## When you finish the stated scope and budget remains
You have 15 rounds. Spend them. If the parser is clean, take the largest remaining measured defect
and fix it under the same gate. Report at the ceiling.
```

The session used 5 of 15 rounds, had scoped the next defect to 288 filings and 57,967 rows, and
stopped at 01:42 with five hours of night left.
