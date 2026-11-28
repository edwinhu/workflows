#!/usr/bin/env python3
"""Did the user approve THIS plan (with no live farm row in flight)? Exit 0 yes, 1 no.

    plan-approved.py <abs plan path> <transcript.jsonl>

The receipt is an ExitPlanMode tool_use whose planFilePath is the plan, answered by a tool_result that
is not an error. A rejected ExitPlanMode returns is_error; a plan that was only written has no
ExitPlanMode at all. A session re-seeded by approval ("Implement the following plan:") names the
transcript it was cleared from, so that one is read too — one hop, never a chain.

Suppresses (exits 1) while a farm row for this project started after plan approval is still live in
$TMPDIR/farm-events/<session>/*.ndjson (alive PID, no DONE/GONE yet) — e.g. a stage-0 scaffold row
under farmOutOnly before work-dispatch.

Called by work-pending.sh only after the plan is known to be armed and undispatched, so the cost of
reading a transcript is paid on the rare positive path, never per ordinary Edit.
"""
from datetime import datetime
import json
import math
import os
import re
import stat
import sys
from urllib.parse import unquote

REF = re.compile(r"read the full transcript at: (\S+?\.jsonl)")
SID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
EVENT_FILE_RE = re.compile(r"^(\d+)\.ndjson$")
EVENT_LINE_RE = re.compile(r"^(\w[\w-]*): (START|CLAIM|DONE|WAIT|GONE) (\S+)(?: (.*))?$")
DISPATCH_RE = re.compile(r"<!--\s*work:dispatch\s*(.*?)-->", re.S)


def parse_ts(val):
    if not isinstance(val, str) or not val:
        return None
    try:
        return datetime.fromisoformat(val.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def scan(path, plan):
    """(approved_at_epoch_or_None, referenced_transcripts, session_id_or_None)."""
    uses, refs, sid = {}, [], None
    try:
        lines = open(path, encoding="utf-8", errors="replace")  # noqa: SIM115 — closed by the with below
    except OSError:
        return None, refs, sid
    with lines:
        for line in lines:
            if "Implement the following plan" in line:
                refs += REF.findall(line)
            if "ExitPlanMode" not in line and not any(u in line for u in uses):
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if sid is None and isinstance(d.get("sessionId"), str):
                sid = d["sessionId"]
            content = (d.get("message") or {}).get("content")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use" and b.get("name") == "ExitPlanMode":
                    if (b.get("input") or {}).get("planFilePath") == plan:
                        uses[b.get("id")] = parse_ts(d.get("timestamp"))
                elif b.get("type") == "tool_result" and b.get("tool_use_id") in uses and not b.get("is_error"):
                    ts = parse_ts(d.get("timestamp"))
                    if ts is None:
                        ts = uses.get(b.get("tool_use_id"))
                    return (0.0 if ts is None else ts), refs, sid
    return None, refs, sid


def project_roots(plan):
    roots = {os.path.realpath(os.getcwd())}
    try:
        m = DISPATCH_RE.search(open(plan, encoding="utf-8", errors="replace").read())
        if m:
            block = json.loads(m.group(1))
            args = block.get("args") if isinstance(block.get("args"), dict) else {}
            p = args.get("projectDir") or block.get("projectDir")
            if isinstance(p, str) and p.strip():
                roots.add(os.path.realpath(os.path.expanduser(p.strip())))
    except Exception:
        pass
    return roots


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def in_project(run_cwd, roots):
    if not run_cwd:
        return False
    rc = os.path.realpath(run_cwd)
    for root in roots:
        try:
            if os.path.commonpath([rc, root]) == root:
                return True
        except ValueError:
            continue
    return False


def has_live_farm_run(plan, transcript, sid, approved_at):
    sids = []
    for cand in (
        os.environ.get("CLAUDE_CODE_SESSION_ID", ""),
        sid or "",
        os.path.splitext(os.path.basename(transcript))[0],
    ):
        if cand and SID_RE.match(cand) and cand not in sids:
            sids.append(cand)

    tmpdir = (os.environ.get("TMPDIR") or "/tmp").rstrip("/") or "/tmp"
    tmp_roots = [tmpdir] if tmpdir == "/tmp" else [tmpdir, "/tmp"]
    event_dirs = [os.path.join(r, "farm-events", s) for s in sids for r in tmp_roots]
    if not os.environ.get("CLAUDE_CODE_SESSION_ID"):
        event_dirs.append(os.path.join(tmpdir, "farm-events"))

    # START t= is integer epoch seconds; floor approved_at so a same-second launch still counts.
    cutoff = math.floor(approved_at)
    roots = project_roots(plan)

    for d in event_dirs:
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for name in names:
            m = EVENT_FILE_RE.match(name)
            if not m:
                continue
            pid = int(m.group(1))
            if not pid_alive(pid):
                continue
            path = os.path.join(d, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            try:
                text = open(path, encoding="utf-8", errors="replace").read()
            except OSError:
                continue
            runs = []
            for raw in text.splitlines():
                em = EVENT_LINE_RE.match(raw.rstrip())
                if not em:
                    continue
                _, verb, enc_label, rest = em.groups()
                label = unquote(enc_label)
                if verb == "START":
                    fields = {}
                    for tok in (rest or "").split(" "):
                        i = tok.find("=")
                        if i > 0:
                            fields[tok[:i]] = unquote(tok[i + 1 :])
                    t_raw = fields.get("t", "")
                    t = int(t_raw) if t_raw.isdigit() else int(st.st_mtime)
                    runs.append({"label": label, "cwd": fields.get("cwd", ""), "t": t, "closed": False})
                elif verb in ("DONE", "GONE"):
                    open_runs = [r for r in runs if not r["closed"]]
                    target = next((r for r in open_runs if r["label"] == label), None)
                    if target is None and len(open_runs) == 1:
                        target = open_runs[0]
                    if target is not None:
                        target["closed"] = True
            for r in runs:
                if not r["closed"] and r["t"] >= cutoff and in_project(r["cwd"], roots):
                    return True
    return False


def main():
    plan, transcript = sys.argv[1], sys.argv[2]
    approved_at, refs, sid = scan(transcript, plan)
    if approved_at is None:
        for r in refs:
            if r != transcript:
                t, _, _ = scan(r, plan)
                if t is not None:
                    approved_at = t
                    break
    if approved_at is None:
        return 1
    if has_live_farm_run(plan, transcript, sid, approved_at):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
