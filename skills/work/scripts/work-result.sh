#!/usr/bin/env bash
# work-result.sh — adjudicate a work run's result JSON, then print its verdict and score table.
#
#   work-result.sh <work-result.json>
#
# exit 0  shape is a work gate return, mechanical claims verified, overallPass true
# exit 1  same, but overallPass false — the run FAILED. Verdict and score table still print on stdout.
# exit 2  refused — stdout stays empty, every reason is named on stderr
#
# THIS EXIT CODE IS THE VERDICT. Never read overallPass out of the file directly.
#
# Adjudication: `args.json` beside the result declares each mechanical check's cmd. Shape, selector
# consistency, kill-code refusal (124/137/143), and readOnly tree guards always run. Mechanical shell
# re-runs are skipped only for checks claiming exitCode 0 when `args.json.resultProvenance` proves
# the file came unmodified from a script-produced path (`work-checks` via work-stage.mjs assemble, or
# `farm-extract` via farm.sh extracting .result from tasks/<id>.output) and its source artifact still
# matches by sha256 and contents; claimed non-zero failures still re-run so probe-side flakes are
# refused rather than trusted. Any absence or mismatch falls back to re-running every declared check
# in projectDir (in the run tree, for a round run-tree.py isolated). Exit code -1 (unreported probe sentinel)
# is skipped as a FAIL, not refused. A PASS from the run tree lands its diff in projectDir before exit 0.
set -euo pipefail

# key -> required JSON type. Must stay identical to the gate return at the tail of
# ../workflow.js; a key that drifts out of that return silently reads as "missing" here.
#
# The gate return also carries `judged` (string), `implemented`, `verified`, `carried`, `dispositions`,
# `mechanical`, `scores` (arrays), and — conditionally — `red` and `residue`. Only the keys
# below are required: the rest are either advisory or emitted by one mode. OPTIONAL names the ones whose
# type is still checked WHEN PRESENT, so a mode-specific key cannot arrive malformed.
#
# Keep the required subset compatible with older returns; routes and planFindings are optional arrays.
CONTRACT='{
  "overallPass": "boolean",
  "verdict": "string",
  "scoreTable": "object",
  "findings": "array",
  "tasksThatFlagged": "array",
  "mechanicalThatFailed": "array",
  "lensesThatFlagged": "array",
  "rulesThatFailed": "array"
}'
OPTIONAL='{
  "red": "array",
  "residue": "array",
  "routes": "array",
  "planFindings": "array",
  "ruleVerdicts": "array",
  "lensChecklist": "array"
}'

die() { printf 'work-result.sh: %s\n' "$*" >&2; exit 2; }

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH"

FILE="${1:-}"
[ -n "$FILE" ] || die "usage: work-result.sh <work-result.json>"
[ -e "$FILE" ] || die "no such file: $FILE"
[ -f "$FILE" ] || die "not a regular file: $FILE"
[ -r "$FILE" ] || die "not readable: $FILE"
[ -s "$FILE" ] || die "empty file: $FILE — the delegated run wrote nothing"

# Slurped so a whitespace-only file (which `jq empty` accepts, emitting no value) and a file
# holding several concatenated values are both distinguishable from one well-formed object.
if ! SLURP=$(jq -s '.' -- "$FILE" 2>&1); then
  printf 'work-result.sh: %s is not valid JSON\n%s\n' "$FILE" "$SLURP" >&2
  exit 2
fi
NVALS=$(printf '%s' "$SLURP" | jq 'length')
[ "$NVALS" = "1" ] || die "$FILE holds $NVALS JSON values, expected exactly 1"

# AN ABANDONED RUN IS A VERDICT, NOT A MALFORMED RETURN. `work-abandon.sh` writes this shape when the
# USER walks away from a run, and it deliberately carries none of the gate keys — there was no gate.
# Without this branch it reads as REFUSED (exit 2, could-not-run), which is the one code a caller
# cannot act on: exit 1 says what is true, the run did not pass.
if printf '%s' "$SLURP" | jq -e '.[0] | (type == "object") and (.abandoned == true)' >/dev/null 2>&1; then
  printf '%s' "$SLURP" | jq -r '.[0] | "verdict: ABANDONED by the user — \(.why // "no reason recorded")  (at \(.at // "unknown"))"'
  exit 1
