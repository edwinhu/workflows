"""Jev rule dev/NET: a changed test must not make a real network request to a non-local host.

A resolved project module clears only if every subprocess call in it is a literal list whose program
is on the SAFE_EXEC allow-list (now just notify-send, per the maintainer ruling of 2026-12-04); any other
program, a non-literal argv, os.system/popen, `from subprocess import` or a JS child process fails it.
Known gap, accepted by that ruling: asyncio.open_connection and asyncio.start_server are not counted
as network clients, so a module reaching the network only through them still clears.
"""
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
               'project code that only parses it: callee_has_no_network true means every call around the URL was '
               'resolved through the test file\'s own imports and bindings (or the executable its subprocess runs) '
               'to repo modules that, with the repo modules they import, use no network client and start no '
               'network-capable process. Only sites the change added count (added_by_change): a site is added when '
               'its request line was added or when the assignment that supplies its host was added '
               '(host_assignment_added: the change pointed an existing request at a new host); lines the change left '
               'untouched are reported only as '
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
CLOSE_TO_OPEN = {')': ('(', 'call'), ']': ('[',), '}': ('{', '{b')}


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
                    spans.append((i, j, bool(stack) and stack[-1][0] == 'call', tuple(stack)))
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
                    stack.append(('call' if is_call else '(', i))
                elif c == '[':
                    stack.append(('[', i))
                elif c == '{':
                    # a block (function body, if/else) ends the expression a call chain can climb
                    block = prev in ('', ')', '=>', ';', '{', '}') or prev_tok in ('else', 'try', 'finally', 'do')
                    stack.append(('{b' if block else '{', i))
                elif c in ')]}' and stack and stack[-1][0] in CLOSE_TO_OPEN[c]:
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
            spans.append((i, min(j, n), bool(stack) and stack[-1][0] == 'call', tuple(stack)))
            i, prev, prev_tok = j, 'x', ''; continue
        if c.isalpha() or c == '_':
            j = i + 1
            while j < n and (s[j].isalnum() or s[j] == '_'):
                j += 1
            prev, prev_tok, i = 'id', s[i:j], j; continue
        if c == '(':
            is_call = (prev == 'id' and prev_tok not in PY_NON_CALL) or prev in (')', ']')
            stack.append(('call' if is_call else '(', i))
        elif c in '[{':
            stack.append((c, i))
        elif c in ')]}' and stack and stack[-1][0] in CLOSE_TO_OPEN[c]:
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
    """(hosts, assignment lines) from url_vars whose identifier appears outside string literals on line t."""
    found, at = [], []
    for name, (_, var_hosts, var_line) in url_vars.items():
        for vm in re.finditer(rf'\b{re.escape(name)}\b', t):
            if spans is None or _enclosing(spans, line_start + vm.start(), line_start + vm.end()) is None:
                found.extend(var_hosts)
                at.append(var_line)
                break
    return found, at


# --- callee resolution: a URL handed to project code that never makes a request -----------------
# A callee is resolved only through the test file's own bindings (imports, local defs, assignments),
# never by a bare name match across the repo; whatever does not resolve counts.
MAX_REPO_FILES = 4000
MAX_SRC_BYTES = 400_000
MAX_HOPS = 4              # repo-import hops followed from a resolved module; past it, fail closed
MAX_MODULES = 40
SRC_EXT = re.compile(r'\.(py|[cm]?[jt]sx?|go|sh|bash)$')
IDENT_BEFORE = re.compile(r'(\.\s*)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$')
SUBCOMMAND = re.compile(r'^[A-Za-z][\w-]*$')
PY_ROOTS = ('', 'src/', 'lib/', 'python/')
JS_TRY = ('', '.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.jsx', '/index.ts', '/index.js')
_repo = {}

PY_NET_MOD = re.compile(
    r'^(requests|httpx|aiohttp|urllib\.request|urllib2|urllib3|http\.client|httplib|httplib2|socket|ssl|'
    r'websocket|websockets|ftplib|smtplib|poplib|imaplib|telnetlib|xmlrpc\.client|paramiko|pycurl|grpc|'
    r'treq|tornado\.httpclient|boto3|botocore|google\.cloud|openai|anthropic|selenium|playwright|'
    r'mechanize|scrapy)(\.|$)')
PY_PURE_MOD = re.compile(r'^(urllib\.parse|os\.path|posixpath|pathlib|json|re|shlex|pytest|unittest|textwrap|'
                         r'string|ipaddress|base64|hashlib|html|typing|dataclasses|collections|itertools)(\.|$)')
