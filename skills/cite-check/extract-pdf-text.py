#!/usr/bin/env python3
"""Extract markdown text from a PDF using pymupdf4llm.

Usage: uv run --no-project --with pymupdf4llm python3 extract-pdf-text.py <pdf_path>

Writes only the document's markdown to stdout; cite-check (source-text.ts)
tags it by sentence, so anything else printed there would become source text.
"""

import contextlib
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: extract-pdf-text.py <pdf_path>", file=sys.stderr)
        return 1

    pdf_path = sys.argv[1]

    try:
        # pymupdf4llm prints parser notices (OCR engine warnings) to stdout.
        with contextlib.redirect_stdout(sys.stderr):
            import pymupdf4llm

            md = pymupdf4llm.to_markdown(
                pdf_path,
                show_progress=False,
                write_images=False,
                ignore_images=True,
            )
        sys.stdout.write(md)
        return 0
    except Exception as e:
        print(f"Error extracting text: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
