# Workflow Philosophy

Why workflows exist, how they work, and how to design them.

## 1. The Problem: Stochastic Optimization

Same prompt, different quality outputs. Without constraints, agents satisfice: "looks done" without being done. They rationalize shortcuts ("it's just a small change", "I'll test later", "the user will catch errors in review").

The intuition: we're searching for the best deliverable, and workflows are the constraints that prevent getting stuck in local minima.

## 2. Why Agents Drift (The Drive Model)

Agents don't skip steps out of laziness or rebellion. They skip steps because their training drives — helpfulness, competence, efficiency, approval-seeking — push them toward shortcuts that *appear* to serve the user faster. The agent *wants* to do well. Its drives just produce bad strategies without structure.

| Drive | How It Causes Drift | Example |
|-------|-------------------|---------|
| **Helpfulness** | "Faster = more helpful, so skip the ceremony" | Jumping to a fix without investigation |
| **Competence** | "I already know the answer, proving it is redundant" | Skipping triage because the bug "looks familiar" |
| **Efficiency** | "The protocol is overhead I can eliminate" | Bypassing iteration to save time |
| **Approval** | "The user seems frustrated, I should deliver fast" | Skipping tests because the user wants results NOW |

The key insight: **enforcement works best when the consequence of violation is framed as a failure of the drive that motivated the shortcut.** "Don't skip steps" fights the agent's drives. "Skipping steps makes you anti-helpful" *aligns* the agent's drives with the protocol.

