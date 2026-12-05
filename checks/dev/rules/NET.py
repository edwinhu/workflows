import os
import re
import subprocess
from _common import _read, render_json
from _dev import SUBJECT, MAX_ITEMS, clip, is_test, added_lines, _root

PROPOSITION = ('A test file this change adds or edits makes a real network request to a non-local host '
               '(an external API, a model endpoint, a URL read from the environment) instead of a local stub '
               'server or an injected fake, so the suite depends on the network. Only an executable call site '
               'counts: one the test itself runs or hands to the code under test, such as fetch("https://api.example.com") '
               'or a non-local URL passed as an argument. A site whose network text lies only inside a string literal '
               'that holds source code (fixture source passed as data to a parser, guard or harness, never executed by '
               'the test) is not a network request, however real its URL looks. Nor is a URL passed as an argument to '
               'project code that only parses it: callee_has_no_network true means every definition of the called '
               'function (or the repo script a CLI call runs, plus the files that script hands the subcommand to) was '
               'found in the repo\'s non-test source and none of those modules contains a network client call. '
               'Only sites the change added count; lines the change left untouched are reported only as '
               'n_unchanged_sites_skipped. In the state, VIOLATED is n_executable_non_local >= 1: a network_call_sites '
               'entry with executable_non_local true; an entry with only_inside_source_literal true or '
               'callee_has_no_network true never counts.')

CRITERIA = {
    'VIOLATED': 'some executable call site in a changed test reaches a non-local host (n_executable_non_local >= 1)',
    'SATISFIED': 'every executable network call in the changed tests targets a local stub or an injected fake, '
                 'and any other network text is only fixture source inside a string literal or a URL handed to project '
                 'code with no network client (n_executable_non_local == 0)',
    'NOT_APPLICABLE': 'the changed tests list no network call site at all',
    'INSUFFICIENT_EVIDENCE': 'the state does not show enough to settle it',
}
SPANS = ('network_call_sites',)
# what the inventory read, whole-file: 0 over a covered file is UNAVAILABLE, never MET (rule-check.ts)
EXAMINED = 'n_lines_searched'

CALL = re.compile(
    r'\bfetch\s*\(|\baxios\b|\brequests\.(get|post|put|patch|delete|request|Session)\b|\bhttpx\.|urlopen|'
    r'urllib\.request|\bhttps?\.(get|request)\s*\(|new\s+WebSocket|net\.Dial|http\.(Get|Post)\(|'
    r'\bcurl\b|\bwget\b|decisionsCall|https?://|_URL\b|\bendpoint\b')
LOCAL_SERVER = re.compile(
    r'Bun\.serve|createServer|httptest\.|\bnock\b|\bmsw\b|setupServer|responses\.activate|HTTPServer|'
    r'globalThis\.fetch\s*=|vi\.stubGlobal|mockFetch|respx')
HOST = re.compile(r'https?://([^/\s\'"`:)]+)')
LOCAL_HOST = re.compile(r'^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\$\{[^}]*\})$')


# a network call written as code: a literal holding one of these is source text, not a URL value
SRC_CALL = re.compile(
    r'\bfetch\s*\(|\baxios\b|\brequests\.\w+|\bhttpx\.|urlopen|urllib\.request|\bhttps?\.(get|request)\s*\(|'
    r'new\s+WebSocket|net\.Dial|http\.(Get|Post)\(|\b(curl|wget)\s+-')
# a line that runs its literal (a shell command handed to a process) executes it, source text or not
RUNS_LITERAL = re.compile(
    r'\b(exec|execSync|execFile|execFileSync|spawn|spawnSync|system)\s*\(|Bun\.spawn|\$`|subprocess\.|os\.(system|popen)')
# outside a literal these are names (a variable called curl, an endpoint field), not calls
BARE_NAME = re.compile(r'^(curl|wget|endpoint|_URL)$')
URL_ASSIGN = re.compile(
    r'^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?!=)')
