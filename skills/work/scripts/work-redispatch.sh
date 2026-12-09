#!/usr/bin/env bash
# Re-sync and re-hash the plan's canonical work:dispatch spec into args.json.
#
#   work-redispatch.sh <plan.md> <args.json>              # report the re-hash; writes nothing
#   work-redispatch.sh … --dispatch                      # dispatch detached
#   work-redispatch.sh … --dispatch --full                # re-run every task
#   work-redispatch.sh … --dispatch --no-lint             # skip lint and red probe
#   work-redispatch.sh … --dispatch --no-red-probe        # keep lint, record red before-run, refuse nothing
#   work-redispatch.sh … --dispatch --provider codex      # whole-round override; without it the
#                                                         # kind map is re-resolved via route.ts.
#                                                         # args.lensProvider is re-resolved either way
#                                                         # (and .claude-workflows.json reviewProvider)
#   WORK_REDISPATCH_DRYRUN=1                              # gates only; write nothing
#   WORK_FARM=PATH                                        # farm.sh override
#   WORK_ROUND=PATH                                       # work-round.sh override (ARGS RESULT CWD HOST)
#   WORK_NO_SCOPE=1                                       # plain setsid dispatch
#   WORK_SYSTEMD_RUN=PATH                                 # scope probe override
#   WORK_SEL_* in the environment is refused (exit 2): use --full, never WORK_SEL_FULL=1
#
# Selection unions flagged tasks with spec-diff changed tasks (comparing the prior spec's tasks[]
# against the new args), then closes under transitive dependents: their verification predates the
# upstream fix. Blocking findings map by ownerTask, then location-stripped file containment in
# writablePaths. Mechanical failures narrow only with a valid lens route. A failed rule's VIOLATED
# spans add every task owning one, each with its full span list as a taskFix. Unreadable results or
# prior specs, added/removed task ids, and unmapped items fall back to FULL. The lens and
# mechanical checks always judge the whole deliverable, reading the frozen plan snapshot, never the live plan.
# args.roundBaseline (the tree at dispatch) and args.priorRoundEnd (the finished round's roundEndTree) are
# re-stamped every round, so scope-check.sh can exempt an edit made between rounds.
#
# A plan route whose every cited path is task-owned is rerouted to those owners first, in a temp
# copy of the verdict; result.json is never rewritten.
# Proven red survives FULL round >= 2 only for the same command: fixed code cannot reproduce RED.
# Unchanged spec + a failed mechanical check citing the plan (planCited) refuses with exit 3, whatever
# the lens routed. Unchanged spec + planFindings refuses with exit 3 unless a failure is routed to a task and no
# plan-routed item is a mechanical check; then the plan items are reported and carried as carriedFindings
# and the round proceeds. All-plan routing after an amendment permits
# onlyTasks: [] only when every task is carried. taskFixes delivers routed items to their implementers.
#
# From round 2, carriedFindings holds the previous verdict's blocking survivors, with evidenced
# closes removed; priorFindings remains the external-claims channel. freezeFindingSet defers fresh
# lens findings to residue. maxRounds (default 6) refuses the next round with exit 4 and prints a
# paste-ready priorFindings block containing still-open carried entries and residue for human review.
#
# Mutations are staged until both gates pass: a refusal spends no round and rotates no result.
# Dispatch rotates result.json to result-round<N>.json inside args.json's run directory.
set -euo pipefail


# Self-locating: the skill root is this script's parent, so the copy runs wherever it is installed.
SKILL=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# skills/work -> the plugin root, resolved as work-dispatch.sh does, for expand-presets.py.
PLUGIN_ROOT=$(cd "$SKILL/../.." && pwd)
# farm-out ships alongside work; a sibling copy wins, an installed one is the fallback, and
# WORK_FARM overrides both.
FARM=${WORK_FARM:-}
if [ -z "$FARM" ]; then
  if [ -f "$SKILL/../farm-out/scripts/farm.sh" ]; then
    FARM="$SKILL/../farm-out/scripts/farm.sh"
  else
    # farm-out is a skill INSIDE this plugin, so the installed path carries the plugin
    # segment. The old fallback, $HOME/.claude/skills/farm-out/..., resolves nowhere and
    # would have failed at exactly the moment the sibling lookup did.
    FARM="$HOME/.claude/skills/workflows/skills/farm-out/scripts/farm.sh"
  fi
fi

die() { printf 'work-redispatch: %s\n' "$1" >&2; exit 1; }

[ $# -ge 2 ] || die "usage: work-redispatch.sh <plan.md> <args.json> [--dispatch] [--no-lint]"
PLAN=$1; ARGS=$2; shift 2
DISPATCH=""; LINT=1; REDPROBE=1; FULL=0
# See work-dispatch.sh for what this actually swaps. Per-invocation, never sticky: a round inherits
# nothing from its predecessor. Empty means the claude wrapper hosts the round and args.routing is
# re-resolved through route.ts, so a refreshed table takes effect next round.
PROVIDER=""
while [ $# -gt 0 ]; do
  case "$1" in
    # Boolean. A provider after it is the --provider flag misspelled; say so rather than dying on
    # "unknown argument: codex" two iterations later.
    --dispatch) DISPATCH=--dispatch
                case "${2:-}" in claude|codex|gemini)
                  die "--dispatch is a boolean; the provider is a separate flag: --dispatch --provider $2" ;; esac ;;
    --provider) shift; PROVIDER="${1:-}"
                case "$PROVIDER" in claude|codex|gemini) ;;
                  *) die "--provider must be claude|codex|gemini, got: ${PROVIDER:-(empty)}" ;; esac ;;
    --no-lint)  LINT=0; REDPROBE=0 ;;
    --no-red-probe) REDPROBE=0 ;;
    --full)     FULL=1 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

# The selector's WORK_SEL_* env is assigned below, so an exported WORK_SEL_FULL=1 was silently
# overwritten and the caller got a narrowed round. Refuse it, set-but-empty included, before
# anything is staged.
sel_vars=$(compgen -v WORK_SEL_ || true)
if [ -n "$sel_vars" ]; then
  printf 'work-redispatch: refusing — WORK_SEL_* is set in the environment and would be overwritten. Nothing staged, nothing spent.\n' >&2
  for v in $sel_vars; do
    case "$v" in
      WORK_SEL_FULL) printf '  %s: pass --full instead\n' "$v" >&2 ;;
      *)             printf '  %s: internal; not settable, the script derives it\n' "$v" >&2 ;;
    esac
  done
  printf 'unset them and re-run.\n' >&2
  exit 2
fi

[ -f "$PLAN" ] || die "no such plan: $PLAN"
[ -f "$ARGS" ] || die "no such args file: $ARGS"

PLAN_ABS=$(realpath "$PLAN")
ARGS_ABS=$(realpath "$ARGS")
RUN_DIR=$(dirname "$ARGS_ABS")

NEW_HASH=$(bash "$SKILL/scripts/work-dispatch.sh" --spec-hash "$PLAN_ABS") \
  || die "cannot hash the plan's work:dispatch spec — see the message above"

# Patch in place via python3: jq is not guaranteed here, and a hand-rolled sed on JSON is how a
# 64-hex string ends up somewhere it does not belong.
# Staged beside args.json, never over it: the gate below has to be able to refuse without having
# already spent a round. Same directory, so plan-lint resolves the run dir the way it will at run time.
STAGE="$RUN_DIR/.args.redispatch.json"
# The approved snapshot the gates read under this spec (archive_plan names it by the spec hash).
FROZEN="$RUN_DIR/plan-${NEW_HASH:0:12}.md"

OLD_HASH=$(python3 - "$ARGS_ABS" "$NEW_HASH" "$PLAN_ABS" "$STAGE" "$DISPATCH" "$SKILL" "$PLUGIN_ROOT" "$FROZEN" <<'PY'
import json, sys
args_path, new_hash, plan_path, stage_path, dispatch, skill_root, plugin_root, snapshot = sys.argv[1:9]
try:
    with open(args_path) as fh:
        args = json.load(fh)
except json.JSONDecodeError as exc:
    sys.exit(f"args file is not valid JSON: {exc}")
if not isinstance(args, dict):
    sys.exit("args file is not a JSON object")

old = args.get("specHash", "(absent)")

# The args must name the plan being hashed; silently re-hashing a different file is the exact
# drift this script exists to prevent.
named = args.get("planPath")
if named and named != plan_path:
    sys.exit(f"args planPath is {named}, not the plan given ({plan_path})")

args.pop("planHash", None)
args["specHash"] = new_hash
args["planPath"] = plan_path

# The round counter the /goal escape clause names. In args.json, not beside it: existing state
# object, per the no-new-state-file rule. A corrupt value is refused, never reset — a reset
# silently restores the whole budget.
prev = args.get("rounds", 0)
if not isinstance(prev, int) or isinstance(prev, bool) or prev < 0:
    sys.exit(f"rounds in {args_path} is not a whole number: {prev!r} — refusing to reset it")
args["rounds"] = prev + 1

# The cap the round budget is spent against. Same treatment as the counter: refused, never reset.
cap = args.get("maxRounds", 6)
if not isinstance(cap, int) or isinstance(cap, bool) or cap < 1:
    sys.exit(f"maxRounds in {args_path} is not a positive whole number: {cap!r}")

# Re-sync the plan's dispatch block into the args. The hash authenticates the PLAN, but the
# executed instructions live HERE: `redCommand` is run from args.json, and `work` is what the
# implementer is handed. Re-hashing alone left an amended task at whatever the first
# work-dispatch.sh built, so a fixed red gate kept running its stale predecessor and reported
# redNotRed against a test the author had already corrected.
#
# Run-local keys are NOT in the plan and are preserved: they are how a FAIL loop scopes its re-run.
# `carriedFindings` and `taskFixes` are derived from the PREVIOUS VERDICT below and in the selection
# block; a plan never declares either, so syncing them would mean deleting the round's own carry.
RUN_LOCAL = {"onlyTasks", "priorResults", "priorFindings", "carriedFindings", "taskFixes",
             "maxAgents", "rounds", "freezeFindingSet", "maxRounds", "runBaseline", "readOnlyBaseline",
             "roundBaseline", "priorRoundEnd"}
synced = []
try:
    import re
    block = re.search(r"<!--\s*work:dispatch\s*\n(.*?)\n-->", open(plan_path).read(), re.S)
    plan_args = json.loads(block.group(1))["args"] if block else None
except (json.JSONDecodeError, KeyError, AttributeError) as exc:
    # A malformed block is reported, never silently ignored — but it does not erase the args:
    # dispatching nothing is worse than dispatching what the previous round already validated.
    print(f"WARNING: plan dispatch block unreadable ({exc}); tasks left as-is", file=sys.stderr)
    plan_args = None

# args.json holds presets EXPANDED (work-dispatch.sh runs expand-presets.py before writing it), so the
# plan's raw `{preset}` form must be expanded the same way before comparing, or every round "syncs" an
# unexpanded lens that lint refuses and workflow.js cannot run. An unresolvable preset refuses.
if isinstance(plan_args, dict):
    import os, subprocess
    x = subprocess.run([sys.executable, os.path.join(skill_root, "scripts", "expand-presets.py"),
                        "--plugin-root", plugin_root],
                       input=json.dumps(plan_args), capture_output=True, text=True, check=False)
    if x.returncode != 0:
        sys.exit((x.stderr.strip() or f"expand-presets.py exited {x.returncode}") + ": " + plan_path)
    plan_args = json.loads(x.stdout)

import os, subprocess, tempfile

def frozen_gates(plan_args):
    """The plan's gates as the run holds them: each --plan <live> rewritten to the snapshot by
    work-dispatch.sh's one implementation. {} when there is no snapshot yet or the rewrite fails."""
    gates = {k: plan_args[k] for k in ("mechanicalChecks", "ruleChecks") if k in plan_args}
    if not gates or not os.path.isfile(snapshot):
        return {}
    proj = plan_args.get("projectDir") or args.get("projectDir")
    fd, tmp = tempfile.mkstemp(prefix="work-redispatch-gates.", suffix=".json")
    try:
        with os.fdopen(fd, "w") as fh:
            json.dump({**({"projectDir": proj} if proj else {}), **gates}, fh)
        subprocess.run(["bash", os.path.join(skill_root, "scripts", "work-dispatch.sh"), "--freeze-plan-refs",
                        tmp, plan_path, snapshot], check=True, capture_output=True, timeout=60)
        with open(tmp) as fh:
            out = json.load(fh)
        return {k: out[k] for k in gates if k in out}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}      # compared live, as before: the freeze after archiving re-points a re-synced gate
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

