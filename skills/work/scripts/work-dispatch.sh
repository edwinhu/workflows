#!/usr/bin/env bash
# Phase 3 + Phase 4, mechanically: hash the plan, dispatch workflow.js detached, and arm the HOLD on
# this session — the goal check when the plan states one, Jev alone on the goal when it does not.
# The primary wake is the watcher mod (hooks/watch/watcher.ts); an hourly CronCreate backstop is printed
# by default (--no-cron opts out), because a cron fires even when no session was running.
#
# Everything it needs is in the plan's `<!-- work:dispatch … -->` block, so a session that has
# lost its context — the clear on plan approval, /clear, a restart — can run this and be correct
# without re-deriving anything, and without re-exploring the tree the plan was built from.
#
#   work-dispatch.sh [plan.md]        dispatch (plan defaults to the armed one)
#   work-dispatch.sh --abandon [plan] record the plan as not-to-be-run (in $TMPDIR/work-dispatch.log); releases the guard
#   work-dispatch.sh --print [plan]   write args.preview.json and stop; the run stays armed
#   work-dispatch.sh --no-lint [plan] skip EVERY dispatch tier below
#   work-dispatch.sh --no-red-probe   record the red before-run but refuse nothing; keep plan-lint
#   work-dispatch.sh --no-mech-probe  skip only the mechanical baseline probe; keep plan-lint
#   work-dispatch.sh --no-suite-lint  skip only the suite-lint report; keep every gate
#   work-dispatch.sh --run-dir DIR    put args/result/log under DIR/<run-id> instead of $PWD/.work/
#   work-dispatch.sh --provider claude|codex|gemini  whole-run override: that wrapper hosts every
#                                      step and route.ts is not consulted, except for one review
#                                      row when the plan sets args.lensProvider. Without it the
#                                      claude wrapper hosts the run and each step takes its model
#                                      from args.routing.kindModels, resolved through route.ts
#   work-dispatch.sh --no-cron        do NOT print the CronCreate call; the watcher mod becomes
#                                      the only wake (and it runs only while a session does)
#   work-dispatch.sh --cron           accepted no-op alias — the cron is the default
#   work-dispatch.sh --loops N        after dispatching, run the continuation loop (work-loop.sh)
#                                      DETACHED instead of printing it: this script returns at once,
#                                      the loop logs to <run-dir>/loop.log and leaves its exit code
#                                      in <run-dir>/loop.exit. Defaults to the args maxRounds value,
#                                      or 6. 0 keeps the printed wait loop and exits 0.
#   work-dispatch.sh --red-probe ARGS run the red-gate probe on an args.json and exit 0/3 (reused
#                                      by work-redispatch.sh so there is one implementation)
#   work-dispatch.sh --archive-plan SRC DIR HASH  archive a plan into a run dir (same reuse)
#   work-dispatch.sh --freeze-plan-refs ARGS LIVE SNAPSHOT  point the gates' --plan LIVE at SNAPSHOT (same reuse)
#   work-dispatch.sh --resolve-routing ARGS RUNID [PROVIDER]  write args.routing into ARGS in place;
#                                      exit 3 when route.ts refuses a kind or lensProvider is
#                                      refused (same reuse)
#   work-dispatch.sh --spec-hash PLAN print the plan's spec hash and nothing else
#   work-dispatch.sh --scaffold PLAN PATH is PATH declared in scaffoldPaths? 0 yes, 1 no, 2 undecidable
#   work-dispatch.sh --stray PLAN      NUL-separated abs paths on stdin; prints those under no writable/scaffold path
#   work-dispatch.sh --covers PLAN PATH  is PATH inside some task's writablePaths? 0 yes, 1 no,
#                                      2 undecidable (read by main-thread-guard.sh, which fails closed)
#   WORK_DISPATCH_DRYRUN=1            build + lint + probe + size, write args.preview.json and nothing that arms a run; stop before dispatching
#   WORK_GOAL_PRINT=1                 print the composed objective, then
#                                      stop: writes no args.json, runs no probe, dispatches nothing
#   WORK_LOOP_INTERVAL_MINUTES=30     heartbeat period, as whole minutes (default 60)
#   WORK_NO_SCOPE=1                   force the plain setsid dispatch, skipping the transient scope
#   WORK_SYSTEMD_RUN=PATH             the systemd-run binary the scope probe uses (default systemd-run)
#   WORK_RED_PROBE_TIMEOUT=300        per-command probe timeout in seconds (redCommand and acceptanceCmd)
#   WORK_MECH_PROBE_TIMEOUT=300       per-check mechanical baseline timeout in seconds
#   WORK_SUITE_LINT_TIMEOUT=300       suite-lint report timeout in seconds; expiring REPORTS, never refuses
#   WORK_SUITE_LINT_BUN=bun           the runtime the suite-lint report is executed with
#
# --run-dir exists for a readOnly run whose projectDir is a tree it must NOT write to. The run dir
# defaulted to $PWD/.work/, and $PWD is also passed as the runner's --cwd, so the two were coupled: a
# skill judging ~/areas/secreg had no way to dispatch from there without dropping args.json,
# result.json and run.log into the tree it promises not to touch. --run-dir separates them; --cwd
# stays $PWD so dispatched agents keep resolving relative paths the way they always have.
#
# TIER 1 GATE: plan-lint.ts runs on the built args before args.json is written, and a major/critical
# finding aborts with the run still armed. It fails CLOSED — a verdict it cannot count blocks too.
#
# TIER 2 GATE: every active task's `redCommand` is EXECUTED here, before args.json is written. work
# already reports `red-not-red` and `green-not-green` — but only after the implementers, verifiers,
# lenses and mechanical checks have run. Both are decidable from the same command at dispatch, one
# round and ~34 agents earlier, and a command that could not run at all is not a verdict of any kind.
# Each `acceptanceCmd` runs beside it at baseline (args.acceptanceBefore); that half reports, never refuses.
#
# TIER 2b GATE: every `mechanicalChecks` command is EXECUTED at BASELINE too, via plan-preflight.ts.
# TIER 2 covers redCommands only and returns early on readOnly — where the mechanical checks ARE the
# whole gate — so a leg exiting 127 was previously discovered only after a full round had been paid
# for. Only `critical` (127, cannot-run) refuses; a mixed red/green baseline is normal and reports.
#
# TIER 3, WHICH REPORTS AND NEVER REFUSES: suite-lint.ts runs its four decidable test-quality rules
# over the tree's own suites and PRINTS what it finds. The exit code is untouched and no finding can
# stop a dispatch: the false-positive rate against real suites is still unmeasured, and a refusing
# gate that is wrong once costs a whole dispatch. Whether it ever gates is a later decision, made on
# that measurement rather than here.
#
# THE SPEC IS THE AUTHORITY. The hash is over the CANONICAL JSON of the `work:dispatch` block
# (sorted keys, no whitespace), never the plan's bytes: the block is what was authored and executed,
# the prose around it explains it. Hashing the whole file made a typo fix in rationale invalidate a
# live run and cost a round. Reformatting or reordering the block therefore moves nothing; changing
# any value moves it.
#
# planPath and specHash are injected here, never read from the block: a block cannot state its own
# hash without changing it.
#
# THE PLAN IS ARCHIVED into the run dir, because work does not own the file it hashes. `.claude/plans/`
# is gitignored scratch, and re-entering plan mode OVERWRITES the plan in place. The archive is named
# by the spec hash, so an amended spec adds a file and can never destroy the bytes an earlier round
# ran under.
set -uo pipefail


# Self-locating: the skill root is this script's parent, so the copy runs wherever it is installed.
SKILL=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# skills/work -> the plugin root, so a worktree's dispatcher routes through that worktree's route.ts.
PLUGIN_ROOT=$(cd "$SKILL/../.." && pwd)
# farm-out ships alongside work; a sibling copy wins, an installed one is the fallback, and
# WORK_FARM overrides both.
# WORK_ROUND overrides the round runner, work-round.sh (ARGS RESULT CWD HOST), as tests do.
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

# ---------------------------------------------------------------- the spec hash (the authority)
# sha256 of json.dumps(parsed, sort_keys=True, separators=(',',':')) — the canonical form of the
# PARSED block, not its raw bytes. Prints the 64 hex digits and nothing else; a missing or malformed
# block exits non-zero with a message rather than a hash, because a spec nobody can parse was never
# armed. Run-local fields (rounds, onlyTasks, priorResults) are injected after extraction and so are
# excluded for free — nothing here filters them.
spec_hash() {
  python3 - "$1" <<'PY'
import hashlib, json, re, sys
plan = sys.argv[1]
try:
    src = open(plan).read()
except OSError as exc:
    sys.exit(f"spec-hash: cannot read {plan} ({exc})")
m = re.search(r'<!--\s*work:dispatch\s*(.*?)-->', src, re.S)
if not m:
    sys.exit("spec-hash: plan carries no <!-- work:dispatch --> block: " + plan)
try:
    parsed = json.loads(m.group(1))
except json.JSONDecodeError as exc:
    sys.exit(f"spec-hash: work:dispatch block is not valid JSON ({exc}): {plan}")
canon = json.dumps(parsed, sort_keys=True, separators=(",", ":"))
print(hashlib.sha256(canon.encode("utf-8")).hexdigest())
PY
}

if [ "${1:-}" = "--spec-hash" ]; then
  [ -f "${2:-}" ] || { echo "--spec-hash needs an existing plan file" >&2; exit 2; }
  spec_hash "$2"
  exit $?
fi

# ------------------------------------------------ is this path the run's own output? (the guard asks)
# A path inside some task's writablePaths is work the dispatched implementers will do. A path outside
# every one of them is work they CANNOT do: arg-validation confines each implementer to its own set,
# and the red suite every gate points at is writable by nobody — a task that could rewrite its own
# gate is `self-gating-task` — so it has nowhere to be authored except before the dispatch.
# Containment is one-directional on purpose: a target that merely CONTAINS a writablePath is a
# directory, never a file write.
# 0 = covered, 1 = outside every writable set, 2 = undecidable, and the caller must fail CLOSED.
covers() {
  python3 - "$1" "$2" <<'PY'
import json, os, re, sys
plan, target = sys.argv[1], sys.argv[2]
try:
    src = open(plan).read()
except OSError:
    raise SystemExit(2)
m = re.search(r'<!--\s*work:dispatch\s*(.*?)-->', src, re.S)
if not m:
    raise SystemExit(2)
try:
    block = json.loads(m.group(1))
except json.JSONDecodeError:
    raise SystemExit(2)
args = block.get("args") if isinstance(block.get("args"), dict) else block
if not isinstance(args, dict):
    raise SystemExit(2)
# writablePaths are routinely relative to the run's own projectDir; the caller's target is absolute.
root = args.get("projectDir") or os.path.dirname(os.path.abspath(plan))
writable = [
    os.path.normpath(os.path.join(root, w.strip()))
    for t in (args.get("tasks") or []) if isinstance(t, dict)
    for w in (t.get("writablePaths") or []) if isinstance(w, str) and w.strip()
]
# No writable surface at all — a readOnly run, or a spec too thin to decide from. Not a "no".
if not writable:
    raise SystemExit(2)
t = os.path.normpath(os.path.abspath(target))
raise SystemExit(0 if any(t == w or t.startswith(w + os.sep) for w in writable) else 1)
PY
}

