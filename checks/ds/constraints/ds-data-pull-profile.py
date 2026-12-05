#!/usr/bin/env -S uv run python3
"""Constraint: ds-data-pull-profile.

If the immutable copied native PLAN.md indicates a large external pull
(estimated ≥50M rows, ≥500 MB ship size, or large-source keywords), it must
record the read-only profile's raw-versus-aggregate decision and rationale.

Reads the plan named by --plan (the one constraint contract, checks/ds/constraints/_contract.py);
with no --plan it is out of scope and says so.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

CONSTRAINT = "ds-data-pull-profile"
SEVERITY = "hard"
INPUTS = "plan"

# Numeric-size triggers. Match rows first (more specific), then MB.
# Examples matched:
#   "~150M rows", "approximately 2B trades", "144M rows", "50,000,000 rows",
#   "about 60 million rows", "hundreds of millions of rows"
ROW_COUNT_PATTERN = re.compile(
    r"""
    (?:
        (?:approximately|approx\.?|about|~|>=?|>|\bover\b)?\s*
        (?<![\w./-])
        (\d{1,3}(?:[,_]\d{3})*|\d+(?:\.\d+)?)\s*
        ([kKmMbB])\s*
        (?:rows?|records?|trades?|observations?|obs\b|filings?|events?|entries)
    )
    |
    (?:
        (?<![\w./-])
        (\d{1,3}(?:[,_]\d{3})*|\d+(?:\.\d+)?)\s*
        (?:million|billion|thousand)\s*
        (?:rows?|records?|trades?|observations?|obs\b|filings?|events?|entries)
    )
    """,
    re.IGNORECASE | re.VERBOSE,
)

# Size-in-bytes trigger (≥500 MB)
SIZE_PATTERN = re.compile(
    r"""
    (?<![\w./-])
    (\d+(?:\.\d+)?)\s*
    (KB|MB|GB|TB)\b
    """,
    re.IGNORECASE | re.VERBOSE,
)

# Keyword triggers. Deliberately liberal — agents underestimate size, so we
# fire on suspicion. "hundreds of millions" / "entire history" / "full universe"
# all suggest a pull that warrants profiling even without a precise count.
KEYWORD_TRIGGERS = [
    r"\blarge\s+(?:table|source|dataset|file|pull|dump|extract)",
    r"\bbulk\s+(?:pull|download|extract|load|insert|copy)",
    r"\bterabyte",
    r"\b\d+\s*TB\b",
    r"\bmillions\s+of\s+(?:rows|records|trades|observations|filings)",
    r"\bhundreds\s+of\s+millions",
    r"\bbillions?\s+of\s+(?:rows|records|trades|observations|filings)",
    r"\bfull\s+universe",
    r"\bentire\s+history",
    r"\bfull\s+history",
    r"\bwhole\s+table",
    r"\bfull\s+table\s+pull",
]
KEYWORD_PATTERNS = [re.compile(p, re.IGNORECASE) for p in KEYWORD_TRIGGERS]

# Required section header in PLAN.md
PROFILE_HEADER = re.compile(
    r"^##\s+Data\s+Pull\s+Profile\b", re.IGNORECASE | re.MULTILINE
)

# Required tokens in the Data Pull Profile section
REQUIRED_TOKENS = ["Raw rows", "Aggregate", "Ratio", "Recommend"]

# Thresholds
ROW_THRESHOLD = 50_000_000  # 50M rows
SIZE_THRESHOLD_MB = 500


def _parse_row_count(raw: str, suffix: str) -> int:
    """Convert '150', 'M' -> 150_000_000. Handles commas/underscores."""
    try:
        n = float(raw.replace(",", "").replace("_", ""))
    except ValueError:
        return 0
    s = suffix.lower()
    if s == "k":
        return int(n * 1_000)
    if s == "m":
        return int(n * 1_000_000)
    if s == "b":
        return int(n * 1_000_000_000)
    return int(n)


def _parse_word_count(raw: str, word: str) -> int:
    try:
        n = float(raw.replace(",", "").replace("_", ""))
    except ValueError:
        return 0
    w = word.lower()
    if w == "thousand":
        return int(n * 1_000)
    if w == "million":
        return int(n * 1_000_000)
    if w == "billion":
        return int(n * 1_000_000_000)
    return int(n)


def _exceeds_row_threshold(text: str) -> tuple[bool, str]:
    """Return (triggered, reason) for any ≥50M row mention in `text`."""
    for m in ROW_COUNT_PATTERN.finditer(text):
        # Branch 1: numeric + K/M/B suffix
        if m.group(1) and m.group(2):
            n = _parse_row_count(m.group(1), m.group(2))
            if n >= ROW_THRESHOLD:
                return True, f"row-count mention >= 50M ({m.group(0).strip()!r})"
        # Branch 2: numeric + word (million/billion/thousand)
        elif m.group(3):
            word_match = re.search(r"(thousand|million|billion)", m.group(0), re.IGNORECASE)
            if word_match:
                n = _parse_word_count(m.group(3), word_match.group(1))
                if n >= ROW_THRESHOLD:
                    return True, f"row-count mention >= 50M ({m.group(0).strip()!r})"
    return False, ""


def _exceeds_size_threshold(text: str) -> tuple[bool, str]:
    """Return (triggered, reason) for any ≥500 MB ship-size mention."""
    for m in SIZE_PATTERN.finditer(text):
        try:
            n = float(m.group(1))
        except ValueError:
            continue
        unit = m.group(2).upper()
        mb = n * {"KB": 1 / 1024, "MB": 1, "GB": 1024, "TB": 1024 * 1024}.get(unit, 0)
        if mb >= SIZE_THRESHOLD_MB:
            return True, f"ship-size mention >= 500 MB ({m.group(0).strip()!r})"
    return False, ""


def _keyword_trigger(text: str) -> tuple[bool, str]:
    for pat in KEYWORD_PATTERNS:
        m = pat.search(text)
        if m:
            return True, f"large-source keyword {m.group(0).strip()!r}"
    return False, ""


def _triggers(text: str) -> list[str]:
    reasons = []
    for checker in (_exceeds_row_threshold, _exceeds_size_threshold, _keyword_trigger):
        fired, reason = checker(text)
        if fired:
            reasons.append(reason)
    return reasons


def _line_of(text: str, rx: re.Pattern) -> int:
    m = rx.search(text)
    return text[: m.start()].count("\n") + 1 if m else 1


def _extract_profile_section(plan_text: str) -> str | None:
    m = PROFILE_HEADER.search(plan_text)
    if not m:
        return None
    body = plan_text[m.end():]
    next_header = re.search(r"^## ", body, re.MULTILINE)
    if next_header:
        body = body[: next_header.start()]
    return body


def check(context: dict) -> list[tuple[int, str]]:
    """(line, message) per finding in the plan context["plan"] names."""
    plan = Path(context["plan"])

    trigger_text = plan.read_text(encoding="utf-8", errors="replace")

    reasons = _triggers(trigger_text)
    if not reasons:
        return []  # No large-source triggers → Data Pull Profile not required

    # Triggered. The approved native plan must contain the profile decision.
    plan_text = trigger_text
    violations = []

    section = _extract_profile_section(plan_text)
    at = _line_of(plan_text, PROFILE_HEADER)
    if section is None:
        violations.append((1, (
            "The approved native PLAN.md is missing the required '## Data Pull Profile' section. "
            f"Triggered by: {'; '.join(reasons)}. "
            "Return to native Plan mode, dispatch a read-only profiler to quantify raw versus "
            "aggregate ship size per source, then record the decision table and rationale before "
            "obtaining a replacement approval."
        )))
        return violations

    missing = [tok for tok in REQUIRED_TOKENS if tok.lower() not in section.lower()]
    if missing:
        violations.append((at, (
            f"Approved native PLAN.md '## Data Pull Profile' section is a stub — missing "
            f"required tokens: {', '.join(missing)}. The section must contain "
            "a decision table with columns: Source, Raw rows, Raw MB, "
            "Aggregate level, Aggregate rows, Aggregate MB, Ratio, "
            "Recommendation."
        )))

    # Additional check: investigation file reference
    if "docs/investigations/" not in section and "pull_profile" not in section.lower():
        violations.append((at, (
            "Approved native PLAN.md '## Data Pull Profile' section should record the "
            "profile's COUNT(*), bytes-per-row calibration, aggregate-cardinality queries, and "
            "information-preservation notes or point to their durable project documentation."
        )))

    return violations


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _contract import plan_main
    raise SystemExit(plan_main(CONSTRAINT, check))