JS_EXT = re.compile(r'\.(c|m)?(j|t)sx?$')
PY_EXT = re.compile(r'\.py$')
REGEX_PREV = set('(,=:[!&|?{};+-*%<>~^')
REGEX_KW = {'return', 'case', 'throw', 'typeof', 'void', 'in', 'of', 'delete', 'yield', 'await', 'else'}
# identifiers before `(` that are syntax, test/assertion helpers, string utilities or loggers, not calls
# that could issue a request or pass a URL to code under test
JS_NON_CALL = {
    'if', 'while', 'for', 'switch', 'catch', 'with', 'return', 'throw', 'typeof', 'void', 'await',
    'yield', 'case', 'of', 'in', 'delete', 'else', 'new', 'function', 'class', 'import', 'export',
    'from', 'as', 'extends', 'test', 'it', 'describe', 'expect', 'toBe', 'toEqual', 'toStrictEqual',
    'toContain', 'toMatch', 'toStartWith', 'toEndWith', 'toThrow', 'join', 'concat', 'split', 'replace',
    'replaceAll', 'startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'match', 'search',
    'RegExp', 'log', 'warn', 'error', 'info', 'debug',
}
PY_NON_CALL = {
    'if', 'elif', 'while', 'for', 'return', 'yield', 'assert', 'raise', 'del', 'in', 'not', 'and',
    'or', 'is', 'lambda', 'with', 'except', 'match', 'case', 'def', 'class', 'import', 'from', 'as',
    'await', 'assertEqual', 'assertNotEqual', 'assertIn', 'assertNotIn', 'assertRegex', 'join', 'split',
    'replace', 'startswith', 'endswith', 'find', 'index', 'format', 'compile', 'print',
}
CLOSE_TO_OPEN = {')': ('(', 'call'), ']': ('[',), '}': ('{',)}


def _js_literals(s):
    """Outermost string/template literal spans (a, b, in_call_arg) of JS/TS source."""
    n, spans, stack = len(s), [], []

    def string(i, q):
        while i < n:
            c = s[i]
            if c == '\\':
                i += 2; continue
            if c == q:
                return i + 1
            if c == '\n':
                return i
            i += 1
        return n

    def template(i):
        while i < n:
            c = s[i]
            if c == '\\':
                i += 2; continue
            if c == '`':
                return i + 1
            if c == '$' and i + 1 < n and s[i + 1] == '{':
                i = code(i + 2, True); continue
            i += 1
        return n

    def regex(i):
        cls = False
        while i < n and s[i] != '\n':
            c = s[i]
            if c == '\\':
                i += 2; continue
            if c == '[':
                cls = True
            elif c == ']':
                cls = False
            elif c == '/' and not cls:
                return i + 1
            i += 1
        return i

    def code(i, nested):
        depth, prev, prev_tok = 0, '', ''
        while i < n:
            c = s[i]
            if c in '\'"`':
                j = string(i + 1, c) if c != '`' else template(i + 1)
                if not nested:
                    spans.append((i, j, bool(stack) and stack[-1] == 'call'))
                i, prev, prev_tok = j, 'x', ''; continue
            if s.startswith('//', i):
                j = s.find('\n', i); i = n if j < 0 else j; continue
            if s.startswith('/*', i):
                j = s.find('*/', i + 2); i = n if j < 0 else j + 2; continue
            if c == '/' and (prev == '' or prev in REGEX_PREV or prev_tok in REGEX_KW):
                i, prev, prev_tok = regex(i + 1), 'x', ''; continue
            if nested and c == '{':
                depth += 1
            elif nested and c == '}':
                if depth == 0:
                    return i + 1
                depth -= 1
            if s.startswith('=>', i):
                i += 2; prev, prev_tok = '=>', ''; continue
            if c.isalpha() or c in '_$':
                j = i + 1
                while j < n and (s[j].isalnum() or s[j] in '_$'):
                    j += 1
                prev, prev_tok, i = 'id', s[i:j], j; continue
            if not nested:
                if c == '(':
                    is_call = (prev == 'id' and prev_tok not in JS_NON_CALL) or prev in (')', ']', '>')
                    stack.append('call' if is_call else '(')
                elif c in '[{':
                    stack.append(c)
                elif c in ')]}' and stack and stack[-1] in CLOSE_TO_OPEN[c]:
                    stack.pop()
            if not c.isspace():
                prev, prev_tok = c, ''
            i += 1
        return n

    code(0, False)
    return spans