# ------------------------------------------------- paths this plan authors BEFORE the dispatch
# `--covers` alone cannot answer the pre-dispatch question, because the two facts it conflates are
# genuinely different: a stub is BOTH the implementer's output (so it belongs in writablePaths) and
# a thing that must exist before wave 1 (so the main thread must be able to write it now). Without a
# separate list the only way to author one was to disarm the guard entirely — which also switches
# off the Stop-hook nudge, so the run loses its own reminder that a dispatch is still owed.
# 0 = declared scaffold, 1 = not, 2 = undecidable, and the caller must fail CLOSED.
scaffolds() {
  python3 - "$1" "$2" <<'SCAFFOLD_PY'
import json, os, re, sys
plan, target = sys.argv[1], sys.argv[2]
try:
    src = open(plan).read()
except OSError:
    raise SystemExit(2)
m = re.search(r'<!--\s*work:dispatch\s*(.*?)-->', src, re.S)
if not m:
    raise SystemExit(2)
try:
    block = json.loads(m.group(1))
except json.JSONDecodeError:
    raise SystemExit(2)
args = block.get("args") if isinstance(block.get("args"), dict) else block
if not isinstance(args, dict):
    raise SystemExit(2)
root = args.get("projectDir") or os.path.dirname(os.path.abspath(plan))
declared = [
    os.path.normpath(os.path.join(root, sp.strip()))
    for sp in (args.get("scaffoldPaths") or []) if isinstance(sp, str) and sp.strip()
]
# An absent list is a decidable NO, unlike covers(): declaring no scaffold is the common case and
# must not fail the guard closed on every write in every project.
if not declared:
    raise SystemExit(1)
t = os.path.normpath(os.path.abspath(target))
raise SystemExit(0 if any(t == d or t.startswith(d + os.sep) for d in declared) else 1)
SCAFFOLD_PY
}

if [ "${1:-}" = "--scaffold" ]; then
  [ -f "${2:-}" ] && [ -n "${3:-}" ] || { echo "--scaffold needs <plan> <path>" >&2; exit 2; }
  scaffolds "$2" "$3"
  exit $?
fi

# --stray PLAN: absolute paths NUL-separated on stdin; prints those under no writablePath and no scaffoldPath,
# one per line (same containment as --covers/--scaffold, one process for the lot). 0 = decided, 2 = undecidable.
if [ "${1:-}" = "--stray" ]; then
  [ -f "${2:-}" ] || { echo "--stray needs <plan>" >&2; exit 2; }
  python3 -c "$(cat <<'STRAY_PY'
import json, os, re, sys
plan = sys.argv[1]
try:
    m = re.search(r'<!--\s*work:dispatch\s*(.*?)-->', open(plan).read(), re.S)
    block = json.loads(m.group(1))
except (OSError, AttributeError, json.JSONDecodeError):
    raise SystemExit(2)
args = block.get("args") if isinstance(block.get("args"), dict) else block
if not isinstance(args, dict):
    raise SystemExit(2)
root = args.get("projectDir") or os.path.dirname(os.path.abspath(plan))
def norm(vals):
    return [os.path.normpath(os.path.join(root, v.strip())) for v in vals if isinstance(v, str) and v.strip()]
writable = norm(w for t in (args.get("tasks") or []) if isinstance(t, dict) for w in (t.get("writablePaths") or []))
if not writable:
    raise SystemExit(2)
declared = writable + norm(args.get("scaffoldPaths") or [])
for p in filter(None, sys.stdin.buffer.read().decode(errors="surrogateescape").split("\0")):
    t = os.path.normpath(os.path.abspath(p))
    if not any(t == d or t.startswith(d + os.sep) for d in declared):
        print(p)
STRAY_PY
)" "$2"
  exit $?
fi

if [ "${1:-}" = "--covers" ]; then
  [ -f "${2:-}" ] && [ -n "${3:-}" ] || { echo "--covers needs <plan> <path>" >&2; exit 2; }
  covers "$2" "$3"
  exit $?
fi

# ---------------------------------------------------------------- the red-gate probe, executed here
# Runs each active task's redCommand ONCE — this IS the round's red-before; no agent re-runs it — and
# classifies the outcome:
#   exit 0 before the work         -> red-not-red; refuse (carried proven red-green pairs are not probed)
#   127 / missing runner / pytest 4|5 / no test output at all -> could-not-run; not a verdict, refuse
#   non-zero WITH a real test result -> genuine RED, proceed
# Writes into the args file, in place: `redBefore` {id: {exitCode, output}} (exit -1 = could not run,
# output = last 60 lines) and `redSuiteHashes` {path: sha256} over every existing file a redCommand
# names plus `redSuite` (a directory contributes its test files only) — work-checks.sh re-hashes
# them after the agents, and a change is CRITICAL.
# Mode `record` (--no-red-probe, --no-lint) records the same evidence and refuses nothing: without a
# before-run the round's red verdict can only be red-unproven.
# The same runner also executes each active task's `acceptanceCmd` once, verbatim, concurrently with
# the red probes, into `acceptanceBefore` {id: {exitCode, output}} (exitCode -1 = timed out or could
# not spawn, as in redBefore). Nothing the acceptance does refuses: non-zero is the expected baseline,
# and exit 0 prints a WARNING, since an acceptance that already passes cannot show the task did
# anything — a never-passable one (an over-escaped `\\b`) otherwise cost a whole round to discover.
# readOnly runs skip it: there the acceptance IS the verdict, and work-checks.sh runs it.
# Exit 0 = launch; exit 3 = refuse, exactly like the plan-lint gate.
red_probe_gate() {
  python3 - "$1" "${2:-gate}" <<'PY'
import hashlib, json, os, re, shlex, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

try:
    a = json.load(open(sys.argv[1]))
except (json.JSONDecodeError, OSError) as exc:
    sys.exit(f"red-probe: cannot read {sys.argv[1]} ({exc}) — refusing to dispatch unprobed")

record_only = sys.argv[2] == "record"
TAIL = 60


def save(before, hashes, accepted):
    a["redBefore"] = before
    a["redSuiteHashes"] = hashes
    a["acceptanceBefore"] = accepted
    with open(sys.argv[1], "w") as fh:
        json.dump(a, fh, indent=2)
        fh.write("\n")


if a.get("readOnly"):
    a.pop("redBefore", None)
    a.pop("redSuiteHashes", None)
    save({}, {}, {})
    print("  red-probe: readOnly run — no redCommand is dispatched, nothing probed (acceptanceCmds included)")
    raise SystemExit(0)

tasks = a.get("tasks") or []
only = a.get("onlyTasks")
if isinstance(only, list):
    keep = set(only)
    tasks = [t for t in tasks if t.get("id") in keep]

# Red evidence certifies the exact command; an amended command needs its own observed failure.
proven = {(r.get("id"), r["command"]) for r in ((a.get("priorResults") or {}).get("red") or [])
          if isinstance(r, dict) and r.get("verdict") == "red-green"
          and isinstance(r.get("command"), str)}
gated_all = [t for t in tasks if t.get("redCommand")]
gated = [t for t in gated_all if (t.get("id"), t["redCommand"]) not in proven]
for t in gated_all:
    if (t.get("id"), t["redCommand"]) in proven:
        print(f"  red-probe {t.get('id', '(unnamed)')}: carried red-green — not re-probed "
              "(the pair was observed before the fix landed; probing a passing command proves nothing)")
cwd = a.get("projectDir") or os.getcwd()


# The red suite: every existing file a redCommand names, plus `redSuite`. A DIRECTORY argument
# contributes only its test files: `--course /path/to/tree` named a whole course tree once, hashed
# 1290 files (credentials included) and the args overflowed farm.sh's ARG_MAX. A secret-looking file
# is never read, even when named. Keys are paths relative to projectDir, as work-checks.sh resolves them.
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".pixi", ".venv", ".work"}
TEST_FILE = re.compile(
    r"^(?:test_.*\.py|conftest\.py|.*_test\.(?:py|go|sh)|.*\.(?:test|spec)\.[cm]?[jt]sx?|.*_spec\.rb"
    r"|.*\.bats)$")
TEST_DIRS = {"tests", "test", "__tests__", "spec"}
SECRET = re.compile(
    r"^\.env(?:\..*)?$|^\.(?:netrc|npmrc|pypirc|pgpass)$|^id_(?:rsa|dsa|ecdsa|ed25519)\b"
    r"|\.(?:pem|key|p12|pfx|keystore|jks)$"
    r"|(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|passwd|apikey|api-key)(?:[._-]|$)", re.I)


def is_test_file(path):
    parts = path.split(os.sep)
    return bool(TEST_FILE.match(parts[-1])) or any(p in TEST_DIRS for p in parts[:-1])


def files_under(rel):
    full = rel if os.path.isabs(rel) else os.path.join(cwd, rel)
    if os.path.isfile(full):
        return [] if SECRET.search(os.path.basename(full)) else [rel]
    if not os.path.isdir(full):
        return []
    out, walked = [], 0
    for root, dirs, names in os.walk(full):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for n in sorted(names):
            walked += 1
            if walked > 5000:
                return out
            path = os.path.join(root, n)
            if SECRET.search(n) or not is_test_file(os.path.relpath(path, os.path.dirname(full))):
                continue
            out.append(path if os.path.isabs(rel) else os.path.relpath(path, cwd))
    return out


def named_paths(cmd):
    try:
        toks = shlex.split(cmd)
    except ValueError:
        toks = cmd.split()
    for tok in toks:
        tok = tok.split("=", 1)[1] if tok.startswith("-") and "=" in tok else tok
        tok = tok.split("::", 1)[0]
        if not tok or tok.startswith("-") or tok in (".", "./", "/"):
            continue
        yield os.path.normpath(tok) if not tok.startswith("./") else os.path.normpath(tok[2:])


