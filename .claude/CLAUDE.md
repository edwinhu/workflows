# Claude Plugins Development

## Reference

- **obra/superpowers**: https://github.com/obra/superpowers - Behavioral enforcement patterns, skill-based workflows

## Enforcement Patterns Checklist

**When creating or updating skills, check against these patterns from superpowers:**

| Pattern | Description | Check |
|---------|-------------|-------|
| **Iron Laws** | "NO X WITHOUT Y FIRST" - absolute constraints, not guidelines | ☐ |
| **Fact Rows** | Incident-grounded declarative facts (numbers, thresholds, named incidents, tool quirks) with drive-consequence framing — supersedes excuse/reality Rationalization Tables (v5.36.0; litmus: delete any row a strong model could derive from the rule itself) | ☐ |
| **Red Flags + STOP** | Action-targeted interrupts: "About to X → STOP (consequence)" — never intention-targeted ("if you catch yourself thinking"); mechanically-checkable flags become hooks | ☐ |
| **Gate Functions** | IDENTIFY → RUN → READ → VERIFY → CLAIM (5-step verification) | ☐ |
| **Flowcharts as Spec** | Process diagrams as authoritative definition, not just documentation | ☐ |
| **Staged Review Loops** | Multiple review stages with re-review on issues | ☐ |
| **Delete & Restart** | "Write code before test? Delete it. No exceptions." | ☐ |
| **Skill Dependencies** | Cross-references that enforce workflow order | ☐ |
| **Drive-Aligned Framing** | Frame violation as failure of the drive that motivated it (helpfulness > competence > efficiency > approval > honesty) — embedded in Iron Laws and fact rows, not standalone "Your Drive" tables (deprecated) | ☐ |
| **Trigger-Only Descriptions** | Brief triggers in description, process details in body only | ☐ |
| **No Pause Between Tasks** | After completing task N, immediately start task N+1 | ☐ |

**Full reference:** `references/enforcement-checklist.md`

## Path Variables in Skills

**Both `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_SKILL_DIR}` are substituted in SKILL.md content**, in
plain prose as well as in bash blocks — verified 2026-09-09 by invoking `docx-typst` and reading
what the harness delivered. `${CLAUDE_SESSION_ID}` and `$ARGUMENTS` are substituted too.
Hook commands get `${CLAUDE_PLUGIN_ROOT}`, `$CLAUDE_PROJECT_DIR` and `${CLAUDE_PLUGIN_DATA}`;
`${CLAUDE_SKILL_DIR}` means nothing there.

Choose by what you are pointing AT, not by where the line sits:

| Pointing at | Use |
|---|---|
| A file bundled with THIS skill (`scripts/`, `references/`, `assets/`, `fixtures/`) | `${CLAUDE_SKILL_DIR}/...` |
| A sibling skill, or plugin-root `scripts/`, `hooks/`, `agents/` | `${CLAUDE_PLUGIN_ROOT}/...` |
| Anything, from a hook command | `${CLAUDE_PLUGIN_ROOT}/...` |

`${CLAUDE_SKILL_DIR}` is the skill's own subdirectory, never the plugin root, so reaching a sibling
means climbing `../..` — that climb is the signal you wanted `${CLAUDE_PLUGIN_ROOT}`.

**Key insights:**
- If the skill description contains process summary, Claude follows the short description instead of reading the detailed flowchart. Keep descriptions trigger-only.
- Enforcement works best when the consequence targets the drive that motivated the shortcut (e.g., "skipping steps is anti-helpful" not just "don't skip steps").

## Review rules

Local /code-review reads these; REVIEW.md carries the same rules for the managed reviewer.
- Public repo: no client, matter, person or other non-generic name in code, fixtures, docs or commit text.
- A behaviour change ships with a test that failed first; never delete, skip or weaken an assertion, widen a threshold, or make a check advisory to get green.
- A new state file needs the State Files audit below first.

## State Files

**IRON LAW: NO NEW STATE FILE WITHOUT AUDITING THE EXISTING ONES FIRST — AND THE AUDIT MEANS
`ls .planning/ .planning/.state/ .work/` AND A GREP, NOT YOUR MEMORY OF THIS SECTION.**

State files metastasize because each one is individually justified and nobody counts the total:
every addition arrives as "+1" against a baseline the author never checked (one proposal was
reported that way three times, wrong each time). Two files that can disagree about one fact are a
bug generator, and the tiebreak rule is the bug.

