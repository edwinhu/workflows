#!/usr/bin/env -S uv run python3
"""Constraint: writing-anchored-numbers — flag subsections with empirical numbers but no anchor.

Only a .md file with an exhibit is in scope: a markdown table, an image, a `{#tbl:..}`/`{#fig:..}` definition or a
`Table N:`/`Figure N.` caption line (fenced code ignored). Anchoring is per-subsection, not per-paragraph: a
Table/Figure reference, a footnote marker `[^x]` or a citation `[@key]`/`@key` anywhere in a subsection anchors all of
it. The Part-level lede (text between `#` and the first `##`) is exempt.
Econometric-paper rule: it lives in the econ register only; a comment letter footnotes its figures.
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "constraints"))  # _writing: the contract
from _writing import emit, expand, guarded, markdown, parse, rel

CONSTRAINT = "writing-anchored-numbers"
SEVERITY = "hard"

_EMPIRICAL_NUMBER = re.compile(
    r'(?<!\[\^)'            # not a footnote marker
    r'(?:'
    r'\d+[.,]\d+%'          # 89.3%, 4,200.5%
    r'|\$[\d,.]+\s*[bmtBMT]?(?:illion|rillion)?'  # $4.2 trillion, $300
    r'|\d{2,}%'             # 89%, 12%
    r'|\d{1,3}(?:,\d{3})+'  # 42,000 or 2,123
    r'|\d+\.\d+'            # 0.034, 4.2 (decimals)
    r')'
)

_YEAR = re.compile(r'\b(19|20)\d{2}\b')
_SECTION_REF = re.compile(
    r'(?:Section|Part|Rule|Chapter|Article|Regulation|Schedule)\s+\d',
    re.I,
)
_FOOTNOTE_LINE = re.compile(r'^\s*\[\^')
_TABLE_ROW = re.compile(r'^\s*\|')
_FRONTMATTER_DELIM = re.compile(r'^---\s*$')
_HEADING = re.compile(r'^(#+)\s+(.+)$')

_ANCHOR = re.compile(
    r'(?:Table|Figure|Fig\.|Panel|Appendix|Column|Exhibit)\s+[\dA-Z]'
    r'|@(?:tbl|fig|eq|sec):[A-Za-z0-9_:-]+'  # pandoc-crossref refs
    r'|\{#(?:tbl|fig|eq|sec):[A-Za-z0-9_:-]+\}',  # pandoc-crossref anchor defs
    re.I,
)
# A footnote marker in the body (definitions are stripped first) or a pandoc citation; `\B@` would let an email
# address through, so the `@` must open the line or follow a non-word character.
_SOURCE_ANCHOR = re.compile(r'\[\^[^\]\s]+\]|(?:^|(?<=[^\w@]))@[A-Za-z][\w:-]*', re.M)

_FENCE = re.compile(r'^\s*(```|~~~)')
_EXHIBIT = re.compile(
    r'^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$'  # a markdown table's separator row
    r'|^\s*\|?\s*:?-{3,}:?\s*\|\s*$'                         # ... of a one-column table
    r'|!\[[^\]]*\]\([^)]*\)'                                  # an image
    r'|\{#(?:tbl|fig):[A-Za-z0-9_:-]+'                         # a pandoc-crossref table/figure definition
    r'|^\s*(?:Table|Figure)\s+(?:\d+|[A-Z])\s*[:.]',             # a caption line
    re.M,
)


def has_exhibit(text):
    """True if the markdown has a table or a figure outside fenced code."""
    fenced, kept = False, []
    for line in text.splitlines():
        if _FENCE.match(line):
            fenced = not fenced
            continue
        if not fenced:
            kept.append(line)
    return bool(_EXHIBIT.search("\n".join(kept)))


def _strip_footnote_lines(text):
    """Remove footnote definitions and table rows: a number in a table is the exhibit itself, not prose."""
    return "\n".join(
        line for line in text.splitlines() if not (_FOOTNOTE_LINE.match(line) or _TABLE_ROW.match(line))
    )


def _has_empirical_number(text):
    """True if the text contains a real empirical number (not just years/refs)."""
    cleaned = _SECTION_REF.sub('', text)
    cleaned = _YEAR.sub('', cleaned)
    return bool(_EMPIRICAL_NUMBER.search(cleaned))


def _split_subsections(lines):
    """Yield (start_line_1indexed, heading_level, heading_text, body_text) for each subsection.

    A Part-level lede (body after `#` heading before first `##`) is yielded with
    heading_level=1 so the caller can treat it as exempt.
    """
    in_frontmatter = False
    current_level = None
    current_heading = None
    current_start = None
    current_body = []
    # Track whether we're past the first `##` heading (i.e., past the Part-level lede)
    for i, line in enumerate(lines):
        if _FRONTMATTER_DELIM.match(line):
            in_frontmatter = not in_frontmatter
            continue
        if in_frontmatter:
            continue

        m = _HEADING.match(line.strip())
        if m:
            # Close out previous subsection
            if current_heading is not None:
                yield (current_start, current_level, current_heading, "\n".join(current_body))
            level = len(m.group(1))
            current_level = level
            current_heading = m.group(2)
            current_start = i + 1
            current_body = []
            continue

        if current_heading is None:
            # Text before any heading — skip (document-level frontmatter is handled separately)
            continue

        current_body.append(line)

    if current_heading is not None:
        yield (current_start, current_level, current_heading, "\n".join(current_body))


def check(context):
    """Returns list of violations. Empty list = pass."""
    cwd = Path(context.get("cwd", "."))
    violations = []

    for md_file in context["files"]:  # the .md files handed in, wherever they lie
        lines = md_file.read_text(encoding="utf-8", errors="ignore").splitlines()
        for start_line, level, heading, body in _split_subsections(lines):
            # Exempt Part-level lede: body under `#` heading, before any `##` subsection
            # We detect this by level==1 (Part heading).
            if level == 1:
                continue
            # Exempt Abstract sections: they summarize findings anchored elsewhere
            if heading.strip().lower() == "abstract":
                continue
            body_no_footnotes = _strip_footnote_lines(body)
            if not _has_empirical_number(body_no_footnotes):
                continue
            if _ANCHOR.search(body_no_footnotes) or _SOURCE_ANCHOR.search(body_no_footnotes):
                continue
            # Find first empirical number for reporting
            first_match = _EMPIRICAL_NUMBER.search(body_no_footnotes)
            number_str = first_match.group() if first_match else "<number>"
            violations.append(
                f"{rel(md_file, cwd)}:{start_line}: un-anchored subsection "
                f"'{heading}' (first number: '{number_str}'). "
                f"Add a Table/Figure/Panel reference, a footnote or a citation somewhere in the subsection body."
            )

    return violations


def run(argv=None) -> int:
    """files_main, narrowed to the .md files that carry an exhibit."""
    a = parse(argv)
    root = Path(a.project_dir)
    try:
        given = expand(a.files)
    except FileNotFoundError as e:
        print(f"COULD-NOT-RUN: {CONSTRAINT}: no file named {e}", file=sys.stderr)
        return 2
    mds = [p for p in given if markdown(p)]
    files = [p for p in mds if has_exhibit(p.read_text(encoding="utf-8", errors="ignore"))]
    if not files:
        why = f"no file with a table or figure among {len(mds)} .md file(s) given"
        return emit(CONSTRAINT, 0, "file(s)", why, [], root)
    return emit(CONSTRAINT, len(files), "file(s)", "", check({"cwd": str(root), "files": files, "plan": a.plan}), root)


if __name__ == "__main__":
    raise SystemExit(guarded(CONSTRAINT, run))
