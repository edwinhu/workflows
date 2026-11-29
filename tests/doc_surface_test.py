"""doc-surface core: a plan goes out as a doc view and comes back without touching its dispatch block.

Every case copies a real plan (tests/fixtures/doc-surface/, copied verbatim from the main checkout's
.planning/) into a tmp dir, points TMPDIR at another tmp dir, and drives the real CLI. The work dir is
$TMPDIR/doc-surface/<plan stem>/. The approval binding is the spec hash work-dispatch.sh computes, so
every case that must keep it computes it with that script, before and after.

Run: uv run --with pytest --with pytest-xdist --with lxml python3 -m pytest -q tests/doc_surface_test.py
"""

from __future__ import annotations

import difflib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
DOC_SURFACE = ROOT / "scripts" / "lib" / "doc_surface.py"
DISPATCH = ROOT / "skills" / "work" / "scripts" / "work-dispatch.sh"
FIXTURES = ROOT / "tests" / "fixtures" / "doc-surface"
GENERATED = "## Tasks (generated from the dispatch block — read-only)"

# Per fixture: a line of prose present exactly once, the doc reviewer's edit of it, a second
# reviewer edit of it (for the conflict), and a far-away prose line for a non-overlapping local edit.
CASES = {
    "1015-project-cmd-no-baseline": {
        "line": "Fix: legcount_cmd runs its command with WORK_RUN_BASELINE unset. Every legcount_cmd caller runs a",
        "theirs": "Fix: legcount_cmd runs each project command with WORK_RUN_BASELINE unset. Every legcount_cmd caller runs a",
        "mine": "Fix: legcount_cmd clears WORK_RUN_BASELINE before it runs. Every legcount_cmd caller runs a",
        "far": "work-checks.sh exports WORK_RUN_BASELINE (the run's baseline tree sha) to every mechanical check, so",
        "far_mine": "work-checks.sh exports WORK_RUN_BASELINE (the baseline tree sha of the run) to every mechanical check, so",
    },
    "1124-terse-wake": {
        "line": None,  # resolved from the file: the "Round 1 (lens" paragraph, one line
        "prefix": "Round 1 (lens, plan-routed):",
        "far_prefix": "Eddy (assistant session, 2026-11-24):",
    },
}


def fixture_case(stem: str) -> dict:
    case = dict(CASES[stem])
    text = (FIXTURES / f"{stem}.md").read_text()
    if case.get("line") is None:
        (line,) = [ln for ln in text.splitlines() if ln.startswith(case["prefix"])]
        (far,) = [ln for ln in text.splitlines() if ln.startswith(case["far_prefix"])]
        case.update(line=line, theirs=line + " The doc reviewer added this sentence.",
                    mine=line + " A local edit added this other sentence.",
                    far=far, far_mine=far + " Local addition far away.")
    assert text.count(case["line"]) == 1 and text.count(case["far"]) == 1
    return case


@pytest.fixture
def env(tmp_path):
    tmpdir = tmp_path / "tmpdir"
    tmpdir.mkdir()
    e = dict(os.environ)
    e["TMPDIR"] = str(tmpdir)
    return e


def place(tmp_path: Path, stem: str) -> Path:
    plans = tmp_path / "plans"
    plans.mkdir(exist_ok=True)
    plan = plans / f"{stem}.md"
    shutil.copyfile(FIXTURES / f"{stem}.md", plan)
    return plan


def run(env, *args, stdin: str | None = None):
    return subprocess.run([sys.executable, str(DOC_SURFACE), *map(str, args)], capture_output=True,
                          text=True, env=env, input=stdin, check=False, timeout=60)


def spec_hash(plan: Path) -> str:
    r = subprocess.run(["bash", str(DISPATCH), "--spec-hash", str(plan)], capture_output=True, text=True,
                       check=False, timeout=60)
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


def frontmatter(text: str) -> str:
    m = re.match(r"---\n.*?\n---\n", text, re.S)
    assert m, "plan has no frontmatter"
    return m.group(0)


def dispatch_block(text: str) -> str:
    m = re.search(r"<!--\s*work:dispatch.*?-->", text, re.S)
    assert m, "plan has no dispatch block"
    return m.group(0)


def workdir(env, plan: Path) -> Path:
    return Path(env["TMPDIR"]) / "doc-surface" / plan.stem


def render(env, plan: Path) -> str:
    r = run(env, "render-plan", plan)
    assert r.returncode == 0, f"render-plan exit {r.returncode}: {r.stderr}"
    return r.stdout


