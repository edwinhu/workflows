#!/usr/bin/env -S uv run python3
"""Constraint: ds-external-skill-discovery.

If the immutable copied native PLAN.md references an external plugin skill, it
must record the discovery and ADOPT/PATCH/GREENFIELD decision. Reads the plan named by --plan
(checks/ds/constraints/_contract.py); with no --plan it is out of scope and says so.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

CONSTRAINT = "ds-external-skill-discovery"
SEVERITY = "hard"
INPUTS = "plan"

# External skills that have examples/ or references/ directories worth checking.
# Extend as new sibling skills acquire examples.
# Names distinctive enough that a bare word is a skill reference.
DISTINCTIVE_SKILLS = [
    "wrds",
    "gemini-vertex",
    "batch-router",
    "claude-batch",
    "openai-batch",
    "lseg-data",
    "nlm",
    "readwise",
]
# Everyday words (file formats, a citation manual): they count only as an explicit skill reference.
GENERIC_SKILLS = ["pdf", "docx", "pptx", "xlsx", "bluebook"]
EXTERNAL_SKILLS = DISTINCTIVE_SKILLS + GENERIC_SKILLS

SKILL_REF_PATTERNS = [
    re.compile(rf"skills/{name}/", re.IGNORECASE) for name in EXTERNAL_SKILLS
]
# A bare word for distinctive names; for generic ones, `workflows:<name>`, `/<name>` as an invocation
# (after whitespace or line start, never inside a path), or `<name> skill`.
BARE_NAME_PATTERNS = [
    re.compile(rf"\b{re.escape(name)}\b", re.IGNORECASE) for name in DISTINCTIVE_SKILLS
] + [
    re.compile(
        rf"workflows:{n}\b|(?:^|(?<=\s))/{n}\b(?!/)|\b{n}\s+skill\b",
        re.IGNORECASE | re.MULTILINE,
    )
    for n in map(re.escape, GENERIC_SKILLS)
]

DISCOVERY_HEADER = re.compile(
    r"^##\s+External Skill Discovery\b", re.IGNORECASE | re.MULTILINE
)


def _referenced_skills(text: str) -> list[str]:
    hits = []
    for name, path_re, bare_re in zip(EXTERNAL_SKILLS, SKILL_REF_PATTERNS, BARE_NAME_PATTERNS):
        if path_re.search(text) or bare_re.search(text):
            hits.append(name)
    return hits


def check(context: dict) -> list[tuple[int, str]]:
    """(line, message) per finding in the plan context["plan"] names."""
    plan = Path(context["plan"])

    text = plan.read_text(encoding="utf-8", errors="replace")
    referenced = _referenced_skills(text)
    if not referenced:
        return []

    violations = []
    if not DISCOVERY_HEADER.search(text):
        skills = ", ".join(sorted(set(referenced)))
        violations.append((1, (
            f"Approved native PLAN.md references external skills ({skills}) but has no "
            f'"## External Skill Discovery" section. Return to native Plan mode, enumerate each '
            f"skill's references/ and examples/, load domain-specific refs, read matching example "
            f"READMEs, and record ADOPT/PATCH/GREENFIELD decisions before replacement approval."
        )))
    else:
        # Weak check: the section must mention Glob or examples/ or a decision
        # verb, otherwise it's just a header with no content.
        section_body = text[DISCOVERY_HEADER.search(text).end():]  # type: ignore[union-attr]
        next_header = re.search(r"^## ", section_body, re.MULTILINE)
        if next_header:
            section_body = section_body[: next_header.start()]
        required_tokens = ["examples/", "Glob", "ADOPT", "PATCH", "GREENFIELD"]
        if not any(tok.lower() in section_body.lower() for tok in required_tokens):
            at = text[: DISCOVERY_HEADER.search(text).start()].count("\n") + 1  # type: ignore[union-attr]
            violations.append((at, (
                'Approved native PLAN.md "External Skill Discovery" section is a stub — it '
                "must document enumeration results, loaded references, example READMEs "
                "read, and an ADOPT/PATCH/GREENFIELD decision per planned task."
            )))
    return violations


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _contract import plan_main
    raise SystemExit(plan_main(CONSTRAINT, check))