JS_NET_MOD = re.compile(
    r'^(node:)?(axios|undici|node-fetch|cross-fetch|got|ky|superagent|ws|http|https|http2|net|tls|dgram|'
    r'request|isomorphic-fetch|puppeteer|playwright|@anthropic-ai/.*|openai)(/|$)')
JS_PROC_MOD = re.compile(r'^(node:)?(child_process|execa|zx|cross-spawn)(/|$)')
JS_NET_CALL = re.compile(r'\bfetch\s*\(|new\s+WebSocket|XMLHttpRequest|EventSource|Bun\.connect|Deno\.connect|'
                         r'\bnavigator\.sendBeacon')
JS_PROC_CALL = re.compile(r'Bun\.(spawn|spawnSync|\$)|\$`|\brequire\s*\(\s*[\'"](node:)?child_process')
PY_PROC = re.compile(r'\bos\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*)\b|\bpty\.spawn|'
                     r'create_subprocess_\w+|^\s*from\s+subprocess\s+import|\bcommands\.getoutput', re.M)
SH_NET = re.compile(r'(^|[\s;|&(`])(curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|telnet|ftp|aria2c|'
                    r'xh|https?|lynx|w3m|xdg-open|open)(\s|$)', re.M)
# the only programs a resolved module may run and still count as network-free (maintainer ruling 2026-12-04):
# any other program, a non-literal argv, os.system/popen or a JS child process fails the module
SAFE_EXEC = {'notify-send'}
PY_SAFE_SUBPROC_ATTR = {'DEVNULL', 'PIPE', 'STDOUT', 'SubprocessError', 'CalledProcessError',
                        'TimeoutExpired', 'CompletedProcess'}
PY_RUNNERS = {'run', 'call', 'check_call', 'check_output', 'Popen'}
JS_RUNNER = re.compile(r'(?:Bun\.)?\b(spawn|spawnSync|execFile|execFileSync|execSync|exec)\s*\(')
INTERP = {'python', 'python3', 'sys.executable', 'bash', 'sh', 'bun', 'node', 'deno', 'zsh', 'uv', 'pixi'}
# calls that only wrap a value (builtins, test/assertion helpers): a URL inside one is not a request
PY_PURE = {'str', 'int', 'float', 'bool', 'len', 'sorted', 'list', 'tuple', 'set', 'dict', 'frozenset',
           'repr', 'any', 'all', 'print', 'isinstance', 'min', 'max', 'enumerate', 'zip', 'map', 'filter',
           'reversed', 'sum', 'abs', 'round', 'hash', 'type', 'range', 'bytes', 'bytearray', 'format',
           'Path', 'PurePath'} | PY_NON_CALL
JS_PURE = {'URL', 'String', 'Number', 'Boolean', 'Array', 'Object', 'JSON.stringify', 'JSON.parse',
           'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'Set', 'Map',
           'URLSearchParams', 'expect', 'test', 'it', 'describe', 'console.log'} | JS_NON_CALL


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


def _lang(rel, text):
    if rel.endswith('.py') or re.match(r'#!.*\bpython', text):
        return 'py'
    if JS_EXT.search(rel) or re.match(r'#!.*\b(node|bun|deno)\b', text):
        return 'js'
    if rel.endswith(('.sh', '.bash')) or re.match(r'#!.*\b(ba|z|da)?sh\b', text):
        return 'sh'
    return None


def _def_re(name):
    n = re.escape(name)
    return re.compile(
        rf'^\s*(?:async\s+)?def\s+{n}\s*\(|^\s*class\s+{n}\b|\bfunction\s*\*?\s*{n}\s*\(|'
        rf'^\s*(?:(?:public|private|protected|static|async|export|default)\s+)*{n}\s*\([^)\n]*\)\s*(?::[^{{\n]*)?\{{|'
        rf'\b(?:const|let|var)\s+{n}\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)|'
        rf'\bclass\s+{n}\b', re.M)


