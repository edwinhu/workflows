#!/usr/bin/env bun
// The computed stale-test sweep: run every test file ALONE with coverage, record which production
// lines (in-process coverage) and production files (strace, so subprocesses count) it reaches, and
// shortlist the files whose coverage says they may be redundant or stale. Read-only on the repo:
// everything it writes goes under --out.
//
//   bun scripts/test-sweep.ts --repo <dir> --out /tmp/sweep/workflows [--jobs 12] [--only <regex>]
//                             [--strace /path/to/strace | --no-strace] [--timeout 600] [--reanalyze]
//
// Outputs in --out: rows.jsonl (one row per test file), shortlist.jsonl, summary.json, raw/<slug>/.
// --reanalyze recomputes the rows from raw/ without running anything (to change the rule cheaply).
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

const DAY = 86_400_000
export const STALE_DAYS = 90

// ---- pure parts ---------------------------------------------------------------------------------

export function parseLcov(s: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>()
  let cur: string | null = null
  for (const line of s.split('\n')) {
    if (line.startsWith('SF:')) cur = line.slice(3).trim()
    else if (line.startsWith('DA:') && cur) {
      const [n, hits] = line.slice(3).split(',')
      if (Number(hits) > 0) {
        if (!out.has(cur)) out.set(cur, new Set())
        out.get(cur)!.add(Number(n))
      }
    } else if (line.startsWith('end_of_record')) cur = null
  }
  return out
}

const realCache = new Map<string, string | null>()
const real = (p: string): string | null => {
  if (!realCache.has(p)) { try { realCache.set(p, realpathSync(p)) } catch { realCache.set(p, null) } }
  return realCache.get(p)!
}
/**
 * A path a test opened, as repo-relative, or null when it is outside every root. Relative paths are
 * taken from roots[0] (tests run from the repo root); `..` segments are normalised; a path reached
 * through a symlink (a stowed ~/.claude/..., a plugin symlink) counts when its target is in a root.
 */
export function toRepoPath(p: string, roots: string[]): string | null {
  const abs = isAbsolute(p) ? normalize(p) : resolve(roots[0], p)
  const under = (x: string) => {
    for (const r of roots) if (x.startsWith(r + '/')) return x.slice(r.length + 1)
    for (const r of roots) { const rr = real(r); if (rr && x.startsWith(rr + '/')) return x.slice(rr.length + 1) }
    return null
  }
  const direct = under(abs)
  if (direct !== null) return direct
  const r = real(abs)
  return r ? under(r) : null
}

const TEST_FILE = /(\.test\.(ts|tsx|js|mjs|cjs|sh)$)|((^|\/)test_[^/]*\.py$)|(_test\.py$)|((^|\/)conftest\.py$)/
const NON_PROD_SEGMENT = /(^|\/)(tests?|__tests__|fixtures|__fixtures__|testdata|test-helpers)\//
const RUNNER_CONFIG = new Set(['bunfig.toml', 'pytest.ini', 'package.json', 'tsconfig.json', 'pyproject.toml',
  'bun.lock', 'bun.lockb', 'package-lock.json', 'uv.lock', 'pixi.toml', 'pixi.lock', '.gitignore',
  '.gitattributes', '.gitmodules', 'conftest.py', '.python-version', '.tool-versions', '.envrc'])

/** A tracked file that is neither a test, a test helper, a fixture nor runner config. */
export function isProduction(p: string, tracked: Set<string>): boolean {
  if (!tracked.has(p)) return false
  if (TEST_FILE.test(p) || NON_PROD_SEGMENT.test(p)) return false
  return !RUNNER_CONFIG.has(p.split('/').pop()!)
}

export interface TestCoverage { path: string; lines: Map<string, Set<number>>; files: Set<string> }
export interface Metrics {
  linesCovered: number; filesTouched: number; fileOnly: number
  unique: number; uniqueLines: number; uniqueFiles: number
  supersets: string[]; coversNothing: boolean; touched: string[]
}