def sha(rel):
    full = rel if os.path.isabs(rel) else os.path.join(cwd, rel)
    with open(full, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


suite = set()
for t in gated_all:
    for tok in named_paths(t["redCommand"]):
        suite.update(files_under(tok))
for p in a.get("redSuite") or []:
    suite.update(files_under(os.path.normpath(p)))
hashes = {}
for f in sorted(suite):
    try:
        hashes[f] = sha(f)
    except OSError:
        pass


# Same containment as work-checks.sh / work-stage.mjs `covers` (exact path, directory prefix, glob).
def _rel_norm(p):
    s = str(p or "").strip()
    if os.path.isabs(s):
        s = os.path.relpath(s, cwd)
    s = re.sub(r"^\./+", "", s)
    s = re.sub(r"/+$", "", s)
    return s


def _glob_re(g):
    parts = ["[^/]*".join(re.escape(x) for x in seg.split("*")) for seg in _rel_norm(g).split("**")]
    return re.compile("^" + ".*".join(parts) + "(/.*)?$")


def _covers(paths, f):
    nf = _rel_norm(f)
    for w in paths or []:
        if not isinstance(w, str) or not w.strip():
            continue
        nw = _rel_norm(w)
        if "*" in nw:
            if _glob_re(nw).match(nf):
                return True
        elif nw in ("", "."):
            if not nf.startswith(".."):
                return True
        elif nf == nw or nf.startswith(nw + "/"):
            return True
    return False


suite_overlaps = [
    (f, t.get("id", "(unnamed)"))
    for f in sorted(hashes)
    for t in tasks
    if _covers(t.get("writablePaths"), f)
]
if suite_overlaps and not record_only:
    w = sys.stderr
    print(f"\nBLOCKED: {len(suite_overlaps)} red-suite file(s) fall inside a task's writablePaths. "
          "Nothing dispatched; the run stays armed.", file=w)
    for path, tid in suite_overlaps:
        print(f"  red suite file {path} is writable by {tid}: the gate pins its hash, "
              "so that task cannot edit it — drop it from the red suite (redCommand/redSuite) "
              "or make the task verify-only", file=w)
    print("\nwork-checks.sh would fail CRITICAL [Red suite modified] after the round runs. "
          "Fix the plan and re-hash.", file=w)
    print("Override (records the before-run, refuses nothing): --no-red-probe, or --no-lint to drop both gates.", file=w)
    raise SystemExit(3)

try:
    timeout = float(os.environ.get("WORK_RED_PROBE_TIMEOUT", "300"))
except ValueError:
    timeout = 300.0


def run(cmd):
    try:
        p = subprocess.run(["bash", "-c", cmd], cwd=cwd, capture_output=True, text=True,
                           errors="replace", timeout=timeout)
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return None, f"(still running after {timeout:g}s)"
    except OSError as exc:
        return None, f"(could not spawn a shell: {exc})"


# Every probe at once: they are subprocesses, so the added cost is the slowest, not the sum.
accepting = [t for t in tasks if t.get("acceptanceCmd")]
with ThreadPoolExecutor(max_workers=max(1, min(16, len(gated) + len(accepting)))) as pool:
    red_runs = [pool.submit(run, t["redCommand"]) for t in gated]
    acc_runs = [pool.submit(run, t["acceptanceCmd"]) for t in accepting]
    red_runs = {t.get("id", "(unnamed)"): f.result() for t, f in zip(gated, red_runs)}
    acc_runs = {t.get("id", "(unnamed)"): f.result() for t, f in zip(accepting, acc_runs)}

accepted, acc_green = {}, []
for tid, (code, out) in acc_runs.items():
    accepted[tid] = {"exitCode": -1 if code is None else code, "output": "\n".join(out.splitlines()[-TAIL:])}
    if code == 0:
        acc_green.append(tid)


def acc_exit(tid):
    code = accepted[tid]["exitCode"]
    return "n/a (timed out or could not run)" if code == -1 else f"exit {code}"


def acc_note(tid):
    return f"  · acceptance-before: {acc_exit(tid)}" if tid in accepted else ""


def acc_report():
    for t in tasks:
        tid = t.get("id", "(unnamed)")
        if tid in accepted and tid not in red_runs:
            print(f"  acceptance-before {tid}: {acc_exit(tid)}")
    if accepted:
        print(f"  acceptanceBefore recorded for {len(accepted)} task(s)")
    later = isinstance(a.get("rounds"), int) and a["rounds"] >= 2
    for tid in acc_green:
        print(f"  WARNING acceptance-before {tid}: acceptanceCmd exits 0 before any work, so it cannot show "
              "the task did anything" + (" (or a previous round already did it)" if later else "")
              + ". Reported, not refused.")


if not gated:
    save({}, hashes, accepted)
    print("  red-probe: no active task needs a probe — none declares redCommand, or every one carries a proven pair")
    print(f"  red-suite: {len(hashes)} file(s) hashed")
    acc_report()
    raise SystemExit(0)

# What a run that actually reached a test result prints. Absent every one of these, the command
# produced no test output at all, which is the case the table calls could-not-run.
EVIDENCE = re.compile(
    r"\b\d+\s+(?:failed|failures?|fail|errors?|passed|pass|skipped)\b"
    r"|\bFAILED\b|\bFAIL\b|AssertionError|Traceback \(most recent call last\)"
    r"|^not ok\b|✗|✘|\bassert\b|expect\(|^panic:|\(fail\)",
    re.I | re.M,
)
# Deliberately narrow: a shell reporting a missing program, never "No such file or directory", which
# a genuinely failing test legitimately prints.
MISSING = re.compile(r"command not found|:\s*not found\b|is not recognized as", re.I)
NOMODULE = re.compile(r"No module named ['\"]?([\w.]+)")
# The suite never LOADED. Distinct from a missing runner (above): the runner ran, and died reading
# the test files. dev CLARIFY axis 5 refuses this shape of red explicitly, and until this rule the
# refusal was prose only — measured: a test importing a nonexistent module exits pytest 2 and prints
# "1 error in 0.04s", which EVIDENCE matches, so the probe called it a genuine RED and dispatched.
COLLECT = re.compile(
    r"errors? during collection|ImportError while importing test module"
    r"|Cannot find module|ERR_MODULE_NOT_FOUND", re.I)
TOKEN = r"(?<![\w.\-])%s(?![\w.\-])"


def classify(cmd, code, out):
    if code == 0:
        return "red-not-red", "exited 0 — the command already passes, so bracketing it proves nothing"
    if code is None:
        return "could-not-run", "the probe could not execute it at all"
    if code == 127:
        return "could-not-run", "exit 127 — the command itself was not found"
    if MISSING.search(out):
        return "could-not-run", "the output names a missing command, not a test result"
    m = NOMODULE.search(out)
    if m and re.search(TOKEN % re.escape(m.group(1)), cmd):
        return "could-not-run", (
            f"'{m.group(1)}' is named in the command but is not importable — the RUNNER is "
            "missing, so this exit code is an import error, not a test verdict")
    if COLLECT.search(out):
        return "could-not-run", (
            "the suite never loaded — a collection/import error is not a behavioural failure. "
            "The surface under test has to EXIST before its red means anything; a stub that "
            "raises is enough, and the plan declares it in scaffoldPaths")
    if code in (4, 5) and re.search(TOKEN % "pytest", cmd):
        return "could-not-run", (
            f"pytest exit {code} — " + ("usage error" if code == 4 else "no tests were collected"))
    if not EVIDENCE.search(out):
        return "could-not-run", "no test output at all — nothing a test framework prints appeared"
    return "red", "non-zero with a real test result"


before, refusals = {}, []
for t in gated:
    cmd, tid = t["redCommand"], t.get("id", "(unnamed)")
    code, out = red_runs[tid]
    verdict, why = classify(cmd, code, out)
    shown = "n/a" if code is None else code
    # could-not-run is -1 whatever the shell said: the gate reads -1 as unproven, never as red.
    before[tid] = {"exitCode": -1 if verdict == "could-not-run" else code,
                   "output": "\n".join(out.splitlines()[-TAIL:])}
    print(f"  red-probe {tid}: {verdict} (exit {shown}) — {why}{acc_note(tid)}")
    if verdict != "red":
        refusals.append((tid, verdict, shown, why, cmd, out[-800:].strip()))

if not refusals or record_only:
    save(before, hashes, accepted)
    print(f"  red-suite: {len(hashes)} file(s) hashed; redBefore recorded for {len(before)} task(s)")
    acc_report()
    if refusals:
        print(f"  red-probe: record-only — {len(refusals)} probe(s) recorded, not refused")
    raise SystemExit(0)

w = sys.stderr
print(f"\nBLOCKED: {len(refusals)} redCommand probe(s) refused at dispatch. "
      "Nothing dispatched; the run stays armed.", file=w)
for tid, verdict, shown, why, cmd, tail in refusals:
    print(f"\n  {tid}: {verdict} (exit {shown}) — {why}", file=w)
    print(f"    command: {cmd}", file=w)
    print("    output:  " + (tail.replace("\n", "\n             ") if tail else "(nothing)"), file=w)
    if verdict == "red-not-red":
        print("    fix:     already passes before the work — if the work is genuinely done, give the task "
              "redDisposition; if a previous round already made this pass, its red-green pair was not "
              "proven — disposition the task; otherwise make the redCommand fail on the missing "
              "behaviour (a stub, or a test the current tree fails), then re-hash", file=w)
print("\nwork would have reached the same verdict a round later, after paying for the implementers,"
      "\nverifiers, lenses and mechanical checks. Run the command by hand to see what it needs, fix it"
      "\nin the plan, and re-hash.", file=w)
print("Override (records the before-run, refuses nothing): --no-red-probe, or --no-lint to drop both gates.", file=w)
raise SystemExit(3)
PY
}

# ------------------------------------------------- TIER 2b: the MECHANICAL baseline, executed here
# red_probe_gate covers redCommands and nothing else, and it returns early on `readOnly` — where a
# run's whole gate IS its mechanicalChecks. Those were therefore executed for the first time only
# after every implementer, lens and probe had been paid for. A leg that exits 127 is not a verdict,
# and it costs nothing to learn that now.
#
# plan-preflight.ts already implements this; `--only mechanical` keeps it off the redCommands
# red_probe_gate classifies more precisely (pytest 4/5, missing runner, no test output at all).
# Only `critical` refuses: a mixed baseline is normal — the run is what closes the gap — so
# `baseline-split` and `gate-timeout` report and proceed.
mech_probe_gate() {
  local args="$1" js rc
  # An unwritable TMPDIR is not a plan defect, and refusing the dispatch over one would blame the
  # plan for the environment. The run dir is already ours and already writable, so fall back to it.
  js="$(mktemp 2>/dev/null)" || js=""
  [ -n "$js" ] || js="$(dirname "$args")/.mech-probe.$$.json"
  bun "$SKILL/scripts/plan-preflight.ts" "$args" --cwd "$PWD" --json --only mechanical \
      --timeout "${WORK_MECH_PROBE_TIMEOUT:-300}" > "$js" 2>"$js.err"
  rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "  mech-probe: plan-preflight could not run (exit $rc) — refusing to dispatch unprobed" >&2
    cat "$js.err" >&2
    rm -f "$js" "$js.err"
    return 3
  fi
  python3 - "$js" <<'PY'
import json, sys

try:
    d = json.load(open(sys.argv[1]))
except Exception as exc:
    sys.exit(f"  mech-probe: unreadable preflight output ({exc}) — refusing to dispatch unprobed")

probes = [p for p in d.get("probes", []) if p.get("kind") == "mechanical"]
if not probes:
    print("  mech-probe: no mechanicalChecks declared — nothing to probe")
    raise SystemExit(0)

for p in probes:
    state = p.get("skipped") or "exit %s" % p.get("status")
    print("  mech-probe %s: %s (%sms)" % (p.get("key"), state, p.get("ms")))

# Only `critical` refuses. A mixed baseline is normal — the run is what closes the gap — so
# `baseline-split` (minor) and `gate-timeout` (major) report and proceed.
crit = [x for x in d.get("defects", [])
        if x.get("severity") == "critical" and str(x.get("where", "")).startswith("mechanical")]
for x in crit:
    print("\n  CRITICAL %s [%s]\n    %s\n    > %s"
          % (x["rule"], x["where"], x["message"], x["evidence"]), file=sys.stderr)
raise SystemExit(3 if crit else 0)
PY
  rc=$?
  rm -f "$js" "$js.err"
  if [ "$rc" -ne 0 ]; then
    echo "
BLOCKED: a mechanicalCheck cannot run at BASELINE. Nothing dispatched; the run stays armed.
work would have reached this same verdict a round later, after paying for the implementers,
verifiers and lenses. Fix the command in the plan and re-hash.
Override (probes nothing, gates nothing): --no-mech-probe, or --no-lint to drop every gate." >&2
    return 3
  fi
  return 0
}

