#!/usr/bin/env bash
# Human review gate for the work skill: launch tuicr BLOCKING (via the tuicr skill's launcher,
# a dotfiles asset), then read the persisted session and emit ONE JSON verdict on stdout:
#
#   {"verdict":"approved",   "reviewed_count":N, ...}   files marked reviewed, zero new comments
#   {"verdict":"findings",   "comments":[...], ...}     new human-authored annotations to address
#   {"verdict":"rejected",   "comments":[...], ...}     a new comment contains \bREJECT\b, or the
#                                                       PR review decision is CHANGES_REQUESTED
#   {"verdict":"unreviewed", ...}                       opened-and-quit: zero comments AND zero
#                                                       files marked reviewed — NOT approval
#
# usage: human-review-gate.sh <tuicr args...>     e.g.  -w | -r <range> | pr <N>   (+ --no-update-check)
#        human-review-gate.sh --surface <claude-docs|google-docs|m365> --marks <doc-marks.json>
#                             [--reviewer NAME]...
#
# Comments are read from files.*.line_comments + files.*.file_comments + top-level review_comments,
# filtered to author=="user" and created_at > launch time. `tuicr review comments` output is NOT
# used — it lacks the author field, so it can't separate human notes from Claude's replies.
#
# --surface (a review held on a document surface): tuicr is never launched. Only the reviewer's own
# marks can decide: a mark votes when it has `authorMe: true` or its `author` is a --reviewer NAME
# (repeatable). The comments are every unresolved mark of the doc-marks JSON plus every voting mark,
# resolved or not, whose text carries the APPROVE/REJECT vocabulary — resolving a thread closes a
# note, it does not withdraw a verdict. Anyone else's APPROVE/REJECT is an ordinary comment.
# reviewed_count is 0 (a document has no per-file reviewed flag). Output adds "surface";
# session_file is the marks path. A missing or unparseable marks file exits 2. `--surface local`
# is the tuicr path.
set -euo pipefail

SURFACE="" MARKS="" MARKS_SET="" REVIEWERS=()
if [[ " $* " == *" --surface"* ]]; then
  rest=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --surface) [ $# -ge 2 ] || { echo "error: --surface needs a value" >&2; exit 2; }; SURFACE=$2; shift 2 ;;
      --surface=*) SURFACE=${1#--surface=}; shift ;;
      --marks) [ $# -ge 2 ] || { echo "error: --marks needs a path" >&2; exit 2; }; MARKS=$2; MARKS_SET=1; shift 2 ;;
      --marks=*) MARKS=${1#--marks=}; MARKS_SET=1; shift ;;
      # An empty name would let every authorless mark vote.
      --reviewer) [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: --reviewer needs a name" >&2; exit 2; }; REVIEWERS+=("$2"); shift 2 ;;
      --reviewer=*) [ -n "${1#--reviewer=}" ] || { echo "error: --reviewer needs a name" >&2; exit 2; }; REVIEWERS+=("${1#--reviewer=}"); shift ;;
      *) rest+=("$1"); shift ;;
    esac
  done
  set -- ${rest[@]+"${rest[@]}"}
fi

