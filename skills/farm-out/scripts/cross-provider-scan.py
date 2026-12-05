#!/usr/bin/env python3
"""Flag cross-provider token occurrences added during a gemini/codex row.

usage: cross-provider-scan.py CWD STAMP [START_HEAD [LOG]] [--local-tips SHA,SHA,...]

stdout: a `cross-provider: ...` line for code-context additions (the caller fails the row) and an
`advisory: ...` line for additions in .md files or shell string/heredoc text (shown, not failed).
"""
import bisect
import collections
import io
import os
import re
import stat
import subprocess
import sys
import tokenize

PAT = re.compile(rb"v1/messages|ANTHROPIC_AUTH_TOKEN")
STR_PAT = re.compile(r"v1/messages|ANTHROPIC_AUTH_TOKEN")
TOKENS = (b"v1/messages", b"ANTHROPIC_AUTH_TOKEN")
GIT_TIMEOUT = 10
SHA_RE = re.compile(r"[0-9a-f]{7,64}")

SH_EXTS = (".sh", ".bash", ".zsh", ".ksh")
SH_SHEBANG_RE = re.compile(rb"#![ \t]*\S*/(?:env[ \t]+(?:-\S+[ \t]+)*)?(?:ba|z|k|da)?sh(?![\w.-])")
# A shell string or heredoc whose command line names a network tool or an interpreter is code, not
# text: `curl "…/v1/messages"` and `python3 - <<'PY'` call the API as surely as an unquoted word.
SH_CODE_CMD_RE = re.compile(
    r"(?:^|[\s;&|(`'\"/])"
    r"(?:curl|wget|python[0-9.]*|node|deno|bun|ruby|perl|php|bash|sh|zsh|eval)"
    r"(?=[\s;&|)]|$)"
)
HEREDOC_RE = re.compile(r"<<(-?)[ \t]*(?:'([^'\n]*)'|\"([^\"\n]*)\"|(\\?)([A-Za-z0-9_.\-]+))")

JS_TEST_SUFFIXES = (".test.ts", ".test.js", ".test.mjs", ".spec.ts")
JS_REGEX_KEYWORDS = frozenset({
    "return", "case", "throw", "typeof", "void", "delete",
    "in", "of", "new", "yield", "await", "else", "do",
})
DIRECT_CALL_RE = re.compile(
    r"(?:"
    r"\bfetch"
    r"|\brequests\.\w+"
    r"|\baxios(?:\.\w+)?"
    r"|\bhttpx(?:\.\w+)?"
    r"|\burlopen"
    r")\s*\(\s*(?:url\s*=\s*|['\"][A-Z]+['\"]\s*,\s*)?$"
)


def test_file_lang(fpath: str) -> str | None:
    base = os.path.basename(fpath)
    if base.endswith(JS_TEST_SUFFIXES):
        return "js"
    if base.endswith("_test.py") or (base.startswith("test_") and base.endswith(".py")):
        return "py"
    return None