if plan_args is not None:
    # The run's gates were frozen onto the snapshot after the last archive, so the live block's gates
    # are compared in that form; compared raw, an unchanged gate re-syncs and is re-reported every round.
    frozen = frozen_gates(plan_args)
    for key, value in plan_args.items():
        if key in RUN_LOCAL or key in ("planPath", "planHash", "specHash"):
            continue
        if key in frozen and args.get(key) == frozen[key]:
            continue
        if args.get(key) != value:
            args[key] = value
            synced.append(key)
    # The ONE key the sync has to be able to REMOVE. `reviewLenses` is refused outright by workflow.js,
    # so an args file carrying it from an earlier round while the amended plan declares `lens` throws
    # before a single agent is dispatched — the round cannot run at all, on a plan that is correct. The
    # sync otherwise only ever sets keys, which is why this needs saying once rather than generalising.
    if "reviewLenses" not in plan_args and args.pop("reviewLenses", None) is not None:
        synced.append("-reviewLenses (retired; the plan declares no such key)")
    # lensProvider dropped from the plan must not keep constraining the review row. And a `lens` the
    # plan does not declare can only be a --provider round's {model} injection: carried into this
    # round it would read as an explicit lens.model beside lensProvider, and be refused.
    for key in ("lensProvider", "lens"):
        if key not in plan_args and args.pop(key, None) is not None:
            synced.append(f"-{key} (the plan declares none)")

import os, re
run_dir = os.path.dirname(os.path.abspath(args_path))
live = os.path.join(run_dir, "result.json")
if os.path.exists(live):
    prev_result = live
else:
    rotated = sorted(
        (int(m.group(1)), os.path.join(run_dir, m.group(0)))
        for m in (re.fullmatch(r"result-round(\d+)\.json", f) for f in os.listdir(run_dir)) if m
    )
    prev_result = rotated[-1][1] if rotated else None

# ---- the carried finding set ------------------------------------------------------------------
# Only an evidenced closed ruling removes a carried entry; silence keeps it open.
# Preserve ids across rounds so the lens's ruling continues to name the same finding.
freeze_note = ""
if dispatch == "--dispatch" and args["rounds"] >= 2:
    import hashlib
    BLOCKING = ("critical", "major")

    def mint(f):
        """A stable id from what identifies the finding, for an entry that arrived without one."""
        raw = "|".join([str(f.get("lens") or "carried"), str(f.get("title") or ""),
                        str(f.get("file") or "")])
        return "c-" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:10]

    def normalise(f):
        """A carriedFindings entry, or None when workflow.js would refuse it."""
        if not isinstance(f, dict) or f.get("severity") not in BLOCKING:
            return None
        # workflow.js REFUSES a carried entry missing any of these, which would kill the run before an
        # agent is dispatched. A malformed entry is dropped and counted, not passed on.
        if not (f.get("title") and f.get("detail")):
            return None
        fid = f.get("id")
        entry = {"id": fid if isinstance(fid, str) and fid.strip() else mint(f),
                 "title": f["title"], "severity": f["severity"], "detail": f["detail"],
                 "lens": f.get("lens") or "carried"}
        # `file` scopes the next round and `ownerTask` narrows it — both are load-bearing downstream, so
        # losing either here is losing the narrowing the one-lens gate exists to provide.
        if f.get("file"):
            entry["file"] = f["file"]
        if isinstance(f.get("ownerTask"), str) and f["ownerTask"].strip():
            entry["ownerTask"] = f["ownerTask"].strip()
        return entry

    # External claims remain in priorFindings; copying them into the carry duplicates the spine's ids.
    was = list(args.get("carriedFindings") or [])
    external = list(args.get("priorFindings") or [])
    carried, dropped, closed = None, 0, 0
    if prev_result:
        try:
            with open(prev_result) as fh:
                prev = json.load(fh)
            if not isinstance(prev, dict):
                raise ValueError("the previous result is not a JSON object")
            rulings = prev.get("carried") or []
            external_ids = {f.get("id") for f in external + rulings
                            if isinstance(f, dict) and f.get("id")
                            and (f in external or f.get("source") == "prior")}
            # Legacy returns may lack source/id. Match id-less external claims by provenance.
            def identity(f):
                return (f.get("lens") or "carried", f.get("title"), f.get("file") or "")
            external_keys = {identity(f) for f in external if isinstance(f, dict) and not f.get("id")}
            def is_external(f):
                return (f.get("source") == "prior" or f.get("id") in external_ids
                        or identity(f) in external_keys)
            ruled_closed = {f.get("id") for f in rulings
                            if isinstance(f, dict) and f.get("status") == "closed"
                            and isinstance(f.get("evidence"), str) and f["evidence"].strip()}
            closed = len([i for i in ruled_closed if i and i not in external_ids])
            carried, seen = [], set()
            # Silence never closes a carried entry, including when it was not echoed in findings.
            for f in list(prev.get("findings") or []) + was:
                if isinstance(f, dict) and is_external(f):
                    continue
                entry = normalise(f)
                if entry is None:
                    if isinstance(f, dict) and f.get("severity") in BLOCKING:
                        dropped += 1
                    continue
                if entry["id"] in seen or entry["id"] in ruled_closed:
                    continue
                seen.add(entry["id"])
                carried.append(entry)
        except (OSError, ValueError) as exc:
            print(f"WARNING: previous result {prev_result} unreadable ({exc}); the carried set is unchanged",
                  file=sys.stderr)
            carried = None
    if carried is not None:
        args["carriedFindings"] = carried
        args["freezeFindingSet"] = True
        freeze_note = (f"carried:  {len(carried)} blocking finding(s) as carriedFindings"
                       + (f" ({closed} ruled closed with evidence last round and dropped)" if closed else "")
                       + (f" ({dropped} malformed dropped)" if dropped else "")
                       + " — fresh lens findings are residue this round, not gates")
    else:
        # The previous result was unreadable, so nothing could be re-derived. Whatever the LAST round
        # carried is left EXACTLY as it was, and `freezeFindingSet` with it. Emptying the carried set
        # while the freeze stays on would leave the freeze's only gating channel empty and hold every
        # fresh blocking finding as residue — the round would PASS on a set nobody could read, which is
        # precisely the vacuous pass the freeze exists inside a gate to prevent.
        freeze_note = ("carried:  UNCHANGED — the previous verdict could not be read, so the carried set "
                       f"is left at the {len(args.get('carriedFindings') or [])} entry(ies) the last round set")
else:
    # Round 1, or a re-hash that dispatches nothing: there is no previous verdict to carry from, and a
    # carry left over from an earlier run is not this round's evidence.
    args.pop("carriedFindings", None)

with open(stage_path, "w") as fh:
    json.dump(args, fh, indent=2, ensure_ascii=False)
    fh.write("\n")
print(old)
print(args["rounds"])
print(prev_result or "")   # the verdict the selective re-run below scopes from — found once, here
print(args.get("maxRounds", 6))
print(freeze_note)
print("synced from plan: " + (", ".join(synced) if synced else "(already in sync)"))
PY
)
# Split in-shell, never `printf | head -1`: printf writes a multi-line value in several write()s, so
# head can exit after the first line and the next write takes SIGPIPE. Under pipefail that is a 141,
# and set -e exits on it with nothing on stderr (measured: 1 in ~2,000 rounds under parallel load).
mapfile -t PY_OUT <<<"$OLD_HASH"
OLD_HASH=${PY_OUT[0]}
ROUND=${PY_OUT[1]}
PREV_RESULT=${PY_OUT[2]}
MAX_ROUNDS=${PY_OUT[3]}
FREEZE_NOTE=${PY_OUT[4]}
SYNCED=${PY_OUT[5]}

printf 'plan:     %s\n' "$PLAN_ABS"
printf 'round:    %s of %s\n' "$ROUND" "$MAX_ROUNDS"
printf 'specHash: %s -> %s\n' "${OLD_HASH:0:16}" "${NEW_HASH:0:16}"
printf '%s\n' "$SYNCED"
[ -z "$FREEZE_NOTE" ] || printf '%s\n' "$FREEZE_NOTE"

