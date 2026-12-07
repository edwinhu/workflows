#!/usr/bin/env -S uv run python3
"""Build a letter/memo Word file from markdown with the general-register template.

    uv run python3 build_general_docx.py DRAFT.md [-o OUT.docx] [--pdf]
                                         [--no-crossrefs] [--bib sources.bib]

The reference doc is generated fresh from pandoc's default each run, so the
build never depends on a stale checked-in binary. --pdf renders through
scripts/doc_render.py (Word via word-remote when available). Footnote "supra/infra note N"
text becomes NOTEREF fields (docx-repair create_crossrefs, then the bluebook-audit retarget and
bib steps), so the numbers follow the footnotes.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from make_general_template import build as build_template  # noqa: E402

DOC_RENDER = HERE.parents[2] / "scripts" / "doc_render.py"
SKILLS = HERE.parents[1]
CREATE_CROSSREFS = SKILLS / "docx-repair" / "scripts" / "create_crossrefs.py"
AUDIT_TARGETS = SKILLS / "bluebook-audit" / "scripts" / "audit_crossref_targets.py"
BIB_INTEGRATE = SKILLS / "bluebook-audit" / "scripts" / "bib_integrate.py"
XREF = re.compile(r"\b(?:supra|infra)\s+notes?\s+\d", re.I)


def _has_xref_text(docx: Path) -> bool:
    with zipfile.ZipFile(docx) as z:
        if "word/footnotes.xml" not in z.namelist():
            return False
        text = re.sub(r"<[^>]+>", "", z.read("word/footnotes.xml").decode("utf-8"))
    return bool(XREF.search(text))


def _lxml(script: Path, *args: str) -> None:
    subprocess.run(["uv", "run", "--with", "lxml", "python3", str(script), *args], check=True)


def sync_crossrefs(out: Path, bib: Path | None) -> None:
    """supra/infra note N text -> NOTEREF fields, retargeted and bib-tagged. No-op without any."""
    if not _has_xref_text(out):
        return
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td) / "xref.docx"
        _lxml(CREATE_CROSSREFS, "--docx", str(out), "--output", str(tmp))
        os.replace(tmp, out)
        _lxml(AUDIT_TARGETS, "--docx", str(out), "--grep", "--apply", "--out", td)
        if bib is not None and bib.is_file():
            _lxml(BIB_INTEGRATE, "--docx", str(out), "--bib", str(bib), "--apply", "--display-by-order",
                  "--out-report", str(Path(td) / "SUPRA_BIB_AUDIT.md"))


def build(md: Path, out: Path, pdf: bool = False, renderer: str = "auto",
          crossrefs: bool = True, bib: Path | None = None) -> Path:
    with tempfile.TemporaryDirectory() as td:
        ref = build_template(Path(td) / "reference.docx")
        subprocess.run(["pandoc", str(md), "-f", "markdown", "-o", str(out),
                        f"--reference-doc={ref}"], check=True)
    if crossrefs:
        default_bib = md.parent / "references" / "sources.bib"
        sync_crossrefs(out, bib if bib is not None else default_bib)
    if pdf:
        subprocess.run(["uv", "run", "python3", str(DOC_RENDER), "--renderer", renderer,
                        str(out), str(out.with_suffix(".pdf"))], check=True)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("md", type=Path)
    ap.add_argument("-o", "--output", type=Path)
    ap.add_argument("--pdf", action="store_true")
    ap.add_argument("--renderer", default="auto")
    ap.add_argument("--no-crossrefs", action="store_true",
                    help="skip the supra/infra NOTEREF step")
    ap.add_argument("--bib", type=Path,
                    help="BibTeX for bib_integrate (default: <md dir>/references/sources.bib if present)")
    a = ap.parse_args()
    out = build(a.md, a.output or a.md.with_suffix(".docx"), a.pdf, a.renderer,
                crossrefs=not a.no_crossrefs, bib=a.bib)
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