def js_literal_spans(text: str) -> list[tuple[int, int, str, int]]:
    """Return sorted non-overlapping (start, end, kind, open_pos) spans for JS/TS strings & comments."""
    spans: list[tuple[int, int, str, int]] = []
    n = len(text)
    i = 0
    can_regex = True
    tpl_stack: list[tuple[int, int]] = []

    def scan_template(pos: int, open_pos: int, seg_start: int) -> tuple[int, bool]:
        j = pos
        while j < n:
            c = text[j]
            if c == "\\":
                j += 3 if text[j + 1:j + 3] == "\r\n" else 2
                if j > n:
                    raise ValueError("unterminated template escape")
                continue
            if c == "`":
                spans.append((seg_start, j + 1, "string", open_pos))
                return j + 1, True
            if c == "$" and j + 1 < n and text[j + 1] == "{":
                spans.append((seg_start, j, "string", open_pos))
                return j + 2, False
            j += 1
        raise ValueError("unterminated template literal")

    while i < n:
        ch = text[i]
        if ch in (" ", "\t", "\r", "\n"):
            i += 1
            continue
        if ch in ("'", '"'):
            open_pos = i
            i += 1
            closed = False
            while i < n:
                c = text[i]
                if c == "\\":
                    i += 3 if text[i + 1:i + 3] == "\r\n" else 2
                    continue
                if c == ch:
                    i += 1
                    closed = True
                    break
                if c in ("\n", "\r"):
                    raise ValueError("unterminated string literal")
                i += 1
            if not closed:
                raise ValueError("unterminated string literal")
            spans.append((open_pos, i, "string", open_pos))
            can_regex = False
            continue
        if ch == "`":
            open_pos = i
            i, closed = scan_template(i + 1, open_pos, open_pos)
            if closed:
                can_regex = False
            else:
                tpl_stack.append((0, open_pos))
                can_regex = True
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            start = i
            nl = text.find("\n", i + 2)
            end = n if nl == -1 else nl
            spans.append((start, end, "comment", start))
            i = end
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            start = i
            close = text.find("*/", i + 2)
            if close == -1:
                raise ValueError("unterminated block comment")
            end = close + 2
            spans.append((start, end, "comment", start))
            i = end
            continue
        if ch == "/" and can_regex:
            j = i + 1
            in_class = False
            ok = False
            while j < n:
                c = text[j]
                if c == "\\":
                    j += 2
                    continue
                if c in ("\n", "\r"):
                    break
                if c == "[":
                    in_class = True
                elif c == "]" and in_class:
                    in_class = False
                elif c == "/" and not in_class:
                    j += 1
                    while j < n and text[j].isalpha():
                        j += 1
                    ok = True
                    break
                j += 1
            if ok:
                i = j
                can_regex = False
                continue
            i += 1
            can_regex = True
            continue
        if ch == "{":
            if tpl_stack:
                depth, open_pos = tpl_stack[-1]
                tpl_stack[-1] = (depth + 1, open_pos)
            i += 1
            can_regex = True
            continue
        if ch == "}":
            if tpl_stack:
                depth, open_pos = tpl_stack[-1]
                if depth == 0:
                    tpl_stack.pop()
                    i, closed = scan_template(i + 1, open_pos, i + 1)
                    if closed:
                        can_regex = False
                    else:
                        tpl_stack.append((0, open_pos))
                        can_regex = True
                    continue
                tpl_stack[-1] = (depth - 1, open_pos)
            i += 1
            can_regex = True
            continue
        if ch.isalpha() or ch in ("_", "$"):
            start = i
            i += 1
            while i < n and (text[i].isalnum() or text[i] in ("_", "$")):
                i += 1
            can_regex = text[start:i] in JS_REGEX_KEYWORDS
            continue
        if ch.isdigit():
            i += 1
            while i < n and (text[i].isalnum() or text[i] in (".", "_")):
                i += 1
            can_regex = False
            continue
        if ch in (")", "]"):
            i += 1
            can_regex = False
            continue
        i += 1
        can_regex = True

    if tpl_stack:
        raise ValueError("unterminated template expression")
    return spans


def py_literal_spans(text: str) -> list[tuple[int, int, str, int]]:
    """Return sorted non-overlapping (start, end, kind, open_pos) spans for Python strings & comments."""
    lines = text.splitlines(keepends=True)
    offsets = [0]
    for ln in lines:
        offsets.append(offsets[-1] + len(ln))

    def to_idx(pos: tuple[int, int]) -> int:
        row, col = pos
        return offsets[row - 1] + col

    fstring_start = getattr(tokenize, "FSTRING_START", -1)
    fstring_mid = getattr(tokenize, "FSTRING_MIDDLE", -1)
    fstring_end = getattr(tokenize, "FSTRING_END", -1)
    tstring_start = getattr(tokenize, "TSTRING_START", -1)
    tstring_mid = getattr(tokenize, "TSTRING_MIDDLE", -1)
    tstring_end = getattr(tokenize, "TSTRING_END", -1)

    spans: list[tuple[int, int, str, int]] = []
    open_stack: list[int] = []
    prev_str_open: int | None = None
    for tok in tokenize.generate_tokens(io.StringIO(text).readline):
        tt = tok.type
        if tt == tokenize.STRING:
            s, e = to_idx(tok.start), to_idx(tok.end)
            open_pos = prev_str_open if prev_str_open is not None else s
            spans.append((s, e, "string", open_pos))
            prev_str_open = open_pos
        elif tt == tokenize.COMMENT:
            s, e = to_idx(tok.start), to_idx(tok.end)
            spans.append((s, e, "comment", s))
        elif tt in (fstring_start, tstring_start):
            s, e = to_idx(tok.start), to_idx(tok.end)
            open_pos = prev_str_open if prev_str_open is not None else s
            open_stack.append(open_pos)
            spans.append((s, e, "string", open_pos))
            prev_str_open = None
        elif tt in (fstring_mid, tstring_mid):
            s, e = to_idx(tok.start), to_idx(tok.end)
            open_pos = open_stack[-1] if open_stack else s
            spans.append((s, e, "string", open_pos))
        elif tt in (fstring_end, tstring_end):
            s, e = to_idx(tok.start), to_idx(tok.end)
            open_pos = open_stack.pop() if open_stack else s
            spans.append((s, e, "string", open_pos))
            prev_str_open = open_pos if not open_stack else None
        elif tt not in (tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING):
            prev_str_open = None
    return spans


