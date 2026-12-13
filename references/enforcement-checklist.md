# Enforcement Patterns Checklist

Reference for all 13 superpowers behavioral enforcement patterns. Use when creating, auditing, or improving workflows.

Source: [obra/superpowers](https://github.com/obra/superpowers)

---

## The 13 Patterns

### 1. Iron Laws

**When to use:** High-drift phases where shortcuts are tempting (implementation, verification).

**What it does:** Removes actions from the action space entirely. Not a penalty - an impossibility.

**Template:**
```markdown
## Iron Law: [short name]

**[The rule, stated once as a plain imperative.]** [One sentence: the reason, as the concrete harm when it is broken.]
```

No wrapper tag, no all-caps sentence and no "this is absolute" line: the heading marks it as an Iron Law, and the reason is what holds when an agent argues with the rule.

**Example** (`skills/dev`):
> "No implementation without a failing test first: code written before its test gets a test retrofitted to whatever it already does."

**Key insight:** An Iron Law works because it is direct and carries its reason. Hedged language ("try to", "should", "consider") makes it ignorable; shouting adds nothing the plain imperative and its reason do not.

---

### 2. Fact Rows (supersedes Rationalization Tables — v5.36.0)

**When to use:** Any phase with incident-learned knowledge the agent cannot derive from the rule itself.

**What it does:** States non-derivable facts (numbers, thresholds, named incidents, tool quirks, workflow mechanics) as declarative bullets, with the consequence of ignoring each framed as a property of the action in drive vocabulary (counterproductive / unhelpful / dishonest / incompetent).

**Why the format changed:** Excuse/reality "Rationalization Tables" targeted laziness-shaped failures of weaker models ("I'll check at the end"). Current-model failures are judgment-shaped — confident override of a step with fluent justification. Stating the fact and the consequence works on a model that was never tempted; arguing with a hypothetical excuse does not. The drive-aligned consequence survives — embedded in each fact, not as a standalone table.

**The litmus per row:** *could a strong model with no project history derive this from the rule itself?* If YES (persuasion, restatement), omit it — the rule statement carries it. If NO (incident-learned), keep it.

**Template:**
```markdown
### <Topic> Facts

- [Non-derivable fact — number / threshold / named incident / tool quirk].
  [Consequence of ignoring it, as a property of the action: "...is an unverified
  claim presented as fact — a form of dishonesty" / "...is the exact incompetence
  this step exists to prevent" / "...is counterproductive on its own terms".]
```

**Example** (ds-plan):
> - Unprofiled row estimates run 20–80% off in both directions (v12: s12 +18%, s34 −78%). The profile *changes* the plan; treating it as confirmation of what you already know is confidence the data has repeatedly falsified.

**Key insight:** Facts must come from *observed* failures (no speculative enforcement). A fact row that merely rephrases the rule is the old table wearing the new format — delete it.

**Legacy note:** Excuse/reality tables and standalone Drive-Aligned Framing tables in unconverted skills still count as present enforcement in audits (legacy format, LOW-severity convert note) — but never generate new ones.

---

### 3. Red Flags + STOP

**When to use:** Phases with clear wrong-path indicators.

**What it does:** Pattern interrupt. When the agent recognizes it's about to do X, it stops immediately.

**Template:**
```markdown
## Red Flags - STOP If You Catch Yourself:

| Action | Why Wrong | Do Instead |
|---|---|---|
| [observable wrong action] | [consequence] | [correct action] |
```

**Example** (`skills/dev`, CLARIFY):
> | About to explore codebase before asking questions | Codebase biases thinking toward existing patterns | Ask questions first, explore after |

**Key insight:** Red flags work on *actions*, not intentions. "About to X" is detectable; "thinking about X" is not.

---

### 4. Gate Functions

**When to use:** Phase transitions. Every phase should have an exit gate.

**What it does:** A phase exit is a command whose exit code decides it; a judgment is a calibrated Jev rule; a prose step sequence is neither.

**Template:**
```markdown
## Prerequisites
- [ ] [artifact] exists
- [ ] [artifact] contains [specific content]
- [ ] [command] produces [expected output]

## Gate: Exit [Phase Name]
Before proceeding to [next phase]:
- Exit: `[command]` exits 0
- Judgment: Jev rule `[rule-id]`
```

**Example** (dev-verify):
> Prerequisites: LEARNINGS.md contains test output, all tests pass, PLAN.md tasks complete

**Key insight:** Gates must be *programmatically verifiable*. "Quality is sufficient" is not a gate. "File X contains string Y" is a gate.

**If the gate is a HOOK, its OUTPUT must be valid for its event — or it is not a gate at all.**
A hook that emits a field its event does not accept has its **entire** payload rejected by the
harness (`Hook JSON output validation failed — (root): Invalid input`). It still runs, still
exits 0, prints nothing anyone sees, and its `deny` silently becomes an allow. Checking that the
hook exists, that its `command:` resolves, and that its `matcher` covers the step does **not**
catch this — all three pass on a hook that enforces nothing.

The three that keep recurring:
- top-level `decision` on `PreToolUse` (gates use `hookSpecificOutput.permissionDecision`)
- `hookSpecificOutput` on `PreCompact` / `SessionEnd` / `Notification`, which accept none
- `decision: "allow"` or an invented `{"result": "continue"}` / `"message"` — no event has these

Validate by EXECUTION, never by reading: `./scripts/check-hooks.sh` runs every wiring (from
`hooks/hooks.json` **and** every skill's `hooks:` frontmatter) against the per-event schema. See
workflow-creator Mode 2 **Step 3c**. Reading the hook is not enough — the invalid branch is
usually the *block* branch, which only a real payload reaches.

---

### 5. Flowcharts as Spec

**When to use:** Complex multi-step processes where text descriptions are ambiguous.

**What it does:** ASCII diagrams serve as the authoritative process definition, not just documentation.

**Template:**
```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Phase 1    │────→│  Phase 2    │────→│  Phase 3    │
│  [action]   │     │  [action]   │     │  [action]   │
└─────────────┘     └─────────────┘     └─────────────┘
       │                                       │
       │ [condition]                           │ [condition]
       ▼                                       ▼
┌─────────────┐                         ┌─────────────┐
│  Alt Path   │                         │  Loop Back  │
└─────────────┘                         └─────────────┘
```

**Example** (`skills/work`):
> CLARIFY → PLAN → GOAL → `workflow.js` (IMPLEMENT, then VERIFY ∥ MECHANICAL) → JS gate → HUMAN REVIEW, with FAIL routing back into a re-dispatch scoped to `tasksThatFlagged`

**Key insight:** The flowchart IS the spec. If the text and diagram disagree, the diagram wins.

---

### 6. Completion Checks

**When to use:** Implementation phases where work quality varies. Current models check their own work as they go, so the check belongs on the finished work, once.

**What it does:** One check of the finished work against written completion criteria, preferably an exit code; specific failures go back for a fix, with a retry limit.

**Template:**
```markdown
## Completion check

1. Complete work unit
2. Run [the command that settles the criteria]; where no command can, one independent review against [criteria]
3. If it fails, send the specific failures back, fix, re-run — at most [N] times
4. If the limit elapses without a pass, escalate to user.
5. If it passes, proceed.
```

**Example** (`skills/work`):
> Per-task implement → verify → fix, with `maxRounds` (default 3) enforced by `work-redispatch.sh`: the dispatch that would exceed it is refused with exit 4 and hands the run to human review

**Key insight:** Loops need iteration limits. Without limits, the agent can loop forever on edge cases.

---

### 7. Delete & Restart

**When to use:** Protocol violations where partial work is contaminated.

**What it does:** Nuclear option. Wrong-order work is deleted entirely, not patched.

**Template:**
```markdown
If you [violation], DELETE the [contaminated artifact] and START OVER. No exceptions.

Partial fixes to wrong-order work create worse outcomes than restarting.
```

**Example** (dev-tdd):
> "Wrote code before test? Delete the code. Write the failing test first. Then re-implement."

**Key insight:** This feels wasteful but prevents the subtle bugs that come from retrofitting tests to existing code.

---

### 8. Skill Dependencies

**When to use:** Multi-phase workflows where phases must execute in order.

**What it does:** Each phase skill explicitly reads and invokes the next phase, creating a chain.

**Template:** (relative to this skill's base directory)
```markdown
## Next Phase

After completing this phase, discover and read the next phase:Read `${CLAUDE_SKILL_DIR}/../../TARGET/SKILL.md` and follow its instructions. Then follow its instructions immediately.
```

**Example** (`skills/work`):
> The chain is not documented, it is executed: `work-dispatch.sh` runs the plan hash, goal
> composition and dispatch in one call, and `work-pending.sh` answers "is a dispatch owed?" so a
> session that lost its context can resume without re-deriving anything.

**Key insight:** Without explicit chaining, the agent will "finish" a phase and wait for instructions
instead of continuing the workflow. A phase boundary that is a function call cannot be waited at.

---

### 9. Stated Consequences

**When to use:** Every Iron Law and fact row.

**What it does:** Says, in plain words, what the user loses when the rule is skipped. The consequence is what holds when an agent argues with the rule; emphasis, capitals and "not helpful" labels add no information and make the register anxious.

**Example:**
> "Exit code 0 from the executor does not mean the cells succeeded — tracebacks live inside cell outputs, and the user opens a notebook that throws errors on first run."

**Anti-pattern:** "Skipping X is NOT HELPFUL", "This is not negotiable", "you choose YOUR comfort over the USER's outcome" — pressure without a fact.

**Delivery vehicle:** in the Iron Law sentence or the fact row itself, never a standalone table.

---

### 10. Trigger-Only Descriptions

**When to use:** All skill descriptions (YAML frontmatter).

**What it does:** Keeps the `description` field to trigger phrases only. Full process lives in the skill body.

**Template:**
```yaml
description: "This skill should be used when the user asks to '[trigger 1]', '[trigger 2]', '[trigger 3]', or [general trigger description]."
```

**Anti-pattern:**
```yaml
# BAD - Claude reads the summary and skips the body
description: "Design workflow by first reading philosophy, then interviewing user, then proposing phases..."
```

**Example** (`skills/dev`):
> description contains only trigger phrases like "build this feature", "implement X", "fix this bug properly"

**Key insight:** If the description contains a process summary, Claude follows the short summary instead of reading the detailed body. This is the single most common skill design mistake.

---

### 11. No Pause Between Tasks

**When to use:** Implementation and execution phases where momentum matters.

**What it does:** Prevents the agent from stopping to ask "should I continue?" between tasks.

**Template:**
```markdown
After completing task N, IMMEDIATELY start task N+1. Do NOT:
- Ask "should I continue?"
- Summarize what you just did
- Wait for confirmation

Pausing between tasks is procrastination disguised as courtesy.
```

**Example** (`skills/work`):
> The task graph is scheduled by `workflow.js`, so there is no between-task moment in which to pause: a ready task dispatches as soon as its dependencies land.

**Key insight:** Every pause is an opportunity for the agent to lose context or for the user to accidentally derail the workflow.

---

### 12. (Merged into Pattern #9)

Pattern #12 (Drive-Aligned Consequences) has been merged into Pattern #9 (Drive-Aligned Framing). The old Pattern #9 (Drive-Aligned Framing) was a special case of drive-aligned consequences targeting only the honesty drive. The merged pattern targets all five drives, ranked by strength, with helpfulness as the default.

---

### 13. Artifact Review Gates

**When to use:** Any phase that produces an artifact consumed by downstream phases (specs, plans, outlines).

**What it does:** Checks the artifact before any downstream phase touches it, with a computed check wherever the claim can be computed. Catches flaws at the document stage (minutes) instead of during implementation (hours).

**Template:**
```markdown
## Artifact Review Gate

After writing [ARTIFACT]:

1. Run the artifact's computed check (a lint, a schema, a command whose exit code settles it)
2. If it fails → fix the artifact and re-run the check, at most [N] times; then escalate to the user
3. Only for defects no check can compute: one fresh-subagent review against written criteria, once, advisory
4. If the check passes → proceed to next phase

**Iron Law:** No downstream phase without a checked artifact.
A bad spec that survives into exploration means exploring the wrong areas.
A bad plan that survives into implementation means building the wrong tasks.
```

**Example** (`skills/work`, plan → dispatch):
> Before a run is armed, `plan-lint.ts` scores the built args and `plan-preflight.ts` executes every
> `redCommand` and `mechanicalCheck` at baseline. A major or critical finding aborts with the run
> still armed. No agent reads the plan markdown looking for defects.

**Key insight:** Self-review of your own artifact is rubber-stamping — but so is a *judged* review of
a plan, which is where this pattern was originally applied. v6.0.0 replaced the plan-reviewer
subagent with a computed check for the reason in `~/.claude/CLAUDE.md` #9: an open-ended critique of
a document does not terminate, because the fix for round *n* adds text that round *n+1* finds real
new defects in. Where a claim about a plan can be computed, compute it; reserve a fresh-subagent
reviewer for artifacts whose defects genuinely cannot be.

**Chunking rule:** When an artifact exceeds ~15 discrete items (tasks, sections, requirements), break it into ordered chunks and review each separately. Monolithic review of large documents produces shallow feedback.

**Model tier guidance:** When dispatching implementation subagents from reviewed plans, match model capability to task complexity: cheap for mechanical (1-2 files), standard for integration (multi-file), capable for architecture/review.

---

## Enforcement Density Guide

Not all phases need equal enforcement. Match density to drift risk:

### High Enforcement (all patterns applicable)
- **Implementation phases** - Agent most tempted to skip tests, take shortcuts
- **Verification phases** - Agent most tempted to rubber-stamp

Recommended patterns: Iron Laws, Fact Rows (incident-grounded, with stated consequences), Gate Functions, Completion Checks, No Pause Between Tasks

### Medium Enforcement
- **Design phases** - Agent might drift but has less temptation to shortcut
- **Review phases** - Agent might be superficial without adversarial framing

Recommended patterns: Gate Functions, Red Flags (action-targeted)

### Low Enforcement
- **Brainstorm phases** - Creative freedom needed, but still need boundaries
- **Exploration phases** - Open-ended by design

Recommended patterns: Red Flags (to prevent premature commitment), Gate Functions (to ensure exploration is sufficient)

---

## Scoring Template

When auditing a workflow, score each phase against all 11 patterns:

| # | Pattern | Phase 1 | Phase 2 | ... | Phase N |
|---|---|---|---|---|---|
| 1 | Iron Laws | ✅ Present / ⚠️ Weak / ❌ Absent / ➖ N/A | | | |
| 2 | Fact Rows (or legacy Rationalization Tables) | | | | |
| 3 | Red Flags + STOP | | | | |
| 4 | Gate Functions | | | | |
| 5 | Flowcharts as Spec | | | | |
| 6 | Completion Checks | | | | |
| 7 | Delete & Restart | | | | |
| 8 | Skill Dependencies | | | | |
| 9 | Stated Consequences | | | | |
| 10 | Trigger-Only Descriptions | | | | |
| 11 | No Pause Between Tasks | | | | |
| 12 | *(Merged into #9)* | | | | |
| 13 | Artifact Review Gates | | | | |

**Critical gaps** = High-drift phase + Absent/Weak enforcement. Fix these first.
