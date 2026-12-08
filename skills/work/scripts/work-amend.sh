#!/usr/bin/env bash
# Classify a plan's blocking defects into MECHANICALLY fixable and SCOPE decisions.
#
#   work-amend.sh --plan <plan.md> --args <args.json> [--apply]
#
# Exactly three plan-lint rules are auto-amendable, because only those three have a computed fix
# that invents nothing:
#
#   work-accretion            collapse the work cell to its LATEST round marker, by REPLACEMENT
#   redcommand-relative-path  rewrite the repo-relative gate path against projectDir
#   data-outputs-undeclared   when carrying autoDeclare (writable output, passes once declared, no
#                             task-owned gap), update Data Outputs cells, add a note under the
#                             table, and append to block.amendments so the spec hash moves
#
# Every other blocking rule (including data-outputs-undeclared without autoDeclare) ESCALATES.
# Fixing one means authoring a criterion or widening a permission, and both are choosing SCOPE — an
# amender that guessed there would launder a broken brief past the gate.
#
# Exit: 0 an AUTO set exists (and was applied under --apply), 7 something escalates (under --apply
# the plan is left byte-identical), 1 no blocking findings, 2 bad arguments or an unreadable plan.
#
# Env: WORK_PLAN_LINT overrides the linter path.
set -uo pipefail


SKILL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
LINT="${WORK_PLAN_LINT:-$SKILL_DIR/scripts/plan-lint.ts}"

die() { printf 'work-amend: %s\n' "$1" >&2; exit 2; }

