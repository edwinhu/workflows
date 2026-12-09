#!/usr/bin/env bash
# One advisory review pass over a written plan, by the folder's reviewProvider.
#
#   plan-review.sh <plan.md> [--project-dir D]    D defaults to $PWD; the .claude-workflows.json walk starts there
#
# With reviewProvider P set (scripts/lib/workflows_config.py), runs ONE read-only farm.sh --tasks row
# (kind review, provider P, so route.ts picks P's review candidate) in the foreground and prints
# `plan-review: findings <path>`, a markdown file under $TMPDIR. Unset: prints
# `plan-review: no reviewProvider set` and exits 0. Never a gate, and never re-run on its own output:
# a prose review does not converge. Exit 2 = called wrong or a bad config value; otherwise farm.sh's code.
#   WORK_FARM=PATH   farm.sh override (tests)
#
#   plan-review.sh --grind --prompt-file F --check CMD [--gate CMD] --journal J
#                  --phase launch|periodic|stall [--iter I] [--project-dir D]
# The same one advisory row over a grind loop: launch reviews the prompt, check and gate; periodic
# and stall review the journal for convergence. Findings under $TMPDIR/plan-review/, keyed by the
# journal path, phase and iteration. The reviewer reads the check's source and never runs it.
set -uo pipefail

SKILL=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PLUGIN_ROOT=$(cd "$SKILL/../.." && pwd)
FARM=${WORK_FARM:-}
if [ -z "$FARM" ]; then
  if [ -f "$SKILL/../farm-out/scripts/farm.sh" ]; then FARM="$SKILL/../farm-out/scripts/farm.sh"
  else FARM="$HOME/.claude/skills/workflows/skills/farm-out/scripts/farm.sh"; fi
fi

usage() {
  echo "usage: plan-review.sh <plan.md> [--project-dir D]" >&2
  echo "       plan-review.sh --grind --prompt-file F --check CMD [--gate CMD] --journal J --phase launch|periodic|stall [--iter I] [--project-dir D]" >&2
  exit 2
}
plan="" proj=$PWD grind="" pf="" check="" gate="" journal="" phase="" iter=0 gflag=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project-dir) [ $# -ge 2 ] || usage; proj=$2; shift 2 ;;
    --grind) grind=1; shift ;;
    --prompt-file) [ $# -ge 2 ] || usage; pf=$2; gflag=1; shift 2 ;;
    --check) [ $# -ge 2 ] || usage; check=$2; gflag=1; shift 2 ;;
    --gate) [ $# -ge 2 ] || usage; gate=$2; gflag=1; shift 2 ;;
    --journal) [ $# -ge 2 ] || usage; journal=$2; gflag=1; shift 2 ;;
    --phase) [ $# -ge 2 ] || usage; phase=$2; gflag=1; shift 2 ;;
    --iter) [ $# -ge 2 ] || usage; iter=$2; gflag=1; shift 2 ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) usage ;;
    *) [ -z "$plan" ] || usage; plan=$1; shift ;;
  esac
done
if [ -n "$grind" ]; then
  [ -z "$plan" ] || usage
  [ -n "$pf" ] && [ -n "$check" ] && [ -n "$journal" ] || usage
  case "$phase" in launch|periodic|stall) ;; *) usage ;; esac
  case "$iter" in ''|*[!0-9]*) usage ;; esac
  [ -r "$pf" ] || { echo "plan-review: no such prompt file: $pf" >&2; exit 2; }
  pf=$(realpath "$pf"); journal=$(realpath -m "$journal")
else
  [ -z "$gflag" ] || usage
  [ -n "$plan" ] || usage
  [ -f "$plan" ] || { echo "plan-review: no such plan: $plan" >&2; exit 2; }
  plan=$(realpath "$plan")
fi
[ -d "$proj" ] || { echo "plan-review: no such project dir: $proj" >&2; exit 2; }
proj=$(realpath "$proj")

cfg=$(python3 "$PLUGIN_ROOT/scripts/lib/workflows_config.py" get reviewProvider --start "$proj") || exit 2
provider=$(jq -r '.value // empty' <<<"$cfg")
if [ -z "$provider" ]; then echo "plan-review: no reviewProvider set"; exit 0; fi
cfg_file=$(jq -r '.file' <<<"$cfg")

dir="${TMPDIR:-/tmp}/plan-review"
mkdir -p "$dir" || exit 1
if [ -n "$grind" ]; then
  out="$dir/grind-$(printf %s "$journal" | cksum | cut -d' ' -f1)-$phase-$iter.md"
else
  out="$dir/$(basename "$plan" .md)-$(printf %s "$plan" | cksum | cut -d' ' -f1).md"
fi
rm -f "$out"
tasks=$(mktemp "$dir/tasks.XXXXXX.json") || exit 1
trap 'rm -f "$tasks"' EXIT

