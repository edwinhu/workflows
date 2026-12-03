"""Tests for paper_manifest.py: PDF text/table/figure manifest, supplements, zip safety, exit codes.
All fixtures are synthetic and built in tmp_path at test time."""

import csv
import json
import struct
import subprocess
import sys
import zipfile
from pathlib import Path

import openpyxl
import pymupdf

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "paper_manifest.py"

PAGE_W, PAGE_H = 612, 792
GRID_X0, GRID_Y0, CELL_W, CELL_H = 72, 150, 100, 30
GRID_X1, GRID_Y1 = GRID_X0 + 3 * CELL_W, GRID_Y0 + 3 * CELL_H
FIG_RECT = (100, 300, 300, 500)
HEADING = "Synthetic Heading Alpha"
PAGE2_TEXT = "Second page body text omega"


# ---------------------------------------------------------------- helpers


def run_manifest(*args, out=None):
    """Run the script; return (CompletedProcess, manifest dict or None)."""
    assert SCRIPT.exists(), f"script not found: {SCRIPT}"
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), *map(str, args)],
        capture_output=True,
        text=True,
    )
    manifest = None
    if out is not None:
        mpath = Path(out) / "manifest.json"
        if mpath.exists():
            manifest = json.loads(mpath.read_text())
    return proc, manifest


def png_size(path: Path):
    data = Path(path).read_bytes()[:24]
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path} is not a PNG"
    return struct.unpack(">II", data[16:24])


def make_pdf(path: Path):
    doc = pymupdf.open()
    p1 = doc.new_page(width=PAGE_W, height=PAGE_H)
    p1.insert_text((72, 90), HEADING, fontsize=18)
    for i in range(4):
        y = GRID_Y0 + i * CELL_H
        p1.draw_line((GRID_X0, y), (GRID_X1, y), color=(0, 0, 0), width=1)
        x = GRID_X0 + i * CELL_W
        p1.draw_line((x, GRID_Y0), (x, GRID_Y1), color=(0, 0, 0), width=1)
    for r in range(3):
        for c in range(3):
            p1.insert_text(
                (GRID_X0 + c * CELL_W + 10, GRID_Y0 + r * CELL_H + 20), f"r{r}c{c}", fontsize=11
            )
    p2 = doc.new_page(width=PAGE_W, height=PAGE_H)
    p2.insert_text((72, 120), PAGE2_TEXT, fontsize=12)
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 64, 64), False)
    pix.set_rect(pix.irect, (40, 120, 200))
    p2.insert_image(pymupdf.Rect(*FIG_RECT), pixmap=pix)
    doc.save(str(path))
    doc.close()


def make_xlsx(path: Path):
    wb = openpyxl.Workbook()
    ws_a = wb.active
    ws_a.title = "A"
    ws_b = wb.create_sheet("B")
    for ws, headers in ((ws_a, ["id", "value"]), (ws_b, ["key", "score"])):
        for j, h in enumerate(headers, start=1):
            ws.cell(row=2, column=j, value=h)
        for i in range(5):
            ws.cell(row=3 + i, column=1, value=f"item{i}")
            ws.cell(row=3 + i, column=2, value=i * 10)
    wb.save(str(path))


def make_csv(path: Path, header=("name", "amount"), n=4):
    with open(path, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        for i in range(n):
            w.writerow([f"row{i}", i])


W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def make_docx(path: Path):
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        "</Relationships>"
    )

    def cell(text):
        return f"<w:tc><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:tc>"

    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{W_NS}"><w:body>'
        "<w:p><w:r><w:t>Synthetic paragraph text</w:t></w:r></w:p>"
        "<w:tbl>"
        f"<w:tr>{cell('cellA1')}{cell('cellB1')}</w:tr>"
        f"<w:tr>{cell('cellA2')}{cell('cellB2')}</w:tr>"
        "</w:tbl>"
        "</w:body></w:document>"
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", content_types)
        z.writestr("_rels/.rels", rels)
        z.writestr("word/document.xml", document)


def make_bundle_zip(path: Path):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("extra.csv", "label,count\nalpha,1\nbeta,2\n")
        z.writestr("method.tex", "\\section{Method}\nSynthetic method description.\n")


def pdf_entry(manifest, source):
    hits = [p for p in manifest["pdfs"] if p["source"] == source]
    assert len(hits) == 1, f"expected one pdf entry for {source}, got {manifest['pdfs']}"
    return hits[0]


def supp_entry(manifest, source):
    hits = [s for s in manifest["supplements"] if s["source"] == source]
    assert len(hits) == 1, f"expected one supplement for {source}, got {manifest['supplements']}"
    return hits[0]


