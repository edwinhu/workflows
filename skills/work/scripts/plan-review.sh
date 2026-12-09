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
set -uo pipefail

SKILL=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PLUGIN_ROOT=$(cd "$SKILL/../.." && pwd)
FARM=${WORK_FARM:-}
if [ -z "$FARM" ]; then
  if [ -f "$SKILL/../farm-out/scripts/farm.sh" ]; then FARM="$SKILL/../farm-out/scripts/farm.sh"
  else FARM="$HOME/.claude/skills/workflows/skills/farm-out/scripts/farm.sh"; fi
fi

usage() { echo "usage: plan-review.sh <plan.md> [--project-dir D]" >&2; exit 2; }
plan="" proj=$PWD
while [ $# -gt 0 ]; do
  case "$1" in
    --project-dir) [ $# -ge 2 ] || usage; proj=$2; shift 2 ;;
    -h|--help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) usage ;;
    *) [ -z "$plan" ] || usage; plan=$1; shift ;;
  esac
done
[ -n "$plan" ] || usage
[ -f "$plan" ] || { echo "plan-review: no such plan: $plan" >&2; exit 2; }
[ -d "$proj" ] || { echo "plan-review: no such project dir: $proj" >&2; exit 2; }
plan=$(realpath "$plan"); proj=$(realpath "$proj")

cfg=$(python3 "$PLUGIN_ROOT/scripts/lib/workflows_config.py" get reviewProvider --start "$proj") || exit 2
provider=$(jq -r '.value // empty' <<<"$cfg")
if [ -z "$provider" ]; then echo "plan-review: no reviewProvider set"; exit 0; fi
cfg_file=$(jq -r '.file' <<<"$cfg")

dir="${TMPDIR:-/tmp}/plan-review"
mkdir -p "$dir" || exit 1
out="$dir/$(basename "$plan" .md)-$(printf %s "$plan" | cksum | cut -d' ' -f1).md"
rm -f "$out"
tasks=$(mktemp "$dir/tasks.XXXXXX.json") || exit 1
trap 'rm -f "$tasks"' EXIT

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

jq -n --arg prompt "$prompt" --arg expect "$out" --arg provider "$provider" \
  '[{prompt: $prompt, expect: $expect, label: "plan-review", kind: "review", provider: $provider, workflow: "none"}]' \
  > "$tasks" || exit 1

echo "plan-review: $provider reviews $plan (reviewProvider from $cfg_file)"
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
