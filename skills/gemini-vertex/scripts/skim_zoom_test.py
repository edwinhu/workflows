"""Offline tests for skim_zoom.py: page labelling, cutting, request shape, CLI. No network, no ADC."""
import io
import json
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pypdf
import pytest
from google.genai import types

sys.path.insert(0, str(Path(__file__).parent))
import skim_zoom  # noqa: E402

needs_pdftotext = pytest.mark.skipif(shutil.which("pdftotext") is None, reason="pdftotext not on PATH")
WORDS = ["alpha", "bravo", "charlie"]


def make_pdf(words):
    """Minimal hand-built PDF: one Helvetica page per word, each with a misleading footer."""
    objs = {}
    n = len(words)
    objs[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(n))
    objs[2] = f"<< /Type /Pages /Kids [{kids}] /Count {n} >>".encode()
    font = 3 + 2 * n
    for i, w in enumerate(words):
        stream = f"BT /F1 24 Tf 72 700 Td ({w}) Tj ET BT /F1 10 Tf 72 40 Td (7 / 9) Tj ET".encode()
        objs[3 + 2 * i] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {4 + 2 * i} 0 R "
            f"/Resources << /Font << /F1 {font} 0 R >> >> >>"
        ).encode()
        objs[4 + 2 * i] = b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
    objs[font] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    out = bytearray(b"%PDF-1.4\n")
    offsets = {}
    for k in sorted(objs):
        offsets[k] = len(out)
        out += f"{k} 0 obj\n".encode() + objs[k] + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for k in sorted(objs):
        out += f"{offsets[k]:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


@pytest.fixture
def pdf(tmp_path):
    p = tmp_path / "deck.pdf"
    p.write_bytes(make_pdf(WORDS))
    return str(p)


@needs_pdftotext
def test_label_pages_marks_each_pdf_page(pdf):
    text = skim_zoom.label_pages(pdf)
    for i, word in enumerate(WORDS, 1):
        marker = f"=== PDF page {i} ==="
        assert marker in text
        start = text.index(marker)
        end = text.find("=== PDF page", start + 1)
        section = text[start : end if end != -1 else None]
        assert word in section
        others = [w for w in WORDS if w != word]
        assert not any(o in section for o in others)
    assert "=== PDF page 4 ===" not in text


def test_parse_pages():
    assert skim_zoom.parse_pages("3,5-7") == [3, 5, 6, 7]
    assert skim_zoom.parse_pages("20") == [20]


@pytest.mark.parametrize("bad", ["0", "5-3", "x", "", "1,,2"])
def test_parse_pages_rejects_bad_input(bad):
    with pytest.raises(ValueError):
        skim_zoom.parse_pages(bad)


@needs_pdftotext
def test_cut_pages_keeps_only_requested_page(pdf):
    data = skim_zoom.cut_pages(pdf, [2])
    reader = pypdf.PdfReader(io.BytesIO(data))
    assert len(reader.pages) == 1
    text = reader.pages[0].extract_text()
    assert "bravo" in text and "alpha" not in text


def test_cut_pages_out_of_range(pdf):
    with pytest.raises(ValueError):
        skim_zoom.cut_pages(pdf, [9])


def dump(obj):
    return json.dumps(obj.model_dump(mode="json", exclude_none=True), default=str)


def no_slicing_fields(s):
    low = s.lower()
    return "processing" not in low and "document_metadata" not in low and "documentmetadata" not in low


def test_zoom_request_shape(pdf):
    with mock.patch.object(skim_zoom, "resolve_model", return_value="m-test"):
        model, contents, config = skim_zoom.build_zoom_request(pdf, [2], "what is here?", None)
    assert model == "m-test"
    assert config.media_resolution == types.MediaResolution.MEDIA_RESOLUTION_HIGH
    blobs = [p.inline_data for c in contents for p in c.parts if p.inline_data]
    assert len(blobs) == 1
    assert blobs[0].mime_type == "application/pdf"
    assert blobs[0].data == skim_zoom.cut_pages(pdf, [2])
    assert no_slicing_fields(json.dumps({"c": [dump(c) for c in contents], "cfg": dump(config)}).replace(
        "application/pdf", ""))


@needs_pdftotext
def test_skim_request_is_text_only_with_markers(pdf):
    with mock.patch.object(skim_zoom, "resolve_model", return_value="m-test"):
        model, contents, config = skim_zoom.build_skim_request(pdf, "which page says bravo?", None)
    assert all(p.inline_data is None and p.file_data is None for c in contents for p in c.parts)
    joined = " ".join(p.text for c in contents for p in c.parts if p.text)
    assert "=== PDF page 1 ===" in joined and "=== PDF page 3 ===" in joined
    assert "which page says bravo?" in joined
    assert config.response_mime_type == "application/json"
    assert config.response_schema is not None
    assert no_slicing_fields(dump(config) + joined.lower().replace("processing", ""))


def test_make_client_uses_vertex_global_flex(monkeypatch):
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "proj-x")
    with mock.patch.object(skim_zoom.genai, "Client") as client:
        skim_zoom.make_client()
    kw = client.call_args.kwargs
    assert kw["vertexai"] is True
    assert kw["location"] == "global"
    assert kw["project"] == "proj-x"
    assert kw["http_options"].headers["X-Vertex-AI-LLM-Shared-Request-Type"] == "flex"


def fake_response(text):
    usage = SimpleNamespace(
        prompt_token_count=9096,
        candidates_token_count=40,
        total_token_count=9136,
        prompt_tokens_details=[SimpleNamespace(modality="TEXT", token_count=9096)],
    )
    return SimpleNamespace(text=text, usage_metadata=usage)


@needs_pdftotext
def test_cli_skim_prints_json_and_usage(pdf, capsys):
    resp = fake_response('{"pages": [2], "reason": "bravo is on page 2"}')
    with mock.patch.object(skim_zoom, "make_client", return_value=object()), mock.patch.object(
        skim_zoom, "call_model", return_value=resp
    ) as cm:
        skim_zoom.main(["skim", pdf, "where is bravo?"])
    assert cm.call_count == 1
    out, err = capsys.readouterr()
    assert json.loads(out) == {"pages": [2], "reason": "bravo is on page 2"}
    assert "9096" in err and "40" in err and "9136" in err and "TEXT" in err


def test_cli_zoom_prints_answer_and_usage(pdf, capsys):
    resp = fake_response("the table says X")
    with mock.patch.object(skim_zoom, "make_client", return_value=object()), mock.patch.object(
        skim_zoom, "call_model", return_value=resp
    ) as cm:
        skim_zoom.main(["zoom", pdf, "2", "transcribe"])
    assert cm.call_count == 1
    out, err = capsys.readouterr()
    assert out.strip() == "the table says X"
    assert "9136" in err