# ---------------------------------------------------------------- the self-eval, then the cap
# ADVISORY, and before the cap so a capped run carries the diagnosis in the same output. Triggered by
# round count or by elapsed time since the run dir's oldest archive — both derived from files that
# already exist. A NOT CONVERGING verdict gates nothing; the cap below is what stops a run.
# Round 3 is the earliest trigger because two results is the earliest a round can be seen to REPEAT
# its predecessor's failure — the signal that says the brief is wrong rather than the implementer.
if [ "$DISPATCH" = "--dispatch" ]; then
  AGE=$(python3 -c '
import glob, os, sys, time
fs = glob.glob(sys.argv[1] + "/result-round*.json") + glob.glob(sys.argv[1] + "/plan-*.md")
print(int(time.time() - min(os.path.getmtime(f) for f in fs)) if fs else 0)' "$RUN_DIR") || AGE=0
  if [ "$ROUND" -ge 3 ] || [ "$AGE" -gt 7200 ]; then
    printf '\nself-eval (advisory) — computed from this run dir, gates nothing:\n'
    bun "$SKILL/scripts/converge-check.ts" "$RUN_DIR" || true
    printf '\n'
  fi
fi

# The cap. A fix loop whose exit condition is "this round raised nothing" terminates by luck, so the
# budget is finite and spending it is a decision for a human, not another round. Refuses BEFORE
# anything is committed: no round spent, no result rotated, no plan archived, args.json untouched.
if [ "$DISPATCH" = "--dispatch" ] && [ "$ROUND" -gt "$MAX_ROUNDS" ]; then
  rm -f "$STAGE"
  {
    printf '\nBLOCKED: round %s would exceed maxRounds %s. Nothing dispatched; the run stays armed.\n' "$ROUND" "$MAX_ROUNDS"
    printf 'Nothing was spent: args.json is unchanged, the counters above were NOT written, result.json is unrotated.\n'
    printf 'Take what is still open to HUMAN REVIEW. What survived the last round, as a paste-ready\n'
    printf 'priorFindings block for a fresh work run — the CARRIED entries the lens could not close, the\n'
    printf 'standing findings, and the RESIDUE (blocking findings the freeze held out of the verdict, so\n'
    printf 'they gated nothing and would otherwise be lost). `priorFindings` is the door for a FRESH run;\n'
    printf 'inside a run the same pool arrives as `carriedFindings`:\n\n'
    python3 - "$PREV_RESULT" "$ARGS_ABS" <<'PY'
import json, sys
with open(sys.argv[2]) as fh:
    a = json.load(fh)
r = {}
if sys.argv[1]:
    try:
        with open(sys.argv[1]) as fh:
            r = json.load(fh)
        if not isinstance(r, dict):
            raise ValueError("the previous result is not a JSON object")
    except (OSError, ValueError) as exc:
        print(f"  (the previous result is unreadable: {exc}; retaining the input carry)", file=sys.stderr)
        r = {}
# Include the input carry: a verdict omitting an entry is not a ruling that closed it.
rulings = r.get("carried") or []
closed = {f.get("id") for f in rulings if isinstance(f, dict) and f.get("status") == "closed"
          and isinstance(f.get("evidence"), str) and f["evidence"].strip()}
carried_open = [f for f in rulings if isinstance(f, dict) and f.get("id") not in closed]
seen, out = set(), []
pool = (list(r.get("residue") or []) + carried_open + list(r.get("findings") or [])
        + list(a.get("carriedFindings") or []) + list(a.get("priorFindings") or []))
for f in pool:
    if not isinstance(f, dict) or f.get("severity") not in ("critical", "major"): continue
    if not (f.get("title") and f.get("detail")) or f.get("id") in closed: continue
    k = f["id"] if isinstance(f.get("id"), str) and f["id"].strip() else f["title"]
    if k in seen: continue
    seen.add(k)
    e = {"title": f["title"], "severity": f["severity"], "detail": f["detail"], "lens": f.get("lens") or "carried"}
    if isinstance(f.get("id"), str) and f["id"].strip(): e["id"] = f["id"]
    if f.get("file"): e["file"] = f["file"]
    if isinstance(f.get("ownerTask"), str) and f["ownerTask"].strip(): e["ownerTask"] = f["ownerTask"]
    out.append(e)
print(json.dumps({"priorFindings": out}, indent=2, ensure_ascii=False))
PY
    printf '\nOverride, once a human has decided another round is worth it:\n'
    printf '  add "maxRounds": <n> to %s\n' "$ARGS_ABS"
  } >&2
  exit 4
fi
HASH_CHANGED=1
if [ "$OLD_HASH" = "$NEW_HASH" ]; then
  HASH_CHANGED=0
  printf 'note:     spec hash unchanged — the dispatch block was not edited\n'
fi
# archive_plan never overwrites a snapshot, so a differing one under this hash is the copy the gates read.
if [ -f "$FROZEN" ] && ! cmp -s -- "$FROZEN" "$PLAN_ABS"; then
  printf 'note:     plan edited since it was frozen (%s): the gates read the frozen copy, so this edit is NOT in effect for them — only a work:dispatch edit (a new spec hash) archives a new snapshot.\n' "$FROZEN"
fi

# A mechanical check whose finding cites the PLAN fails again under the same spec whatever the lens
# routed: no task's writablePaths reaches the plan. Refused before any mutation, and ahead of the
# plan-routed carry below, which would let a task route proceed.
if [ "$DISPATCH" = "--dispatch" ] && [ "$HASH_CHANGED" = 0 ] \
   && [ -n "$PREV_RESULT" ] && [ -f "$PREV_RESULT" ]; then
  PLAN_CITED=$(python3 - "$PREV_RESULT" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as fh: r = json.load(fh)
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)      # unreadable is the FULL-re-run fallback below, not this refusal
mech = r.get("mechanical") if isinstance(r, dict) else None
hits = []
for m in mech if isinstance(mech, list) else []:
    if not isinstance(m, dict) or m.get("exitCode") == 0 or not isinstance(m.get("planCited"), list):
        continue
    cited = [s for s in m["planCited"] if isinstance(s, str) and s.strip()]
    if cited:
        hits.append((str(m.get("name") or "(unnamed)"), m.get("exitCode"), cited))
if not hits:
    raise SystemExit(0)
print(len(hits))
for name, code, cited in hits:
    print(f"  - {name} (exit {code}):")
    for line in cited:
        print(f"      {line}")
PY
) || die "cannot read the previous verdict's plan-cited mechanical findings"
  if [ -n "$PLAN_CITED" ]; then
    rm -f "$STAGE"
    {
      printf '\nBLOCKED: %s mechanical check(s) failed on the PLAN in %s, and the spec hash is unchanged.\n' \
        "${PLAN_CITED%%$'\n'*}" "$PREV_RESULT"
      printf 'Nothing dispatched; the run stays armed. Nothing was spent: args.json is unchanged, the\n'
      printf 'counters above were NOT written, result.json is unrotated.\n'
      printf '%s\n' "$(printf '%s\n' "$PLAN_CITED" | tail -n +2)"
      printf 'No task can close a finding in the plan: no writablePaths reaches it, whatever the lens routed,\n'
      printf 'so re-dispatching under the same spec re-derives the same failure.\n'
      printf 'Amend the plan, get it re-approved, and run this command again.\n'
    } >&2
    exit 3
  fi
fi

# A plan route whose every cited path is task-owned is a task's to fix: the lens wrote `plan` for a failure
# it could not attribute, and the refusals below would stop a round a task can close. Rewritten to the
# covering owners in a session-scoped copy of the verdict that every reader below takes; result.json
# is never mutated. One citing nothing, an unowned path, the plan or its snapshot, or planCited stays plan.
VERDICT=$PREV_RESULT
VERDICT_TMP=""
# Without a temp file the override is skipped, never fatal: the verdict is then read exactly as before.
if [ "$DISPATCH" = "--dispatch" ] && [ -n "$PREV_RESULT" ] && [ -f "$PREV_RESULT" ] \
   && ! VERDICT_TMP=$(mktemp "${TMPDIR:-/tmp}/work-redispatch-verdict.XXXXXX" 2>/dev/null); then
  printf 'WARNING: no temp file under %s; plan routes are read as the lens wrote them, none rerouted\n' "${TMPDIR:-/tmp}" >&2
  VERDICT_TMP=""