def push_and_base(env, tmp_path: Path, plan: Path) -> str:
    """render-plan, then set-base with the rendered text as the doc's first export."""
    rendered = render(env, plan)
    first = tmp_path / "first-export.md"
    first.write_text(rendered)
    r = run(env, "set-base", plan, first)
    assert r.returncode == 0, f"set-base exit {r.returncode}: {r.stderr}"
    return rendered


def pull(env, tmp_path: Path, plan: Path, theirs: str):
    latest = tmp_path / "latest-export.md"
    latest.write_text(theirs)
    return run(env, "pull-plan", plan, latest)


# ---------------------------------------------------------------------------------- (a) render


@pytest.mark.parametrize("stem", sorted(CASES))
def test_render_plan_drops_frontmatter_and_block_and_adds_the_generated_tasks(env, tmp_path, stem):
    plan = place(tmp_path, stem)
    before = plan.read_bytes()
    out = render(env, plan)
    assert not out.startswith("---")
    assert "workflow: dev" not in out
    assert "work:dispatch" not in out
    assert '"runId"' not in out
    title = next(ln for ln in before.decode().splitlines() if ln.startswith("# "))
    assert title in out.splitlines()
    lines = out.splitlines()
    assert GENERATED in lines
    section = "\n".join(lines[lines.index(GENERATED) + 1:])
    ids = re.findall(r'"id":\s*"([^"]+)"', dispatch_block(before.decode()))
    assert ids
    for tid in ids:
        assert re.search(rf"\|\s*{re.escape(tid)}\s*\|", section), f"task {tid} missing from generated table"
    assert plan.read_bytes() == before
    assert (workdir(env, plan) / "meta.json").is_file()


# ------------------------------------------------------------------------- (b) unedited round trip


@pytest.mark.parametrize("stem", sorted(CASES))
def test_unedited_round_trip_is_unchanged_and_byte_identical(env, tmp_path, stem):
    plan = place(tmp_path, stem)
    before = plan.read_bytes()
    rendered = push_and_base(env, tmp_path, plan)
    assert (workdir(env, plan) / "base.md").is_file()
    r = pull(env, tmp_path, plan, rendered)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "unchanged"
    assert plan.read_bytes() == before


def test_trailing_whitespace_and_final_newlines_do_not_count_as_edits(env, tmp_path):
    plan = place(tmp_path, "1015-project-cmd-no-baseline")
    before = plan.read_bytes()
    rendered = push_and_base(env, tmp_path, plan)
    theirs = "\n".join(ln + "  " for ln in rendered.rstrip("\n").splitlines()) + "\n\n\n"
    r = pull(env, tmp_path, plan, theirs)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "unchanged"
    assert plan.read_bytes() == before


# ------------------------------------------------------------------------- (c) applied prose edit


@pytest.mark.parametrize("stem", sorted(CASES))
def test_doc_paragraph_edit_is_applied_and_the_block_is_untouched(env, tmp_path, stem):
    case = fixture_case(stem)
    plan = place(tmp_path, stem)
    before = plan.read_text()
    hash_before = spec_hash(plan)
    rendered = push_and_base(env, tmp_path, plan)
    assert rendered.count(case["line"]) == 1
    r = pull(env, tmp_path, plan, rendered.replace(case["line"], case["theirs"]))
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "applied"
    after = plan.read_text()
    assert case["theirs"] in after.splitlines()
    assert case["line"] not in after.splitlines()
    assert GENERATED not in after
    assert frontmatter(after) == frontmatter(before)
    assert dispatch_block(after) == dispatch_block(before)
    assert spec_hash(plan) == hash_before


def test_non_overlapping_local_and_doc_edits_merge_cleanly(env, tmp_path):
    stem = "1015-project-cmd-no-baseline"
    case = fixture_case(stem)
    plan = place(tmp_path, stem)
    hash_before = spec_hash(plan)
    rendered = push_and_base(env, tmp_path, plan)
    plan.write_text(plan.read_text().replace(case["far"], case["far_mine"]))
    local = plan.read_text()
    r = pull(env, tmp_path, plan, rendered.replace(case["line"], case["theirs"]))
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "applied"
    after = plan.read_text()
    assert case["theirs"] in after.splitlines()
    assert case["far_mine"] in after.splitlines()
    assert "<<<<<<<" not in after
    assert frontmatter(after) == frontmatter(local)
    assert dispatch_block(after) == dispatch_block(local)
    assert spec_hash(plan) == hash_before