# ------------------------------------------------- TIER 3: the suite lint, REPORTED and never gated
# Runs suite-lint.ts's OWN corpus walk over the run's projectDir and prints its findings. It always
# returns 0 — including when the walk itself dies — because the tier's whole contract is that it
# cannot refuse a dispatch. A file it cannot parse is COUNTED rather than dropped, so an unlinted
# file never reads as a clean one; that guarantee lives in `lintCorpus`, which is why this tier calls
# it rather than carrying a second walker the corpus suite cannot see.
#
# Its runner is a DIRECTORY created by mktemp -d with a fixed filename inside, never an mktemp file
# renamed to `$ts.ts`: the renamed name is outside mktemp's O_EXCL guarantee, so on a shared /tmp a
# local user could pre-create it as a symlink and have every dispatch write through it. Every step is
# checked, and a temp path that cannot be created REPORTS and skips the tier rather than being walked
# past. It is also bounded, like TIER 2 and TIER 2b — expiring prints and still returns 0.
suite_lint_report() {
  local args="$1" ts td root rc bun_bin timeout_s
  root=$(python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); print(a.get("projectDir") or "")' \
    "$args" 2>/dev/null)
  [ -n "$root" ] && [ -d "$root" ] || root="$PWD"
  bun_bin="${WORK_SUITE_LINT_BUN:-bun}"
  timeout_s="${WORK_SUITE_LINT_TIMEOUT:-300}"
  case "$timeout_s" in ''|*[!0-9]*) timeout_s=300 ;; esac
  td="$(mktemp -d 2>/dev/null)" || {
    echo "  suite-lint: no temp directory could be created — tier skipped, reporting nothing, gating nothing"
    return 0
  }
  ts="$td/suite-lint-corpus.ts"
  if ! cat > "$ts" <<'SUITE_LINT_TS'
// Calls the lint's own corpus walk. A second walk here would mean every guarantee
// suite-lint-corpus.test.ts establishes — unparseable counted by name, nothing dropped silently,
// deterministic root-relative output — held only for a function this path never runs. No
// `artifactPaths` context is passed: at dispatch every produced artifact is still unwritten, so the
// honest scope for R3 is every path-like existence assertion.
const [modPath, root] = process.argv.slice(2)
const { lintCorpus } = await import(modPath)

const s = lintCorpus(root)

console.log(`  suite-lint: ${s.filesLinted} suite(s) linted, ${s.findings.length} finding(s), ${s.unparseable} unparseable`)
for (const f of s.findings) {
  console.log(`    ${f.rule} [${f.where}]\n      ${f.message}\n      > ${f.evidence}`)
}
for (const rel of s.unparseableFiles) console.log(`    unparseable: ${rel} — counted, not linted`)
if (s.findings.length > 0) {
  console.log('  suite-lint REPORTS ONLY: nothing above stops this dispatch. Skip it with --no-suite-lint.')
}
SUITE_LINT_TS
  then
    echo "  suite-lint: the report could not be written to $ts — tier skipped, gating nothing"
    rm -rf -- "$td"
    return 0
  fi
  if command -v timeout > /dev/null 2>&1; then
    timeout "$timeout_s" "$bun_bin" "$ts" "$SKILL/scripts/suite-lint.ts" "$root"
  else
    "$bun_bin" "$ts" "$SKILL/scripts/suite-lint.ts" "$root"
  fi
  rc=$?
  if [ "$rc" -eq 124 ]; then
    echo "  suite-lint: timed out after ${timeout_s}s — reporting nothing, gating nothing"
  elif [ "$rc" -ne 0 ]; then
    echo "  suite-lint: the report could not run (exit $rc) — reporting nothing, gating nothing"
  fi
  rm -rf -- "$td"
  return 0
}

# ---------------------------------------------------------------- the red column, shown
# How many active tasks are gated by an EXECUTED redCommand and how many instead carry a
# `redDisposition` — the human's filed claim that no red gate applies to work already complete.
# Echoed verbatim so the claim is visible; its content is judgement and is never graded here.
red_summary() {
  python3 - "$1" <<'PY'
import json, sys
try:
    a = json.load(open(sys.argv[1]))
except (json.JSONDecodeError, OSError) as exc:
    sys.exit(f"red-summary: cannot read {sys.argv[1]} ({exc})")
tasks = a.get("tasks") or []
only = a.get("onlyTasks")
if isinstance(only, list) and only:
    tasks = [t for t in tasks if t.get("id") in set(only)]
gated = sum(1 for t in tasks if t.get("redCommand"))
disp = [(t.get("id", "(unnamed)"), (t.get("redDisposition") or "").strip()) for t in tasks]
disp = [d for d in disp if d[1]]
print(f"  red: {gated} gated, {len(disp)} dispositioned")
for tid, text in disp:
    print(f'    {tid}  "{text}"')
PY
}

# ---------------------------------------------------------------- the plan, archived with its run
# archive_plan <src> <run-dir> <expected-spec-hash>
# Named by the SPEC hash, so it is provably non-destructive for the thing that matters: an amended
# spec lands beside its predecessor instead of over it. A src whose spec no longer matches what the
# run recorded is refused rather than archived under a name that would misdescribe it.
archive_plan() {
  local src="$1" dir="$2" want="$3" got dest
  got=$(spec_hash "$src") || return 1
  if [ "$got" != "$want" ]; then
    echo "archive-plan: $src now specs $got, not the $want this run recorded — not archiving" >&2
    return 1
  fi
  dest="$dir/plan-${want:0:12}.md"
  [ -e "$dest" ] || cp -- "$src" "$dest" || return 1
  echo "plan:  $dest"
}

# freeze_plan_refs <args.json> <live-plan> <snapshot>
# Rewrites, in place, every `--plan <live>` / `--plan=<live>` word of mechanicalChecks[].cmd and ruleChecks.cmd
# to name the snapshot (realpaths compared; a relative path is taken from projectDir, where the gates run). The
# snapshot is the approved plan, and a gate reading the live file changes its verdict on a mid-run edit nobody
# re-approved. args.planPath stays the live plan: it is the spec-hash authority. Only the matched words change; a
# cmd whose quoting does not split the way shlex splits it is left as it was.
freeze_plan_refs() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, os, shlex, sys
args_path, live, snap = sys.argv[1:4]
try:
    a = json.load(open(args_path))
except (OSError, ValueError) as exc:
    sys.exit(f"freeze-plan-refs: cannot read {args_path} ({exc})")
proj = a.get("projectDir") or os.getcwd()
live_real, snap = os.path.realpath(live), os.path.abspath(snap)


def words(s):
    """(start, end, value) per shell word, quoting as shlex.split does it; None when a quote does not close."""
    out, i, n = [], 0, len(s)
    while True:
        while i < n and s[i] in " \t\r\n":
            i += 1
        if i >= n:
            return out
        start, val = i, []
        while i < n and s[i] not in " \t\r\n":
            c = s[i]
            if c == "'":
                j = s.find("'", i + 1)
                if j < 0:
                    return None
                val.append(s[i + 1:j])
                i = j + 1
            elif c == '"':
                i += 1
                while i < n and s[i] != '"':
                    if s[i] == "\\" and i + 1 < n and s[i + 1] in '"\\':
                        i += 1
                    val.append(s[i])
                    i += 1
                if i >= n:
                    return None
                i += 1
            elif c == "\\" and i + 1 < n:
                val.append(s[i + 1])
                i += 2
            else:
                val.append(c)
                i += 1
        out.append((start, i, "".join(val)))


def is_live(p):
    return bool(p) and os.path.realpath(p if os.path.isabs(p) else os.path.join(proj, p)) == live_real


def frozen(cmd):
    ws = words(cmd)
    try:
        if ws is None or [w[2] for w in ws] != shlex.split(cmd):
            return cmd, 0
    except ValueError:
        return cmd, 0
    edits = []
    for k, (s, e, v) in enumerate(ws):
        if v == "--plan" and k + 1 < len(ws) and is_live(ws[k + 1][2]):
            edits.append((ws[k + 1][0], ws[k + 1][1], shlex.quote(snap)))
        elif v.startswith("--plan=") and is_live(v[len("--plan="):]):
            edits.append((s, e, shlex.quote("--plan=" + snap)))
    for s, e, rep in reversed(edits):
        cmd = cmd[:s] + rep + cmd[e:]
    return cmd, len(edits)


n = 0
gates = [m for m in a.get("mechanicalChecks") or [] if isinstance(m, dict)]
if isinstance(a.get("ruleChecks"), dict):
    gates.append(a["ruleChecks"])
for g in gates:
    if isinstance(g.get("cmd"), str):
        g["cmd"], k = frozen(g["cmd"])
        n += k
if n:
    tmp = args_path + ".freeze.tmp"
    try:
        with open(tmp, "w") as f:
            json.dump(a, f, indent=2)
            f.write("\n")
        os.replace(tmp, args_path)
    except OSError as exc:
        if os.path.exists(tmp):
            os.unlink(tmp)
        sys.exit(f"freeze-plan-refs: could not write {args_path} ({exc})")
print(f"  gates frozen: {n} --plan reference(s) now read {snap}")
PY
}