PLAN=""; ARGS=""; APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --plan)  [ $# -ge 2 ] || die "--plan needs a value";  PLAN=$2; shift 2 ;;
    --args)  [ $# -ge 2 ] || die "--args needs a value";  ARGS=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$PLAN" ] || die "--plan is required"
[ -n "$ARGS" ] || die "--args is required"
[ -f "$PLAN" ] || die "plan not found: $PLAN"
[ -f "$ARGS" ] || die "args not found: $ARGS"
[ -f "$LINT" ] || die "plan-lint not found: $LINT"

# plan-lint exits 1 whenever it has findings, which is the normal case here — read its JSON, not
# its status. An empty capture is the real failure (parse refusal, exit 2).
LINT_JSON=$(bun "$LINT" "$ARGS" --json 2>/dev/null)
LINT_RC=$?
[ -n "$LINT_JSON" ] || die "plan-lint produced no JSON for $ARGS (exit $LINT_RC)"

WORK_AMEND_PLAN="$PLAN" WORK_AMEND_ARGS="$ARGS" WORK_AMEND_APPLY="$APPLY" \
python3 - "$LINT_JSON" <<'PY'
import datetime, difflib, json, os, re, sys

TASK_AUTO_RULES = ("work-accretion", "redcommand-relative-path")
BLOCKING = ("critical", "major")

plan_path = os.environ["WORK_AMEND_PLAN"]
args_path = os.environ["WORK_AMEND_ARGS"]
apply = os.environ["WORK_AMEND_APPLY"] == "1"

try:
    findings = json.loads(sys.argv[1]).get("findings", [])
except Exception as e:
    sys.stderr.write("work-amend: plan-lint JSON is unreadable: %s\n" % e)
    sys.exit(2)

def is_auto(f):
    rule = f.get("rule")
    if rule in TASK_AUTO_RULES:
        return True
    if rule == "data-outputs-undeclared":
        ad = f.get("autoDeclare")
        return (
            isinstance(ad, dict)
            and isinstance(ad.get("path"), str) and bool(ad["path"].strip())
            and isinstance(ad.get("keyColumns"), str)
            and isinstance(ad.get("requiredWindow"), str)
        )
    return False

# An auto-amendable rule is selected by RULE (and for R23, its autoDeclare payload), not by
# severity: plan-lint rates redcommand-relative-path minor, and a severity filter applied first
# swallowed it before the AUTO set was ever consulted. Escalation is still severity-gated — only a
# blocking finding a rule cannot fix is a human's decision.
auto = [f for f in findings if is_auto(f)]
escalate = [f for f in findings
            if f.get("severity") in BLOCKING and not is_auto(f)]
blocking = auto + escalate

def report(label, items):
    for f in items:
        print("%-8s %s  [%s]" % (label, f.get("rule", "?"), f.get("where", "?")))
        print("         %s" % f.get("message", ""))

report("AUTO", auto)
report("ESCALATE", escalate)
print("\n%d blocking finding(s): %d AUTO, %d ESCALATE" % (len(blocking), len(auto), len(escalate)))

if not blocking:
    print("nothing to amend")
    sys.exit(1)

# Escalation wins over an applicable AUTO set: a plan carrying a scope decision is not amended at
# all, so no auto-edit can ride alongside a defect a human still has to settle.
if escalate:
    print("escalating: a fix for the above means authoring a criterion or widening a permission")
    sys.exit(7)

if not apply:
    sys.exit(0)

# ---------------------------------------------------------------- apply

BLOCK = re.compile(r"(<!--\s*work:dispatch\s*)([\s\S]*?)(-->)")
# plan-lint's own marker regex, so the collapse is judged by the rule that raised the finding.
ROUND_MARKER = re.compile(r"\bROUND \d+\b|\bRound \d+\s*[—–-]")
# plan-lint's own relative-path probe (R4).
REL_PATH = re.compile(r"(?:^|\s)((?!/)[\w.-]+/[\w./-]+)")
WHERE_TASK = re.compile(r"task\s+(\S+)")

before = open(plan_path, encoding="utf-8").read()
m = BLOCK.search(before)
if not m:
    sys.stderr.write("work-amend: %s carries no work:dispatch block\n" % plan_path)
    sys.exit(2)
try:
    block = json.loads(m.group(2))
except Exception as e:
    sys.stderr.write("work-amend: dispatch block is not JSON: %s\n" % e)
    sys.exit(2)

try:
    project_dir = json.load(open(args_path, encoding="utf-8")).get("projectDir", "")
except Exception as e:
    sys.stderr.write("work-amend: cannot read %s: %s\n" % (args_path, e))
    sys.exit(2)

tasks = block.get("args", {}).get("tasks", [])
by_id = {t.get("id"): t for t in tasks}

def collapse_work(task):
    """A round amendment REPLACES the cell: keep the LATEST marker and drop what it superseded."""
    work = task.get("work", "")
    marks = list(ROUND_MARKER.finditer(work))
    if len(marks) < 2:
        return False
    task["work"] = work[marks[-1].start():].strip()
    return True

def absolutise_gate(task):
    rc = task.get("redCommand", "")
    hit = REL_PATH.search(rc)
    if not rc or not hit or not project_dir:
        return False
    task["redCommand"] = rc[:hit.start(1)] + os.path.join(project_dir, hit.group(1)) + rc[hit.end(1):]
    return True

FIXES = {"work-accretion": collapse_work, "redcommand-relative-path": absolutise_gate}

task_auto = [f for f in auto if f.get("rule") in TASK_AUTO_RULES]
r23_auto = [f for f in auto if f.get("rule") == "data-outputs-undeclared"]

changed = 0
for f in task_auto:
    w = WHERE_TASK.search(f.get("where", "") or "")
    task = by_id.get(w.group(1)) if w else None
    if task is None:
        sys.stderr.write("work-amend: finding %s names no task in the dispatch block: %s\n"
                         % (f.get("rule"), f.get("where")))
        sys.exit(2)
    if FIXES[f["rule"]](task):
        changed += 1

def split_table_row(line):
    stripped = line.rstrip("\r\n").strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|") and not stripped.endswith("\\|"):
        stripped = stripped[:-1]
    return [c.strip() for c in re.split(r"(?<!\\)\|", stripped)]

declared = []
text = before
if r23_auto:
    r23_by_path = {}
    r23_order = []
    for f in r23_auto:
        ad = f["autoDeclare"]
        p_key = ad["path"].strip().strip("`")
        if p_key in r23_by_path:
            prev = r23_by_path[p_key]
            if prev["keyColumns"] != ad["keyColumns"] or prev["requiredWindow"] != ad["requiredWindow"]:
                sys.stderr.write("work-amend: conflicting autoDeclare values for %s\n" % p_key)
                sys.exit(2)
        else:
            r23_by_path[p_key] = {
                "path": ad["path"],
                "keyColumns": ad["keyColumns"],
                "requiredWindow": ad["requiredWindow"],
            }
            r23_order.append(p_key)

    lines = before.splitlines(keepends=True)
    section_idx = None
    for i, line in enumerate(lines):
        if re.match(r"^\s*##\s+Data Outputs\s*$", line.rstrip("\r\n")):
            section_idx = i
            break
    if section_idx is None:
        sys.stderr.write("work-amend: %s has no ## Data Outputs section\n" % plan_path)
        sys.exit(2)

    table_indices = []
    for i in range(section_idx + 1, len(lines)):
        raw_line = lines[i].rstrip("\r\n")
        if re.match(r"^\s*#{1,6}\s", raw_line):
            break
        if raw_line.strip().startswith("|"):
            table_indices.append(i)
        elif table_indices:
            break

    if len(table_indices) < 2:
        sys.stderr.write("work-amend: ## Data Outputs in %s contains no markdown table\n" % plan_path)
        sys.exit(2)

    headers = [h.lower() for h in split_table_row(lines[table_indices[0]])]
    col_idx = {}
    for col_name in ("path", "key columns", "required window"):
        matches_h = [idx for idx, h in enumerate(headers) if h == col_name]
        if len(matches_h) != 1:
            sys.stderr.write("work-amend: ## Data Outputs table missing required column '%s' in %s\n"
                             % (col_name, plan_path))
            sys.exit(2)
        col_idx[col_name] = matches_h[0]

    path_col = col_idx["path"]
    kc_col = col_idx["key columns"]
    rw_col = col_idx["required window"]
    need_cols = max(path_col, kc_col, rw_col) + 1

    data_rows = table_indices[2:]
    for p_key in r23_order:
        spec = r23_by_path[p_key]
        row_matches = []
        for ri in data_rows:
            cells = split_table_row(lines[ri])
            if len(cells) >= need_cols and cells[path_col].strip().strip("`") == p_key:
                row_matches.append((ri, cells))
        if len(row_matches) != 1:
            sys.stderr.write("work-amend: Data Outputs row for %s not found exactly once (found %d) in %s\n"
                             % (p_key, len(row_matches), plan_path))
            sys.exit(2)
        ri, cells = row_matches[0]
        old_kc = cells[kc_col]
        old_rw = cells[rw_col]
        cells[kc_col] = spec["keyColumns"]
        cells[rw_col] = spec["requiredWindow"]
        orig_line = lines[ri]
        indent = re.match(r"^(\s*)", orig_line).group(1)
        eol = "\r\n" if orig_line.endswith("\r\n") else ("\n" if orig_line.endswith("\n") else "\n")
        lines[ri] = "%s| %s |%s" % (indent, " | ".join(cells), eol)
        declared.append({
            "path": spec["path"],
            "keyColumns": spec["keyColumns"],
            "requiredWindow": spec["requiredWindow"],
            "was": {"keyColumns": old_kc, "requiredWindow": old_rw},
        })

    today = datetime.date.today().isoformat()
    path_list = ", ".join(d["path"] for d in declared)
    note = (
        "Amended by work-amend (%s): auto-declared Key Columns/Required Window for %s; "
        "the computed declaration cures every ds-dq check it raised. "
        "Recorded in the dispatch block's amendments." % (today, path_list)
    )

    last_idx = table_indices[-1]
    eol = "\r\n" if lines[last_idx].endswith("\r\n") else "\n"
    if not lines[last_idx].endswith(("\n", "\r\n")):
        lines[last_idx] += eol
    insert_lines = [eol, note + eol]
    if last_idx + 1 < len(lines) and lines[last_idx + 1].strip() != "":
        insert_lines.append(eol)
    lines[last_idx + 1:last_idx + 1] = insert_lines

    if "amendments" not in block:
        block["amendments"] = []
    elif not isinstance(block["amendments"], list):
        sys.stderr.write("work-amend: dispatch block 'amendments' must be a list in %s\n" % plan_path)
        sys.exit(2)
    block["amendments"].append({
        "rule": "data-outputs-undeclared",
        "date": today,
        "declared": declared,
    })

    text = "".join(lines)
    changed += len(r23_auto)

# Re-locate the dispatch block in `text` (table edits above may have shifted offsets) and splice the
# re-serialised block back in place.
m2 = BLOCK.search(text)
if not m2:
    sys.stderr.write("work-amend: %s lost its work:dispatch block\n" % plan_path)
    sys.exit(2)
after = text[:m2.start(2)] + json.dumps(block, indent=2, ensure_ascii=False) + "\n" + text[m2.end(2):]
if after != before:
    with open(plan_path, "w", encoding="utf-8") as fh:
        fh.write(after)

for d in declared:
    print('AUTO-DECLARED %s: Key Columns "%s" -> "%s"; Required Window "%s" -> "%s"' % (
        d["path"], d["was"]["keyColumns"], d["keyColumns"],
        d["was"]["requiredWindow"], d["requiredWindow"]))
print("\namended %d finding(s) in %s" % (changed, plan_path))
sys.stdout.writelines(difflib.unified_diff(
    before.splitlines(keepends=True), after.splitlines(keepends=True),
    fromfile="%s (before)" % plan_path, tofile="%s (after)" % plan_path))
sys.exit(0)
PY
