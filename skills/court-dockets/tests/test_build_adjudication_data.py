"""build_adjudication_data.py — output schema, with a generated 1-page PDF and the OCR path stubbed.

    cd skills/court-dockets && python3 -m pytest tests/test_build_adjudication_data.py
"""
import csv
import json
import pathlib
import shutil
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import build_adjudication_data as B

pytestmark = pytest.mark.skipif(not shutil.which("pdftotext"), reason="poppler not installed")

TEXT = "The misconduct began on March 3, 2001 when the board approved the first grant. " * 4


def make_pdf(path, text):
    """Minimal one-page PDF (Helvetica), xref computed, no library needed."""
    stream = f"BT /F1 10 Tf 40 700 Td ({text}) Tj ET".encode()
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
            b"/Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, offs = b"%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    x = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, x)
    path.write_bytes(out)


def write_csv(path, rows):
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


@pytest.fixture
def fx(tmp_path, monkeypatch):
    monkeypatch.setattr(B, "ocr_page", lambda pdf, page: "")  # never shell out to tesseract
    pdf = tmp_path / "c.pdf"
    make_pdf(pdf, TEXT)
    (tmp_path / "d.txt").write_text("[E0001] 2020-01-02 | No. 1 | COMPLAINT\n[E0002] 2020-05-01 | No. 7 | ORDER dismissing\n")
    write_csv(tmp_path / "dates.csv", [dict(k="12.0", ga="2001-03-03", gq="March 3, 2001", gp="1", ca="2001-06-01",
                                           cq="first grant", cp="1.0", pdf=str(pdf), why="different_period")])
    write_csv(tmp_path / "dockets.csv", [dict(k="12", ra="dismissed", ca="settled", dec="E0002;No7", doc="d.txt", aa="Settled")])
    write_csv(tmp_path / "extra.csv", [dict(k="12", filed="2005-01-01", refs="2000-09-01;2001-09-01")])
    m = {"meta": {"title": "T"},
         "dates": dict(key="k", a_value="ga", a_quote="gq", a_page="gp", b_value="ca", b_quote="cq", b_page="cp",
                       pdf="pdf", reason="why", filed="filed", reference_dates="refs", info="x {k}"),
         "dockets": dict(key="k", a_value="ra", b_value="ca", b_decisive="dec", comparator="aa", docket="doc")}
    return tmp_path, m


def test_schema(fx):
    tmp, m = fx
    out = B.build(m, str(tmp / "dates.csv"), str(tmp / "dockets.csv"), str(tmp / "extra.csv"), ["k"], str(tmp))
    assert set(out) == {"meta", "dates", "dockets"} and out["meta"]["title"] == "T"
    d, = out["dates"]
    assert d["key"] == "12" and d["a_value"] == "2001-03-03" and d["b_value"] == "2001-06-01"
    assert d["a_page"] == 1 and d["b_page"] == 1 and d["filed"] == "2005-01-01"
    assert d["reference_dates"] == ["2000-09-01", "2001-09-01"] and d["info"] == "x 12.0"  # templates see raw CSV values
    assert set(d["pages"]) == {"1"} and "misconduct began" in d["pages"]["1"]
    k, = out["dockets"]
    assert k["a_value"] == "dismissed" and k["b_decisive"] == ["E0002", "No7"] and k["comparator"] == "Settled"
    assert k["docket"].startswith("[E0001] 2020-01-02 | No. 1 |")
    json.dumps(out)


def test_tab_absent(fx):
    tmp, m = fx
    out = B.build(m, dates_csv=str(tmp / "dates.csv"))
    assert "dockets" not in out and "dates" in out


def test_ocr_only_below_threshold(fx, monkeypatch):
    tmp, m = fx
    called = []
    monkeypatch.setattr(B, "ocr_page", lambda pdf, page: called.append(page) or "x" * 500)
    B.build(m, dates_csv=str(tmp / "dates.csv"), min_chars=10)
    assert not called  # text layer is long enough
    out = B.build(m, dates_csv=str(tmp / "dates.csv"), min_chars=10_000)
    assert called and out["dates"][0]["pages"]["1"] == "x" * 500


def test_key_and_page_normalisation():
    assert B.norm_key("6281.0") == "6281" and B.norm_key("A.0") == "A.0"
    assert B.page_numbers("9.0") == [9] and B.page_numbers("3, 5") == [3, 5] and B.page_numbers("") == []
