#!/usr/bin/env -S uv run python3
"""writing_prose_gate.py — the PROSE-HARD mechanical check.

Wraps the plugin's prose/AI-tell engine IN PLACE (never forked, never modified):

    uv run --with lxml --with pyyaml python3 <prose-audit.py> <drafts...> --style <domain> --json

`prose-audit.py` ends in `sys.exit(worst)`, which is 1 when ANY file carries a hard
span — but its own exit code is not what this gate reads. The gate reads the span
list and blocks only on `severity == "hard"`, so a soft advisory can never fail a run:

    any span with severity "hard"  → BLOCK   (exit 1)
    soft spans only                → printed as advisory, exit 0
    engine missing / unrunnable / output unparseable / no `spans` key → exit 2

Unparsed is UNCHECKED, never clean — every one of those paths exits non-zero.

A placeholder span (system `wikipedia-template-artifacts`) follows that constraint's own rule: dropped when the
plan's `Placeholders:` or env WRITING_PLACEHOLDERS declares its text, advisory in a drafting round, hard only on a
final pass (`Stage: final` or WRITING_FINAL=1); a malformed stage or declaration is a gate defect.

`--with lxml --with pyyaml` is not decoration: the engine reaches lxml through
prose_extract.py and PyYAML through diction.yaml, and raises SystemExit without them.

Drafts are the `draftFile`s of the sections writing_section_index.py reads from the plan (the one
grammar parser); `--style` is the plan's `Domain:`, which selects the domain style guide.

Exit codes: 0 clean · 1 blocked (a hard span) · 2 gate defect.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

# Self-locating: skills/writing/scripts -> the plugin root that ships the engine.
# WRITING_PROSE_ENGINE overrides for an install that keeps prose-audit.py elsewhere.
ENGINE = Path(os.environ.get("WRITING_PROSE_ENGINE")
              or Path(__file__).resolve().parents[3] / "scripts" / "prose-audit.py")
RUNNER = ["uv", "run", "--with", "lxml", "--with", "pyyaml", "python3"]

INDEX = Path(__file__).resolve().parent / "writing_section_index.py"
CONSTRAINTS = Path(__file__).resolve().parents[3] / "checks" / "writing" / "constraints"
sys.path.insert(0, str(CONSTRAINTS))
from _writing import declared_placeholders, writing_stage  # noqa: E402  the constraints' one stage/declaration parser


def _placeholder_system() -> str:
    """The AUDIT_SYSTEM prose-audit files the placeholder table under, read from the constraint that declares it."""
    spec = importlib.util.spec_from_file_location("wta", CONSTRAINTS / "wikipedia-template-artifacts.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.AUDIT_SYSTEM


PLACEHOLDER_SYSTEM = _placeholder_system()

EXIT_CLEAN = 0
EXIT_BLOCKED = 1
EXIT_GATE_DEFECT = 2


class GateDefect(Exception):
    """The engine could not be run, or its output could not be read for severity."""


def draft_paths(project: Path) -> tuple[list[Path], str]:
    """(the `draftFile` of every section the canonical section index reads, the plan path it selected)."""
    proc = subprocess.run(
        [sys.executable, str(INDEX), str(project)], capture_output=True, text=True, timeout=120)
    try:
        index = json.loads(proc.stdout)
    except ValueError:
        raise GateDefect(f"the section index printed no JSON for {project}: {proc.stderr.strip()[:200]}")
    out = [Path(sec["draftFile"]) for sec in index.get("sections") or [] if sec.get("draftFile")]
    if not out:
        raise GateDefect(f"the section index read no section from {project}: "
                         + "; ".join(index.get("violations") or ["no violation reported"]))
    return out, index.get("planPath") or ""


def placeholder_rule(plan: str) -> tuple[bool, set[str]]:
    """(final pass?, declared placeholders) from the plan and env, through the constraint's own helpers."""
    try:
        return writing_stage(plan or None) == "final", declared_placeholders(plan or None)
    except (ValueError, OSError) as error:
        raise GateDefect(f"cannot read the writing stage or declared placeholders: {error}") from error


def apply_placeholder_rule(hard, soft, final: bool, declared: set[str]):
    """Drop declared placeholder spans; demote the rest to soft unless this is a final pass.
    Only a span whose every contributor is the placeholder system qualifies: a merged span keeps its severity."""
    def placeholder(span: dict) -> bool:
        return set(span.get("systems") or [span.get("system")]) == {PLACEHOLDER_SYSTEM}

    keep_hard, keep_soft = [], []
    for pairs, is_hard in ((hard, True), (soft, False)):
        for name, span in pairs:
            if not placeholder(span):
                (keep_hard if is_hard else keep_soft).append((name, span))
            elif span.get("quote") in declared:
                continue
            elif is_hard and final:
                keep_hard.append((name, span))
            else:
                keep_soft.append((name, {**span, "severity": "soft"}))
    return keep_hard, keep_soft