# --- module resolution ----------------------------------------------------------------------------
def _py_file(dotted, srcs, here=None):
    """Repo file of a Python module name (relative when it starts with dots, from module `here`)."""
    if dotted.startswith('.'):
        if here is None:
            return None
        lead = len(dotted) - len(dotted.lstrip('.'))
        base = os.path.dirname(here)
        for _ in range(lead - 1):
            base = os.path.dirname(base)
        rest = dotted[lead:].replace('.', '/')
        stem = (base + '/' if base else '') + rest if rest else base
        cands = [stem + '.py', (stem + '/' if stem else '') + '__init__.py']
    else:
        p = dotted.replace('.', '/')
        cands = [r + p + suf for r in PY_ROOTS for suf in ('.py', '/__init__.py')]
    return next((c for c in cands if c in srcs), None)


def _py_is_repo_pkg(dotted, srcs):
    """The top-level package of `dotted` is the repo's own (so an unresolved submodule fails closed)."""
    top = dotted.split('.')[0]
    if any(r + top + suf in srcs for r in PY_ROOTS for suf in ('.py', '/__init__.py')):
        return True
    # a namespace package: a repo directory of Python modules with no __init__.py
    return any(f.startswith(r + top + '/') and f.endswith('.py') for r in PY_ROOTS for f in srcs)


def _js_file(spec, srcs, here):
    if not spec.startswith('.'):
        return None
    base = os.path.normpath(os.path.join(os.path.dirname(here), spec))
    stems = [base, re.sub(r'\.(m|c)?js$', '', base)]
    return next((s + t for s in stems for t in JS_TRY if s + t in srcs), None)


PY_IMPORT = re.compile(r'^[ \t]*import[ \t]+([\w., \t]+?)[ \t]*(?:#.*)?$', re.M)
PY_FROM = re.compile(r'^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)', re.M)
JS_IMPORT = re.compile(
    r'\bimport\s+(?:type\s+)?([\w$*{}\s,]+?)\s+from\s+[\'"]([^\'"]+)[\'"]|\bimport\s+[\'"]([^\'"]+)[\'"]|'
    r'\b(?:const|let|var)\s+([\w$]+|\{[^}]*\})\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*[\'"]([^\'"]+)[\'"]\s*\)|'
    r'\b(?:require|import)\s*\(\s*[\'"]([^\'"]+)[\'"]\s*\)')


def _py_imports(text):
    """[(module, [(name, alias)] or None)] — None for `import x` forms (alias carried in name slot)."""
    out = []
    for m in PY_IMPORT.finditer(text):
        for part in m.group(1).split(','):
            bits = part.split()
            if not bits:
                continue
            out.append((bits[0], None, bits[2] if len(bits) == 3 and bits[1] == 'as' else None))
    for m in PY_FROM.finditer(text):
        names = []
        for part in m.group(2).strip('() \t\n').replace('\n', ' ').split(','):
            bits = part.split()
            if bits:
                names.append((bits[0], bits[2] if len(bits) == 3 and bits[1] == 'as' else bits[0]))
        out.append((m.group(1), names, None))
    return out


def _js_imports(text):
    """[(spec, {local: imported})] — imported '*' for a namespace, 'default' for a default import."""
    out = []
    for m in JS_IMPORT.finditer(text):
        clause, spec = (m.group(1), m.group(2)) if m.group(2) else (m.group(4), m.group(5))
        spec = spec or m.group(3) or m.group(6)
        names = {}
        if clause:
            c = clause.strip()
            for g in re.finditer(r'\{([^}]*)\}', c):
                for part in g.group(1).split(','):
                    bits = re.split(r'\s+as\s+|\s*:\s*', part.strip())
                    if bits[0]:
                        names[bits[-1].strip()] = bits[0].strip()
            c = re.sub(r'\{[^}]*\}', '', c)
            ns = re.search(r'\*\s*as\s+([\w$]+)', c)
            if ns:
                names[ns.group(1)] = '*'
                c = c.replace(ns.group(0), '')
            for d in re.findall(r'[\w$]+', c):
                if d != 'type':
                    names[d] = 'default' if m.group(2) else '*'
        out.append((spec, names))
    return out


def _module_deps(rel, text, srcs):
    """(repo files `rel` imports, False when one names a repo module that is not there)."""
    deps, lang = [], _lang(rel, text)
    if lang == 'py':
        for mod, names, _ in _py_imports(text):
            f = _py_file(mod, srcs, rel) if mod else None
            if f or mod.startswith('.') or _py_is_repo_pkg(mod, srcs):
                if f is None and not (mod.startswith('.') and names):
                    return deps, False
                parts = mod.split('.')
                for i in range(1, len(parts)):       # parent packages run first
                    pf = _py_file('.'.join(parts[:i]), srcs, rel) if parts[0] else None
                    if pf:
                        deps.append(pf)
                if f:
                    deps.append(f)
                for name, _ in names or []:
                    sub = _py_file((mod if mod.endswith('.') else mod + '.') + name, srcs, rel)
                    if sub:
                        deps.append(sub)
                    elif f is None:
                        return deps, False
    elif lang == 'js':
        for spec, _ in _js_imports(text):
            if spec.startswith('.'):
                f = _js_file(spec, srcs, rel)
                if f is None:
                    return deps, False
                deps.append(f)
    return deps, True


