#!/usr/bin/env -S uv run python3
"""Constraint: ds-paper-exhibits — a paper-mode plan's exhibit manifest follows the paper's exhibit order.

Reads the plan's `## Exhibits` section (rules/ds-companion-figures.md, "Paper exhibits"). No section, or
`Mode: exploratory`, is out of scope and passes: exploratory work has no exhibit limits. Under
`Mode: paper` it fails when Table 1 is not the summary-statistics table (role `summary`: mean, median, SD,
Q1, Q3, min, max and N of the main covariates), tables leave role order, a main result (a Result id on any
main table row) has no figure, or the venue's caps are exceeded: `Venue: journal` (the default) allows 10
tables and 10 figures and needs an identification table; `Venue: law-review` allows 5 and 5 and needs none.
The sample-selection table (role `selection`), when present, is `Appendix Table 1` and never a main table.
Appendix tables are numbered from 1, are not counted toward the caps, take no part in role order, and their
Result ids are not main results.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

CONSTRAINT = "ds-paper-exhibits"
SEVERITY = "hard"
INPUTS = "plan"

TABLE_ROLES = ["summary", "univariate", "panel", "identification", "channel", "robustness"]
APPENDIX_ROLES = ["selection", *TABLE_ROLES]
FIGURE_FORMS = ["line", "bar", "binscatter", "beeswarm", "coefplot", "event-study", "other"]
MODES = ["paper", "exploratory"]
# venue -> (most tables, most figures, identification table required)
VENUES = {"journal": (10, 10, True), "law-review": (5, 5, False)}
NONE_RESULT = {"", "—", "-", "–", "n/a", "none"}

SECTION = re.compile(r"^##\s+Exhibits\s*$", re.IGNORECASE | re.MULTILINE)
MODE = re.compile(r"^Mode:\s*(\S+)\s*$", re.IGNORECASE)
VENUE = re.compile(r"^Venue:\s*(\S+)\s*$", re.IGNORECASE)
EXHIBIT = re.compile(r"^(Appendix\s+Table|Table|Figure)\s+(\d+)$", re.IGNORECASE)


def _cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def _section(text: str) -> tuple[int, list[str]] | None:
    """(1-based line of the heading, the section's lines) or None when the plan declares no manifest."""
    m = SECTION.search(text)
    if not m:
        return None
    start = text[: m.start()].count("\n") + 1
    lines = text.splitlines()[start:]
    for i, line in enumerate(lines):
        if line.startswith("## "):
            lines = lines[:i]
            break
    return start, lines


def check(context: dict) -> list[tuple[int, str]]:
    text = Path(context["plan"]).read_text(encoding="utf-8", errors="replace")
    found = _section(text)
    if found is None:
        return []
    head, lines = found

    mode = next((MODE.match(line.strip()) for line in lines if MODE.match(line.strip())), None)
    if mode is None:
        return [(head, "## Exhibits declares no `Mode: paper` or `Mode: exploratory` line; "
                       "CLARIFY's Exhibits axis records one")]
    if mode.group(1).lower() not in MODES:
        return [(head, f"## Exhibits Mode `{mode.group(1)}` is neither paper nor exploratory")]
    if mode.group(1).lower() == "exploratory":
        return []
    venue_m = next((VENUE.match(line.strip()) for line in lines if VENUE.match(line.strip())), None)
    venue = venue_m.group(1).lower() if venue_m else "journal"
    if venue not in VENUES:
        return [(head, f"## Exhibits Venue `{venue_m.group(1)}` is neither journal nor law-review")]
    max_tables, max_figures, needs_identification = VENUES[venue]

    out: list[tuple[int, str]] = []
    cols: dict[str, int] | None = None
    tables: list[tuple[int, int, str, list[str]]] = []   # (number, line, role, results)
    figures: list[tuple[int, int, str, list[str]]] = []
    appendix: list[tuple[int, int, str, list[str]]] = []
    for off, line in enumerate(lines):
        at = head + 1 + off
        if not line.strip().startswith("|"):
            continue
        cells = _cells(line)
        if cols is None:
            cols = {c.lower(): i for i, c in enumerate(cells)}
            if not {"exhibit", "role", "result"} <= cols.keys():
                return [(at, "## Exhibits table needs the columns Exhibit | Role | Result")]
            continue
        if all(re.fullmatch(r":?-{3,}:?", c) for c in cells if c):
            continue
        get = lambda k: cells[cols[k]] if cols[k] < len(cells) else ""  # noqa: E731
        name, role = get("exhibit"), get("role").lower()
        results = [r.strip() for r in get("result").split(",") if r.strip().lower() not in NONE_RESULT]
        m = EXHIBIT.match(name)
        if not m:
            out.append((at, f"exhibit `{name}` is not `Table N`, `Figure N` or `Appendix Table N`"))
            continue
        kind, num = " ".join(m.group(1).lower().split()), int(m.group(2))
        if kind == "appendix table":
            if role not in APPENDIX_ROLES:
                out.append((at, f"Appendix Table {num} has unknown role `{role}`; "
                                f"one of {', '.join(APPENDIX_ROLES)}"))
                continue
            if role == "selection" and num != 1:
                out.append((at, f"Appendix Table {num} is the selection table: the sample-selection table must be "
                                "Appendix Table 1"))
            appendix.append((num, at, role, results))
        elif kind == "table":
            if role == "selection":
                out.append((at, f"Table {num} is the sample-selection table, which belongs in Appendix Table 1, "
                                "not among the main tables"))
            elif role not in TABLE_ROLES:
                retired = ("; `sample` is retired: Table 1 is `summary` and the sample-selection table is "
                           "`selection` in Appendix Table 1") if role == "sample" else ""
                out.append((at, f"Table {num} has unknown role `{role}`; "
                                f"one of {', '.join(TABLE_ROLES)}{retired}"))
                continue
            tables.append((num, at, role, results))
        else:
            if role not in FIGURE_FORMS:
                out.append((at, f"Figure {num} has unknown chart form `{role}`; one of {', '.join(FIGURE_FORMS)}"))
            figures.append((num, at, role, results))

    for label, rows, cap in (("tables", tables, max_tables), ("figures", figures, max_figures),
                             ("appendix tables", appendix, None)):
        if cap is not None and len(rows) > cap:
            out.append((rows[cap][1], f"a {venue} paper allows at most {cap} {label}; the manifest has "
                                      f"{len(rows)} (more than {cap} {label})"))
        nums = sorted(n for n, *_ in rows)
        if nums != list(range(1, len(nums) + 1)):
            out.append((head, f"{label} must be numbered 1..{len(nums)} with no gap or repeat; got {nums}"))

    tables.sort()
    if not tables or tables[0][0] != 1 or tables[0][2] != "summary":
        out.append((tables[0][1] if tables else head,
                    "Table 1 must be the summary-statistics table (mean, median, SD, Q1, Q3, min, max and N of "
                    "the main covariates); the sample-selection table, when present, is Appendix Table 1"))
    ordered = [t for t in tables if t[2] in TABLE_ROLES]   # a misplaced selection row is reported above
    for (pn, _, prole, _), (n, at, role, _) in zip(ordered, ordered[1:]):
        if TABLE_ROLES.index(role) < TABLE_ROLES.index(prole):
            out.append((at, f"Table {n} ({role}) comes after Table {pn} ({prole}): tables follow the role order "
                            f"{' < '.join(TABLE_ROLES)}"))

    if needs_identification and not any(role == "identification" for _, _, role, _ in tables):
        out.append((head, "paper mode needs an identification table (the multivariate regression that "
                          "identifies the effect: difference-in-differences or IV)"))
    for n, at, role, results in tables:
        if role == "identification" and not results:
            out.append((at, f"identification Table {n} names no main result in its Result column"))

    main = {}
    for _n, at, _, results in tables:
        for r in results:
            main.setdefault(r, at)
    shown = {r for *_, results in figures for r in results}
    for r, at in main.items():
        if r not in shown:
            out.append((at, f"main result {r} has no figure: every main result gets one"))
    for n, at, _, results in figures:
        for r in results:
            if r not in main:
                out.append((at, f"Figure {n} shows {r}, which no table declares as a main result"))
        if not results:
            out.append((at, f"Figure {n} names no main result in its Result column"))
    return out


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _contract import plan_main
    raise SystemExit(plan_main(CONSTRAINT, check))
