#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pypdf", "google-genai"]
# ///
"""Skim-then-zoom for PDFs on Vertex: find the page cheaply, then read only that page at high resolution.

    skim_zoom.py skim PDF QUESTION        # text-only call; prints {"pages": [...], "reason": "..."}
    skim_zoom.py zoom PDF PAGES QUESTION  # one-page cut sent inline at HIGH resolution; prints the answer

PAGES is like `20` or `3,5-7` (1-indexed PDF pages). Each invocation makes exactly one model call.
Vertex ignores documentMetadata page slicing, so the skim and the cut are done locally.
See references/files-api.md ("Page slicing on Vertex: skim then zoom").
"""
import argparse
import io
import os
import subprocess
import sys
from pathlib import Path

import pypdf
from google import genai
from google.genai import types

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts" / "lib"))
from gemini_models import resolve_model  # noqa: E402

FLEX_HEADER = {"X-Vertex-AI-LLM-Shared-Request-Type": "flex"}

SKIM_PROMPT = (
    "Below is the text of a PDF, one section per page. Each section starts with a marker line "
    "`=== PDF page N ===`, where N is the 1-indexed PDF page. Answer with PDF page numbers taken from "
    "those markers only. Ignore any slide, footer or printed page numbers inside the text.\n\n"
    "Question: {question}\n\nReturn JSON: {{\"pages\": [PDF page numbers that answer the question], "
    "\"reason\": \"one sentence\"}}.\n\n{text}"
)

SKIM_SCHEMA = {
    "type": "OBJECT",
    "properties": {"pages": {"type": "ARRAY", "items": {"type": "INTEGER"}}, "reason": {"type": "STRING"}},
    "required": ["pages", "reason"],
}


def label_pages(pdf_path: str) -> str:
    """Per-page text from one pdftotext call, each page preceded by `=== PDF page N ===`."""
    out = subprocess.run(
        ["pdftotext", "-layout", str(pdf_path), "-"], capture_output=True, text=True, check=True
    ).stdout
    pages = out.split("\f")
    if pages and not pages[-1].strip():
        pages.pop()
    return "\n".join(f"=== PDF page {i} ===\n{t.rstrip()}\n" for i, t in enumerate(pages, 1))


def parse_pages(spec: str) -> list[int]:
    """'3,5-7' -> [3, 5, 6, 7]; raises ValueError on anything malformed."""
    pages: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        try:
            if "-" in part:
                a, b = (int(x) for x in part.split("-", 1))
            else:
                a = b = int(part)
        except ValueError:
            raise ValueError(f"bad page spec {part!r} in {spec!r}") from None
        if a < 1 or b < a:
            raise ValueError(f"bad page range {part!r}: pages are 1-indexed and ranges ascend")
        pages.extend(range(a, b + 1))
    return pages


def cut_pages(pdf_path: str, pages: list[int]) -> bytes:
    """New in-memory PDF holding only the given 1-indexed pages."""
    reader = pypdf.PdfReader(str(pdf_path))
    n = len(reader.pages)
    writer = pypdf.PdfWriter()
    for p in pages:
        if not 1 <= p <= n:
            raise ValueError(f"page {p} out of range: PDF has {n} pages")
        writer.add_page(reader.pages[p - 1])
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def build_skim_request(pdf_path: str, question: str, model: str | None):
    text = SKIM_PROMPT.format(question=question, text=label_pages(pdf_path))
    contents = [types.Content(role="user", parts=[types.Part.from_text(text=text)])]
    config = types.GenerateContentConfig(response_mime_type="application/json", response_schema=SKIM_SCHEMA)
    return resolve_model("vision", model), contents, config


def build_zoom_request(pdf_path: str, pages: list[int], question: str, model: str | None):
    part = types.Part.from_bytes(data=cut_pages(pdf_path, pages), mime_type="application/pdf")
    config = types.GenerateContentConfig(media_resolution=types.MediaResolution.MEDIA_RESOLUTION_HIGH)
    contents = [types.Content(role="user", parts=[part, types.Part.from_text(text=question)])]
    return resolve_model("vision", model), contents, config


def make_client():
    return genai.Client(
        vertexai=True,
        project=os.environ.get("GOOGLE_CLOUD_PROJECT"),
        location="global",
        http_options=types.HttpOptions(headers=FLEX_HEADER),
    )


def call_model(client, model, contents, config):
    """The only network touchpoint."""
    return client.models.generate_content(model=model, contents=contents, config=config)


def print_usage(response) -> None:
    u = response.usage_metadata
    print(
        f"usage: prompt={u.prompt_token_count} candidates={u.candidates_token_count} total={u.total_token_count}",
        file=sys.stderr,
    )
    for d in u.prompt_tokens_details or []:
        print(f"usage: prompt_tokens_details {d.modality}={d.token_count}", file=sys.stderr)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", help="model override (default: the 'vision' role)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sk = sub.add_parser("skim")
    sk.add_argument("pdf")
    sk.add_argument("question")
    zm = sub.add_parser("zoom")
    zm.add_argument("pdf")
    zm.add_argument("pages")
    zm.add_argument("question")
    args = ap.parse_args(argv)

    if args.cmd == "skim":
        req = build_skim_request(args.pdf, args.question, args.model)
    else:
        req = build_zoom_request(args.pdf, parse_pages(args.pages), args.question, args.model)
    response = call_model(make_client(), *req)
    print(response.text)
    print_usage(response)
    return 0


if __name__ == "__main__":
    sys.exit(main())