def _py_subproc_ok(text):
    """Every subprocess the module starts is a literal list naming a program on SAFE_EXEC."""
    if PY_PROC.search(text):
        return False
    for m in re.finditer(r'\bsubprocess\s*\.\s*(\w+)', text):
        attr = m.group(1)
        if attr in PY_SAFE_SUBPROC_ATTR:
            continue
        if attr not in PY_RUNNERS:
            return False
        a = re.match(r'\s*\(\s*\[\s*([\'"])([\w.+-]+)\1', text[m.end():])
        if not a or a.group(2) not in SAFE_EXEC:
            return False
    return True


def _module_clear(rel, text):
    """The module imports no network client and starts no network-capable subprocess."""
    lang = _lang(rel, text)
    if lang == 'py':
        for mod, names, _ in _py_imports(text):
            full = [mod] + [f'{mod}.{n}' for n, _ in names or []]
            if any(PY_NET_MOD.match(x) for x in full):
                return False
        return not SRC_CALL.search(text) and _py_subproc_ok(text)
    if lang == 'js':
        if any(JS_NET_MOD.match(s) or JS_PROC_MOD.match(s) for s, _ in _js_imports(text)):
            return False
        return not (JS_NET_CALL.search(text) or JS_PROC_CALL.search(text) or SRC_CALL.search(text))
    if lang == 'sh':
        return not SH_NET.search(re.sub(r'^\s*#(?!!).*$', '', text, flags=re.M))
    return False


def _closure(start, srcs):
    """(files checked, every module clear): BFS over repo imports from `start`, failing closed on a
    networked or subprocess module, a missing repo import, or a dependency past MAX_HOPS."""
    seen, queue = [], [(r, 0) for r in start]
    while queue:
        rel, d = queue.pop(0)
        if rel in seen:
            continue
        seen.append(rel)
        if len(seen) > MAX_MODULES or not _module_clear(rel, srcs[rel]):
            return sorted(seen), False
        deps, ok = _module_deps(rel, srcs[rel], srcs)
        if not ok:
            return sorted(seen), False
        for dep in deps:
            if dep not in seen:
                if d + 1 > MAX_HOPS:
                    return sorted(seen), False
                queue.append((dep, d + 1))
    return sorted(seen), True


def _find_def(f, name, srcs, depth=0):
    """The repo file defining `name` from module `f`, following one re-export hop, or None."""
    if f is None or f not in srcs:
        return None
    t = srcs[f]
    if _def_re(name).search(t):
        return f
    if depth >= 2:
        return None
    if _lang(f, t) == 'py':
        for mod, names, _ in _py_imports(t):
            for n, alias in names or []:
                if alias == name:
                    sub = _py_file((mod if mod.endswith('.') else mod + '.') + n, srcs, f)
                    if sub:
                        return sub
                    return _find_def(_py_file(mod, srcs, f), n, srcs, depth + 1)
    else:
        for spec, names in _js_imports(t):
            for local, imp in names.items():
                if local == name:
                    return _find_def(_js_file(spec, srcs, f), imp, srcs, depth + 1)
        m = re.search(rf'export\s*\{{[^}}]*\b{re.escape(name)}\b[^}}]*\}}\s*from\s*[\'"]([^\'"]+)', t)
        if m:
            return _find_def(_js_file(m.group(1), srcs, f), name, srcs, depth + 1)
    return None


def _class_has_method(f, cls, meth, srcs):
    t = srcs.get(f)
    if t is None:
        return False
    m = re.search(rf'^([ \t]*)class\s+{re.escape(cls)}\b[^\n]*\n', t, re.M)
    if not m:
        return False
    ind, body = len(m.group(1)), []
    for line in t[m.end():].split('\n'):
        if line.strip() and len(line) - len(line.lstrip()) <= ind and not line.lstrip().startswith(('#', '}')):
            break
        body.append(line)
        if line.strip().startswith('}') and len(line) - len(line.lstrip()) <= ind:
            break
    return bool(re.search(rf'^\s*(?:async\s+)?(?:def\s+)?{re.escape(meth)}\s*\(', '\n'.join(body), re.M))


