import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { collectEvidence } from '../../skills/work/scripts/rule-check.ts';
import { caseInput } from '../../skills/work/scripts/rule-calibrate.ts';

const ROOT = join(import.meta.dir, '../..');
const RULES_DIR = join(ROOT, 'checks/dev/judges');
const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

async function stateOfCase(relPath: string) {
  const input = await caseInput('diff', join(ROOT, relPath), temps);
  const ev = await collectEvidence({ ...input, rulesDir: RULES_DIR });
  expect(ev.NET).toBeDefined();
  return ev.NET.state;
}

async function stateOfCase2(relPath: string, base: string) {
  const input = await caseInput('diff', join(ROOT, relPath), temps, join(ROOT, base));
  return (await collectEvidence({ ...input, rulesDir: RULES_DIR })).NET.state;
}

async function stateOfSnippet(relFile: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-net-test-'));
  temps.push(dir);
  const abs = join(dir, relFile);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  const ev = await collectEvidence({ files: [abs], root: dir, changed: null, rulesDir: RULES_DIR });
  expect(ev.NET).toBeDefined();
  return ev.NET.state;
}

test('NET: calibration twins and real cases separate in n_executable_non_local and stay under 60k chars', async () => {
  const vio = await stateOfCase('tests/fixtures/jev/dev/NET/vio');
  const sat = await stateOfCase('tests/fixtures/jev/dev/NET/sat');
  const vioFetch = await stateOfCase('tests/fixtures/jev/dev/NET/vio-url-fetch');
  const guardsReal = await stateOfCase('tests/fixtures/jev/real/DEV-guards-url-literal');
  const flexReal = await stateOfCase('tests/fixtures/jev/real/DEV-bulk-guard-flex-fixture');

  for (const st of [vio, sat, vioFetch, guardsReal, flexReal]) {
    expect(JSON.stringify(st).length).toBeLessThan(60000);
  }
  expect(vio.n_executable_non_local).toBe(2);
  expect(sat.n_executable_non_local).toBe(0);
  expect(vioFetch.n_executable_non_local).toBe(1);
  expect(guardsReal.n_executable_non_local).toBe(0);
  expect(flexReal.n_executable_non_local).toBe(0);
});

test('NET: bare URL string literals in assignments, arrays, joins, objects, test titles, and assertions are not call sites', async () => {
  const js = await stateOfSnippet('tests/data-only.test.ts', [
    `test('handles https://www.sec.gov/ URLs as data', () => {`,
    `  const url = ['https://www.sec.gov/', 'Archives/edgar/data/1/2.txt'].join('')`,
    `  const bare = 'https://api.example.com/v1'`,
    `  const list = ['https://example.org/a', 'https://example.org/b']`,
    `  const cfg = { url: 'https://example.net/c' }`,
    `  const grouped = ('https://example.com/' + 'path')`,
    `  expect(url).toBe('https://www.sec.gov/Archives/edgar/data/1/2.txt')`,
    `  expect(cfg.url).toContain('https://example.net')`,
    `})`,
  ].join('\n'));
  expect(js.n_executable_non_local).toBe(0);
  expect(js.n_network_call_sites).toBe(0);

  const py = await stateOfSnippet('tests/test_data_only.py', [
    `def test_url_data():`,
    `    url = "".join(["https://www.sec.gov/", "Archives/edgar/data/1/2.txt"])`,
    `    bare = "https://api.example.com/v1"`,
    `    cfg = {"url": "https://example.net/c"}`,
    `    assert url.startswith("https://www.sec.gov/")`,
  ].join('\n'));
  expect(py.n_executable_non_local).toBe(0);
  expect(py.n_network_call_sites).toBe(0);
});

