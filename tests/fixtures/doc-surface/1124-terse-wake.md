---
workflow: dev
---

# The watcher's wake message is one line

## Context

Eddy (assistant session, 2026-11-24): the farm-out wake is too verbose. Keep everything about HOW it wakes (detached runs, `$.prompt.submit` once per run, framed, never `asUser`, the `notified:` store that survives reloads) and change only WHAT it says: `hooks/watch/runs.ts` `wakeText`, `spawnWake`, `verdictText`, `waitText`. Drop `toolCalls=`, `W=`, `missing=/orphaned=/rc=` detail, the `events:` path and the pasted report heads (HEAD_FILES/HEAD_LINES excerpts, and the head-reading path in `watcher.ts` `outcome()`, which nothing else uses). Paths stay full. The exact formats are the CONTRACT in T1's `work` below.

The red suite is placed by farm row `terse-wake-red-suite`: `hooks/mod-tests/watcher.test.ts`, `hooks/mod-tests/watcher-payload.test.ts`, `tests/farm-watch-runs.test.ts`, `tests/spawn-report.test.ts` — outside every writable path. (The first assertion edits in three of those files were made in the main thread before the repo's farmOutOnly guard flagged them; the farm row reviewed and completed them.)

Round 1 (lens, plan-routed): newline/length scrubbing of the farm, grind, work and WAIT wakes was pinned by no test, and the spawn branch still cut its report path at 300 characters. Closed by farm row `terse-wake-scrub-tests` (new tests in `tests/farm-watch-runs.test.ts`) and the ROUND 2 sentence in T1's work.

## Tasks

| id | name | writable | acceptance |
|---|---|---|---|
| T1 | one-line wake text in the watcher | `hooks/watch/runs.ts`, `hooks/watch/watcher.ts` | farm-watch-runs + spawn-report bun tests pass, incl. the mod-kit suite |

## Run sizing
Review lens:       criteria vs artifacts (every wake branch vs the contract), scope intent (how it wakes unchanged), security (events-file values pasted into the prompt), performance, test pins behaviour
Mechanical checks: dev — `bash /home/eh/.claude/skills/workflows/skills/dev/scripts/check.sh --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md --test-cmd "bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts" --no-lint-cmd --no-build-cmd`
Rule checks:       jev-dev-rules — `bun /home/eh/.claude/skills/workflows/skills/work/scripts/rule-check.ts --workflow dev --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md`
Test-first:        T1 — `bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts`

<!-- work:dispatch
{
  "runId": "1124-terse-wake",
  "projectDir": "/home/eh/projects/workflows",
  "goalTurns": 6,
  "args": {
    "projectDir": "/home/eh/projects/workflows",
    "goal": "Every watcher wake (finished or GONE farm/grind run, work loop or round, spawned-session report, grind WAIT) is one line naming the run, its outcome, elapsed time and the FULL path to read next, with no W=/toolCalls=/rc= stats, no events: path and no pasted report text, while how the watcher wakes is unchanged.",
    "goalCheck": "bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts",
    "scaffoldPaths": [
      "hooks/mod-tests/watcher.test.ts",
      "hooks/mod-tests/watcher-payload.test.ts",
      "tests/farm-watch-runs.test.ts",
      "tests/spawn-report.test.ts"
    ],
    "tasks": [
      {
        "id": "T1",
        "name": "one-line wake text in the watcher",
        "work": "Make every wake the watcher submits ONE terse line, changing only WHAT it says, never HOW it wakes (detached runs, $.prompt.submit once per run, the notified: store, never asUser: untouched). In hooks/watch/runs.ts rewrite wakeText, spawnWake, verdictText and waitText to the contract below; delete headText, HEAD_FILES, HEAD_LINES, HEAD_WIDTH, ArtifactHead and Outcome.heads. Per-path MISSING/STALE words need per-artifact facts: extend classify() minimally (e.g. a View field listing the missing and the stale artifacts, computed with the same present/stale rule it already uses) and keep runs.ts pure (no I/O). In hooks/watch/watcher.ts drop outcome()'s artifact-reading loop and the HEAD_FILES/ArtifactHead imports (outcome() still reads a finished work loop's result.json and nothing else), and fix the header comment (line 4: a finished run's wake names its report path and, for a work loop, its verdict; never the report text). The table() and statusLine() output stays as it is. CONTRACT:\nEvery wake text the watcher submits (hooks/watch/runs.ts wakeText, waitText; spawn branch) is ONE line:\nno '\\n', no `W=`, no `toolCalls=`, no `rc=`/`missing=`/`orphaned=` detail, no `events:` path, no\n`--- <path>, first N lines ---` excerpt header, and never any text read from a report file. Paths are FULL,\nnever abbreviated with an ellipsis. Separator between segments is ` · ` (U+00B7 with spaces).\n<elapsed> is runs.ts elapsed(now - startedMs) (e.g. 43m, 7m, 72h43m, 1m).\n\nfarm row, finished (state done):\n  `farm <label>: <status>, <elapsed> · report <path>[ WORD][, <path>[ WORD]]...`\n  status = v.done.status (ok|fail); when done with no DONE line (artifact landed): `done (no DONE line)`.\n  WORD after a path: `MISSING` (absent/empty) or `STALE` (older than START); nothing when present.\n  No artifacts at all: drop the ` · report ...` segment.\nfarm row, GONE:\n  `farm <label>: GONE after <elapsed> (no DONE line) · expected <path> missing|stale[, <path> missing|stale]`\n  No artifacts: `farm <label>: GONE after <elapsed> (no DONE line)`.\ngrind loop (label already reads `grind <journal basename>`):\n  finished: `<label>: <status>, <elapsed> · journal <journal path>`   e.g. `grind j.jsonl: done, 72h43m · journal /w/j.jsonl`\n  GONE:     `<label>: GONE after <elapsed> (no DONE line) · journal <journal path>`\n  waitText: `<label>: waiting, <n> gate waits · <why or \"(the gate printed nothing)\"> · status: bash <script or grind.sh> status --journal <journal>`\nwork loop (finished):\n  `work <run dir basename>: [<VERDICT>, ]exit <code> (<LOOP_EXITS meaning or \"see loop.log\">), <elapsed> · result <runDir>/result.json`\n  VERDICT present only when the watcher read result.json (outcome.resultJson !== undefined):\n  `PASS` / `FAIL` from overallPass (unwrapping `.result` as today), else `result.json unreadable`.\nwork round (finished): `work <basename>: round <v.done.status or \"done\">, <elapsed> · result <runDir>/result.json`\nwork loop/round GONE: `work <basename>: GONE after <elapsed> (no DONE line) · expected <runDir>/result.json missing`\nspawned session:\n  done: `spawn <label>: <OUTCOME> · <summary> · report <out path>`  (label/outcome/summary/out sanitised by oneLine as today)\n  no DONE line: `spawn <label>: incomplete report (no DONE line)`\n\nRemoved: headText, HEAD_FILES, HEAD_LINES, HEAD_WIDTH, ArtifactHead, Outcome.heads, and watcher.ts outcome()'s\nartifact-reading loop (outcome() still reads a finished work loop's result.json). How the watcher wakes is unchanged.\nThe red suite is hooks/mod-tests/watcher.test.ts, hooks/mod-tests/watcher-payload.test.ts, tests/farm-watch-runs.test.ts and tests/spawn-report.test.ts — read them first; you may not edit them. ROUND 2: the spawn wake's report path must be whole like every other path (fullPath, never cut at SPAWN_FIELD_MAX); the describe block 'event-file values cannot break the one-line wake' in tests/farm-watch-runs.test.ts pins that and the newline/length scrubbing of the farm, grind, work and WAIT wakes.",
        "writablePaths": [
          "hooks/watch/runs.ts",
          "hooks/watch/watcher.ts"
        ],
        "acceptance": "`bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts` passes, which includes the mod-kit suite (scripts/mod-test.sh) with watcher.test.ts and watcher-payload.test.ts.",
        "acceptanceCmd": "bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts",
        "redCommand": "bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts",
        "refs": [
          "/home/eh/.claude/skills/workflows/skills/dev/references/tdd.md",
          "/home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md"
        ]
      }
    ],
    "mechanicalChecks": [
      {
        "name": "dev",
        "cmd": "bash /home/eh/.claude/skills/workflows/skills/dev/scripts/check.sh --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md --test-cmd \"bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts\" --no-lint-cmd --no-build-cmd"
      }
    ],
    "ruleChecks": {
      "name": "jev-dev-rules",
      "cmd": "bun /home/eh/.claude/skills/workflows/skills/work/scripts/rule-check.ts --workflow dev --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md"
    },
    "lens": {
      "agentType": "Explore",
      "refs": [
        "/home/eh/.claude/skills/workflows/skills/dev/references/lens-security.md",
        "/home/eh/.claude/skills/workflows/skills/dev/references/lens-performance.md",
        "/home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md"
      ],
      "prompt": "Judge the change in the working tree against the approved plan and the goal. CHECKLIST, every item in scope on every run: (1) CRITERIA vs ARTIFACTS — for each success criterion in the plan and goal, is there an artifact in the tree that satisfies it? Missing or partial satisfaction is a finding, CRITICAL where the deliverable cannot stand without it. Check every wake branch in hooks/watch/runs.ts (farm done/GONE, grind done/GONE/WAIT, work loop, work round, work GONE, spawn done/incomplete) against the CONTRACT in the task: one line, full paths, no W=/toolCalls=/rc=/events:/excerpt. (2) SCOPE intent — path containment is check.sh scope leg, so do not re-derive it; judge only unrequested features and silently skipped plan items; HOW the watcher wakes (watcher.ts wake(), store keys, submit) must be unchanged. The four test files are the pre-placed red suite, not scope creep. (3) SECURITY of the changed code, against the finding classes in the first ref — read it in full first. The wake is pasted into the session prompt: any events-file value (label, status, summary, path) that can inject a newline or unbounded text is the surface. A finding names file, line and the concrete vector. Pre-existing defects this change did not introduce are out of scope. (4) PERFORMANCE — against the second ref, read in full first; wakeText/classify run every 15 s tick; a finding states Big-O over an input that grows. (5) TEST PINS BEHAVIOUR: does the red suite assert the one-line format and the absence of the dropped stats, not an incidental property? A test that would stay green with the behaviour removed is a MAJOR finding. Severity is MAJOR at minimum for all five. MODE — RED (a task was flagged or a mechanical check failed): diagnose EVERY failure in the digest and route it, naming cause and fix, to the task id whose writablePaths own the file, or to plan when no task can own the fix. MODE — GREEN: one open-ended pass over the whole checklist, each finding with an ownerTask. In both modes, rule every carried finding open or closed against evidence you actually read; silence leaves it open."
    },
    "authorityExtra": "TDD RULE — no implementation before a genuine RED observation.\nWrite the smallest real test that exercises the production path this task names, run it, and read the output. Accept RED only when it fails for the intended MISSING BEHAVIOUR — never a syntax error, an import error, a broken fixture, an unavailable dependency, or an unrelated failure elsewhere in the suite. If you implemented before observing RED, delete the implementation and restart the task; a test written beside its fix passes whether or not it ever exercised the defect.\nA test must do what the user does. Exercising an alternate protocol or transport, or inspecting source and logs instead of runtime behaviour, is not evidence for a task whose acceptance names a user-visible result.\nYour task redCommand is executed by probes outside your control, before and after you work. A self-reported RED is not evidence and never was.\nRules: /home/eh/.claude/skills/workflows/skills/dev/references/tdd.md and /home/eh/.claude/skills/workflows/skills/dev/references/writing-good-tests.md govern every task — read the latter IN FULL before writing a test.\nThe red tests in hooks/mod-tests/watcher.test.ts, hooks/mod-tests/watcher-payload.test.ts, tests/farm-watch-runs.test.ts and tests/spawn-report.test.ts are the contract and are outside your writable paths: never edit them. Never touch or delete anything under $TMPDIR/farm-events. Do not commit, stage or push.",
    "verifierAgentType": "Explore"
  }
}
-->
