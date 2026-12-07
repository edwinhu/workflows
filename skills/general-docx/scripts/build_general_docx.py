#!/usr/bin/env -S uv run python3
"""Build a letter/memo Word file from markdown with the general-register template.

    uv run python3 build_general_docx.py DRAFT.md [-o OUT.docx] [--pdf]

The reference doc is generated fresh from pandoc's default each run, so the
build never depends on a stale checked-in binary. --pdf renders through
scripts/doc_render.py (Word via word-remote when available).
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from make_general_template import build as build_template  # noqa: E402

DOC_RENDER = HERE.parents[2] / "scripts" / "doc_render.py"


def build(md: Path, out: Path, pdf: bool = False, renderer: str = "auto") -> Path:
    with tempfile.TemporaryDirectory() as td:
        ref = build_template(Path(td) / "reference.docx")
        subprocess.run(["pandoc", str(md), "-f", "markdown", "-o", str(out),
                        f"--reference-doc={ref}"], check=True)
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
    a = ap.parse_args()
    out = build(a.md, a.output or a.md.with_suffix(".docx"), a.pdf, a.renderer)
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
