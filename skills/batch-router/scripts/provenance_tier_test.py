"""Red/contract tests for large-run tiering and SKILL.md wiring (T2). No network."""

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pymupdf

HERE = Path(__file__).resolve().parent
SKILLS = HERE.parents[1]
SCRIPT = HERE / "verify_provenance.py"


def _load_module(path: Path, name: str):
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


vp = _load_module(SCRIPT, "verify_provenance")


def _require_script() -> Path:
    assert SCRIPT.is_file(), f"missing implementation script: {SCRIPT}"
    return SCRIPT


def _require_attr(attr: str):
    assert vp is not None, f"missing implementation module: {SCRIPT}"
    assert hasattr(vp, attr), f"missing attribute {attr!r} on {SCRIPT.name}"
    return getattr(vp, attr)


def _make_pdf(path: Path, n_pages: int) -> Path:
    doc = pymupdf.open()
    for i in range(1, n_pages + 1):
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 72), f"Example Growth Fund page {i}", fontsize=11)
    doc.save(path)
    doc.close()
    return path


def _run_cli(*args: str):
    script = _require_script()
    proc = subprocess.run(
        [sys.executable, str(script), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    parsed = json.loads(proc.stdout) if proc.stdout.strip() else None
    return proc, parsed


def test_large_run_constant():
    large_run = _require_attr("LARGE_RUN")
    assert large_run == {"docs": 10, "pages": 100}


def test_provenance_tier_boundaries():
    provenance_tier = _require_attr("provenance_tier")
    assert provenance_tier(10, 100) == "full"
    assert provenance_tier(1, 1) == "full"
    assert provenance_tier(11, 11) == "light"
    assert provenance_tier(11, 100) == "light"
    assert provenance_tier(1, 101) == "light"
    assert provenance_tier(10, 101) == "light"
    assert provenance_tier(11, 100, opt_in=True) == "full"
    assert provenance_tier(10, 101, opt_in=True) == "full"


def test_tier_cli_eleven_txt_files_is_light_and_opt_in_is_full(tmp_path):
    root = tmp_path / "many"
    root.mkdir()
    for i in range(11):
        (root / f"doc_{i:02d}.txt").write_text(f"Example Growth Fund document {i}\n", encoding="utf-8")

    proc, data = _run_cli("tier", "--source-root", str(root))
    assert proc.returncode == 0, proc.stderr
    assert data["tier"] == "light"
    assert data["docs"] == 11
    assert data["pages"] == 11
    assert data["thresholds"] == {"docs": 10, "pages": 100}

    proc_opt, data_opt = _run_cli("tier", "--source-root", str(root), "--opt-in")
    assert proc_opt.returncode == 0, proc_opt.stderr
    assert data_opt["tier"] == "full"


def test_tier_cli_two_pdfs_three_pages_is_full(tmp_path):
    root = tmp_path / "small"
    nested = root / "sub"
    nested.mkdir(parents=True)
    _make_pdf(root / "a.pdf", 1)
    _make_pdf(nested / "b.pdf", 2)

    count_sources = _require_attr("count_sources")
    assert count_sources(root) == (2, 3)

    proc, data = _run_cli("tier", "--source-root", str(root))
    assert proc.returncode == 0, proc.stderr
    assert data["tier"] == "full"
    assert data["docs"] == 2
    assert data["pages"] == 3
    assert data["thresholds"] == {"docs": 10, "pages": 100}


def test_verify_light_tier_passes_fabricated_field_and_fails_bad_page(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", 2)

    valid_page_rec = {
        "assets_musd": 9999.0,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 2,
            "fields": {
                "assets_musd": {"target_text": "completely fabricated text"},
            },
        },
    }
    in_ok = tmp_path / "ok.jsonl"
    in_ok.write_text(json.dumps(valid_page_rec) + "\n", encoding="utf-8")
    out_ok = tmp_path / "ok_out.jsonl"

    proc_ok, summary_ok = _run_cli(
        "verify",
        "--records",
        str(in_ok),
        "--source-root",
        str(sources),
        "--out",
        str(out_ok),
        "--tier",
        "light",
    )
    assert proc_ok.returncode == 0, proc_ok.stderr
    assert summary_ok["tier"] == "light"
    assert summary_ok["verified"] == 1
    assert summary_ok["rejected"] == 0

    bad_page_rec = {
        "assets_musd": 10.0,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 5,
            "fields": {},
        },
    }
    in_bad = tmp_path / "bad.jsonl"
    in_bad.write_text(json.dumps(bad_page_rec) + "\n", encoding="utf-8")
    out_bad = tmp_path / "bad_out.jsonl"

    proc_bad, summary_bad = _run_cli(
        "verify",
        "--records",
        str(in_bad),
        "--source-root",
        str(sources),
        "--out",
        str(out_bad),
        "--tier",
        "light",
    )
    assert proc_bad.returncode == 1
    assert summary_bad["tier"] == "light"
    assert summary_bad["verified"] == 0
    assert summary_bad["rejected"] == 1


def test_verify_auto_tier_on_eleven_docs_reports_light(tmp_path):
    sources = tmp_path / "corpus"
    sources.mkdir()
    for i in range(11):
        (sources / f"doc_{i:02d}.txt").write_text(f"Example Growth Fund filing {i}\n", encoding="utf-8")

    rec = {
        "fund": "Example Growth Fund",
        "provenance": {
            "file_path": "doc_00.txt",
            "fields": {
                "fund": {"target_text": "text that does not exist in light mode"},
            },
        },
    }
    in_path = tmp_path / "in.jsonl"
    in_path.write_text(json.dumps(rec) + "\n", encoding="utf-8")
    out_path = tmp_path / "out.jsonl"

    proc, summary = _run_cli(
        "verify",
        "--records",
        str(in_path),
        "--source-root",
        str(sources),
        "--out",
        str(out_path),
    )
    assert proc.returncode == 0, proc.stderr
    assert summary["tier"] == "light"
    assert summary["docs"] == 11
    assert summary["pages"] == 11
    assert summary["verified"] == 1
    assert summary["rejected"] == 0


def test_skill_docs_name_verifier_and_large_run():
    for rel in ("batch-router/SKILL.md", "ds/SKILL.md"):
        skill_path = SKILLS / rel
        assert skill_path.is_file(), f"missing skill file: {skill_path}"
        text = skill_path.read_text(encoding="utf-8")
        assert "verify_provenance.py" in text, f"{rel} does not name verify_provenance.py"
        assert "LARGE_RUN" in text, f"{rel} does not name LARGE_RUN"