# ---------------------------------------------------------------- the kind map, resolved per round
# resolve_routing <args.json> <run-id> [provider] — sets args.routing in place, once per round.
# workflow.js has no fs or process access and agent() takes only a model id, so the map has to be
# resolved HERE, before the args are handed over. One route.ts call per KIND, never per task or step,
# run in parallel so the pass costs one Jev timeout. judgement, script and review are always
# resolved; bulk only when a task declares it, so a bulk task always has a model.
#   no provider    {kindModels:{kind: model}, source: table, decisions:{kind: route.ts output}}
#   --provider X   {source:'flag', provider:X}; route.ts is not consulted
# args.lensProvider P (claude|codex|gemini) puts provider:P on the review row, so route.ts answers with
# P's first available candidate in kinds.review's chain. Under --provider X it is the ONE call made:
# routing gains lens:<decision> and the model goes into args.lens.model, because workflow.js's
# normalised lens defaults model to 'sonnet', which beats lensModel. P beside an explicit lens.model
# or lensModel is refused: two answers to one question.
# A route.ts failure for any kind, or a refused lensProvider, exits 3 with the args file untouched:
# nothing may launch on a partial map. The row reaches route.ts as ONE argv element, built by
# json.dumps — never a shell string.
# reviewProvider P in .claude-workflows.json (workflows_config.py, walked up from projectDir) stands in
# for the plan on both reviewers: the lens takes P as lensProvider unless the plan names lensProvider,
# lens.model or lensModel; the verifiers take the model of a review row with provider P as
# args.verifierModel, recorded as routing.verifier, unless the plan names verifierModel. A verifierModel
# matching last round's routing.verifier is this dispatcher's own and is re-resolved, never kept as the
# plan's. A bad value or a route.ts refusal for P exits 3; no config leaves the args as they were.
resolve_routing() {
  python3 - "$1" "$2" "${3:-}" "$PLUGIN_ROOT/scripts/lib/route.ts" "$PLUGIN_ROOT/scripts/lib/workflows_config.py" <<'PY'
import importlib.util, json, os, subprocess, sys

args_path, run_id, provider, route_ts, config_py = sys.argv[1:6]
try:
    with open(args_path) as fh:
        a = json.load(fh)
except (OSError, json.JSONDecodeError) as exc:
    sys.exit(f"routing: cannot read {args_path} ({exc})")
if not isinstance(a, dict):
    sys.exit(f"routing: {args_path} is not a JSON object")

w = sys.stderr


def refuse(msg):
    print(f"routing: {msg}\n\nBLOCKED: Nothing dispatched; the args file is unchanged.", file=w)
    raise SystemExit(3)


# The key's presence is the opt-in, so any value outside the three is refused, null included.
lens_provider = None
if "lensProvider" in a:
    lp = a["lensProvider"]
    if not (isinstance(lp, str) and lp in ("claude", "codex", "gemini")):
        refuse(f"lensProvider must be claude|codex|gemini, got: {json.dumps(lp)}")
    lens = a.get("lens")
    if lens is not None and not isinstance(lens, dict):
        refuse(f"lensProvider {lp} needs args.lens to be an object, got: {json.dumps(lens)}")
    explicit = [n for n, present in (("lens.model", isinstance(lens, dict) and "model" in lens),
                                     ("lensModel", "lensModel" in a)) if present]
    if explicit:
        refuse(f"lensProvider {lp} cannot be combined with an explicit {' and '.join(explicit)}: "
               "both name the lens's model. Drop one from the plan.")
    lens_provider = lp

# The folder's reviewProvider, consulted only where the plan is silent.
review_provider = review_file = None
try:
    spec = importlib.util.spec_from_file_location("workflows_config", config_py)
    wc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wc)
    start = a["projectDir"] if isinstance(a.get("projectDir"), str) and a["projectDir"] else os.getcwd()
    review_provider, _, cfg_path = wc.setting(start, "reviewProvider")
    review_file = str(cfg_path) if cfg_path else None
except ValueError as exc:
    refuse(str(exc))
except (OSError, ImportError, AttributeError) as exc:
    refuse(f"cannot read the reviewProvider setting through {config_py} ({exc})")
prior_v = a["routing"].get("verifier") if isinstance(a.get("routing"), dict) else None
if (isinstance(prior_v, dict) and prior_v.get("source") == "config"
        and "verifierModel" in a and a["verifierModel"] == prior_v.get("model")):
    del a["verifierModel"]
lens_from_config = False
verifier_provider = None
if review_provider:
    lens = a.get("lens")
    if (lens_provider is None and "lensModel" not in a
            and (lens is None or (isinstance(lens, dict) and "model" not in lens))):
        lens_provider, lens_from_config = review_provider, True
    if "verifierModel" not in a:
        verifier_provider = review_provider
# The verifiers share the lens's call when both are P; otherwise they get one review row of their own.
verifier_call = ["verifier"] if verifier_provider and verifier_provider != lens_provider else []
cfg_tag = f"reviewProvider {review_provider} (from {review_file})"


def row_provider(k):
    return verifier_provider if k == "verifier" else (lens_provider if k == "review" else None)


def resolve(kinds):
    """One route.ts call per kind, in parallel. Returns ({kind: decision}, [(kind, code, why)]).
    The pseudo-kind `verifier` is a review row constrained to the config's provider."""
    procs, failed, decisions = {}, [], {}
    for k in kinds:
        row = {"kind": "review" if k == "verifier" else k, "label": f"work:{run_id}:{k}"}
        if row_provider(k):
            row["provider"] = row_provider(k)
        try:
            procs[k] = subprocess.Popen(["bun", route_ts, "--row", json.dumps(row)], stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, text=True, errors="replace")
        except OSError as exc:
            failed.append((k, "n/a", f"could not run bun {route_ts}: {exc}"))
    for k, p in procs.items():
        # A backstop only: route.ts reads a local table and makes no network call.
        try:
            out, err = p.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
            failed.append((k, "n/a", "route.ts still running after 120s"))
            continue
        if p.returncode != 0:
            failed.append((k, p.returncode, err.strip() or "(no stderr)"))
            continue
        try:
            d = json.loads(out)
        except json.JSONDecodeError:
            d = None
        if not (isinstance(d, dict) and isinstance(d.get("model"), str) and d["model"]):
            # A provider absent from the review chain passes through with a null model.
            why = "route.ts exited 0 without a decision naming a model"
            if row_provider(k):
                why += f" (kinds.review's chain holds no {row_provider(k)} candidate)"
            failed.append((k, 0, why))
            continue
        if row_provider(k) and d.get("provider") != row_provider(k):
            failed.append((k, 0, f"route.ts answered provider {d.get('provider')!r}, not {row_provider(k)}"))
            continue
        decisions[k] = d
    return decisions, failed


def blocked(failed):
    config_failed = False
    for k, code, why in failed:
        tag = ""
        if k == "verifier" or (k == "review" and lens_from_config):
            tag, config_failed = f"{cfg_tag}: ", True
        elif k == "review" and lens_provider:
            tag = f"lensProvider {lens_provider}: "
        print(f"routing: {tag}route.ts could not route kind {k} (exit {code}):", file=w)
        print("  " + why.replace("\n", "\n  "), file=w)
    names = ", ".join(k for k, _, _ in failed)
    fix = ("Fix the routing table (bun scripts/lib/route.ts --refresh re-derives availability), or\n"
           "override the whole run with --provider claude|codex|gemini.")
    if config_failed:
        fix = ("Fix the routing table (bun scripts/lib/route.ts --refresh re-derives availability), or\n"
               f"change reviewProvider in {review_file}.")
    elif lens_provider and any(k == "review" for k, _, _ in failed):
        fix = ("Fix the routing table (bun scripts/lib/route.ts --refresh re-derives availability), or\n"
               f"drop lensProvider {lens_provider} from the plan.")
    print(f"\nBLOCKED: no model for kind(s) {names}. Nothing dispatched; the args file is unchanged.\n{fix}",
          file=w)
    raise SystemExit(3)


lens_label = f"reviewProvider {lens_provider}" if lens_from_config else f"lensProvider {lens_provider}"
if provider and lens_provider:
    decisions, failed = resolve(["review"] + verifier_call)
    if failed:
        blocked(failed)
    d = decisions["review"]
    routing = {"source": "flag", "provider": provider, "lens": d}
    # Only `model` is added; every other field the plan gave the lens is kept as it was.
    a["lens"] = {**(a.get("lens") or {}), "model": d["model"]}
    summary = (f"routing: --provider {provider} hosts every step; the lens runs {d['model']} "
               f"({lens_label}, one route.ts call)")
elif provider:
    decisions = {}
    if verifier_call:
        decisions, failed = resolve(verifier_call)
        if failed:
            blocked(failed)
    routing = {"source": "flag", "provider": provider}
    summary = f"routing: --provider {provider} hosts every step; route.ts not consulted"
    if verifier_call:
        summary = f"routing: --provider {provider} hosts every step; route.ts consulted for the verifiers only"
else:
    kinds = ["judgement", "script", "review"]
    if any(isinstance(t, dict) and t.get("kind") == "bulk" for t in (a.get("tasks") or [])):
        kinds.append("bulk")
    decisions, failed = resolve(kinds + verifier_call)
    if failed:
        blocked(failed)
    routing = {
        "kindModels": {k: decisions[k]["model"] for k in kinds},
        "source": "table",
        "decisions": {k: decisions[k] for k in kinds},
    }
    summary = f"routing: {routing['source']} — " + ", ".join(f"{k} {m}" for k, m in routing["kindModels"].items())
    if lens_provider:
        summary += f" (review constrained to {lens_label})"

reviewers = None
if verifier_provider:
    vm = decisions["verifier" if verifier_call else "review"]["model"]
    a["verifierModel"] = vm
    routing["verifier"] = {"model": vm, "provider": verifier_provider, "source": "config", "file": review_file}
if review_provider:
    model = a.get("verifierModel") if verifier_provider else decisions["review"]["model"] if lens_from_config else None
    kept = [n for n, mine in (("lens", lens_from_config), ("verifierModel", verifier_provider)) if not mine]
    reviewers = (f"reviewers: {review_provider} {model} (from {review_file})" if model
                 else f"reviewers: {review_provider} not applied (from {review_file})")
    if kept:
        reviewers += f"; the plan's {' and '.join(kept)} kept"

# Injected, never read from the plan block: a stale map there would be a lie about this round.
a["routing"] = routing
tmp = f"{args_path}.routing.{os.getpid()}"
try:
    with open(tmp, "w") as fh:
        json.dump(a, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.replace(tmp, args_path)
except OSError as exc:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    sys.exit(f"routing: could not write {args_path} ({exc})")
print("  " + summary)
if reviewers:
    print(reviewers)
PY
}

# Subcommand forms, so work-redispatch.sh reuses these rather than growing a second copy of them.
if [ "${1:-}" = "--archive-plan" ]; then
  [ -f "${2:-}" ] && [ -d "${3:-}" ] && [ -n "${4:-}" ] \
    || { echo "--archive-plan needs <src> <run-dir> <hash>" >&2; exit 2; }
  archive_plan "$2" "$3" "$4"
  exit $?
fi
if [ "${1:-}" = "--freeze-plan-refs" ]; then
  [ -f "${2:-}" ] && [ -n "${3:-}" ] && [ -f "${4:-}" ] \
    || { echo "--freeze-plan-refs needs <args.json> <live-plan> <snapshot>, the args and snapshot existing" >&2; exit 2; }
  freeze_plan_refs "$2" "$3" "$4"
  exit $?
fi
if [ "${1:-}" = "--red-summary" ]; then
  [ -f "${2:-}" ] || { echo "--red-summary needs an existing args.json" >&2; exit 2; }
  red_summary "$2"
  exit $?
fi
if [ "${1:-}" = "--red-probe" ]; then
  [ -f "${2:-}" ] || { echo "--red-probe needs an existing args.json" >&2; exit 2; }
  red_probe_gate "$2" "${3:-gate}"
  exit $?
fi
if [ "${1:-}" = "--scored-fingerprints" ]; then
  [ -f "${2:-}" ] || { echo "--scored-fingerprints needs an existing args.json" >&2; exit 2; }
  python3 "$SKILL/scripts/scored_fingerprint.py" "$2"
  exit $?
fi
if [ "${1:-}" = "--resolve-routing" ]; then
  [ -f "${2:-}" ] && [ -n "${3:-}" ] || { echo "--resolve-routing needs <args.json> <run-id> [provider]" >&2; exit 2; }
  case "${4:-}" in ''|claude|codex|gemini) ;;
    *) echo "--resolve-routing: provider must be claude|codex|gemini, got: $4" >&2; exit 2 ;; esac
  resolve_routing "$2" "$3" "${4:-}"
  exit $?
fi

