#!/usr/bin/env -S uv run python3
"""Generate the general-register pandoc reference document (letters, memos, board memos).

    uv run python3 make_general_template.py [-o OUT.docx]

Built from ``pandoc --print-default-data-file reference.docx`` so every style
pandoc's docx writer looks up is present, then patched: Times New Roman 12pt,
justified body, 1-inch margins on letter paper, single spacing, black headings
sized to the body, 10pt footnotes, a centered PAGE footer, and no theme font
or theme colour left to fall back to Aptos/Calibri. Same patch-the-skeleton
pattern as law-econ-docx's make_le_template.py.
"""

from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
FONT = "Times New Roman"
BODY = 24      # half-points: 12pt
NOTE = 20      # 10pt
SINGLE = 240

RFONTS = (f'<w:rFonts w:ascii="{FONT}" w:hAnsi="{FONT}" '
          f'w:eastAsia="{FONT}" w:cs="{FONT}"/>')


def _sz(n: int) -> str:
    return f'<w:sz w:val="{n}"/><w:szCs w:val="{n}"/>'


def _sp(before: int = 0, after: int = 120) -> str:
    return f'<w:spacing w:before="{before}" w:after="{after}" w:line="{SINGLE}" w:lineRule="auto"/>'


def _style(sid, name, *, based=None, nxt=None, link=None, ppr="", rpr="",
           typ="paragraph", custom=False) -> str:
    parts = [f'<w:name w:val="{name}"/>']
    if based:
        parts.append(f'<w:basedOn w:val="{based}"/>')
    if nxt:
        parts.append(f'<w:next w:val="{nxt}"/>')
    if link:
        parts.append(f'<w:link w:val="{link}"/>')
    parts.append("<w:qFormat/>")
    if ppr:
        parts.append(f"<w:pPr>{ppr}</w:pPr>")
    if rpr:
        parts.append(f"<w:rPr>{rpr}</w:rPr>")
    cust = ' w:customStyle="1"' if custom else ""
    return f'<w:style w:type="{typ}"{cust} w:styleId="{sid}">' + "".join(parts) + "</w:style>"


def _heading(n: int, rpr: str) -> str:
    return _style(f"Heading{n}", f"heading {n}", based="Normal", nxt="FirstParagraph",
                  link=f"Heading{n}Char",
                  ppr=f'<w:keepNext/><w:keepLines/>{_sp(240, 120)}<w:jc w:val="left"/>'
                      f'<w:outlineLvl w:val="{n - 1}"/>',
                  rpr=RFONTS + rpr + _sz(BODY))


def _heading_char(n: int, rpr: str) -> str:
    return _style(f"Heading{n}Char", f"Heading {n} Char", typ="character", based="DefaultParagraphFont",
                  link=f"Heading{n}", rpr=RFONTS + rpr + _sz(BODY))


H_RPR = {1: "<w:b/><w:bCs/>", 2: "<w:b/><w:bCs/><w:i/><w:iCs/>", 3: "<w:i/><w:iCs/>"}

STYLE_DEFS: dict[str, str] = {
    "Normal": _style("Normal", "Normal",
                     ppr=f'<w:widowControl/>{_sp(0, 120)}<w:jc w:val="both"/>',
                     rpr=RFONTS + _sz(BODY)),
    "BodyText": _style("BodyText", "Body Text", based="Normal", link="BodyTextChar",
                       ppr=f'{_sp(0, 120)}<w:jc w:val="both"/>'),
    "FirstParagraph": _style("FirstParagraph", "First Paragraph", based="BodyText",
                             nxt="BodyText", custom=True, ppr=f'{_sp(0, 120)}<w:jc w:val="both"/>'),
    "Compact": _style("Compact", "Compact", based="BodyText", custom=True,
                      ppr=f'{_sp(0, 60)}<w:jc w:val="both"/>'),
    "Title": _style("Title", "Title", based="Normal", nxt="BodyText", link="TitleChar",
                    ppr=f'<w:keepNext/>{_sp(0, 240)}<w:jc w:val="center"/>',
                    rpr=RFONTS + "<w:b/><w:bCs/>" + _sz(28)),
    "FootnoteText": _style("FootnoteText", "Footnote Text", based="Normal", nxt="FootnoteText",
                           ppr=f'{_sp(0, 40)}<w:jc w:val="both"/>',
                           rpr=RFONTS + _sz(NOTE)),
    "FootnoteReference": _style("FootnoteReference", "Footnote Reference", typ="character",
                                based="DefaultParagraphFont",
                                rpr=RFONTS + '<w:vertAlign w:val="superscript"/>'),
}
for _n, _r in H_RPR.items():
    STYLE_DEFS[f"Heading{_n}"] = _heading(_n, _r)
    STYLE_DEFS[f"Heading{_n}Char"] = _heading_char(_n, _r)


def _replace_style(xml: str, sid: str, new: str) -> str:
    pat = re.compile(r'<w:style\b[^>]*w:styleId="%s"\s*>.*?</w:style>' % re.escape(sid), re.S)
    xml, n = pat.subn(lambda _m: new, xml, count=1)
    if n == 0:
        xml = xml.replace("</w:styles>", new + "</w:styles>")
    return xml


