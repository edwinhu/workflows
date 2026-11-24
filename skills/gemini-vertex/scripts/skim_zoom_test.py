"""Offline tests for skim_zoom.py (Vertex native page slicing). No network, no ADC."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest
from google.genai import types

sys.path.insert(0, str(Path(__file__).parent))
import skim_zoom  # noqa: E402

SAMPLE_PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"


@pytest.fixture
def pdf(tmp_path):
    p = tmp_path / "deck.pdf"
    p.write_bytes(SAMPLE_PDF)
    return str(p)


def test_parse_range_valid():
    assert skim_zoom.parse_range("20") == (20, 20)
    assert skim_zoom.parse_range("3-5") == (3, 5)


@pytest.mark.parametrize("bad", ["0", "5-3", "3,5", "x", "", "1-2-3", "-5", "3-"])
def test_parse_range_rejects_invalid(bad):
    with pytest.raises(ValueError):
        skim_zoom.parse_range(bad)


def test_skim_part_carries_page_text_and_inline_pdf_bytes(pdf):
    with mock.patch.object(skim_zoom, "resolve_model", return_value="gemini-4-hydrogen"):
        model, contents, config = skim_zoom.build_skim_request(pdf, "which page has table X?", None)
    assert model == "gemini-4-hydrogen"
    pdf_parts = [p for c in contents for p in c.parts if p.inline_data is not None]
    assert len(pdf_parts) == 1
    part = pdf_parts[0]
    assert part.inline_data.mime_type == "application/pdf"
    assert part.inline_data.data == SAMPLE_PDF
    assert part.file_data is None
    assert part.document_metadata is not None
    layers = [getattr(x, "value", x) for x in (part.document_metadata.content_layers or [])]
    assert layers == ["PAGE_TEXT"]
    assert config.response_mime_type == "application/json"
    assert config.response_schema is not None
    assert (config.max_output_tokens or 0) >= 4096


def test_zoom_part_carries_range_page_image_and_part_media_resolution_high(pdf):
    with mock.patch.object(skim_zoom, "resolve_model", return_value="gemini-4-hydrogen"):
        model, contents, config = skim_zoom.build_zoom_request(pdf, (3, 5), "transcribe table X", None)
    assert model == "gemini-4-hydrogen"
    pdf_parts = [p for c in contents for p in c.parts if p.inline_data is not None]
    assert len(pdf_parts) == 1
    part = pdf_parts[0]
    assert part.inline_data.mime_type == "application/pdf"
    assert part.inline_data.data == SAMPLE_PDF
    assert part.document_metadata is not None
    assert part.document_metadata.start_page == 3
    assert part.document_metadata.end_page == 5
    layers = [getattr(x, "value", x) for x in (part.document_metadata.content_layers or [])]
    assert layers == ["PAGE_IMAGE"]
    assert part.media_resolution is not None
    assert getattr(part.media_resolution.level, "value", part.media_resolution.level) == "MEDIA_RESOLUTION_HIGH"
    assert (config.max_output_tokens or 0) >= 4096


def test_gs_uri_uses_file_data_not_inline_data():
    uri = "gs://my-bucket/deck.pdf"
    with mock.patch.object(skim_zoom, "resolve_model", return_value="gemini-4-hydrogen"):
        _, skim_contents, _ = skim_zoom.build_skim_request(uri, "which page?", None)
        _, zoom_contents, _ = skim_zoom.build_zoom_request(uri, (20, 20), "read table", None)
    for contents in (skim_contents, zoom_contents):
        file_parts = [p for c in contents for p in c.parts if p.file_data is not None]
        assert len(file_parts) == 1
        assert file_parts[0].file_data.file_uri == uri
        assert file_parts[0].file_data.mime_type == "application/pdf"
        assert file_parts[0].inline_data is None


def test_make_client_vertex_global_v1beta1_no_flex_header(monkeypatch):
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "proj-x")
    with mock.patch.object(skim_zoom.genai, "Client") as client:
        skim_zoom.make_client()
    kw = client.call_args.kwargs
    assert kw["vertexai"] is True
    assert kw["location"] == "global"
    assert kw["project"] == "proj-x"
    opts = kw["http_options"]
    assert isinstance(opts, types.HttpOptions)
    assert opts.api_version == "v1beta1"
    headers = opts.headers or {}
    assert "X-Vertex-AI-LLM-Shared-Request-Type" not in headers


def test_gemini_3_model_refused_nonzero_exit_no_client_call(pdf, capsys):
    with mock.patch.object(skim_zoom, "make_client") as mc, mock.patch.object(
        skim_zoom, "call_model"
    ) as cm:
        rc = skim_zoom.main(["--model", "gemini-3.8-flash", "skim", pdf, "which page?"])
    assert rc != 0
    assert mc.call_count == 0
    assert cm.call_count == 0
    err = capsys.readouterr().err
    assert "gemini-4" in err.lower() or "gemini 4" in err.lower()


def fake_response(text):
    usage = SimpleNamespace(
        prompt_token_count=8917,
        candidates_token_count=42,
        total_token_count=8959,
        prompt_tokens_details=[SimpleNamespace(modality="DOCUMENT", token_count=8917)],
    )
    return SimpleNamespace(text=text, usage_metadata=usage)


def test_cli_skim_prints_json_and_usage(pdf, capsys):
    resp = fake_response('{"pages": [20], "reason": "table X is on page 20"}')
    with mock.patch.object(skim_zoom, "make_client", return_value=object()), mock.patch.object(
        skim_zoom, "call_model", return_value=resp
    ) as cm:
        rc = skim_zoom.main(["skim", pdf, "where is table X?"])
    assert rc == 0
    assert cm.call_count == 1
    out, err = capsys.readouterr()
    assert json.loads(out) == {"pages": [20], "reason": "table X is on page 20"}
    assert "8917" in err and "42" in err and "8959" in err and "DOCUMENT" in err


def test_cli_zoom_prints_answer_and_usage(pdf, capsys):
    resp = fake_response("the table says X")
    with mock.patch.object(skim_zoom, "make_client", return_value=object()), mock.patch.object(
        skim_zoom, "call_model", return_value=resp
    ) as cm:
        rc = skim_zoom.main(["zoom", pdf, "20", "transcribe"])
    assert rc == 0
    assert cm.call_count == 1
    out, err = capsys.readouterr()
    assert out.strip() == "the table says X"
    assert "8959" in err
