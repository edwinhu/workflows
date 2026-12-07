# /// script
# requires-python = ">=3.10"
# dependencies = ["pytest"]
# ///
"""Spec tests for the general-register template and its build wrapper (needs pandoc).

Set GENERAL_DOCX_TEMPLATE=/path/to/reference.docx to run the template assertions
against another file (e.g. pandoc's stock reference doc, to see them fail).
"""

import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_general_docx as b
import make_general_template as t

LETTER = """---
title: Comment on the Proposed Rule
---

# Summary

The Commission asks whether the proposal serves investors.[^1] This paragraph is long enough to justify across the measure of a letter-width line and show the alignment.

## Specific concerns

Second paragraph under a subheading.

### Detail

- one
- two

[^1]: A footnote that is long enough to wrap onto a second line of the footnote area.
"""


def norm(x):
    """pandoc re-serialises XML (space before '/>'); undo that so one spelling matches both."""
    return re.sub(r"\s+/>", "/>", x)


def style(xml, sid):
    m = re.search(r'<w:style\b[^>]*w:styleId="%s"[^>]*>.*?</w:style>' % sid, xml, re.S)
    assert m, f"style {sid} missing"
    return m.group(0)


def eff(xml, sid, chain=8):
    """Concatenate a style with its basedOn ancestors, nearest first."""
    out = []
    while sid and chain:
        s = style(xml, sid)
        out.append(s)
        m = re.search(r'<w:basedOn w:val="([^"]+)"', s)
        sid, chain = (m.group(1) if m else None), chain - 1
    return "".join(out)


@pytest.fixture(scope="module")
def tpl(tmp_path_factory):
    env = os.environ.get("GENERAL_DOCX_TEMPLATE")
    path = Path(env) if env else t.build(tmp_path_factory.mktemp("t") / "reference.docx")
    with zipfile.ZipFile(path) as z:
        return {n: norm(z.read(n).decode("utf-8")) for n in z.namelist()}


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    d = tmp_path_factory.mktemp("w")
    md = d / "letter.md"
    md.write_text(LETTER)
    if os.environ.get("GENERAL_DOCX_TEMPLATE"):  # run the wrapper against another reference doc
        b.build_template = lambda out: Path(shutil.copy(os.environ["GENERAL_DOCX_TEMPLATE"], out))
    out = b.build(md, d / "letter.docx")
    with zipfile.ZipFile(out) as z:
        return {n: norm(z.read(n).decode("utf-8")) for n in z.namelist()}


def test_body_styles_times_12_justified_single(tpl):
    s = tpl["word/styles.xml"]
    for sid in ("Normal", "BodyText", "FirstParagraph", "Compact"):
        e = eff(s, sid)
        assert 'w:ascii="Times New Roman"' in e, sid
        assert '<w:jc w:val="both"/>' in e, sid
        assert re.search(r'w:line="240"', e), sid
        assert 'w:val="24"' in e, sid
    assert '<w:jc w:val="both"/>' in style(s, "BodyText")
    assert '<w:jc w:val="both"/>' in style(s, "Normal")
    for sid in ("Normal", "BodyText", "FirstParagraph"):
        after = int(re.search(r'w:after="(\d+)"', eff(s, sid)).group(1))
        assert 120 <= after <= 240 and re.search(r'w:before="0"', eff(s, sid)), sid


def test_page_letter_one_inch_margins(tpl):
    d = tpl["word/document.xml"]
    sz = re.search(r"<w:pgSz\b[^>]*>", d).group(0)
    assert 'w:w="12240"' in sz and 'w:h="15840"' in sz
    pg = re.search(r"<w:pgMar\b[^>]*>", d).group(0)
    for side in ("top", "right", "bottom", "left"):
        assert f'w:{side}="1440"' in pg


def test_headings_black_bold_body_size(tpl):
    s = tpl["word/styles.xml"]
    want = {1: ("<w:b/>", None), 2: ("<w:b/>", "<w:i/>"), 3: ("<w:i/>", None)}
    for n, (a, c) in want.items():
        h = style(s, f"Heading{n}")
        assert a in h and (c is None or c in h), n
        assert '<w:sz w:val="24"/>' in h, n
        assert "<w:keepNext" in h, n
        assert "Theme" not in h and "<w:color" not in h, n
    assert "<w:b/>" not in style(s, "Heading3")
    assert "<w:i/>" not in style(s, "Heading1")
    assert "0F4761" not in s.upper()
    assert "themeColor" not in s