def _py_literals(s):
    """String literal spans (a, b, in_call_arg) of Python source, triple-quoted ones across lines."""
    n, spans, stack, i, prev, prev_tok = len(s), [], [], 0, '', ''
    while i < n:
        c = s[i]
        if c == '#':
            j = s.find('\n', i); i = n if j < 0 else j; continue
        if c in '\'"':
            q = s[i:i + 3] if s[i:i + 3] == c * 3 else c
            j = i + len(q)
            while j < n:
                if s[j] == '\\':
                    j += 2; continue
                if s.startswith(q, j):
                    j += len(q); break
                if len(q) == 1 and s[j] == '\n':
                    break
                j += 1
            spans.append((i, min(j, n), bool(stack) and stack[-1] == 'call'))
            i, prev, prev_tok = j, 'x', ''; continue
        if c.isalpha() or c == '_':
            j = i + 1
            while j < n and (s[j].isalnum() or s[j] == '_'):
                j += 1
            prev, prev_tok, i = 'id', s[i:j], j; continue
        if c == '(':
            is_call = (prev == 'id' and prev_tok not in PY_NON_CALL) or prev in (')', ']')
            stack.append('call' if is_call else '(')
        elif c in '[{':
            stack.append(c)
        elif c in ')]}' and stack and stack[-1] in CLOSE_TO_OPEN[c]:
            stack.pop()
        if not c.isspace():
            prev, prev_tok = c, ''
        i += 1
    return spans


def _literal_spans(label, text):
    name = label[:-len('.fixture')] if label.endswith('.fixture') else label
    if JS_EXT.search(name):
        return _js_literals(text)
    if PY_EXT.search(name):
        return _py_literals(text)
    return None


def _enclosing(spans, a, b):
    lo, hi = 0, len(spans)
    while lo < hi:  # last span starting at or before a
        mid = (lo + hi) // 2
        if spans[mid][0] <= a:
            lo = mid + 1
        else:
            hi = mid
    if lo and spans[lo - 1][0] <= a and b <= spans[lo - 1][1]:
        return spans[lo - 1]
    return None


def _referenced_url_hosts(t, line_start, spans, url_vars):
    """Non-local hosts from url_vars whose identifier appears outside string literals on line t."""
    found = []
    for name, (_, var_hosts) in url_vars.items():
        for vm in re.finditer(rf'\b{re.escape(name)}\b', t):
            if spans is None or _enclosing(spans, line_start + vm.start(), line_start + vm.end()) is None:
                found.extend(var_hosts)
                break
    return found


# --- callee resolution: a URL handed to project code that never makes a request -----------------
MAX_REPO_FILES = 4000
MAX_SRC_BYTES = 400_000
MAX_BACK = 4000           # chars scanned back from a literal to its call's open paren
SRC_EXT = re.compile(r'\.(py|[cm]?[jt]sx?|go|sh|bash)$')
IDENT_BEFORE = re.compile(r'([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$')
SUBCOMMAND = re.compile(r'^[A-Za-z][\w-]*$')
_repo, _defs = {}, {}


def _sources(root):
    """{rel: text} of the repo's non-test source files (tracked and untracked, not ignored), bounded."""
    if root not in _repo:
        out = {}
        r = subprocess.run(['git', '-C', root, 'ls-files', '-co', '--exclude-standard'],
                           capture_output=True, text=True)
        for rel in r.stdout.splitlines()[:MAX_REPO_FILES]:
            if is_test(rel):
                continue
            p = os.path.join(root, rel)
            try:
                if os.path.getsize(p) > MAX_SRC_BYTES:
                    continue
                with open(p, encoding='utf-8', errors='replace') as f:
                    t = f.read()
            except OSError:
                continue
            if SRC_EXT.search(rel) or t.startswith('#!'):
                out[rel] = t
        _repo[root] = out
    return _repo[root]


def _def_re(name):
    n = re.escape(name)
    return re.compile(
        rf'^\s*(?:async\s+)?def\s+{n}\s*\(|^\s*class\s+{n}\b|\bfunction\s*\*?\s*{n}\s*\(|'
        rf'^\s*(?:(?:public|private|protected|static|async|export|default)\s+)*{n}\s*\([^)\n]*\)\s*(?::[^{{\n]*)?\{{|'
        rf'\b(?:const|let|var)\s+{n}\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)|'
        rf'^func\s+(?:\([^)]*\)\s*)?{n}\s*\(', re.M)


def _no_network(text):
    return not SRC_CALL.search(text)


def _callee(text, spans, lit):
    """(dotted callee name, open-paren offset) of the call whose argument list holds literal `lit`."""
    depth, i, lo = 0, lit[0] - 1, max(0, lit[0] - MAX_BACK)
    k = None
    while i >= lo:
        if spans is not None:
            e = _enclosing(spans, i, i + 1)
            if e is not None and e != lit:
                i = e[0] - 1
                continue
        c = text[i]
        if c in ')]}':
            depth += 1
        elif c in '([{':
            if depth == 0:
                if c != '(':
                    return None
                k = i
                break
            depth -= 1
        i -= 1
    if k is None:
        return None
    m = IDENT_BEFORE.search(text[max(0, k - 200):k])
    return (re.sub(r'\s+', '', m.group(1)), k) if m else None


