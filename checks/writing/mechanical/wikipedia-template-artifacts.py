#!/usr/bin/env -S uv run --with lxml python3
"""Constraint: ai-template-artifacts — detect unfilled placeholder text in draft files.

A placeholder fails only a final pass (env WRITING_FINAL=1, or the plan's Writing Intent `Stage: final`); in a
drafting round it is a `warning:` line after the count, which carries no `path:line:` and so never reads as a finding.
A placeholder the plan's `Placeholders:` or env WRITING_PLACEHOLDERS declares is never reported.
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # _writing: the contract, prose_extract
from _writing import declared_placeholders, emit, expand, guarded, parse, prose, prose_extract, writing_stage
from _writing import rel as _rel

CONSTRAINT = "wikipedia-template-artifacts"
SEVERITY = "hard"  # hard on a final pass; a drafting round only warns (run() below)
AUDIT_SYSTEM = "wikipedia-template-artifacts"  # prose-audit.py's system for these tables (default: the directory's style guide)
AUDIT_ORDER = 5  # prose-audit.py's load order among declared systems: the first names a span tied tables match
AUDIT_IGNORE_CASE = False  # matched case-sensitively, exactly as check() does

_PLACEHOLDER_PATTERNS = [
    # Bracket placeholders: [Name], [Date], [Source URL], [describe X], [insert Y]
    #
    # `(?!\()` EXCLUDES MARKDOWN LINKS. `[Some Title](url)` matched this rule, and this module is
    # SEVERITY = "hard" — which, since check-all started reporting severity and the gates started
    # denying on it (v5.127.0), means an ordinary link in a draft could BLOCK a phase. Hard is the
    # class that is supposed to have no false positives; a link is not an unfilled placeholder.
    #
    # `(?<![\w)\]#])` EXCLUDES A MARKUP CALL'S ARGUMENT. Typst writes `#emph[Howey]`,
    # `#smallcaps[Securities Regulation]`, `#text(14pt)[LAW8016]` — the bracket holds content,
    # not a blank. Same class of false positive as the link, same cost: hard severity blocks a
    # phase. A placeholder never follows an identifier or a closing paren.
    # `(?![({])` EXCLUDES A MARKDOWN LINK `[text](url)` AND A PANDOC SPAN `[Title]{.smallcaps}`:
    # a Bluebook book title in a footnote is markup, not a blank.
    (r'(?<![\w)\]#])\[[A-Z][a-zA-Z\s\']+\](?![({])',
     "placeholder: '[Name]'-style unfilled bracket"),
    (r'\[_{2,}\]', "placeholder: '[__]' blank to fill"),
    (r'\[(describe|insert|add|enter|specify|include|provide|replace|your\s+\w+)[^\]]+\]',
     "placeholder: instructional bracket placeholder"),
    # Placeholder dates
    (r'\d{4}-xx-xx|\d{4}-\d{2}-xx', "placeholder: unfilled date 'YYYY-xx-xx'"),
    # FIXME/TODO/TBD in draft text
    (r'\b(FIXME|TODO|TBD|PLACEHOLDER|INSERT\s+HERE|ADD\s+CITATION|ADD\s+SOURCE)\b',
     "placeholder: in-text TODO/FIXME marker"),
    # [citation needed] style
    (r'\[(citation\s+needed|source\s+needed|verify|fact-check)\]',
     "placeholder: '[citation needed]' unfilled"),
]


def hits(context):
    """(relpath, line, label) for each pattern that matches an undeclared placeholder on a line."""
    cwd = Path(context.get("cwd", "."))
    declared = declared_placeholders(context.get("plan"))
    out = []
    for path in context["files"]:  # the prose files handed in, wherever they lie
        try:
            line_iter = list(prose_extract.iter_lines(path))
        except OSError:
            continue
        rel = _rel(path, cwd)
        for i, line in line_iter:
            for pattern, label in _PLACEHOLDER_PATTERNS:
                if any(m.group(0) not in declared for m in re.finditer(pattern, line)):
                    out.append((rel, i, label))
    return out


def check(context):
    """Every undeclared placeholder as a finding: what a final pass reports. Empty list = pass."""
    return [f"{rel}:{i}: {label} — fill in or delete before finalizing" for rel, i, label in hits(context)]


def run(argv=None) -> int:
    """files_main, with a drafting round's placeholders printed as warnings rather than findings."""
    a = parse(argv)
    root = Path(a.project_dir)
    try:
        given = expand(a.files)
    except FileNotFoundError as e:
        print(f"COULD-NOT-RUN: {CONSTRAINT}: no file named {e}", file=sys.stderr)
        return 2
    final = writing_stage(a.plan) == "final"  # a bad Stage raises: could-not-run, before any verdict
    files = [p for p in given if prose(p)]
    if not files:
        return emit(CONSTRAINT, 0, "file(s)", f"no prose file among {len(given)} file(s) given", [], root)
    context = {"cwd": str(root), "files": files, "plan": a.plan}
    if final:
        return emit(CONSTRAINT, len(files), "file(s)", "", check(context), root)
    found = hits(context)
    rc = emit(CONSTRAINT, len(files), "file(s)", "", [], root)
    for rel, i, label in found:
        print(f"warning: {CONSTRAINT} advisory (drafting round) at {rel} line {i}: {label}")
    return rc


if __name__ == "__main__":
    raise SystemExit(guarded(CONSTRAINT, run))