def run_engine(drafts: list[Path], style: str, engine: Path) -> tuple[str, str, int]:
    if not engine.is_file():
        raise GateDefect(f"prose-audit engine not found at {engine}")
    # The engine is called IN PLACE in the plugin tree, which this skill treats as read-only.
    # prose-audit.py imports sibling modules from that tree, so a normal run writes __pycache__
    # into it — "call it in place" and "modify nothing there" are otherwise incompatible.
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    try:
        proc = subprocess.run(
            RUNNER + [str(engine)] + [str(d) for d in drafts] + ["--style", style, "--json"],
            capture_output=True,
            text=True,
            env=env,
        )
    except OSError as error:
        raise GateDefect(f"could not run the prose-audit engine: {error}") from error
    return proc.stdout, proc.stderr, proc.returncode


def parse_results(stdout: str) -> dict[str, dict]:
    """{file: result}. The engine emits one bare result for a single file and a
    {path: result} mapping for several; both shapes are normalised here."""
    text = stdout.strip()
    if not text:
        raise GateDefect("the prose-audit engine produced no stdout to parse")
    try:
        value = json.loads(text)
    except ValueError as error:
        raise GateDefect(f"prose-audit output is not JSON: {error}") from error
    if not isinstance(value, dict):
        raise GateDefect(f"prose-audit output is {type(value).__name__}, not an object")
    if "spans" in value:
        value = {str(value.get("file", "<document>")): value}
    results = {}
    for name, result in value.items():
        if not isinstance(result, dict) or "spans" not in result:
            raise GateDefect(f"prose-audit result for {name!r} has no 'spans' key")
        if not isinstance(result["spans"], list):
            raise GateDefect(f"prose-audit 'spans' for {name!r} is not a list")
        results[name] = result
    if not results:
        raise GateDefect("prose-audit reported no documents")
    return results


def split_spans(results: dict[str, dict]) -> tuple[list[tuple[str, dict]], list[tuple[str, dict]]]:
    """(hard, soft) as (file, span) pairs. A span with an unknown severity counts as hard —
    the gate may not invent a severity that would let an unrecognised finding through."""
    hard, soft = [], []
    for name, result in results.items():
        for span in result["spans"]:
            if not isinstance(span, dict) or "severity" not in span:
                raise GateDefect(f"prose-audit span in {name!r} declares no severity")
            (soft if span["severity"] == "soft" else hard).append((name, span))
    return hard, soft


def _show(kind: str, pairs: list[tuple[str, dict]], out) -> None:
    for name, span in pairs:
        loc = f"{name}:{span.get('line', 0)}:{span.get('col', 0)}"
        print(f"{kind} [{span.get('id', '?')}] {loc}: {' | '.join(span.get('labels', []))}", file=out)
        if span.get("quote"):
            print(f"    {span['quote'][:110]!r}", file=out)


def gate(project: Path, style: str, engine: Path = ENGINE, out=sys.stdout) -> int:
    try:
        drafts, plan = draft_paths(project)
        final, declared = placeholder_rule(plan)
        present = [d for d in drafts if d.is_file()]
        absent = [d for d in drafts if not d.is_file()]
        if absent:
            raise GateDefect("planned draft(s) absent: " + ", ".join(str(d) for d in absent))
        if not present:
            raise GateDefect("no draft named by `## Section Outputs` exists on disk")
        stdout, stderr, returncode = run_engine(present, style, engine)
        results = parse_results(stdout)
        hard, soft = apply_placeholder_rule(*split_spans(results), final, declared)
    except GateDefect as defect:
        print(f"PROSE-HARD GATE DEFECT: {defect}", file=out)
        print("An unparseable or unrunnable prose audit is UNCHECKED, never clean.", file=out)
        return EXIT_GATE_DEFECT

    _show("BLOCKING (hard):", hard, out)
    _show("advisory (soft):", soft, out)
    # The non-vacuity count line (work/scripts/leg-counts.sh): the drafts prose-audit returned results for.
    print(f"prose: {len(results)} draft(s) examined of {len(present)} present", file=out)
    print(
        f"\nPROSE-HARD: {len(hard)} hard span(s), {len(soft)} soft advisory span(s) "
        f"over {len(present)} draft(s), style {style} "
        f"[prose-audit exit {returncode}, not wired to this gate]",
        file=out,
    )
    if hard:
        if stderr.strip():
            print(f"prose-audit stderr: {stderr.strip()[:2000]}", file=out)
        print("PROSE-HARD: BLOCKED", file=out)
        return EXIT_BLOCKED
    print("PROSE-HARD: clean (soft spans are advisory and do not block)", file=out)
    return EXIT_CLEAN


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Hard-severity prose gate over prose-audit.py")
    parser.add_argument("--project", required=True, help="writing project root")
    parser.add_argument(
        "--style",
        required=True,
        choices=("legal", "econ", "general"),
        help="the plan's Domain: — selects the domain style guide",
    )
    parser.add_argument(
        "--engine",
        default=str(ENGINE),
        help="path to prose-audit.py (default: the plugin's, run in place)",
    )
    args = parser.parse_args(argv)
    return gate(Path(args.project), args.style, Path(args.engine))


if __name__ == "__main__":
    sys.exit(main())