# --- the test file's own bindings -----------------------------------------------------------------
def _block(text, start):
    """The source block opened by the def/class line at offset `start` (indent or braces)."""
    line_end = text.find('\n', start)
    line_end = len(text) if line_end < 0 else line_end
    head = text[start:line_end]
    ind = len(head) - len(head.lstrip())
    if head.rstrip().endswith(':') or re.match(r'\s*(async\s+)?(def|class)\b', head):
        out = [head]
        for line in text[line_end + 1:].split('\n'):
            if line.strip() and len(line) - len(line.lstrip()) <= ind:
                break
            out.append(line)
        return '\n'.join(out)
    depth, i, seen = 0, start, False
    while i < len(text) and i < start + 20000:
        c = text[i]
        if c == '{':
            depth += 1; seen = True
        elif c == '}':
            depth -= 1
            if seen and depth == 0:
                return text[start:i + 1]
        i += 1
    return text[start:i]


class _Ctx:
    def __init__(self, rel, text, srcs):
        self.rel, self.text, self.srcs = rel, text, srcs
        self.lang = 'py' if PY_EXT.search(rel) else 'js'
        self.bind = {}      # local name -> ('mod', file) | ('sym', file, name) | ('ext', module)
        self.defs = {}      # local function/class name -> its block text
        self.assign = {}    # name -> the expression last assigned to it
        if self.lang == 'py':
            for mod, names, alias in _py_imports(text):
                if names is None:
                    f = _py_file(mod, srcs, rel)
                    if alias:
                        self.bind[alias] = ('mod', f) if f else ('ext', mod)
                    else:
                        top = mod.split('.')[0]
                        self.bind[top] = ('pkg', top) if _py_is_repo_pkg(top, srcs) else ('ext', top)
                    continue
                f = _py_file(mod, srcs, rel) if mod.strip('.') or mod.startswith('.') else None
                for n, a in names:
                    sub = _py_file((mod if mod.endswith('.') else mod + '.') + n, srcs, rel)
                    if sub:
                        self.bind[a] = ('mod', sub)
                    elif f:
                        self.bind[a] = ('sym', f, n)
                    else:
                        self.bind[a] = ('ext', f'{mod}.{n}' if mod else n)
            for m in re.finditer(r'^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+(\w+)', text, re.M):
                self.defs[m.group(1)] = _block(text, m.start())
            for m in re.finditer(r'^[ \t]*(\w+)[ \t]*(?::[^=\n]+)?=(?!=)[ \t]*([^\n]+)', text, re.M):
                self.assign[m.group(1)] = m.group(2)
        else:
            for spec, names in _js_imports(text):
                f = _js_file(spec, srcs, rel)
                for local, imp in names.items():
                    if f is None:
                        self.bind[local] = ('ext', spec)
                    elif imp in ('*', 'default'):
                        self.bind[local] = ('mod', f) if imp == '*' else ('sym', f, 'default')
                    else:
                        self.bind[local] = ('sym', f, imp)
            for m in re.finditer(r'^[ \t]*(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*([\w$]+)|class\s+([\w$]+)|'
                                 r'(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>))',
                                 text, re.M):
                self.defs[m.group(1) or m.group(2) or m.group(3)] = _block(text, m.start())
            for m in re.finditer(r'\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=(?!=)\s*([^\n;]+)', text):
                self.assign[m.group(1)] = m.group(2)
        # names that hold a network client: imported from one, or assigned/defined from one
        self.net = {k for k, b in self.bind.items() if b[0] == 'ext' and (
            PY_NET_MOD.match(b[1]) if self.lang == 'py' else JS_NET_MOD.match(b[1]))}
        for _ in range(3):
            pat = re.compile(r'\b(' + '|'.join(map(re.escape, sorted(self.net))) + r')\b') if self.net else None
            for name, expr in list(self.assign.items()) + list(self.defs.items()):
                if name not in self.net and (SRC_CALL.search(expr) or (pat and pat.search(expr))):
                    self.net.add(name)
            for m in re.finditer(r'\bwith\s+([^\n:]+?)\s+as\s+(\w+)', text):
                if SRC_CALL.search(m.group(1)) or (pat and pat.search(m.group(1))):
                    self.net.add(m.group(2))


