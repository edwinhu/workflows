#!/usr/bin/env python3
"""Remote transports for doc surfaces: push a plan's markdown to a reviewable doc, pull a version of it
back as markdown, read its comments as doc-marks JSON.

    doc_surface_remote.py push --surface google-docs|m365 --title T [--share none|organization] [FILE|-]
                                                                              -> {"docId", "url"}
    doc_surface_remote.py pull --surface S --doc ID [--version first|latest]  -> markdown on stdout
    doc_surface_remote.py comments --surface S --doc ID                       -> doc-marks JSON
    doc_surface_remote.py probe --surface m365                                -> exit 0, or 4 without Files consent

google-docs: the `gws` CLI, its token brokered by `ortie -a google token show` into
GOOGLE_WORKSPACE_CLI_TOKEN. The markdown is uploaded converting to a Google Doc; a version is the doc
exported as text/markdown (`first` = the oldest revision's markdown export link). --share is ignored.
m365: Microsoft Graph through curl with `ortie -a msgraph token show`. pandoc turns the markdown into a
docx uploaded to /me/drive/root:/Claude Reviews/<title>.docx:/content. By default nothing is shared and the
url is the item's own webUrl, which only its owner opens; `--share organization` adds an organization edit
link and returns that. A version is that docx (`latest` = /content, `first` = the oldest of /versions)
through pandoc back to markdown.
Every curl call gets its bearer token on stdin (`-H @-`), never argv, where `ps` would show it.
Comments come from doc_marks.py's readers over skills/docx-typst/scripts/comments.py: Drive comments for
google-docs, the downloaded docx for m365, whose `authorMe` compares each w:author with Graph /me's
displayName.
claude-docs has no transport here: the main thread's Claude Docs connector is it (exit 2).

Every external program runs through call(), so tests replace gws, ortie, curl and pandoc with PATH stubs.
Scratch files go only to a temp dir (TMPDIR), never the repo: these commands run in plan mode.

Exit: 0 ok · 1 a remote or tool failure · 2 usage, or a surface this script does not carry · 4 the Graph
grant was refused (401/403) and lacks Files.ReadWrite consent.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

GRAPH = "https://graph.microsoft.com/v1.0"
GDOC_MIME = "application/vnd.google-apps.document"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
REVIEW_FOLDER = "Claude Reviews"
CONSENT = ("the msgraph grant lacks a Files scope: Files.ReadWrite consent is needed before "
           "doc-surface can use Office 365")
CONNECTOR = ("claude-docs has no transport in this script: its transport is the main thread's "
             "Claude Docs connector")


class Fail(Exception):
    def __init__(self, msg: str, code: int = 1):
        super().__init__(msg)
        self.code = code


def call(argv: list[str], input: str | None = None) -> subprocess.CompletedProcess:
    """The one place an external program runs. A secret goes in `input` (stdin), never argv, which `ps` shows."""
    try:
        return subprocess.run(argv, input=input, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", check=False)
    except FileNotFoundError:
        raise Fail(f"{argv[0]} is not on PATH") from None


def must(argv: list[str]) -> str:
    p = call(argv)
    if p.returncode != 0:
        raise Fail(f"{' '.join(argv[:3])} failed (exit {p.returncode}): {p.stderr.strip()}")
    return p.stdout


def token(account: str) -> str:
    tok = must(["ortie", "-a", account, "token", "show"]).strip()
    if not tok:
        raise Fail(f"ortie -a {account} token show printed no token")
    return tok


def read_markdown(src: str) -> str:
    try:
        return sys.stdin.read() if src == "-" else Path(src).read_text(encoding="utf-8")
    except OSError as e:
        raise Fail(f"{src}: {e}", 2) from None


# ── google-docs ──────────────────────────────────────────────────────────────

def google_login() -> None:
    # comments.from_drive runs gws itself, so the token goes in this process's environment.
    os.environ["GOOGLE_WORKSPACE_CLI_TOKEN"] = token("google")


def gws_json(argv: list[str]) -> dict:
    out = must(["gws", "drive", *argv])
    try:
        return json.loads(out)
    except ValueError:
        raise Fail(f"gws drive {' '.join(argv[:2])} printed no JSON: {out[:200]!r}") from None


def google_push(title: str, md: str, tmp: Path) -> dict:
    src = tmp / "plan.md"
    src.write_text(md, encoding="utf-8")
    google_login()
    f = gws_json(["files", "create", "--json", json.dumps({"name": title, "mimeType": GDOC_MIME}),
                  "--params", json.dumps({"fields": "id,name,webViewLink"}),
                  "--upload", str(src), "--upload-content-type", "text/markdown"])
    if not f.get("id"):
        raise Fail(f"gws drive files create returned no id: {f}")
    return {"docId": f["id"], "url": f.get("webViewLink") or f"https://docs.google.com/document/d/{f['id']}/edit"}


def google_pull(doc: str, version: str, tmp: Path) -> str:
    google_login()
    if version == "first":
        revs = gws_json(["revisions", "list", "--params", json.dumps(
            {"fileId": doc, "pageSize": 1000, "fields": "revisions(id,modifiedTime,exportLinks)"})]).get("revisions") or []
        if len(revs) > 1:
            first = oldest(revs, "modifiedTime")
            link = (first.get("exportLinks") or {}).get("text/markdown")
            if not link:
                raise Fail(f"revision {first.get('id')} of {doc} has no text/markdown export link")
            out = tmp / "first.md"
            status = fetch(os.environ["GOOGLE_WORKSPACE_CLI_TOKEN"], link, out)
            if status != 200:
                raise Fail(f"revision export of {doc} returned HTTP {status}: {graph_error(out)}")
            return out.read_text(encoding="utf-8")
    out = tmp / "latest.md"
    must(["gws", "drive", "files", "export", "--params", json.dumps({"fileId": doc, "mimeType": "text/markdown"}),
          "-o", str(out)])
    return out.read_text(encoding="utf-8")


# ── m365 (Microsoft Graph) ───────────────────────────────────────────────────

def fetch(tok: str, url: str, out: Path, *, method: str = "GET", upload: Path | None = None,
          body: dict | None = None) -> int:
    """One HTTP request through curl; the response body lands in `out`, the status is returned.
    `-H @-` reads the Authorization header from stdin; an upload is `-T <file>`, so stdin is free for it."""
    argv = ["curl", "-sS", "-H", "@-", "-o", str(out), "-w", "%{http_code}"]
    if upload is not None:
        argv += ["-T", str(upload), "-H", f"Content-Type: {DOCX_MIME}"]
    elif body is not None:
        argv += ["-X", method, "-H", "Content-Type: application/json", "--data-binary", json.dumps(body)]
    else:
        argv.append("-L")  # /content answers with a redirect to a pre-authenticated download URL
    p = call([*argv, url], input=f"Authorization: Bearer {tok}\n")
    m = re.search(r"(\d{3})\s*$", p.stdout)
    if p.returncode != 0 or not m:
        raise Fail(f"curl {url} failed (exit {p.returncode}): {p.stderr.strip()}")
    return int(m.group(1))


def graph_error(out: Path) -> str:
    try:
        err = json.loads(out.read_text(encoding="utf-8")).get("error") or {}
        return f"{err.get('code')}: {err.get('message')}"
    except (OSError, ValueError, AttributeError):
        return "no error body"


def graph(tok: str, path: str, tmp: Path, name: str, **kw) -> Path:
    url = path if path.startswith("https://") else GRAPH + path
    out = tmp / name
    status = fetch(tok, url, out, **kw)
    if status in (401, 403):
        raise Fail(f"Graph returned {status} for {path} ({graph_error(out)}); run "
                   "`doc-surface probe --surface m365`")
    if not 200 <= status < 300:
        raise Fail(f"Graph returned {status} for {path}: {graph_error(out)}")
    return out


def graph_json(tok: str, path: str, tmp: Path, name: str, **kw) -> dict:
    out = graph(tok, path, tmp, name, **kw)
    try:
        return json.loads(out.read_text(encoding="utf-8"))
    except ValueError:
        raise Fail(f"Graph {path} returned no JSON") from None


def item(doc: str) -> str:
    return f"/me/drive/items/{quote(doc, safe='!')}"


def docx_name(title: str) -> str:
    name = re.sub(r'["*:<>?/\\|]', "-", title).strip(" .")
    if not name:
        raise Fail(f"--title {title!r} leaves no usable file name", 2)
    return name + ".docx"


def m365_push(title: str, md: str, tmp: Path, share: str = "none") -> dict:
    """Upload the plan as a docx. `share` none returns the item's own webUrl, which only its owner opens;
    organization creates an org-wide edit link and returns that."""
    src, docx = tmp / "plan.md", tmp / "plan.docx"
    src.write_text(md, encoding="utf-8")
    tok = token("msgraph")
    must(["pandoc", "-f", "gfm", "-t", "docx", "-o", str(docx), str(src)])
    path = f"/me/drive/root:/{quote(REVIEW_FOLDER)}/{quote(docx_name(title), safe='')}:/content"
    up = graph_json(tok, path, tmp, "item.json", upload=docx)
    if not up.get("id"):
        raise Fail(f"upload to {path} returned no item id")
    if share == "none":
        if not up.get("webUrl"):
            raise Fail(f"upload to {path} returned no webUrl")
        return {"docId": up["id"], "url": up["webUrl"]}
    link = graph_json(tok, f"{item(up['id'])}/createLink", tmp, "link.json", method="POST",
                      body={"type": "edit", "scope": "organization"})
    url = (link.get("link") or {}).get("webUrl")
    if not url:
        raise Fail(f"createLink on {up['id']} returned no link")
    return {"docId": up["id"], "url": url}


def m365_download(tok: str, doc: str, version: str, tmp: Path) -> Path:
    content = f"{item(doc)}/content"
    if version == "first":
        versions, path = [], f"{item(doc)}/versions"
        while path:
            page = graph_json(tok, path, tmp, "versions.json")
            versions += page.get("value") or []
            path = page.get("@odata.nextLink")
        if len(versions) > 1:
            first = oldest(versions, "lastModifiedDateTime")
            content = f"{item(doc)}/versions/{quote(str(first['id']), safe='')}/content"
    return graph(tok, content, tmp, f"{version}.docx")


def m365_pull(doc: str, version: str, tmp: Path) -> str:
    docx = m365_download(token("msgraph"), doc, version, tmp)
    return must(["pandoc", "-f", "docx", "-t", "gfm", "--wrap=none", str(docx)])


def m365_probe(tmp: Path) -> int:
    tok = token("msgraph")
    out = tmp / "drive.json"
    status = fetch(tok, f"{GRAPH}/me/drive", out)
    if status == 200:
        print("m365: the msgraph grant reads /me/drive")
        return 0
    if status in (401, 403):
        print(f"m365: Graph returned {status} for /me/drive ({graph_error(out)}); {CONSENT}", file=sys.stderr)
        return 4
    raise Fail(f"Graph returned {status} for /me/drive: {graph_error(out)}")


# ── shared ───────────────────────────────────────────────────────────────────

def oldest(entries: list[dict], key: str) -> dict:
    """Earliest by timestamp; on a tie the later list entry (Graph lists newest first)."""
    return min(enumerate(entries), key=lambda ie: (ie[1].get(key) or "", -ie[0]))[1]


def comments(surface: str, doc: str, tmp: Path) -> dict:
    import doc_marks  # scripts/lib, beside this file
    try:
        if surface == "google-docs":
            google_login()
            return doc_marks.drive_marks(doc, None)
        tok = token("msgraph")
        # A docx w:author is a display name, so "me" is the signed-in user's Graph displayName.
        name = graph_json(tok, "/me?$select=displayName", tmp, "me.json").get("displayName")
        me_name = name if isinstance(name, str) and name.strip() else None  # unknown -> authorMe null
        res = doc_marks.docx_marks(m365_download(tok, doc, "latest", tmp), me_name)
    except doc_marks.CouldNotRun as e:
        raise Fail(str(e)) from None
    res["file"] = doc  # not the temp download, which is gone when this returns
    return res


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    surfaces = ["google-docs", "m365", "claude-docs"]
    p = sub.add_parser("push")
    p.add_argument("--surface", required=True, choices=surfaces)
    p.add_argument("--title", required=True)
    p.add_argument("--share", choices=["none", "organization"], default="none",
                   help="m365 only: none (default) keeps the doc owner-only; organization adds an org edit link")
    p.add_argument("file", nargs="?", default="-")
    p = sub.add_parser("pull")
    p.add_argument("--surface", required=True, choices=surfaces)
    p.add_argument("--doc", required=True)
    p.add_argument("--version", choices=["first", "latest"], default="latest")
    p = sub.add_parser("comments")
    p.add_argument("--surface", required=True, choices=surfaces)
    p.add_argument("--doc", required=True)
    p = sub.add_parser("probe")
    p.add_argument("--surface", required=True, choices=surfaces)
    a = ap.parse_args(argv)

    try:
        if a.surface == "claude-docs":
            raise Fail(CONNECTOR, 2)
        with tempfile.TemporaryDirectory(prefix="doc-surface-remote-") as d:
            tmp = Path(d)
            if a.cmd == "probe":
                if a.surface != "m365":
                    raise Fail(f"probe checks the m365 Graph grant; {a.surface} has nothing to probe", 2)
                return m365_probe(tmp)
            if a.cmd == "push":
                md = read_markdown(a.file)
                res = (google_push(a.title, md, tmp) if a.surface == "google-docs"
                       else m365_push(a.title, md, tmp, a.share))
                print(json.dumps(res))
            elif a.cmd == "pull":
                sys.stdout.write((google_pull if a.surface == "google-docs" else m365_pull)(a.doc, a.version, tmp))
            else:
                print(json.dumps(comments(a.surface, a.doc, tmp), indent=2, ensure_ascii=False))
        return 0
    except Fail as e:
        print(f"doc-surface {a.cmd}: {e}", file=sys.stderr)
        return e.code


if __name__ == "__main__":
    sys.exit(main())