mode=dispatch
cron=1
lint=1
redprobe=1
mechprobe=1
suitelint=1
rundir=""
# Empty means "not stated": resolved from the args' maxRounds (or 6) once args.json exists.
loops=""
# --provider is the WHOLE-RUN OVERRIDE. Given, farm.sh hosts the run on that CLIProxyAPI wrapper,
# which remaps the tier names (ANTHROPIC_DEFAULT_SONNET_MODEL=gpt-5.6-terra under codex), route.ts is
# not consulted (bar the one lensProvider review row), and args.routing records {source:'flag',
# provider}. Absent, the claude wrapper hosts
# the run and resolve_routing writes the kind map, so each step names a full model id the proxy routes
# across families. Either way args.routing is injected per dispatch and re-resolved by
# work-redispatch.sh every round: it describes this round, never the plan, so it can change between rounds.
provider=""
while :; do
  case "${1:-}" in
    --provider) provider="${2:-}"; shift 2 || { echo "--provider needs claude|codex|gemini" >&2; exit 2; }
               case "$provider" in claude|codex|gemini) ;;
                 *) echo "--provider must be claude|codex|gemini, got: $provider" >&2; exit 2 ;; esac ;;
    --abandon) mode=abandon; shift ;;
    # --cron is the default now; kept as an accepted no-op so existing callers don't break.
    --cron)    cron=1; shift ;;
    --no-cron) cron=0; shift ;;
    --print)   mode=print;   shift ;;
    --no-lint) lint=0; redprobe=0; mechprobe=0; suitelint=0; shift ;;
    --no-red-probe) redprobe=0; shift ;;
    --no-mech-probe) mechprobe=0; shift ;;
    --no-suite-lint) suitelint=0; shift ;;
    --run-dir) rundir="${2:-}"; shift 2 || { echo "--run-dir needs a directory" >&2; exit 2; }
               [ -n "$rundir" ] || { echo "--run-dir needs a directory" >&2; exit 2; }
               case "$rundir" in /*) ;; *) echo "--run-dir must be absolute: $rundir" >&2; exit 2 ;; esac ;;
    --loops) loops="${2:-}"; shift 2 || { echo "--loops needs a whole number" >&2; exit 2; }
               # Digits only, the idiom compose-goal.sh uses at :38-40: an unvalidated count reaches
               # work-loop.sh's arithmetic, and a typo there is an unbounded loop.
               case "$loops" in ''|*[!0-9]*)
                 echo "--loops must be a whole number, got: $loops" >&2; exit 2 ;; esac ;;
    # A provider has ONE spelling. work-redispatch.sh takes a boolean --dispatch, so the two get
    # conflated; name the right flag rather than "unknown flag".
    --dispatch) echo "work-dispatch.sh has no --dispatch flag. The provider is: --provider claude|codex|gemini" >&2; exit 2 ;;
    --*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) break ;;
  esac
done

plan="${1:-}"
if [ -n "${1:-}" ]; then
  shift
  if [ "$#" -gt 0 ]; then
    echo "work-dispatch.sh: unexpected argument(s) after the plan path: $* — flags go BEFORE the plan path" >&2
    exit 2
  fi
fi

if [ -z "$plan" ]; then
  plan=$(bash "$SKILL/scripts/work-pending.sh" "$PWD" --written | cut -f1)
  [ -n "$plan" ] || { echo "no armed work run in $PWD (and no plan given)" >&2; exit 2; }
fi
[ -f "$plan" ] || { echo "no such plan: $plan" >&2; exit 2; }
plan=$(realpath "$plan")
hash=$(spec_hash "$plan") || exit 1

# The dispatch log, read by work-pending.sh: where each spec hash was dispatched, or that it was
# abandoned. In TMPDIR, never the project: a run dispatched with --run-dir must be findable without
# writing into the tree it promised not to touch. It replaces the per-project `.work/abandoned`.
DLOG="${TMPDIR:-/tmp}/work-dispatch.log"
log_dispatch() { printf '%s\t%s\t%s\t%s\n' "$(date -Is)" "$1" "$hash" "$2" 2>/dev/null >> "$DLOG" || :; }

if [ "$mode" = abandon ]; then
  log_dispatch abandoned "$plan"
  echo "abandoned: $plan"
  echo "  hash $hash recorded in $DLOG — the guard no longer holds writes."
  echo "  Editing the spec re-arms it (new hash); dispatch with: work-dispatch.sh $plan"
  exit 0
fi

# Extract the block and build args.json. Fails loudly rather than inventing anything: a plan
# whose block is malformed is a plan that was never really armed.
run=$(python3 - "$plan" "$hash" "$SKILL" "$PLUGIN_ROOT" <<'PY'
import json, os, re, subprocess, sys
plan, hash_, skill_root, plugin_root = sys.argv[1:5]
src = open(plan).read()
m = re.search(r'<!--\s*work:dispatch\s*(.*?)-->', src, re.S)
if not m:
    sys.exit("plan carries no <!-- work:dispatch --> block: " + plan)
try:
    block = json.loads(m.group(1))
except json.JSONDecodeError as e:
    sys.exit(f"work:dispatch block is not valid JSON ({e}): {plan}")
run_id = block.get("runId")
args = block.get("args")
if not run_id or not isinstance(args, dict):
    sys.exit("work:dispatch block needs a runId and an args object: " + plan)
# Presets (`lens: {preset}`, `authorityExtra: {preset}`) expand HERE, before plan-lint and args.json, so
# both see the text that runs. The plan and its spec hash keep the preset form.
x = subprocess.run([sys.executable, os.path.join(skill_root, "scripts", "expand-presets.py"), "--plugin-root", plugin_root],
                   input=json.dumps(args), capture_output=True, text=True, check=False)
if x.returncode != 0:
    sys.exit((x.stderr.strip() or f"expand-presets.py exited {x.returncode}") + ": " + plan)
args = json.loads(x.stdout)
for k in ("planPath", "planHash", "specHash", "skillRoot"):
    args.pop(k, None)          # injected below; a stale one in the block would be a lie
args["planPath"], args["specHash"] = plan, hash_
# Where work is installed, so the prompts workflow.js builds name paths that exist here.
args["skillRoot"] = skill_root
args.setdefault("projectDir", block.get("projectDir") or __import__("os").getcwd())
# The plan names its workflow ONCE, in its frontmatter; none is `work`, which has no checks.
fm = re.match(r'---\s*\n(.*?)\n---\s*(\n|$)', src, re.S)
wf = re.search(r'^workflow:\s*(\S+)\s*$', fm.group(1), re.M) if fm else None
print(json.dumps({"runId": run_id, "turns": block.get("goalTurns"), "workflow": wf.group(1) if wf else "work",
                  "maxRounds": args.get("maxRounds", 6), "args": args}))
PY
) || exit 1
workflow=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["workflow"])' "$run")

runid=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["runId"])' "$run")
# goalTurns is the HOLD's budget: the hold counts red Stops of this session, which are turns, not run
# rounds. Empty when the plan does not state it, and the hold then falls back to maxRounds. It used to
# be read here and used nowhere, so `goalTurns: 3` armed a hold whose ceiling said 6 (2026-10-02).
turns=$(python3 -c 'import json,sys; t=json.loads(sys.argv[1])["turns"]; print(t if isinstance(t,int) and not isinstance(t,bool) and t>0 else "")' "$run")
# The GOAL's round clause reads args.rounds, which work-redispatch increments and hard-stops at
# maxRounds. Composed against goalTurns it named a number the counter can never reach — observed
# 2026-08-27, "reads 24 or more" against a maxRounds of 3 — leaving the wall clock as the only live
# escape. So the goal reads maxRounds and the hold reads goalTurns.
maxrounds=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["maxRounds"])' "$run")
R="${rundir:-$PWD/.work}/$runid"

# The goal is a pure function of the plan path, the run dir and the round budget, so it is composed
# HERE — before anything is written or probed — and merely SENT at the end. That makes it readable:
# WORK_GOAL_PRINT shows the exact line work would self-send and then stops, writing no args.json
# and dispatching nothing. Emitted only at the send, as it used to be, no test can observe it, which
# is how it named an unreachable round budget for weeks.
if python3 -c 'import json,sys; sys.exit(0 if json.loads(sys.argv[1])["args"].get("readOnly") else 1)' "$run"; then
  readonly_run=1
else
  readonly_run=0
fi
goal=$("$SKILL/scripts/compose-goal.sh" "$plan" "$R" "$maxrounds" "$readonly_run")
[ -n "${WORK_GOAL_PRINT:-}" ] && { printf '%s\n' "$goal"; exit 0; }

# args.json is what disarms the guard, so a preview or dry run must NOT write it — otherwise
# --print or WORK_DISPATCH_DRYRUN would leave an armed-looking run having dispatched nothing.
out="$R/args.json"; { [ "$mode" = print ] || [ -n "${WORK_DISPATCH_DRYRUN:-}" ]; } && out="$R/args.preview.json"

# TIER 1 PRECEDES EVERY WRITE: no run dir, no lint file under it, no snapshot objects in projectDir's
# .git or readonly-objects/. A refused plan therefore leaves nothing behind. The gate needs no
# writable path at all: its input lives in a shell variable and reaches plan-lint on stdin, so a
# sandbox with TMPDIR and the run dir both read-only still gets its BLOCKED line. Blocking findings
# stop the dispatch with the run still ARMED — writing args.json first would release the guard on a
# plan we are refusing to run.
# `rounds` is seeded here so a dry run exercises it. Round 1 is this dispatch; work-redispatch.sh
# increments it. A budget nothing counts is not a budget — the previous "or stop after N turns"
# had no counter anywhere, so a lens re-adjudicated it on every stop. It is a FIELD in the args, not
# a file beside them: new state goes in the existing state object.
# ruleChecks is FILLED HERE from the plan's `workflow:`, never copied out of a SKILL.md: the layout
# (bin/workflow-check <wf> --list) says whether the workflow has rules, and the command scores all of
# them, parents included. A plan that carries its own ruleChecks keeps it; plan-lint refuses one that
# scores a different workflow. An unknown workflow is left unfilled for plan-lint to refuse by name.
# The baselines are NOT taken here: they write git objects, and plan-lint reads neither.
lint_input=$(python3 - "$run" "$PLUGIN_ROOT/bin/workflow-check" <<'PY'
import json, shlex, subprocess, sys
run, runner = sys.argv[1:3]
r = json.loads(run)
a, wf = r["args"], r["workflow"]
a["rounds"] = 1
if not a.get("ruleChecks") and wf != "work":
    ls = subprocess.run([sys.executable, runner, wf, "--list"], capture_output=True, text=True, check=False)
    try:
        dirs = json.loads(ls.stdout).get("ruleDirs") if ls.returncode == 0 else None
    except ValueError:
        dirs = None
    if dirs:
        a["ruleChecks"] = {
            "name": "jev-" + wf.replace("/", "-") + "-rules",
            "cmd": " ".join(shlex.quote(x) for x in ["python3", runner, wf, "--rules-only", "--project-dir", a["projectDir"],
                                                    "--plan", a["planPath"]]),
        }
print(json.dumps(a))
PY
) || exit 1
if [ "$lint" = 1 ]; then
  printf '%s\n' "$lint_input" | bun "$SKILL/scripts/plan-lint.ts" -
  # plan-lint exits 1 WHEN IT HAS FINDINGS, and pipefail is on: never read either pipeline's status,
  # and never fall back to 0 on error — a gate that cannot count must fail CLOSED.
  lint_json=$(printf '%s\n' "$lint_input" | bun "$SKILL/scripts/plan-lint.ts" - --json 2>/dev/null)
  blocking=$(printf '%s' "$lint_json" | python3 -c \
    'import json,sys; f=json.load(sys.stdin)["findings"]; print(sum(1 for x in f if x["severity"] in ("critical","major")))' 2>/dev/null)
  case "$blocking" in
    ''|*[!0-9]*)
      echo "plan-lint did not return a countable verdict — refusing to dispatch unlinted." >&2
      exit 3 ;;
  esac
  if [ "$blocking" -gt 0 ] && [ "$mode" != print ]; then
    cat >&2 <<MSG

BLOCKED: $blocking major/critical plan-lint finding(s). Nothing dispatched; the run stays armed.
These are decidable from the plan's own fields — fix the plan, then dispatch again.
Also run, on a quiet tree:  bun $SKILL/scripts/plan-preflight.ts "$plan" --cwd "$PWD"
Override (records nothing, gates nothing): work-dispatch.sh --no-lint $plan
MSG
    exit 3
  fi
fi

# The gate has passed (or --no-lint skipped it): the first write of the dispatch.
mkdir -p "$R" || exit 1
tmp="$R/.args.lint.json"
python3 - "$lint_input" "$tmp" "$SKILL/scripts/tree-snapshot.sh" "$out" "$PLUGIN_ROOT/scripts/load-constraints.ts" <<'PY' || exit 1
import json, os, subprocess, sys
src, tmp, snapshot, prior, loader = sys.argv[1:6]
a = json.loads(src)
# refDigests: each ref's normative extract, which workflow.js (no fs) inlines into the prompt. Filled
# after the gate, so TIER 1 writes nothing and plan-lint never sees it. A ref with no digest (absent
# until an earlier task writes it, unreadable) is left out, and its prompt keeps a read instruction.
a.pop("refDigests", None)
refs = [p for t in a.get("tasks") or [] for p in t.get("refs") or []]
refs += (a.get("lens") or {}).get("refs") or []
refs += [p for s in a.get("scoredChecks") or [] for p in s.get("refs") or []]
refs = sorted({p for p in refs if isinstance(p, str)})
if refs:
    try:
        d = subprocess.run(["bun", loader, "--ref-digests", *refs], capture_output=True, text=True, timeout=60, check=False)
        digests = json.loads(d.stdout) if d.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        digests = None
    if digests is None:
        print("ref digests: load-constraints --ref-digests failed; every ref keeps a read instruction", file=sys.stderr)
    elif digests:
        a["refDigests"] = digests
# runBaseline: the working tree as it stands at dispatch (a tree sha from a throwaway index, so the real
# index and tree are untouched). work-checks.sh passes it to the rule runners as --since, so they score only
# what this run changes, not the WIP already there. Kept across a re-dispatch of the same run; absent when
# the project is not a git repo or the run is readOnly (it must not write to projectDir's .git).
try:
    a["runBaseline"] = json.load(open(prior)).get("runBaseline") or None
except (OSError, ValueError):
    a["runBaseline"] = None
if not a["runBaseline"] and not a.get("readOnly"):
    snap = subprocess.run(["bash", snapshot, a["projectDir"]], capture_output=True, text=True, check=False)
    a["runBaseline"] = snap.stdout.strip() or None
if not a["runBaseline"]:
    del a["runBaseline"]
# readOnlyBaseline: the same snapshot for a readOnly run, its objects kept beside args.json (never under the
# project's .git); work-result.sh re-snapshots through readonly-guard.sh and fails the run on any changed path.
try:
    a["readOnlyBaseline"] = json.load(open(prior)).get("readOnlyBaseline") or None
except (OSError, ValueError):
    a["readOnlyBaseline"] = None
if not a["readOnlyBaseline"] and a.get("readOnly"):
    snap = subprocess.run(["bash", snapshot, "--objects", os.path.join(os.path.dirname(prior), "readonly-objects"), a["projectDir"]],
                          capture_output=True, text=True, check=False)
    a["readOnlyBaseline"] = snap.stdout.strip() or None
if not a["readOnlyBaseline"]:
    del a["readOnlyBaseline"]
json.dump(a, open(tmp, "w"), indent=2)
PY

# The kind map, still before $out exists: a route.ts refusal leaves args.json absent and the run
# armed. After plan-lint, which is free, and before the probes, which are not. Not a gate tier, so
# --no-lint does not skip it — the args are incomplete without it.
resolve_routing "$tmp" "$runid" "$provider"
rr=$?
if [ "$rr" -ne 0 ]; then rm -f "$tmp"; exit "$rr"; fi

# TIER 2, still before $out exists, so a refusal leaves args.json exactly as it was (or absent) and
# the run armed. Skipped under --print: that mode promises to build and stop, not to run commands.
# --no-red-probe still RECORDS the before-run (mode `record`): it refuses nothing, but a round with no
# redBefore can only score red-unproven, so skipping the run would fail every red-gated task.
if [ "$mode" != print ]; then
  if [ "$redprobe" = 1 ]; then red_probe_gate "$tmp"; else red_probe_gate "$tmp" record; fi
  rp=$?
  if [ "$rp" -ne 0 ]; then rm -f "$tmp"; exit "$rp"; fi
fi

# TIER 2b. Deliberately NOT gated on readOnly: red_probe_gate returns early there, and a readOnly
# run's entire gate is its mechanicalChecks — so that is precisely where skipping this probes nothing.
if [ "$mechprobe" = 1 ] && [ "$mode" != print ]; then
  mech_probe_gate "$tmp"
  mp=$?
  if [ "$mp" -ne 0 ]; then rm -f "$tmp"; exit "$mp"; fi
fi

# Scored carry-forward: hash every object-form scored item's inputs so workflow.js can compare. NOT
# gated on readOnly (a diagnose loop is exactly where it pays), and nothing here can refuse.
if [ "$mode" != print ]; then
  python3 "$SKILL/scripts/scored_fingerprint.py" "$tmp" || { rm -f "$tmp"; exit 1; }
fi

# TIER 3, last of the three because it is the only one that cannot refuse: a dispatch already
# refused above has nothing to report on. Skipped under --print, which promises to build and stop.
if [ "$suitelint" = 1 ] && [ "$mode" != print ]; then
  suite_lint_report "$tmp"
fi
mv "$tmp" "$out" || exit 1

# With args.json, never before it: a plan that was refused never ran, so it is not a run artifact.
archive_plan "$plan" "$R" "$hash" || exit 1
freeze_plan_refs "$out" "$plan" "$R/plan-${hash:0:12}.md" || exit 1

# THE WORKFLOW CURSOR. projectDir/.planning/ACTIVE_WORKFLOW.md is what the per-edit hooks (hooks/jev,
# writing-prose-check) read to know which workflow an edit belongs to, and nothing else wrote it for
# most workflows. Only its `workflow:` line is set; other fields (writing_receipt.py's `style:`) stay.
# Not under --print or WORK_DISPATCH_DRYRUN, which stop without dispatching, nor readOnly, whose projectDir this run must not write.
if [ "$mode" != print ] && [ -z "${WORK_DISPATCH_DRYRUN:-}" ] && [ "$readonly_run" = 0 ]; then
  python3 - "$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["args"]["projectDir"])' "$run")" "$workflow" <<'PY' || exit 1
import os, re, sys
proj, wf = sys.argv[1], sys.argv[2]
os.makedirs(os.path.join(proj, ".planning"), exist_ok=True)
path = os.path.join(proj, ".planning", "ACTIVE_WORKFLOW.md")
try:
    text = open(path, encoding="utf-8").read()
except FileNotFoundError:
    text = ""
if re.search(r"^workflow:.*$", text, re.M):
    text = re.sub(r"^workflow:.*$", lambda _: f"workflow: {wf}", text, count=1, flags=re.M)
elif text.startswith("---\n"):
    text = f"---\nworkflow: {wf}\n" + text[4:]
else:
    text = f"---\nworkflow: {wf}\n---\n" + (f"\n{text}" if text else "")
open(path, "w", encoding="utf-8").write(text)
print(f"workflow: {wf} -> {path}")
PY
fi

# Sizing, recomputed from what will actually be dispatched. The plan's prose Run sizing block is
# for the human; this is what the gate reads. A mismatch between them is worth stopping over.
SKILL="$SKILL" python3 - "$out" <<'PY'
import json, os, subprocess, sys
a = json.load(open(sys.argv[1]))
t = a.get("tasks") or []
only = a.get("onlyTasks")
active = [x for x in t if x.get("id") in set(only)] if isinstance(only, list) else t
# Mirror workflow.js fanOut: agents only. Red before/after, acceptanceCmds, mechanicalChecks and
# ruleChecks are commands the shell runs (the probe above, work-checks.sh after) and cost no agent; a task carrying
# acceptanceCmd needs no verifier.
ro = bool(a.get("readOnly"))
impl = 0 if ro else len(active)
ver = 0 if ro else sum(1 for x in active if not x.get("acceptanceCmd"))
# ONE lens, always — a single farm.sh row of kind review after the checks, including on a
# zero-implementer round, where it is the only judgement there is. Prior and carried findings are
# ruled on by that same lens.
lens = 1
red = len(a.get("redBefore") or {})
mech = len(a.get("mechanicalChecks") or [])
acc = 0 if ro else sum(1 for x in active if x.get("acceptanceCmd"))
carried = len(a.get("carriedFindings") or []) + len(a.get("priorFindings") or [])
scored = sum(len(s.get("items") or []) for s in (a.get("scoredChecks") or []))
scored_carried = 0
# The carry predicate lives in workflow.js; ask its plan stage rather than mirroring it here. A plan
# stage that refuses (fan-out over maxAgents) keeps the mirror, and the floor line below says so.
try:
    p = subprocess.run(["bun", os.path.join(os.environ["SKILL"], "scripts", "work-stage.mjs"), "plan", "--args", sys.argv[1]],
                       capture_output=True, text=True, timeout=60)
    fo = json.loads(p.stdout.strip().splitlines()[-1])["fanOut"] if p.returncode == 0 and p.stdout.strip() else None
except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
    fo = None
if fo is not None:
    scored, scored_carried = fo.get("scored", 0), fo.get("scoredCarried", 0)
att = len(a.get("attempts") or [])
rule = 1 if a.get("ruleChecks") else 0
floor = impl + ver + lens + scored + att
print(f"  readOnly={ro} tasks={len(t)} active={impl} verifiers={ver} lens={lens} "
      f"scored={scored} carried={carried} attempts={att}" + (f" scoredCarried={scored_carried}" if scored_carried else ""))
print(f"  scripted (no agent): red-before={red} acceptanceCmd={acc} mech={mech} rule-checks={rule}")
print(f"  fan-out floor {floor} vs maxAgents {a.get('maxAgents', 50)}")
PY
# The agents row's token budget, the number work-round.sh passes farm.sh --budget.
printf '  '; bash "$SKILL/scripts/work-budget.sh" "$out" || exit 1
red_summary "$out"

# The shape `dependsOn` will actually produce, layered by plan-lint.ts the way workflow.js layers it.
# Information, not a gate: it exits 0 whatever it finds, and a cycle has already been refused above.
bun "$SKILL/scripts/plan-lint.ts" "$out" --graph

echo "args:  $out"
[ "$mode" = print ] && { echo "--print: nothing dispatched."; exit 0; }
# Exercises everything above — arg build, lint gate, sizing — and stops before the goal is sent and
# the run is farmed out. For testing this script itself.
[ -n "${WORK_DISPATCH_DRYRUN:-}" ] && { echo "WORK_DISPATCH_DRYRUN: lint passed, nothing dispatched."; exit 0; }

# Past every test seam: this is a real dispatch, so record where its run dir is.
log_dispatch dispatched "$R"

# Phase 3: the WAKE and the HOLD.
#
# THE WAKE is the watcher mod (hooks/watch/watcher.ts). Its timer restarts with every session start and
# reload, it reads $TMPDIR/farm-events/$CLAUDE_CODE_SESSION_ID — where work-round.sh, work-loop.sh and
# the farm.sh they launch file themselves — and wakes the session once on the loop's exit (or the
# round's verdict when no loop runs) and on a run that dies without one. So the
# session is woken by the RUN rather than by a clock, and a cron on top of that is a wake for nothing:
# AGK 2026-09-27, 14 ticks inside one round, each re-entering a 113 KB plan and a 276 KB run dir.
#
# THE CRON IS THE BACKSTOP, AND IT IS ON BY DEFAULT (--no-cron opts out): a cron survives
# --resume/--continue and fires even when no session was running as the run finished; the mod
# cannot. The tick is a few words, and a tick mid-round is allowed through uncounted by the hold, so hourly is cheap.
cron_minutes=${WORK_LOOP_INTERVAL_MINUTES:-60}
case "$cron_minutes" in ''|*[!0-9]*|0) cron_minutes=60 ;; esac
# Minute 7 rather than 0 or 30: every fleet-wide "hourly" lands on the same instant otherwise.
if [ "$cron_minutes" -lt 60 ]; then
  cron_expr="7-59/$cron_minutes * * * *"
elif [ "$cron_minutes" -lt 120 ]; then
  cron_expr="7 * * * *"
else
  cron_expr="7 */$(( cron_minutes / 60 )) * * *"