def _call_args(text, k):
    """Source of the argument list opened at offset k (bounded)."""
    depth, i = 0, k
    while i < len(text) and i < k + 4000:
        c = text[i]
        if c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
            if depth == 0:
                return text[k + 1:i]
        i += 1
    return text[k + 1:i]


def _split_top(s):
    out, depth, cur = [], 0, ''
    for c in s:
        if c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
        if c == ',' and depth == 0:
            out.append(cur.strip()); cur = ''
        else:
            cur += c
    if cur.strip():
        out.append(cur.strip())
    return out


def _first_word_arg(args):
    """The first plain-word string argument (a CLI subcommand), or None."""
    for a in _split_top(args):
        m = re.fullmatch(r'[\'"`]([^\'"`]*)[\'"`]', a)
        if m and SUBCOMMAND.match(m.group(1)):
            return m.group(1)
    return None


def _repo_path(expr, ctx, seen=()):
    """The repo file an argv expression names: a literal path, or a binding built from literals
    (BIN = REPO / "bin" / "tool", join(ROOT, 'bin', 'tool'))."""
    e = expr.strip()
    for _ in range(3):
        m = re.fullmatch(r'(?:str|os\.fspath|Path|path\.resolve|resolve|String)\s*\((.*)\)', e, re.S)
        if not m:
            break
        e = m.group(1).strip()
    if re.fullmatch(r'[A-Za-z_$][\w$]*', e) and e in ctx.assign and e not in seen:
        return _repo_path(ctx.assign[e], ctx, seen + (e,))
    lits = re.findall(r'[\'"`]([^\'"`$]*)[\'"`]', e)
    if not lits:
        return None
    rel = re.sub(r'/+', '/', '/'.join(l.strip('/') for l in lits if l.strip('/'))).lstrip('./')
    srcs = ctx.srcs
    if rel in srcs:
        return rel
    if '/' in rel:
        return next((r for r in srcs if r.endswith('/' + rel)), None)
    return None


def _argv(runner_args, lang):
    """The argv element expressions of a subprocess call's argument source, or None."""
    a = _split_top(runner_args)
    if not a:
        return None
    first = a[0]
    if first.startswith('['):
        return _split_top(first[1:first.rfind(']')] if ']' in first else first[1:])
    if lang == 'js' and len(a) > 1 and a[1].startswith('['):        # spawn(cmd, [args])
        return [first] + _split_top(a[1][1:a[1].rfind(']')])
    m = re.fullmatch(r'[\'"`]([^\'"`]*)[\'"`]', first)
    if m:                                                            # a shell string: its words
        return ['"%s"' % w for w in m.group(1).split()]
    return [first]


def _script_modules(rel, text, sub, srcs):
    """The script text that runs `sub` (its case arm, when it dispatches on $1) and the repo files that
    text hands off to. None when a hand-off names a repo file that is not there."""
    text = re.sub(r'^\s*#(?!!).*$', '', text, flags=re.M)   # shell comments name files they never run
    arms = list(re.finditer(r'^\s*([^()\n#]+?)\)\s*(.*?);;', text, re.M | re.S))
    body = text
    if arms and sub:
        pick = next((m for m in arms if sub in [a.strip().strip('\'"') for a in m.group(1).split('|')]), None)
        pick = pick or next((m for m in arms if m.group(1).strip() == '*'), None)
        if pick is not None:
            first, last = arms[0].start(), arms[-1].end()
            body = text[:first] + pick.group(0) + text[last:]
    hand = []
    for mod in re.findall(r'-m\s+([\w.]+)', body):
        f = _py_file(mod, srcs)
        if f is None:
            return None
        hand.append(f)
    # keep a leading $var/ or ${var}/ (the repo root the script computed) so it can be stripped
    for ref in re.findall(r'((?:\$\{?\w+\}?/)?[\w./-]+\.(?:py|[cm]?[jt]sx?|sh))\b', body):
        ref = re.sub(r'^\$\{?\w+\}?/', '', ref).lstrip('./')
        hit = next((r for r in srcs if r == ref or ('/' in ref and r.endswith('/' + ref))), None)
        if hit is None:
            return None
        if hit != rel:
            hand.append(hit)
    return body, hand


