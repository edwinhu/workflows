---
workflow: dev
---

# Project commands run without the work round's baseline

## Context

work-checks.sh exports WORK_RUN_BASELINE (the run's baseline tree sha) to every mechanical check, so
check.sh's own legs (scope, dev-gate) judge only what the run changed. The variable also reaches the
PROJECT's commands: legcount_cmd in skills/work/scripts/leg-counts.sh runs --test-cmd, --lint-cmd and
--build-cmd in a subshell that inherits it. Teaching's suite spawns its checkers in temp git repos,
and those honour the variable (teaching checks/_teaching/added_lines.py:48), so "lines added over
HEAD" read nothing and 15 tests (jev-exam-rules EX-*, checks-residue-notes american-english and
recap-questions) failed only inside a work round; outside one the same 22 pass.

Fix: legcount_cmd runs its command with WORK_RUN_BASELINE unset. Every legcount_cmd caller runs a
project command or the plugin's own suite (dev, ds and workshop check.sh); the baseline-reading legs
call legcount_run directly and keep it.

The red test already exists, written by farm row baseline-red-suite: one test at the end of
skills/dev/scripts/check.test.ts, outside every writable path.

## Tasks

| id | name | writable | acceptance |
|---|---|---|---|
| T1 | legcount_cmd unsets the baseline | skills/work/scripts/leg-counts.sh | the dev check.sh suite passes |

## Run sizing
Review lens:       criteria vs artifacts, scope intent, security, performance, test pins behaviour
Mechanical checks: dev — the dev check.sh over the dev, ds, workshop check suites and the leg-counts suite
Rule checks:       jev-dev-rules — rule-check.ts --workflow dev
Test-first:        T1 — the dev check.sh suite filtered to WORK_RUN_BASELINE

<!-- work:dispatch
{
  "runId": "1015-project-cmd-no-baseline",
  "projectDir": "/home/eh/projects/workflows",
  "goalTurns": 6,
  "args": {
    "projectDir": "/home/eh/projects/workflows",
    "goal": "The project commands check.sh runs (test, lint, build) never see WORK_RUN_BASELINE, while check.sh's own scope and dev-gate legs still do.",
    "goalSettledBy": ["red:T1", "mechanical:dev", "lens"],
    "tasks": [
      {
        "id": "T1",
        "name": "legcount_cmd unsets the baseline",
        "work": "In skills/work/scripts/leg-counts.sh, make legcount_cmd run its command with WORK_RUN_BASELINE unset inside the existing subshell (the parent shell keeps it, so legs that call legcount_run directly — scope, dev-gate, workflow-check — still receive it). Add one comment clause saying why: the variable is for check.sh's own legs, and a project suite that spawns checkers in temp repos reads nothing added under it. Change nothing else. The red test is the last test in skills/dev/scripts/check.test.ts — read it first; you may not edit it.",
        "writablePaths": ["skills/work/scripts/leg-counts.sh"],
        "acceptance": "bun test ./skills/dev/scripts/check.test.ts passes, including the WORK_RUN_BASELINE test, and the ds and workshop check suites and leg-counts suite stay green.",
        "acceptanceCmd": "bun test ./skills/dev/scripts/check.test.ts",
        "redCommand": "bun test ./skills/dev/scripts/check.test.ts -t WORK_RUN_BASELINE",
        "refs": [
          "/home/eh/.claude/skills/workflows/skills/dev/references/tdd.md",
          "/home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md"
        ]
      }
    ],
    "mechanicalChecks": [
      {
        "name": "dev",
        "cmd": "bash /home/eh/.claude/skills/workflows/skills/dev/scripts/check.sh --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1015-project-cmd-no-baseline.md --test-cmd \"bash scripts/test.sh ./skills/dev/scripts/check.test.ts ./skills/ds/scripts/ ./skills/workshop/scripts/ ./skills/work/scripts/leg-counts.test.ts\" --no-lint-cmd --no-build-cmd"
      }
    ],
    "ruleChecks": {
      "name": "jev-dev-rules",
      "cmd": "bun /home/eh/.claude/skills/workflows/skills/work/scripts/rule-check.ts --workflow dev --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1015-project-cmd-no-baseline.md"
    },
    "lens": {
      "agentType": "Explore",
      "refs": [
        "/home/eh/.claude/skills/workflows/skills/dev/references/lens-security.md",
        "/home/eh/.claude/skills/workflows/skills/dev/references/lens-performance.md",
        "/home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md"
      ],
      "prompt": "Judge the change in the working tree against the approved plan and the goal. CHECKLIST, every item in scope on every run: (1) CRITERIA vs ARTIFACTS — for each success criterion in the plan and goal, is there an artifact in the tree that satisfies it? Missing or partial satisfaction is a finding, CRITICAL where the deliverable cannot stand without it. In particular: does every leg that should still read the baseline (scope, dev-gate, and any workflow-check or rule-check leg in the dev, ds, writing and workshop check.sh files) still receive WORK_RUN_BASELINE? Read each caller of legcount_cmd and legcount_run to decide. (2) SCOPE intent — path containment is check.sh's scope leg; judge only unrequested features and silently skipped plan items. Other sessions have uncommitted edits in docs/DESIGN-routing.md, scripts/lib/, skills/farm-out, skills/look-at, several tests/route*.test.ts, hooks/work-hold.ts, tests/work-hold-judge-facts.test.ts, skills/work/scripts/plan-lint.ts, skills/work/scripts/plan-lint.test.ts and skills/work/SKILL.md; those are NOT this run's and are not findings. (3) SECURITY of the changed code against the first ref, read in full first; a finding states the concrete vector. (4) PERFORMANCE against the second ref, read in full first. (5) TEST PINS BEHAVIOUR: does the red test assert the behaviour its acceptance names? A test that would stay green with the behaviour removed is MAJOR. Severity is MAJOR at minimum for all five. MODE — RED (a task was flagged or a mechanical check failed): diagnose EVERY failure in the digest and route it, naming cause and fix, to the task id whose writablePaths own the file, or to 'plan' when no task can own the fix. MODE — GREEN (everything passed): make one open-ended pass over the whole checklist and report each finding with an ownerTask. In both modes, rule every carried finding open or closed against evidence you actually read; silence leaves it open."
    },
    "authorityExtra": "TDD RULE — no implementation before a genuine RED observation.\nWrite the smallest real test that exercises the production path this task names, run it, and read the output. Accept RED only when it fails for the intended MISSING BEHAVIOUR — never a syntax error, an import error, a broken fixture, an unavailable dependency, or an unrelated failure elsewhere in the suite. If you implemented before observing RED, delete the implementation and restart the task; a test written beside its fix passes whether or not it ever exercised the defect.\nA test must do what the user does. Exercising an alternate protocol or transport, or inspecting source and logs instead of runtime behaviour, is not evidence for a task whose acceptance names a user-visible result.\nYour task's redCommand is executed by probes outside your control, before and after you work. A self-reported RED is not evidence and never was.\nRules: /home/eh/.claude/skills/workflows/skills/dev/references/tdd.md and /home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md govern every task — read the latter IN FULL before writing a test.\nThe red test in skills/dev/scripts/check.test.ts is the contract and is outside your writable paths: never edit it.",
    "verifierAgentType": "Explore"
  }
}
-->