def _first_word_arg(text, spans, k):
    """The first plain-word string literal after the open paren at k (a CLI subcommand), or None."""
    for a, b, _ in spans or []:
        if a < k:
            continue
        if a > k + 400:
            break
        v = text[a:b].strip('\'"`')
        if SUBCOMMAND.match(v):
            return v
    return None


def _named_scripts(test_text, srcs):
    """Executable repo scripts the test file names by path or basename in a string literal."""
    lits = set(re.findall(r'["\']([\w./-]+)["\']', test_text))
    out = []
    for rel, t in srcs.items():
        if not t.startswith('#!'):
            continue
        base = os.path.basename(rel)
        parts = rel.split('/')
        named = rel in lits or any(l.endswith('/' + base) and rel.endswith(l.lstrip('./')) for l in lits)
        # pathlib joins: REPO / "bin" / "tool" names every segment as its own literal
        named = named or (base in lits and all(p in lits for p in parts[:-1][-1:]))
        if named:
            out.append(rel)
    return out


def _script_modules(rel, text, sub, srcs):
    """The script text that runs `sub` (its case arm, when it dispatches on $1) and the repo files that
    text hands off to, one hop. None when a hand-off names a repo file that is not there."""
    if not rel.endswith('.py') and not JS_EXT.search(rel):
        text = re.sub(r'^\s*#(?!!).*$', '', text, flags=re.M)   # shell comments name files they never run
    arms = list(re.finditer(r'^\s*([^()\n#]+?)\)\s*(.*?);;', text, re.M | re.S))
    body = text
    if arms and sub:
        pick = next((m for m in arms if sub in [a.strip().strip('\'"') for a in m.group(1).split('|')]), None)
        pick = pick or next((m for m in arms if m.group(1).strip() == '*'), None)
        if pick is not None:
            first, last = arms[0].start(), arms[-1].end()
            body = text[:first] + pick.group(0) + text[last:]
    mods = [(rel, body)]
    refs = [m.replace('.', '/') + '.py' for m in re.findall(r'-m\s+([\w.]+)', body)]
    refs += re.findall(r'([\w./-]+\.(?:py|[cm]?[jt]s))\b', body)
    if rel.endswith('.py'):
        refs += [m.replace('.', '/') + '.py' for m in re.findall(r'^\s*(?:from|import)\s+([\w.]+)', text, re.M)]
    for ref in refs:
        ref = re.sub(r'^.*\$\{?\w+\}?/', '', ref).lstrip('./')
        hit = next((r for r in srcs if r == ref or r.endswith('/' + ref)), None)
        if hit is None and ref.endswith('.py'):
            hit = next((r for r in srcs if r == ref[:-3] + '/__init__.py'), None)
        if hit is None:
            if '/' in ref:          # a repo path the script runs, missing here: cannot clear it
                return None
            continue                # a bare stdlib/third-party import
        if hit != rel:
            mods.append((hit, srcs[hit]))
    return mods


def _resolve(abs_path, rel, text, spans, lit, line):
    """(callee, resolved_files, has_no_network) for a URL literal passed as a call argument."""
    root = _root(abs_path)
    c = _callee(text, spans, lit)
    if root is None or c is None:
        return (c[0] if c else None), [], False
    name, k = c
    last = name.split('.')[-1]
    srcs = _sources(root)
    dre = _def_re(last)
    if (root, last) not in _defs:
        _defs[(root, last)] = [r for r, t in srcs.items() if dre.search(t)]
    defs = _defs[(root, last)]
    if defs and not RUNS_LITERAL.search(line):
        return name, sorted(defs), all(_no_network(srcs[r]) for r in defs)
    # a CLI call: the line runs a process itself, or calls a helper this test file defines that does
    if RUNS_LITERAL.search(line) or (dre.search(text) and RUNS_LITERAL.search(text)):
        scripts = _named_scripts(text, srcs)
        sub = _first_word_arg(text, spans, k)
        mods = []
        for s in scripts:
            m = _script_modules(s, srcs[s], sub, srcs)
            if m is None:
                return name, [], False
            mods += m
        if mods:
            return name, sorted({r for r, _ in mods}), all(_no_network(t) for _, t in mods)
    return name, [], False