def page_slice(text, n):
    start = text.index(f"--- PAGE {n} START ---")
    end = text.index(f"--- PAGE {n} END ---")
    return text[start:end]


def processed_pdf(tmp_path, *extra):
    pdf = tmp_path / "paper.pdf"
    make_pdf(pdf)
    out = tmp_path / "out"
    proc, manifest = run_manifest(pdf, "--out", out, *extra, out=out)
    assert proc.returncode == 0, proc.stderr
    assert manifest is not None, "manifest.json not written"
    return out, manifest, pdf_entry(manifest, "paper.pdf")


# ---------------------------------------------------------------- cases


def test_01_pdf_pages_and_renders(tmp_path):
    out, manifest, entry = processed_pdf(tmp_path, "--page-dpi", "72")
    assert manifest["schema"] == "paper-manifest/1"
    assert entry["num_pages"] == 2
    assert [p["page_number"] for p in entry["pages"]] == [1, 2]
    for page in entry["pages"]:
        render = out / page["render"]
        assert render.exists(), f"missing render {render}"
        w, _ = png_size(render)
        assert abs(w - 8.5 * 72) <= 2, f"render width {w}"


def test_02_text_file_page_markers(tmp_path):
    out, _, entry = processed_pdf(tmp_path)
    text = (out / entry["text_file"]).read_text()
    idx = [
        text.index("PAGE 1 START"),
        text.index("PAGE 1 END"),
        text.index("PAGE 2 START"),
        text.index("PAGE 2 END"),
    ]
    assert idx == sorted(idx)
    assert HEADING in page_slice(text, 1)
    assert PAGE2_TEXT in page_slice(text, 2)


def test_03_table_detected_once(tmp_path):
    out, _, entry = processed_pdf(tmp_path)
    tables = [t for t in entry["tables"] if t["page_number"] == 1]
    assert len(tables) == 1, entry["tables"]
    t = tables[0]
    box = t["box"]
    for k in ("x", "y", "width", "height"):
        assert 0 <= box[k] <= 1
    assert box["x"] >= GRID_X0 / PAGE_W - 0.03
    assert box["y"] >= GRID_Y0 / PAGE_H - 0.03
    assert box["x"] + box["width"] <= GRID_X1 / PAGE_W + 0.03
    assert box["y"] + box["height"] <= GRID_Y1 / PAGE_H + 0.03
    flat = json.dumps(t["rows"])
    assert "r0c0" in flat and "r2c2" in flat
    text = (out / entry["text_file"]).read_text()
    p1 = page_slice(text, 1)
    assert "<TABLE" in p1 and 'page="1"' in p1
    assert text.count("r1c1") == 1


def test_04_figure_crop(tmp_path):
    out, _, entry = processed_pdf(tmp_path)
    figs = [f for f in entry["figures"] if f["page_number"] == 2]
    assert len(figs) == 1, entry["figures"]
    f = figs[0]
    x0, y0, x1, y1 = FIG_RECT
    want = (x0 / PAGE_W, y0 / PAGE_H, (x1 - x0) / PAGE_W, (y1 - y0) / PAGE_H)
    got = (f["box"]["x"], f["box"]["y"], f["box"]["width"], f["box"]["height"])
    for g, w in zip(got, want):
        assert abs(g - w) <= 0.005, (got, want)
    crop = out / f["file"]
    assert crop.exists()
    w, _ = png_size(crop)
    assert abs(w - 200 / 72 * 200) <= 3, f"crop width {w}"
    p2 = page_slice((out / entry["text_file"]).read_text(), 2)
    assert "<FIGURE" in p2 and 'page="2"' in p2


def build_dir_input(root: Path):
    root.mkdir()
    make_pdf(root / "main.pdf")
    make_xlsx(root / "supp.xlsx")
    make_csv(root / "data.csv")
    make_docx(root / "notes.docx")
    make_bundle_zip(root / "bundle.zip")


def test_05_directory_supplements(tmp_path):
    root = tmp_path / "paper"
    build_dir_input(root)
    out = root / "processed"
    proc, manifest = run_manifest(root, out=out)
    assert proc.returncode == 0, proc.stderr
    assert manifest is not None
    pdf_entry(manifest, "main.pdf")

    xl = supp_entry(manifest, "supp.xlsx")
    assert xl["kind"] == "table"
    sheets = {s["sheet_name"]: s for s in xl["sheets"]}
    assert set(sheets) == {"A", "B"}
    assert sheets["A"]["headers"] == ["id", "value"]
    assert sheets["B"]["headers"] == ["key", "score"]
    for s in sheets.values():
        assert s["header_row_index"] == 2
        assert s["total_rows"] == 5
        assert s["sample_rows"][0]["_row_index"] == 3

    c = supp_entry(manifest, "data.csv")
    assert c["kind"] == "table"
    assert c["sheets"][0]["sheet_name"] is None
    assert c["sheets"][0]["headers"] == ["name", "amount"]
    assert c["sheets"][0]["total_rows"] == 4

    d = supp_entry(manifest, "notes.docx")
    assert d["kind"] == "text"
    parsed = (out / d["parsed_file"]).read_text()
    assert "Synthetic paragraph text" in parsed
    assert "cellB2" in parsed

    supp_entry(manifest, "processed/unpacked/bundle/extra.csv")
    tex = supp_entry(manifest, "processed/unpacked/bundle/method.tex")
    assert tex["kind"] == "text"
    assert "Synthetic method description" in (out / tex["parsed_file"]).read_text()


