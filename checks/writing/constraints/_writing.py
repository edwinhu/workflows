"""What the writing constraints share: the one CLI contract and the prose reader.

The contract is checks/ds/constraints/_contract.py -- `<constraint>.py --project-dir P [--plan X] [--files F ...]`,
line 1 the count, each finding `path:line: <name> message`, exit 0 pass, 1 findings, 2 could not run. A writing
constraint checks every file it is handed whose type it reads, wherever it lies: it never looks for drafts/ itself.
A nested register's constraints (writing/legal, writing/econ, writing/general) import this module from here.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import sys
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[3]
for _d in (PLUGIN / "checks" / "ds" / "constraints", PLUGIN / "scripts"):
    if str(_d) not in sys.path:
        sys.path.insert(0, str(_d))

import prose_extract
from _contract import emit, expand, files_main, parse, rel

__all__ = ["PLUGIN", "declared_placeholders", "emit", "expand", "guarded", "main", "markdown", "parse", "plan_intent",
           "prose", "prose_extract", "rel", "table_main", "writing_stage"]
STAGES = ("draft", "final")
_INTENT = re.compile(r"(?ms)^##\s+Writing Intent\s*$(.*?)(?=^##\s|\Z)")


def markdown(path: Path) -> bool:
    return path.suffix == ".md"


def prose(path: Path) -> bool:
    """A file prose_extract reads as a draft: .md, .markdown, .docx, .txt, .typ."""
    return any(fnmatch.fnmatchcase(path.name, g) for g in prose_extract.DRAFT_GLOBS)


def guarded(name, run) -> int:
    """run(), with a checker that raises reported as could-not-run (2), never as a finding."""
    try:
        return run()
    except Exception as e:  # noqa: BLE001 -- any crash is an unrun check, never a pass or a finding
        print(f"COULD-NOT-RUN: {name}: {type(e).__name__}: {e}", file=sys.stderr)
        return 2


def main(name, check, relevant, unit="file(s)", kind="prose file") -> int:
    """files_main over the files `relevant` keeps, guarded."""
    return guarded(name, lambda: files_main(name, check, relevant, unit=unit, kind=kind, waive=False))


def table_main(name, table, ignore_case=True) -> int:
    """A bare (regex, label) table as a constraint: every row over every prose line handed in."""
    rows = [(re.compile(p, re.MULTILINE | (re.IGNORECASE if ignore_case else 0)), label) for p, label in table]

    def check(context):
        cwd, out = Path(context["cwd"]), []
        for path in context["files"]:
            for i, line in prose_extract.iter_lines(path):
                out += [f"{rel(path, cwd)}:{i}: {label}" for rx, label in rows if rx.search(line)]
        return out

    return main(name, check, prose)


def plan_intent(plan) -> dict[str, str]:
    """The plan's `## Writing Intent` labeled fields (keys lower-cased), parsed by writing_section_index's own reader;
    {} with no plan or no such section. A `- **Stage:** final` line's bold is stripped from the value."""
    if not plan:
        return {}
    m = _INTENT.search(Path(plan).read_text(encoding="utf-8", errors="replace"))
    if not m:
        return {}
    scripts = str(PLUGIN / "skills" / "writing" / "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from writing_section_index import _labeled_values
    return {k: v.lstrip("*").strip() for k, v in _labeled_values(m.group(1), "Writing Intent", []).items()}


def writing_stage(plan) -> str:
    """"final" when env WRITING_FINAL=1 or the plan's Writing Intent says `Stage: final`, else "draft" (also when
    absent). ValueError on any other Stage: an unreadable stage is could-not-run, never a guess."""
    stage = plan_intent(plan).get("stage", "draft").lower()
    if stage not in STAGES:
        raise ValueError(f"Writing Intent `Stage:` must be draft or final, not {stage!r}")
    return "final" if os.environ.get("WRITING_FINAL") == "1" else stage


def declared_placeholders(plan) -> set[str]:
    """The placeholders left on purpose: the plan's Writing Intent `Placeholders:` (comma-separated, backticks
    stripped, `none` for none) and env WRITING_PLACEHOLDERS, a JSON array of strings (ValueError otherwise)."""
    raw = plan_intent(plan).get("placeholders", "")
    out = {s.strip().strip("`").strip() for s in raw.split(",")}
    out = {s for s in out if s and s.lower() != "none"}
    env = os.environ.get("WRITING_PLACEHOLDERS", "")
    if env:
        try:
            v = json.loads(env)
        except ValueError:
            v = None
        if not (isinstance(v, list) and all(isinstance(x, str) for x in v)):
            raise ValueError(f"WRITING_PLACEHOLDERS must be a JSON array of strings, not {env!r}")
        out |= set(v)
    return out