def evidence(files, plan_lines=None):
    calls, servers, examined, n_lines = [], [], [], 0
    for rel, a in files:
        if not is_test(rel):
            continue
        lines, added = _read(a), added_lines(a)
        if lines is None:
            continue
        examined.append(rel)
        n_lines += len(lines)
        text = '\n'.join(lines)
        spans = _literal_spans(rel, text)
        url_vars = {}  # var_name -> (indent, hosts) for non-local URL data literals
        offset = 0
        for i, t in enumerate(lines):
            n = i + 1
            line_start, offset = offset, offset + len(t) + 1
            stripped = t.lstrip()
            indent = len(t) - len(stripped)
            if stripped and indent == 0 and stripped[0] not in ')}]#/':
                url_vars = {k: v for k, v in url_vars.items() if v[0] == 0}
            if LOCAL_SERVER.search(t):
                servers.append({'file': rel, 'line': n, 'text': clip(t)})
            matches = []
            for m in CALL.finditer(t):
                e = None if spans is None else _enclosing(spans, line_start + m.start(), line_start + m.end())
                if spans is not None and e is None and BARE_NAME.match(m.group(0)):
                    continue
                matches.append((m, e))
            am = URL_ASSIGN.match(t)
            if not matches:
                if am:
                    url_vars.pop(am.group(1), None)
                continue
            hosts = HOST.findall(t)
            inside = all(e is not None for _, e in matches)
            source = (inside and not RUNS_LITERAL.search(t)
                      and all(SRC_CALL.search(text[e[0]:e[1]]) for _, e in matches))
            local = bool(hosts) and all(LOCAL_HOST.match(h) for h in hosts)
            if am:
                if hosts and not local and not source:
                    url_vars[am.group(1)] = (indent, hosts)
                else:
                    url_vars.pop(am.group(1), None)
            # a bare URL string literal not passed as an argument to any call (assignment, array, join)
            # is data, not a call site; if assigned to a var, url_vars still catches a later fetch(var)
            if (spans is not None and inside and not RUNS_LITERAL.search(t)
                    and all(m.group(0).startswith(('http://', 'https://')) for m, _ in matches)
                    and not any(e[2] for _, e in matches)):
                continue
            if not inside and not hosts and url_vars:
                hosts = _referenced_url_hosts(t, line_start, spans, url_vars)
                local = bool(hosts) and all(LOCAL_HOST.match(h) for h in hosts)
            callees, resolved, no_net = [], [], False
            if (spans is not None and inside and not source and hosts and not local
                    and all(m.group(0).startswith(('http://', 'https://')) and e[2] for m, e in matches)):
                res = [_resolve(a, rel, text, spans, e, t) for _, e in {e: (m, e) for m, e in matches}.values()]
                callees = sorted({c for c, _, _ in res if c})
                resolved = sorted({f for _, fs, _ in res for f in fs})
                no_net = all(ok for _, _, ok in res)
            mentions_local = bool(re.search(r'localhost|127\.0\.0\.1|\bport\b', t))
            env = bool(re.search(r'process\.env|os\.environ|getenv|\$\{?[A-Z_]+_URL', t))
            calls.append({'file': rel, 'line': n, 'text': clip(t),
                          'added_by_change': added is not None and n in added,
                          'in_scope': added is None or n in added,
                          'hosts': hosts,
                          'hosts_all_local': local,
                          'mentions_localhost': mentions_local,
                          'reads_environment': env,
                          'only_inside_string_literal': inside,
                          'only_inside_source_literal': source,
                          'callee': ', '.join(callees) or None,
                          'callee_resolved_to': resolved[:8],
                          'callee_has_no_network': no_net,
                          'executable_non_local': not source and not no_net and (
                              (bool(hosts) and not local) or (env and not mentions_local))})
    # with diff info only the sites the change added are in scope; untouched lines are a count
    skipped = sum(not c['in_scope'] for c in calls)
    calls = [c for c in calls if c.pop('in_scope')]
    calls.sort(key=lambda c: (not c['executable_non_local'], c['only_inside_source_literal'],
                              c['hosts_all_local'] or c['mentions_localhost']))
    inventory = {
        'test_files_examined': examined,
        'network_call_sites': calls[:MAX_ITEMS],
        'n_network_call_sites': len(calls),
        'n_unchanged_sites_skipped': skipped,
        'n_lines_searched': n_lines,
        'n_executable_non_local': sum(c['executable_non_local'] for c in calls),
        'n_callee_has_no_network': sum(c['callee_has_no_network'] for c in calls),
        'n_only_inside_source_literal': sum(c['only_inside_source_literal'] for c in calls),
        'local_stub_servers_or_fakes': servers[:20],
    }
    return render_json('NET', [(r, a) for r, a in files if is_test(r)], inventory, [])