def count_tokens(data: bytes, test_lang: str | None) -> collections.Counter[bytes]:
    if test_lang is None:
        return collections.Counter(PAT.findall(data))
    if not PAT.search(data):
        return collections.Counter()
    try:
        text = data.decode("utf-8")
        spans = js_literal_spans(text) if test_lang == "js" else py_literal_spans(text)
    except (UnicodeDecodeError, ValueError, tokenize.TokenError, IndentationError):
        return collections.Counter(PAT.findall(data))

    counts: collections.Counter[bytes] = collections.Counter()
    si = 0
    n_spans = len(spans)
    for m in STR_PAT.finditer(text):
        pos = m.start()
        while si < n_spans and spans[si][1] <= pos:
            si += 1
        if si < n_spans and spans[si][0] <= pos < spans[si][1]:
            _, _, kind, open_pos = spans[si]
            if kind != "string":
                continue
            prefix = text[max(0, open_pos - 80):open_pos]
            if not DIRECT_CALL_RE.search(prefix):
                continue
        counts[m.group(0).encode("ascii")] += 1
    return counts


def sh_text_spans(text: str) -> list[tuple[int, int, int]]:
    """Return (start, end, open_pos) spans of shell string and heredoc TEXT.

    Expansions ($NAME, ${…}, $(…), backticks) inside double quotes and unquoted heredocs are code,
    so they split the text around them. Comments are code too. Raises ValueError when unterminated.
    """
    n = len(text)
    spans: list[tuple[int, int, int]] = []
    pending: list[tuple[str, bool, bool, int]] = []

    def dollar(i: int) -> int:
        nxt = text[i + 1] if i + 1 < n else ""
        if nxt == "(":
            return code(i + 2, ")")
        if nxt == "{":
            return code(i + 2, "}")
        j = i + 1
        while j < n and (text[j].isalnum() or text[j] == "_"):
            j += 1
        return j

    def expands(i: int, limit: int) -> bool:
        c = text[i]
        return c == "`" or (c == "$" and i + 1 < limit and (text[i + 1] in "({_" or text[i + 1].isalpha()))

    def dq(i: int, open_pos: int, end: int | None = None) -> int:
        limit = n if end is None else end
        seg = i
        while i < limit:
            c = text[i]
            if c == "\\":
                i += 2
                continue
            if end is None and c == '"':
                if seg < i:
                    spans.append((seg, i, open_pos))
                return i + 1
            if expands(i, limit):
                if seg < i:
                    spans.append((seg, i, open_pos))
                i = code(i + 1, "`") if c == "`" else dollar(i)
                seg = i
                continue
            i += 1
        if end is None:
            raise ValueError("unterminated double quote")
        if seg < end:
            spans.append((seg, end, open_pos))
        return end

    def heredoc_bodies(i: int) -> int:
        queued = pending[:]
        pending.clear()
        for delim, strip, quoted, open_pos in queued:
            start = i
            while True:
                nl = text.find("\n", i)
                stop = n if nl == -1 else nl
                line = text[i:stop].rstrip("\r")
                if (line.lstrip("\t") if strip else line) == delim:
                    end, i = i, (n if nl == -1 else nl + 1)
                    break
                if nl == -1:
                    raise ValueError("unterminated heredoc")
                i = nl + 1
            if quoted:
                if start < end:
                    spans.append((start, end, open_pos))
            else:
                dq(start, open_pos, end)
        return i

    def code(i: int, stop: str | None) -> int:
        opener = {")": "(", "}": "{"}.get(stop or "")
        depth = 0
        while i < n:
            c = text[i]
            if c == "\\":
                i += 2
                continue
            if c == "\n":
                i += 1
                if pending:
                    i = heredoc_bodies(i)
                continue
            if stop is not None and c == stop:
                if depth == 0:
                    return i + 1
                depth -= 1
                i += 1
                continue
            if opener and c == opener:
                depth += 1
                i += 1
                continue
            if c == "#" and (i == 0 or text[i - 1] in " \t\n;&|()<>"):
                nl = text.find("\n", i)
                i = n if nl == -1 else nl
                continue
            if c == "'":
                close = text.find("'", i + 1)
                if close == -1:
                    raise ValueError("unterminated single quote")
                spans.append((i + 1, close, i))
                i = close + 1
                continue
            if c == '"':
                i = dq(i + 1, i)
                continue
            if c == "`":
                i = code(i + 1, "`")
                continue
            if c == "$" and text[i + 1:i + 2] in ("'", '"'):
                if text[i + 1] == '"':
                    i = dq(i + 2, i)
                    continue
                j = i + 2
                while j < n and text[j] != "'":
                    j += 2 if text[j] == "\\" else 1
                if j >= n:
                    raise ValueError("unterminated $'' string")
                spans.append((i + 2, j, i))
                i = j + 1
                continue
            if c == "$":
                i = dollar(i)
                continue
            if text.startswith("<<<", i):
                i += 3
                continue
            if text.startswith("<<", i):
                m = HEREDOC_RE.match(text, i)
                if not m:
                    i += 2
                    continue
                if m.group(2) is not None or m.group(3) is not None:
                    delim, quoted = (m.group(2) if m.group(2) is not None else m.group(3)), True
                else:
                    delim, quoted = m.group(5), bool(m.group(4))
                pending.append((delim, m.group(1) == "-", quoted, i))
                i = m.end()
                continue
            i += 1
        if stop is not None or pending:
            raise ValueError("unterminated shell construct")
        return i

    code(0, None)
    spans.sort()
    return spans