fi
if [ -n "$VERDICT_TMP" ]; then
  trap 'rm -f -- "$VERDICT_TMP"' EXIT
  REROUTED=$(WORK_RR_PREV="$PREV_RESULT" WORK_RR_OUT="$VERDICT_TMP" WORK_RR_STAGE="$STAGE" \
             WORK_RR_PLAN="$PLAN_ABS" WORK_RR_RUN_DIR="$RUN_DIR" WORK_SKILL="$SKILL" bun -e '
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
const { parseArgs, coveredBy, stripLineSuffix } = await import(process.env.WORK_SKILL + "/scripts/plan-lint.ts")

const env = (k: string) => process.env[k] || ""
let prev: any, args: any, tasks: any[]
try {
  prev = JSON.parse(readFileSync(env("WORK_RR_PREV"), "utf8"))
  args = JSON.parse(readFileSync(env("WORK_RR_STAGE"), "utf8"))
  tasks = parseArgs(args).tasks
} catch { process.exit(0) }                   // unreadable: the readers below fall back as before
if (!prev || typeof prev !== "object" || Array.isArray(prev) || typeof args.projectDir !== "string") process.exit(0)
const proj = args.projectDir.replace(/\/+$/, "")
const real = (p: string) => { try { return realpathSync(p) } catch { return resolve(p) } }
const projReal = real(proj)
const isFile = (p: string) => { try { return statSync(p).isFile() } catch { return false } }
const isDir = (p: string) => { try { return statSync(p).isDirectory() } catch { return false } }
const abs = (p: string) => (isAbsolute(p) ? p : join(proj, p))
const relOf = (a: string): string | null => {
  if (a.startsWith(proj + "/")) return a.slice(proj.length + 1)
  const r = real(a)
  return r.startsWith(projReal + "/") ? r.slice(projReal.length + 1) : null
}
// The live plan and every snapshot archived beside the run: no task reaches either.
const plans = new Set([env("WORK_RR_PLAN"), ...(typeof args.planPath === "string" ? [args.planPath] : [])].map(real))
try {
  for (const f of readdirSync(env("WORK_RR_RUN_DIR"))) if (/^plan-[0-9a-f]+\.md$/.test(f)) plans.add(real(join(env("WORK_RR_RUN_DIR"), f)))
} catch {}

const rec = (k: string) => (Array.isArray(prev[k]) ? prev[k] : [])
const ruleName = args.ruleChecks && typeof args.ruleChecks.name === "string" ? args.ruleChecks.name : ""
const failedRules = new Set(rec("rulesThatFailed").map((m: any) => (m && typeof m === "object" ? String(m.name ?? "") : String(m))))
const violated = rec("ruleVerdicts").filter((v: any) => v && v.verdict === "VIOLATED" && Array.isArray(v.spans))
const mechanical = rec("mechanical").filter((m: any) => m && typeof m === "object")

const PATHISH = /\/|\.[A-Za-z][A-Za-z0-9]{0,9}$/
const tokens = (text: unknown) => String(text ?? "").split(/[\s()\[\]{}"\x27`,;<>|]+/)
  .map(t => stripLineSuffix(t.replace(/[.:]+$/, "")))
  .filter(t => t && !t.includes(":") && !t.startsWith("-") && PATHISH.test(t))
const fileTokens = (text: unknown) => tokens(text).map(abs).filter(isFile)

/** The covering owners in declaration order, or null with the reason the item stays plan. */
function owners(x: any): string[] | null {
  const texts = [x.failure, x.cause, x.title, x.detail].filter((s: unknown): s is string => typeof s === "string")
  const joined = texts.join("\n")
  const cited = new Set<string>()
  if (typeof x.file === "string" && x.file.trim()) {
    const f = abs(stripLineSuffix(x.file.trim()))
    if (isDir(f)) return null
    cited.add(f)
  }
  for (const t of texts) for (const a of fileTokens(t)) cited.add(a)
  for (const m of joined.matchAll(/(?:^|[^\w-])(?:plan:)?mechanical:([^\s(),;:`—–]+)/g)) {
    for (const r of mechanical.filter((r: any) => r.name === m[1])) {
      if (Array.isArray(r.planCited) && r.planCited.length) return null
      for (const a of fileTokens(r.output)) cited.add(a)
    }
  }
  for (const m of joined.matchAll(/rules:([^\s(),;:`—–]+)/g)) {
    const ids = m[1] === ruleName ? failedRules : new Set(failedRules.has(m[1]) ? [m[1]] : [])
    for (const v of violated) if (ids.has(v.rule))
      for (const s of v.spans) if (typeof s === "string" && s.trim()) cited.add(abs(stripLineSuffix(s.trim())))
  }
  if (!cited.size) return null
  const own = new Set<string>()
  for (const a of cited) {
    if (plans.has(real(a))) return null
    const rel = relOf(a)
    if (rel === null) return null
    const os = tasks.filter(t => coveredBy(rel, t.writablePaths)).map(t => t.id)
    if (!os.length) return null
    for (const o of os) own.add(o)
  }
  return tasks.map(t => t.id).filter(id => own.has(id))
}

const isPlanOwned = (x: any) => !!x && typeof x === "object" && typeof x.ownerTask === "string" && x.ownerTask.trim() === "plan"
const key = (x: unknown) => JSON.stringify(x)
const decided = new Map<string, string[] | null>()
const decide = (x: any) => {
  const k = key(x)
  if (!decided.has(k)) decided.set(k, owners(x))
  return decided.get(k)!
}
const split = (xs: any[]) => xs.flatMap(x => {
  const o = isPlanOwned(x) ? decide(x) : null
  return o ? o.map(id => ({ ...x, ownerTask: id })) : [x]
})
const routes = split(rec("routes"))
const findings = split(rec("findings"))
const twins = new Set([...rec("routes"), ...rec("findings")].map(key))
const planFindings: any[] = []
for (const x of rec("planFindings")) {
  const o = isPlanOwned(x) ? decide(x) : null
  if (!o) { planFindings.push(x); continue }
  // A plan item with no twin among routes/findings still has to reach its owners.
  if (!twins.has(key(x))) (x.title ? findings : routes).push(...o.map(id => ({ ...x, ownerTask: id })))
}
const notes: string[] = []
for (const [k, o] of decided) if (o) {
  const x = JSON.parse(k)
  notes.push(`rerouted plan -> ${o.join(", ")}: ${x.failure || x.title || x.id || "(unlabelled item)"} (every cited path is task-owned)`)
}
if (!notes.length) process.exit(0)
writeFileSync(env("WORK_RR_OUT"), JSON.stringify({ ...prev, routes, findings, planFindings }, null, 2) + "\n")
console.log(notes.join("\n"))
') || die "cannot derive the plan-route override from the previous verdict"
  if [ -s "$VERDICT_TMP" ]; then
    VERDICT=$VERDICT_TMP
    printf '%s\n' "$REROUTED"
  fi
fi

# Plan-owned findings cannot close under the same spec, but they block only a round with nothing else
# to do — except mechanical checks routed to the plan, which fail every round until the plan changes
# them (refused even alongside task-routed failures unless --no-lint). A failure the lens routed to a
# TASK closes by re-running that task, so non-mechanical plan-routed items beside it are reported and
# carried — they gate the next verdict and reach human review through carriedFindings — never a reason
# to withhold the task's fix. Otherwise refused before any mutation.
if [ "$DISPATCH" = "--dispatch" ] && [ "$HASH_CHANGED" = 0 ] \
   && [ -n "$PREV_RESULT" ] && [ -f "$PREV_RESULT" ]; then
  PLAN_ROUTED=$(python3 - "$VERDICT" "$STAGE" "$LINT" <<'PY'
import hashlib, json, re, sys
try:
    with open(sys.argv[1]) as fh: r = json.load(fh)
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)      # unreadable is the FULL-re-run fallback below, not this refusal
items = r.get("planFindings")
if not isinstance(items, list) or not items:
    raise SystemExit(0)
lint_enabled = sys.argv[3] == "1"
with open(sys.argv[2]) as fh:
    stage = json.load(fh)
task_ids = {t.get("id") for t in stage.get("tasks") or [] if isinstance(t, dict)}
def owner(x):
    return x["ownerTask"].strip() if isinstance(x, dict) and isinstance(x.get("ownerTask"), str) else ""
blocking = [f for f in r.get("findings") or [] if isinstance(f, dict) and f.get("severity") in ("critical", "major")]
to_task = [x for x in list(r.get("routes") or []) + blocking if owner(x) in task_ids]
MECH_RE = re.compile(r"^(plan:)?mechanical:([^\s(),;:`—–]+)")
mech_items = []
paths, lines = [], []
for x in items:
    if not isinstance(x, dict):
        raw = str(x)
        lines.append(f"  - {x}")
    else:
        raw = str(x.get("failure") or x.get("title") or x.get("id") or "")
        what = x.get("title") or x.get("failure") or x.get("id") or "(unlabelled item)"
        where = x.get("file") or ""
        if where:
            paths.append(str(where))
        lines.append(f"  - {what}" + (f" [{where}]" if where else " (names no file)"))
    for part in re.split(r"\s+/\s+", raw.strip()):
        m = MECH_RE.match(part.strip())
        if m:
            prefix = "plan:mechanical" if m.group(1) else "mechanical"
            disp = f"{prefix}:{m.group(2)}"
            if disp not in mech_items:
                mech_items.append(disp)
if to_task:
    if lint_enabled and mech_items:
        print("refuse_mech")
        print(len(mech_items))
        for disp in mech_items:
            print(f"  - {disp}: a mechanical check routed to the plan fails every round until the plan changes it — amend the check (or route it to a task) and re-hash")
        raise SystemExit(0)
    # Route-shaped items ({failure, cause, fix}) become carried claims. A blocking finding the plan
    # owns is already in the carry derived from `findings` above.
    carried = list(stage.get("carriedFindings") or [])
    have = {f.get("id") for f in carried if isinstance(f, dict)}
    added = 0
    for x in items:
        if not isinstance(x, dict) or x.get("title") or not x.get("failure"):
            continue
        fid = "c-" + hashlib.sha1(f"plan|{x['failure']}|".encode("utf-8")).hexdigest()[:10]
        if fid in have:
            continue
        detail = " ".join(s for s in (str(x.get("cause") or "").strip(),
                                      f"Fix: {x['fix']}" if x.get("fix") else "") if s) or str(x["failure"])
        carried.append({"id": fid, "title": str(x["failure"]), "severity": "major", "detail": detail,
                        "lens": "plan", "ownerTask": "plan"})
        have.add(fid)
        added += 1
    stage["carriedFindings"] = carried
    with open(sys.argv[2], "w") as fh:
        json.dump(stage, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    print("report")
    print(f"plan:     {len(items)} item(s) routed to the PLAN, which no task can close — REPORTED, not blocking:")
    print("\n".join(lines))
    print(f"  carried for the verdict and human review: {added} added to carriedFindings")
    print(f"  the round proceeds for the {len(to_task)} failure(s) routed to a task: "
          + "; ".join(f"{owner(x)} <- {x.get('failure') or x.get('title')}" for x in to_task))
    raise SystemExit(0)
print("refuse")
print(len(items))
print("\n".join(lines))
if paths:
    print("amend the plan: add <path> to a task's writablePaths (or reword), then re-hash")
    print("  path(s) named: " + ", ".join(dict.fromkeys(paths)))
if len(paths) < len(items):
    # No writablePaths change reaches an item that names no file: what it cites is a task's
    # acceptance, redCommand or a mechanical check, so that wording is the amendment.
    print("amend the plan: reword the acceptance, redCommand or mechanical check each item without a file cites, then re-hash")
PY
) || die "cannot read the previous verdict's plan-routed items"
  case "${PLAN_ROUTED%%$'\n'*}" in
    report) printf '%s\n' "$PLAN_ROUTED" | tail -n +2 ;;
    refuse_mech)
      rm -f "$STAGE"
      {
        printf '\nBLOCKED: %s mechanical item(s) in %s are routed to the PLAN, and the spec hash is unchanged.\n' \
          "$(printf '%s\n' "$PLAN_ROUTED" | sed -n 2p)" "$PREV_RESULT"
        printf 'Nothing dispatched; the run stays armed. Nothing was spent: args.json is unchanged, the\n'
        printf 'counters above were NOT written, result.json is unrotated.\n'
        printf '%s\n' "$(printf '%s\n' "$PLAN_ROUTED" | tail -n +3)"
        printf 'Override (records nothing, gates nothing): work-redispatch.sh %s %s --dispatch --no-lint\n' \
          "$PLAN_ABS" "$ARGS_ABS"
      } >&2
      exit 3 ;;
    refuse)
      rm -f "$STAGE"
      {
        printf '\nBLOCKED: %s item(s) in %s are routed to the PLAN, and the spec hash is unchanged.\n' \
          "$(printf '%s\n' "$PLAN_ROUTED" | sed -n 2p)" "$PREV_RESULT"
        printf 'Nothing dispatched; the run stays armed. Nothing was spent: args.json is unchanged, the\n'
        printf 'counters above were NOT written, result.json is unrotated.\n'
        printf '%s\n' "$(printf '%s\n' "$PLAN_ROUTED" | tail -n +3)"
        printf 'No task can close these: re-dispatching the same brief re-derives the same gap, and FULL\n'
        printf 'would re-probe red commands the last round already fixed. Amend, then run this command again.\n'
      } >&2
      exit 3 ;;
  esac
elif [ "$DISPATCH" = "--dispatch" ] && [ "$HASH_CHANGED" = 1 ] && [ "$LINT" = 1 ] \
   && [ -n "$PREV_RESULT" ] && [ -f "$PREV_RESULT" ]; then
  PLAN_ADDRESSED=$(python3 - "$PREV_RESULT" "$STAGE" "$ARGS_ABS" "$OLD_HASH" "$RUN_DIR" "$VERDICT" <<'PY'
import json, os, re, sys

# prev_path names the verdict and dates it; verdict_path is what is read (the plan-route override's copy, if any).
prev_path, stage_path, prior_args_path, old_hash, run_dir, verdict_path = sys.argv[1:7]
try:
    with open(verdict_path) as fh:
        r = json.load(fh)
except (OSError, json.JSONDecodeError):
    raise SystemExit(0)
if not isinstance(r, dict):
    raise SystemExit(0)
items = r.get("planFindings")
if not isinstance(items, list) or not items:
    raise SystemExit(0)

# Reuse the same prior-spec lookup as spec-diff selection: archived plan-<oldhash12>.md
# work:dispatch block first, else prior args.json. Unreadable prior spec skips this check.
prior_spec = None
archived = os.path.join(run_dir, f"plan-{old_hash[:12]}.md") if old_hash and old_hash != "(absent)" else ""
if archived and os.path.exists(archived):
    try:
        m = re.search(r"<!--\s*work:dispatch\s*(.*?)-->", open(archived).read(), re.S)
        if not m:
            raise ValueError("missing work:dispatch block")
        blk = json.loads(m.group(1))
        prior_spec = blk["args"] if isinstance(blk, dict) and isinstance(blk.get("args"), dict) else blk
    except (OSError, ValueError):
        raise SystemExit(0)
else:
    try:
        with open(prior_args_path) as fh:
            prior_spec = json.load(fh)
    except (OSError, ValueError):
        raise SystemExit(0)

if not isinstance(prior_spec, dict):
    raise SystemExit(0)

with open(stage_path) as fh:
    curr_spec = json.load(fh)

def canon(v):
    return json.dumps(v, sort_keys=True, separators=(",", ":"))

prior_tasks = {t["id"]: t for t in (prior_spec.get("tasks") or []) if isinstance(t, dict) and isinstance(t.get("id"), str)}
curr_tasks = {t["id"]: t for t in (curr_spec.get("tasks") or []) if isinstance(t, dict) and isinstance(t.get("id"), str)}
prior_mechs = [m for m in (prior_spec.get("mechanicalChecks") or []) if isinstance(m, dict)]
curr_mechs = [m for m in (curr_spec.get("mechanicalChecks") or []) if isinstance(m, dict)]
project_dir = str(curr_spec.get("projectDir") or prior_spec.get("projectDir") or "").strip()

try:
    prev_mtime = os.path.getmtime(prev_path)
except OSError:
    prev_mtime = None

# Mirrors work-checks.sh / work-stage.mjs `covers`: exact, directory prefix, or glob (* / **).
def norm_path(p):
    return re.sub(r"/+$", "", re.sub(r"^\./", "", str(p or "").strip()))

def glob_re(g):
    parts = ["[^/]*".join(re.escape(x) for x in seg.split("*")) for seg in norm_path(g).split("**")]
    return re.compile("^" + ".*".join(parts) + "(/.*)?$")

def covers(writable, f):
    nf = norm_path(f)
    if not nf:
        return False
    for w in (writable or []):
        if not isinstance(w, str):
            continue
        nw = norm_path(w)
        if not nw:
            continue
        if "*" in nw:
            if glob_re(nw).match(nf):
                return True
        elif nf == nw or nf.startswith(nw + "/"):
            return True
    return False

def resolve_file(p):
    if os.path.isabs(p):
        return p
    return os.path.join(project_dir, p) if project_dir else ""

def to_repo_rel(p):
    if os.path.isabs(p) and project_dir:
        try:
            rel = os.path.relpath(p, project_dir)
            if not rel.startswith(".."):
                return norm_path(rel)
        except ValueError:
            pass
    return norm_path(p)

PATH_SLASH_RE = re.compile(r"^[A-Za-z0-9_.*@~/-]+/[A-Za-z0-9_.*@~/-]+$")
PATH_EXT_RE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]{0,9}$")