def test_real_exporter_reformatting_of_untouched_text_never_reaches_the_plan(env, tmp_path):
    """Real Claude Docs exports (fixtures *.claude-docs-*.md) escape `_`, pad table separators and join
    consecutive lines; only the one paragraph the user edited may change in the plan."""
    stem = "1124-terse-wake"
    plan = place(tmp_path, stem)
    before = plan.read_text()
    hash_before = spec_hash(plan)
    render(env, plan)
    r = run(env, "set-base", plan, FIXTURES / f"{stem}.claude-docs-base.md")
    assert r.returncode == 0, f"set-base exit {r.returncode}: {r.stderr}"
    r = run(env, "pull-plan", plan, FIXTURES / f"{stem}.claude-docs-edited.md")
    assert r.returncode == 0, f"pull-plan exit {r.returncode}: {r.stdout}{r.stderr}"
    after = plan.read_text()
    assert "Paths stay full and absolute." in after

    old, new = before.splitlines(), after.splitlines()
    changed = [op for op in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes()
               if op[0] != "equal"]
    assert len(changed) == 1, "\n".join(difflib.unified_diff(old, new, lineterm="", n=0))
    tag, i1, i2, j1, j2 = changed[0]
    assert (tag, i2 - i1, j2 - j1) == ("replace", 1, 1), changed
    assert old[i1].startswith("Eddy (assistant session, 2026-11-24):") and "Paths stay full." in old[i1]
    assert "Paths stay full and absolute." in new[j1]

    assert "|---|---|---|---|" in new
    sizing = new[new.index("## Run sizing") + 1:][:4]
    assert [ln.split(":")[0] for ln in sizing] == ["Review lens", "Mechanical checks", "Rule checks",
                                                   "Test-first"]
    outside = new[:j1] + new[j1 + 1:]
    assert not any("HEAD\\_" in ln for ln in outside)
    assert frontmatter(after) == frontmatter(before)
    assert dispatch_block(after) == dispatch_block(before)
    assert spec_hash(plan) == hash_before


def test_an_edited_line_drops_exporter_escapes_only_for_tokens_the_plan_already_has(env, tmp_path):
    """The exporter writes `HEAD\\_FILES` for the plan's `HEAD_FILES`; carrying the edited paragraph must not
    leak that escape into the plan. A `\\*x\\*` the reviewer typed is new text, not an exporter escape of a
    plan token, so it stays as typed."""
    stem = "1124-terse-wake"
    plan = place(tmp_path, stem)
    before = plan.read_text()
    assert "(HEAD_FILES/HEAD_LINES" in before and "*x*" not in before
    hash_before = spec_hash(plan)
    render(env, plan)
    r = run(env, "set-base", plan, FIXTURES / f"{stem}.claude-docs-base.md")
    assert r.returncode == 0, f"set-base exit {r.returncode}: {r.stderr}"
    edited = (FIXTURES / f"{stem}.claude-docs-edited.md").read_text().splitlines()
    (k,) = [i for i, ln in enumerate(edited) if "Paths stay full and absolute." in ln]
    assert "(HEAD\\_FILES/HEAD\\_LINES" in edited[k]
    edited[k] += " Mark \\*x\\* here."
    latest = tmp_path / "latest-export.md"
    latest.write_text("\n".join(edited) + "\n")
    r = run(env, "pull-plan", plan, latest)
    assert r.returncode == 0, f"pull-plan exit {r.returncode}: {r.stdout}{r.stderr}"
    assert r.stdout.strip() == "applied"
    after = plan.read_text()
    (line,) = [ln for ln in after.splitlines() if "Paths stay full and absolute." in ln]
    assert "(HEAD_FILES/HEAD_LINES excerpts" in line, line
    assert "HEAD\\_" not in after
    assert "Mark \\*x\\* here." in line, line
    assert dispatch_block(after) == dispatch_block(before)
    assert spec_hash(plan) == hash_before


# --------------------------------------------------------------------- (d) same-paragraph conflict


@pytest.mark.parametrize("stem", sorted(CASES))
def test_same_paragraph_edited_both_sides_conflicts_and_leaves_the_plan(env, tmp_path, stem):
    case = fixture_case(stem)
    plan = place(tmp_path, stem)
    rendered = push_and_base(env, tmp_path, plan)
    plan.write_text(plan.read_text().replace(case["line"], case["mine"]))
    local = plan.read_bytes()
    r = pull(env, tmp_path, plan, rendered.replace(case["line"], case["theirs"]))
    assert r.returncode == 1, f"exit {r.returncode}: {r.stdout}{r.stderr}"
    assert plan.read_bytes() == local
    merged = workdir(env, plan) / "merged.md"
    assert merged.is_file()
    text = merged.read_text()
    assert "<<<<<<<" in text and ">>>>>>>" in text
    assert case["mine"] in text and case["theirs"] in text


