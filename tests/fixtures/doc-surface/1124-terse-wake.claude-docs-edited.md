# The watcher's wake message is one line

## Context

Eddy (assistant session, 2026-11-24): the farm-out wake is too verbose. Keep everything about HOW it wakes (detached runs, `$.prompt.submit` once per run, framed, never `asUser`, the `notified:` store that survives reloads) and change only WHAT it says: `hooks/watch/runs.ts` `wakeText`, `spawnWake`, `verdictText`, `waitText`. Drop `toolCalls=`, `W=`, `missing=/orphaned=/rc=` detail, the `events:` path and the pasted report heads (HEAD\_FILES/HEAD\_LINES excerpts, and the head-reading path in `watcher.ts` `outcome()`, which nothing else uses). Paths stay full and absolute. The exact formats are the CONTRACT in T1's `work` below.

The red suite is placed by farm row `terse-wake-red-suite`: `hooks/mod-tests/watcher.test.ts`, `hooks/mod-tests/watcher-payload.test.ts`, `tests/farm-watch-runs.test.ts`, `tests/spawn-report.test.ts` — outside every writable path. (The first assertion edits in three of those files were made in the main thread before the repo's farmOutOnly guard flagged them; the farm row reviewed and completed them.)

Round 1 (lens, plan-routed): newline/length scrubbing of the farm, grind, work and WAIT wakes was pinned by no test, and the spawn branch still cut its report path at 300 characters. Closed by farm row `terse-wake-scrub-tests` (new tests in `tests/farm-watch-runs.test.ts`) and the ROUND 2 sentence in T1's work.

## Tasks

| id | name | writable | acceptance |
| --- | --- | --- | --- |
| T1 | one-line wake text in the watcher | `hooks/watch/runs.ts`, `hooks/watch/watcher.ts` | farm-watch-runs + spawn-report bun tests pass, incl. the mod-kit suite |

## Run sizing

Review lens:       criteria vs artifacts (every wake branch vs the contract), scope intent (how it wakes unchanged), security (events-file values pasted into the prompt), performance, test pins behaviour Mechanical checks: dev — `bash /home/eh/.claude/skills/workflows/skills/dev/scripts/check.sh --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md --test-cmd "bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts" --no-lint-cmd --no-build-cmd` Rule checks:       jev-dev-rules — `bun /home/eh/.claude/skills/workflows/skills/work/scripts/rule-check.ts --workflow dev --project-dir /home/eh/projects/workflows --plan /home/eh/projects/workflows/.planning/1124-terse-wake.md` Test-first:        T1 — `bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts`

## Tasks (generated from the dispatch block — read-only)

| id | name | writable paths | acceptance |
| --- | --- | --- | --- |
| T1 | one-line wake text in the watcher | `hooks/watch/runs.ts`, `hooks/watch/watcher.ts` | `bash scripts/test.sh ./tests/farm-watch-runs.test.ts ./tests/spawn-report.test.ts` passes, which includes the mod-kit suite (scripts/mod-test.sh) with watcher.test.ts and watcher-payload.test.ts. |
