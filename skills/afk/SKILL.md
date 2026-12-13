---
name: afk
description: "Use when the user says '/afk', 'afk', 'going to bed', 'I'm going to sleep', 'work autonomously', 'work on this overnight', 'don't ask me questions', 'while I'm away', or 'do whatever you think is best'. NOT for questions about overnight returns, rates or anything financial; NOT for asking how the mode works."
argument-hint: "[standing objective]"
user-invocable: true
allowed-tools: [Bash, Read, Edit, Write, Grep, Glob, CronCreate, CronList]
---

# afk — a standing mandate until the armed ceiling

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

!`bash ${CLAUDE_SKILL_DIR}/scripts/arm.sh "${CLAUDE_SESSION_ID}" "$ARGUMENTS"`

The line above armed (or declined to arm) the hold, and with it the afk driver for this session and
every hc descendant, when this skill loaded. Its output is the authority on what is armed; if it says
"Not armed", say so, do not arm by hand, and still follow steps 1-5: the wakes are then the only
keep-alive. Where it says children are not driven, no prompt is answered or queued: it waits.

**The afk policy, until the ceiling** — the time the armed line prints: 18:00 for a daytime /afk,
otherwise 09:00. The user is away. A hook answers this session's and every descendant's prompts from
their structured input, and its pick counts as the user's answer under this policy only:

- a question, not multiSelect, whose single `(Recommended)` option is tagged `[risk: none]`;
- a plan whose frontmatter says `afk-risk: none` and that passes plan-lint.

Everything else, every permission prompt included, is denied as queued and lands in the morning
report. Queued is not refused: never work around it; record it and continue with independent work.
Report each pick as the driver's, never as the user's approval.

Prefer deciding over asking: take the Recommended branch and state the choice in one line. When you
ask, end every option description with `[risk: <tag>[,<tag>...]]` from `none`, `push`, `tag`,
`release`, `delete`, `force`, `loosens-check`, `outward`, `money`, `needs-user`. Anything beyond
local, reversible work is not `none`; an untagged option is queued. Every plan carries `afk-risk:`
frontmatter from the same list, `needs-user` when the user must approve it.

1. **Wakes.** At the end of every turn while afk, CronCreate one wake with `recurring: false` and
   this prompt, fixed for the night: `and? (afk until <the stamp arm.sh printed>: <short objective>
   — run afk-drive scan; if the queue is empty, start the largest open item you can move without the
   user)`. Delay: 20–30 min when idle; the real wait when watching state the watcher cannot see (a
   cluster job); at least 20 min when waiting on a farm run or background command, which wake the
   session anyway. Once `date` is past the stamp, schedule no new wake. Once, at arm, also CronCreate
   the recurring backstop `7 */3 * * *` with the same prompt prefixed `first CronList; if a one-shot
   wake is pending, do nothing.` Each tick runs `afk-drive scan` first. State that changes overnight
   goes in the morning report, never in a cron prompt. While the user is away, never CronDelete:
   CronDelete is in `permissions.ask`, so the session blocks on a prompt nobody answers and no wake
   fires meanwhile. A one-shot deletes itself; the watcher drops the backstop once the stamp passes.
   An armed hold switches this project's output style to Proactive; its release or expiry restores it.
2. **Branches.** Take the Recommended one; ask only under the policy above.
3. **Commit locally.** Explicit paths. Never push, never delete data.
4. **Work the queue.** Everything queued or implied before sign-off, then the largest open item you found.
5. **Morning report** before the ceiling: what landed, what is blocked, what needs the user, and the
   output of `afk-drive report` verbatim.
6. **Release** is the user's: `afk-drive release`, then the hold step it prints, if any.

| About to | Why wrong | Do instead |
|---|---|---|
| End a turn announcing the next step | A check-less afk hold allows every stop, so nothing re-enters the session until the next tick | Take the step in the same turn |
| About to end a turn without scheduling the next wake | The one-shot chain breaks, and only the 3 h backstop wakes the session | CronCreate the `recurring: false` wake first, unless `date` is past the stamp |
| Launch a grind loop on this objective | A hold beside a grind deadlocks both | One driver per objective; the wakes cover the grind |
| CronDelete the backstop or a pending wake to change its prompt | The permission prompt blocks the session and silences every wake | Keep the prompt fixed; write state into the morning report |
| Answer a tick with "nothing new" / "no change" | That is the idle night this skill exists to prevent | Take step 4: start the largest open item |
| About to start a Bash command with `cd <dir>;` or splice quotes with `'"'"'` | Claude Code can show a permission prompt for these even in bypass mode, and nobody answers | Use absolute paths and `git -C`; pass long text through a file (`jq --rawfile`) |
| Press keys or send text into a child's terminal to answer it | The hook answers from structured input; typing is indistinguishable from the user, and a greyed prompt suggestion reads as typed text | Leave it to the hook; `afk-drive scan` records what it did not take |
