#!/usr/bin/env bash
# scope-check.sh — fail when a path THIS run changed is under no task's writablePaths or scaffoldPaths.
#
#   scope-check.sh --plan PLAN [--project-dir DIR]
#
# The changed set is checks/_lib/changed.py's changed_paths (deletions and rename sources included): the tree $WORK_RUN_BASELINE (work-checks.sh exports it to
# mechanical checks) against now, else the working tree against HEAD plus untracked files. Containment is
# work-dispatch.sh --covers / --scaffold, so this leg and the dispatch guard cannot disagree. `.planning/`
# and the plan file itself are the run's own bookkeeping, not scope.
# With $WORK_PRIOR_ROUND_END and $WORK_ROUND_BASELINE (work-checks.sh exports args.priorRoundEnd / args.roundBaseline)
# both readable trees, a path changed between them and not changed since is exempt: an edit made between rounds,
# not by this round's tasks. stray = changed(run baseline->now) - [changed(prior end->round baseline) - changed(round
# baseline->now)]. Either absent or unreadable, nothing is exempt.
# With $WORK_ISOLATED_FROM (work-checks.sh exports args.isolatedFrom: the round runs in the run tree), each path is
# judged as that directory's, where the plan's writablePaths are rooted.
# Exit 0 = every changed path is declared. 1 = stray path(s), each named. 2 = plan, baseline or git unreadable.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/leg-counts.sh"
PLAN=""; PROJ="."
while [ $# -gt 0 ]; do
  case "$1" in
    --plan) PLAN="${2:-}"; shift 2 ;;
    --project-dir) PROJ="${2:-}"; shift 2 ;;
    *) echo "scope-check: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -f "$PLAN" ] || { echo "scope-check: --plan ${PLAN:-<missing>} is not a readable file" >&2; exit 2; }
[ -d "$PROJ" ] || { echo "scope-check: --project-dir $PROJ is not a directory" >&2; exit 2; }
PROJ="$(cd "$PROJ" && pwd -P)"; PLAN="$(cd "$(dirname "$PLAN")" && pwd -P)/$(basename "$PLAN")"

# One line per changed path: `+<path>` to judge, `=<path>` exempt as a between-round edit.
CHANGED="$(CHECKS_LIB="$HERE/../../../checks/_lib" python3 -I - "$PROJ" <<'PY'
import os, re, subprocess, sys
sys.path.insert(0, os.environ['CHECKS_LIB'])
import changed
proj = sys.argv[1]
names = changed.changed_paths(proj)
if names is None:
    sys.exit(2)
exempt = set()
prior, start = os.environ.get('WORK_PRIOR_ROUND_END', ''), os.environ.get('WORK_ROUND_BASELINE', '')
if all(re.fullmatch(r'[0-9a-f]{40,64}', t) for t in (prior, start)):
    gap = subprocess.run(['git', '-c', 'core.quotePath=false', '-C', proj, 'diff', '--name-only', '--relative', '--no-renames',
                          prior, start, '--', '.'], capture_output=True, text=True, errors='replace', check=False)
    # An unreadable tree (pruned, or another repo's) exempts nothing: the strict set, never a guess.
    if gap.returncode == 0:
        since = changed.changed_paths(proj, start)
        exempt = {n for n in gap.stdout.split('\n') if n} - set(since or [])
print('\n'.join(('=' if n in exempt else '+') + n for n in names))
PY
)" || { echo "scope-check: cannot compute the changed-file set in $PROJ (not a git tree, or the baseline is unreadable)" >&2; exit 2; }

N=0; STRAY=()
LIST=(); EXEMPT=()
while IFS= read -r line; do
  rel=${line:1}
  [ -n "$rel" ] || continue
  case "$rel" in .planning/*) continue ;; esac
  [ "$PROJ/$rel" = "$PLAN" ] && continue
  [ -n "${WORK_ISOLATED_FROM:-}" ] && [ "$WORK_ISOLATED_FROM/$rel" = "$PLAN" ] && continue
  if [ "${line:0:1}" = "=" ]; then EXEMPT+=("$rel"); else LIST+=("$rel"); fi
done <<< "$CHANGED"
N=$(( ${#LIST[@]} + ${#EXEMPT[@]} ))
if [ "${#EXEMPT[@]}" -gt 0 ]; then
  echo "scope-check: exempt ${#EXEMPT[@]} path(s) edited between rounds and untouched since:"
  printf '  %s\n' "${EXEMPT[@]}"
fi
if [ "${#LIST[@]}" -gt 0 ]; then
  # one process decides every path: work-dispatch.sh --stray prints the paths no task covers or scaffolds
  ROOT=${WORK_ISOLATED_FROM:-$PROJ}
  OUT="$(printf '%s\0' "${LIST[@]/#/$ROOT/}" | bash "$HERE/work-dispatch.sh" --stray "$PLAN")"; c=$?
  [ "$c" -eq 2 ] && { echo "scope-check: $PLAN has no readable work:dispatch block or no writablePaths — scope is undecidable" >&2; exit 2; }
  while IFS= read -r abs; do [ -n "$abs" ] && STRAY+=("${abs#"$ROOT"/}"); done <<< "$OUT"
fi

if [ "$N" -eq 0 ]; then
  count_line scope 0 "path(s)" "— nothing in scope (no file changed this run)"
else
  count_line scope "$N" "path(s)"
fi
if [ "${#STRAY[@]}" -gt 0 ]; then
  echo "scope-check: ${#STRAY[@]} changed path(s) under no task's writablePaths or scaffoldPaths:"
  printf '  %s\n' "${STRAY[@]}"
  exit 1
fi
