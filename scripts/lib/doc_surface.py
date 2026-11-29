#!/usr/bin/env python3
"""A plan's review doc is a view of its prose: the work:dispatch block never goes out, and never moves.

    doc_surface.py render-plan PLAN [--dir DIR]           the doc view on stdout
    doc_surface.py set-base PLAN [FILE|-] [--dir DIR]     the pushed doc's FIRST export, kept as base.md
    doc_surface.py pull-plan PLAN [FILE|-] [--dir DIR]    the doc's latest export, merged back into PLAN
    doc_surface.py stamp PLAN surface=S [surfaceDoc=ID]   keys set in PLAN's frontmatter

Launched by bin/doc-surface, which supplies lxml for the three-way merge (merge3 from
skills/docx-typst/scripts/reconcile.py, imported only when a merge is needed). Each command writes PLAN or
files under the work dir, ${TMPDIR:-/tmp}/doc-surface/<plan stem>/ unless --dir (meta.json, base.md,
merged.md), and nothing else, so all of them run in plan mode. PLAN's frontmatter, work:dispatch block and
whatever follows the block come back byte-identical (stamp changes the frontmatter only), so
work-dispatch.sh --spec-hash is the same before and after every command.

The view is the prose (PLAN minus frontmatter and block) followed by a generated, read-only task table.
pull-plan: theirs equal to base, ignoring trailing whitespace and final newlines -> `unchanged`; a changed
generated section -> refused; otherwise the base->theirs edits are carried onto the prose base was rendered
from, line by line, so the exporter's reformatting of unedited lines never lands; PLAN's prose still that
prose -> the result replaces it, else a three-way merge of the two, applied when clean, else merged.md.
Exit 0 done, 1 refused (PLAN untouched), 2 usage. Design: docs/DESIGN-doc-surfaces.md.
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import stat
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GENERATED = "## Tasks (generated from the dispatch block — read-only)"
# The pattern work-dispatch.sh's spec_hash takes the first match of, so the block kept is the block hashed.
BLOCK_RE = re.compile(r"<!--\s*work:dispatch\s*(.*?)-->", re.S)
FRONTMATTER_RE = re.compile(r"---\n(?:---\n|.*?\n---\n)", re.S)
STAMP_KEYS = ("surface", "surfaceDoc")
# What an exporter rewrites in a line nobody edited: CommonMark backslash escapes, the padding of a table
# separator row, runs of spaces, the bullet marker.
_ESCAPE = re.compile(r"\\([!-/:-@\[-`{-~])")
_RULE_ROW = re.compile(r"\|?(?: ?:?-+:? ?\|)*(?: ?:?-+:? ?)\|?")
_BULLET = re.compile(r"[*+] ")
_PLAIN = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./:@%+=?&~,-]*")
_YAML_TYPED = re.compile(r"[-+.0-9][0-9_.eE+-]*|true|false|null|yes|no|on|off|y|n|~", re.I)


class Usage(Exception):
    """Exit 2: bad arguments, no dispatch block, a work dir that is not this plan's."""


class Refused(Exception):
    """Exit 1: the export cannot be applied; PLAN is untouched."""


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _as_prose(text: str) -> str:
    """Prose in canonical form: outer blank lines and trailing whitespace dropped, one final newline."""
    core = text.strip("\n").rstrip()
    return core + "\n" if core else ""


@dataclass(frozen=True)
class Plan:
    path: Path
    text: str   # the file as read
    fm: str     # frontmatter with both fences, "" when absent
    lead: str   # newlines between the frontmatter and the prose
    prose: str  # everything before the block, in _as_prose form
    gap: str    # whitespace between the prose and the block
    block: str  # the work:dispatch comment, verbatim
    tail: str   # everything after the block, verbatim: kept, never rendered
    spec: dict

    def splice(self, prose: str) -> str:
        """This plan's text with its prose replaced; frontmatter, block and tail byte-identical."""
        core = _as_prose(prose).rstrip("\n")
        gap = self.gap or ("\n\n" if core else "")
        return self.fm + self.lead + core + gap + self.block + self.tail


def parse(path: Path, text: str) -> Plan:
    fm_match = FRONTMATTER_RE.match(text)
    fm = fm_match.group(0) if fm_match else ""
    m = BLOCK_RE.search(text)
    if not m or m.start() < len(fm):
        raise Usage(f"{path}: no <!-- work:dispatch --> block after the frontmatter")
    try:
        spec = json.loads(m.group(1))
    except json.JSONDecodeError as exc:
        raise Usage(f"{path}: the work:dispatch block is not valid JSON ({exc})") from None
    if not isinstance(spec, dict):
        raise Usage(f"{path}: the work:dispatch block is not a JSON object")
    before = text[len(fm):m.start()]
    body = before.lstrip("\n")
    core = body.rstrip()
    return Plan(path, text, fm, before[:len(before) - len(body)], _as_prose(core), body[len(core):],
                m.group(0), text[m.end():], spec)


