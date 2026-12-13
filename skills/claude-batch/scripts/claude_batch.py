#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Anthropic Message Batches: validate, verify, submit, status, results, cancel, list, accounts.

Input JSONL: one {"custom_id": ..., "params": {<Messages API body>}} per line.
`submit` refuses without --run. `validate` and `accounts` make no network call.

Usage:
  claude_batch.py validate requests.jsonl
  claude_batch.py verify requests.jsonl [--row 1] [--account NAME]     # ONE sync request, full price
  claude_batch.py submit requests.jsonl --run [--account NAME]
  claude_batch.py status BATCH_ID [--wait] [--account NAME]
  claude_batch.py results BATCH_ID --input requests.jsonl --out results.jsonl [--account NAME]
  claude_batch.py upload PATH [PATH ...] [--expires SECONDS] [--account NAME]
  claude_batch.py delete-file FILE_ID [FILE_ID ...] [--account NAME]
  claude_batch.py cancel BATCH_ID | list [--limit 20] | accounts
A file id resolves only under the account (workspace key) that uploaded it: upload with the same
--account as submit. --expires is 3600..7776000 s; files are capped at 500 MB.
Exit codes: 0 ok, 1 invalid input / API error / unreconciled rows, 2 usage error.
"""

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "batch-router" / "scripts"))
from batchlib import (
    ANTHROPIC_VERSION,
    LIMITS,
    MODELS,
    accounts_path,
    key_status,
    load_accounts,
    multipart,
    pick_account,
    resolve_key,
)

API = "https://api.anthropic.com/v1"
CUSTOM_ID = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
FORBIDDEN = ("stream", "speed", "fallbacks")
# Removed by anthropic-version 2026-10-21 (ANTHROPIC_VERSION): each 400s per row, even at its default.
# https://platform.claude.com/docs/en/api/migration-2026-10-21
REMOVED_2026_10_21 = ("temperature", "top_p", "top_k")
# Each 400s on every row of these models (claude-api model-migration: Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.x).
NO_DISABLED_THINKING = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2")
NO_BUDGET_TOKENS = NO_DISABLED_THINKING + ("claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5",
                                           "claude-opus-4-8", "claude-opus-4-7")
NO_FORCED_TOOL = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2")
MAX_REQ, MAX_BYTES = LIMITS["anthropic"]
MAX_FILE_BYTES = 500 * 2**20
EXPIRES_RANGE = (3600, 7_776_000)


def validate(path: Path) -> tuple[list[dict], list[str]]:
    rows, errors, seen, nbytes = [], [], set(), 0
    with open(path, "rb") as fh:
        for n, raw in enumerate(fh, 1):
            nbytes += len(raw)
            if not raw.strip():
                errors.append(f"line {n}: empty line")
                continue
            try:
                row = json.loads(raw)
            except json.JSONDecodeError as exc:
                errors.append(f"line {n}: invalid JSON: {exc}")
                continue
            cid = row.get("custom_id") if isinstance(row, dict) else None
            if not isinstance(cid, str) or not CUSTOM_ID.match(cid):
                errors.append(f"line {n}: custom_id {cid!r} must match ^[a-zA-Z0-9_-]{{1,64}}$")
            elif cid in seen:
                errors.append(f"line {n}: duplicate custom_id {cid}")
            else:
                seen.add(cid)
            p = row.get("params") if isinstance(row, dict) else None
            if not isinstance(p, dict):
                errors.append(f"line {n}: missing 'params' object")
                continue
            extra = set(row) - {"custom_id", "params"}
            if extra:
                errors.append(f"line {n}: unknown top-level keys {sorted(extra)}")
            if not isinstance(p.get("model"), str):
                errors.append(f"line {n}: params.model missing")
            mt = p.get("max_tokens")
            if not isinstance(mt, int) or mt < 1:
                errors.append(f"line {n}: params.max_tokens must be an integer >= 1 (0 is not allowed in batch)")
            if not isinstance(p.get("messages"), list) or not p["messages"]:
                errors.append(f"line {n}: params.messages must be a non-empty list")
            for k in FORBIDDEN:
                if k in p:
                    errors.append(f"line {n}: params.{k} is not allowed in a batch")
            for k in REMOVED_2026_10_21:
                if k in p:
                    errors.append(
                        f"line {n}: params.{k} is removed in anthropic-version {ANTHROPIC_VERSION} "
                        "(400 on every model); delete it — models 4.7+ already sample only at the default"
                    )
            model = p.get("model") if isinstance(p.get("model"), str) else ""
            th = p.get("thinking") if isinstance(p.get("thinking"), dict) else {}
            if th.get("type") == "disabled" and model in NO_DISABLED_THINKING:
                errors.append(f"line {n}: thinking.type disabled 400s on {model}; omit thinking and lower output_config.effort"
                              + (", or send {type: between_tools}" if model == "claude-sonnet-5-5" else ""))
            if (th.get("type") == "enabled" or "budget_tokens" in th) and model in NO_BUDGET_TOKENS:
                errors.append(f"line {n}: a thinking budget_tokens 400s on {model}; set output_config.effort instead")
            tc = p.get("tool_choice") if isinstance(p.get("tool_choice"), dict) else {}
            if tc.get("type") in ("any", "tool") and model in NO_FORCED_TOOL:
                errors.append(f"line {n}: tool_choice {tc['type']} 400s on {model}; use auto with strict: true "
                              "on the tool, or output_config.format")
            msgs = p.get("messages")
            if isinstance(msgs, list):
                for m in msgs:
                    if not isinstance(m, dict):
                        continue
                    role = m.get("role")
                    blocks = m.get("content") if isinstance(m.get("content"), list) else []
                    for b in blocks:
                        if not isinstance(b, dict):
                            continue
                        if role == "assistant" and b.get("type") == "document":
                            errors.append(
                                f"line {n}: a document block in an assistant message 400s on {ANTHROPIC_VERSION}; "
                                "move it to a user turn"
                            )
                        if role == "user" and b.get("type") == "text" and b.get("citations"):
                            errors.append(
                                f"line {n}: text with citations in a user message 400s on {ANTHROPIC_VERSION}; "
                                "drop citations, keep the text"
                            )
            rows.append(row)
    if len(rows) > MAX_REQ or nbytes > MAX_BYTES:
        errors.append(f"{len(rows):,} requests / {nbytes / 2**20:.1f} MB exceeds one batch "
                      f"({MAX_REQ:,} / {MAX_BYTES // 2**20} MB): shard the file")
    return rows, errors


class Client:
    def __init__(self, account: str | None):
        accounts, settings = load_accounts()
        self.acct = pick_account(accounts, "anthropic", account)
        self.key = resolve_key(self.acct, settings)

    def call(self, method: str, url: str, body: dict | None = None, raw: bool = False,
             data: bytes | None = None, ctype: str = "application/json"):
        if body is not None:
            data = json.dumps(body).encode()
        req = urllib.request.Request(url if url.startswith("http") else API + url, data=data, method=method)
        req.add_header("x-api-key", self.key)
        req.add_header("anthropic-version", ANTHROPIC_VERSION)
        if data is not None:
            req.add_header("content-type", ctype)
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                payload = r.read()
        except urllib.error.HTTPError as exc:
            text = exc.read().decode(errors="replace")
            raise SystemExit(f"HTTP {exc.code} from {method} {url} [account {self.acct.name}]: {text}") from None
        return payload if raw else json.loads(payload)


def price(model: str, usage: dict, sync: bool) -> float | None:
    m = MODELS.get(model)
    if not m:
        return None
    pin, pout = m["in"], m["out"]
    tin = usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0) + usage.get("cache_read_input_tokens", 0)
    if "long_over" in m and tin > m["long_over"]:
        pin, pout = m["long"]
    cost = (tin * pin + usage.get("output_tokens", 0) * pout) / 1e6
    return cost * (2 if sync else 1)


def cmd_validate(a) -> int:
    rows, errors = validate(a.jsonl)
    for e in errors[:50]:
        print(e)
    if len(errors) > 50:
        print(f"... {len(errors) - 50} more")
    models = sorted({r["params"].get("model") for r in rows if isinstance(r.get("params"), dict)})
    print(f"{'INVALID' if errors else 'OK'}: {len(rows):,} requests, models {models}")
    return 1 if errors else 0


def cmd_verify(a) -> int:
    rows, errors = validate(a.jsonl)
    if errors:
        print("\n".join(errors[:20]))
        return 1
    row = rows[a.row - 1]
    p = row["params"]
    m = MODELS.get(p["model"])
    if m:
        ceiling = (p["max_tokens"] * m["out"] * 2) / 1e6
        print(f"verify: ONE synchronous request at standard (2x batch) price; output ceiling ${ceiling:.6f} plus input")
    else:
        print(f"verify: model {p['model']} not in the price table; cost unknown")
    c = Client(a.account)
    resp = c.call("POST", "/messages", p)
    text = "".join(b.get("text", "") for b in resp.get("content", []) if b.get("type") == "text")
    cost = price(p["model"], resp.get("usage", {}), sync=True)
    print(json.dumps({"account": c.acct.name, "custom_id": row["custom_id"], "model": resp.get("model"),
                      "stop_reason": resp.get("stop_reason"), "usage": resp.get("usage"),
                      "cost_usd": round(cost, 6) if cost is not None else None, "text": text}, indent=2))
    return 0


def cmd_submit(a) -> int:
    rows, errors = validate(a.jsonl)
    if errors:
        print("\n".join(errors[:20]))
        return 1
    if not a.run:
        print(f"refusing to submit {len(rows):,} paid requests without --run "
              "(run verify and a 5-10 row pilot first; a paid batch needs Eddy's go-ahead)", file=sys.stderr)
        return 2
    c = Client(a.account)
    resp = c.call("POST", "/messages/batches", {"requests": rows})
    print(json.dumps({"account": c.acct.name, "id": resp["id"], "processing_status": resp["processing_status"],
                      "request_counts": resp["request_counts"], "expires_at": resp.get("expires_at")}, indent=2))
    return 0


def cmd_upload(a) -> int:
    lo, hi = EXPIRES_RANGE
    if a.expires is not None and not lo <= a.expires <= hi:
        print(f"--expires must be {lo}..{hi} seconds", file=sys.stderr)
        return 1
    for p in a.paths:
        if not p.is_file():
            print(f"{p}: not a file", file=sys.stderr)
            return 1
        if p.stat().st_size > MAX_FILE_BYTES:
            print(f"{p}: {p.stat().st_size / 2**20:.1f} MB exceeds the {MAX_FILE_BYTES // 2**20} MB file limit",
                  file=sys.stderr)
            return 1
    c = Client(a.account)
    fields = {"expires_in_seconds": str(a.expires)} if a.expires is not None else {}
    for p in a.paths:
        body, ctype = multipart(fields, p)
        f = c.call("POST", "/files", data=body, ctype=ctype)
        print(json.dumps({"account": c.acct.name, "path": str(p), "file_id": f["id"],
                          "bytes": f.get("size_bytes"), "mime_type": f.get("mime_type"),
                          "expires_at": f.get("expires_at")}))
    return 0


def cmd_delete_file(a) -> int:
    c = Client(a.account)
    for fid in a.file_ids:
        r = c.call("DELETE", f"/files/{fid}")
        print(json.dumps({"account": c.acct.name, "file_id": r.get("id", fid), "type": r.get("type")}))
    return 0


def cmd_status(a) -> int:
    c = Client(a.account)
    while True:
        b = c.call("GET", f"/messages/batches/{a.batch_id}")
        print(json.dumps({k: b.get(k) for k in ("id", "processing_status", "request_counts", "created_at",
                                                 "ended_at", "expires_at")}))
        if not a.wait or b["processing_status"] == "ended":
            return 0
        time.sleep(a.interval)


def cmd_results(a) -> int:
    c = Client(a.account)
    b = c.call("GET", f"/messages/batches/{a.batch_id}")
    if b["processing_status"] != "ended" or not b.get("results_url"):
        print(f"batch {a.batch_id} is {b['processing_status']}; results exist only once it has ended", file=sys.stderr)
        return 1
    blob = c.call("GET", b["results_url"], raw=True).decode()
    wanted = []
    if a.input:
        wanted = [json.loads(line)["custom_id"] for line in a.input.read_text().splitlines() if line.strip()]
    by_type, seen, problems, incomplete, cost = {}, set(), [], [], 0.0
    with open(a.out, "w") as out:
        for line in blob.splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            cid, res = r["custom_id"], r["result"]
            seen.add(cid)
            by_type[res["type"]] = by_type.get(res["type"], 0) + 1
            if res["type"] == "succeeded":
                msg = res["message"]
                cost += price(msg.get("model", ""), msg.get("usage", {}), sync=False) or 0.0
                stop = msg.get("stop_reason")
                has_text = any(blk.get("type") == "text" and blk.get("text") for blk in msg.get("content") or [])
                if stop == "refusal":
                    # Batches reject `fallbacks`, so a decline is re-submitted on another model by hand.
                    category = (msg.get("stop_details") or {}).get("category")
                    incomplete.append({"custom_id": cid, "stop_reason": stop, "reason": f"refused ({category})"})
                    continue
                if stop == "max_tokens" or (stop == "end_turn" and not has_text):
                    incomplete.append({"custom_id": cid, "stop_reason": stop,
                                       "reason": "max_tokens reached" if stop == "max_tokens" else "no text block"})
                    continue
                out.write(json.dumps({"custom_id": cid, "message": msg}) + "\n")
            else:
                problems.append({"custom_id": cid, "type": res["type"], "error": res.get("error")})
    missing = [cid for cid in wanted if cid not in seen]
    unexpected = sorted(seen - set(wanted)) if wanted else []
    summary = {"batch": a.batch_id, "account": c.acct.name, "results": by_type, "succeeded_written": str(a.out),
               "est_cost_usd": round(cost, 6), "not_succeeded": problems, "incomplete": incomplete,
               "missing": missing, "unexpected": unexpected, "input_checked": bool(wanted)}
    print(json.dumps(summary, indent=2))
    if incomplete:
        refused = sum(1 for r in incomplete if r["stop_reason"] == "refusal")
        print(f"{len(incomplete)} row(s) incomplete (not written to --out): {refused} refused (re-submit those "
              "custom_ids on another model; bio and reasoning_extraction declines are not retried by fallback), "
              f"{len(incomplete) - refused} hit max_tokens or returned no text (raise max_tokens)", file=sys.stderr)
    return 1 if problems or incomplete or missing or unexpected else 0


def cmd_cancel(a) -> int:
    c = Client(a.account)
    b = c.call("POST", f"/messages/batches/{a.batch_id}/cancel", {})
    print(json.dumps({"id": b["id"], "processing_status": b["processing_status"]}))
    return 0


def cmd_list(a) -> int:
    c = Client(a.account)
    page = c.call("GET", f"/messages/batches?limit={a.limit}")
    for b in page.get("data", []):
        print(f"{b['id']}  {b['processing_status']:<12} {b['created_at']}  {json.dumps(b['request_counts'])}")
    return 0


def cmd_accounts(_a) -> int:
    accounts, _ = load_accounts()
    mine = [x for x in accounts.values() if x.provider == "anthropic"]
    if not mine:
        print(f"no anthropic accounts in {accounts_path()}")
        return 1
    for x in mine:
        ok, why = key_status(x)
        print(f"{x.name:<8} {x.label:<24} credit ${x.monthly_credit_usd:.0f} until {x.cycle_renews}  "
              f"{'key: ' + why if ok else why.upper()}{'  (default)' if x.default else ''}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Anthropic Message Batches")
    sub = ap.add_subparsers(dest="cmd")

    def add(name, fn, *, jsonl=False, batch=False):
        p = sub.add_parser(name)
        p.set_defaults(fn=fn)
        if jsonl:
            p.add_argument("jsonl", type=Path)
        if batch:
            p.add_argument("batch_id")
        if name not in ("validate", "accounts"):
            p.add_argument("--account", help=f"account name in {accounts_path()}")
        return p

    add("validate", cmd_validate, jsonl=True)
    add("verify", cmd_verify, jsonl=True).add_argument("--row", type=int, default=1)
    add("submit", cmd_submit, jsonl=True).add_argument("--run", action="store_true")
    st = add("status", cmd_status, batch=True)
    st.add_argument("--wait", action="store_true")
    st.add_argument("--interval", type=int, default=30)
    rs = add("results", cmd_results, batch=True)
    rs.add_argument("--input", type=Path, help="the submitted JSONL, to reconcile every custom_id")
    rs.add_argument("--out", type=Path, required=True)
    up = add("upload", cmd_upload)
    up.add_argument("paths", nargs="+", type=Path, metavar="PATH")
    up.add_argument("--expires", type=int, metavar="SECONDS", help="3600..7776000")
    add("delete-file", cmd_delete_file).add_argument("file_ids", nargs="+", metavar="FILE_ID")
    add("cancel", cmd_cancel, batch=True)
    add("list", cmd_list).add_argument("--limit", type=int, default=20)
    add("accounts", cmd_accounts)
    a = ap.parse_args(argv)
    if not a.cmd:
        ap.print_usage(sys.stderr)
        return 2
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