def _resolve_runner(ctx, args, lang, sub):
    """(files, clear) for a subprocess call: the executable its argv[0] names, resolved."""
    argv = _argv(args, lang)
    if not argv:
        return [], False
    exe = argv[0].strip()
    lit = re.fullmatch(r'[\'"`]([^\'"`]*)[\'"`]', exe)
    name = lit.group(1) if lit else exe
    if os.path.basename(name) in INTERP or name in INTERP:
        rest = argv[1:]
        while rest and re.fullmatch(r'[\'"`]-[A-Za-z]+[\'"`]', rest[0]) and rest[0].strip('\'"`') != '-m':
            rest = rest[1:]
        if rest and rest[0].strip('\'"`') == '-m' and len(rest) > 1:
            f = _py_file(rest[1].strip('\'"`'), ctx.srcs)
        else:
            f = _repo_path(rest[0], ctx) if rest else None
        if f is None:
            return [], False
        return _closure([f], ctx.srcs)
    f = _repo_path(exe, ctx)
    if f is None:
        return [], False                                   # an external program (curl) or unknown
    t = ctx.srcs[f]
    if _lang(f, t) == 'sh':
        sm = _script_modules(f, t, sub, ctx.srcs)
        if sm is None:
            return [f], False
        body, hand = sm
        if SH_NET.search(body):
            return [f], False
        files, ok = _closure(hand, ctx.srcs) if hand else ([], True)
        return sorted({f, *files}), ok
    return _closure([f], ctx.srcs)


def _runners_in(ctx, block, depth=0):
    """[(lang, args)] subprocess calls in a local helper's block, following local classes it builds;
    None when the block starts a process the extractor cannot read."""
    out = []
    if ctx.lang == 'py':
        for m in re.finditer(r'\bsubprocess\s*\.\s*(\w+)\s*\(', block):
            if m.group(1) not in PY_RUNNERS:
                return None
            out.append(('py', _call_args(block, m.end() - 1)))
        if PY_PROC.search(block):
            return None
    else:
        for m in JS_RUNNER.finditer(block):
            out.append(('js', _call_args(block, m.end() - 1)))
        if re.search(r'Bun\.\$|\$`', block):
            return None
    if not out and depth < 2:
        for m in re.finditer(r'\b([A-Z][\w$]*)\s*\(', block):     # a local class the helper returns
            if m.group(1) in ctx.defs and ctx.defs[m.group(1)] is not block:
                r = _runners_in(ctx, ctx.defs[m.group(1)], depth + 1)
                if r is None:
                    return None
                out += r
    return out


def _resolve_one(ctx, name, k, attr_of_expr):
    """(files, clear) for one call in the chain around a URL literal."""
    srcs, parts = ctx.srcs, name.split('.')
    head = parts[0]
    pure = PY_PURE if ctx.lang == 'py' else JS_PURE
    if not attr_of_expr and (name in pure or (len(parts) == 1 and head in pure)):
        return [], True
    if head in ctx.net:
        return [], False
    b = ctx.bind.get(head)
    if b and not attr_of_expr:
        if b[0] == 'ext':
            mod = b[1]
            full = '.'.join([mod] + parts[1:])
            if ctx.lang == 'py' and mod == 'subprocess' and len(parts) == 2 and parts[1] in PY_RUNNERS:
                return _resolve_runner(ctx, _call_args(ctx.text, k), 'py', _first_word_arg(_call_args(ctx.text, k)))
            if ctx.lang == 'py' and PY_PURE_MOD.match(full):
                return [], True
            if ctx.lang == 'js' and JS_PROC_MOD.match(mod):
                return _resolve_runner(ctx, _call_args(ctx.text, k), 'js', _first_word_arg(_call_args(ctx.text, k)))
            return [], False
        if b[0] == 'pkg':                                    # import a.b.c; a.b.c.f(...)
            mod, rest = b[1], parts[1:]
            while rest and _py_file(mod + '.' + rest[0], srcs):
                mod, rest = mod + '.' + rest[0], rest[1:]
            f, sym = _py_file(mod, srcs), (rest[0] if rest else None)
        elif b[0] == 'mod':
            f, sym = b[1], (parts[1] if len(parts) > 1 else None)
        else:
            f, sym = b[1], b[2]
        if sym is None or f is None:
            return [], False
        d = f if sym == 'default' else _find_def(f, sym, srcs)
        if d is None:
            return [], False
        return _closure([d], srcs)
    if head in ctx.defs and not attr_of_expr and len(parts) == 1:
        runners = _runners_in(ctx, ctx.defs[head])
        if not runners:
            return [], False
        sub = _first_word_arg(_call_args(ctx.text, k))
        files, ok = set(), True
        for lang, args in runners:
            fs, o = _resolve_runner(ctx, args, lang, sub)
            files |= set(fs)
            ok = ok and o
        return sorted(files), ok
    if len(parts) > 1 or attr_of_expr:
        # a method on an object the file did not bind: only a method of a class the file imports
        meth = parts[-1]
        hits = sorted({bb[1] for bb in ctx.bind.values() if bb[0] == 'sym' and bb[1]
                       and _class_has_method(bb[1], bb[2], meth, srcs)})
        if hits:
            return _closure(hits, srcs)
    return [], False


