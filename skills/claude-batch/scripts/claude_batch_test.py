"""RED tests for Anthropic API version 2026-10-21 validation and single version constant.

No network calls. Uses generic fixture rows only.
"""

import importlib.util
import json
import re
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
BATCH_ROUTER_SCRIPTS = REPO_ROOT / "skills" / "batch-router" / "scripts"
sys.path.insert(0, str(BATCH_ROUTER_SCRIPTS))


def _load(path: Path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


batchlib = _load(BATCH_ROUTER_SCRIPTS / "batchlib.py")
batch_refresh = _load(BATCH_ROUTER_SCRIPTS / "batch_refresh.py")
claude = _load(HERE / "claude_batch.py")


def _valid_row(cid: str = "row-1", **param_overrides) -> dict:
    params = {
        "model": "claude-haiku-5-5",
        "max_tokens": 64,
        "messages": [{"role": "user", "content": "Hello."}],
    }
    params.update(param_overrides)
    return {"custom_id": cid, "params": params}


def _write_jsonl(tmp_path: Path, rows: list[dict], name: str = "requests.jsonl") -> Path:
    p = tmp_path / name
    p.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    return p


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("temperature", 1.0),
        ("top_p", 1.0),
        ("top_k", 40),
    ],
)
def test_validate_refuses_removed_sampling_params(tmp_path: Path, field: str, value):
    row = _valid_row(cid=f"bad-{field}", **{field: value})
    _, errors = claude.validate(_write_jsonl(tmp_path, [row]))
    assert any(field in e and "2026-10-21" in e for e in errors), (
        f"expected error naming {field!r} and API version '2026-10-21', got: {errors}"
    )


def test_validate_refuses_document_block_in_assistant_message(tmp_path: Path):
    row = _valid_row(
        cid="bad-assistant-doc",
        messages=[
            {"role": "user", "content": "Summarize the passage."},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "document",
                        "source": {
                            "type": "text",
                            "media_type": "text/plain",
                            "data": "Sample passage text.",
                        },
                    }
                ],
            },
            {"role": "user", "content": "Continue."},
        ],
    )
    _, errors = claude.validate(_write_jsonl(tmp_path, [row]))
    assert any(
        "document" in e.lower() and "assistant" in e.lower() and "2026-10-21" in e
        for e in errors
    ), f"expected error naming document, assistant, and '2026-10-21', got: {errors}"


def test_validate_refuses_citations_on_user_text_block(tmp_path: Path):
    row = _valid_row(
        cid="bad-user-citations",
        messages=[
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": "Sample excerpt.",
                        "citations": [
                            {
                                "type": "char_location",
                                "cited_text": "Sample",
                                "document_index": 0,
                                "start_char_index": 0,
                                "end_char_index": 6,
                            }
                        ],
                    }
                ],
            }
        ],
    )
    _, errors = claude.validate(_write_jsonl(tmp_path, [row]))
    assert any(
        "citations" in e.lower() and "user" in e.lower() and "2026-10-21" in e
        for e in errors
    ), f"expected error naming citations, user, and '2026-10-21', got: {errors}"


def test_validate_accepts_valid_row(tmp_path: Path):
    rows = [
        _valid_row(cid="ok-plain"),
        _valid_row(
            cid="ok-user-doc",
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "document",
                            "source": {
                                "type": "text",
                                "media_type": "text/plain",
                                "data": "Sample passage text.",
                            },
                        },
                        {"type": "text", "text": "Summarize the passage."},
                    ],
                }
            ],
        ),
    ]
    parsed, errors = claude.validate(_write_jsonl(tmp_path, rows))
    assert errors == []
    assert len(parsed) == 2


def test_batch_refresh_sends_2026_10_21_header(monkeypatch):
    seen_headers: list[dict] = []

    def fake_get(_url: str, headers: dict | None = None, _timeout: int = 60) -> bytes:
        seen_headers.append(dict(headers or {}))
        return json.dumps({"data": [{"id": "claude-haiku-5-5"}], "has_more": False}).encode()

    monkeypatch.setattr(batch_refresh, "_get", fake_get)
    ids = batch_refresh._anthropic_ids("sk-test")
    assert ids == {"claude-haiku-5-5"}
    assert len(seen_headers) == 1
    assert seen_headers[0].get("anthropic-version") == "2026-10-21"


def test_batchlib_defines_2026_10_21_version_constant():
    batchlib_consts = [
        k for k, v in vars(batchlib).items() if k.isupper() and v == "2026-10-21"
    ]
    assert batchlib_consts, "expected batchlib to define a 2026-10-21 version constant"