case "$SURFACE" in
  ""|local)
    [ ${#REVIEWERS[@]} -eq 0 ] || { echo "error: --reviewer applies only to a document --surface" >&2; exit 2; } ;;
  claude-docs|google-docs|m365)
    [ -n "$MARKS_SET" ] || { echo "error: --surface $SURFACE needs --marks <doc-marks.json>" >&2; exit 2; }
    [ $# -eq 0 ] || { echo "error: --surface $SURFACE takes no tuicr arguments (got: $*)" >&2; exit 2; }
    WORK_SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
    SURFACE="$SURFACE" MARKS="$MARKS" WORK_SCRIPTS="$WORK_SCRIPTS" \
      exec python3 - ${REVIEWERS[@]+"${REVIEWERS[@]}"} <<'PY'
import json, os, sys
from importlib.machinery import SourceFileLoader

surface, marks_path = os.environ["SURFACE"], os.environ["MARKS"]
reviewers = set(sys.argv[1:])
try:
    with open(marks_path) as f:
        doc = json.load(f)
except (OSError, ValueError) as e:
    print(f"error: cannot read doc-marks JSON {marks_path}: {e}", file=sys.stderr)
    sys.exit(2)
marks = doc.get("marks") if isinstance(doc, dict) else None
if not isinstance(marks, list) or not all(isinstance(m, dict) for m in marks):
    print(f"error: {marks_path} is not doc-marks JSON (no `marks` list of objects)", file=sys.stderr)
    sys.exit(2)

_scripts = os.environ["WORK_SCRIPTS"]
_rv = SourceFileLoader("review_verdict", os.path.join(_scripts, "review-verdict.py")).load_module()

def vocab(text):
    return bool(_rv.REJECT_RE.search(text) or _rv.APPROVE_RE.search(text))

def owned(m):
    author = m.get("author")
    return m.get("authorMe") is True or (isinstance(author, str) and author in reviewers)

comments, ballots = [], []
for m in marks:
    text = m.get("text") or ""
    votes = vocab(text) and owned(m)
    if m.get("resolved") and not votes:
        continue
    where = m.get("where") if isinstance(m.get("where"), dict) else {}
    c = {
        "path": where.get("heading"),
        "line": where.get("page"),
        "content": text,
        "type": m.get("kind") or "comment",
        "created_at": m.get("created") or "",
        "id": m.get("id"),
        "quoted": m.get("quoted"),
        "resolved": m.get("resolved"),
    }
    comments.append(c)
    # The verdict rule reads every body for the vocabulary, so anyone else's comment reaches it
    # with no text: it still counts as a finding, never as an APPROVE or REJECT.
    ballots.append(c if votes else {**c, "content": ""})

verdict = _rv.verdict(ballots, 0)

print(json.dumps({
    "verdict": verdict,
    "surface": surface,
    "slug": doc.get("file") or "",
    "session_file": marks_path,
    "reviewed_count": 0,
    "comments": comments,
}, indent=1))
PY
    ;;
  *) echo "error: --surface must be local, claude-docs, google-docs or m365 (got: $SURFACE)" >&2; exit 2 ;;
esac

SKILLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LAUNCHER="$SKILLS_DIR/tuicr/scripts/launch-tuicr.sh"
RESOLVER="$SKILLS_DIR/tuicr/scripts/resolve-session.sh"
SESSIONS_DIR="$HOME/.local/share/tuicr/reviews/sessions"
[ -x "$LAUNCHER" ] || { echo "error: tuicr launcher not found at $LAUNCHER" >&2; exit 1; }

BEFORE=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# Blocking: returns when the user quits the TUI. Launcher prints TUICR_RC=<n>; pass it through
# to stderr so the verdict JSON stays alone on stdout.
"$LAUNCHER" "$@" >&2

# Newest session for this repo (resolver matches by cwd; falls back to newest mtime file).
SLUG=$("$RESOLVER" 2>/dev/null || true)

WORK_SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BEFORE="$BEFORE" SLUG="$SLUG" SESSIONS_DIR="$SESSIONS_DIR" WORK_SCRIPTS="$WORK_SCRIPTS" python3 - "$@" <<'PY'
import glob, json, os, re, subprocess, sys

before = os.environ["BEFORE"]
slug = os.environ.get("SLUG", "")
sessions_dir = os.environ["SESSIONS_DIR"]

def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None

# Locate the session file: slug filenames are opaque hex, so pick the session with the newest
# updated_at (we just closed the TUI, so ours is the most recently written).
candidates = [(p, load(p)) for p in glob.glob(os.path.join(sessions_dir, "*.json"))]
candidates = [(p, d) for p, d in candidates if d]
if not candidates:
    print(json.dumps({"verdict": "unreviewed", "error": "no tuicr session files found", "slug": slug}))
    sys.exit(0)
path, sess = max(candidates, key=lambda pd: pd[1].get("updated_at", ""))

comments = []
def collect(items, fpath):
    for c in items or []:
        if c.get("author") != "user":
            continue
        if c.get("created_at", "") <= before:
            continue
        comments.append({
            "path": fpath,
            "line": c.get("_line"),
            "content": c.get("content", ""),
            "type": c.get("comment_type", "note"),
            "created_at": c.get("created_at", ""),
        })

collect(sess.get("review_comments"), None)  # review-level notes
for fpath, f in (sess.get("files") or {}).items():
    collect(f.get("file_comments"), fpath)
    for line, items in (f.get("line_comments") or {}).items():
        for c in items or []:
            c["_line"] = line
        collect(items, fpath)

reviewed_count = sum(1 for f in (sess.get("files") or {}).values() if f.get("reviewed"))

_scripts = os.environ["WORK_SCRIPTS"]
sys.path.insert(0, _scripts)
from importlib.machinery import SourceFileLoader
_rv = SourceFileLoader("review_verdict", os.path.join(_scripts, "review-verdict.py")).load_module()
rejected = bool(_rv.REJECT_RE.search(" ".join(c["content"] for c in comments)))

# PR path: request-changes on the forge is also a rejection.
pr = sess.get("pr_session_key") or {}
if not rejected and pr.get("number"):
    try:
        out = subprocess.run(
            ["gh", "pr", "view", str(pr["number"]), "--json", "reviewDecision"],
            capture_output=True, text=True, timeout=30,
        )
        if out.returncode == 0 and json.loads(out.stdout or "{}").get("reviewDecision") == "CHANGES_REQUESTED":
            rejected = True
    except Exception:
        pass  # forge check is best-effort; local comments still decide

verdict = _rv.verdict(comments, reviewed_count, changes_requested=rejected)

print(json.dumps({
    "verdict": verdict,
    "slug": slug,
    "session_file": path,
    "reviewed_count": reviewed_count,
    "comments": comments,
}, indent=1))
PY