def test_06_default_out_and_rerun_stable(tmp_path):
    root = tmp_path / "paper"
    build_dir_input(root)
    out = root / "processed"
    proc1, m1 = run_manifest(root, out=out)
    assert proc1.returncode == 0, proc1.stderr
    assert m1 is not None, "default --out should be INPUT/processed"
    proc2, m2 = run_manifest(root, out=out)
    assert proc2.returncode == 0, proc2.stderr
    assert len(m2["pdfs"]) == len(m1["pdfs"])
    assert len(m2["supplements"]) == len(m1["supplements"])
    sections = ("pdfs", "supplements", "images", "skipped")
    for m in (m1, m2):
        for sec in sections:
            for e in m[sec]:
                src = e["source"]
                if src.startswith("processed/"):
                    assert src.startswith("processed/unpacked/"), src


def test_07_fake_pdf_errors_without_touching_file(tmp_path):
    root = tmp_path / "paper"
    root.mkdir()
    fake = root / "fake.pdf"
    fake_bytes = b"<html><body>paywall</body></html>"
    fake.write_bytes(fake_bytes)
    make_pdf(root / "real.pdf")
    out = tmp_path / "out"
    proc, manifest = run_manifest(root, "--out", out, out=out)
    assert proc.returncode == 1, proc.stderr
    assert manifest is not None
    bad = pdf_entry(manifest, "fake.pdf")
    assert "error" in bad and bad["error"]
    assert set(bad) == {"source", "error"}
    assert fake.exists() and fake.read_bytes() == fake_bytes
    good = pdf_entry(manifest, "real.pdf")
    assert good["num_pages"] == 2


def test_08_zip_slip_blocked(tmp_path):
    root = tmp_path / "paper"
    root.mkdir()
    with zipfile.ZipFile(root / "evil.zip", "w") as z:
        z.writestr(zipfile.ZipInfo("../evil.txt"), "escaped content")
        z.writestr("good.txt", "safe synthetic content")
    out = tmp_path / "out"
    proc, manifest = run_manifest(root, "--out", out, out=out)
    assert manifest is not None, proc.stderr
    unpacked = (out / "unpacked").resolve()
    for p in tmp_path.rglob("*"):
        if p.is_file() and p.resolve() != (root / "evil.zip").resolve():
            rp = p.resolve()
            if rp.is_relative_to(out.resolve()) and not rp.is_relative_to(unpacked):
                continue  # manifest.json and other DIR outputs
            assert rp.is_relative_to(unpacked), f"file written outside unpacked/: {p}"
    assert not list(tmp_path.rglob("evil.txt")), "zip-slip member was written"
    assert any("evil.txt" in json.dumps(s) for s in manifest["skipped"]), manifest["skipped"]


def test_09_missing_input_exit_2(tmp_path):
    proc, _ = run_manifest(tmp_path / "does_not_exist.pdf")
    assert proc.returncode == 2, proc.stderr


def test_10_attribution_line():
    assert SCRIPT.exists(), f"script not found: {SCRIPT}"
    assert "Design adapted from" in SCRIPT.read_text()


def test_11_oversized_docx_refused_before_parse(tmp_path):
    root = tmp_path / "paper"
    root.mkdir()
    big = root / "huge.docx"
    with open(big, "wb") as f:  # sparse: no real disk use
        f.truncate(100 * 1024**2 + 1)
    make_pdf(root / "real.pdf")
    out = tmp_path / "out"
    proc, manifest = run_manifest(root, "--out", out, out=out)
    assert manifest is not None, proc.stderr
    skipped = [s for s in manifest["skipped"] if s["source"] == "huge.docx"]
    assert len(skipped) == 1, manifest["skipped"]
    reason = skipped[0]["reason"]
    assert "too large" in reason and "100 MB" in reason, reason
    assert "BadZipFile" not in reason and "unreadable" not in reason, reason
    assert not any(s["source"] == "huge.docx" for s in manifest["supplements"])
    assert not list(out.glob("huge.docx.parsed.txt"))
