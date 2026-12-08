# plan-lint — the two tiers of plan review

Plan review is the computed review of the args `workflow.js` will run, and it is finished before
dispatch. Two tiers, in order; `work-dispatch.sh` enforces both.

| Tier | What decides it | Cost | Terminates because |
|---|---|---|---|
| 1 — schema | `scripts/plan-lint.ts` over the plan's structured fields | ~15 ms, 0 agents | the rule set is finite |
| 2 — baseline | `scripts/plan-preflight.ts` runs the plan's own commands and reads exit codes | one command each, 0 agents | an exit code is not an opinion |

There is no third, judged tier — the measurement that removed it is in `SKILL.md` under *Plan
review*. What a reader would catch belongs here as a rule instead.

## Running them

```bash
bun ~/.claude/skills/workflows/skills/work/scripts/plan-lint.ts      <plan.md|args.json> [--json] [--graph]
bun ~/.claude/skills/workflows/skills/work/scripts/plan-preflight.ts <plan.md|args.json> --cwd <repo> [--json] \
    [--only redCommand|mechanical|acceptance] [--skip <key,key>] [--timeout N] [--unsafe]
```

Both accept a plan file or a `work` args object. Exit 0 clean, 1 findings, 2 unparseable. Fix
everything they report before dispatching Phase 4. `--graph` prints the derived IMPLEMENT wave
summary (hand `dependsOn` plus data edges from `refs`/`inputs` overlapping `writablePaths`) and a
generated Mermaid diagram, exiting 0; `--json` includes `graph.edges`. R17 (`dependson-cycle`,
critical) refuses cycles across hand and derived edges with each edge's source in evidence.

**Severity is the precision claim.** Tier 1's `major` rules are the ones whose verdict is
unambiguous — measured 13/13 true positives across three real plans. `acceptance-clause-uncommanded`
and `redcommand-relative-path` are `minor` and advisory: whether a prose sentence states a
requirement is itself a judgement, which is what tier 1 exists to exclude. A clause a mechanical
check already runs is not a finding at all.
`acceptance-names-a-verdict` is `major` because it is not a judgement: a task's verifier runs
before its round's rules and lens, so a clause asking it for a lens or rule verdict cannot be checked
(measured 11/11 true positives over 50 run args and 97 dispatch plans, 2026-10-02).

Tier 2 executes commands taken verbatim from a plan that has not been vetted yet: live-service and
network commands are skipped unless `--unsafe`, and `--skip <key,key>` drops named ones. A gate that
needs the network to prove itself is a finding, not a reason to pass `--unsafe`.

Tier 2 probes three kinds: every task's `redCommand`, every `mechanicalChecks.cmd`, and every
runnable command in a task's `acceptance`. A `redCommand` already green (`red-not-red`) or exiting
127 refuses the dispatch; an acceptance command exiting 127 is `acceptance-command-not-found`
(critical), and a task with no `redCommand` whose acceptance commands all exit 0 at baseline is
`acceptance-green-at-baseline` (major) — nothing there distinguishes "the work landed" from "the
work was never started".

`data-outputs-undeclared` (R23, `major`) is tier 1's one read of the tree: for a plan with a
`## Data Outputs` table it runs `ds-dq.py --declarations` over the declared artifacts already on disk and
reports each DQ1/DQ2/DQ5/COV FAIL a declaration alone would cure, with the Key Columns cell to paste. It
sits here because plan-lint is the gate both dispatch and redispatch run, and a round-2 dispatch over
round-1 artifacts is where it pays. A task whose `work` cites the check id and the column claims the fix
is data, not declaration, and the finding drops to `minor`. When an output sits inside a task's
`writablePaths`, passes every computed check once declared, and has no task-owned gap, the finding
carries `autoDeclare` and `work-amend.sh` auto-declares its table cells (otherwise a `major` finding
still escalates). The amendment appends to the dispatch block's top-level `amendments` key so the spec
hash moves and redispatch archives an amended snapshot for the gates while keeping the approved snapshot.
Unparseable table: `data-outputs-unparseable`.

`exhibits-bundled` (R31) applies only to `workflow: ds` plans with at least two
exhibits — counted from the data rows of `## Exhibits` (regardless of `Mode:`), or `## Data Outputs`
when no manifest table is present. It fires once at `tasks` when any single task's `writablePaths`
cover at least two Data Outputs paths or when `taskGraph` has no wave with two or more tasks, and
recommends splitting into a master-data task, parallel per-exhibit tasks with disjoint outputs, and an
assembly task. The serial clause is `major` (blocks dispatch) when `## Exhibits` declares `Mode: paper`
with at least two manifest rows; the bundler clause, and every exploratory or no-`Mode` plan, stays `minor`.

`scripts/plan-eval.ts` is an advisory measurement tool, not a gate or a tier: nothing dispatches or blocks on it.
`metrics <plan.md>` computes a plan's wave count and widest wave, which tasks own which `## Exhibits` rows
(read from task names and `writablePaths` only), the multi-exhibit tasks, the R31 count and the blocking-finding
count. `run --project D --goal G --venue V --out O` has a read-only headless planner write the plan, measures it,
asks one no-tools reviewer for a split, and measures the split with the same function; `table <root>` tabulates
the runs. It refuses an `--out` inside the project and records any project change as `project-diff.txt`.

`plan-only-check-fails` (R29, `major`) also reads the tree. A constraint that declares
`INPUTS = "plan"` reads nothing but the plan, and no task may edit the plan, so once it fails it fails
every round. For a plan whose `workflow:` is not `work`, plan-lint writes the plan text to a temp file,
runs `bin/workflow-check <wf> --plan-only` on it (project dir: the plan's `projectDir`, else the temp
dir; 120 s timeout) and reports one finding per failing constraint at `plan-only check <constraint>`,
with the constraint's finding lines as evidence. It fails closed: a crash, a timeout or any other exit
that is not 0 or 1 is `plan-only-check-unrun` (`major`), and the message names the fault. A workflow
the layout cannot resolve is already `workflow-unknown`, so R29 does not run for it.

`provenance-gate-no-reject-policy` (R30, `major`) is reported on `task <id>` when three things hold:
- one sentence of the task's `work` or `acceptance` joins a provenance verification (`verify_provenance`,
  or `provenance` followed within three words by gate, verif* or check) to `exit 0` / `exits 0`, or
  its `acceptanceCmd` runs one;
- the task or `authorityExtra` limits it to one job (`one job`, `one batch job`, `exactly one job`, any
  case);
- neither declares what happens to rejected records: no reject or unfound word followed in its clause
  by polic*, disposition, exclud*, drop*, listed, report*, allow* or tolera*, and no threshold such as
  `at least 45 of 50`, `at least 90%` or `<= 3 rejects`.

A model batch rarely verifies every record, so that gate cannot pass on the one job the task may run.
To clear the finding, declare a disposition, a threshold, or permission for a second job.

## What each tier cannot do

Tier 1 cannot tell a missing artifact from one already in the tree — that is tier 2. Tier 2 cannot
tell a legitimate regression guard from a vacuous gate: it reports the green/red split and the plan
must declare which is which.