/**
 * Units: a covered line ("file:n") where in-process coverage saw the file, else the whole file
 * (opened by the test or one of its subprocesses). A line unit is unique when no other test covers
 * that line; a file-only unit is unique when no other test touches that file at all. t' is a
 * superset of t when it covers every line unit of t and touches every file-only unit of t.
 */
export function computeMetrics(tests: TestCoverage[]): Map<string, Metrics> {
  const lineOwners = new Map<string, number>()
  const fileTouch = new Map<string, number>()
  const info = tests.map(t => {
    const lineFiles = new Set([...t.lines].filter(([, s]) => s.size > 0).map(([f]) => f))
    const all = new Set([...t.files, ...lineFiles])
    const units = new Set<string>()
    for (const [f, s] of t.lines) for (const n of s) units.add(`${f}:${n}`)
    const fileOnly = [...all].filter(f => !lineFiles.has(f))
    return { t, all, units, fileOnly }
  })
  for (const i of info) {
    for (const u of i.units) lineOwners.set(u, (lineOwners.get(u) ?? 0) + 1)
    for (const f of i.all) fileTouch.set(f, (fileTouch.get(f) ?? 0) + 1)
  }
  const out = new Map<string, Metrics>()
  for (const i of info) {
    const uniqueLines = [...i.units].filter(u => lineOwners.get(u) === 1).length
    const uniqueFiles = i.fileOnly.filter(f => fileTouch.get(f) === 1).length
    const size = i.units.size + i.fileOnly.length
    const supersets: { p: string; n: number }[] = []
    if (size > 0) {
      for (const j of info) {
        if (j === i || j.units.size < i.units.size || j.all.size < i.fileOnly.length) continue
        let ok = true
        for (const u of i.units) if (!j.units.has(u)) { ok = false; break }
        if (ok) for (const f of i.fileOnly) if (!j.all.has(f)) { ok = false; break }
        if (ok) supersets.push({ p: j.t.path, n: j.units.size + j.all.size })
      }
    }
    supersets.sort((a, b) => a.n - b.n || a.p.localeCompare(b.p))
    out.set(i.t.path, {
      linesCovered: i.units.size, filesTouched: i.all.size, fileOnly: i.fileOnly.length,
      unique: uniqueLines + uniqueFiles, uniqueLines, uniqueFiles,
      supersets: supersets.slice(0, 5).map(s => s.p), coversNothing: i.all.size === 0,
      touched: [...i.all].sort(),
    })
  }
  return out
}

/**
 * THE SHORTLIST RULE. A test file is judged when any of these holds:
 *   covers-nothing  it reaches no production file at all
 *   subsumed        unique==0 at line level: in-process coverage saw its code, no line of it is
 *                   unique, and one other test file covers every line and file it reaches.
 *                   File-only overlap (two tests opening one SKILL.md or spawning one CLI) is not
 *                   enough: on 2026-12-21 it put 161 of 352 files on the list with no signal.
 *   reads-head      it reads a tracked file's content at git HEAD (a tautology on a clean checkout)
 *   stale-code      the code it reaches is untouched for >90 days, yet the test was MODIFIED since
 *                   (a commit after the one that created it). A test added for old code is new
 *                   coverage: on 2026-12-21 all 18 unmodified-since-creation hits were one backfill commit.
 */
