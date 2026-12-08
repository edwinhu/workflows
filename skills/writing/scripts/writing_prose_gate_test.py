#!/usr/bin/env -S uv run python3
"""writing_prose_gate_test.py — run DIRECTLY, not under pytest.

    uv run python3 writing_prose_gate_test.py

Each case exercises the gate end to end as a subprocess against a temporary
project it builds itself (it never writes into `fixtures/`, which other checks are
demonstrated against):

  1. a hard span exits non-zero
  2. a soft-only document exits 0 with the advisory printed
  3. a missing engine exits non-zero
  4. unparseable engine output exits non-zero
  5. a planned draft that is absent exits non-zero
  6. a plan the section index cannot read (tampered hash) is a defect, not three clean drafts
  7-12. a placeholder follows the plan's `Stage:` and `Placeholders:` (and env WRITING_FINAL /
        WRITING_PLACEHOLDERS): advisory in a drafting round, blocking on a final pass, never
        reported when declared, a defect when the stage or declaration is malformed
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

GATE = Path(__file__).resolve().parent / "writing_prose_gate.py"

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "clean"
INTRO = "drafts/Introduction (Draft).md"
CONCLUSION = "drafts/Conclusion (Draft).md"

# `stands as a testament to` is `ai-tic·sev4·stands-as-testament`; prose-audit rates a
# corpus-gated scored tic at sev>=4 as `hard`.
HARD_DRAFT = """The current rule leaves a gap that recurs across the reported cases.
The doctrine stands as a testament to that gap.
"""

# Em-dashes in running prose: `style·em_dash`, which prose-audit rates `soft`.
SOFT_DRAFT = """The current rule leaves a gap — one that recurs across the reported cases.
A narrower replacement closes it — without new administrative cost.
"""

# A signature block left for a pending signatory: `wikipedia-template-artifacts`, a placeholder.
PLACEHOLDER_DRAFT = """The current rule leaves a gap that recurs across the reported cases.

Respectfully submitted,

[Name]
"""

STUB_UNPARSEABLE = "import sys\nprint('this is not JSON')\nsys.exit(1)\n"


def build_project(root: Path, draft: str) -> Path:
    """The clean fixture (plan, receipt, four drafts) with its Introduction draft replaced."""
    project = root / "project"
    shutil.copytree(FIXTURE, project)
    (project / INTRO).write_text(draft)
    return project


def set_intent(project: Path, *fields: str) -> None:
    """Add `- **Field**: value` lines to the plan's Writing Intent and re-hash the receipt to match."""
    plan = project / ".planning" / "writing-fixture-plan.md"
    lines = "".join(f"\n- **{f.split(':', 1)[0]}**: {f.split(':', 1)[1].strip()}" for f in fields)
    plan.write_text(plan.read_text().replace("- **Domain**: legal", "- **Domain**: legal" + lines, 1))
    receipt = project / ".planning" / ".state" / "review.json"
    data = json.loads(receipt.read_text())
    data["plan_hash"] = hashlib.sha256(plan.read_bytes()).hexdigest()
    receipt.write_text(json.dumps(data, indent=2) + "\n")