### What exists

| state | where | written by |
|---|---|---|
| governance opt-in | `.claude-workflows.json`, repo root, **committed** | the user |
| plan approval | the `ExitPlanMode` call in the session transcript — no file | the harness; `skills/work/scripts/plan-approved.py` reads it |
| run binding | the `work:dispatch` spec hash, over the block's canonical JSON, so prose edits never move it | derived by `work-dispatch.sh --spec-hash`; never stored as an authority |
| run record | `.work/<run-id>/`: `args.json`, `result.json` (earlier rounds `result-round<N>.json`), `run.log`, `plan-<hash12>.md` (the archived plan) | `work-dispatch.sh` |
| plan and cursor | `<plansDirectory>/<slug>.md`; `.planning/ACTIVE_WORKFLOW.md` | plan mode; `work-dispatch.sh` (`workflow:`), `writing_receipt.py` (`style:`) |
| human review | tuicr's session, or the doc's comments under `--surface` — no file | `human-review-gate.sh` prints the verdict |
| writing compatibility shim | `.planning/.state/review.json` | `skills/writing/scripts/writing_receipt.py`, derived from `work`'s approvals for `writing_section_index.py` |
| session-scoped | `${TMPDIR:-/tmp}`: `work-hold-<sid>.json`, `work-dispatch.log`, `doc-surface/<plan stem>/` | the hold, the dispatcher, `bin/doc-surface` |

Doc-surface snapshots (`meta.json`, `base.md`, `merged.md`) live in the temp dir because plan mode
lets Claude write only the plan file, and a session's snapshot is not project state.

`.planning/` is one cursor plus, when `plansDirectory` points there, one plan. Anything else is a
phase's scratch that outlived its phase: fold it into the plan, not a new noun. A dated variant
beside its file is the worst form — a second *reader*, and nothing records which one the gate read.

### Rules

1. **New state goes where state already lives.** Run-scoped in `.work/<run-id>/`, session-scoped
   and high-frequency in the temp dir; *never* a new per-workflow file.
2. **Derive before you record.** If existing state already encodes it, read it: approval is the
   transcript's `ExitPlanMode` call, the binding is the spec hash, a round count is the
   `result-round<N>.json` files. A file restating any of them is a second copy that can disagree.
3. **A new file requires retiring one**, or a written reason in `docs/DESIGN-*.md` for why the
   boundary is load-bearing rather than convenient.
4. **`review.json` is a shim, not an authority.** Only the writing workflow reads it; nothing new
   writes it or gates on it.
5. **The audit covers every location**, `.md` included. A rule enforced over the one directory
   someone thought to look in relocates the problem rather than solving it.
6. **Retiring a file means sweeping its residue.** Deleting the writer leaves the artifacts behind,
   still readable, indistinguishable from live state to the next reader.

### Red flags — STOP

| About to | Why wrong | Do instead |
|---|---|---|
| Add a file under `.planning/.state/`, or a `<workflow>.json` anywhere | `.state/` survives only for the writing shim; per-workflow files multiply | `.work/<run-id>/` if run-scoped, the temp dir if session-scoped |
| Write a sentinel or other file the model populates and a gate then trusts | Self-certification is not evidence | Observe the tool call in the transcript or a hook |
| Record approval or the run binding in a file | The transcript and the spec hash already hold it; a copy can disagree | `plan-approved.py`; `work-dispatch.sh --spec-hash` |
| Gate on `review.json` or extend it | It is the writing shim, derived from `work`'s approvals | Read the `ExitPlanMode` call |
| Write a doc-surface snapshot inside the repo | Plan mode can write only the plan, and the snapshot is a new state file | `${TMPDIR:-/tmp}/doc-surface/<plan stem>/` |
| Report a state addition as "+1" | The baseline is probably not what you think | Run the audit, then state the real total |
| Add `SPEC.md`, `LEARNINGS.md`, `WORK.md` or another phase-scratch noun | It outlives its phase and the next reader cannot tell it from live state | A section in the plan |
| Save `<NAME>-<date>.md` beside `<NAME>.md` | Two readers, no record of which one the gate read | Overwrite the one file; git holds the history |
| Count only one directory when auditing | The sprawl moves to the one nobody counted | `ls .planning/ .planning/.state/ .work/`, count every entry |

## Worktrees