fi
# THE TICK TEXT IS A NUDGE. It used to be the whole composed goal — the check, both escapes, the
# authority, the continuation rule, the teardown, and the plan path — and every tick then made the
# session reorient by re-reading all of it before doing anything. The user's own nudge was "what
# else?". The run dir is what the session needs to find its way back; everything else is already in
# the plan and the run's own state.
cron_prompt="and? (work run $runid)"

# Printed LAST on every path that dispatches, so nothing scrolls it away.
print_cron_instruction() {
  # Exit 1 is a session with no watcher (no fresh beacon): the cron is then the ONLY wake.
  local watcher=0
  bash "$SKILL/scripts/farm-alive.sh" --watcher || watcher=$?
  if [ "$watcher" = 1 ] && [ "${FARM_OUT_CHILD:-}" != 1 ]; then
    echo
    echo "⚠ wake: NO WATCHER IN THIS SESSION — farm-alive.sh --watcher found no fresh beacon, so Claude Code loaded no plugin mod here and nothing will wake this session when the run finishes except the cron below. Tell the user: /reload-plugins loads the mods (the status line then shows the run)."
    [ "$cron" = 1 ] || echo "wake: --no-cron is overridden — with no watcher it would leave no wake at all."
  elif [ "$cron" != 1 ]; then
    echo
    echo "wake: --no-cron, so the watcher mod is the ONLY wake — it watches this run and wakes this session on its verdict and on a run that dies without one (/farm lists it). Nothing wakes a session that is not running; drop --no-cron for the hourly backstop."
    return 0
  fi
  cat <<CRONMSG

======================================================================
REQUIRED, THIS TURN: ARM THE HEARTBEAT POLL WITH THE CronCreate TOOL.
The watcher mod (/farm) is the primary wake; this cron is the backstop —
it fires even when no session was running as the run finished.
CronCreate is a model tool — no shell, including this one, can call it.
Call it now, before your next action, with exactly:

  cron:      $cron_expr
  recurring: true
  durable:   false
  prompt:    $cron_prompt

Then say which job id it returned. If CronCreate is unavailable, say so
in one line rather than proceeding as though the poll were armed.
======================================================================
CRONMSG
}

