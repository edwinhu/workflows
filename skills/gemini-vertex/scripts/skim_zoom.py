#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["google-genai>=3.4"]
# ///
"""Skim-then-zoom for PDFs on Vertex using native Gemini 4 page slicing.

    skim_zoom.py skim PDF QUESTION         # PAGE_TEXT whole doc; prints {"pages": [...], "reason": "..."}
    skim_zoom.py zoom PDF RANGE QUESTION   # PAGE_IMAGE on RANGE at HIGH resolution; prints the answer

PDF may be a local path (sent inline) or a gs:// URI (sent as file_data).
RANGE is N or N-M (one 1-indexed contiguous range). Each invocation makes one model call.
Requires a Gemini 4 model: Vertex ignores Part.documentMetadata on Gemini 3.x (measured 2026-11-23),
and Vertex Flex rejects Gemini 4, so calls use standard-tier Vertex v1beta1 on location=global.
Part.document_metadata needs google-genai>=3.4 (Python>=3.11).
See references/files-api.md ("Page slicing on Vertex (2026-11-23)").
"""
import argparse
import os
import re
import sys
from pathlib import Path

from google import genai
from google.genai import types

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts" / "lib"))
from gemini_models import resolve_model  # noqa: E402

MAX_OUTPUT_TOKENS = 8192
RANGE_RE = re.compile(r"^\s*(\d+)(?:\s*-\s*(\d+))?\s*$")

SKIM_PROMPT = (
    "Find which 1-indexed PDF pages answer the question below. "
    "Use 1-indexed PDF page numbers only; ignore any printed slide, footer, or document page numbers.\n\n"
    "Question: {question}\n\n"
    'Return JSON: {{"pages": [1-indexed PDF page numbers], "reason": "one sentence"}}.'
)

SKIM_SCHEMA = {
    "type": "OBJECT",
    "properties": {"pages": {"type": "ARRAY", "items": {"type": "INTEGER"}}, "reason": {"type": "STRING"}},
    "required": ["pages", "reason"],
}


def parse_range(spec: str) -> tuple[int, int]:
    """'20' -> (20, 20), '3-5' -> (3, 5); raises ValueError on anything else."""
    m = RANGE_RE.match(spec)
    if not m:
        raise ValueError(f"bad page range {spec!r}: expected N or N-M (one contiguous 1-indexed range)")
    start = int(m.group(1))
    end = int(m.group(2)) if m.group(2) is not None else start
    if start < 1 or end < start:
        raise ValueError(f"bad page range {spec!r}: pages are 1-indexed and ranges must ascend")
    return start, end


def require_gemini4(model: str) -> str:
    if not model.startswith("gemini-4"):
        raise ValueError(
            f"Vertex ignores documentMetadata on Gemini 3.x (measured 2026-11-23); "
            f"pass a Gemini 4 model (got {model!r})"
        )
    return model


def make_pdf_part(source: str, *, document_metadata, media_resolution=None) -> types.Part:
    kwargs: dict = {"document_metadata": document_metadata}
    if media_resolution is not None:
        kwargs["media_resolution"] = media_resolution
    if source.startswith("gs://"):
        kwargs["file_data"] = types.FileData(file_uri=source, mime_type="application/pdf")
    else:
        kwargs["inline_data"] = types.Blob(data=Path(source).read_bytes(), mime_type="application/pdf")
    return types.Part(**kwargs)


def build_skim_request(source: str, question: str, model: str | None):
    resolved = require_gemini4(resolve_model("vision", model))
    pdf_part = make_pdf_part(
        source,
        document_metadata=types.DocumentMetadata(content_layers=["PAGE_TEXT"]),
    )
    prompt = SKIM_PROMPT.format(question=question)
    contents = [types.Content(role="user", parts=[pdf_part, types.Part.from_text(text=prompt)])]
    config = types.GenerateContentConfig(
        response_mime_type="application/json",
        response_schema=SKIM_SCHEMA,
        max_output_tokens=MAX_OUTPUT_TOKENS,
    )
    return resolved, contents, config


def build_zoom_request(source: str, page_range: tuple[int, int], question: str, model: str | None):
    resolved = require_gemini4(resolve_model("vision", model))
    start, end = page_range
    pdf_part = make_pdf_part(
        source,
        document_metadata=types.DocumentMetadata(
            start_page=start,
            end_page=end,
            content_layers=["PAGE_IMAGE"],
        ),
        media_resolution=types.PartMediaResolution(level="MEDIA_RESOLUTION_HIGH"),
    )
    contents = [types.Content(role="user", parts=[pdf_part, types.Part.from_text(text=question)])]
    config = types.GenerateContentConfig(max_output_tokens=MAX_OUTPUT_TOKENS)
    return resolved, contents, config


def make_client():
    return genai.Client(
        vertexai=True,
        project=os.environ.get("GOOGLE_CLOUD_PROJECT"),
        location="global",
        http_options=types.HttpOptions(api_version="v1beta1"),
    )


def call_model(client, model, contents, config):
    """The only network touchpoint."""
    return client.models.generate_content(model=model, contents=contents, config=config)


def print_usage(response) -> None:
    u = response.usage_metadata
    if u is None:
        return
    print(
        f"usage: prompt={u.prompt_token_count} candidates={u.candidates_token_count} total={u.total_token_count}",
        file=sys.stderr,
    )
    for d in u.prompt_tokens_details or []:
        print(f"usage: prompt_tokens_details {d.modality}={d.token_count}", file=sys.stderr)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", help="Gemini 4 model override (default: the 'vision' role)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sk = sub.add_parser("skim")
    sk.add_argument("pdf")
    sk.add_argument("question")
    zm = sub.add_parser("zoom")
    zm.add_argument("pdf")
    zm.add_argument("range")
    zm.add_argument("question")
    args = ap.parse_args(argv)

    try:
        if args.cmd == "skim":
            req = build_skim_request(args.pdf, args.question, args.model)
        else:
            req = build_zoom_request(args.pdf, parse_range(args.range), args.question, args.model)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    response = call_model(make_client(), *req)
    print(response.text)
    print_usage(response)
    return 0


if __name__ == "__main__":
    sys.exit(main())