# The script files a command names: the reviewer reads their source, since the command line alone
# cannot show whether a check can pass vacuously.
named_files() {
  local w; local -a words
  read -ra words <<<"$1"
  for w in "${words[@]}"; do [ -f "$w" ] && printf '  %s\n' "$(realpath "$w")"; done
}

if [ -n "$grind" ]; then
  files=$( { named_files "$check"; [ -z "$gate" ] || named_files "$gate"; } | sort -u)
  inputs="Prompt file (handed to every iteration): $pf
Check command (exit 0 ends the loop as done; nothing else does): $check
Gate command (while it exits non-zero no iteration runs): ${gate:-(none)}
Script files those commands name; read their source:
${files:-  (none)}
Journal (one JSON record per line): $journal
Project directory: $proj

Read-only: write nothing but the findings file, $out. Do not edit any other file, and do NOT run the
check or the gate: either may write."
  format="Write $out as markdown, one finding per section, most severe first, each with a severity, the
line quoted verbatim, and a suggested fix:

### [critical|major|minor] <one-line title>
> <the line, quoted verbatim>

Fix: <the concrete change to the prompt, the check, the gate or the run>"
  if [ "$phase" = launch ]; then
    prompt="You are reviewing the launch inputs of an unattended grind loop: a fresh agent per iteration, the
prompt file below as its brief, and the check command as the only judge of when it is done. ONE pass;
this is advisory, and the loop does not wait on it.

$inputs

Look for, and only for:
1. A check that can pass vacuously, or that measures something other than the goal the prompt states.
2. A prompt instruction the check never verifies.
3. Leads or work that the prompt's stated fence or data access cannot carry out.
4. A blind or forbidden list with an obvious gap.
5. Stop rules that cannot fire.
6. Missing declaration or disclosure steps the goal needs.

$format

A finding with no verbatim quote from the prompt, the check, the gate or a script they name is not a
finding; drop it. If nothing qualifies, write the single line: No findings."
  else
    when="after iteration $iter"
    [ "$phase" = stall ] && when="after iteration $iter; the loop is about to exit stalled, having recorded no progress for its --stall-after limit"
    prompt="You are reviewing whether an unattended grind loop is converging ($phase review, $when).
Each iteration is a fresh agent; the journal is its whole memory: iter and iter_end are the loop's
iterations, progress, floor, attempt, note and reopen are what iterations and the operator recorded,
wait is a pass the gate kept shut, review is an earlier review like this one. ONE pass; this is
advisory, and the check command is the only judge of when the loop is done.

$inputs

Look for, and only for:
1. The same idea retried under new keys or subjects.
2. Floors closed on weak evidence.
3. Untried leads the prompt ranks above what was tried.
4. The check's distance to passing over the iterations: stuck, oscillating or improving.
5. Gate waits or tool failures eating iterations.
6. Whether the target looks unreachable inside the prompt's fence, with the evidence, and whether the
   operator should stop the loop.

$format

Quote journal lines verbatim as the evidence. A finding with no verbatim quote from the journal, the
prompt or the check is not a finding; drop it. If nothing qualifies, write the single line: No findings."
  fi
  label=grind-review subject="grind loop $journal ($phase review)"
else
prompt="You are reviewing an implementation plan before it is approved. ONE pass; this is advisory.

Plan: $plan
Project directory: $proj (read anything in it you need to check the plan against the tree)

Read-only: write nothing but the findings file, $out. Do not edit the plan or any other file.

Look for, and only for:
1. Acceptance criteria that cannot be checked by a command (prose a reviewer must argue about).
2. Tasks whose writablePaths miss the files the task must produce or edit.
3. Missing or wrong Data Outputs keys or windows (sample periods, date ranges, identifiers).
4. Unstated risks: a step that can fail or mislead with no check or fallback named.
5. Wave or dependency mistakes: a task that reads another's output without depending on it, or a serial chain that need not be.
6. Scope creep: work the plan's goal does not ask for.

Write $out as markdown, one finding per section, most severe first, each with a severity, the plan
line quoted, and a suggested fix:

### [critical|major|minor] <one-line title>
> <the plan line, quoted verbatim>

Fix: <the concrete change to the plan>

A finding with no verbatim quote from the plan is not a finding; drop it. If nothing qualifies, write the single line: No findings."
  label=plan-review subject=$plan
fi

jq -n --arg prompt "$prompt" --arg expect "$out" --arg provider "$provider" \
  --arg label "$label" \
  '[{prompt: $prompt, expect: $expect, label: $label, kind: "review", provider: $provider, workflow: "none"}]' \
  > "$tasks" || exit 1

echo "plan-review: $provider reviews $subject (reviewProvider from $cfg_file)"
bash "$FARM" --tasks "$tasks" --cwd "$proj"
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "plan-review: farm.sh exited $rc; no findings. Continue without them." >&2
  exit "$rc"
fi
if [ ! -s "$out" ]; then
  echo "plan-review: farm.sh exited 0 but wrote no findings to $out. Continue without them." >&2
  exit 1
fi
echo "plan-review: findings $out"
