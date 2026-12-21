#!/usr/bin/env bash
# work-checks.sh — run every command a work round's gate reads, in parallel, after the agents return.
#
#   work-checks.sh ARGS RAW OUT
#
# ARGS  the staged args (projectDir, tasks, redSuiteHashes from work-dispatch.sh)
# RAW   the AGENTS stage's output (farm.sh --workflow --out), whose checkPlan names the commands
# OUT   {red:[{id,command,exitCode,output}], acceptance:[…], mechanical:[{name,cmd,exitCode,output}],
#        rules:[{name,cmd,exitCode,stdout,output}], suite:{checked, changed:[{path,before,after,owner}]},
#        scored:{"<key>::<item>": fingerprint|null} (only with object-form scoredChecks items),
#        specHash:{expected, actual, match}}
#
# A command that cannot run — timeout, cannot spawn, exit 126/127 — records exitCode -1, which the
# gate reads as unproven, never as a pass. Output keeps the LAST 60 lines: the evidence is at the end.
# `legs` ([{name, exit, examined, unit, text}], first 64 legs, `legsOmitted` counts the rest, text clipped
# to 240 chars) is read from the FULL output by leg_counts.leg_records, so the head's verdicts survive the tail.
# A mechanical entry's `planCited` holds, from the FULL output, every `<path>:<line>: …` line citing args.planPath or the cmd's
# `--plan` (same realpath; first 20, deduplicated, 400 chars), and any cut from the tail is re-appended under PLAN-CITED FINDINGS.
# A rule check's stdout is its last non-empty stdout line when that parses as a JSON object; else the
# verdict line rule-check.ts copied to $RULE_CHECK_OUT (a `workflow-check <wf> --rules-only` ruleChecks);
# else, for a runner that exited 0 saying `nothing in scope`, an empty verdict set carrying that scope;
# else -1. Its stderr tail (and the runner's report) goes to output.
# A red-suite file whose sha256 differs from the dispatcher's is a change owned by the task whose
# writablePaths reach it, else by 'plan'. WORK_CHECK_TIMEOUT (seconds, default 1800) bounds each command.
# specHash re-runs work-dispatch.sh --spec-hash on args.planPath after every leg and compares it with
# args.specHash; `actual` is null when no hash could be computed, and that is a mismatch, never a pass.
# A rules command running rule-check.ts (directly or through workflow-check) AND naming --project-dir gets `--since args.runBaseline`
# appended: the tree work-dispatch.sh snapshotted, so only lines THIS run changed are scored, not the tree's WIP.
# Mechanical and rule commands see WORK_RUN_BASELINE, and WORK_ROUND_BASELINE / WORK_PRIOR_ROUND_END from args.roundBaseline /
# args.priorRoundEnd when set. OUT's `roundEndTree` is a tree-snapshot.sh of projectDir after every leg (absent under readOnly).
# Every command sees WORK_READ_ONLY=1 under args.readOnly, else 0: a gate whose scope differs between a
# diagnose run (nothing edited, so judge the whole file) and a repair run (judge what it added) reads it.
# NON-VACUITY: a red, acceptance or mechanical command's FULL output (before the tail) goes through
# leg_counts.audit. A leg that printed no `<leg>: N <unit> examined` line, or a bare zero, turns an exit
# 0 or 1 into 2 (COULD-NOT-CHECK) and is named in the output's last lines and the summary.
set -euo pipefail