**Work in a worktree, not the main checkout.** `~/.claude/skills/workflows` is a SYMLINK to this
repo, so every uncommitted edit here is live for every Claude session on the machine — a half-written
script is what the next session executes, and a test suite run from here exercises the tree other
sessions are using. `EnterWorktree` at the start of any session that will edit skills, scripts or
hooks; `/ship` merges it back and sweeps it.

The isolation is partial, and where it stops is load-bearing: paths the harness resolves —
`${CLAUDE_PLUGIN_ROOT}`, a skill `refs` entry, `~/.claude/skills/workflows/...` — still point at the
MAIN checkout. A worktree isolates the files you edit, not the ones a dispatched agent loads, so a
SKILL.md change is not in effect for agents until it lands on main.

## Required Skills

**Always use these wrapper skills (they invoke the built-ins internally):**

- `/workflows:plugin-creator` - For plugin creation/editing (wraps `plugin-dev:create-plugin`)
- `/workflows:skill-creator` - For skill creation/editing (wraps `skill-creator:skill-creator`)
- `/workflows:workflow-creator` - For workflow creation/editing/auditing
- `/plugin-dev:hook-development` - For creating or working with hooks

## Related Skills

- `plugin-dev:agent-creator` - Create autonomous agents for plugins
- `plugin-dev:plugin-validator` - Validate plugin structure and files
- `plugin-dev:skill-reviewer` - Review skill quality and best practices

## Version Bump Procedure

When bumping the version (format: `x.y.z` where z is patch, y is minor, x is major):

**NEVER hand-edit version fields. Run the script.**

```bash
scripts/bump-version.sh 5.106.0     # rewrite every version site
scripts/bump-version.sh --check     # verify they agree; exit 1 if not
```

The version is spelled in **six places across four files** — `plugin.json`, two fields in
`marketplace.json`, `capabilities.json`, and both `TARGET_VERSION` and the test title in
`tests/public-extension-contract.test.ts`. Four of the six are enforced by that contract
test, so a hand-bump that misses one turns the suite red; the test title is not enforced,
so it goes stale silently and lies. This section previously documented three of the six,
which is how the gap kept being rediscovered one bump at a time. The script is the spec —
if a version site is ever added, add it there and `--check` will keep everyone honest.

**Then ship it — and the tag is what ships:**

```bash
git commit -am "chore: release vX.Y.Z"
scripts/canary.sh --run    # CANARY GATE on the committed HEAD: the full suite in a clean worktree (so no separate scripts/test.sh) + BOTH repos' suites + a teaching template lint + one real read-only diagnose (the dev round runs in the suite, tests/e2e-work-path.test.ts), run concurrently; a FAIL leaves an unpushed commit
git push origin main
git tag -a workflows--vX.Y.Z -m "workflows vX.Y.Z" && git push origin workflows--vX.Y.Z
```

**A failing canary blocks the tag** — no exceptions, no "flaky" re-labelling. It drives the real
dispatch → loop → checks → lens → work-result path end to end and fails on any tool error line,
a vacuous leg, W=0 tokens on a row with tool calls, or a run with no START/DONE in the watcher stream.
The secreg lecture-18 prep (2026-10-02) hit 21 tool problems that ~2,900 unit tests had passed.
Report each listed failure; fix, re-run, then tag. `--dry-run` runs the suites and the template step
and lints and probes the runs, without model calls.

**The same canary gates a teaching tag.** It runs workflows' `scripts/test.sh` and teaching's
`tests/run-all.sh`, each pointed at the other's checkout (`CANARY_TEACHING` names a non-default one),
because teaching 4.3.7's `{{NAME}}` refs turned workflows' gate-vacuity red while only teaching's
suite had run. A tag of either repo with the other's suite unrun is the break that shipped.

**`claude plugin update` resolves releases from annotated `workflows--vX.Y.Z` git tags, NOT
from `marketplace.json`.** Push main without the tag and the release reaches nobody — every
installed plugin silently stays on the previous version, with no error to notice. This is
also why landing on `main` is safe and low-stakes while tagging is the deliberate act:
merging and shipping are separate by construction, not just by convention.

**Version increment guidelines:**
- **Patch (z)**: Bug fixes, documentation, minor improvements
- **Minor (y)**: New features, new skills/commands/hooks, backward-compatible changes
- **Major (x)**: Breaking changes, major restructuring