def load(arg: str) -> Plan:
    path = Path(arg).resolve()
    if not path.is_file():
        raise Usage(f"{arg}: no such plan file")
    try:
        return parse(path, path.read_bytes().decode("utf-8"))
    except UnicodeDecodeError as exc:
        raise Usage(f"{arg}: not UTF-8 ({exc})") from None


# ------------------------------------------------------------------------------------------ the view

def _cell(value) -> str:
    return re.sub(r"\s*\n\s*", " ", str(value)).replace("|", "\\|")


def render(plan: Plan) -> str:
    tasks = (plan.spec.get("args") or {}).get("tasks") or []
    if not isinstance(tasks, list) or not all(isinstance(t, dict) for t in tasks):
        raise Usage(f"{plan.path}: args.tasks is not a list of task objects")
    rows = ["| id | name | writable paths | acceptance |", "|---|---|---|---|"]
    for t in tasks:
        paths = ", ".join(f"`{p}`" for p in t.get("writablePaths") or [])
        cells = (t.get("id", ""), t.get("name", ""), paths, t.get("acceptance", ""))
        rows.append("| " + " | ".join(_cell(c) for c in cells) + " |")
    head = plan.prose + "\n" if plan.prose else ""
    return head + GENERATED + "\n\n" + "\n".join(rows) + "\n"


def _trim(lines: list[str]) -> list[str]:
    start, end = 0, len(lines)
    while start < end and not lines[start]:
        start += 1
    while end > start and not lines[end - 1]:
        end -= 1
    return lines[start:end]


def _is_generated(line: str) -> bool:
    # Tolerates an exporter's heading level or escaped parentheses; the title words must survive.
    return line.replace("\\", "").strip().lstrip("#").strip() == GENERATED.lstrip("#").strip()


def split_export(text: str) -> tuple[str, list[str] | None]:
    """(prose, generated-section lines or None) of a doc export, split at the LAST generated heading."""
    lines = [ln.rstrip() for ln in text.splitlines()]
    heads = [i for i, ln in enumerate(lines) if _is_generated(ln)]
    if not heads:
        return _as_prose("\n".join(lines)), None
    return _as_prose("\n".join(lines[:heads[-1]])), _trim(lines[heads[-1] + 1:])


# ------------------------------------------------------------------------------------ carrying edits

def _key(line: str) -> str:
    """A line as it compares across an export: the same key whether or not the exporter reformatted it."""
    s = " ".join(_ESCAPE.sub(r"\1", line).split())
    if _RULE_ROW.fullmatch(s):
        return re.sub(r"-+", "-", s.replace(" ", ""))
    return "- " + s[2:] if _BULLET.match(s) else s


def _unescape_known(line: str, known: set[str]) -> str:
    """`line` with each escaped whitespace-delimited token unescaped when `known` holds the unescaped form.

    The exporter escapes the plan's own `HEAD_FILES` as `HEAD\\_FILES`; an escape around a token the plan
    never had (a reviewer's `\\*x\\*`) is new text and stays.
    """
    def fix(m: re.Match) -> str:
        plain = _ESCAPE.sub(r"\1", m.group(0))
        return plain if plain in known else m.group(0)
    return re.sub(r"\S+", fix, line)


