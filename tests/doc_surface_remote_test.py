"""doc-surface remote transports (google-docs via gws, m365 via Graph + curl), with every external
program stubbed on PATH. Nothing here touches the network.

The stubs (written per test into a tmp bin dir prepended to PATH) each append one JSON line
{"prog", "argv", "token", "stdin"} to $STUB_LOG, where token is $GOOGLE_WORKSPACE_CLI_TOKEN as gws saw it
and stdin is everything the program was fed on stdin. A bearer token may travel on stdin (curl's `-H @-`)
or in the environment, never on argv, where any process on the machine reads it in `ps`.

  ortie   prints TESTTOKEN for `... token show`
  gws     prints {"id": "DOC123", ...} (a Drive file resource), or markdown for an export
  curl    status from $CURL_STATUS (default 200). The body is chosen by URL: createLink -> a
          sharing link, .../versions/<id>/content -> "# first version", .../versions -> a version list
          (newest first, as Graph returns it), a PUT/upload to ...:/content -> a driveItem, any other
          /content -> the bytes of $CURL_CONTENT_FILE when set, else "# latest version", /v1.0/me ->
          a user whose displayName is "Edwin Hu", anything else -> a drive. The body goes to -o/--output when
          given, else stdout. `-w FMT` prints FMT with %{http_code} filled in; -i/--include and
          -D/--dump-header emit an `HTTP/1.1 <status>` header; -f/--fail exits 22 on status >= 400.
  pandoc  copies its input file (or stdin) to -o/--output (or stdout)

Run: uv run --with pytest --with pytest-xdist --with lxml python3 -m pytest -q tests/doc_surface_remote_test.py
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
REMOTE = ROOT / "scripts" / "lib" / "doc_surface_remote.py"
TOKEN = "TESTTOKEN"
SHARE_URL = "https://contoso.sharepoint.com/:w:/g/personal/share-link"
ITEM_URL = "https://contoso.sharepoint.com/personal/Claude%20Reviews/Plan%20X.docx"
ME = "Edwin Hu"

LOGGER = r'''
import json, os, sys
STDIN_B = b"" if sys.stdin is None or sys.stdin.isatty() else sys.stdin.buffer.read()
def log(prog):
    with open(os.environ["STUB_LOG"], "a") as f:
        f.write(json.dumps({"prog": prog, "argv": sys.argv[1:],
                            "token": os.environ.get("GOOGLE_WORKSPACE_CLI_TOKEN"),
                            "stdin": STDIN_B.decode("utf-8", "replace")}) + "\n")
'''

ORTIE = LOGGER + r'''
log("ortie")
if "token" in sys.argv:
    print("TESTTOKEN")
'''

GWS = LOGGER + r'''
log("gws")
args = " ".join(sys.argv[1:])
if "revisions" in args:  # before export: the revisions list asks for exportLinks
    link = "https://docs.google.com/feeds/download/documents/export/Export?id=DOC123&revision=%s&exportFormat=md"
    print(json.dumps({"revisions": [
        {"id": "1", "modifiedTime": "2026-11-28T10:00:00Z", "exportLinks": {"text/markdown": link % "1"}},
        {"id": "2", "modifiedTime": "2026-11-28T11:00:00Z", "exportLinks": {"text/markdown": link % "2"}}]}))
elif "export" in args:
    out = None
    for i, a in enumerate(sys.argv):
        if a in ("-o", "--output") and i + 1 < len(sys.argv):
            out = sys.argv[i + 1]
    body = "# exported plan\n\nA paragraph.\n"
    if out:
        open(out, "w").write(body)
    else:
        sys.stdout.write(body)
else:
    print(json.dumps({"kind": "drive#file", "id": "DOC123", "name": "Plan X",
                      "mimeType": "application/vnd.google-apps.document",
                      "webViewLink": "https://docs.google.com/document/d/DOC123/edit"}))
'''

CURL = LOGGER + r'''
log("curl")
argv = sys.argv[1:]
status = int(os.environ.get("CURL_STATUS", "200"))
url = next((a for a in argv if a.startswith("http")), "")
method = "GET"
out = wfmt = dump = None
include = fail = upload = False
i = 0
while i < len(argv):
    a = argv[i]
    nxt = argv[i + 1] if i + 1 < len(argv) else None
    if a in ("-X", "--request"): method = nxt; i += 1
    elif a in ("-o", "--output"): out = nxt; i += 1
    elif a in ("-w", "--write-out"): wfmt = nxt; i += 1
    elif a in ("-D", "--dump-header"): dump = nxt; i += 1
    elif a in ("-T", "--upload-file"): upload = True; i += 1
    elif a in ("--data-binary", "-d", "--data"): upload = upload or method == "PUT"; i += 1
    elif a in ("--include",): include = True
    elif a in ("--fail", "--fail-with-body"): fail = True
    elif re.fullmatch(r"-[A-Za-z]+", a) and not set(a[1:]) & set("XowDTdHu"):
        include = include or "i" in a
        fail = fail or "f" in a
    i += 1
if upload and method == "GET":
    method = "PUT"
if status >= 400:
    body = json.dumps({"error": {"code": "accessDenied" if status == 403 else "InvalidAuthenticationToken",
                                 "message": "Access denied"}})
elif "createLink" in url:
    body = json.dumps({"id": "perm1", "roles": ["write"],
                       "link": {"type": "edit", "scope": "organization", "webUrl": "%s"}})
elif re.search(r"/versions/[^/]+/content", url):
    body = "# first version\n\nThe first paragraph.\n"
elif url.rstrip("/").endswith("/versions"):
    body = json.dumps({"value": [
        {"id": "3.0", "lastModifiedDateTime": "2026-11-28T12:00:00Z", "size": 300},
        {"id": "2.0", "lastModifiedDateTime": "2026-11-28T11:00:00Z", "size": 200},
        {"id": "1.0", "lastModifiedDateTime": "2026-11-28T10:00:00Z", "size": 100}]})
elif ":/content" in url and method == "PUT":
    body = json.dumps({"id": "ITEM1", "name": "Plan X.docx",
                       "webUrl": "https://contoso.sharepoint.com/personal/Claude%%20Reviews/Plan%%20X.docx"})
elif "/content" in url and os.environ.get("CURL_CONTENT_FILE"):
    body = open(os.environ["CURL_CONTENT_FILE"], "rb").read()
elif "/content" in url:
    body = "# latest version\n\nThe edited paragraph.\n"
elif re.search(r"/v1\.0/me(\?|$)", url):
    body = json.dumps({"id": "user1", "displayName": "%s", "userPrincipalName": "eh@contoso.com"})
else:
    body = json.dumps({"id": "drive1", "driveType": "business", "owner": {"user": {"displayName": "Test"}}})
head = "HTTP/1.1 %%d\r\ncontent-type: application/json\r\n\r\n" %% status
if dump:
    open(dump, "w").write(head)
if isinstance(body, str):
    body = body.encode()
if out:
    open(out, "wb").write(body)
else:
    sys.stdout.write(head if include else "")
    sys.stdout.flush()
    sys.stdout.buffer.write(body)
    sys.stdout.buffer.flush()
if wfmt:
    sys.stdout.write(wfmt.replace("%%{http_code}", str(status)).replace("%%{response_code}", str(status)).replace("\\n", "\n"))
if fail and status >= 400:
    sys.exit(22)
''' % (SHARE_URL, ME)

CURL = "import re\n" + CURL

PANDOC = LOGGER + r'''
log("pandoc")
argv = sys.argv[1:]
out = None
inputs = []
i = 0
while i < len(argv):
    a = argv[i]
    if a in ("-o", "--output"):
        out = argv[i + 1]; i += 2; continue
    if a.startswith("--output="):
        out = a.split("=", 1)[1]
    elif a in ("-f", "-t", "--from", "--to", "-r", "-w", "--reference-doc", "--resource-path"):
        i += 2; continue
    elif not a.startswith("-"):
        inputs.append(a)
    i += 1
data = open(inputs[0], "rb").read() if inputs else STDIN_B
if out:
    open(out, "wb").write(data)
else:
    sys.stdout.buffer.write(data)
'''


@pytest.fixture
def world(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, src in (("ortie", ORTIE), ("gws", GWS), ("curl", CURL), ("pandoc", PANDOC)):
        p = bin_dir / name
        p.write_text(f"#!{sys.executable}\n" + src)
        p.chmod(0o755)
    home = tmp_path / "home"
    home.mkdir()
    log = tmp_path / "calls.jsonl"
    env = {k: v for k, v in os.environ.items() if k not in ("GOOGLE_WORKSPACE_CLI_TOKEN", "CURL_STATUS")}
    env.update(PATH=f"{bin_dir}{os.pathsep}{env.get('PATH', '')}", HOME=str(home), STUB_LOG=str(log),
               TMPDIR=str(tmp_path))
    md = tmp_path / "plan.md"
    md.write_text("# Plan X\n\nA paragraph of prose.\n")
    return {"env": env, "log": log, "md": md, "tmp": tmp_path}


def run(world, *args, status: int | None = None, extra_env: dict | None = None):
    env = dict(world["env"])
    if status is not None:
        env["CURL_STATUS"] = str(status)
    env.update(extra_env or {})
    return subprocess.run([sys.executable, str(REMOTE), *map(str, args)], capture_output=True, text=True,
                          env=env, check=False, timeout=60, cwd=world["tmp"], stdin=subprocess.DEVNULL)


def calls(world, prog: str | None = None) -> list[dict]:
    if not world["log"].exists():
        return []
    rows = [json.loads(ln) for ln in world["log"].read_text().splitlines() if ln.strip()]
    return [r for r in rows if prog is None or r["prog"] == prog]


def has_pair(argv: list[str], a: str, b: str) -> bool:
    return any(x == a and y == b for x, y in zip(argv, argv[1:]))


def url_of(argv: list[str]) -> str:
    return next((a for a in argv if a.startswith("https://")), "")


def bearer(call: dict) -> bool:
    """The token reached the program as a stdin `Authorization: Bearer` header line, and not on argv."""
    on_stdin = any(ln.strip() == f"Authorization: Bearer {TOKEN}" for ln in call["stdin"].splitlines())
    return on_stdin and not any(TOKEN in a for a in call["argv"])


def is_upload(argv: list[str]) -> bool:
    return (has_pair(argv, "-X", "PUT") or has_pair(argv, "--request", "PUT")
            or "-T" in argv or "--upload-file" in argv)


# ----------------------------------------------------------------------------------- probe


def test_probe_m365_200_is_ok_and_gets_the_drive_with_the_ortie_token(world):
    r = run(world, "probe", "--surface", "m365", status=200)
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    assert any(has_pair(c["argv"], "-a", "msgraph") for c in calls(world, "ortie"))
    drive = [c for c in calls(world, "curl")
             if re.search(r"graph\.microsoft\.com/v1\.0/me/drive(\?|$)", url_of(c["argv"]))]
    assert drive, calls(world)
    argv = drive[0]["argv"]
    assert bearer(drive[0]), drive[0]
    assert not any(has_pair(argv, f, m) for f in ("-X", "--request") for m in ("POST", "PUT", "PATCH", "DELETE"))


@pytest.mark.parametrize("status", [401, 403])
def test_probe_m365_denied_exits_4_naming_the_files_consent(world, status):
    r = run(world, "probe", "--surface", "m365", status=status)
    assert r.returncode == 4, f"exit {r.returncode}: {r.stderr}"
    assert "Files.ReadWrite" in r.stderr
    assert calls(world, "curl"), "probe never called Graph"


# ------------------------------------------------------------------------------- claude-docs


@pytest.mark.parametrize("cmd", [["push", "--title", "Plan X"], ["pull", "--doc", "abc"], ["comments", "--doc", "abc"]])
def test_claude_docs_is_the_main_threads_connector(world, cmd):
    args = [cmd[0], "--surface", "claude-docs", *cmd[1:]]
    if cmd[0] == "push":
        args.append(world["md"])
    r = run(world, *args)
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
    assert "connector" in r.stderr.lower()
    assert calls(world) == []


# ------------------------------------------------------------------------------- google-docs


def test_push_google_docs_uses_gws_with_the_google_token(world):
    r = run(world, "push", "--surface", "google-docs", "--title", "Plan X", world["md"])
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    out = json.loads(r.stdout)
    assert out["docId"] == "DOC123"
    assert "DOC123" in out["url"]
    assert any(has_pair(c["argv"], "-a", "google") for c in calls(world, "ortie"))
    gws = calls(world, "gws")
    assert gws, calls(world)
    assert all(c["token"] == TOKEN for c in gws)
    assert calls(world, "curl") == []


def test_pull_google_docs_exports_markdown(world):
    r = run(world, "pull", "--surface", "google-docs", "--doc", "DOC123", "--version", "latest")
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    assert "# exported plan" in r.stdout
    gws = calls(world, "gws")
    assert any("DOC123" in " ".join(c["argv"]) and "export" in " ".join(c["argv"]) for c in gws), gws
    assert any("text/markdown" in " ".join(c["argv"]) for c in gws), gws


# ------------------------------------------------------------------------------------- m365


def uploads_under_claude_reviews(curl: list[dict]) -> list[dict]:
    return [c for c in curl if is_upload(c["argv"])
            and re.search(r"Claude(%20| )Reviews", url_of(c["argv"]))
            and url_of(c["argv"]).endswith(":/content")]


def test_push_m365_uploads_under_claude_reviews(world):
    r = run(world, "push", "--surface", "m365", "--title", "Plan X", world["md"])
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    curl = calls(world, "curl")
    assert uploads_under_claude_reviews(curl), curl
    assert all(bearer(c) for c in curl), curl
    assert any(has_pair(c["argv"], "-a", "msgraph") for c in calls(world, "ortie"))
    assert json.loads(r.stdout)["docId"] == "ITEM1"


def test_push_m365_by_default_shares_nothing_and_returns_the_items_own_url(world):
    r = run(world, "push", "--surface", "m365", "--title", "Plan X", world["md"])
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    curl = calls(world, "curl")
    assert uploads_under_claude_reviews(curl), curl
    assert not [c for c in curl if "createLink" in url_of(c["argv"])], "a default push created a sharing link"
    out = json.loads(r.stdout)
    assert out == {"docId": "ITEM1", "url": ITEM_URL}


def test_push_m365_share_organization_posts_an_org_edit_link(world):
    r = run(world, "push", "--surface", "m365", "--share", "organization", "--title", "Plan X", world["md"])
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    curl = calls(world, "curl")
    assert uploads_under_claude_reviews(curl), curl
    links = [c for c in curl if url_of(c["argv"]).endswith("/items/ITEM1/createLink")]
    assert len(links) == 1, curl
    argv = links[0]["argv"]
    assert has_pair(argv, "-X", "POST") or has_pair(argv, "--request", "POST"), argv
    body = next(json.loads(y) for x, y in zip(argv, argv[1:]) if x in ("--data-binary", "-d", "--data", "--json"))
    assert body == {"type": "edit", "scope": "organization"}, body
    assert bearer(links[0]), links[0]
    assert json.loads(r.stdout) == {"docId": "ITEM1", "url": SHARE_URL}


def test_pull_m365_first_version_reads_the_versions_list(world):
    r = run(world, "pull", "--surface", "m365", "--doc", "ITEM1", "--version", "first")
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    curl = calls(world, "curl")
    assert any(url_of(c["argv"]).rstrip("/").endswith("/versions") for c in curl), curl
    # the oldest entry of the newest-first list is 1.0
    assert any(re.search(r"/versions/1\.0/content", url_of(c["argv"])) for c in curl), curl
    assert "first version" in r.stdout


def test_pull_m365_latest_downloads_content_without_versions(world):
    r = run(world, "pull", "--surface", "m365", "--doc", "ITEM1", "--version", "latest")
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    curl = calls(world, "curl")
    assert any(re.search(r"/items/ITEM1/content$", url_of(c["argv"])) for c in curl), curl
    assert not any("/versions" in url_of(c["argv"]) for c in curl)
    assert "latest version" in r.stdout


# ----------------------------------------------------------------------------- token off argv


@pytest.mark.parametrize("cmd", [
    ["probe", "--surface", "m365"],
    ["push", "--surface", "m365", "--title", "Plan X", "@MD"],
    ["push", "--surface", "m365", "--share", "organization", "--title", "Plan X", "@MD"],
    ["pull", "--surface", "m365", "--doc", "ITEM1", "--version", "first"],
    ["pull", "--surface", "m365", "--doc", "ITEM1", "--version", "latest"],
    ["comments", "--surface", "m365", "--doc", "ITEM1"],
    ["push", "--surface", "google-docs", "--title", "Plan X", "@MD"],
    ["pull", "--surface", "google-docs", "--doc", "DOC123", "--version", "first"],
    ["pull", "--surface", "google-docs", "--doc", "DOC123", "--version", "latest"],
], ids=lambda c: "-".join(x for x in c if not x.startswith(("@", "Plan"))))
def test_the_token_is_on_no_argv(world, cmd):
    docx = two_author_docx(world["tmp"] / "served.docx")
    r = run(world, *[world["md"] if a == "@MD" else a for a in cmd], extra_env={"CURL_CONTENT_FILE": str(docx)}
            if cmd[0] == "comments" else None)
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    rows = calls(world)
    assert [c for c in rows if c["prog"] != "ortie"], rows
    leaked = [c for c in rows if any(TOKEN in a for a in c["argv"])]
    assert not leaked, f"the bearer token is on argv: {leaked}"
    for c in calls(world, "curl"):
        assert bearer(c), f"curl got no stdin Authorization header: {c}"


# --------------------------------------------------------------------------- authorMe from /me


def two_author_docx(path: Path) -> Path:
    import zipfile
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    ct = ('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="xml" ContentType="application/xml"/></Types>')
    doc = (f'<w:document xmlns:w="{w}"><w:body>'
           '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>first words</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>'
           '<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>second words</w:t></w:r><w:commentRangeEnd w:id="1"/></w:p>'
           '</w:body></w:document>')
    com = (f'<w:comments xmlns:w="{w}">'
           f'<w:comment w:id="0" w:author="{ME}" w:date="2026-11-28T10:00:00Z"><w:p><w:r><w:t>APPROVE</w:t></w:r></w:p></w:comment>'
           '<w:comment w:id="1" w:author="Coauthor" w:date="2026-11-28T11:00:00Z"><w:p><w:r><w:t>APPROVE</w:t></w:r></w:p></w:comment>'
           '</w:comments>')
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", ct)
        z.writestr("word/document.xml", doc)
        z.writestr("word/comments.xml", com)
    return path


def test_comments_m365_marks_author_me_exactly_for_the_me_display_name(world):
    docx = two_author_docx(world["tmp"] / "served.docx")
    r = run(world, "comments", "--surface", "m365", "--doc", "ITEM1", extra_env={"CURL_CONTENT_FILE": str(docx)})
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    s = json.loads(r.stdout)
    assert s["file"] == "ITEM1"
    assert sorted(m["author"] for m in s["marks"]) == ["Coauthor", ME], s
    assert all("authorMe" in m for m in s["marks"]), s["marks"]
    assert {m["author"]: m["authorMe"] for m in s["marks"]} == {ME: True, "Coauthor": False}
    me_calls = [c for c in calls(world, "curl") if re.search(r"/v1\.0/me(\?|$)", url_of(c["argv"]))]
    assert me_calls, "comments never asked Graph /me who the reviewer is"
    assert all(bearer(c) for c in me_calls)