def extract_paths(text, skip_dirs=False):
    out, seen = [], set()
    for raw_tok in re.split(r"[\s()\[\]\"'`,;]+", str(text or "")):
        tok = raw_tok.strip("()[]\"'`,;").rstrip(".:")
        if not tok:
            continue
        if tok.startswith("suite:"):
            tok = tok[len("suite:"):]
        tok = re.sub(r":\d+(?::\d+)?$", "", tok)
        if not tok or tok.startswith("-") or "://" in tok or ":" in tok:
            continue
        nt = norm_path(tok)
        if not nt or nt in (".", ".."):
            continue
        if not (PATH_SLASH_RE.match(nt) or PATH_EXT_RE.match(nt)):
            continue
        if skip_dirs:
            full = resolve_file(nt)
            if full and os.path.isdir(full):
                continue
        if nt not in seen:
            seen.add(nt)
            out.append(nt)
    return out

changed_or_added_tasks = [
    t for tid, t in curr_tasks.items()
    if tid not in prior_tasks or canon(prior_tasks[tid]) != canon(t)
]

def spec_cmd_paths(tokens):
    cmds = []
    for kind, target, _ in tokens:
        if kind == "red":
            t = curr_tasks.get(target) or prior_tasks.get(target) or {}
            if t.get("redCommand"):
                cmds.append(str(t["redCommand"]))
        elif kind == "acceptance":
            t = curr_tasks.get(target) or prior_tasks.get(target) or {}
            if t.get("acceptanceCmd"):
                cmds.append(str(t["acceptanceCmd"]))
        elif kind == "mechanical":
            ms = [m for m in curr_mechs if m.get("name") == target] or [m for m in prior_mechs if m.get("name") == target]
            for m in ms:
                if m.get("cmd"):
                    cmds.append(str(m["cmd"]))
    out, seen = [], set()
    for cmd in cmds:
        for p in extract_paths(cmd, skip_dirs=True):
            if p not in seen:
                seen.add(p)
                out.append(p)
    return out

TOKEN_RE = re.compile(
    r"^(?:(plan:)?mechanical:([^\s(),;:`—–]+)"
    r"|(red|acceptance|implement|verify|task):([^\s(),;:`—–/]+)"
    r"|(suite):([^\s(),;:`—–]+))"
)

def parse_tokens(raw_text):
    tokens = []
    for i, part in enumerate(re.split(r"\s+/\s+", raw_text.strip())):
        m = TOKEN_RE.match(part.strip())
        if not m:
            if i == 0:
                break
            continue
        if m.group(2) is not None:
            prefix = "plan:mechanical" if m.group(1) else "mechanical"
            tokens.append(("mechanical", m.group(2), f"{prefix}:{m.group(2)}"))
        elif m.group(3) is not None:
            tokens.append((m.group(3), m.group(4), f"{m.group(3)}:{m.group(4)}"))
        elif m.group(5) is not None:
            tokens.append(("suite", m.group(6), f"suite:{m.group(6)}"))
    return tokens

def is_addressed(kind, target, raw_text):
    if kind == "mechanical":
        p = [m for m in prior_mechs if m.get("name") == target]
        c = [m for m in curr_mechs if m.get("name") == target]
        return canon(p) != canon(c), f"mechanicalChecks[{target}]"
    if kind == "red":
        pt, ct = prior_tasks.get(target), curr_tasks.get(target)
        if (pt is None) != (ct is None):
            return True, f"{target}.redCommand/redDisposition"
        if pt is None:
            return False, f"{target}.redCommand/redDisposition"
        changed = (canon(pt.get("redCommand")) != canon(ct.get("redCommand"))
                   or canon(pt.get("redDisposition")) != canon(ct.get("redDisposition")))
        return changed, f"{target}.redCommand/redDisposition"
    if kind == "acceptance":
        pt, ct = prior_tasks.get(target), curr_tasks.get(target)
        if (pt is None) != (ct is None):
            return True, f"{target}.acceptance/acceptanceCmd"
        if pt is None:
            return False, f"{target}.acceptance/acceptanceCmd"
        changed = (canon(pt.get("acceptance")) != canon(ct.get("acceptance"))
                   or canon(pt.get("acceptanceCmd")) != canon(ct.get("acceptanceCmd")))
        return changed, f"{target}.acceptance/acceptanceCmd"
    if kind in ("implement", "verify", "task"):
        pt, ct = prior_tasks.get(target), curr_tasks.get(target)
        return canon(pt) != canon(ct), f"tasks[{target}]"
    if kind == "suite":
        np = norm_path(target)
        if canon(prior_spec.get("redSuite")) != canon(curr_spec.get("redSuite")):
            return True, f"redSuite/redCommand/owning task for {target}"
        all_ids = set(prior_tasks) | set(curr_tasks)
        for tid in all_ids:
            pr = str((prior_tasks.get(tid) or {}).get("redCommand") or "")
            cr = str((curr_tasks.get(tid) or {}).get("redCommand") or "")
            if (np in pr or np in cr or target in pr or target in cr) and pr != cr:
                return True, f"redSuite/redCommand/owning task for {target}"
        owners = set()
        om = re.search(r"\bowner\s+([A-Za-z0-9_.-]+)", raw_text)
        if om and om.group(1) in all_ids:
            owners.add(om.group(1))
        for tid in all_ids:
            for t in (prior_tasks.get(tid), curr_tasks.get(tid)):
                if not t:
                    continue
                if covers(t.get("writablePaths"), target):
                    owners.add(tid)
                rc = str(t.get("redCommand") or "")
                if np in rc or target in rc:
                    owners.add(tid)
        for tid in owners:
            if canon(prior_tasks.get(tid)) != canon(curr_tasks.get(tid)):
                return True, f"redSuite/redCommand/owning task for {target}"
        return False, f"redSuite/redCommand/owning task for {target}"
    return True, ""

unaddressed = []
seen_unaddressed = set()
not_checked = []
prev_label = os.path.basename(prev_path)

for x in items:
    if isinstance(x, dict):
        raw = str(x.get("failure") or x.get("title") or x.get("id") or "")
    else:
        raw = str(x)
    tokens = parse_tokens(raw)
    if not tokens:
        label = raw.strip() or "(unlabelled item)"
        if label not in not_checked:
            not_checked.append(label)
        continue
    results = [(kind, target, disp, *is_addressed(kind, target, raw)) for kind, target, disp in tokens]
    if any(ok for _, _, _, ok, _ in results):
        continue
    cited_paths = extract_paths(raw)
    if isinstance(x, dict) and isinstance(x.get("file"), str) and x["file"].strip():
        fp = norm_path(re.sub(r":\d+(?::\d+)?$", "", x["file"].strip()))
        if fp and fp not in cited_paths:
            cited_paths.append(fp)
    if any(covers(t.get("writablePaths"), to_repo_rel(p)) for p in cited_paths for t in changed_or_added_tasks):
        continue
    cmd_paths = spec_cmd_paths(tokens)
    mtime_paths = list(dict.fromkeys(cited_paths + cmd_paths))
    if prev_mtime is not None:
        edited = False
        for p in mtime_paths:
            full = resolve_file(p)
            if full and os.path.isfile(full):
                try:
                    if os.path.getmtime(full) > prev_mtime:
                        edited = True
                        break
                except OSError:
                    pass
        if edited:
            continue
    kind, target, disp, _, field = results[0]
    key = (kind, target)
    if key in seen_unaddressed:
        continue
    seen_unaddressed.add(key)
    cited_str = ", ".join(cited_paths) if cited_paths else "(none)"
    paths_str = ", ".join(mtime_paths) if mtime_paths else "(none)"
    unaddressed.append(
        f"  - {disp}: the plan changed but {field} did not, "
        f"no task covering {cited_str} was added or changed, "
        f"and none of {paths_str} changed since {prev_label} "
        f"— amend one of them or route the item elsewhere"
    )

if unaddressed:
    print("refuse")
    print(len(unaddressed))
    print("\n".join(unaddressed))
    if not_checked:
        print("  not checked (unmapped item kind): " + "; ".join(not_checked))
    raise SystemExit(0)

if not_checked:
    print("note")
    print("plan:     not checked (unmapped item kind): " + "; ".join(not_checked))
PY
) || die "cannot check whether the amended plan addressed plan-routed items"
  case "${PLAN_ADDRESSED%%$'\n'*}" in
    note) printf '%s\n' "$PLAN_ADDRESSED" | tail -n +2 ;;
    refuse)
      rm -f "$STAGE"
      {
        printf '\nBLOCKED: %s item(s) in %s are routed to the PLAN, and the amended plan did not address them.\n' \
          "$(printf '%s\n' "$PLAN_ADDRESSED" | sed -n 2p)" "$PREV_RESULT"
        printf 'Nothing dispatched; the run stays armed. Nothing was spent: args.json is unchanged, the\n'
        printf 'counters above were NOT written, result.json is unrotated.\n'
        printf '%s\n' "$(printf '%s\n' "$PLAN_ADDRESSED" | tail -n +3)"
        printf 'Amend the named field(s), add/update a task covering a cited path, edit a cited/command file, or route each item elsewhere, then run this command again.\n'
        printf 'Override (records nothing, gates nothing): work-redispatch.sh %s %s --dispatch --no-lint\n' \
          "$PLAN_ABS" "$ARGS_ABS"
      } >&2
      exit 3 ;;
  esac
fi