def carry_edits(view: str, base: str, theirs: str) -> str:
    """`view` with the base->theirs edits applied and nothing else.

    `view` is the prose `base` (the doc's export of it) was rendered from. Each line of view pairs with
    the base line it still matches by `_key`; a run the exporter rewrote (joined lines, an added blank
    line) pairs as a whole. An edit replaces the view lines paired with the base lines it touches by
    theirs' lines, minus the escapes `_unescape_known` drops; every other view line comes back
    byte-identical.
    """
    v, b, t = view.splitlines(), base.splitlines(), theirs.splitlines()
    known = set(view.split())
    units = []  # (v1, v2, b1, b2), in order, covering v and b
    pairs = difflib.SequenceMatcher(None, [_key(x) for x in v], [_key(x) for x in b], autojunk=False)
    for tag, v1, v2, b1, b2 in pairs.get_opcodes():
        if tag == "equal":
            units += [(v1 + k, v1 + k + 1, b1 + k, b1 + k + 1) for k in range(v2 - v1)]
        else:
            units.append((v1, v2, b1, b2))
    ops = difflib.SequenceMatcher(None, b, t, autojunk=False).get_opcodes()
    edits = [(i1, i2) for tag, i1, i2, _, _ in ops if tag != "equal"]
    spans = []
    for lo, hi in edits:
        while True:  # grow to unit edges that cut through no other edit
            grown = (lo, hi)
            for b1, b2 in [u[2:] for u in units] + edits:
                lo = b1 if b1 < lo < b2 else lo
                hi = b2 if b1 < hi < b2 else hi
            if (lo, hi) == grown:
                break
        spans.append((lo, hi))
    merged: list[tuple[int, int]] = []
    for lo, hi in sorted(spans):  # touching spans merge, so an insertion at an edge is taken once
        if merged and lo <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(hi, merged[-1][1]))
        else:
            merged.append((lo, hi))

    def t_at(p: int) -> list[int]:
        # Base edge p in theirs: two indices at an insertion (before and after it), else one.
        return [j for tag, i1, i2, j1, j2 in ops for j in
                ([j1] if i1 == p else []) + ([j2] if i2 == p else [])
                + ([j1 + p - i1] if tag == "equal" and i1 < p < i2 else [])]

    out: list[str] = []
    u = 0
    for lo, hi in merged:
        while u < len(units) and units[u][3] <= lo:  # wholly before the span, kept
            out += v[units[u][0]:units[u][1]]
            u += 1
        while u < len(units) and units[u][2] < hi and units[u][3] <= hi:  # inside it, replaced
            u += 1
        out += [_unescape_known(x, known) for x in t[min(t_at(lo)):max(t_at(hi))]]
    for v1, v2, _, _ in units[u:]:
        out += v[v1:v2]
    return _as_prose("\n".join(out))


# ---------------------------------------------------------------------------------------- work dir

def work_dir(plan: Plan, override: str | None) -> Path:
    if override:
        leaf = Path(override)
        dirs = [leaf]
    else:
        root = Path(os.environ.get("TMPDIR") or "/tmp") / "doc-surface"
        leaf = root / plan.path.stem
        dirs = [root, leaf]
    for d in dirs:
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        st = os.lstat(d)
        # A shared /tmp lets another user pre-plant the dir or a symlink, and base.md flows into PLAN.
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
            raise Usage(f"work dir {d} is not a directory private to this user; pass --dir")
    return leaf


def read_meta(d: Path, plan: Plan) -> dict:
    p = d / "meta.json"
    if not p.is_file():
        return {}
    try:
        meta = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise Usage(f"{p} is unreadable ({exc}); remove it and render again") from None
    if meta.get("plan") != str(plan.path):
        raise Usage(f"{d} holds the round trip of {meta.get('plan')}, not {plan.path}; pass --dir")
    return meta


def write_meta(d: Path, plan: Plan, meta: dict) -> None:
    meta["plan"] = str(plan.path)
    (d / "meta.json").write_text(json.dumps(meta, indent=1, sort_keys=True) + "\n", encoding="utf-8")


def read_input(src: str) -> str:
    if src == "-":
        return sys.stdin.read()
    try:
        return Path(src).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise Usage(f"cannot read export {src} ({exc})") from None


def _merge3():
    sys.dont_write_bytecode = True  # importing reconcile must not write __pycache__ into the repo
    sys.path.insert(0, str(ROOT / "skills" / "docx-typst" / "scripts"))
    try:
        from reconcile import merge3
    except ImportError as exc:
        raise Usage(f"the three-way merge needs reconcile.py and lxml ({exc}); run it through bin/doc-surface") from None
    return merge3


# ---------------------------------------------------------------------------------------- commands

def cmd_render(plan: Plan, d: Path) -> int:
    view = render(plan)
    meta = read_meta(d, plan)
    meta["renderedProse"] = _sha(plan.prose)
    meta["rendered"] = plan.prose
    write_meta(d, plan, meta)
    sys.stdout.write(view)
    if plan.tail.strip():
        print("doc-surface render-plan: the text after the work:dispatch block is not in the view "
              "and is kept as it is", file=sys.stderr)
    return 0


def cmd_set_base(plan: Plan, d: Path, src: str) -> int:
    meta = read_meta(d, plan)
    if "rendered" not in meta:
        raise Usage("run render-plan first: the base is the export of a rendered view")
    text = read_input(src)
    if split_export(text)[1] is None:
        raise Refused(f"the export has no '{GENERATED}' heading, so its prose cannot be told from the "
                      "generated task table")
    (d / "base.md").write_text(text, encoding="utf-8")
    # The prose this base is the export of: a later render-plan (to look, not to push) must not move it.
    meta["baseView"] = meta["rendered"]
    write_meta(d, plan, meta)
    print(f"base {d / 'base.md'}")
    return 0