export function shortlistReasons(r: { unique: number; linesCovered: number; supersets: string[];
  coversNothing: boolean; readsHead: string[];
  testLast: string | null; testFirst?: string | null; codeLast: string | null }, now: number): string[] {
  const out: string[] = []
  if (r.coversNothing) out.push('covers-nothing')
  else if (r.unique === 0 && r.linesCovered > 0 && r.supersets.length > 0) out.push('subsumed')
  if (r.readsHead.length > 0) out.push('reads-head')
  if (r.codeLast && r.testLast) {
    const code = Date.parse(r.codeLast), tst = Date.parse(r.testLast)
    const modified = !r.testFirst || Date.parse(r.testFirst) < tst
    if (now - code > STALE_DAYS * DAY && tst > code && modified) out.push('stale-code')
  }
  return out
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#)/
/**
 * Lines that read a tracked file's content at git HEAD: `HEAD:<tracked path>` (git show, cat-file),
 * `HEAD:${...}` / f"HEAD:{...}" (an interpolated repo path), or the retired headFiles()/atHead()
 * helpers. A fixture repo's own paths are not tracked here, so they do not match; comments do not count.
 */
export function headContentReads(src: string, tracked: Set<string>): string[] {
  const hits: string[] = []
  for (const line of src.split('\n')) {
    if (COMMENT_LINE.test(line)) continue
    let hit = /\bHEAD:(\$\{|\{)/.test(line) || /\b(headFiles|atHead)\(/.test(line)
    for (const m of line.matchAll(/\bHEAD:([A-Za-z0-9_.\/-]+)/g)) if (tracked.has(m[1])) hit = true
    if (hit) hits.push(line.trim().slice(0, 200))
  }
  return hits
}

// ---- runner -------------------------------------------------------------------------------------

type Kind = 'bun' | 'pytest' | 'sh'
interface Args { repo: string; out: string; jobs: number; only: RegExp | null; strace: string | null;
  timeout: number; reanalyze: boolean }

const USAGE = 'usage: bun scripts/test-sweep.ts --repo <dir> [--out <dir>] [--jobs N] [--only <regex>] ' +
  '[--strace <path> | --no-strace] [--timeout <s>] [--reanalyze]'

function parseArgs(argv: string[]): Args {
  if (!argv.includes('--repo')) { console.error(`test-sweep: --repo is required\n${USAGE}`); process.exit(2) }
  const a: Args = { repo: '', out: '', jobs: 12, only: null, strace: null, timeout: 600, reanalyze: false }
  let noStrace = false
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i]
    if (k === '--repo') a.repo = v()
    else if (k === '--out') a.out = v()
    else if (k === '--jobs') a.jobs = Number(v())
    else if (k === '--only') a.only = new RegExp(v())
    else if (k === '--strace') a.strace = v()
    else if (k === '--no-strace') noStrace = true
    else if (k === '--timeout') a.timeout = Number(v())
    else if (k === '--reanalyze') a.reanalyze = true
    else { console.error(`test-sweep: unknown argument ${k}`); process.exit(2) }
  }
  a.repo = resolve(a.repo)
  if (!a.out) a.out = join(process.env.TMPDIR || '/tmp', `test-sweep-${new Date().toISOString().slice(0, 10)}`,
    a.repo.split('/').pop()!)
  a.out = resolve(a.out)
  if (noStrace) a.strace = null
  else if (!a.strace) a.strace = process.env.STRACE || which('strace')
  return a
}

function which(cmd: string): string | null {
  for (const d of (process.env.PATH || '').split(':')) if (d && existsSync(join(d, cmd))) return join(d, cmd)
  return null
}

const git = (repo: string, ...a: string[]) =>
  execFileSync('git', a, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })

function globToRe(g: string): RegExp {
  const s = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*').replace(/\u0000/g, '(.*/)?')
  return new RegExp(`^${s}$`)
}

function discover(repo: string, tracked: string[]): { path: string; kind: Kind }[] {
  const out: { path: string; kind: Kind }[] = []
  const bunfig = join(repo, 'bunfig.toml')
  const ignores = existsSync(bunfig)
    ? [...(readFileSync(bunfig, 'utf8').match(/pathIgnorePatterns\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? '')
        .matchAll(/"([^"]+)"/g)].map(m => globToRe(m[1]))
    : []
  for (const p of tracked)
    if (/\.test\.(ts|tsx|js|mjs)$/.test(p) && !ignores.some(r => r.test(p)) && existsSync(join(repo, p)))
      out.push({ path: p, kind: 'bun' })
  // pytest: the files the repo's own suite collects when it declares one (tests/ + pytest-extra.txt,
  // minus pytest.ini --ignore), else every tracked test_*.py / *_test.py.
  const extra = join(repo, 'tests', 'pytest-extra.txt')
  const ini = join(repo, 'pytest.ini')
  const pyIgnore = new Set(existsSync(ini)
    ? [...readFileSync(ini, 'utf8').matchAll(/--ignore=(\S+)/g)].map(m => m[1]) : [])
  const isPy = (p: string) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(p)
  let py: string[]
  if (existsSync(extra)) {
    const ex = readFileSync(extra, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    py = tracked.filter(p => p.startsWith('tests/') && isPy(p))
    for (const e of ex) py.push(...tracked.filter(p => (p === e || p.startsWith(e.replace(/\/?$/, '/'))) && isPy(p)))
  } else py = tracked.filter(isPy)
  for (const p of new Set(py)) if (!pyIgnore.has(p) && existsSync(join(repo, p))) out.push({ path: p, kind: 'pytest' })
  for (const p of tracked) if (p.endsWith('.test.sh') && existsSync(join(repo, p))) out.push({ path: p, kind: 'sh' })
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

const slug = (p: string) => p.replace(/[^A-Za-z0-9_.-]/g, '_')

function childEnv(repo: string, dir: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/^(FARM|GRIND)_/.test(k) && !['WORK_RUN_ID', 'WORK_RUN_BASELINE'].includes(k)) env[k] = v
  // Short, because a browser's singleton socket under TMPDIR is capped near 107 bytes.
  const tmp = mkdtempSync('/tmp/tsw-')
  Object.assign(env, {
    TMPDIR: tmp, FARM_OUTCOMES: join(dir, 'farm-outcomes.jsonl'), OPENROUTER_CREDITS_URL: 'off',
    JEV_CALL_LOG: 'off', JEV_CACHE: 'off', NODE_DISABLE_COMPILE_CACHE: '1', ORT_DISABLE_TELEMETRY: '1',
    PYTHONDONTWRITEBYTECODE: '1', PYTEST_XDIST_AUTO_NUM_WORKERS: '1', WORKFLOWS_SUITE: '1',
    // Per file: the default ./.coverage is one file in the repo that concurrent runs would share.
    COVERAGE_FILE: join(dir, '.coverage'),
  })
  const legCounts = join(repo, 'skills', 'work', 'scripts', 'leg_counts.py')
  if (existsSync(legCounts)) env.LEG_COUNTS_PY = legCounts
  return env
}

function command(repo: string, t: { path: string; kind: Kind }, dir: string): string[] {
  if (t.kind === 'bun')
    return ['bun', 'test', '--coverage', '--coverage-reporter=lcov', `--coverage-dir=${join(dir, 'cov')}`, `./${t.path}`]
  if (t.kind === 'sh') return ['bash', t.path]
  const deps = join(repo, 'tests', 'pytest-deps.txt')
  const withs = existsSync(deps)
    ? readFileSync(deps, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).flatMap(d => ['--with', d])
    : []
  return ['uv', 'run', '--quiet', '--with', 'pytest', '--with', 'pytest-xdist', '--with', 'pytest-cov', ...withs,
    'python3', '-m', 'pytest', t.path, '-q', '-p', 'no:cacheprovider', '-n0', '--cov=.',
    `--cov-report=json:${join(dir, 'cov.json')}`, `--basetemp=${join(dir, 'pytest-tmp')}`]
}

async function runOne(a: Args, t: { path: string; kind: Kind }): Promise<void> {
  const dir = join(a.out, 'raw', slug(t.path)); mkdirSync(dir, { recursive: true })
  let cmd = command(a.repo, t, dir)
  if (a.strace) cmd = [a.strace, '-f', '-qq', '--seccomp-bpf', '-e', 'trace=openat,execve', '-e', 'status=successful',
    '-o', join(dir, 'strace.txt'), ...cmd]
  const start = Date.now()
  const env = childEnv(a.repo, dir)
  const code: number = await new Promise(res => {
    const p = spawn(cmd[0], cmd.slice(1), { cwd: a.repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const log: Buffer[] = []
    p.stdout.on('data', d => log.push(d)); p.stderr.on('data', d => log.push(d))
    const timer = setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL') } catch {} }, a.timeout * 1000)
    p.on('close', (c, sig) => { clearTimeout(timer); writeFileSync(join(dir, 'out.log'), Buffer.concat(log)); res(sig ? 124 : (c ?? 1)) })
  })
  const runtime = Date.now() - start
  rmSync(env.TMPDIR, { recursive: true, force: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ path: t.path, kind: t.kind, exit_code: code, runtime_ms: runtime }))
}

function readCoverage(a: Args, path: string, tracked: Set<string>, roots: string[]): TestCoverage {
  const dir = join(a.out, 'raw', slug(path))
  const rel = (p: string): string | null => toRepoPath(p, roots)
  const lines = new Map<string, Set<number>>()
  const add = (f: string | null, ns: Iterable<number>) => {
    if (!f || !isProduction(f, tracked)) return
    if (!lines.has(f)) lines.set(f, new Set())
    for (const n of ns) lines.get(f)!.add(n)
  }
  const lcov = join(dir, 'cov', 'lcov.info')
  if (existsSync(lcov)) for (const [f, s] of parseLcov(readFileSync(lcov, 'utf8'))) add(rel(f), s)
  const cj = join(dir, 'cov.json')
  if (existsSync(cj)) {
    const j = JSON.parse(readFileSync(cj, 'utf8'))
    for (const [f, v] of Object.entries<any>(j.files ?? {})) add(rel(f), (v.executed_lines ?? []) as number[])
  }
  const files = new Set<string>()
  const st = join(dir, 'strace.txt')
  if (existsSync(st))
    for (const m of readFileSync(st, 'utf8').matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      const r = rel(m[1])
      if (r && isProduction(r, tracked)) files.add(r)
    }
  return { path, lines, files }
}

/** Per path: the newest and the oldest commit date touching it (log is newest first). */
function commitDates(repo: string): { last: Map<string, string>; first: Map<string, string> } {
  const last = new Map<string, string>(), first = new Map<string, string>()
  let date = ''
  for (const l of git(repo, 'log', '--format=%x00%cI', '--name-only', 'HEAD').split('\n')) {
    if (l.startsWith('\u0000')) date = l.slice(1)
    else if (l) { if (!last.has(l)) last.set(l, date); first.set(l, date) }
  }
  return { last, first }
}

function missingFixtures(repo: string, path: string, src: string, trackedSet: Set<string>): string[] {
  const out = new Set<string>()
  for (const m of src.matchAll(/['"`]([^'"`\s$]*fixtures\/[^'"`\s$]+)['"`]/g)) {
    const p = m[1].replace(/^\.\//, '')
    if (existsSync(join(repo, p)) || existsSync(join(repo, dirname(path), p)) || existsSync(join(repo, dirname(path), '..', p))) continue
    // "No code produces it": no production file names its basename (a writer would).
    const base = p.split('/').filter(Boolean).pop()!
    let hits: string[] = []
    try { hits = git(repo, 'grep', '-l', '-F', base).split('\n').filter(Boolean) } catch {}
    if (!hits.some(f => f !== path && isProduction(f, trackedSet))) out.add(p)
  }
  return [...out]
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2))
  mkdirSync(join(a.out, 'raw'), { recursive: true })
  const trackedList = git(a.repo, 'ls-files').split('\n').filter(Boolean)
  const tracked = new Set(trackedList)
  let tests = discover(a.repo, trackedList)
  if (a.only) tests = tests.filter(t => a.only!.test(t.path))
  const statusBefore = git(a.repo, 'status', '--porcelain', '--untracked-files=all')

  if (!a.reanalyze) {
    if (!a.strace) console.error('test-sweep: no strace (pass --strace or put it on PATH): subprocess file touches are not recorded')
    let next = 0, done = 0
    const worker = async () => {
      while (next < tests.length) {
        const t = tests[next++]
        await runOne(a, t)
        if (++done % 20 === 0 || done === tests.length) console.error(`test-sweep: ${done}/${tests.length}`)
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, a.jobs) }, worker))
  }

  // Paths a test may reach the repo by: the worktree itself first, then the main checkout (a skill
  // symlink such as ~/.claude/skills/<plugin> resolves there).
  const roots = [a.repo]
  try {
    const common = resolve(a.repo, git(a.repo, 'rev-parse', '--git-common-dir').trim())
    const main = dirname(common)
    if (main !== a.repo) roots.push(main)
  } catch {}
  const metas = tests.map(t => {
    const f = join(a.out, 'raw', slug(t.path), 'meta.json')
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { path: t.path, kind: t.kind, exit_code: null, runtime_ms: null }
  })
  const covs = tests.map(t => readCoverage(a, t.path, tracked, roots))
  const metrics = computeMetrics(covs)
  const { last: dates, first: firstDates } = commitDates(a.repo)
  const now = Date.now()
  const rows = tests.map((t, i) => {
    const m = metrics.get(t.path)!
    const src = readFileSync(join(a.repo, t.path), 'utf8')
    let codeLast: string | null = null, codeLastFile: string | null = null
    for (const f of m.touched) {
      const d = dates.get(f)
      if (d && (!codeLast || Date.parse(d) > Date.parse(codeLast))) { codeLast = d; codeLastFile = f }
    }
    const readsHead = headContentReads(src, tracked)
    const testLast = dates.get(t.path) ?? null
    const testFirst = firstDates.get(t.path) ?? null
    return {
      path: t.path, kind: t.kind, exit_code: metas[i].exit_code, runtime_ms: metas[i].runtime_ms,
      lines_covered: m.linesCovered, files_touched: m.filesTouched, file_only_files: m.fileOnly,
      unique: m.unique, unique_lines: m.uniqueLines, unique_files: m.uniqueFiles, supersets: m.supersets,
      test_first_commit: testFirst, test_last_commit: testLast, code_last_commit: codeLast, code_last_file: codeLastFile,
      reads_head: readsHead, missing_fixtures: missingFixtures(a.repo, t.path, src, tracked),
      shortlist: shortlistReasons({ unique: m.unique, linesCovered: m.linesCovered, supersets: m.supersets, coversNothing: m.coversNothing, readsHead, testLast, testFirst, codeLast }, now),
      touched: m.touched,
    }
  })
  writeFileSync(join(a.out, 'rows.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  const short = rows.filter(r => r.shortlist.length > 0)
  writeFileSync(join(a.out, 'shortlist.jsonl'), short.map(r => JSON.stringify(r)).join('\n') + (short.length ? '\n' : ''))
  const statusAfter = git(a.repo, 'status', '--porcelain', '--untracked-files=all')
  const byReason: Record<string, number> = {}
  for (const r of short) for (const x of r.shortlist) byReason[x] = (byReason[x] ?? 0) + 1
  const summary = {
    repo: a.repo, head: git(a.repo, 'rev-parse', 'HEAD').trim(), at: new Date().toISOString(),
    strace: a.strace, tests: rows.length, failing: rows.filter(r => r.exit_code !== 0).map(r => r.path),
    shortlisted: short.length, by_reason: byReason, tree_changed_by_run: statusBefore !== statusAfter,
  }
  writeFileSync(join(a.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  console.log(JSON.stringify(summary))
}

if (import.meta.main) await main()
