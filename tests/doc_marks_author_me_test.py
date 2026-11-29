"""Every doc-marks mark says whether the reviewer running it wrote it: `authorMe` true, false or null (unknown).

Drive's `author.me`, a Claude Docs row's `actor.self`, and for a docx a `me_name` compared with `w:author` are
the sources; with none of them the answer is null, never a guess. human-review-gate --surface counts a verdict
only from an `authorMe: true` mark, so a wrong true here lets anyone approve a plan.

Run: uv run --with pytest --with pytest-xdist --with lxml python3 -m pytest -q tests/doc_marks_author_me_test.py
"""

from __future__ import annotations

import inspect
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIB = ROOT / "scripts" / "lib"
CLAUDE_DOCS = ROOT / "tests" / "fixtures" / "doc-marks" / "claude-docs.json"
sys.path.insert(0, str(LIB))
import doc_marks  # noqa: E402

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def drive_payload(path: Path) -> Path:
    def user(name, me):
        return {"kind": "drive#user", "displayName": name, "me": me}
    payload = {"kind": "drive#commentList", "comments": [
        {"kind": "drive#comment", "id": "MINE", "createdTime": "2026-11-28T10:00:00Z",
         "modifiedTime": "2026-11-28T10:00:00Z", "author": user("Edwin Hu", True), "content": "APPROVE",
         "resolved": False, "quotedFileContent": {"value": "the plan"}, "replies": []},
        {"kind": "drive#comment", "id": "THEIRS", "createdTime": "2026-11-28T11:00:00Z",
         "modifiedTime": "2026-11-28T11:00:00Z", "author": user("Coauthor", False), "content": "APPROVE",
         "resolved": False, "quotedFileContent": {"value": "the plan"},
         "replies": [{"kind": "drive#reply", "id": "THEIRS.r1", "createdTime": "2026-11-28T12:00:00Z",
                      "modifiedTime": "2026-11-28T12:00:00Z", "author": user("Edwin Hu", True),
                      "content": "noted"}]},
    ]}
    path.write_text(json.dumps(payload))
    return path


def two_author_docx(path: Path) -> Path:
    ct = ('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="xml" ContentType="application/xml"/></Types>')
    doc = (f'<w:document xmlns:w="{W}"><w:body>'
           '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>first words</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>'
           '<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>second words</w:t></w:r><w:commentRangeEnd w:id="1"/></w:p>'
           '</w:body></w:document>')
    com = (f'<w:comments xmlns:w="{W}">'
           '<w:comment w:id="0" w:author="Edwin Hu" w:date="2026-11-28T10:00:00Z"><w:p><w:r><w:t>APPROVE</w:t></w:r></w:p></w:comment>'
           '<w:comment w:id="1" w:author="Coauthor" w:date="2026-11-28T11:00:00Z"><w:p><w:r><w:t>APPROVE</w:t></w:r></w:p></w:comment>'
           '</w:comments>')
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", ct)
        z.writestr("word/document.xml", doc)
        z.writestr("word/comments.xml", com)
    return path


def by_id(s: dict) -> dict:
    return {m["id"]: m for m in s["marks"]}


# ── Google Drive ──────────────────────────────────────────────────────────────

def test_drive_author_me_true_and_false_map_to_author_me(tmp_path):
    s = doc_marks.drive_marks("FILEID", drive_payload(tmp_path / "drive.json"))
    marks = by_id(s)
    assert "authorMe" in marks["MINE"], marks["MINE"]
    assert marks["MINE"]["authorMe"] is True
    assert marks["THEIRS"]["authorMe"] is False


def test_drive_comment_and_reply_keep_author_me_from_comments_py(tmp_path):
    c = doc_marks.comments_module()
    res = c.from_drive_payload(json.loads(drive_payload(tmp_path / "drive.json").read_text()), "FILEID")
    got = {x["id"]: x for x in res["comments"]}
    assert got["MINE"].get("me") is True, got["MINE"]
    assert got["THEIRS"].get("me") is False, got["THEIRS"]
    assert got["THEIRS"]["replies"][0].get("me") is True, got["THEIRS"]["replies"]


# ── Claude Docs ───────────────────────────────────────────────────────────────

def test_claude_docs_actor_self_true_is_author_me_true():
    s = doc_marks.claude_docs_marks(CLAUDE_DOCS)
    assert s["marks"], s
    for m in s["marks"]:
        assert m.get("authorMe") is True, m


def test_claude_docs_actor_without_self_is_not_author_me(tmp_path):
    data = json.loads(CLAUDE_DOCS.read_text())
    for r in data["rows"]:
        r["actor"]["self"] = False
    path = tmp_path / "export.json"
    path.write_text(json.dumps(data))
    s = doc_marks.claude_docs_marks(path)
    assert s["marks"], s
    for m in s["marks"]:
        assert "authorMe" in m and m["authorMe"] is False, m


# ── docx ──────────────────────────────────────────────────────────────────────

def test_docx_marks_accepts_me_name():
    assert "me_name" in inspect.signature(doc_marks.docx_marks).parameters, (
        "docx_marks(path, me_name=...) is how m365 says which w:author is the reviewer")


def test_docx_me_name_matching_w_author_is_author_me_true(tmp_path):
    assert "me_name" in inspect.signature(doc_marks.docx_marks).parameters
    s = doc_marks.docx_marks(two_author_docx(tmp_path / "c.docx"), me_name="Edwin Hu")
    marks = by_id(s)
    assert marks["0"]["author"] == "Edwin Hu" and marks["0"]["authorMe"] is True
    assert marks["1"]["author"] == "Coauthor" and marks["1"]["authorMe"] is False


def test_docx_without_me_name_is_author_me_null(tmp_path):
    s = doc_marks.docx_marks(two_author_docx(tmp_path / "c.docx"))
    assert len(s["marks"]) == 2
    for m in s["marks"]:
        assert "authorMe" in m, m
        assert m["authorMe"] is None, m
