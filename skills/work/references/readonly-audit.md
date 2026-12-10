# Read-only audits — the agent team, the read-only path, the findings file

For a `readOnly` run: CLARIFY axis 7, where its team runs, and how Phase 5 reviews its findings.

## The agent-team axis — the tradeoff

The honest tradeoff: a team of communicating auditors covers more **cross-file**
surface than one lens reading alone, because its members can hand each other what they found. The
cost is that a team's findings are **correlated**, so the adjudication — the lens ruling each claim
`open|closed` with evidence — stays **outside** the team. Answering no is a real option; it costs
discovery breadth, not gate integrity. For where the team runs and how its findings reach the gate,
see *Where the agent team lives*.

## Where the agent team lives (not in `workflow.js`)

**A team cannot run inside `workflow.js`.** The workflow dispatcher unions a fixed disallow list
(`["SendUserMessage", "Agent", "Workflow"]`) into whatever `agentType` a leg names, so **`Agent` is
stripped from every workflow leg regardless of type**; `SendMessage` survives, so a leg can message
something that already exists but cannot create anything to talk to. So on a `readOnly` run where
CLARIFY answered yes to the team axis, the team runs **before** the Phase 4 dispatch and hands its
discoveries in as `priorFindings`. Discovery gets the team; the adjudication and the gate stay outside it.

It also cannot run in this session: the guard denies the `Agent` tool outside its allowlist
(`Explore`, `Plan`, `librarian`, `codex:rescue`, `statusline-setup`, `plugin-dev:*`), so named
teammates are only spawnable inside a farm-out child. Run it through `farm-team.sh`, with **one
`--expect` per teammate**:

```bash
# --cwd places the LEAD; --expect resolves against the CALLER's cwd, so keep those absolute.
bash ${CLAUDE_PLUGIN_ROOT}/skills/farm-out/scripts/farm-team.sh --cwd "$PWD" \
  --prompt-file "$PWD"/.work/<run-id>/team.txt \
  --expect "$PWD"/.work/<run-id>/findings/<lens>.json \
  --expect "$PWD"/.work/<run-id>/findings/<other-lens>.json
```

**The file is the record, the message is the signal.** Teammate delivery is not fully reliable
(`.claude/rules/agent-teams.md`), so each teammate writes **exactly one** file to
`.work/<run-id>/findings/<lens>.json` before going idle, holding a JSON array:

```json
[{ "title": "…", "severity": "critical|major|minor", "detail": "…", "file": "src/app.rs" }]
```

The lead concatenates `findings/*.json` into `priorFindings`, stamping each entry with a stable `id`
(the filename plus an index does) so the lens can rule on it by id across rounds, and an `ownerTask`
wherever the teammate named one. **A teammate that found nothing writes `[]`**: that is what makes
"found nothing" distinguishable from "died", and it is the whole reason the file exists rather than
the message.

**The file count is the runner's exit code, not the lead's diligence.** One `--expect` per teammate
makes `farm-team.sh` exit non-zero naming every findings file that is missing or empty. Do not start
Phase 4 on a non-zero exit — name the teammate to the user. Do not file the missing teammate as a
`priorFinding` either: the lens closes an entry only on evidence it can point at, and no evidence in
the tree can confirm a negative about an agent that is gone — so the entry would sit open forever,
failing every round for a reason no task can fix.

## The read-only path — review the findings file, not the tree

A `readOnly` run changes no files, so `-w` opens an empty diff and tuicr returns `unreviewed`, which
the verdict table in `SKILL.md` (Phase 5) calls *not approval*. So on a `readOnly` run the orchestrator **first writes
`.work/<run-id>/findings.md` from the object `workflow.js` returned**, then reviews that file:

```bash
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate.sh \
  --file .work/<run-id>/findings.md --no-update-check
```

The orchestrator writes it because **a Workflow script cannot**: its sandbox has no filesystem and no
Node API — the hooks are `agent`/`parallel`/`pipeline`/`log`/`phase`/`workflow`/`args`/`budget`.
(`human-review-gate.sh` forwards its args verbatim to tuicr, so `--file` needs no script change.)

`.work/` is gitignored, so this file does not survive the machine. **A findings document worth
keeping must be moved somewhere tracked** — say so to the user when the audit found anything.

## What the findings file must contain — transcription, not judgement

The agent writing this file is the agent that ran the audit. If it summarises in its own voice, the
audit becomes self-reported — exactly the pattern the gate exists to prevent, reintroduced one step
after the gate. So: counts come from `scoreTable` verbatim, findings from `findings[]` verbatim, the
verdict from `verdict`. **Organise; do not grade.**

| section | source | rule |
|---|---|---|
| verdict + one-line scope | `verdict`, `judged` | verbatim |
| coverage | `scoreTable`, including `lensesReported` and `lensMode` | Print counts verbatim; `lensesReported: 0` means unreviewed, not clean. Render null task/score dimensions as n/a. |
| rule verdicts | `ruleVerdicts` | Advisory evidence from the rule checks. |
| rules that failed | `rulesThatFailed` | Gate for rules failing above blockAt. |
| carried rulings | `carried[]` | Every id with status and evidence, closed entries included. |
| standing findings | `findings[]` | Fresh lens findings plus open carried claims, grouped by severity with owner task and location. |
| residue | `residue[]` when the freeze is enabled | Mark fresh blocking findings as reported but not gating this round; do not relabel them minor. |
| diagnoses and plan amendments | `routes[]`, `planFindings[]` | Failure → owner, cause and fix. Routes are empty on GREEN; plan-owned items require amending the dispatch spec and re-hashing. |
| positive dispositions | `dispositions[]` | Satisfied checks, not defects or gates. |
| problems | `problems[]` | Broken task or environment each leg named, by `leg`: reported, never gated. |
| mechanical | `mechanical[]` | Name, exit code and output. |
| advisory | `scores[]` | JS-computed scores and evidence; never gates. |
| task records | `implemented[]`, `verified[]`, `red[]` when present | Distinguish carried records from work judged this round; an audit dispatches none. |
| not checked | the plan's scope vs what actually ran | Explicit, not omitted. |
