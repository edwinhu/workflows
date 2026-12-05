"""Red/contract tests for skills/batch-router/scripts/verify_provenance.py (T1). No network."""

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import openpyxl
import pymupdf

HERE = Path(__file__).resolve().parent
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


def _make_pdf(path: Path, pages: list[list[str]]) -> Path:
    """Create a synthetic PDF where each element of `pages` is a list of text lines."""
    doc = pymupdf.open()
    for lines in pages:
        page = doc.new_page(width=612, height=792)
        y = 72
        for line in lines:
            page.insert_text((72, y), line, fontsize=11)
            y += 16
    doc.save(path)
    doc.close()
    return path


def _write_jsonl(path: Path, records: list[dict]) -> Path:
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")
    return path


def _run_verify(records_path: Path, source_root: Path, out_path: Path, *extra: str):
    script = _require_script()
    cmd = [
        sys.executable,
        str(script),
        "verify",
        "--records",
        str(records_path),
        "--source-root",
        str(source_root),
        "--out",
        str(out_path),
        *extra,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    summary = json.loads(proc.stdout) if proc.stdout.strip() else None
    out_records = (
        [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if out_path.is_file()
        else []
    )
    return proc, summary, out_records


def _assert_valid_box(box: dict):
    assert isinstance(box, dict), f"expected box dict, got {box!r}"
    for key in ("x", "y", "width", "height"):
        assert key in box, f"box missing {key!r}: {box!r}"
    assert 0.0 <= box["x"] <= 1.0, box
    assert 0.0 <= box["y"] <= 1.0, box
    assert box["width"] > 0.0, box
    assert box["height"] > 0.0, box
    assert box["x"] + box["width"] <= 1.0 + 1e-6, box
    assert box["y"] + box["height"] <= 1.0 + 1e-6, box


def test_grounded_pdf_field_passes_with_normalized_box(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(
        sources / "report.pdf",
        [
            ["Example Growth Fund Annual Report"],
            ["Total net assets stood at 1,234.5 million at year end."],
        ],
    )
    rec = {
        "assets_musd": 1234.5,
        "fund": "Example Growth Fund",
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 2,
            "fields": {
                "assets_musd": {"target_text": "1,234.5 million", "normalized": 1234.5},
                "fund": {"target_text": "Example Growth Fund", "page_number": 1},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    assert summary["total"] == 1
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert summary["testable"] == 1
    assert summary["grounded_fields"] == 2
    assert summary["ungrounded_field_counts"] == {}
    assert summary["failures"] == []
    assert len(out_records) == 1
    _assert_valid_box(out_records[0]["provenance"]["fields"]["assets_musd"]["box"])
    _assert_valid_box(out_records[0]["provenance"]["fields"]["fund"]["box"])


def test_fabricated_target_text_is_rejected_and_names_field(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", [["Example Growth Fund reported 1,234.5 million in assets."]])
    rec = {
        "assets_musd": 9999.0,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {
                "assets_musd": {"target_text": "9,999.0 million", "normalized": 9999.0},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 1
    assert summary["total"] == 1
    assert summary["verified"] == 0
    assert summary["rejected"] == 1
    assert summary["testable"] == 0
    assert out_records == []
    assert len(summary["failures"]) == 1
    assert summary["failures"][0]["index"] == 1
    assert "assets_musd" in summary["failures"][0]["reason"]


def test_correct_text_on_wrong_page_is_rejected(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(
        sources / "report.pdf",
        [
            ["Example Growth Fund Cover Page"],
            ["Net assets equaled 1,234.5 million."],
        ],
    )
    rec = {
        "assets_musd": 1234.5,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {
                "assets_musd": {"target_text": "1,234.5 million"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 1
    assert summary["verified"] == 0
    assert summary["rejected"] == 1
    assert out_records == []
    assert summary["failures"][0]["index"] == 1
    assert "assets_musd" in summary["failures"][0]["reason"]


def test_missing_file_is_rejected(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    rec = {
        "fund": "Example Growth Fund",
        "provenance": {
            "file_path": "does_not_exist.pdf",
            "page_number": 1,
            "fields": {
                "fund": {"target_text": "Example Growth Fund"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 1
    assert summary["verified"] == 0
    assert summary["rejected"] == 1
    assert out_records == []
    assert len(summary["failures"]) == 1
    assert summary["failures"][0]["index"] == 1


def test_xlsx_cell_match_gains_cell_and_wrong_value_is_rejected(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Summary"
    ws.append(["fund", "assets_musd", "expense_ratio"])
    ws.append(["Example Growth Fund", "1,234.5", "0.45%"])
    ws.append(["Example Value Fund", "567.8", "0.32%"])
    wb.save(sources / "metrics.xlsx")

    good = {
        "fund": "Example Value Fund",
        "assets_musd": 567.8,
        "provenance": {
            "file_path": "metrics.xlsx",
            "table_locator": {"sheet_name": "Summary", "row_index": 1},
            "fields": {
                "fund": {
                    "target_text": "Example Value Fund",
                    "table_locator": {"sheet_name": "Summary", "row_index": 1, "column": "fund"},
                },
                "assets_musd": {"target_text": "567.8", "normalized": 567.8},
            },
        },
    }
    in_good = _write_jsonl(tmp_path / "good.jsonl", [good])
    out_good = tmp_path / "good_out.jsonl"
    proc, summary, out_records = _run_verify(in_good, sources, out_good)
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert len(out_records) == 1
    assert out_records[0]["provenance"]["fields"]["fund"]["cell"] == {
        "sheet_name": "Summary",
        "row_index": 1,
        "column": "fund",
    }
    assert out_records[0]["provenance"]["fields"]["assets_musd"]["cell"] == {
        "sheet_name": "Summary",
        "row_index": 1,
        "column": "assets_musd",
    }

    bad = {
        "assets_musd": 999.9,
        "provenance": {
            "file_path": "metrics.xlsx",
            "table_locator": {"sheet_name": "Summary", "row_index": 0, "column": "assets_musd"},
            "fields": {
                "assets_musd": {"target_text": "999.9", "normalized": 999.9},
            },
        },
    }
    in_bad = _write_jsonl(tmp_path / "bad.jsonl", [bad])
    out_bad = tmp_path / "bad_out.jsonl"
    proc_b, summary_b, out_records_b = _run_verify(in_bad, sources, out_bad)
    assert proc_b.returncode == 1
    assert summary_b["rejected"] == 1
    assert out_records_b == []
    assert "assets_musd" in summary_b["failures"][0]["reason"]


def test_csv_locator_match_passes(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    (sources / "holdings.csv").write_text(
        "fund,ticker,weight_pct\n"
        "Example Growth Fund,EXGF,12.5%\n"
        "Example Value Fund,EXVF,8.2%\n",
        encoding="utf-8",
    )
    rec = {
        "ticker": "EXVF",
        "weight_pct": "8.2%",
        "provenance": {
            "file_path": "holdings.csv",
            "table_locator": {"row_index": 1},
            "fields": {
                "ticker": {"target_text": "EXVF"},
                "weight_pct": {
                    "target_text": "8.2%",
                    "table_locator": {"row_index": 1, "column": "weight_pct"},
                },
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert len(out_records) == 1
    ticker_cell = out_records[0]["provenance"]["fields"]["ticker"]["cell"]
    weight_cell = out_records[0]["provenance"]["fields"]["weight_pct"]["cell"]
    assert ticker_cell["row_index"] == 1 and ticker_cell["column"] == "ticker"
    assert weight_cell["row_index"] == 1 and weight_cell["column"] == "weight_pct"


def test_txt_quote_passes_and_gains_line(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    (sources / "notes.txt").write_text(
        "Header line for Example Growth Fund.\n"
        "The management fee is 0.45% per annum.\n"
        "Closing remarks.\n",
        encoding="utf-8",
    )
    rec = {
        "fee": "0.45%",
        "provenance": {
            "file_path": "notes.txt",
            "fields": {
                "fee": {"target_text": "management fee is 0.45% per annum"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert len(out_records) == 1
    assert out_records[0]["provenance"]["fields"]["fee"]["line"] == 2


def test_pdf_line_break_and_hyphenated_break_ground(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(
        sources / "wrapped.pdf",
        [
            [
                "Example Growth Fund disclosed executive",
                "compen-",
                "sation of 4.2 million.",
            ]
        ],
    )
    rec = {
        "comp_text": "disclosed executive compensation of 4.2 million",
        "provenance": {
            "file_path": "wrapped.pdf",
            "page_number": 1,
            "fields": {
                "comp_text": {"target_text": "disclosed executive compensation of 4.2 million"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    _assert_valid_box(out_records[0]["provenance"]["fields"]["comp_text"]["box"])


def test_normalized_mismatch_is_rejected(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", [["Total net assets stood at 1,234.5 million."]])
    rec = {
        "assets_musd": 1234.5,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {
                "assets_musd": {"target_text": "1,234.5 million", "normalized": 999.0},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 1
    assert summary["verified"] == 0
    assert summary["rejected"] == 1
    assert out_records == []
    assert "assets_musd" in summary["failures"][0]["reason"]


def test_ungrounded_non_null_field_keeps_record_and_exits_1(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", [["Example Growth Fund Annual Report"]])
    rec = {
        "fund": "Example Growth Fund",
        "assets_musd": 1234.5,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {
                "fund": {"target_text": "Example Growth Fund"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 1
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert summary["testable"] == 1
    assert summary["ungrounded_field_counts"] == {"assets_musd": 1}
    assert len(out_records) == 1


def test_all_null_record_is_verified_but_not_testable(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", [["Example Growth Fund Annual Report"]])
    rec = {
        "fund": None,
        "notes": "",
        "is_closed": False,
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {},
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"

    proc, summary, out_records = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    assert summary["total"] == 1
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert summary["testable"] == 0
    assert summary["grounded_fields"] == 0
    assert summary["ungrounded_field_counts"] == {}
    assert len(out_records) == 1


def test_no_extra_files_written_besides_out(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    _make_pdf(sources / "report.pdf", [["Example Growth Fund Annual Report"]])
    rec = {
        "fund": "Example Growth Fund",
        "provenance": {
            "file_path": "report.pdf",
            "page_number": 1,
            "fields": {
                "fund": {"target_text": "Example Growth Fund"},
            },
        },
    }
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    out_path = tmp_path / "out.jsonl"
    before = {p for p in tmp_path.rglob("*") if p.is_file()}

    proc, _, _ = _run_verify(in_path, sources, out_path)
    assert proc.returncode == 0, proc.stderr
    after = {p for p in tmp_path.rglob("*") if p.is_file()}
    assert after == before | {out_path}


def test_library_verify_records_returns_verified_and_summary(tmp_path):
    verify_records = _require_attr("verify_records")
    sources = tmp_path / "sources"
    sources.mkdir()
    (sources / "memo.txt").write_text("Example Growth Fund earned 7.5%.\n", encoding="utf-8")
    rec = {
        "ret": "7.5%",
        "provenance": {
            "file_path": "memo.txt",
            "fields": {"ret": {"target_text": "earned 7.5%"}},
        },
    }
    verified, summary = verify_records([rec], sources, tier="full")
    assert len(verified) == 1
    assert verified[0]["provenance"]["fields"]["ret"]["line"] == 1
    assert summary["verified"] == 1 and summary["rejected"] == 0 and summary["testable"] == 1


# --- --schema: "only these fields" wording never removes provenance ---------

_WIDGET = "The widget board approved a budget of 42 units."
_ONLY_THESE_SCHEMA = {
    "type": "object",
    "description": "Return ONLY these fields. Use EXACT key names. No extra fields.",
    "properties": {"title": {"type": "string"}, "amount": {"type": "integer"}},
    "required": ["title", "amount"],
    "additionalProperties": False,
}


def _schema_fixture(tmp_path, schema, *, extra=None, provenance=True):
    sources = tmp_path / "sources"
    sources.mkdir()
    (sources / "src.txt").write_text(f"Minutes.\n{_WIDGET}\nAdjourned.\n", encoding="utf-8")
    rec = {"title": _WIDGET, "amount": None}
    if provenance:
        rec["provenance"] = {
            "file_path": "src.txt",
            "fields": {"title": {"target_text": _WIDGET}},
        }
    if extra:
        rec.update(extra)
    schema_path = tmp_path / "schema.json"
    schema_path.write_text(json.dumps(schema), encoding="utf-8")
    in_path = _write_jsonl(tmp_path / "in.jsonl", [rec])
    return in_path, sources, tmp_path / "out.jsonl", schema_path


def test_only_these_fields_schema_keeps_provenance_end_to_end(tmp_path):
    in_path, sources, out_path, schema_path = _schema_fixture(tmp_path, _ONLY_THESE_SCHEMA)
    proc, summary, out_records = _run_verify(
        in_path, sources, out_path, "--tier", "full", "--schema", str(schema_path)
    )
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert summary["rejected"] == 0
    assert isinstance(out_records[0].get("provenance"), dict)
    assert out_records[0]["provenance"]["fields"]["title"]["line"] == 2


def test_schema_rejects_key_outside_schema_but_not_provenance(tmp_path):
    in_path, sources, out_path, schema_path = _schema_fixture(
        tmp_path, _ONLY_THESE_SCHEMA, extra={"notes": "x"}
    )
    proc, summary, _ = _run_verify(
        in_path, sources, out_path, "--tier", "full", "--schema", str(schema_path)
    )
    assert proc.returncode == 1, proc.stderr
    assert summary["rejected"] == 1
    reason = summary["failures"][0]["reason"]
    assert "notes" in reason
    assert "provenance" not in reason


def test_schema_still_requires_provenance(tmp_path):
    in_path, sources, out_path, schema_path = _schema_fixture(
        tmp_path, _ONLY_THESE_SCHEMA, provenance=False
    )
    proc, summary, _ = _run_verify(
        in_path, sources, out_path, "--tier", "full", "--schema", str(schema_path)
    )
    assert summary is not None, proc.stderr
    assert summary["rejected"] == 1
    assert "provenance" in summary["failures"][0]["reason"]


def test_schema_as_field_list(tmp_path):
    in_path, sources, out_path, schema_path = _schema_fixture(tmp_path, ["title", "amount"])
    proc, summary, out_records = _run_verify(
        in_path, sources, out_path, "--tier", "full", "--schema", str(schema_path)
    )
    assert proc.returncode == 0, proc.stderr
    assert summary["verified"] == 1
    assert isinstance(out_records[0].get("provenance"), dict)


# --- bounded open-PDF cache: no file-descriptor exhaustion over many PDFs ----

_FD_SCRIPT = r"""
import json, resource, sys
from pathlib import Path
import pymupdf

script, root, n = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (96, hard))
import importlib.util
spec = importlib.util.spec_from_file_location("verify_provenance", script)
vp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vp)
records = [
    {"v": f"item {i}", "provenance": {"file_path": f"f{i}.pdf", "page_number": 1,
     "fields": {"v": {"target_text": f"item {i}"}}}}
    for i in range(n)
]
# revisit early files after eviction: must transparently reopen
records += records[:5]
verified, summary = vp.verify_records(records, root, tier="full")
print(json.dumps({"verified": summary["verified"], "rejected": summary["rejected"],
                  "failures": summary["failures"][:2]}))
"""


def test_many_distinct_pdfs_do_not_exhaust_file_descriptors(tmp_path):
    sources = tmp_path / "sources"
    sources.mkdir()
    n = 200
    for i in range(n):
        _make_pdf(sources / f"f{i}.pdf", [[f"item {i}"]])
    proc = subprocess.run(
        [sys.executable, "-c", _FD_SCRIPT, str(SCRIPT), str(sources), str(n)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    result = json.loads(proc.stdout.strip().splitlines()[-1])
    assert result["rejected"] == 0, result
    assert result["verified"] == n + 5, result


def test_open_pdf_cache_is_bounded_and_reopens_after_eviction(tmp_path, monkeypatch):
    cache_cls = _require_attr("_SourceCache")
    monkeypatch.setattr(vp, "_MAX_OPEN_PDFS", 3)
    paths = [_make_pdf(tmp_path / f"p{i}.pdf", [[f"page {i}"]]) for i in range(8)]
    with cache_cls() as cache:
        for p in paths:
            cache.get_pdf_page_words(p, 1)
            assert len(cache._pdfs) <= 3
        # evicted file is reopened transparently
        _rect, words = cache.get_pdf_page_words(paths[0], 1)
        assert words
        assert cache.get_pdf(paths[0]).page_count == 1
        assert len(cache._pdfs) <= 3
        open_docs = list(cache._pdfs.values())
    assert all(d.is_closed for d in open_docs)