def test_title_centered_bold_black(tpl):
    h = style(tpl["word/styles.xml"], "Title")
    assert '<w:jc w:val="center"/>' in h and "<w:b/>" in h
    assert re.search(r'<w:sz w:val="(24|26|28)"/>', h)
    assert "<w:color" not in h and "Theme" not in h


def test_footnote_styles(tpl):
    s = tpl["word/styles.xml"]
    ft = eff(s, "FootnoteText")
    assert '<w:sz w:val="20"/>' in style(s, "FootnoteText")
    assert 'w:ascii="Times New Roman"' in ft
    assert '<w:jc w:val="both"/>' in style(s, "FootnoteText")
    assert '<w:vertAlign w:val="superscript"/>' in style(s, "FootnoteReference")


def test_centered_page_number_footer(tpl):
    doc, rels, ct = tpl["word/document.xml"], tpl["word/_rels/document.xml.rels"], tpl["[Content_Types].xml"]
    rid = re.search(r'<w:footerReference [^>]*w:type="default"[^>]*r:id="([^"]+)"', doc)
    assert rid, "no footerReference in sectPr"
    rel = re.search(r'<Relationship\b[^>]*Id="%s"[^>]*>' % rid.group(1), rels).group(0)
    target = re.search(r'Target="([^"]+)"', rel).group(1)
    assert "relationships/footer" in rel
    assert f'PartName="/word/{target}"' in ct and "wordprocessingml.footer+xml" in ct
    ftr = tpl[f"word/{target}"]
    assert '<w:jc w:val="center"/>' in ftr and re.search(r"<w:instrText[^>]*>\s*PAGE\s*</w:instrText>", ftr)


def test_no_aptos_or_calibri_fallback(tpl):
    th = tpl["word/theme/theme1.xml"]
    for tag in re.findall(r"<a:(?:latin|ea|cs) typeface=\"([^\"]*)\"", th):
        assert tag in ("", "Times New Roman"), tag
    assert "Aptos" not in th and "Calibri" not in th
    s = tpl["word/styles.xml"]
    assert "Aptos" not in s and "Calibri" not in s
    assert "asciiTheme" not in s and "minorHAnsi" not in s and "majorHAnsi" not in s
    dd = re.search(r"<w:rPrDefault>.*?</w:rPrDefault>", s, re.S).group(0)
    for a in ("ascii", "hAnsi", "eastAsia", "cs"):
        assert f'w:{a}="Times New Roman"' in dd


def test_wrapper_output_carries_spec(built):
    doc, s = built["word/document.xml"], built["word/styles.xml"]
    for sid in ("Heading1", "Heading2", "Heading3", "FirstParagraph", "Title"):
        assert f'w:pStyle w:val="{sid}"' in doc, sid
    assert "<w:footnoteReference" in doc
    foot = built["word/footnotes.xml"]
    assert 'w:val="FootnoteText"' in foot
    assert '<w:sz w:val="20"/>' in style(s, "FootnoteText")
    pg = re.search(r"<w:pgMar\b[^>]*>", doc).group(0)
    assert all(f'w:{k}="1440"' in pg for k in ("top", "right", "bottom", "left"))
    assert "<w:footerReference" in doc
    assert "0F4761" not in s.upper() and "Aptos" not in s
    assert '<w:jc w:val="both"/>' in style(s, "BodyText")
    assert any(re.search(r"PAGE", v) for k, v in built.items() if k.startswith("word/footer"))


def test_cli_template_writes_file(tmp_path):
    out = tmp_path / "r.docx"
    r = subprocess.run([sys.executable, str(Path(t.__file__)), "-o", str(out)], capture_output=True, text=True)
    assert r.returncode == 0 and out.exists()


# ── supra/infra cross-references ────────────────────────────────────────────

XREF_MD = """Opening claim.[^1] Second claim.[^2] Third claim.[^3]

[^1]: Smith, Title of the Work 12 (2020).

[^2]: *Supra* note 1, at 14.

[^3]: Jones, *supra* note 2, at 5.
"""
PLAIN_MD = "Opening claim.[^1] Second claim.[^2]\n\n[^1]: Smith, Title 12.\n\n[^2]: *Id.* at 14.\n"
WNS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _parts(docx):
    from lxml import etree
    with zipfile.ZipFile(docx) as z:
        return (etree.fromstring(z.read("word/document.xml")),
                etree.fromstring(z.read("word/footnotes.xml")))