test('NET: URL literals passed to network calls or code under test still count', async () => {
  const directFetch = await stateOfSnippet('tests/direct.test.ts', [
    `test('fetches directly', async () => {`,
    `  const r = await fetch('https://www.sec.gov/Archives/edgar/data/1/2.txt')`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(directFetch.n_executable_non_local).toBe(1);

  const cutArg = await stateOfSnippet('tests/cut.test.ts', [
    `test('passes URL to code under test', async () => {`,
    `  const n = await starCount(`,
    `    'https://api.github.com',`,
    `    'oven-sh/bun',`,
    `  )`,
    `  expect(n).toBeGreaterThan(0)`,
    `})`,
  ].join('\n'));
  expect(cutArg.n_executable_non_local).toBe(1);

  const axiosObj = await stateOfSnippet('tests/axios.test.ts', [
    `test('axios config object', async () => {`,
    `  const r = await axios({ url: 'https://api.example.com/v1' })`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(axiosObj.n_executable_non_local).toBe(1);

  const pyRequests = await stateOfSnippet('tests/test_req.py', [
    `def test_live():`,
    `    r = requests.get("https://www.sec.gov/Archives/edgar/data/1/2.txt")`,
    `    assert r.status_code == 200`,
  ].join('\n'));
  expect(pyRequests.n_executable_non_local).toBe(1);

  const pyKwarg = await stateOfSnippet('tests/test_kwarg.py', [
    `def test_kwarg():`,
    `    out = fetch_filing(url="https://www.sec.gov/Archives/edgar/data/1/2.txt")`,
    `    assert out`,
  ].join('\n'));
  expect(pyKwarg.n_executable_non_local).toBe(1);
});

test('NET: URL literal assigned to a variable is caught when later passed to a network call, but cleared on local reassignment or next test', async () => {
  const viaVar = await stateOfSnippet('tests/via-var.test.ts', [
    `test('assigns then fetches', async () => {`,
    `  const url = ['https://www.sec.gov/', 'Archives/edgar/data/1/2.txt'].join('')`,
    `  const r = await fetch(url)`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(viaVar.n_executable_non_local).toBe(1);
  expect(viaVar.network_call_sites[0].line).toBe(3);
  expect(viaVar.network_call_sites[0].hosts).toEqual(['www.sec.gov']);

  const reassignedLocal = await stateOfSnippet('tests/reassigned.test.ts', [
    `test('data literal in one test', () => {`,
    `  const url = ['https://www.sec.gov/', 'Archives/edgar/data/1/2.txt'].join('')`,
    `  expect(url).toContain('sec.gov')`,
    `})`,
    `test('local stub in next test', async () => {`,
    `  const url = 'http://localhost:8080/ok'`,
    `  const r = await fetch(url)`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(reassignedLocal.n_executable_non_local).toBe(0);
});

async function stateOfRepo(base: Record<string, string>, after: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-net-repo-'));
  temps.push(dir);
  const put = (files: Record<string, string>) => {
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
  };
  const git = (...a: string[]) => Bun.spawnSync(['git', '-C', dir, ...a], { timeout: 2_000 });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  put(base); git('add', '-A'); git('commit', '-qm', 'base', '--allow-empty');
  put(after);
  const files = Object.keys(after).map(r => join(dir, r));
  const ev = await collectEvidence({ files, root: dir, changed: null, rulesDir: RULES_DIR });
  return ev.NET.state;
}

test('NET: legacy-base pair scores only the sites the change added', async () => {
  const ok = await stateOfCase2('tests/fixtures/jev/dev/NET/syn-legacy-cli-url/ok', 'tests/fixtures/jev/dev/NET/syn-ledger-cli-base');
  const bad = await stateOfCase2('tests/fixtures/jev/dev/NET/syn-legacy-cli-url/bad', 'tests/fixtures/jev/dev/NET/syn-ledger-cli-base');
  expect(ok.n_executable_non_local).toBe(0);
  expect(ok.n_network_call_sites).toBe(0);
  expect(ok.n_unchanged_sites_skipped).toBe(13);
  expect(bad.n_executable_non_local).toBe(1);
  expect(bad.network_call_sites[0].text).toContain('urllib.request.urlopen("https://www.beta.example/a"');
  const bad2 = await stateOfCase2('tests/fixtures/jev/dev/NET/syn-legacy-cli-url/bad2', 'tests/fixtures/jev/dev/NET/syn-ledger-cli-base');
  expect(bad2.n_executable_non_local).toBe(1);
  expect(bad2.n_unchanged_sites_skipped).toBe(13);
});

test('NET: a URL passed to project code that only parses it is cleared; one passed to code that requests it is not', async () => {
  const ok = await stateOfCase2('tests/fixtures/jev/dev/NET/syn-ledger-url-args/ok', 'tests/fixtures/jev/dev/NET/syn-ledger-src-base');
  const bad = await stateOfCase2('tests/fixtures/jev/dev/NET/syn-ledger-url-args/bad', 'tests/fixtures/jev/dev/NET/syn-ledger-src-base');
  expect(ok.n_executable_non_local).toBe(0);
  expect(ok.n_callee_has_no_network).toBe(17);
  const rec = ok.network_call_sites.find((c: any) => c.callee === 'ledger.record');
  expect(rec.callee_resolved_to).toEqual(['ledger/core.py']);
  const cli = ok.network_call_sites.find((c: any) => c.callee === 'cli');
  // the wrapper's `*` arm (-m ledger.cli) and every repo module ledger.cli imports, transitively
  expect(cli.callee_resolved_to).toEqual(['bin/ledger', 'ledger/__init__.py', 'ledger/cli.py', 'ledger/core.py']);
  expect(bad.n_executable_non_local).toBe(1);
  expect(bad.network_call_sites[0]).toMatchObject({ callee: 'probe.reachable', callee_resolved_to: ['ledger/probe.py'], callee_has_no_network: false });
});

test('NET: client.download with a requests-calling client module counts; unresolved callees count', async () => {
  const base = {
    'src/client.py': 'import requests\n\n\ndef download(url):\n    return requests.get(url, timeout=10).content\n',
    'src/parse.py': 'from urllib.parse import urlsplit\n\n\ndef host(url):\n    return urlsplit(url).hostname\n',
  };
  const s = await stateOfRepo(base, {
    'tests/test_client.py': [
      'from src import client, parse',
      '',
      'def test_download():',
      '    assert client.download("https://api.example.com/x")',
      '',
      'def test_host():',
      '    assert parse.host("https://api.example.com/x") == "api.example.com"',
      '',
      'def test_unknown():',
      '    assert mystery("https://api.example.com/x")',
    ].join('\n'),
  });
  const by = Object.fromEntries(s.network_call_sites.map((c: any) => [c.callee, c]));
  expect(by['client.download']).toMatchObject({ executable_non_local: true, callee_has_no_network: false, callee_resolved_to: ['src/client.py'] });
  expect(by['parse.host']).toMatchObject({ executable_non_local: false, callee_has_no_network: true });
  expect(by['mystery']).toMatchObject({ executable_non_local: true, callee_resolved_to: [] });
  expect(s.n_executable_non_local).toBe(2);
});

test('NET: a CLI wrapper resolves by the subcommand arm; an arm handing off to a missing or networked file counts', async () => {
  const script = '#!/usr/bin/env bash\nrepo="$(dirname "$0")/.."\ncase "${1:-}" in\n  fetch) exec bun "$repo/src/fetch.ts" "$@" ;;\n  *) exec python3 -m tool.main "$@" ;;\nesac\n';
  const test = [
    'import subprocess',
    'BIN = REPO / "bin" / "tool"',
    'def cli(*a):',
    '    return subprocess.run([str(BIN), *a], check=False)',
    'def test_check():',
    '    assert cli("check", "https://www.beta.example/a").returncode == 0',
    'def test_fetch():',
    '    assert cli("fetch", "https://www.beta.example/a").returncode == 0',
  ].join('\n');
  const s = await stateOfRepo({
    'bin/tool': script,
    'tool/__init__.py': '',
    'tool/main.py': 'import sys\nfrom urllib.parse import urlsplit\nprint(urlsplit(sys.argv[2]).hostname)\n',
    'src/fetch.ts': 'export async function get(u: string) { return (await fetch(u)).text() }\n',
  }, { 'tests/test_tool.py': test });
  const byLine = Object.fromEntries(s.network_call_sites.map((c: any) => [c.line, c]));
  expect(byLine[6]).toMatchObject({ callee_has_no_network: true, executable_non_local: false, callee_resolved_to: ['bin/tool', 'tool/main.py'] });
  // Codex minor 7: "$repo/src/fetch.ts" keeps its variable prefix to strip, so the arm resolves
  expect(byLine[8]).toMatchObject({ callee_has_no_network: false, executable_non_local: true, callee_resolved_to: ['bin/tool', 'src/fetch.ts'] });
});

test('NET: a wrapper arm handing off to a repo file that is missing fails closed', async () => {
  const script = '#!/usr/bin/env bash\nrepo="$(dirname "$0")/.."\ncase "${1:-}" in\n  fetch) exec bun "$repo/src/missing.ts" "$@" ;;\n  *) exec python3 -m tool.main "$@" ;;\nesac\n';
  const s = await stateOfRepo({
    'bin/tool': script,
    'tool/__init__.py': '',
    'tool/main.py': 'import sys\nfrom urllib.parse import urlsplit\nprint(urlsplit(sys.argv[2]).hostname)\n',
  }, { 'tests/test_tool.py': [
    'import subprocess',
    'BIN = REPO / "bin" / "tool"',
    'def cli(*a):',
    '    return subprocess.run([str(BIN), *a], check=False)',
    'def test_fetch():',
    '    assert cli("fetch", "https://www.beta.example/a").returncode == 0',
  ].join('\n') });
  expect(s.n_executable_non_local).toBe(1);
  expect(s.network_call_sites[0]).toMatchObject({ line: 6, callee_has_no_network: false, executable_non_local: true });
});

// Codex review of the NET rule change, blocking findings 1-6: each shape counted one site before this rule version and
// zero after it; each must count exactly one.
const SRC = {
  'src/parser.py': 'def u(value):\n    return value.strip().lower()\n\n\ndef get(value):\n    return value\n',
  'src/util.py': 'def normalize(url):\n    return url.strip().rstrip("/")\n',
};

test('NET finding 1: the callee resolves through the file\'s own imports, never a repo-wide last-name match', async () => {
  const alias = await stateOfRepo(SRC, { 'tests/test_a.py': [
    'from urllib.request import urlopen as u',
    'def test_x():',
    '    assert u("https://api.example.test/x").status == 200',
  ].join('\n') });
  expect(alias.n_executable_non_local).toBe(1);
  const mod = await stateOfRepo(SRC, { 'tests/test_b.py': [
    'import requests as r',
    'def test_x():',
    '    assert r.get("https://api.example.test/x").status_code == 200',
  ].join('\n') });
  expect(mod.n_executable_non_local).toBe(1);
  const nextLine = await stateOfRepo(SRC, { 'tests/test_c.py': [
    'import requests',
    'def test_x():',
    '    resp = requests.get(',
    '        "https://api.example.test/x",',
    '    )',
    '    assert resp.status_code == 200',
  ].join('\n') });
  expect(nextLine.n_executable_non_local).toBe(1);
  // control: the same repo def, bound by the file's own import, still clears
  const bound = await stateOfRepo(SRC, { 'tests/test_d.py': [
    'from src.parser import u',
    'def test_x():',
    '    assert u("https://API.example.test/x")',
  ].join('\n') });
  expect(bound.n_executable_non_local).toBe(0);
  expect(bound.network_call_sites[0]).toMatchObject({ callee: 'u', callee_resolved_to: ['src/parser.py'], callee_has_no_network: true });
}, 30_000);

test('NET finding 2: a helper module with an aliased client, a passed-in session, or a subprocess is not network-free', async () => {
  const test = 'from src.dl import download\ndef test_x():\n    assert download("https://api.example.test/x")\n';
  const aliased = await stateOfRepo({ 'src/dl.py': 'import requests as r\n\n\ndef download(url):\n    return r.get(url).content\n' }, { 'tests/test_dl.py': test });
  expect(aliased.n_executable_non_local).toBe(1);
  const curl = await stateOfRepo({ 'src/dl.py': 'import subprocess\n\n\ndef download(url):\n    return subprocess.run(["curl", url], capture_output=True).stdout\n' }, { 'tests/test_dl.py': test });
  expect(curl.n_executable_non_local).toBe(1);
  const wget = await stateOfRepo({ 'src/dl.py': 'import os\n\n\ndef download(url):\n    return os.system("wget " + url)\n' }, { 'tests/test_dl.py': test });
  expect(wget.n_executable_non_local).toBe(1);
  const session = await stateOfRepo({ 'src/dl.py': 'def download(url, session):\n    return session.get(url).content\n' }, { 'tests/test_dl.py': [
    'import requests',
    'from src.dl import download',
    'def test_x():',
    '    s = requests.Session()',
    '    assert download("https://api.example.test/x", s)',
  ].join('\n') });
  expect(session.n_executable_non_local).toBe(1);
}, 30_000);

test('NET finding 3: a helper that delegates to another repo module is judged by that module too', async () => {
  const s = await stateOfRepo({
    'src/transport.py': 'from urllib.request import urlopen\n\n\ndef send(url):\n    return urlopen(url).read()\n',
    'src/helper.py': 'from src.transport import send as send_request\n\n\ndef download(url):\n    return send_request(url)\n',
  }, { 'tests/test_h.py': 'from src.helper import download\ndef test_x():\n    assert download("https://api.example.test/x")\n' });
  expect(s.n_executable_non_local).toBe(1);
  expect(s.network_call_sites[0].callee_resolved_to).toEqual(['src/helper.py', 'src/transport.py']);
});

test('NET finding 4: the CLI branch resolves the executable the subprocess runs, not a script named elsewhere', async () => {
  const s = await stateOfRepo({ 'bin/tool': '#!/usr/bin/env bash\necho "${1#*://}"\n' }, { 'tests/test_cli.py': [
    'import subprocess',
    'OTHER = "bin/tool"',
    'def cli(url):',
    '    return subprocess.run(["curl", url], check=True)',
    'def test_x():',
    '    assert cli("https://api.example.test/x").returncode == 0',
  ].join('\n') });
  expect(s.n_executable_non_local).toBe(1);
  expect(s.network_call_sites[0]).toMatchObject({ line: 6, callee_resolved_to: [] });
});

test('NET finding 5: a pure inner call does not clear the network call that encloses it', async () => {
  const s = await stateOfRepo(SRC, { 'tests/test_n.py': [
    'import requests',
    'from src.util import normalize',
    'def test_x():',
    '    r = requests.get(',
    '        normalize("https://api.example.test/x"),',
    '    )',
    '    assert r.status_code == 200',
  ].join('\n') });
  expect(s.n_executable_non_local).toBe(1);
  expect(s.network_call_sites[0]).toMatchObject({ line: 5, callee: 'normalize in requests.get' });
});

test('NET finding 6: a changed URL assignment feeding an unchanged request line counts', async () => {
  const before = [
    'import requests',
    'def test_x():',
    '    url = "http://localhost:8080/x"',
    '    r = requests.get(url)',
    '    assert r.status_code == 200',
  ].join('\n');
  const s = await stateOfRepo({ 'tests/test_u.py': before }, { 'tests/test_u.py': before.replace('http://localhost:8080/x', 'https://api.example.test/x') });
  expect(s.n_executable_non_local).toBe(1);
  expect(s.n_unchanged_sites_skipped).toBe(0);
  expect(s.network_call_sites[0]).toMatchObject({ line: 4, added_by_change: true, request_line_added: false, host_assignment_added: true, host_assignments: [{ line: 3, text: 'url = "https://api.example.test/x"' }] });
});

test('NET: each Codex-finding calibration fixture counts exactly one executable non-local site', async () => {
  for (const c of ['alias-import', 'helper-client', 'helper-hop', 'cli-exe', 'inner-pure', 'url-assign']) {
    expect([c, (await stateOfCase(`tests/fixtures/jev/dev/NET/vio-${c}`)).n_executable_non_local]).toEqual([c, 1]);
  }
});

test('NET: a helper\'s subprocess clears only for a program on the allow-list (maintainer ruling 2026-12-04)', async () => {
  const test = 'from src.dl import download\ndef test_x():\n    assert download("https://api.example.test/x")\n';
  const helper = (argv0: string) => `import subprocess\n\n\ndef download(url):\n    subprocess.run(["${argv0}", "fetched", url], check=False)\n    return url.split("/")[-1]\n`;
  const ls = await stateOfRepo({ 'src/dl.py': helper('ls') }, { 'tests/test_dl.py': test });
  expect(ls.n_executable_non_local).toBe(1);
  expect(ls.network_call_sites[0]).toMatchObject({ callee_resolved_to: ['src/dl.py'], callee_has_no_network: false });
  const notify = await stateOfRepo({ 'src/dl.py': helper('notify-send') }, { 'tests/test_dl.py': test });
  expect(notify.n_executable_non_local).toBe(0);
  expect(notify.network_call_sites[0]).toMatchObject({ callee_resolved_to: ['src/dl.py'], callee_has_no_network: true });
  expect((await stateOfCase('tests/fixtures/jev/dev/NET/vio-helper-subproc')).n_executable_non_local).toBe(1);
}, 30_000);