fi

# THE WORKFLOW TOOL'"'"'S ENVELOPE, UNWRAPPED RATHER THAN REFUSED. The child that transcribes the run is
# told to write "the returned object"; the Workflow TOOL hands it {summary, agentCount, logs, result,
# …} whose `result` is the workflow script'"'"'s own return, and a child that takes the tool result
# literally writes the envelope. Observed 2026-09-28 in a farm.sh --workflow run: a complete, correct
# FAIL verdict sat under `.result` and this script refused it as "missing required key: overallPass" —
# a real verdict reported as could-not-run, which is the one code a caller cannot act on. The prompt in
# farm.sh now names the envelope explicitly; this stays tolerant because the writer is a model and the
# envelope is unambiguous — no gate keys at the top, all of them one level down.
UNWRAPPED=0
if printf '%s' "$SLURP" | jq -e '
  .[0] as $r
  | ($r | type) == "object"
    and (($r | has("overallPass")) | not)
    and (($r.result // null) | type) == "object"
    and ($r.result | has("overallPass"))' >/dev/null 2>&1; then
  printf 'work-result.sh: unwrapped the Workflow tool envelope — the gate return was nested under .result (top level: %s)\n' \
    "$(printf '%s' "$SLURP" | jq -r '.[0] | keys | join(", ")')" >&2
  SLURP=$(printf '%s' "$SLURP" | jq '[ .[0].result ]')
  UNWRAPPED=1
fi

PROBLEMS=$(printf '%s' "$SLURP" | jq -r --argjson contract "$CONTRACT" --argjson optional "$OPTIONAL" '
  .[0] as $r
  | if ($r | type) != "object" then
      "the return is a \($r | type), not an object — a work gate return is a single JSON object"
    else
      ( $contract | to_entries[]
        | .key as $k | .value as $want
        | if ($r | has($k)) | not then "missing required key: \($k)"
          elif ($r[$k] | type) != $want then "\($k): expected \($want), got \($r[$k] | type)"
          else empty end ),
      ( $optional | to_entries[]
        | .key as $k | .value as $want
        | if ($r | has($k)) and ($r[$k] | type) != $want
          then "\($k): expected \($want), got \($r[$k] | type)" else empty end ),
      # residue is COUNTED from the array, never read out of the transcribed table — a table saying 0
      # beside a non-empty residue would report a frozen round as having raised nothing fresh.
      ( if ($r | has("residue")) and ($r.residue | type) == "array" then
          ( $r.scoreTable | if type == "object" then .residue else null end ) as $claimed
          | if $claimed == null then "residue is present but scoreTable reports no residue count"
            elif $claimed != ($r.residue | length)
            then "scoreTable.residue is \($claimed), the residue array holds \($r.residue | length)"
            else empty end
        else empty end ),
      # overallPass is the exit code, so it must agree with the selectors it was computed from
      # (workflow.js: overallPass => all four empty); a PASS over a non-empty selector is refused. The reverse is not
      # checked: a FAIL is the safe direction.
      ( ( [ "tasksThatFlagged", "mechanicalThatFailed", "lensesThatFlagged", "rulesThatFailed" ]
          | map(select(. as $k | ($r[$k] | type) == "array" and ($r[$k] | length) > 0)) ) as $nonempty
        | if $r.overallPass == true and ($nonempty | length) > 0
          then "overallPass is true but \($nonempty | join(", ")) is non-empty — a PASS needs all four selectors empty"
          else empty end )
    end
')

if [ -n "$PROBLEMS" ]; then
  printf 'work-result.sh: REFUSED — %s is not a work gate return:\n' "$FILE" >&2
  printf '%s\n' "$PROBLEMS" | sed 's/^/  - /' >&2
  exit 2
fi

RESULT=$(printf '%s' "$SLURP" | jq '.[0]')
OVERALL=$(printf '%s' "$RESULT" | jq -r '.overallPass')

# ---- adjudication: every declared mechanical check is re-run in this shell --------------------
# args.json is the dispatched parameter file (work-dispatch.sh writes it beside result.json). It is
# the only record of what each check's cmd actually was; without it there is nothing to re-run, so a
# missing one refuses rather than skipping — a skip would read as an adjudicated pass.
ARGS="$(dirname -- "$FILE")/args.json"
[ -e "$ARGS" ] || die "no args.json beside $FILE — nothing to adjudicate the mechanical claims against"
[ -f "$ARGS" ] || die "not a regular file: $ARGS"
[ -r "$ARGS" ] || die "not readable: $ARGS"
jq -e 'type == "object"' -- "$ARGS" >/dev/null 2>&1 || die "$ARGS is not a JSON object"

CWD=$(jq -r '.projectDir // empty' -- "$ARGS")
[ -n "$CWD" ] || die "$ARGS declares no projectDir — the cwd a check must be re-run from is unknown"
[ -d "$CWD" ] || die "projectDir is not a directory: $CWD"

# A round isolated in the run tree (run-tree.py) is adjudicated there, with the commands as it ran them:
# projectDir is a shared tree whose other sessions' edits the round was kept away from.
ADJ_ARGS=$ARGS
if [ -e "$(dirname -- "$FILE")/tree/.git" ]; then
  iso=$(python3 "$(dirname "${BASH_SOURCE[0]}")/run-tree.py" prepare "$ARGS" "$(dirname -- "$FILE")") \
    || die "REFUSED — run-tree.py cannot re-point the adjudication at the run tree"
  if [ -n "$iso" ]; then
    CWD=${iso%%$'\t'*}; ADJ_ARGS=${iso#*$'\t'}
    trap 'rm -f -- "$ADJ_ARGS"' EXIT
    WORK_ISOLATED_FROM=$(jq -r '.isolatedFrom' -- "$ADJ_ARGS"); export WORK_ISOLATED_FROM
  fi
fi

# A malformed declaration would make the jq below emit nothing, and an empty loop is a silent skip.
jq -e '
  (.mechanicalChecks // []) as $m
  | ($m | type) == "array"
    and ($m | all((.name | type) == "string" and (.name | length) > 0
                  and (.cmd | type) == "string" and (.cmd | length) > 0))
' -- "$ARGS" >/dev/null 2>&1 \
  || die "$ARGS: mechanicalChecks must be an array of {name, cmd} strings — nothing can be re-run"

# work-checks.sh ran each check with WORK_RUN_BASELINE = args.runBaseline; a run-scoped leg re-run
# without it scans the whole tree (scratch/, .work/) and disagrees with the claim.
RUN_BASELINE=$(jq -r '.runBaseline // empty' -- "$ADJ_ARGS")
if [[ "$RUN_BASELINE" =~ ^[0-9a-f]{40,64}$ ]]; then export WORK_RUN_BASELINE="$RUN_BASELINE"; else unset WORK_RUN_BASELINE; fi

# Provenance check: skip shell re-runs only when args.json.resultProvenance cryptographically ties
# $FILE to a script-produced artifact (work-checks.sh's checks.json or farm.sh's tasks/<id>.output).
MECH_COUNT=$(jq -r '(.mechanicalChecks // []) | length' -- "$ARGS")
TRUST_PROVENANCE=0
PROV_KIND=""
TRUST_SKIPPED=0
TRUST_RERAN=0
if [ "$MECH_COUNT" -gt 0 ]; then
  PROV_STATUS=$(python3 - "$FILE" "$ADJ_ARGS" "$UNWRAPPED" <<'PY'
import hashlib, json, os, sys

file_path, args_path, unwrapped = sys.argv[1], sys.argv[2], sys.argv[3]

def fail(reason):
    print(f"FALLBACK {reason}")
    sys.exit(0)

def sha256_file(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()

if unwrapped == "1":
    fail("unwrapped envelope")

try:
    with open(args_path, encoding="utf-8") as fh:
        args = json.load(fh)
except (OSError, ValueError):
    fail("unreadable args.json")

prov = args.get("resultProvenance") if isinstance(args, dict) else None
if not isinstance(prov, dict):
    fail("no provenance")

real_file = os.path.realpath(file_path)
if prov.get("outFile") != real_file:
    fail("outFile mismatch")

try:
    actual_out_sha = sha256_file(file_path)
except OSError:
    fail("unreadable result file")

if prov.get("outSha256") != actual_out_sha:
    fail("outSha256 mismatch")

try:
    with open(file_path, encoding="utf-8") as fh:
        res_obj = json.load(fh)
except (OSError, ValueError):
    fail("unparseable result file")

kind = prov.get("kind")
if kind == "farm-extract":
    src = prov.get("sourceOutputFile")
    src_sha = prov.get("sourceSha256")
    if not isinstance(src, str) or not src or not os.path.isfile(src):
        fail("sourceOutputFile missing")
    try:
        actual_src_sha = sha256_file(src)
    except OSError:
        fail("sourceOutputFile unreadable")
    if src_sha != actual_src_sha:
        fail("sourceSha256 mismatch")
    try:
        with open(src, encoding="utf-8") as fh:
            env = json.load(fh)
    except (OSError, ValueError):
        fail("sourceOutputFile invalid JSON")
    if not isinstance(env, dict) or "result" not in env or env["result"] != res_obj:
        fail("source .result mismatch")
    print("TRUSTED farm-extract")
    sys.exit(0)

if kind == "work-checks":
    chk = prov.get("checksFile")
    chk_sha = prov.get("checksSha256")
    if not isinstance(chk, str) or not chk or not os.path.isfile(chk):
        fail("checksFile missing")
    try:
        actual_chk_sha = sha256_file(chk)
    except OSError:
        fail("checksFile unreadable")
    if chk_sha != actual_chk_sha:
        fail("checksSha256 mismatch")
    try:
        with open(chk, encoding="utf-8") as fh:
            checks_obj = json.load(fh)
    except (OSError, ValueError):
        fail("checksFile invalid JSON")
    if not isinstance(checks_obj, dict) or not isinstance(checks_obj.get("mechanical"), list):
        fail("checks.json mechanical mismatch")
    res_mech = res_obj.get("mechanical") if isinstance(res_obj, dict) else None
    if not isinstance(res_mech, list):
        fail("checks.json mechanical mismatch")
    for decl in args.get("mechanicalChecks") or []:
        name, cmd = decl.get("name"), decl.get("cmd")
        c_match = next((m for m in checks_obj["mechanical"] if isinstance(m, dict) and m.get("name") == name and m.get("cmd") == cmd), None)
        r_match = next((m for m in res_mech if isinstance(m, dict) and m.get("name") == name), None)
        if not c_match or not r_match:
            fail("checks.json mechanical mismatch")
        c_code, r_code = c_match.get("exitCode"), r_match.get("exitCode")
        if type(c_code) is not int or type(r_code) is not int or c_code != r_code:
            fail("checks.json mechanical mismatch")
    print("TRUSTED work-checks")
    sys.exit(0)

fail("unknown provenance kind")
PY
  )
  case "$PROV_STATUS" in
    TRUSTED\ *)
      TRUST_PROVENANCE=1
      PROV_KIND="${PROV_STATUS#TRUSTED }" ;;
    *)
      TRUST_PROVENANCE=0
      printf 'work-result.sh: mechanical checks re-run in shell (%s)\n' \
        "${PROV_STATUS#FALLBACK }" >&2 ;;
  esac
fi

while IFS=' ' read -r name64 cmd64; do
  [ -n "$name64" ] || continue
  name=$(printf '%s' "$name64" | base64 -d)
  cmd=$(printf '%s' "$cmd64" | base64 -d)

  claimed=$(printf '%s' "$RESULT" | jq -r --arg n "$name" '
    [ (.mechanical // [])[] | select(.name == $n) ]
    | if length == 0 then "none" else (.[0].exitCode | tostring) end')
  case "$claimed" in
    none) die "REFUSED — the result reports no outcome for declared mechanical check \"$name\"" ;;
    ''|*[!0-9-]*) die "REFUSED — mechanical check \"$name\" reports a non-integer exitCode: $claimed" ;;
  esac
  # Internal consistency: the gate's own arithmetic cannot pass a run with a failed check, so a
  # claimed non-zero beside overallPass true is a transcription defect, not a verdict to report.
  if [ "$claimed" != 0 ] && [ "$OVERALL" = true ]; then
    die "REFUSED — mechanical check \"$name\" claims exitCode $claimed, yet the result claims overallPass true"
  fi

  # 124/137/143 are a KILL, not an exit: the command was still running when something stopped it —
  # `timeout`, SIGKILL, or the Bash tool's 10-minute ceiling. That says the gate is unrunnable as
  # written, not that the code under it fails, and re-running it here would hit the same wall.
  # Measured 2026-08-19 (mail-bridge): the same check returned 143 in two consecutive rounds, each
  # ~3h, and each was scored as a failing gate — so overallPass could never be true and the run
  # burned its rounds on a verdict that carried no information about the work.
  case "$claimed" in
    124|137|143)
      printf 'work-result.sh: REFUSED — mechanical check "%s" reports exitCode %s, which is a kill (timeout/SIGKILL), not a result.\n' "$name" "$claimed" >&2
      printf '  The gate could not run to completion, so it says nothing about the code. Split it: the\n' >&2
      printf '  slow part runs detached and writes an artifact, and the check reads that artifact fast\n' >&2
      printf '  enough to be re-run here. A gate this shell cannot re-run cannot be adjudicated.\n' >&2
      printf '  cmd: %s\n' "$cmd" >&2
      exit 2 ;;
  esac

  # -1 is the fail-closed sentinel ../workflow.js writes for a probe that died or was skipped: NO
  # claim was made, so there is nothing to re-run against. Structurally unadjudicable, and a
  # legitimate FAIL carried by overallPass — refusing here would lose a verdict the gate got right.
  if [ "$claimed" = -1 ]; then continue; fi

  # Verified provenance proved the result came unmodified from a script-executed path; internal
  # consistency and kill-code checks above still ran. Skip re-runs only for claimed passes (0):
  # claimed failures still re-run so a load-sensitive probe flake is refused rather than trusted.
  if [ "$TRUST_PROVENANCE" = 1 ] && [ "$claimed" = 0 ]; then
    TRUST_SKIPPED=$((TRUST_SKIPPED + 1))
    continue
  fi
  if [ "$TRUST_PROVENANCE" = 1 ]; then
    TRUST_RERAN=$((TRUST_RERAN + 1))
  fi

  # stdin from /dev/null: the loop is fed by the process substitution below, and a cmd that reads
  # stdin would otherwise eat the remaining checks and end the loop early — a silent skip.
  if out=$( (cd "$CWD" && eval "$cmd") </dev/null 2>&1 ); then observed=0; else observed=$?; fi
  if [ "$observed" != "$claimed" ]; then
    # The two directions of this disagreement mean opposite things, and reporting them
    # identically is how a flake reads as a lie and stalls the workflow. Measured
    # 2026-08-20 (mail-bridge): a probe reported the aggregate gate exiting 1 after
    # timing-sensitive tests blew a 5s budget under concurrent load; this re-run exited 0.
    # That refusal blocked human review as though the gate could not be trusted, when what
    # actually happened is that the FAILURE could not be reproduced.
    #
    # Both still exit 2. Passing a non-reproducing failure would wave a genuinely flaky
    # gate straight through, which is the opposite lesson.
    case "$claimed/$observed" in
      0/*) direction='the claimed PASS does not reproduce — the probe reported success this shell cannot observe. Treat the result as untrusted: this is the case the adjudicator exists for.' ;;
      */0) direction='the claimed FAILURE does not reproduce — this shell ran the same command and it PASSED. That is a probe-side flake, not a verdict about the code; a check that is load-sensitive (a default test timeout, a wall-clock budget) fails this way while `work` runs agents concurrently. RE-RUN the gate, do not re-plan or dispatch another round on it.' ;;
      *)   direction='both runs failed, with different exit codes — the check is not deterministic.' ;;
    esac
    {
      if [ "$TRUST_PROVENANCE" = 1 ]; then
        printf 'work-result.sh: mechanical checks trusted via %s provenance (skipped %s passing re-run(s), re-ran %s claimed failure(s))\n' \
          "$PROV_KIND" "$TRUST_SKIPPED" "$TRUST_RERAN"
      fi
      printf 'work-result.sh: REFUSED — mechanical check "%s" claims exitCode %s, the shell observed %s\n' \
        "$name" "$claimed" "$observed"
      printf '  %s\n' "$direction"
      printf '  cmd: %s\n  cwd: %s\n  last output:\n' "$cmd" "$CWD"
      printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /'
    } >&2
    exit 2
  fi
done < <(jq -r '(.mechanicalChecks // [])[] | "\(.name | @base64) \(.cmd | @base64)"' -- "$ADJ_ARGS")

if [ "$TRUST_PROVENANCE" = 1 ]; then
  printf 'work-result.sh: mechanical checks trusted via %s provenance (skipped %s passing re-run(s), re-ran %s claimed failure(s))\n' \
    "$PROV_KIND" "$TRUST_SKIPPED" "$TRUST_RERAN" >&2
fi

# ---- readOnly guard: a readOnly run that changed its tree FAILS, whatever the lens said ----------
# readonly-guard.sh: exit 1 = changed paths (named on stdout), exit 2 = recorded baseline unreadable.
set +e
GUARD=$("$(dirname "${BASH_SOURCE[0]}")/readonly-guard.sh" "$ARGS" 2>"${TMPDIR:-/tmp}/readonly-guard.err.$$")
GUARD_RC=$?
set -e
GUARD_ERR=$(cat "${TMPDIR:-/tmp}/readonly-guard.err.$$" 2>/dev/null || true); rm -f "${TMPDIR:-/tmp}/readonly-guard.err.$$"
case "$GUARD_RC" in
  0) ;;
  1) OVERALL=false ;;
  *) die "REFUSED — readOnly guard: ${GUARD_ERR:-exit $GUARD_RC}" ;;