def patch_styles(xml: str) -> str:
    for sid, new in STYLE_DEFS.items():
        xml = _replace_style(xml, sid, new)
    # Every remaining style (Heading4-9, Subtitle, Author, TableCaption, ...):
    # no theme colour, no theme fonts.
    xml = re.sub(r"<w:color\b[^>]*/>", "", xml)
    xml = re.sub(r"<w:rFonts\b[^>]*Theme=[^>]*/>", RFONTS, xml, flags=re.S)
    xml = re.sub(
        r"<w:rPrDefault>.*?</w:rPrDefault>",
        f'<w:rPrDefault><w:rPr>{RFONTS}{_sz(BODY)}'
        '<w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>',
        xml, flags=re.S)
    xml = re.sub(r"<w:pPrDefault>.*?</w:pPrDefault>",
                 f"<w:pPrDefault><w:pPr>{_sp(0, 120)}</w:pPr></w:pPrDefault>", xml, flags=re.S)
    return xml


def patch_theme(xml: str) -> str:
    xml = re.sub(r'<a:latin typeface="[^"]*"[^/]*/>', f'<a:latin typeface="{FONT}"/>', xml)
    xml = re.sub(r'<a:(ea|cs) typeface="[^"]*"[^/]*/>', lambda m: f'<a:{m.group(1)} typeface="{FONT}"/>', xml)
    xml = re.sub(r'<a:font script="[^"]*" typeface="[^"]*"\s*/>', "", xml)
    return xml


SECT_PR = (
    "<w:sectPr>"
    '<w:footerReference w:type="default" r:id="rIdGenFooter"/>'
    '<w:pgSz w:w="12240" w:h="15840"/>'
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" '
    'w:header="720" w:footer="720" w:gutter="0"/>'
    "</w:sectPr>"
)

FOOTER_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    f'<w:ftr xmlns:w="{W}" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    '<w:p><w:pPr><w:jc w:val="center"/>'
    '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>'
    f'<w:r><w:rPr>{RFONTS}{_sz(BODY)}</w:rPr><w:fldChar w:fldCharType="begin"/></w:r>'
    f'<w:r><w:rPr>{RFONTS}{_sz(BODY)}</w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
    f'<w:r><w:rPr>{RFONTS}{_sz(BODY)}</w:rPr><w:fldChar w:fldCharType="separate"/></w:r>'
    f'<w:r><w:rPr>{RFONTS}{_sz(BODY)}</w:rPr><w:t>1</w:t></w:r>'
    f'<w:r><w:rPr>{RFONTS}{_sz(BODY)}</w:rPr><w:fldChar w:fldCharType="end"/></w:r>'
    "</w:p></w:ftr>"
)


def patch_document(xml: str) -> str:
    if re.search(r"<w:sectPr\b", xml):
        return re.sub(r"<w:sectPr\b.*?</w:sectPr>", SECT_PR, xml, flags=re.S)
    return xml.replace("</w:body>", SECT_PR + "</w:body>")


def patch_doc_rels(xml: str) -> str:
    rel = ('<Relationship Id="rIdGenFooter" '
           'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" '
           'Target="footer1.xml"/>')
    return xml.replace("</Relationships>", rel + "</Relationships>")


def patch_content_types(xml: str) -> str:
    ov = ('<Override PartName="/word/footer1.xml" ContentType="application/vnd.'
          'openxmlformats-officedocument.wordprocessingml.footer+xml"/>')
    return xml.replace("</Types>", ov + "</Types>")


def patch_fonttable(xml: str) -> str:
    return xml.replace("</w:fonts>", f'<w:font w:name="{FONT}"><w:family w:val="roman"/>'
                                     '<w:pitch w:val="variable"/></w:font></w:fonts>')


PATCHES = {
    "word/styles.xml": patch_styles,
    "word/theme/theme1.xml": patch_theme,
    "word/document.xml": patch_document,
    "word/_rels/document.xml.rels": patch_doc_rels,
    "[Content_Types].xml": patch_content_types,
    "word/fontTable.xml": patch_fonttable,
}

DEFAULT_OUT = Path(__file__).resolve().parents[1] / "assets" / "general_template.docx"


def build(out: Path) -> Path:
    if not shutil.which("pandoc"):
        sys.exit("ERROR: pandoc not found on PATH")
    with tempfile.TemporaryDirectory() as td:
        base = Path(td) / "reference.docx"
        base.write_bytes(subprocess.run(["pandoc", "--print-default-data-file", "reference.docx"],
                                        capture_output=True, check=True).stdout)
        with zipfile.ZipFile(base) as z:
            parts = {n: z.read(n) for n in z.namelist()}
    for name, fn in PATCHES.items():
        if name not in parts:
            sys.exit(f"ERROR: pandoc reference.docx is missing {name}; "
                     "the pandoc version changed shape — update make_general_template.py")
        parts[name] = fn(parts[name].decode("utf-8")).encode("utf-8")
    parts["word/footer1.xml"] = FOOTER_XML.encode("utf-8")
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in parts.items():
            z.writestr(name, data)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-o", "--output", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()
    out = build(args.output)
    print(f"Wrote {out} ({out.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