# ---------------------------------------------------------------- the selective re-run, derived
# On the staged args, so a gate below can still refuse without having committed the scope. Only on
# the --dispatch path: a re-hash-only call syncs a plan, it does not restructure a run.
#
# The dependency traversal reuses plan-lint.ts's `parseArgs` (the one normalisation of `dependsOn`)
# and its `taskGraph` (the layering work-dispatch.sh prints and workflow.js schedules by), so the
# graph closed over here is the graph that will run. A cycle is refused by falling back, not by
# laying out half of an unschedulable plan.
if [ "$DISPATCH" = "--dispatch" ]; then
  SEL=$(WORK_SEL_STAGE="$STAGE" WORK_SEL_PREV="$PREV_RESULT" WORK_SEL_VERDICT="$VERDICT" WORK_SEL_FULL="$FULL" \
        WORK_SEL_ROUND="$ROUND" WORK_SEL_HASH_CHANGED="$HASH_CHANGED" \
        WORK_SEL_PRIOR_ARGS="$ARGS_ABS" WORK_SEL_OLD_HASH="$OLD_HASH" WORK_SKILL="$SKILL" bun -e '
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
// coveredBy is plan-lint’s own writablePaths containment test — the one the lint rules use to decide
// which task delivers which artifact. Mapping a finding’s file by a second rule would scope a round
// by a boundary the plan is not linted against. stripLineSuffix is that same file’s one implementation
// of the location strip, shared with converge-check so the scope here and the split there agree.
const { parseArgs, taskGraph, coveredBy, stripLineSuffix } = await import(process.env.WORK_SKILL + "/scripts/plan-lint.ts")

const stage = process.env.WORK_SEL_STAGE!
const prevPath = process.env.WORK_SEL_PREV || ""
const round = Number(process.env.WORK_SEL_ROUND || "1") || 1
const hashChanged = process.env.WORK_SEL_HASH_CHANGED === "1"
const priorArgsPath = process.env.WORK_SEL_PRIOR_ARGS || ""
const oldHash = process.env.WORK_SEL_OLD_HASH || ""
const args = JSON.parse(readFileSync(stage, "utf8"))

const commit = (lines: string[]) => {
  writeFileSync(stage, JSON.stringify(args, null, 2) + "\n")
  console.log(lines.join("\n"))
  process.exit(0)
}

const tasks = parseArgs(args).tasks
const byId = new Map(tasks.map(t => [t.id, t]))
const PLAN_OWNER = "plan"
const ownerOf = (x: any) => (x && typeof x.ownerTask === "string" ? x.ownerTask.trim() : "")
const isBlocking = (f: any) => !!f && (f.severity === "critical" || f.severity === "major")
// Findings and rule spans may name an absolute path while writablePaths are project-relative.
const root = typeof args.projectDir === "string" ? args.projectDir.replace(/\/+$/, "") + "/" : ""
const rel = (p: string) => (root && p.startsWith(root) ? p.slice(root.length) : p)

// ---- the previous verdict, read ONCE -----------------------------------------------------------
let prev: any = null
let unreadable = ""
if (prevPath) {
  // WORK_SEL_VERDICT: the rewritten copy the plan-route override wrote when it rerouted anything; prevPath names it.
  try { prev = JSON.parse(readFileSync(process.env.WORK_SEL_VERDICT || prevPath, "utf8")) }
  catch (e) { unreadable = `previous result ${prevPath} is unreadable (${(e as Error).message})` }
  if (!unreadable && (prev === null || typeof prev !== "object" || Array.isArray(prev))) {
    prev = null
    unreadable = `previous result ${prevPath} is not a JSON object`
  }
}
const rec = (k: string) => (prev && Array.isArray(prev[k]) ? prev[k] : [])
const routes = rec("routes").filter((r: any) => r && typeof r === "object")
const planRouted = rec("planFindings").filter((x: any) => x && typeof x === "object")
const ruleIds = new Set(rec("rulesThatFailed").map((m: any) => m && typeof m === "object" ? String(m.name ?? "(unnamed)") : String(m)))

// Build fixes before selection so FULL carries them too; stale fixes must not survive a round.
// Only declared owners are valid taskFixes keys in workflow.js.
delete args.taskFixes
const taskFixes: Record<string, any[]> = {}
for (const x of [...routes, ...rec("findings").filter(isBlocking)]) {
  const owner = ownerOf(x)
  if (!owner || !byId.has(owner)) continue
  if (!taskFixes[owner]) taskFixes[owner] = []
  taskFixes[owner].push(x)
}
// The round rule check rescores every line changed since runBaseline, so a violation in a task the lens
// did not route fails the next round with nobody able to touch it. Every VIOLATED span of a failed rule
// (ruleVerdicts keeps them all; the digest string is capped) goes to EVERY task owning it, with its full list.
const spanOwners = new Set<string>()
const spanNote: string[] = []
const violated = rec("ruleVerdicts").filter((v: any) => v && typeof v === "object" && v.verdict === "VIOLATED" && Array.isArray(v.spans))
for (const id of ruleIds) {
  const spans = [...new Set(violated.filter((v: any) => v.rule === id).flatMap((v: any) => v.spans)
    .filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "").map((x: string) => rel(x.trim())))]
  if (!spans.length) continue
  const owned = new Map<string, string[]>()
  const unowned: string[] = []
  for (const span of spans) {
    const owners = tasks.filter(t => coveredBy(stripLineSuffix(span), t.writablePaths)).map(t => t.id)
    if (!owners.length) unowned.push(span)
    for (const o of owners) owned.set(o, [...(owned.get(o) ?? []), span])
  }
  const owners = tasks.map(t => t.id).filter(o => owned.has(o))
  for (const o of owners) {
    spanOwners.add(o)
    ;(taskFixes[o] ??= []).push({ failure: `rules:${id}`, cause: `${id} VIOLATED at ${owned.get(o)!.join(", ")}`,
                                  fix: `make ${id} pass at each listed span in your files` })
  }
  spanNote.push(`${id} -> ${owners.join(", ") || "(no task)"}${unowned.length ? ` (owned by no task: ${unowned.join(", ")})` : ""}`)
}
const fixNote: string[] = []
if (Object.keys(taskFixes).length) {
  args.taskFixes = taskFixes
  fixNote.push(`  taskFixes -> implementer prompts (M3): ${Object.entries(taskFixes).map(([id, xs]) => `${id}:${xs.length} item(s)`).join(", ")}`)
}
if (spanNote.length) fixNote.push(`  rule span owner(s) unioned into the scope: ${spanNote.join("; ")}`)

// ---- M1: PROVEN red adjudications, carried even on a FULL re-run -------------------------------
// An id alone cannot certify an amended redCommand; filter before every carry/settlement path.
const validRed = rec("red").filter((r: any) => {
  const task = r && byId.get(r.id)
  return task && task.redCommand && r.command === task.redCommand
})
const provenRed = validRed.filter((r: any) => r.verdict === "red-green")

// ---- scored carry-forward: MEASURED prior scores that carry a fingerprint ----------------------
// workflow.js reuses one only when its fingerprint (recomputed below, from the bytes on disk now) is equal, so
// carrying is safe on every path. --full is the one way to force a full re-audit.
const carryScores = rec("scores").filter((s: any) =>
  s && typeof s === "object" && Number.isFinite(s.composite) && typeof s.fingerprint === "string" && s.fingerprint)

const fullRun = (why: string, keepScores = true) => {
  delete args.onlyTasks
  delete args.priorResults
  const lines = [`selection: FULL re-run — ${why}`]
  // Carry proven RED independently of task scope; re-probing fixed code would refuse the round.
  const proven = round >= 2 && provenRed.length > 0
  const scores = keepScores ? carryScores : []
  if (proven || scores.length) {
    args.priorResults = { implemented: [], verified: [], red: proven ? provenRed : [], ...(scores.length ? { scores } : {}) }
  }
  if (proven) lines.push(`  carried red adjudications, NOT re-probed (M1): ${provenRed.map((r: any) => r.id).join(", ")}`)
  if (scores.length) lines.push(`  carried measured scores, reused where the fingerprint is unchanged: ${scores.length}`)
  commit([...lines, ...fixNote])
}

if (process.env.WORK_SEL_FULL === "1") fullRun("--full was given", false)
if (args.readOnly) fullRun("readOnly run — there is no task channel to scope")
if (!prevPath) fullRun("no previous result.json or result-round<N>.json in the run dir to scope from")
if (unreadable) fullRun(unreadable)

const reported = prev.tasksThatFlagged
if (!Array.isArray(reported) || reported.some((x: unknown) => typeof x !== "string"))
  fullRun(`previous result ${prevPath} has no readable tasksThatFlagged`)

// Mechanical checks and rules always re-run; narrowing needs a route for every failed check.
const mechFailed: string[] = [
  ...rec("mechanicalThatFailed").map((m: any) => m && typeof m === "object" ? String(m.name ?? "(unnamed)") : String(m)),
  ...rec("rulesThatFailed").map((m: any) => m && typeof m === "object" ? String(m.name ?? "(unnamed)") : String(m))
]
// The digest names a rule failure by its runner, `rules:<ruleChecks.name>`, never by rule id, so a
// route quoting it is the route for every rule id that runner failed.
const ruleRunner = args.ruleChecks && typeof args.ruleChecks.name === "string" ? `rules:${args.ruleChecks.name}`.toLowerCase() : ""
const routeFor = (name: string) => routes.find((r: any) => {
  const o = ownerOf(r)
  const failure = String(r.failure ?? "").toLowerCase()
  return (o === PLAN_OWNER || byId.has(o)) &&
    (failure.includes(name.toLowerCase()) || (ruleRunner !== "" && ruleIds.has(name) && failure.includes(ruleRunner)))
})
const mechNote: string[] = []
const mechToTask = mechFailed.filter(n => byId.has(ownerOf(routeFor(n))))
if (mechToTask.length)
  mechNote.push(`  mechanical/rule failure(s) the lens routed to an owner (M2): ${mechToTask.map(n => `${n} -> ${ownerOf(routeFor(n))}`).join(", ")}`)
// Unioned in rather than read out of `tasksThatFlagged` alone: workflow.js already puts a route’s valid
// owner in that selector, and doing it again here costs nothing and keeps the narrowing alive for a
// verdict transcribed without the union. An owner the lens NAMED is an owner.
const routedOwners = [...new Set(routes.map(ownerOf).filter((o: string) => byId.has(o)))]
// A failed check the lens routed to NOTHING is attributable to nothing: narrowing would leave the fix
// outside the implementer’s reach, and checks re-run whatever the scope, so the round would
// fail on the same check with nobody able to touch it.
const unroutedMech = mechFailed.filter(n => !routeFor(n))
if (unroutedMech.length)
  fullRun(`the previous verdict has ${unroutedMech.length} mechanical/rule check(s) failed with no lens route to a valid owner (${unroutedMech.join(", ")}) — an unattributed failure’s fix must not be scoped out`)

// ---- spec diff: human edits to unflagged tasks narrow instead of forcing FULL ------------------
const canonicalJson = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]"
  const obj = v as Record<string, unknown>
  return "{" + Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}"
}
const validTaskList = (xs: unknown): xs is Array<Record<string, unknown> & { id: string }> => {
  if (!Array.isArray(xs)) return false
  const ids = new Set<string>()
  for (const t of xs) {
    if (!t || typeof t !== "object" || Array.isArray(t)) return false
    const id = (t as Record<string, unknown>).id
    if (typeof id !== "string" || !id.trim() || ids.has(id)) return false
    ids.add(id)
  }
  return true
}