def _chain(text, lit):
    """[(callee, open-paren offset, attr_of_expr)] of the calls enclosing literal `lit`, innermost
    first, up to the first block; a call whose callee cannot be named is ('', k, False)."""
    out = []
    for kind, k in reversed(lit[3]):
        if kind == '{b':
            break
        if kind != 'call':
            continue
        m = IDENT_BEFORE.search(text[max(0, k - 200):k])
        name = re.sub(r'\s+', '', m.group(2)) if m else ''
        out.append((name, k, bool(m and m.group(1))))
    return out


def _resolve(ctx, lit):
    """(callee label, resolved files, clear) for a URL literal passed as a call argument: clear only
    when every call around it resolves, through the file's bindings, to network-free code."""
    if ctx is None:
        return None, [], False
    chain = _chain(ctx.text, lit)
    if not chain:
        return None, [], False
    files, ok = set(), True
    net = re.compile(r'\b(' + '|'.join(map(re.escape, sorted(ctx.net))) + r')\b') if ctx.net else None
    for name, k, attr in chain:
        args = _call_args(ctx.text, k)
        if not name or SRC_CALL.search(args) or (net and net.search(args)):
            ok = False                     # an unnamed callee, or a network client handed in beside the URL
            continue
        fs, o = _resolve_one(ctx, name, k, attr)
        files |= set(fs)
        ok = ok and o
    pure = PY_PURE if ctx.lang == 'py' else JS_PURE
    label = ' in '.join(n for n, _, _ in chain if n and n not in pure) or chain[0][0]
    return label, sorted(files), ok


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
        url_vars = {}  # var_name -> (indent, hosts, line) for non-local URL data literals
        root = _root(a) if spans is not None else None
        ctx = _Ctx(rel, text, _sources(root)) if root else None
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
                    url_vars[am.group(1)] = (indent, hosts, n)
                else:
                    url_vars.pop(am.group(1), None)
            # a bare URL string literal not passed as an argument to any call (assignment, array, join)
            # is data, not a call site; if assigned to a var, url_vars still catches a later fetch(var)
            if (spans is not None and inside and not RUNS_LITERAL.search(t)
                    and all(m.group(0).startswith(('http://', 'https://')) for m, _ in matches)
                    and not any(e[2] for _, e in matches)):
                continue
            host_lines = []
            if not inside and not hosts and url_vars:
                hosts, host_lines = _referenced_url_hosts(t, line_start, spans, url_vars)
                local = bool(hosts) and all(LOCAL_HOST.match(h) for h in hosts)
            callees, resolved, no_net = [], [], False
            if (spans is not None and inside and not source and hosts and not local
                    and all(m.group(0).startswith(('http://', 'https://')) and e[2] for m, e in matches)):
                res = [_resolve(ctx, e) for e in dict.fromkeys(e for _, e in matches)]
                callees = sorted({c for c, _, _ in res if c})
                resolved = sorted({f for _, fs, _ in res for f in fs})
                no_net = all(ok for _, _, ok in res)
            mentions_local = bool(re.search(r'localhost|127\.0\.0\.1|\bport\b', t))
            env = bool(re.search(r'process\.env|os\.environ|getenv|\$\{?[A-Z_]+_URL', t))
            calls.append({'file': rel, 'line': n, 'text': clip(t),
                          # a changed URL assignment feeding an unchanged request line is a new request
                          'added_by_change': added is not None and (n in added or any(h in added for h in host_lines)),
                          'request_line_added': added is not None and n in added,
                          'host_assignment_added': added is not None and any(h in added for h in host_lines),
                          'host_assignments': [{'line': h, 'text': clip(lines[h - 1])} for h in host_lines[:4]],
                          'in_scope': added is None or n in added or any(h in added for h in host_lines),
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