[[ $# -eq 3 ]] || { echo "usage: work-checks.sh ARGS RAW OUT" >&2; exit 2; }

python3 - "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" "$1" "$2" "$3" <<'PY'
import hashlib, json, os, re, shlex, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache

sys.path.insert(0, sys.argv[1])
from leg_counts import audit, leg_records
from scored_fingerprint import fingerprints

args_path, raw_path, out_path = sys.argv[2:5]
args = json.load(open(args_path))
raw = json.load(open(raw_path))
if not isinstance(raw, dict) or raw.get('stage') != 'agents' or not isinstance(raw.get('checkPlan'), dict):
    sys.exit(f'work-checks: {raw_path} is not an agents-stage result with a checkPlan')
plan = raw['checkPlan']
cwd = args.get('projectDir') or os.getcwd()
timeout = int(os.environ.get('WORK_CHECK_TIMEOUT', '1800'))
env = {**os.environ, 'WORK_READ_ONLY': '1' if args.get('readOnly') is True else '0'}
TAIL = 60
VACUOUS = {}   # cmd -> the audit's failures, for the summary line
LEGS = {}      # cmd -> (leg records, omitted) read from the FULL output
PLAN_CITED = {}  # mechanical cmd -> the plan-citing finding lines read from the FULL output
FINDING = re.compile(r'(.+?):\d+: ')

def tail(s):
    return '\n'.join(s.splitlines()[-TAIL:])

@lru_cache(maxsize=None)  # a suite's tracebacks repeat the same `file:line:` paths
def real(p):
    try:
        return os.path.realpath(p if os.path.isabs(p) else os.path.join(cwd, p))
    except (OSError, ValueError):  # a NUL in captured output is no path, and must not crash the round
        return None

def plan_paths(cmd):
    # Shell operators split off (`--plan p; next` names p); an unsplittable cmd adds nothing to args.planPath.
    paths = [args.get('planPath')]
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=True)
        lex.whitespace_split, lex.commenters = True, ''
        toks = list(lex)
    except ValueError:
        toks = []
    paths += [toks[i + 1] for i, t in enumerate(toks[:-1]) if t == '--plan']
    paths += [t[len('--plan='):] for t in toks if t.startswith('--plan=')]
    return {real(p) for p in paths if isinstance(p, str) and p} - {None}

def plan_cited(cmd, full, stored):
    # The plan's own finding prints first (the gate leg runs before the suite), so the tail can drop it, and a
    # lens that never sees it routes a plan defect to a task that cannot reach the plan.
    plans, cited, hidden = plan_paths(cmd), [], []
    shown = set(stored.splitlines())
    for line in full.splitlines():
        m = FINDING.match(line)
        if not m or real(m.group(1)) not in plans or line[:400] in cited:
            continue
        cited.append(line[:400])
        if line not in shown:
            hidden.append(line[:400])
        if len(cited) == 20:
            break
    if cited:
        PLAN_CITED[cmd] = cited
    return stored + ('\nPLAN-CITED FINDINGS (above the tail):\n' + '\n'.join(hidden) if hidden else '')

def run(cmd, extra_env=None, mechanical=False):
    try:
        p = subprocess.run(['bash', '-c', cmd], cwd=cwd, env={**env, **(extra_env or {})}, capture_output=True, text=True,
                           errors='replace', timeout=timeout)
    except subprocess.TimeoutExpired:
        return -1, f'could not run: timed out after {timeout}s: {cmd}'
    except OSError as e:
        return -1, f'could not run: {e}: {cmd}'
    full = (p.stdout or '') + (p.stderr or '')
    if p.returncode in (126, 127):
        return -1, f'could not run (exit {p.returncode}): {cmd}\n{tail(full)}'
    LEGS[cmd] = leg_records(full)
    code, vacuous = p.returncode, audit(full)
    if vacuous:
        full += ''.join(f'\nCOULD-NOT-CHECK: {v}' for v in vacuous)
        VACUOUS[cmd] = vacuous
        code = max(code, 2)
    return code, plan_cited(cmd, full, tail(full)) if mechanical else tail(full)

def json_object(line):
    try:
        return isinstance(json.loads(line), dict)
    except ValueError:
        return False

def since_cmd(cmd):
    # args.runBaseline (the tree work-dispatch.sh snapshotted) scopes a rule runner to what THIS run changed.
    # Appended here so plan authors never write it; a cmd that already names --since, is no rule runner, or names no
    # --project-dir is as written (--since scopes a project dir: rule-check.ts exits 1 and workflow-check 2 without one).
    base = args.get('runBaseline')
    if base and re.fullmatch(r'[0-9a-f]{40,64}', str(base)) and '--since' not in cmd and '--project-dir' in cmd and ('rule-check.ts' in cmd or 'workflow-check' in cmd):
        return f'{cmd} --since {base}'
    return cmd

def baseline_env():
    # The run's baseline tree for any rule command, wrapper or not; rule-check.ts reads it when --since is absent.
    # The round's pair (work-redispatch.sh stamps it) lets scope-check.sh exempt an edit made between rounds.
    keys = {'WORK_RUN_BASELINE': 'runBaseline', 'WORK_ROUND_BASELINE': 'roundBaseline', 'WORK_PRIOR_ROUND_END': 'priorRoundEnd'}
    env = {var: str(args[k]) for var, k in keys.items() if args.get(k) and re.fullmatch(r'[0-9a-f]{40,64}', str(args[k]))}
    # A round isolated in the run tree (run-tree.py): scope-check.sh judges its paths against the plan's own projectDir.
    if isinstance(args.get('isolatedFrom'), str) and args['isolatedFrom']:
        env['WORK_ISOLATED_FROM'] = args['isolatedFrom']
    return env

def run_rules(cmd):
    cmd = since_cmd(cmd)
    # RULE_CHECK_OUT: rule-check.ts copies its verdict line there. A ruleChecks of
    # `workflow-check <wf> --rules-only` prints the runner's leg report, not that line, so the verdicts
    # are read from the copy; a runner that scored nothing (no rule, or nothing in scope) exits 0 and
    # writes none, which is an explicit empty scope carried in `scope`, never a silent pass.
    fd, side = tempfile.mkstemp(prefix='work-rules-', suffix='.json')
    os.close(fd)
    try:
        try:
            p = subprocess.run(['bash', '-c', cmd], cwd=cwd, env={**env, 'RULE_CHECK_OUT': side, **baseline_env()}, capture_output=True,
                               text=True, errors='replace', timeout=timeout)
        except subprocess.TimeoutExpired:
            return -1, '', f'could not run: timed out after {timeout}s: {cmd}'
        except OSError as e:
            return -1, '', f'could not run: {e}: {cmd}'
        with open(side, errors='replace') as fh:
            copied = fh.read().strip()
    finally:
        os.unlink(side)
    err = tail(p.stderr or '')
    if p.returncode in (126, 127):
        return -1, tail(p.stdout or ''), f'could not run (exit {p.returncode}): {cmd}\n{err}'
    lines = [l for l in (p.stdout or '').splitlines() if l.strip()]
    line = lines[-1].strip() if lines else ''
    if json_object(line):
        return p.returncode, line, err
    report = tail(p.stdout or '')
    if json_object(copied):
        return p.returncode, copied, (report + '\n' + err).strip()
    head = lines[0].strip() if lines else ''
    if p.returncode == 0 and 'nothing in scope' in head:
        return 0, json.dumps({'verdicts': [], 'unavailable': [], 'scope': head}), (report + '\n' + err).strip()
    return -1, report, f'no JSON object on stdout and no verdicts at RULE_CHECK_OUT (exit {p.returncode}): {cmd}\n{err}'

jobs = [('red', r['id'], r['command']) for r in plan.get('red') or []] \
     + [('acceptance', r['id'], r['command']) for r in plan.get('acceptance') or []] \
     + [('mechanical', r['name'], r['cmd']) for r in plan.get('mechanical') or []] \
     + [('rules', r['name'], r['cmd']) for r in plan.get('rules') or []]
with ThreadPoolExecutor(max_workers=max(1, min(8, len(jobs)))) as ex:
    # mechanical cmds (a check.sh running authoring-lint) get the baseline too; red/acceptance run unscoped
    results = list(ex.map(lambda j: run_rules(j[2]) if j[0] == 'rules'
                          else run(j[2], baseline_env(), True) if j[0] == 'mechanical' else run(j[2]), jobs))

out = {'red': [], 'acceptance': [], 'mechanical': [], 'rules': []}
# The tree as this round leaves it, after every leg; the next round's priorRoundEnd. Not under readOnly, whose
# projectDir's .git a snapshot would write; absent when projectDir is no git tree.
if args.get('readOnly') is not True:
    snap = subprocess.run(['bash', os.path.join(sys.argv[1], 'tree-snapshot.sh'), cwd], capture_output=True, text=True, check=False)
    if re.fullmatch(r'[0-9a-f]{40,64}', snap.stdout.strip()):
        out['roundEndTree'] = snap.stdout.strip()
for (kind, key, cmd), res in zip(jobs, results):
    if kind == 'rules':
        code, stdout, text = res
        out[kind].append({'name': key, 'cmd': cmd, 'exitCode': code, 'stdout': stdout, 'output': text})
        continue
    code, text = res
    entry = {'name': key, 'cmd': cmd} if kind == 'mechanical' else {'id': key, 'command': cmd}
    entry.update(exitCode=code, output=text)
    if LEGS.get(cmd) and LEGS[cmd][0]:
        entry['legs'] = LEGS[cmd][0]
        if LEGS[cmd][1]:
            entry['legsOmitted'] = LEGS[cmd][1]
    if kind == 'mechanical' and PLAN_CITED.get(cmd):
        entry['planCited'] = PLAN_CITED[cmd]
    out[kind].append(entry)

# Ownership mirrors work-stage.mjs `covers`: a glob, or the path itself, or a directory prefix.
norm = lambda p: re.sub(r'/+$', '', re.sub(r'^\./', '', str(p or '')))
def glob_re(g):
    parts = [ '[^/]*'.join(re.escape(x) for x in seg.split('*')) for seg in norm(g).split('**') ]
    return re.compile('^' + '.*'.join(parts) + '(/.*)?$')
def covers(paths, f):
    f = norm(f)
    return any(glob_re(w).match(f) if '*' in w else (f == norm(w) or f.startswith(norm(w) + '/')) for w in paths or [])
def owner(f):
    rel = os.path.relpath(f, cwd) if os.path.isabs(f) else f
    for t in args.get('tasks') or []:
        if covers(t.get('writablePaths'), rel):
            return t['id']
    return 'plan'
def sha(f):
    p = f if os.path.isabs(f) else os.path.join(cwd, f)
    try:
        with open(p, 'rb') as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except OSError:
        return None

hashes = args.get('redSuiteHashes') or {}
changed = []
for path, before in sorted(hashes.items()):
    after = sha(path)
    if after != before:
        changed.append({'path': path, 'before': before, 'after': after, 'owner': owner(path)})
out['suite'] = {'checked': len(hashes), 'changed': changed}
# The plan's spec hash, re-computed after the agents and every leg ran: a spec block edited during the round
# fails the round in the gate, which no agent has to be told to check.
def spec_hash(plan):
    if not isinstance(plan, str) or not plan:
        return None
    try:
        p = subprocess.run(['bash', os.path.join(sys.argv[1], 'work-dispatch.sh'), '--spec-hash',
                            plan if os.path.isabs(plan) else os.path.join(cwd, plan)],
                           cwd=cwd, capture_output=True, text=True, errors='replace', timeout=120)
    except (subprocess.TimeoutExpired, OSError):
        return None
    h = p.stdout.strip()
    return h if p.returncode == 0 and re.fullmatch(r'[0-9a-f]{64}', h) else None
want, got = args.get('specHash'), spec_hash(args.get('planPath'))
out['specHash'] = {'expected': want, 'actual': got, 'match': got is not None and got == want}
# Scored carry-forward: the inputs' fingerprints AFTER the agents ran. A fresh score is stamped with
# these (they are what the agent read); a carried one whose value moved is no longer a measurement.
scored_fp = fingerprints(args)
if scored_fp:
    out['scored'] = scored_fp

with open(out_path, 'w') as fh:
    json.dump(out, fh, indent=2)
    fh.write('\n')
bad = [f"{k}:{r.get('id') or r.get('name')}={r['exitCode']}" for k in ('red', 'acceptance', 'mechanical', 'rules') for r in out[k] if r['exitCode'] != 0]
vac = [f"{k}:{key} {v.split(' — ')[0]}" for k, key, cmd in jobs for v in VACUOUS.get(cmd, [])]
print(f"work-checks: {len(jobs)} command(s), {len(bad)} non-zero{(' (' + ', '.join(bad) + ')') if bad else ''}; "
      f"red suite {len(hashes)} file(s), {len(changed)} changed; spec hash {'match' if out['specHash']['match'] else 'MISMATCH'} -> {out_path}"
      + (f"\nwork-checks: COULD-NOT-CHECK {'; '.join(vac)}" if vac else ''))
PY