let specChanged: string[] = []
if (hashChanged) {
  const runDir = dirname(stage)
  const archivedPlan = oldHash && oldHash !== "(absent)" ? join(runDir, `plan-${oldHash.slice(0, 12)}.md`) : ""
  let priorTasks: unknown = null
  let priorSrc = ""
  if (archivedPlan && existsSync(archivedPlan)) {
    priorSrc = archivedPlan
    try {
      const m = readFileSync(archivedPlan, "utf8").match(/<!--\s*work:dispatch\s*([\s\S]*?)-->/)
      if (!m) throw new Error("missing <!-- work:dispatch --> block")
      const blk = JSON.parse(m[1])
      const blkArgs = blk && typeof blk === "object" && blk.args && typeof blk.args === "object" ? blk.args : blk
      priorTasks = blkArgs?.tasks
    } catch (e) {
      fullRun(`prior spec ${archivedPlan} is unreadable (${(e as Error).message})`)
    }
  } else {
    priorSrc = priorArgsPath || "prior args.json"
    try {
      const priorArgs = JSON.parse(readFileSync(priorArgsPath, "utf8"))
      priorTasks = priorArgs?.tasks
    } catch (e) {
      fullRun(`prior spec ${priorSrc} is unreadable (${(e as Error).message})`)
    }
  }
  if (!validTaskList(priorTasks))
    fullRun(`prior spec ${priorSrc} has no readable tasks[]`)
  if (!validTaskList(args.tasks))
    fullRun("current args.json has no readable tasks[]")
  const priorById = new Map(priorTasks.map(t => [t.id, t]))
  const currById = new Map(args.tasks.map(t => [t.id, t]))
  const added = args.tasks.filter(t => !priorById.has(t.id)).map(t => t.id)
  const removed = priorTasks.filter(t => !currById.has(t.id)).map(t => t.id)
  if (added.length || removed.length) {
    const parts = [added.length ? `added: ${added.join(", ")}` : "", removed.length ? `removed: ${removed.join(", ")}` : ""].filter(Boolean)
    fullRun(`spec diff cannot map changed task ids (${parts.join("; ")})`)
  }
  specChanged = args.tasks.filter(t => canonicalJson(priorById.get(t.id)) !== canonicalJson(t)).map(t => t.id)
}

// Prefer ownerTask to file containment; both selections are closed under dependents below.
let flagged = [...new Set([...reported, ...routedOwners])]
let lensScoped = ""
if (routedOwners.length && reported.length !== flagged.length)
  mechNote.push(`  route owner(s) unioned into the scope: ${routedOwners.filter((o: string) => !reported.includes(o)).join(", ")}`)
flagged = [...new Set([...flagged, ...spanOwners])]
if (flagged.length === 0) {
  const blocking = rec("findings").filter(isBlocking)

  // A plan-only amendment (no task entry changed) needs re-judging, not implementation, with every
  // task record carried. When specChanged is non-empty, a task entry was amended so those tasks
  // (plus transitive dependents) must re-run instead of a zero-implementer round.
  if (planRouted.length && !unroutedMech.length && !specChanged.length && blocking.every((f: any) => ownerOf(f) === PLAN_OWNER)) {
    if (!hashChanged)
      fullRun("every open item is routed to the plan and the spec hash did not change — nothing in a round can close them")
    // workflow.js REFUSES onlyTasks: [] unless priorResults carries every task, because the task
    // dimensions would otherwise read as clean against an empty set. Checked here so the refusal is a
    // fallback to FULL rather than a round that dies after dispatch.
    const missing = tasks
      .filter(t => !rec("implemented").some((r: any) => r && r.id === t.id) ||
                   !rec("verified").some((r: any) => r && r.id === t.id) ||
                   (t.redCommand && !validRed.some((r: any) => r.id === t.id)))
      .map(t => t.id)
    if (missing.length)
      fullRun(`every open item is routed to the plan, but the previous verdict settles no implemented/verified/current-command red record for ${missing.join(", ")} — a zero-implementer round would judge those dimensions against an empty set`)
    args.onlyTasks = []
    args.priorResults = { implemented: rec("implemented"), verified: rec("verified"), red: validRed }
    commit([
      `selection: ZERO-IMPLEMENTER round — ${planRouted.length} open item(s) routed to the plan, and the spec hash CHANGED`,
      "  onlyTasks: [] — no implementer is dispatched; the mechanical checks and the lens re-judge the amended tree",
      `  all ${tasks.length} task(s) carried with their implemented/verified/red records: ${tasks.map(t => t.id).join(", ")}`,
      ...mechNote, ...fixNote,
    ])
  }

  if (!blocking.length && !specChanged.length)
    fullRun("the previous verdict flagged no task and carries no surviving blocking finding — a readOnly run, or a FAIL there is nothing to scope from")

  // Plan-routed findings are addressed by the amended task(s) in specChanged; do not treat them as
  // unmapped orphans that force a FULL fallback.
  const taskBlocking = specChanged.length ? blocking.filter((f: any) => ownerOf(f) !== PLAN_OWNER) : blocking
  if (taskBlocking.length) {
    const scopedTo = new Set<string>()
    const mapped: string[] = []
    const orphan: string[] = []
    for (const f of taskBlocking) {
      const declared = ownerOf(f)
      if (byId.has(declared)) {
        scopedTo.add(declared)
        mapped.push(`${f.title || "(untitled)"} -> ${declared} (ownerTask)`)
        continue
      }
      // Finding files may include :line[-line][:column]; writablePaths contain paths, not locations.
      const raw = typeof f.file === "string" ? f.file.trim() : ""
      const file = raw ? stripLineSuffix(rel(raw)) : ""
      const owns = file ? tasks.filter(t => coveredBy(file, t.writablePaths)).map(t => t.id) : []
      if (!owns.length) { orphan.push(`${f.lens || "?"}: ${f.title || "(untitled)"}${file ? ` (${file})` : " (names no file)"}`); continue }
      for (const id of owns) scopedTo.add(id)
      mapped.push(`${file} -> ${owns.join("/")}`)
    }
    // ONE unmapped finding is enough to fall back: scoping to the rest would carry a task the
    // unmapped finding may be about, and its "verified" record was earned before the fix.
    if (orphan.length)
      fullRun(`a lens-only FAIL, but ${orphan.length} blocking finding(s) map to no task’s writablePaths — ${orphan.join("; ")}`)

    flagged = [...scopedTo]
    lensScoped = `  lens-only FAIL: ${taskBlocking.length} blocking finding(s) map to ${flagged.join(", ")} — ${mapped.join("; ")}`
  }
}

const seed = [...new Set([...flagged, ...specChanged])]
if (seed.length === 0)
  fullRun("the previous verdict flagged no task — a readOnly run, or a FAIL carried entirely by the lens or the mechanical checks, which name no task to scope to")

const unknown = flagged.filter((id: string) => !byId.has(id))
if (unknown.length) fullRun(`the previous verdict flags ${unknown.join(", ")}, absent from tasks[]`)
const graph = taskGraph(tasks, args.projectDir)
if (graph.cycle)
  fullRun(`dependency cycle among ${graph.cycle.join(", ")} — dependents cannot be closed`)
const depsById = new Map<string, string[]>()
for (const e of graph.edges) {
  const ds = depsById.get(e.to) ?? []
  ds.push(e.from)
  depsById.set(e.to, ds)
}

const has = (k: string, id: string) => rec(k).some((r: any) => r && r.id === id)
/** A carried task must be PROVEN settled by the previous verdict, or it is not independent. */
const settled = (t: { id: string; redCommand: string | null }) =>
  has("implemented", t.id) && has("verified", t.id) && (!t.redCommand || validRed.some((r: any) => r.id === t.id))

const why = new Map<string, string>(flagged.map((id: string) => [id, "flagged"]))
for (const id of specChanged) if (!why.has(id)) why.set(id, "spec-diff")
const selected = new Set<string>(seed)
for (;;) {
  // Transitive dependents: anything reading a re-run task’s output was verified against code that
  // is about to change, so its carried verdict is stale.
  let grew = false
  for (const t of tasks)
    if (!selected.has(t.id) && (depsById.get(t.id) ?? []).some(d => selected.has(d))) {
      selected.add(t.id); why.set(t.id, "dependent"); grew = true
    }
  if (grew) continue
  const unproven = tasks.filter(t => !selected.has(t.id) && !settled(t))
  if (!unproven.length) break
  for (const t of unproven) { selected.add(t.id); why.set(t.id, "unproven") }
}

const pick = (label: string) => tasks.filter(t => why.get(t.id) === label).map(t => t.id)
const only = tasks.filter(t => selected.has(t.id)).map(t => t.id)
const carried = tasks.filter(t => !selected.has(t.id)).map(t => t.id)
if (!carried.length) fullRun(`every task is selected (${only.join(", ")}) — nothing left to carry`)

// M1 again, on the scoped path: a re-run task whose PROVEN red pair is carried is not re-probed either,
// so its adjudication has to travel even though it is not in `carried`.
const carry = (k: string) => rec(k).filter((r: any) => r && carried.includes(r.id))
const carryRed = [...validRed.filter((r: any) => carried.includes(r.id)),
                  ...provenRed.filter((r: any) => !carried.includes(r.id))]
args.onlyTasks = only
args.priorResults = { implemented: carry("implemented"), verified: carry("verified"), red: carryRed,
                      ...(carryScores.length ? { scores: carryScores } : {}) }

const lines = [`selection: ${only.length} of ${tasks.length} tasks re-run — ${only.join(", ")}`]
if (pick("flagged").length) lines.push(`  flagged by ${prevPath.replace(/^.*\//, "")}: ${pick("flagged").join(", ")}`)
if (specChanged.length) lines.push(`  spec-diff changed: ${specChanged.join(", ")}`)
if (lensScoped) lines.push(lensScoped)
lines.push(...mechNote)
if (pick("dependent").length) lines.push(`  + transitive dependents:  ${pick("dependent").join(", ")}`)
if (pick("unproven").length)
  lines.push(`  + unproven if carried:    ${pick("unproven").join(", ")} (the previous verdict settles no implemented/verified/red record for them)`)
lines.push(`  carried with their red adjudication: ${carried.join(", ")}`)
const reprobed = only.filter(id => { const t = byId.get(id); return t && t.redCommand && !provenRed.some((r: any) => r.id === id) })
if (provenRed.length)
  lines.push(`  proven red carried, NOT re-probed (M1): ${provenRed.map((r: any) => r.id).join(", ")}${reprobed.length ? `; re-probed: ${reprobed.join(", ")}` : ""}`)
lines.push(...fixNote)
if (carryScores.length) lines.push(`  scored items carried by fingerprint: up to ${carryScores.length} (an item is re-audited when an input byte moved or a task may write it)`)
lines.push("  the lens and the mechanical checks judge the whole deliverable and are NOT narrowed")
commit(lines)
') || die "selective re-run derivation failed — refusing to dispatch an unscoped round"
  printf '%s\n' "$SEL"
fi

# TIER 1, on the staged args and before anything is committed. plan-lint exits 1 when it HAS
# findings and 2 when it cannot read the run, and pipefail is on: never read a pipeline's status
# here, and never fall back to 0 — a gate that cannot count must fail CLOSED.
if [ "$DISPATCH" = "--dispatch" ] && [ "$LINT" = 1 ]; then
  bun "$SKILL/scripts/plan-lint.ts" "$STAGE" || true
  lint_json=$(bun "$SKILL/scripts/plan-lint.ts" "$STAGE" --json 2>/dev/null) || true
  blocking=$(printf '%s' "$lint_json" | python3 -c \
    'import json,sys; f=json.load(sys.stdin)["findings"]; print(sum(1 for x in f if x["severity"] in ("critical","major")))' 2>/dev/null) || true
  case "$blocking" in
    ''|*[!0-9]*)
      echo "plan-lint did not return a countable verdict — refusing to dispatch unlinted." >&2
      rm -f "$STAGE"; exit 3 ;;
  esac
  if [ "$blocking" -gt 0 ]; then
    rm -f "$STAGE"
    cat >&2 <<MSG