# THE HOLD, armed HERE — in the dispatching (main) session, not in the farmed child. It survives a
# run that dies, and Jev judges against the user's own objective rather than against a round verdict.
# `--run` is what makes a stop legal while the round is in flight; `args.goalCheck` is the goal check
# when the plan states one, and with none the hold is Jev alone on `args.goal`.
#
# ARMING NEVER ABORTS A DISPATCH. The run is already detached by the time we get here, so a refusal
# would leave a live run with no hold and nothing saying so — the reason is printed and the dispatch
# stands.
arm_hold() {
  local hold goal goalcheck minutes rc
  hold="$SKILL/scripts/work-hold.sh"
  if [ ! -r "$hold" ]; then
    echo "hold: not armed — $hold is not readable"
    return 0
  fi
  goal=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("goal") or "")' "$out" 2>/dev/null)
  goalcheck=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("goalCheck") or "")' "$out" 2>/dev/null)
  minutes=$("$SKILL/scripts/compose-goal.sh" --minutes 2>/dev/null)
  case "$minutes" in ''|*[!0-9]*) minutes=720 ;; esac
  if [ -n "$goalcheck" ]; then
    bash "$hold" "$goalcheck" --goal "$goal" --run "$R" --rounds "${turns:-$maxrounds}" --minutes "$minutes"
    rc=$?
  elif [ -n "$goal" ]; then
    # CHECK-LESS: Jev alone on the goal, bounded by the same two ceilings.
    bash "$hold" --goal "$goal" --run "$R" --rounds "${turns:-$maxrounds}" --minutes "$minutes"
    rc=$?
  else
    echo "hold: not armed — the plan states neither args.goalCheck nor args.goal, so there is nothing to hold on."
    return 0
  fi
  [ "$rc" -ne 0 ] && echo "hold: NOT armed (work-hold.sh exited $rc, and said why on stderr) — the dispatch stands; nothing will block this session's stop."
  return 0
}

# Phase 4. Detached, never foreground: a real gate runs 20-60 min and a foreground call is killed
# mid-run. Harness-tracked background tasks were measured to die too; setsid was not.
#
# setsid detaches the SESSION, not the resource domain: the run stays in the terminal's cgroup, which
# is what the measured systemd-oomd kill exploited — the whole cgroup went, verdict and all. A
# transient scope under the user manager is a cgroup of its own, so the run is no longer collateral.
# The capability is PROBED, never assumed: a container, a non-systemd host or a shell with no user
# manager must still DISPATCH. Losing the scope is a warning; refusing to run would be the regression.
SYSTEMD_RUN=${WORK_SYSTEMD_RUN:-systemd-run}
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
  # rather than handing systemd a name it will reject. The pid keeps a re-dispatch of the same run
  # from colliding with one still live.
  scope_unit="work-$(printf '%s' "$runid" | tr -c '[:alnum:]_.\-' '_')-$$.scope"
fi

# The wrapper hosting the run: the override when given, else claude, whose steps then name the full
# model ids args.routing.kindModels carries.
host=${provider:-claude}

# A dead earlier dispatch of this run id leaves its verdict files behind, and every reader (watcher,
# work-hold, early-stop, farm-alive) takes a present loop.exit / result.json as THIS run's. Clear them
# before anything launches; result.json is rotated, not deleted, exactly as work-redispatch.sh does,
# so work-redispatch can still scope from it. Past the --print / DRYRUN exits above, so a preview
# never touches a run.
rm -f -- "$R/loop.exit" "$R/raw.json" "$R/checks.json" "$R/rows.json" "$R/lens.json"
if [ -e "$R/result.json" ]; then
  n=1
  while [ -e "$R/result-round$n.json" ]; do n=$((n+1)); done
  mv -- "$R/result.json" "$R/result-round$n.json"
fi

# One argument vector, so the two dispatch paths cannot drift apart.
# work-round.sh runs the whole round: the workflow's agents, the checks, the digest, the ONE lens row.
farm_cmd=(env WORK_FARM="$FARM" bash "${WORK_ROUND:-$SKILL/scripts/work-round.sh}"
  "$R/args.json" "$R/result.json" "$PWD" "$host")

if [ "$scope" = transient ]; then
  setsid nohup "$SYSTEMD_RUN" --user --scope --collect --quiet --unit "$scope_unit" \
    -- "${farm_cmd[@]}" > "$R/run.log" 2>&1 < /dev/null &
else
  [ -n "$scope_why" ] && echo "WARNING: dispatching without a transient scope ($scope_why) — the run
shares this terminal's cgroup and dies with it, or with an oomd kill against it." >&2
  setsid nohup "${farm_cmd[@]}" > "$R/run.log" 2>&1 < /dev/null &
fi

# Which path was taken, on stdout and unconditionally: a run that quietly lost its scope is exactly
# the run that later dies without a verdict, so the fact has to be in the dispatch output either way.
echo "scope: $scope${scope_unit:+ ($scope_unit)}${scope_why:+ — $scope_why}"

sleep 2
if bash "$SKILL/scripts/farm-alive.sh" "$R/result.json" > /dev/null; then
  echo "dispatched: $runid (provider: $host${provider:+, --provider override})"
else
  echo "WARNING: no live dispatch for $runid two seconds in — check $R/run.log" >&2
fi

# The count, resolved only now: --print and WORK_DISPATCH_DRYRUN both returned above, so neither
# path can be changed by it. An unstated --loops takes the plan's own maxRounds, and 6 when the plan
# states none.
if [ -z "$loops" ]; then
  loops=$(python3 - "$out" <<'PY'
import json, sys
try:
    v = json.load(open(sys.argv[1])).get("maxRounds")
except Exception:
    v = None
print(v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else 6)
PY
)
  case "$loops" in ''|*[!0-9]*) loops=6 ;; esac
fi

# Above zero the loop is LAUNCHED DETACHED rather than printed, because a foreground loop turns a
# caller's 600 s Bash-tool cap into a SIGKILL of the whole run; zero is the printed wait loop.
if [ "$loops" -gt 0 ]; then
  # An empty provider is passed as-is: work-loop.sh then redispatches without --provider, so every
  # round re-resolves the kind map.
  setsid nohup bash -c '
    bash "$1" --run-dir "$2" --plan "$3" --loops "$4" --provider "$5"
    echo $? > "$2/loop.exit"
  ' _ "$SKILL/scripts/work-loop.sh" "$R" "$plan" "$loops" "$provider" \
    > "$R/loop.log" 2>&1 < /dev/null &
  loop_pid=$!
  disown "$loop_pid" 2> /dev/null || disown 2> /dev/null || :
  echo "loop: detached (pid $loop_pid), log: $R/loop.log — exit code lands in $R/loop.exit"
  arm_hold
  print_cron_instruction
  exit 0
fi

cat <<EOF

Monitor it (persistent, no deadline) and call work-result.sh when it fires:

  while :; do
    [ -s "$R/result.json" ] && break
    bash $SKILL/scripts/farm-alive.sh "$R/result.json" > /dev/null \\
      || { echo "dispatch died with no verdict — see $R/run.log" >&2; exit 1; }
    sleep 30
  done
  bash $SKILL/scripts/work-result.sh "$R/result.json"
EOF

arm_hold
print_cron_instruction