def run_gate(project: Path, engine: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
    argv = ["uv", "run", "python3", str(GATE), "--project", str(project), "--style", "legal"]
    if engine is not None:
        argv += ["--engine", str(engine)]
    base = {k: v for k, v in os.environ.items() if k not in ("WRITING_FINAL", "WRITING_PLACEHOLDERS")}
    return subprocess.run(argv, capture_output=True, text=True, env={**base, **(env or {})})


def advisory_lines(stdout: str, needle: str) -> list[str]:
    return [l for l in stdout.splitlines() if l.startswith("advisory (soft):") and needle in l]


def main() -> int:
    results: list[tuple[str, bool, str]] = []

    def check(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        # 1 — a hard span blocks.
        hard_project = build_project(root / "hard", HARD_DRAFT)
        proc = run_gate(hard_project)
        check(
            "a hard span exits non-zero",
            proc.returncode != 0
            and "PROSE-HARD: BLOCKED" in proc.stdout
            and "BLOCKING (hard):" in proc.stdout,
            f"exit={proc.returncode} blocked={'PROSE-HARD: BLOCKED' in proc.stdout} "
            f"hard_line={'BLOCKING (hard):' in proc.stdout}",
        )

        # 2 — soft only passes, and the advisory is still printed.
        soft_project = build_project(root / "soft", SOFT_DRAFT)
        proc = run_gate(soft_project)
        check(
            "a soft-only document exits 0 with the advisory printed",
            proc.returncode == 0
            and "advisory (soft):" in proc.stdout
            and "PROSE-HARD: clean" in proc.stdout,
            f"exit={proc.returncode} advisory={'advisory (soft):' in proc.stdout} "
            f"clean={'PROSE-HARD: clean' in proc.stdout}",
        )

        # 3 — a missing engine is a defect, not a pass.
        proc = run_gate(soft_project, engine=root / "no-such-engine.py")
        check(
            "a missing engine exits non-zero",
            proc.returncode != 0 and "GATE DEFECT" in proc.stdout,
            f"exit={proc.returncode} defect={'GATE DEFECT' in proc.stdout}",
        )

        # 4 — output that cannot be parsed for severity is UNCHECKED, never clean.
        stub = root / "stub-engine.py"
        stub.write_text(STUB_UNPARSEABLE)
        proc = run_gate(soft_project, engine=stub)
        check(
            "unparseable output exits non-zero",
            proc.returncode != 0 and "GATE DEFECT" in proc.stdout,
            f"exit={proc.returncode} defect={'GATE DEFECT' in proc.stdout}",
        )

        # 5 — a planned draft that is absent fails the gate; the present ones cannot carry it.
        gap_project = build_project(root / "gap", SOFT_DRAFT)
        (gap_project / CONCLUSION).unlink()
        proc = run_gate(gap_project)
        check(
            "a planned draft that is absent exits non-zero",
            proc.returncode != 0 and CONCLUSION in proc.stdout,
            f"exit={proc.returncode} named={CONCLUSION in proc.stdout}",
        )

        # 6 — the draft set is the section index's: a plan it rejects yields no sections, which is a defect.
        bad_project = build_project(root / "badplan", SOFT_DRAFT)
        plan = bad_project / ".planning" / "writing-fixture-plan.md"
        plan.write_text(plan.read_text().replace("# ", "# Tampered ", 1))
        proc = run_gate(bad_project)
        check(
            "a plan the section index rejects exits non-zero",
            proc.returncode != 0 and "GATE DEFECT" in proc.stdout,
            f"exit={proc.returncode} defect={'GATE DEFECT' in proc.stdout}",
        )

        # 7 (a) — a placeholder in a drafting round (no Stage) is advisory: printed, not blocking.
        ph_project = build_project(root / "ph-draft", PLACEHOLDER_DRAFT)
        proc = run_gate(ph_project)
        check(
            "a placeholder with no Stage is advisory and exits 0",
            proc.returncode == 0
            and advisory_lines(proc.stdout, "placeholder")
            and "BLOCKING (hard):" not in proc.stdout
            and "PROSE-HARD: clean" in proc.stdout,
            f"exit={proc.returncode} advisory={bool(advisory_lines(proc.stdout, 'placeholder'))} "
            f"blocking={'BLOCKING (hard):' in proc.stdout}",
        )

        # 8 (b) — the same placeholder on a final pass blocks.
        final_project = build_project(root / "ph-final", PLACEHOLDER_DRAFT)
        set_intent(final_project, "Stage: final")
        proc = run_gate(final_project)
        check(
            "a placeholder with Stage: final blocks",
            proc.returncode == 1 and "PROSE-HARD: BLOCKED" in proc.stdout and "placeholder" in proc.stdout,
            f"exit={proc.returncode} blocked={'PROSE-HARD: BLOCKED' in proc.stdout}",
        )

        # 9 (c) — a declared placeholder is never reported, even on a final pass.
        declared_project = build_project(root / "ph-declared", PLACEHOLDER_DRAFT)
        set_intent(declared_project, "Stage: final", "Placeholders: `[Name]`")
        proc = run_gate(declared_project)
        check(
            "a declared placeholder on a final pass exits 0 and is not printed",
            proc.returncode == 0 and "[Name]" not in proc.stdout and "PROSE-HARD: clean" in proc.stdout,
            f"exit={proc.returncode} printed={'[Name]' in proc.stdout}",
        )

        # 10 (d) — env WRITING_FINAL=1 makes a final pass with no plan Stage.
        proc = run_gate(ph_project, env={"WRITING_FINAL": "1"})
        check(
            "WRITING_FINAL=1 with no plan Stage blocks a placeholder",
            proc.returncode == 1 and "PROSE-HARD: BLOCKED" in proc.stdout,
            f"exit={proc.returncode} blocked={'PROSE-HARD: BLOCKED' in proc.stdout}",
        )

        # 11 (e) — an unreadable stage or declaration is a defect, never clean.
        bad_stage = build_project(root / "ph-polished", PLACEHOLDER_DRAFT)
        set_intent(bad_stage, "Stage: polished")
        proc = run_gate(bad_stage)
        check(
            "Stage: polished is a gate defect",
            proc.returncode == 2 and "GATE DEFECT" in proc.stdout,
            f"exit={proc.returncode} defect={'GATE DEFECT' in proc.stdout}",
        )
        proc = run_gate(ph_project, env={"WRITING_PLACEHOLDERS": "[Name]"})
        check(
            "WRITING_PLACEHOLDERS that is not JSON is a gate defect",
            proc.returncode == 2 and "GATE DEFECT" in proc.stdout,
            f"exit={proc.returncode} defect={'GATE DEFECT' in proc.stdout}",
        )

        # 12 (f) — a non-placeholder hard span still blocks a drafting round; the placeholder stays advisory.
        mixed_project = build_project(root / "ph-mixed", HARD_DRAFT + "\n[Name]\n")
        set_intent(mixed_project, "Stage: draft")
        proc = run_gate(mixed_project)
        check(
            "a non-placeholder hard span blocks a drafting round",
            proc.returncode == 1
            and "PROSE-HARD: BLOCKED" in proc.stdout
            and "stands-as-testament" in proc.stdout
            and advisory_lines(proc.stdout, "placeholder"),
            f"exit={proc.returncode} blocked={'PROSE-HARD: BLOCKED' in proc.stdout} "
            f"placeholder_advisory={bool(advisory_lines(proc.stdout, 'placeholder'))}",
        )

    passed = sum(1 for _, ok, _ in results if ok)
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}  [{detail}]")
    print(f"\n{passed} passed, {len(results) - passed} failed")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