def test_single_anthropic_version_literal_across_repo():
    # Across skills/ and scripts/ (excluding tests, fixtures, and docs), only one distinct
    # anthropic-version literal exists, it equals 2026-10-21, and it is defined once in batchlib.py.
    skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "tests", "fixtures"}
    code_exts = {".py", ".ts", ".js", ".sh"}
    header_re = re.compile(r"""anthropic-version["']?\s*[:=,]\s*["'](\d{4}-\d{2}-\d{2})["']""", re.I)
    const_re = re.compile(r"""\b[A-Z0-9_]*VERSION\s*=\s*["'](\d{4}-\d{2}-\d{2})["']""")

    hits: list[tuple[str, int, str]] = []
    for root_name in ("skills", "scripts"):
        root = REPO_ROOT / root_name
        if not root.exists():
            continue
        for path in sorted(root.rglob("*")):
            if path.is_symlink() or not path.is_file():
                continue
            if any(part in skip_dirs or part.startswith(".") for part in path.relative_to(REPO_ROOT).parts):
                continue
            if path.suffix not in code_exts:
                continue
            if path.name.endswith("_test.py") or path.name.startswith("test_") or ".test." in path.name:
                continue
            rel = str(path.relative_to(REPO_ROOT))
            for lineno, line in enumerate(path.read_text(errors="replace").splitlines(), 1):
                for pat in (header_re, const_re):
                    for m in pat.finditer(line):
                        hits.append((rel, lineno, m.group(1)))

    distinct_versions = {v for _, _, v in hits}
    assert distinct_versions == {"2026-10-21"}, f"expected only '2026-10-21', found: {hits}"
    assert len(hits) == 1 and hits[0][0] == "skills/batch-router/scripts/batchlib.py", (
        f"expected single definition in batchlib.py, found: {hits}"
    )


# ---- settings the 5.5-generation models reject on every row, and refusal results ----


@pytest.mark.parametrize(
    ("model", "overrides", "needle"),
    [
        ("claude-opus-5-5", {"thinking": {"type": "disabled"}}, "thinking.type disabled"),
        ("claude-sonnet-5-5", {"thinking": {"type": "disabled"}}, "between_tools"),
        ("claude-opus-5-5", {"thinking": {"type": "enabled", "budget_tokens": 2048}}, "budget_tokens"),
        ("claude-haiku-5-5", {"thinking": {"type": "enabled", "budget_tokens": 2048}}, "budget_tokens"),
        ("claude-opus-5-5", {"tool_choice": {"type": "any"}}, "tool_choice any"),
        ("claude-sonnet-5-5", {"tool_choice": {"type": "tool", "name": "extract"}}, "tool_choice tool"),
    ],
)
def test_validate_refuses_settings_the_model_rejects(tmp_path: Path, model, overrides, needle):
    row = _valid_row(cid="bad-setting", model=model, **overrides)
    _, errors = claude.validate(_write_jsonl(tmp_path, [row]))
    assert any(needle in e and model in e for e in errors), f"expected an error naming {needle!r} and {model}, got: {errors}"


@pytest.mark.parametrize(
    ("model", "overrides"),
    [
        ("claude-sonnet-5-5", {"thinking": {"type": "between_tools"}}),
        ("claude-opus-5-5", {"tool_choice": {"type": "auto"}}),
        ("claude-haiku-4-5", {"thinking": {"type": "enabled", "budget_tokens": 2048}}),
    ],
)
def test_validate_accepts_settings_the_model_allows(tmp_path: Path, model, overrides):
    _, errors = claude.validate(_write_jsonl(tmp_path, [_valid_row(cid="ok-setting", model=model, **overrides)]))
    assert errors == []


def _succeeded(cid: str, stop: str, content: list, stop_details=None) -> str:
    msg = {"model": "claude-opus-5-5", "stop_reason": stop, "content": content, "usage": {}}
    if stop_details is not None:
        msg["stop_details"] = stop_details
    return json.dumps({"custom_id": cid, "result": {"type": "succeeded", "message": msg}})


def test_results_never_writes_a_refused_row_as_success(tmp_path: Path, monkeypatch, capsys):
    blob = "\n".join([
        _succeeded("answered", "end_turn", [{"type": "text", "text": "fine"}]),
        _succeeded("declined", "refusal", [], {"type": "refusal", "category": "bio", "explanation": "x"}),
    ])

    class FakeClient:
        def __init__(self, account):
            self.acct = type("A", (), {"name": "test"})()

        def call(self, method, url, body=None, raw=False, **kw):
            if raw:
                return blob.encode()
            return {"processing_status": "ended", "results_url": "https://example.invalid/results"}

    monkeypatch.setattr(claude, "Client", FakeClient)
    out = tmp_path / "out.jsonl"
    args = type("Args", (), {"account": "test", "batch_id": "b1", "out": out, "input": None})()
    rc = claude.cmd_results(args)

    written = [json.loads(line)["custom_id"] for line in out.read_text().splitlines() if line.strip()]
    assert written == ["answered"]
    summary = json.loads(capsys.readouterr().out)
    assert summary["incomplete"] == [{"custom_id": "declined", "stop_reason": "refusal", "reason": "refused (bio)"}]
    assert rc == 1