# ------------------------------------------------------------------- (e) generated section edited


@pytest.mark.parametrize("stem", sorted(CASES))
def test_edit_inside_the_generated_tasks_section_is_refused(env, tmp_path, stem):
    plan = place(tmp_path, stem)
    before = plan.read_bytes()
    rendered = push_and_base(env, tmp_path, plan)
    lines = rendered.splitlines()
    start = lines.index(GENERATED)
    row = next(i for i in range(start + 1, len(lines)) if re.search(r"\|\s*T1\s*\|", lines[i]))
    lines[row] = lines[row] + " edited in the doc"
    r = pull(env, tmp_path, plan, "\n".join(lines) + "\n")
    assert r.returncode == 1, f"exit {r.returncode}: {r.stdout}{r.stderr}"
    assert re.search(r"task", r.stdout + r.stderr, re.I), r.stdout + r.stderr
    assert plan.read_bytes() == before
    merged = workdir(env, plan) / "merged.md"
    assert not merged.exists() or "<<<<<<<" not in merged.read_text()


# ---------------------------------------------------------------------------------- (f) stamp


@pytest.mark.parametrize("stem", sorted(CASES))
def test_stamp_sets_frontmatter_keys_and_keeps_everything_else(env, tmp_path, stem):
    plan = place(tmp_path, stem)
    before = plan.read_text()
    hash_before = spec_hash(plan)
    r = run(env, "stamp", plan, "surface=claude-docs", "surfaceDoc=abc")
    assert r.returncode == 0, r.stderr
    after = plan.read_text()
    fm = frontmatter(after).splitlines()
    assert "workflow: dev" in fm
    assert "surface: claude-docs" in fm
    assert "surfaceDoc: abc" in fm
    assert after[len(frontmatter(after)):] == before[len(frontmatter(before)):]
    assert spec_hash(plan) == hash_before


def test_stamp_creates_frontmatter_when_absent(env, tmp_path):
    plan = place(tmp_path, "1124-terse-wake")
    body = plan.read_text()[len(frontmatter(plan.read_text())):]
    plan.write_text(body)
    hash_before = spec_hash(plan)
    r = run(env, "stamp", plan, "surface=m365")
    assert r.returncode == 0, r.stderr
    after = plan.read_text()
    assert "surface: m365" in frontmatter(after).splitlines()
    assert after[len(frontmatter(after)):] == body
    assert spec_hash(plan) == hash_before


# ------------------------------------------------------------------ (g) writes only the plan + temp


def git_status() -> str:
    return subprocess.run(["git", "-C", str(ROOT), "status", "--porcelain", "--untracked-files=all"],
                          capture_output=True, text=True, check=True).stdout


def test_round_trip_writes_nothing_beside_the_plan_or_in_the_repo(env, tmp_path):
    stem = "1015-project-cmd-no-baseline"
    case = fixture_case(stem)
    plan = place(tmp_path, stem)
    repo_before = git_status()
    rendered = render(env, plan)
    exports = tmp_path / "exports"
    exports.mkdir()
    (exports / "first.md").write_text(rendered)
    (exports / "latest.md").write_text(rendered.replace(case["line"], case["theirs"]))
    assert run(env, "set-base", plan, exports / "first.md").returncode == 0
    r = run(env, "pull-plan", plan, exports / "latest.md")
    assert r.returncode == 0, r.stderr
    assert run(env, "stamp", plan, "surface=claude-docs", "surfaceDoc=abc").returncode == 0
    assert sorted(p.name for p in plan.parent.iterdir()) == [plan.name]
    assert git_status() == repo_before
    wd = workdir(env, plan)
    assert (wd / "base.md").is_file() and (wd / "meta.json").is_file()


# ------------------------------------------------------------------------------- usage errors


def test_plan_without_a_dispatch_block_exits_2(env, tmp_path):
    plan = place(tmp_path, "1124-terse-wake")
    text = plan.read_text()
    plan.write_text(text.replace(dispatch_block(text), ""))
    before = plan.read_bytes()
    r = run(env, "render-plan", plan)
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
    r = run(env, "stamp", plan, "surface=m365")
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
    assert plan.read_bytes() == before


def test_unknown_subcommand_exits_2(env):
    r = run(env, "frobnicate")
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