def _cached(fns):
    """[(bookmark, cached display text)] for every NOTEREF field, in document order."""
    out = []
    for p in fns.iter(WNS + "p"):
        bm, state, txt = None, None, ""
        for el in p.iter():
            tag = el.tag.replace(WNS, "")
            if tag == "instrText" and "NOTEREF" in (el.text or ""):
                bm = el.text.split()[1]
            elif tag == "fldChar":
                ft = el.get(WNS + "fldCharType")
                if ft == "separate":
                    state, txt = "in", ""
                elif ft == "end" and bm:
                    out.append((bm, txt))
                    bm, state = None, None
            elif tag == "t" and state == "in":
                txt += el.text or ""
    return out


BIB = """@book{smith2020,
  author = {John Smith},
  title = {Title of the Work},
  year = {2020}
}

@article{jones2019,
  author = {Mary Jones},
  title = {Unrelated Essay},
  year = {2019}
}
"""


@pytest.mark.skipif(shutil.which("pandoc") is None, reason="needs pandoc")
def test_build_syncs_supra_infra_to_noteref_fields(tmp_path):
    md = tmp_path / "x.md"
    md.write_text(XREF_MD)
    out = b.build(md, tmp_path / "x.docx")
    doc, fns = _parts(out)
    # pandoc puts "supra" in its own italic run: the cross-run case
    notes = [f for f in fns.iter(WNS + "footnote") if f.get(WNS + "type") is None]
    italic = [r for r in notes[1].iter(WNS + "r")
              if r.find(WNS + "rPr/" + WNS + "i") is not None]
    assert italic and "".join(italic[0].itertext()).lower() == "supra"  # own run, not "supra note 1"
    instr = [i.text.split()[1] for i in fns.iter(WNS + "instrText") if "NOTEREF" in i.text]
    assert len(instr) == 2, instr
    ids = [r.get(WNS + "id") for r in doc.iter(WNS + "footnoteReference")]
    for bm, display in zip(instr, [1, 2]):
        start = [s for s in doc.iter(WNS + "bookmarkStart") if s.get(WNS + "name") == bm]
        assert len(start) == 1, bm
        nxt = start[0].getnext()
        ref = nxt.find(WNS + "footnoteReference")
        assert ref is not None and ref.get(WNS + "id") == ids[display - 1]
    assert [t for _, t in _cached(fns)] == ["1", "2"]


@pytest.mark.skipif(shutil.which("pandoc") is None, reason="needs pandoc")
def test_build_with_bib_tags_noterefs_and_caches_display_numbers(tmp_path):
    md = tmp_path / "x.md"
    md.write_text(XREF_MD)
    (tmp_path / "references").mkdir()
    (tmp_path / "references" / "sources.bib").write_text(BIB)
    outdir = tmp_path / "out"
    outdir.mkdir()
    out = b.build(md, outdir / "x.docx")
    doc, fns = _parts(out)
    cached = _cached(fns)
    assert cached[0][0] == "_RefBib_smith2020", cached  # bib_integrate ran
    assert [t for _, t in cached] == ["1", "2"], cached
    ids = [r.get(WNS + "id") for r in doc.iter(WNS + "footnoteReference")]
    for bm, display in zip([c[0] for c in cached], [1, 2]):
        start = [s for s in doc.iter(WNS + "bookmarkStart") if s.get(WNS + "name") == bm]
        assert len(start) == 1, bm
        ref = start[0].getnext().find(WNS + "footnoteReference")
        assert ref is not None and ref.get(WNS + "id") == ids[display - 1]
    assert sorted(p.name for p in outdir.iterdir()) == ["x.docx"]
    assert sorted(p.name for p in tmp_path.iterdir()) == ["out", "references", "x.md"]
    assert sorted(p.name for p in (tmp_path / "references").iterdir()) == ["sources.bib"]


@pytest.mark.skipif(shutil.which("pandoc") is None, reason="needs pandoc")
def test_build_leaves_footnotes_untouched_without_supra(tmp_path):
    md = tmp_path / "p.md"
    md.write_text(PLAIN_MD)
    def fnbytes(p):
        with zipfile.ZipFile(p) as z:
            return z.read("word/footnotes.xml")
    a = b.build(md, tmp_path / "a.docx")
    c = b.build(md, tmp_path / "c.docx", crossrefs=False)
    assert fnbytes(a) == fnbytes(c)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["a.docx", "c.docx", "p.md"]