def logical_line_prefix(text: str, pos: int) -> str:
    """Text from the start of pos's logical line (backslash continuations joined) up to pos."""
    start = text.rfind("\n", 0, pos) + 1
    while start >= 2 and text[start - 2] == "\\":
        start = text.rfind("\n", 0, start - 1) + 1
    return text[start:pos]


def sh_split_counts(data: bytes) -> tuple[collections.Counter[bytes], collections.Counter[bytes]]:
    """(code, advisory) token counts for a shell file; anything unparsable counts as code."""
    every = collections.Counter(PAT.findall(data))
    if not every:
        return every, collections.Counter()
    try:
        text = data.decode("utf-8")
        spans = sh_text_spans(text)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return every, collections.Counter()
    starts = [s for s, _, _ in spans]
    code_c: collections.Counter[bytes] = collections.Counter()
    adv_c: collections.Counter[bytes] = collections.Counter()
    for m in STR_PAT.finditer(text):
        k = bisect.bisect_right(starts, m.start()) - 1
        tok = m.group(0).encode("ascii")
        if k >= 0 and m.end() <= spans[k][1]:
            if not SH_CODE_CMD_RE.search(logical_line_prefix(text, spans[k][2])):
                adv_c[tok] += 1
                continue
        code_c[tok] += 1
    return code_c, adv_c


def file_kind(fpath: str, data: bytes) -> str:
    """'md', 'sh' or 'code' -- decides whether a hit can be advisory."""
    base = os.path.basename(fpath).lower()
    if base.endswith(".md"):
        return "md"
    ext = os.path.splitext(base)[1]
    if ext in SH_EXTS or (not ext and SH_SHEBANG_RE.match(data)):
        return "sh"
    return "code"


def split_counts(
    data: bytes, kind: str, test_lang: str | None,
) -> tuple[collections.Counter[bytes], collections.Counter[bytes]]:
    if kind == "md":
        return collections.Counter(), collections.Counter(PAT.findall(data))
    if kind == "sh":
        return sh_split_counts(data)
    return count_tokens(data, test_lang), collections.Counter()