def cmd_pull(plan: Plan, d: Path, src: str) -> int:
    meta = read_meta(d, plan)
    base_path = d / "base.md"
    if not base_path.is_file():
        raise Usage(f"no {base_path}: run set-base with the doc's first export")
    base = base_path.read_text(encoding="utf-8")
    theirs = read_input(src)
    base_prose, base_tasks = split_export(base)
    theirs_prose, theirs_tasks = split_export(theirs)
    # Both halves compare with trailing whitespace and final newlines normalised away.
    if (theirs_prose, theirs_tasks) == (base_prose, base_tasks):
        print("unchanged")
        return 0
    if theirs_tasks != base_tasks:
        raise Refused("the generated Tasks section differs from the doc's first export: the task table is "
                      "edited in the plan's work:dispatch block, not the doc. Undo that edit in the doc "
                      "(an addition belongs above the heading) and pull again")
    view = meta.get("baseView")
    if not isinstance(view, str):
        raise Usage(f"{d / 'meta.json'} holds no base view: run render-plan and set-base again")
    # The doc's edits in the plan's own formatting, so an exporter's rewrite of the rest stays out.
    theirs_view = carry_edits(view, base_prose, theirs_prose)
    if plan.prose == view:
        new_prose = theirs_view
    else:
        merged, conflicts = _merge3()(plan.prose, view, theirs_view,
                                      ("plan (ours)", "plan as the doc first showed it (base)",
                                       "plan with the doc's edits (theirs)"))
        if conflicts:
            (d / "merged.md").write_text(merged, encoding="utf-8")
            raise Refused(f"{conflicts} conflict(s) between the plan's prose and the doc; the merge with "
                          f"markers is in {d / 'merged.md'}; the plan is unchanged")
        new_prose = merged
    new_text = plan.splice(new_prose)
    try:
        after = parse(plan.path, new_text)
    except Usage:
        after = None
    if after is None or (after.fm, after.block, after.tail) != (plan.fm, plan.block, plan.tail):
        raise Refused("the doc's prose would change the plan's frontmatter or work:dispatch block; "
                      "edit the plan by hand")
    if new_text != plan.text:
        plan.path.write_bytes(new_text.encode("utf-8"))
    # The doc now stands at theirs: the next pull carries edits from it onto the prose it shows.
    base_path.write_text(theirs, encoding="utf-8")
    meta["baseView"] = theirs_view
    write_meta(d, plan, meta)
    (d / "merged.md").unlink(missing_ok=True)
    print("applied")
    return 0


def _yaml(value: str) -> str:
    plain = _PLAIN.fullmatch(value) and not _YAML_TYPED.fullmatch(value) and not value.endswith(":")
    return value if plain else json.dumps(value)


def cmd_stamp(plan: Plan, pairs: list[str]) -> int:
    kv = []
    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep or key not in STAMP_KEYS or not value or "\n" in value or "\r" in value:
            raise Usage(f"stamp takes {'|'.join(STAMP_KEYS)}=VALUE (one line), got {pair!r}")
        kv.append((key, value))
    inner = plan.fm[4:-4].splitlines() if plan.fm else []
    for key, value in kv:
        line = f"{key}: {_yaml(value)}"
        at = next((i for i, ln in enumerate(inner) if re.match(rf"{re.escape(key)}\s*:", ln)), None)
        if at is None:
            inner.append(line)
            continue
        end = at + 1
        while end < len(inner) and inner[end][:1] in (" ", "\t"):
            end += 1  # an old multi-line value goes with its key
        inner[at:end] = [line]
    new_text = "---\n" + "".join(ln + "\n" for ln in inner) + "---\n" + plan.text[len(plan.fm):]
    if parse(plan.path, new_text).block != plan.block:
        raise Refused("stamping would change the work:dispatch block")
    plan.path.write_bytes(new_text.encode("utf-8"))
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="doc-surface", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("render-plan", "set-base", "pull-plan"):
        p = sub.add_parser(name)
        p.add_argument("plan")
        if name != "render-plan":
            p.add_argument("export", nargs="?", default="-", help="the doc's markdown export; - for stdin")
        p.add_argument("--dir", help="work dir (default ${TMPDIR:-/tmp}/doc-surface/<plan stem>)")
    p = sub.add_parser("stamp")
    p.add_argument("plan")
    p.add_argument("pairs", nargs="+", metavar="key=value")
    args = ap.parse_args(argv)
    try:
        plan = load(args.plan)
        if args.cmd == "stamp":
            return cmd_stamp(plan, args.pairs)
        d = work_dir(plan, args.dir)
        if args.cmd == "render-plan":
            return cmd_render(plan, d)
        if args.cmd == "set-base":
            return cmd_set_base(plan, d, args.export)
        return cmd_pull(plan, d, args.export)
    except Usage as exc:
        print(f"doc-surface {args.cmd}: {exc}", file=sys.stderr)
        return 2
    except Refused as exc:
        print(f"doc-surface {args.cmd}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
