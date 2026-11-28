"""writing_receipt.py rewrites .planning/ACTIVE_WORKFLOW.md; a `Bench URL:` line already in it survives.

The Bench URL is recorded by the writing skill after the receipt shim first runs; a later receipt write
must not drop it, and a cursor that never had one must not gain one.

Run: uv run --with pytest --with pytest-xdist --with lxml python3 -m pytest -q tests/writing_receipt_bench_test.py
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RECEIPT = ROOT / "skills" / "writing" / "scripts" / "writing_receipt.py"
sys.path.insert(0, str(RECEIPT.parent / "lib"))
from plan_hash import plan_hash  # noqa: E402

BENCH = "Bench URL: https://claude.ai/artifact/x"


def project_with_plan(tmp_path: Path) -> tuple[Path, Path]:
    project = tmp_path / "proj"
    planning = project / ".planning"
    planning.mkdir(parents=True)
    plan = planning / "brisk-writing-plan.md"
    plan.write_text("---\nworkflow: writing\n---\n\n# Draft Part II\n\nDomain: legal\n")
    return project, plan


def write_receipt(project: Path, plan: Path):
    return subprocess.run(
        [sys.executable, str(RECEIPT), "--project", str(project), "--plan", str(plan),
         "--plan-hash", plan_hash(plan.read_bytes()), "--approved-session", "sess-user",
         "--reviewer-session", "run-1128", "--domain", "legal"],
        capture_output=True, text=True, check=False, timeout=60,
    )


def test_existing_bench_url_line_survives_a_receipt_write(tmp_path):
    project, plan = project_with_plan(tmp_path)
    active = project / ".planning" / "ACTIVE_WORKFLOW.md"
    active.write_text(f"---\nworkflow: writing\nstyle: legal\n---\n\nold cursor body\n{BENCH}\n")
    r = write_receipt(project, plan)
    assert r.returncode == 0, r.stderr
    text = active.read_text()
    assert BENCH in text.splitlines()
    assert text.count("Bench URL:") == 1
    # the generated cursor is still the one the hooks read
    assert text.startswith("---\nworkflow: writing\nstyle: legal\n---\n")
    assert "old cursor body" not in text
    assert json.loads((project / ".planning" / ".state" / "review.json").read_text())["status"] == "APPROVED"


def test_bench_url_survives_a_second_receipt_write(tmp_path):
    project, plan = project_with_plan(tmp_path)
    active = project / ".planning" / "ACTIVE_WORKFLOW.md"
    active.write_text(f"---\nworkflow: writing\nstyle: legal\n---\n\n{BENCH}\n")
    assert write_receipt(project, plan).returncode == 0
    assert write_receipt(project, plan).returncode == 0
    text = active.read_text()
    assert text.splitlines().count(BENCH) == 1


def test_cursor_without_bench_url_gains_none(tmp_path):
    project, plan = project_with_plan(tmp_path)
    active = project / ".planning" / "ACTIVE_WORKFLOW.md"
    active.write_text("---\nworkflow: writing\nstyle: legal\n---\n\nold cursor body\n")
    r = write_receipt(project, plan)
    assert r.returncode == 0, r.stderr
    assert "Bench URL" not in active.read_text()


def test_fresh_project_gains_no_bench_url(tmp_path):
    project, plan = project_with_plan(tmp_path)
    r = write_receipt(project, plan)
    assert r.returncode == 0, r.stderr
    assert "Bench URL" not in (project / ".planning" / "ACTIVE_WORKFLOW.md").read_text()


def test_write_artifacts_keeps_bench_url(tmp_path):
    spec = importlib.util.spec_from_file_location("writing_receipt_under_test", RECEIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    project = tmp_path / "proj"
    (project / ".planning").mkdir(parents=True)
    active = project / ".planning" / "ACTIVE_WORKFLOW.md"
    active.write_text(f"---\nworkflow: writing\nstyle: econ\n---\n\n{BENCH}\n")
    receipt = {"workflow": "writing", "status": "APPROVED"}
    mod.write_artifacts(project, receipt, "econ")
    assert BENCH in active.read_text().splitlines()