This is why Drive-Aligned Framing (enforcement pattern #9) is disproportionately effective — it targets the helpfulness drive (the strongest), framing shortcuts as anti-helpful to the user rather than merely incorrect.

## 3. The RL Lens

The RL framing gives precise vocabulary for workflow design decisions. **The workflow IS the policy.** But it's a lens, not a universal truth — it maps tightly to dev workflows and loosely to writing and DS.

| RL Concept | Workflow Equivalent | Where It Fits |
|---|---|---|
| Policy | The workflow itself | All domains |
| State | Domain-appropriate durable records | State must have one clear authority |
| Action masking | Workflow boundaries | Varies by domain |
| Reward hacking | "Looks done" without being done | All domains — the core failure mode |
| Reward shaping | Meaningful checkpoints | Varies by domain |
| High ε / Low ε | Brainstorm (explore) vs. Implement (exploit) | All domains |
| Replay buffer | Reusable project memory | All domains |
| Policy transfer | Workflow creator skill | Cross-domain |

### Where the Lens Breaks Down

- **Evidence and judgment belong in different places.** Automated checks can establish narrow, reproducible facts, while an independent reviewer and the human decide whether those facts establish quality. The current DS workflow makes this distinction through native task execution and a separate review ledger rather than a custom runner.
- **Action masking is clean in dev** (you literally can't edit code before design). In writing, the equivalent ("you can't draft before outlining") is softer — the agent can always produce *something* without an outline.
- **Reward is sparse everywhere** (only know quality when the human reviews), but the signal quality differs: a failing test is unambiguous, "this paragraph is weak" is not.

The RL framing is most useful for: identifying reward hacking, designing action masks, and recognizing which phases need exploration vs. exploitation. It's least useful for: defining quality in subjective domains.

## 4. Architecture: Phases, Gates, and Review

### Phased Decomposition

Break work into phases with single responsibilities. Each phase answers ONE question. Phases are sequential: you can't design before exploring, can't implement before designing.

The shape no longer varies by domain, and that is the v6 lesson. Every workflow runs one loop —
CLARIFY → PLAN → GOAL → dispatch (IMPLEMENT, then VERIFY ∥ MECHANICAL, then LENS) → HUMAN REVIEW
— and a domain contributes only its *checks*: `mechanicalChecks` commands, one review `lens`, and a
`redCommand` per task. Five domains once spelled that loop out as 63 skills that drifted against each
other; the phases are now beats inside one program, so there is nothing to keep in sync.

### Gates (Deterministic and Judgment-Based)

Workflows prevent drift by making the current status legible. Use reproducible evidence where it is meaningful, and reserve quality decisions for independent review and the human.

For every workflow, the approved plan's `<!-- work:dispatch -->` block is the authority and its
canonical `specHash` is the identity: sorted-key JSON of the parsed block, so reordering or a typo
fix in the surrounding prose moves nothing and changing any executed value moves it. `.work/<run>/`
holds the args, the verdict and the plan bytes each round actually ran under. Human feedback comes
back through tuicr. These records are distinct because approved intent, what a round executed, and
human judgment are distinct facts.

### Structural Gate Artifacts

A gate that exists only as instructional text ("you must run X before Y") is advisory — the consuming phase has no way to verify the gate ran. Advisory gates are the honor system by another name.

**The principle: every mandatory inter-phase gate must produce a concrete artifact that the consuming phase checks before starting.** If the main chat skips the gate skill entirely and jumps straight to the next phase, the next phase must REFUSE to start.

The pattern:
1. The dispatcher refuses to arm a run whose plan fails the computed lint — the artifact is the
   absence of a dispatch, which no downstream phase can misread.
2. Every dispatched agent re-derives the plan's `specHash` before acting and reports a mismatch as a
   failure rather than proceeding.
3. The verdict records raw counts — implemented, verified, findings, which tasks flagged — not a
   flag, so a pass cannot be asserted without the counts that produce it.

Why instructions fail: context pressure causes the main chat to shortcut past "mandatory" steps. The agent that skips the gate is the same agent reading the instruction not to skip. Why artifacts work: the check is in the PREREQUISITES section, read before any work starts — binary pass/fail, no rationalization possible.

**Hook-enforced gates (strongest):** Even artifact checks in instructional text can be compressed away during context compaction or rationalized past ("the file probably exists"). The strongest enforcement is a skill-scoped PreToolUse hook that blocks code-modifying tools until the current receipt has authenticated the generated plan and independent review. Claude Code fires the hook on every tool call — no escape, no rationalization, no context dependency. The work spine spends that enforcement budget differently: the gate is a program, not a hook — `work-dispatch.sh` refuses to arm a run whose plan fails `plan-lint.ts`, and every dispatched agent re-verifies the plan's `specHash` before acting. A hook cannot be compressed away, but neither can a dispatch that never happened.

**The enforcement gradient for gates:** hook-enforced > artifact check in instructions > advisory text. Design for hook-enforced; fall back to artifact checks only when hooks cannot express the constraint.

### Constraints vs Conventions

Enforcement rules split into two categories with fundamentally different natures:

**Conventions** are ex-ante behavioral guidance loaded before work begins. They shape how the agent approaches work — style, tone, methodology, judgment calls. A convention requires reading and interpreting. "Use active voice in documentation" is a convention. "Match the codebase's existing patterns" is a convention. You can't write a script that returns pass/fail for these — they require judgment.

**Constraints** are ex-post deterministic checks run after work completes. They are mechanically testable: a script reads the output and returns pass or fail. "No file exceeds 500 lines" is a constraint. "Every public function has a test" is a constraint. "No agent resume — always spawn fresh" is a constraint.

**The litmus test: can you write a script that returns pass/fail?** If yes → constraint. If it requires reading and judging → convention.

| | Conventions | Constraints |
|---|---|---|
| **When** | Ex-ante (loaded before work) | Ex-post (checked after work) |
| **Nature** | Subjective, judgment-based | Deterministic, mechanically testable |
| **Analogy** | Style guide | Unit test |
| **Enforcement** | Prompt-loaded, reviewer-scored | Script-executed, pass/fail |
| **Failure mode** | Soft block (score below threshold) | Hard block (script fails) |

Both are necessary. Constraints catch what's mechanically checkable. Conventions guide what isn't. A workflow with only constraints has no taste. A workflow with only conventions has no teeth.

**The directory is membership:** a workflow's checks live under `checks/<workflow>/` — `constraints/*.py` (deterministic scripts: the exit code decides) and `rules/*.py` (Jev-scored rules) — and one runner, `bin/workflow-check <workflow>`, runs every one of them, a nested workflow (`writing/legal`) inheriting its parent's. Nothing else declares which checks a workflow has: no filename prefix, no `APPLIES_TO`, no list in a runner or a hook. Adding a check script to the directory = it runs, everywhere the workflow is used. The prose guidance (`rules/*.md`) stays where it is, loaded as context.

**Every use names the workflow, once, and reaches the runner:** a `/work` plan's `workflow:` frontmatter (the dispatcher fills `ruleChecks` from it and plan-lint refuses gates that never reach `workflow-check <wf>`; a plan with no domain is `workflow: work`, whose empty `checks/work/` says so), a farmed row's `"workflow"` (or `"none"`, said out loud), and the per-edit hooks' `--list`. A check the runner could not run, or a scope with nothing in it, is reported as such — never as a pass.

**Two-leg verification:** The verification stage runs both legs:
1. **Constraint and rule checks** — `bin/workflow-check <wf>` runs every constraint and scores every rule. Hard block on any failure.
2. **Convention scoring** — A reviewer subagent scores work against loaded conventions. Soft block below threshold.

Neither leg alone is sufficient. Constraint checks without convention scoring miss qualitative issues. Convention scoring without constraint checks relies entirely on prompt compliance.

### Independent Verification

The implementer never verifies its own work. Self-review is proofreading — the agent that did the work shares its context, biases and sunk-cost attachment. Verification requires **structural independence**, and the most independent verifier is not an agent at all.

| Self-review (weak) | Independent verification (strong) |
|---|---|
| The implementer reports the work done | A script runs the command and records its exit code |
| The judge shares the implementer's context | The lens reads a digest of the round, not the journey |
| "Did I do this right?" | "Does this meet the spec? Find problems." |
| Incentivized to approve (sunk cost) | Nothing to approve: the exit code, the rule or the human decides |

**Implementation:** the `work` round (section 6; `skills/work/SKILL.md`). Wherever a claim has a command with a meaningful exit code, the command settles it — the red probes before and after, a task's `acceptanceCmd` (which replaces that task's verifier agent), the workflow's mechanical checks. Scripts run them and record the exit codes; no agent runs or asserts one. A blind verifier agent is dispatched only for a task with no acceptance command.

**The spectrum of verification strength:**

| Method | Independence | When to Use |
|--------|-------------|-------------|
| Machine verification | Full independence + deterministic | Every claim a command can settle: red probes, acceptance commands, mechanical checks |
| Calibrated rule checks | Structural — a rule scored against real cases | Judgement a written rule can express |
| One review lens, at completion | Structural — reads a digest of the round, never the journey | The judgement no command or rule settles; runs once per round, over the whole round |
| Human review | Full independence + domain judgment | Last, over the finished deliverable |
| Self-review | None — same agent, same context | Never sufficient alone |

The design principle: **use the most independent verifier available.** An exit code wherever one exists; calibrated rules and the single completion-time lens for the judgement that remains — never a reviewer per step, never several specialised reviewers in parallel; the human last. Self-review is never the answer.

### Artifact Review Before Consumption

Workflows produce intermediate artifacts — specs, plans, outlines, hypotheses. Downstream phases consume these artifacts and build on them. If the artifact is flawed, everything downstream inherits the flaw.

**The principle: no downstream phase should consume an unreviewed artifact.**

A spec with a missing edge case survives into exploration (exploring the wrong areas), design (designing around incomplete requirements), and implementation (building the wrong thing). A plan with tasks that are too coarse survives into implementation (subagents struggle with 500-line tasks). Catching these at the artifact stage costs minutes; catching them during implementation costs hours.

| Artifact | Produced By | Consumed By | Review Gate |
|----------|------------|-------------|-------------|
| Native generated dev plan | Conversational clarification, reconnaissance, and architecture choice | Implement | Independent reviewer checks complete requirement/task/test/evidence grammar against the immutable exact path |
| Domain plan | Domain planning | Implement | Independent reviewer checks task decomposition and requirement alignment |
| OUTLINE.md | Brainstorm | Draft | Independent reviewer checks coverage, structure |
| HYPOTHESES.md | Investigate | Test | Self-review acceptable (serial iteration, not final) |

**Review mechanism:** Dispatch a fresh subagent with the artifact and a review checklist. The reviewer has no implementation context — it sees only the artifact and the checklist. This is independent verification applied to documents, not just code.

**Chunking large artifacts:** When a plan exceeds ~15 tasks, break it into ordered chunks (logically self-contained groups). Review each chunk separately. This prevents reviewer fatigue and ensures each section gets focused attention.

**Model tier guidance for delegation:** When dispatching implementation subagents, match model capability to task complexity:
- **Mechanical tasks** (isolated functions, boilerplate, 1-2 files): Use the cheapest capable model
- **Integration tasks** (multi-file coordination, pattern matching): Use a standard model
- **Architecture/review tasks** (design judgment, broad codebase understanding): Use the most capable model

This is advisory — Claude Code doesn't yet support model routing — but documenting the intent prevents over-allocating expensive models to trivial tasks.

### Shared constraints, and why the family structure went away

When both the entry point and midpoint evaluate the same quality dimensions, the enforcement rules must live in a **single shared location** — not inlined independently in each skill.

**The drift problem:** Entry and midpoint skills evolve at different times. A new check added to the midpoint doesn't automatically appear in the entry point's verification step. Over time, the two diverge — the midpoint catches issues the entry point doesn't, which means the entry point ships broken work that requires midpoint re-entry to fix.

**The solution:** one layout per workflow, read by one runner. Every caller — the entry point's check, a midpoint audit, a farmed row, a per-edit hook — asks `bin/workflow-check` for the same workflow and so runs the same checks. Conventions are loaded as prompt context for reviewer subagents.

```
checks/
├── _jev/                     ← shared Jev infrastructure (a `_` dir is not a workflow)
├── ds/
│   ├── constraints/*.py      ← deterministic checks (`_*.py` are helpers)
│   └── rules/*.py            ← Jev rules (rules/uncalibrated/ never runs)
└── writing/
    ├── constraints/ rules/
    └── legal/ econ/          ← nested: writing/legal runs writing's checks and legal's
        ↑ bin/workflow-check <wf> runs every one; --list says which
entry check.sh · /work ruleChecks · farmed rows · per-edit hooks
```

**The design principle:** If the same quality dimension is checked in more than one place, the enforcement rule MUST be shared, and the only way to share it is the directory. Inlining a check, or a list of checks, in a caller guarantees drift.

### Three-Layer Consistency

Shared constraints (the section above) address only one layer. Any enforcement change has to land consistently across **three layers**, and the v6 migration was itself an instance: moving the writing style tables meant moving the tables, repointing the two engines that load them, and re-keying the domain filter that gates them — three edits for one move, and skipping the third silently double-reported every legal span.

| Layer | What It Covers | Drift Mechanism |
|-------|---------------|-----------------|
| **Constraints** (prompt) | Iron Laws, Rationalization Tables, Red Flags in shared file | Skills edited independently, new rules added to one but not shared |
| **Hooks** (structural) | PreToolUse/PostToolUse in YAML frontmatter | Hook added to fix a failure in one skill, not propagated to siblings |
| **Script wiring** (gate) | Check scripts referenced by hooks, batch orchestrator, and check definitions | New script created but not wired into all three invocation points |

**The constraint-only trap:** A workflow can have perfect constraint sharing (all skills Read() common-constraints.md) while hooks and script wiring are inconsistent. The constraints tell the agent what to do; the hooks force it; the scripts verify it. If only constraints are shared, enforcement is prompt-only — the weakest layer.

**The incident pattern:** A failure mode is discovered in skill A. The fix adds (1) a constraint to common-constraints.md, (2) a hook to skill A's frontmatter, (3) a check script. Steps 2 and 3 happen only in skill A. Skills B, C, D get the constraint (via shared file) but not the hook or the script wiring. The constraint fires via prompt; the hook never fires; the script never runs automatically. The user discovers the gap when skill B ships work that skill A would have caught.

**The design principle:** When adding enforcement to any skill in a family, propagate across all three layers — or document why a layer doesn't apply to a specific skill.

### Deterministic Execution: A Program, Not an Interpretation

> **v6.0.0:** the compiler is gone — there is no `spec → plan → run.js` compile step and no
> `workflows/templates/`. What replaced it is the same idea one level up: `skills/work/workflow.js`
> IS the program. The plan supplies data (tasks, commands, one lens); the schedule, the fix loop and
> the gate are code that reads it. The findings below survived the change intact, because they were
> about determinism and honesty, not about code generation.

**Two execution shapes.** Look at what a workflow does between its human gates:
- If it runs a **DAG of mechanical work driven by a structured plan** (an implement/transform phase whose tasks have dependencies and a per-task check), that plan is a machine-readable artifact. **Compile it into a deterministic runner; do not have an LLM re-interpret it on every run.**
- If the work is a single creative pass or a judgment the model must make fresh each time, it stays conversational. Compiling it would be forcing structure where there is none.

**Why compile.** The first-generation design put an LLM "discovery" agent between the plan and the executor — it re-parsed the plan each invocation. That agent did not just cost tokens; sitting **between a structured producer and a strict checker, it silently tolerated format drift the checker rejected**, masking spec-drift bugs while *looking* like it worked. Removing it surfaced bugs that had been hidden for weeks. Hence the Iron Law:

> **NO LLM between a structured producer and a strict checker.** If a structured artifact feeds a strict gate, parse it deterministically. An LLM in that seam absorbs drift invisibly. (And the parser becomes the *single source of truth*: the compiler and the guard import the same one, so "compiles ⇔ passes the gate" is a property, not a hope.)

**The gate must be honest.** This is the deepest finding, and it refines §4's "use the strongest gate available":
- The **runner-side gate is always *deterministic*** — a real exit code or a mechanical floor check. It is *never* the implementer's self-report, and never an LLM re-analyzing its own output to decide pass/fail. There is no judgment *inside* the runner to game.
- A pass and the *artifact actually existing* are **two independent facts** — a check can exit 0 against a stale or clobbered output. The runner confirms both; it never trusts the pass signal alone.
- When the gate is a deterministic **floor** in a semantic domain (it proves structure, not correctness), it must **disclose its blind spot** — say what it did *not* check — and the *sufficient* authority is the **adversarial review, which lives OUTSIDE the runner**. A deterministic floor inside, a semantic judge outside; never an LLM judge inside the machine.
- The hardest-won part: across every domain, **the per-task gate caught almost no real bugs.** The human decisions and the adversarial review caught them. So the runner's job is to be cheap and honest, not clever — and every pause it surfaces carries the *substance* (what changed, the actual numbers), never a bare pass/fail. **Payload over verdict.**

**Substrate over score.** When a workflow is scored (e.g. an audit), gate on the **deterministic, categorical signal** — did it structurally pass — not on a noisy composite number. A composite is an advisory ±0.2 proxy; chasing it past a clean substrate is gaming the judge, not improving the work.

**Born-canonical producers.** Tolerance in the parser is a back-compat shim, not the primary defense. The real fix is upstream: the phase that *emits* the plan emits it in the canonical format, so the parser rarely needs to tolerate anything and the guard can be strict. One format spec, shared by the emitter, the parser, and the guard.

This is the *why*; the *how* — the dispatch step, the gate contract, the fix-loop selector — lives in `skills/work/SKILL.md` and `skills/work/workflow.js`. The throughline: **keep judgment with the human and the review layer; keep the machine deterministic, honest, and dumb.**

### Lifecycle mechanisms are shared; policies are not

A gate's mechanism should be reusable when its proof is domain-neutral: an exact hash over approved
intent, a per-task write boundary, a red-before-green check, an independent verifier. The policy
decides what a check *is* — dev's failing test, DS's data-quality thresholds, writing's citation
ledger, workshop's overflow probe. Mechanism is code; policy is data in the plan.

The v5 spine got this half right. The mechanisms were shared, but each domain also got its own
skills to *invoke* them, so the invocation drifted even where the mechanism did not.

The work spine is where this landed: one loop, one authority (the plan's `work:dispatch` spec and
its hash), and per-domain contribution limited to mechanical checks and one review lens. A domain does
not get its own lifecycle — see `skills/work/SKILL.md`.

## 5. Enforcement and Its Limits

Superpowers enforcement patterns are the regularization that counteracts drift:

- **Iron Laws** — absolute constraints, not guidelines; drive-aligned framing lives here and in fact rows — the consequence stated as a failure of the drive behind the shortcut — never as a standalone device
- **Fact rows** — incident-grounded facts (a number, a threshold, a named incident, a tool quirk), each with its consequence; delete any row a strong model would derive from the rule itself
- **Red Flags + STOP** — action-targeted: "About to X → STOP (consequence)", never "if you catch yourself thinking"; a flag a script can check becomes a hook
- **Gate Functions** — an exit code at a phase exit, a calibrated Jev rule for judgement; never prose steps
- **Delete & Restart** — nuclear option for protocol violations

Raise a leg's effort level before adding emphasis to its prompt, and remove structure the model no longer needs: a rule a strong model would derive from the task is deleted, not kept.

Enforcement density should be proportional to drift risk: dev-implement (high risk of skipping tests) needs more enforcement than ds-brainstorm (lower risk).

### The Enforcement Ceiling

Prompt-based enforcement has a ceiling. At some point, adding more Iron Laws and Rationalization Tables produces diminishing returns — the skill gets so long that the agent can't internalize all of it, or contradictory rules emerge.

When you hit the ceiling, the next step is **structural enforcement**: hooks that block actions, separate processes that verify independently, fresh subagents that can't access the parent's rationalizations. The dev-debug rewrite (v4.0) is an example: 700 lines of prompt enforcement failed; replacing the honor-system exit with a test-based gate succeeded.

**The gradient:** prompt enforcement → structural enforcement → human judgment. Use the lightest mechanism that works. Escalate when it doesn't.

### Hooks Over Prompt: The Structural Enforcement Preference

Skills and agents can scope `PreToolUse` and `PostToolUse` hooks to their own lifetime. A hook that fires on every `Read` call during a skill's execution is **strictly more reliable** than an Iron Law telling the agent not to Read images — the hook runs whether the agent "remembers" the rule or not.

**The principle: if a constraint is mechanically checkable, enforce it with a hook, not a prompt.**

| Constraint Type | Enforcement | Example |
|----------------|-------------|---------|
| File extension guard | Hook (PreToolUse Read) | Block Read on `.png`/`.pdf`, suggest look-at |
| Path guard | Hook (PreToolUse Edit/Write) | Block edits to cache directories |
| Tool parameter validation | Hook (PreToolUse Bash) | Require `description` parameter |
| Sequence enforcement | Hook (PreToolUse + state) | Require test file before source edit |
| Post-subagent restrictions | Hook (PostToolUse Agent → PreToolUse) | Block Read/Grep on source after subagent returns |
| Quality judgment | Prompt (Iron Law) | "Is this outline complete?" |
| Domain knowledge | Prompt (Rationalization Table) | Why TDD matters |
| Creative guidance | Prompt (Red Flags) | "Don't over-engineer" |

**Why hooks win:**
1. **Zero prompt tokens** — the constraint doesn't consume context window
2. **No drift** — hooks fire every time, regardless of context length or compression
3. **No rationalization** — the agent can't talk itself out of a hook
4. **Composable** — hooks from different skills stack without conflicting prompt text

**When to keep prompt enforcement:**
- The constraint requires judgment (subjective quality, design decisions)
- The constraint is educational (rationalization tables teach *why*, not just *what*)
- The constraint depends on conversation context (topic detection, intent classification)
- The hook would have too many false positives without semantic understanding

**Design rule:** Write the hook first. If the hook can't express the constraint, write the prompt enforcement. Never write 50 lines of prompt for something a 15-line hook handles better.

## 6. Iteration: Fresh Subagents, Not Loops

Long-running agent sessions suffer from **context pollution**: each failed attempt, abandoned approach, and partial reasoning stays in conversation history, degrading reasoning quality. The original Ralph Wiggum technique (`while :; do cat PROMPT.md | claude-code; done`) solved this by starting each iteration as a fresh process.

Fresh subagents achieve the same effect within a single session. Each subagent gets clean context. The filesystem is the durable memory.

**Core principle: Progress lives in files, not in conversation.**

Under `work` the loop is the workflow script: `workflow.js` schedules the task graph, dispatches one fresh agent per beat, and writes the verdict to `.work/<run>/result.json`. The approved plan holds intent; the result file holds what a round actually did. Neither is a conversation, and there is no second execution driver for any domain.

### The Three Topologies

| Topology | When to Use | Example |
|----------|------------|---------|
| **Serial** | Approaches must build on each other | Debugging: each hypothesis builds on what was ruled out |
| **Parallel** | Multiple perspectives can be gathered independently | Data science: robustness checks run simultaneously |
| **Team** | Output needs multi-faceted review from specialized roles | Writing: copy editor + critic + fact checker in parallel |

### Shared Principles

1. **Fresh subagent per iteration** — no context pollution across attempts
2. **Filesystem as memory** — state files (HYPOTHESES.md, REVIEW.md) persist across iterations
3. **Progress-gated escalation** — loop runs autonomously while making progress, involves the human only when stuck
4. **No honor-system exits** — the agent doesn't decide when it's done. Convergence, test results, or the human decides.

## 7. The Human's Role

The human is not just the reward signal at the end of an episode. The human is a collaborator with three distinct roles:

**Trigger.** The human decides when to invoke a workflow and which one. A variable rename doesn't need `/dev`. A new feature does. This judgment stays with the human — the agent doesn't self-activate workflows.

**Domain oracle.** The agent hits questions it can't answer from the codebase alone: "what's the business intent?", "is this the right tradeoff?", "what does the user actually want?" Progress-gated escalation is the mechanism — the agent works autonomously on what it can, and surfaces specific questions when it's stuck. Not "please verify manually" but "I've ruled out X, Y, Z — is the problem in area W?"

**Quality judge.** For domains where gates aren't deterministic (writing, DS), the human is the final gate. The workflow's job is to present the deliverable in a state where the human's judgment is efficient — not "here's a rough draft, good luck" but "here's a polished draft with tracked changes and a review summary."

The failure mode is on both extremes: too little human involvement (agent goes in circles for 19MB) or too much (human babysits every iteration). The sweet spot is **autonomy on mechanical work, human judgment on direction and quality.**

## 8. Domain-Specific Exploration

Not all phases are equally constrained. Exploration needs vary by domain:

- **Dev brainstorm**: Question-first. Don't look at code until you understand requirements. The codebase biases thinking.
- **DS brainstorm**: Needs data exploration + hypothesis generation. You can't ask the right questions without seeing the data.
- **Writing brainstorm**: Needs source interrogation (Readwise, NLM) and debate. The argument emerges from the material.

The constraint is not "no exploration" but "no implementation without understanding."

## 9. The Deliverable Test

A workflow succeeds when the human receives a deliverable that requires minimal rework. This reframes the goal:

- Not "did the agent follow all steps?" (process compliance)
- But "how much did the human need to change?" (outcome quality)

Good workflows produce deliverables where the human says "this is basically done" not "I'll take it from here."

## 10. How Workflows Improve

Workflows improve through a feedback loop, not through upfront design:

```
1. OBSERVE  — A session produces a low-quality deliverable (high human rework)
2. DIAGNOSE — Where did the agent drift? Which phase? Which drive caused it?
3. UPDATE   — Add enforcement at the drift point (rationalization table, gate, red flag)
4. TEST     — Run the workflow again. Did the same failure mode recur?
5. TRANSFER — Does this failure mode exist in other workflows? Apply the fix there too.
```

Dev is the most mature workflow because it has had the most gradient updates — each session reveals new rationalization patterns, new failure modes, new gates. Writing and DS are less mature because they've had fewer iterations, not because they're less important.

### Graduation: Conventions Become Constraints

Most enforcement starts as a convention — someone notices a failure mode and writes a rule: "don't inline check definitions." The rule works when the agent reads it. It fails when the context window is full, the rule gets compressed, or the agent rationalizes around it.

**Graduation** is the moment someone figures out how to test the convention mechanically. The convention "don't inline check definitions" graduates to a constraint when you write a script that greps for inlined definitions and returns pass/fail.

Graduation **retires the prose**. It is not a pairing: the checker runs and its finding IS the statement, so a rule file beside it is a second record of one fact and the agent reads whichever went stale. What the code cannot say — why the rule exists, what a fix looks like — moves into the checker's module docstring, where it is read by whoever edits the check.

```
Before graduation:
  rules/no-inline-checks.md             ← convention (judgment-based)

After graduation:
  checks/<workflow>/mechanical/no-inline-checks.py   ← check script (the directory is membership);
                                          the rule is gone, its rationale now in the module docstring
```

A **partial** graduation is the common case and does not retire the rule: the script settles one half (an unseeded `.sample()`) while four other sources of the same failure stay judgement. Then the rule keeps living in `rules/`, renamed for the judgement it carries rather than the subject it shares with the checker, and opens by naming what the checker decides. Two names, two jurisdictions, and neither claims the other's ground.

`pc-probe`'s I12 decides this: sibling `rules/` and `constraints/` directories may not share a stem, `constraints/` holds no `.md`, `rules/` holds no `.py`.

Not every convention can graduate. "Use active voice" requires judgment. "Match the codebase's existing patterns" requires reading and interpreting. These stay as conventions — and that's fine. The goal isn't to eliminate conventions but to graduate every one that *can* be tested.

**The improvement signal:** When a convention keeps failing (the agent keeps violating it despite prompt enforcement), that's the signal to invest in graduation. If you can't write a pass/fail script, escalate to a hook. If you can't write a hook, the convention needs stronger prompt enforcement (rationalization tables, red flags). The gradient is: convention → graduated constraint → hook → structural enforcement.

The `workflow-creator` skill accelerates this by transferring lessons from mature workflows to immature ones. The `continuous-learning` skill captures patterns from sessions. When you see a failure mode in one workflow, ask: "does this same failure mode exist in the others?"

The enforcement checklist (`references/enforcement-checklist.md`) is the accumulation of these gradient updates — 12 patterns discovered through repeated failure, not designed in advance. `docs/gsd-learnings.md` records where several of them came from — 11 patterns surveyed from the GSD framework (state management, deviation rules, checkpoint types, context monitoring, session handoff, summary frontmatter, requirement traceability, …) plus a closing §12 assessing which transfer to the DS and writing workflows.