def git_run(
    repo: str,
    *args: str,
    input_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes] | None:
    try:
        return subprocess.run(
            ["git", "-C", repo, *args],
            input=input_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def git_out(repo: str, *args: str) -> str:
    r = git_run(repo, *args)
    return r.stdout.decode("utf-8", "replace").strip() if (r and r.returncode == 0) else ""


def git_ignored(repo: str, rel_paths: list[str]) -> set[str]:
    """Return the subset of repo-relative paths reported as ignored by git."""
    if not repo or not rel_paths:
        return set()
    payload = b"\0".join(p.encode("utf-8", "surrogateescape") for p in rel_paths) + b"\0"
    r = git_run(repo, "check-ignore", "--stdin", "-z", input_bytes=payload)
    if not r or r.returncode not in (0, 1) or not r.stdout:
        return set()
    return {p.decode("utf-8", "surrogateescape") for p in r.stdout.split(b"\0") if p}


def get_remote_refs(git_repo: str, cache: dict[str, list[str]]) -> list[str]:
    refs = cache.get(git_repo)
    if refs is None:
        out = git_out(git_repo, "for-each-ref", "--format=%(refname)", "refs/remotes/")
        refs = [line for line in out.splitlines() if line]
        cache[git_repo] = refs
    return refs


def matches_remote_blob(
    git_repo: str,
    rel_git: str,
    content: bytes,
    refs_cache: dict[str, list[str]],
    local_tips: list[str] | tuple[str, ...] = (),
) -> bool:
    """True if content matches the blob at rel_git on any remote-tracking ref or row-start local tip."""
    if "\n" in rel_git:
        return False
    refs = get_remote_refs(git_repo, refs_cache) + list(local_tips)
    if not refs:
        return False
    r_hash = git_run(git_repo, "hash-object", "--no-filters", "--stdin", input_bytes=content)
    if not r_hash or r_hash.returncode != 0:
        return False
    blob_oid = r_hash.stdout.decode("utf-8", "replace").strip()
    if not blob_oid:
        return False
    batch_in = "".join(f"{ref}:{rel_git}\n" for ref in refs).encode("utf-8")
    r_check = git_run(
        git_repo,
        "cat-file",
        "--batch-check=%(objecttype) %(objectname)",
        input_bytes=batch_in,
    )
    if not r_check or r_check.returncode != 0:
        return False
    target = f"blob {blob_oid}"
    return any(line == target for line in r_check.stdout.decode("utf-8", "replace").splitlines())


def worktree_creation_commit(wt_path: str) -> str:
    """Oldest reflog commit of wt_path's branch (or HEAD when detached) for a linked worktree."""
    if not os.path.isfile(os.path.join(wt_path, ".git")):
        return ""
    sym = git_out(wt_path, "symbolic-ref", "-q", "HEAD")
    ref = sym if sym.startswith("refs/heads/") else "HEAD"
    out = git_out(wt_path, "reflog", "show", "--format=%H %gs", ref)
    if not out:
        return ""
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    if not lines:
        return ""
    sha = lines[-1].split()[0]
    return git_out(wt_path, "rev-parse", "--verify", "-q", f"{sha}^{{commit}}")


def read_log_text(log_path: str) -> str:
    try:
        with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().replace("\\/", "/")
    except OSError:
        return ""


def log_names_worktree(log_text: str, wt_path: str, cwd_real: str) -> bool:
    """True if log_text mentions wt_path (cwd-relative or realpath) at path boundaries."""
    if not log_text:
        return False
    wt_real = os.path.realpath(wt_path)
    rel = os.path.relpath(wt_real, cwd_real).replace(os.sep, "/")
    for cand in (rel, wt_real):
        if cand and cand != ".":
            if re.search(r"(?<![A-Za-z0-9._-])" + re.escape(cand) + r"(?![A-Za-z0-9._-])", log_text):
                return True
    return False


def nested_scope(wt_path: str, parent_git: str, start_head: str) -> tuple[str, str, str]:
    creation = worktree_creation_commit(wt_path)
    if creation:
        return (wt_path, wt_path, creation)
    wt_head = git_out(wt_path, "rev-parse", "--verify", "HEAD")
    if wt_head:
        if parent_git and start_head:
            mb = git_out(parent_git, "merge-base", wt_head, start_head)
            if mb:
                return (wt_path, parent_git, mb)
        return (wt_path, wt_path, wt_head)
    wt_top = git_out(wt_path, "rev-parse", "--show-toplevel")
    if wt_top:
        return (os.path.realpath(wt_top), "", "")
    return ("", "", "")


def parse_argv(argv: list[str]) -> tuple[list[str], list[str]]:
    """Split argv into positionals and the --local-tips SHA list (non-SHA entries dropped)."""
    pos: list[str] = []
    tips: list[str] = []
    i = 0
    while i < len(argv):
        if argv[i] == "--local-tips":
            raw = argv[i + 1] if i + 1 < len(argv) else ""
            tips = [t for t in raw.split(",") if SHA_RE.fullmatch(t)]
            i += 2
            continue
        pos.append(argv[i])
        i += 1
    return pos, tips


def main() -> int:
    args, local_tips = parse_argv(sys.argv[1:])
    if len(args) < 2:
        return 0
    cwd = args[0]
    stamp_path = args[1]
    start_head = args[2] if len(args) > 2 else ""
    log_path = args[3] if len(args) > 3 else ""

    cwd_real = os.path.realpath(cwd)
    try:
        stamp_ns = os.stat(stamp_path).st_mtime_ns
    except OSError:
        return 0

    log_text = read_log_text(log_path) if log_path else ""

    git_top = git_out(cwd_real, "rev-parse", "--show-toplevel")
    git_real = os.path.realpath(git_top) if git_top else ""

    root_scope = (git_real, git_real, start_head) if git_real else ("", "", "")
    scopes: dict[str, tuple[str, str, str]] = {cwd_real: root_scope}

    candidates: list[tuple[str, tuple[str, str, str], str]] = []
    paths_by_repo: dict[str, list[str]] = collections.defaultdict(list)
    for dirpath, dirnames, filenames in os.walk(cwd_real, topdown=True, followlinks=False):
        cur_scope = scopes.pop(dirpath, root_scope)
        kept: list[str] = []
        for d in sorted(dirnames):
            if d in (".git", "node_modules"):
                continue
            child = os.path.join(dirpath, d)
            dot_git = os.path.join(child, ".git")
            try:
                dg_st = os.lstat(dot_git)
            except OSError:
                kept.append(d)
                scopes[child] = cur_scope
                continue
            # Pre-existing nested worktrees/repos stay pruned; walk only ones created this row
            # and (when a row stream log is given) named in that row's own log.
            if dg_st.st_mtime_ns < stamp_ns:
                continue
            if log_path and not log_names_worktree(log_text, child, cwd_real):
                continue
            kept.append(d)
            scopes[child] = nested_scope(child, git_real, start_head)
        dirnames[:] = kept

        tree_root = cur_scope[0]
        for fn in sorted(filenames):
            fpath = os.path.join(dirpath, fn)
            try:
                st = os.lstat(fpath)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_mtime_ns < stamp_ns:
                continue
            rel_tree = ""
            if tree_root:
                cand = os.path.relpath(fpath, tree_root).replace(os.sep, "/")
                if cand != ".." and not cand.startswith("../"):
                    rel_tree = cand
                    paths_by_repo[tree_root].append(rel_tree)
            candidates.append((fpath, cur_scope, rel_tree))

    ignored_by_repo = {
        repo: git_ignored(repo, rel_paths)
        for repo, rel_paths in paths_by_repo.items()
    }

    remote_refs_cache: dict[str, list[str]] = {}
    hits: list[str] = []
    advisories: list[str] = []
    for fpath, (tree_root, git_repo, base_rev), rel_tree in candidates:
        if tree_root and rel_tree and rel_tree in ignored_by_repo.get(tree_root, ()):
            continue
        try:
            with open(fpath, "rb") as fh:
                cur = fh.read()
        except OSError:
            continue
        test_lang = test_file_lang(fpath)
        kind = file_kind(fpath, cur)
        now_code, now_adv = split_counts(cur, kind, test_lang)
        if not now_code and not now_adv:
            continue
        prev_code: collections.Counter[bytes] = collections.Counter()
        prev_adv: collections.Counter[bytes] = collections.Counter()
        rel_git = ""
        if tree_root and git_repo and base_rev and rel_tree:
            rel_git = rel_tree
            r = git_run(git_repo, "show", f"{base_rev}:{rel_git}")
            if r and r.returncode == 0:
                prev_code, prev_adv = split_counts(r.stdout, kind, test_lang)
        added = [t.decode() for t in TOKENS if now_code[t] > prev_code[t]]
        noted = [t.decode() for t in TOKENS if now_adv[t] > prev_adv[t]]
        if added or noted:
            if git_repo and rel_git and matches_remote_blob(
                git_repo, rel_git, cur, remote_refs_cache, local_tips
            ):
                continue
            rel_cwd = os.path.relpath(fpath, cwd_real).replace(os.sep, "/")
            if added:
                hits.append(f"{rel_cwd} added {', '.join(added)}")
            if noted:
                advisories.append(f"{rel_cwd} added {', '.join(noted)}")

    if hits:
        sys.stdout.write("cross-provider: " + "; ".join(hits) + "\n")
    if advisories:
        sys.stdout.write("advisory: " + "; ".join(advisories) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