BLOCKED: $blocking major/critical plan-lint finding(s). Nothing dispatched; the run stays armed.
Nothing was spent: args.json is unchanged, the counters above were NOT written, result.json is unrotated.
These are decidable from the plan's own fields — fix the plan, then re-run this command.
Also run, on a quiet tree:  bun $SKILL/scripts/plan-preflight.ts "$PLAN_ABS" --cwd "$(pwd)"
Override (records nothing, gates nothing): work-redispatch.sh $PLAN_ABS $ARGS_ABS --dispatch --no-lint
MSG
    exit 3
  fi
fi

# The kind map, re-resolved every round on the staged args through work-dispatch.sh's one
# implementation. The flag form replaces the whole object, so a previous round's kindModels cannot
# survive into a --provider round. lensProvider is resolved, and refused, here too. A refusal spends
# nothing, exactly like the gates around it.
if [ "$DISPATCH" = "--dispatch" ]; then
  bash "$SKILL/scripts/work-dispatch.sh" --resolve-routing "$STAGE" "$(basename "$RUN_DIR")" "$PROVIDER" || {
    rr=$?
    rm -f "$STAGE"
    printf '\nNothing was spent: args.json is unchanged, the counters above were NOT written, result.json is unrotated.\n' >&2
    exit "$rr"
  }
fi

# TIER 2, on the staged args and still before anything is committed: the same probe work-dispatch.sh
# runs, invoked as its subcommand so there is one implementation of the classification.
# --no-red-probe still records the before-run (mode `record`) and refuses nothing.
if [ "$DISPATCH" = "--dispatch" ]; then
  if [ "$REDPROBE" = 1 ]; then rpmode=gate; else rpmode=record; fi
  bash "$SKILL/scripts/work-dispatch.sh" --red-probe "$STAGE" "$rpmode" || {
    rp=$?
    rm -f "$STAGE"
    printf '\nNothing was spent: args.json is unchanged, the counters above were NOT written, result.json is unrotated.\n' >&2
    exit "$rp"
  }
fi

# Scored carry-forward: today's input bytes, recomputed every round (never carried), so workflow.js
# compares the previous round's fingerprints with what is on disk now.
if [ "$DISPATCH" = "--dispatch" ]; then
  bash "$SKILL/scripts/work-dispatch.sh" --scored-fingerprints "$STAGE" || {
    rm -f "$STAGE"
    printf '\nNothing was spent: args.json is unchanged, the counters above were NOT written, result.json is unrotated.\n' >&2
    exit 1
  }
fi

# A DRY RUN COMMITS NOTHING. It used to commit everything but the farm-out: the staged args landed
# over args.json with `rounds` advanced, result.json was rotated to result-round<n>.json, and the plan
# was archived — then it printed "nothing dispatched". So the one command someone reaches for to see
# what a round WOULD do spent the round and destroyed the verdict the next round needed to scope from,
# and a second look had to be taken against state the first look had already moved.
#
# Reported, not silently skipped: the staged args exist and the round number is known, so what would
# have been written is printed instead of written. The gates above have all run by now — the whole
# point of the flag — and a refusal there exits before reaching this.
if [ -n "${WORK_REDISPATCH_DRYRUN:-}" ] && [ "$DISPATCH" = "--dispatch" ]; then
  bash "$SKILL/scripts/work-dispatch.sh" --red-summary "$STAGE"
  printf 'WOULD advance: rounds -> %s in %s\n' "$ROUND" "$ARGS_ABS"
  printf 'WOULD archive: the plan at %s beside the run\n' "$PLAN_ABS"
  if [ -e "$RUN_DIR/result.json" ]; then
    n=1
    while [ -e "$RUN_DIR/result-round$n.json" ]; do n=$((n+1)); done
    printf 'WOULD rotate:  result.json -> result-round%s.json\n' "$n"
  fi
  rm -f "$STAGE"
  echo "WORK_REDISPATCH_DRYRUN: nothing dispatched, and nothing written — args.json and result.json are untouched."
  exit 0
fi

# Without --dispatch nothing runs, so nothing is committed either. Writing the new specHash here made
# the --dispatch that followed see OLD == NEW and refuse an amended plan as unchanged (hidden-figures
# 1004-chinco-gap); the call reports what the hash WOULD become and leaves args.json as it was.
if [ "$DISPATCH" != "--dispatch" ]; then
  bash "$SKILL/scripts/work-dispatch.sh" --red-summary "$STAGE"
  rm -f "$STAGE"
  echo "No --dispatch: nothing written — args.json is untouched; --dispatch re-syncs and re-hashes it."
  exit 0
fi

# The round's own baseline, taken last so the gates' red probes are already in it: roundBaseline is the
# tree now, priorRoundEnd the roundEndTree work-checks.sh recorded when the round just finished. scope-check.sh
# exempts a path changed between the two and not since — an orchestrator edit between rounds, not a task's.
# Only the LIVE result.json names the round just finished: a rotated one predates a round that died, and its
# end tree would exempt that dead round's unchecked edits. Both keys are re-derived every round, never carried.
python3 - "$STAGE" "$PREV_RESULT" "$SKILL/scripts/tree-snapshot.sh" <<'PY' || { rm -f "$STAGE"; die "cannot stamp the round baseline into the staged args"; }
import json, os, re, subprocess, sys
stage, prev, snapshot = sys.argv[1:4]
SHA = re.compile(r"[0-9a-f]{40,64}")
with open(stage) as fh:
    a = json.load(fh)
a.pop("roundBaseline", None)
a.pop("priorRoundEnd", None)
# A readOnly run never writes projectDir's .git, which a snapshot would.
if a.get("readOnly") is not True and isinstance(a.get("projectDir"), str):
    s = subprocess.run(["bash", snapshot, a["projectDir"]], capture_output=True, text=True, check=False).stdout.strip()
    if SHA.fullmatch(s):
        a["roundBaseline"] = s
    end = None
    if prev and os.path.basename(prev) == "result.json":
        try:
            with open(prev) as fh:
                end = json.load(fh).get("roundEndTree")
        except (OSError, ValueError, AttributeError):
            end = None
    if isinstance(end, str) and SHA.fullmatch(end):
        a["priorRoundEnd"] = end
with open(stage, "w") as fh:
    json.dump(a, fh, indent=2, ensure_ascii=False)
    fh.write("\n")
if "roundBaseline" in a and "priorRoundEnd" in a:
    print(f"round:    baseline {a['roundBaseline'][:12]}, prior round end {a['priorRoundEnd'][:12]} — "
          "paths changed between them and not since are out of scope")
else:
    print("round:    no " + " or ".join(k for k in ("roundBaseline", "priorRoundEnd") if k not in a)
          + " — scope is judged against the run baseline alone")
PY

mv "$STAGE" "$ARGS_ABS"

# The plan, archived with the round that will run under it — the FAIL loop amends the plan every
# round, and `.claude/plans/` preserves none of them. Only on --dispatch: a re-hash-only call runs
# nothing, so it has no round to archive against. One implementation, in work-dispatch.sh.
if [ "$DISPATCH" = "--dispatch" ]; then
  bash "$SKILL/scripts/work-dispatch.sh" --archive-plan "$PLAN_ABS" "$RUN_DIR" "$NEW_HASH"
  # The plan-sync above copies mechanicalChecks/ruleChecks back from the live plan when they changed, so the
  # gates are re-pointed at the snapshot on the args that will run, through work-dispatch.sh's one implementation.
  bash "$SKILL/scripts/work-dispatch.sh" --freeze-plan-refs "$ARGS_ABS" "$PLAN_ABS" "$FROZEN"
fi

# The same red column work-dispatch.sh prints, from its one implementation: gated vs dispositioned,
# each disposition echoed so a task carrying one is visible rather than silently ungated.
bash "$SKILL/scripts/work-dispatch.sh" --red-summary "$ARGS_ABS"

[ "$DISPATCH" = "--dispatch" ] || exit 0

RESULT="$RUN_DIR/result.json"
if [ -e "$RESULT" ]; then
    n=1
    while [ -e "$RUN_DIR/result-round$n.json" ]; do n=$((n+1)); done
    mv "$RESULT" "$RUN_DIR/result-round$n.json"
    printf 'rotated:  result.json -> result-round%s.json\n' "$n"
fi

# A previous round's loop.exit would be read as THIS round's by work-hold and the watcher; clear it
# before launch, as work-dispatch.sh does.
rm -f -- "$RUN_DIR/loop.exit"

LOG="$RUN_DIR/run-$(date +%H%M%S).log"

# setsid detaches the SESSION, not the resource domain: rounds 2..N would otherwise stay in the
# terminal's cgroup, which is what the measured systemd-oomd kill exploited. Round 1 is scoped in
# work-dispatch.sh; the continuation is the long unattended part, so it needs the same treatment.
# PROBED, never assumed — a container or a non-systemd host must still dispatch. Losing the scope is
# a warning; refusing to run would be the regression.
SYSTEMD_RUN=${WORK_SYSTEMD_RUN:-systemd-run}
RUN_ID=$(basename "$RUN_DIR")
scope=none
scope_why=""
scope_unit=""
if [ "${WORK_NO_SCOPE:-}" = "1" ]; then
  scope_why="WORK_NO_SCOPE=1"
elif ! command -v "$SYSTEMD_RUN" > /dev/null 2>&1; then
  scope_why="$SYSTEMD_RUN not found"
elif ! "$SYSTEMD_RUN" --user --scope --quiet --collect -- true > /dev/null 2>&1; then
  scope_why="no reachable systemd user manager"
else
  scope=transient
  # A unit name is a restricted charset; the run id is author-supplied, so map anything else out
  # rather than handing systemd a name it will reject. The pid keeps this round from colliding with
  # a previous one still live.
  scope_unit="work-$(printf '%s' "$RUN_ID" | tr -c '[:alnum:]_.\-' '_')-$$.scope"
fi

# The wrapper hosting the round: the override when given, else claude running the kind map's ids.
HOST=${PROVIDER:-claude}

# One argument vector, so the two dispatch paths cannot drift apart.
# work-round.sh runs the whole round: the workflow's agents, the checks, the digest, the ONE lens row.
farm_cmd=(env WORK_FARM="$FARM" bash "${WORK_ROUND:-$SKILL/scripts/work-round.sh}"
    "$ARGS_ABS" "$RESULT" "$(pwd)" "$HOST")

if [ "$scope" = transient ]; then
  setsid nohup "$SYSTEMD_RUN" --user --scope --collect --quiet --unit "$scope_unit" \
      -- "${farm_cmd[@]}" > "$LOG" 2>&1 < /dev/null &
else
  # `set -e` is on here, so this is an if rather than a && short-circuit that would exit the script
  # on an empty reason.
  if [ -n "$scope_why" ]; then
    echo "WARNING: redispatching without a transient scope ($scope_why) — the round
shares this terminal's cgroup and dies with it, or with an oomd kill against it." >&2
  fi
  setsid nohup "${farm_cmd[@]}" > "$LOG" 2>&1 < /dev/null &
fi

# Which path was taken, on stdout and unconditionally: a round that quietly lost its scope is exactly
# the round that later dies without a verdict, so the fact has to be in the output either way.
echo "scope: $scope${scope_unit:+ ($scope_unit)}${scope_why:+ — $scope_why}"

printf 'dispatched, log: %s (provider: %s)\n' "$LOG" "$HOST"
printf 'wait with a Monitor on %s, then run work-result.sh on it\n' "$RESULT"