esac

# `problems` gates nothing and is optional, so an absent, empty or malformed one prints nothing and
# never moves the exit code.
printf '%s' "$RESULT" | jq -r '
  "verdict: \(.verdict)  (overallPass=\(.overallPass))",
  "score table:",
  (.scoreTable | to_entries[] | "  \(.key): \(.value)"),
  (.problems | if type == "array" and length > 0 then
     "Problems reported by legs (\(length)):",
     (.[] | "- \(.leg? // "?"): \(.what? // "?")")
   else empty end)
'

if [ "$GUARD_RC" = 1 ]; then
  printf '%s\n' "$GUARD"
  echo "readOnly guard: FAIL — the run wrote to the tree it was told not to touch (route: plan)"
fi

# The verdict, carried by the exit code rather than left in a field a caller has to read.
[ "$OVERALL" = true ] || exit 1

# An adjudicated PASS from the run tree is not done until its diff is in projectDir.
if [ "$ADJ_ARGS" != "$ARGS" ]; then
  python3 "$(dirname "${BASH_SOURCE[0]}")/run-tree.py" land "$ARGS" "$(dirname -- "$FILE")" "$FILE" || {
    echo "verdict: FAIL — the round passed in the run tree, but its diff did not land in projectDir (route: plan)"; exit 1; }
fi
