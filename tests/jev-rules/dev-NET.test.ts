import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { collectEvidence } from '../../skills/work/scripts/rule-check.ts';
import { caseInput } from '../../skills/work/scripts/rule-calibrate.ts';

const ROOT = join(import.meta.dir, '../..');
const RULES_DIR = join(ROOT, 'checks/dev/rules');
const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function stateOfCase(relPath: string) {
  const input = caseInput('diff', join(ROOT, relPath), temps);
  const ev = collectEvidence({ ...input, rulesDir: RULES_DIR });
  expect(ev.NET).toBeDefined();
  return ev.NET.state;
}

function stateOfSnippet(relFile: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-net-test-'));
  temps.push(dir);
  const abs = join(dir, relFile);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  const ev = collectEvidence({ files: [abs], root: dir, changed: null, rulesDir: RULES_DIR });
  expect(ev.NET).toBeDefined();
  return ev.NET.state;
}

test('NET: calibration twins and real cases separate in n_executable_non_local and stay under 60k chars', () => {
  const vio = stateOfCase('tests/fixtures/jev/dev/NET/vio');
  const sat = stateOfCase('tests/fixtures/jev/dev/NET/sat');
  const vioFetch = stateOfCase('tests/fixtures/jev/dev/NET/vio-url-fetch');
  const guardsReal = stateOfCase('tests/fixtures/jev/real/DEV-guards-url-literal');
  const flexReal = stateOfCase('tests/fixtures/jev/real/DEV-bulk-guard-flex-fixture');

  for (const st of [vio, sat, vioFetch, guardsReal, flexReal]) {
    expect(JSON.stringify(st).length).toBeLessThan(60000);
  }
  expect(vio.n_executable_non_local).toBe(2);
  expect(sat.n_executable_non_local).toBe(0);
  expect(vioFetch.n_executable_non_local).toBe(1);
  expect(guardsReal.n_executable_non_local).toBe(0);
  expect(flexReal.n_executable_non_local).toBe(0);
});

test('NET: bare URL string literals in assignments, arrays, joins, objects, test titles, and assertions are not call sites', () => {
  const js = stateOfSnippet('tests/data-only.test.ts', [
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

  const py = stateOfSnippet('tests/test_data_only.py', [
    `def test_url_data():`,
    `    url = "".join(["https://www.sec.gov/", "Archives/edgar/data/1/2.txt"])`,
    `    bare = "https://api.example.com/v1"`,
    `    cfg = {"url": "https://example.net/c"}`,
    `    assert url.startswith("https://www.sec.gov/")`,
  ].join('\n'));
  expect(py.n_executable_non_local).toBe(0);
  expect(py.n_network_call_sites).toBe(0);
});

test('NET: URL literals passed to network calls or code under test still count', () => {
  const directFetch = stateOfSnippet('tests/direct.test.ts', [
    `test('fetches directly', async () => {`,
    `  const r = await fetch('https://www.sec.gov/Archives/edgar/data/1/2.txt')`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(directFetch.n_executable_non_local).toBe(1);

  const cutArg = stateOfSnippet('tests/cut.test.ts', [
    `test('passes URL to code under test', async () => {`,
    `  const n = await starCount(`,
    `    'https://api.github.com',`,
    `    'oven-sh/bun',`,
    `  )`,
    `  expect(n).toBeGreaterThan(0)`,
    `})`,
  ].join('\n'));
  expect(cutArg.n_executable_non_local).toBe(1);

  const axiosObj = stateOfSnippet('tests/axios.test.ts', [
    `test('axios config object', async () => {`,
    `  const r = await axios({ url: 'https://api.example.com/v1' })`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(axiosObj.n_executable_non_local).toBe(1);

  const pyRequests = stateOfSnippet('tests/test_req.py', [
    `def test_live():`,
    `    r = requests.get("https://www.sec.gov/Archives/edgar/data/1/2.txt")`,
    `    assert r.status_code == 200`,
  ].join('\n'));
  expect(pyRequests.n_executable_non_local).toBe(1);

  const pyKwarg = stateOfSnippet('tests/test_kwarg.py', [
    `def test_kwarg():`,
    `    out = fetch_filing(url="https://www.sec.gov/Archives/edgar/data/1/2.txt")`,
    `    assert out`,
  ].join('\n'));
  expect(pyKwarg.n_executable_non_local).toBe(1);
});

test('NET: URL literal assigned to a variable is caught when later passed to a network call, but cleared on local reassignment or next test', () => {
  const viaVar = stateOfSnippet('tests/via-var.test.ts', [
    `test('assigns then fetches', async () => {`,
    `  const url = ['https://www.sec.gov/', 'Archives/edgar/data/1/2.txt'].join('')`,
    `  const r = await fetch(url)`,
    `  expect(r.status).toBe(200)`,
    `})`,
  ].join('\n'));
  expect(viaVar.n_executable_non_local).toBe(1);
  expect(viaVar.network_call_sites[0].line).toBe(3);
  expect(viaVar.network_call_sites[0].hosts).toEqual(['www.sec.gov']);

  const reassignedLocal = stateOfSnippet('tests/reassigned.test.ts', [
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
