// scripts/test-sweep.ts: the computed stale-test sweep. The pure parts (coverage parsing, the
// production-file filter, unique/superset metrics, the shortlist rule, the HEAD-content detector)
// are pinned here, and one end-to-end run over a fixture repo proves the runner wires them together.
import { describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { useTmp } from './helpers/tmp.ts'
import {
  computeMetrics, headContentReads, isProduction, parseLcov, shortlistReasons, toRepoPath,
} from '../scripts/test-sweep.ts'

const mkTmp = useTmp()
const SCRIPT = resolve(import.meta.dir, '..', 'scripts', 'test-sweep.ts')
const DAY = 86_400_000

describe('parseLcov', () => {
  test('keeps only lines with a hit count above zero, per source file', () => {
    const lcov = 'SF:src/a.ts\nDA:1,3\nDA:2,0\nDA:5,1\nend_of_record\nSF:src/b.ts\nDA:7,0\nend_of_record\n'
    const m = parseLcov(lcov)
    expect([...m.get('src/a.ts')!].sort((x, y) => x - y)).toEqual([1, 5])
    expect(m.has('src/b.ts')).toBe(false)
  })
})

describe('toRepoPath', () => {
  test('normalises .. segments, resolves relative paths, and follows symlinks into the repo', () => {
    const repo = mkTmp('test-sweep-paths-')
    mkdirSync(join(repo, 'hooks', 'tests'), { recursive: true })
    writeFileSync(join(repo, 'hooks', 'g.sh'), 'x')
    const outside = mkTmp('test-sweep-link-')
    symlinkSync(join(repo, 'hooks'), join(outside, 'hooks'))
    expect(toRepoPath(`${repo}/hooks/tests/../g.sh`, [repo])).toBe('hooks/g.sh')
    expect(toRepoPath('hooks/tests/../g.sh', [repo])).toBe('hooks/g.sh')
    expect(toRepoPath(`${outside}/hooks/g.sh`, [repo])).toBe('hooks/g.sh')
    expect(toRepoPath('/usr/lib/libc.so', [repo])).toBe(null)
  })
})

describe('isProduction', () => {
  const tracked = new Set(['hooks/x.ts', 'tests/helpers/tmp.ts', 'skills/a/tests/f.py', 'skills/a/fixtures/in.txt',
    'skills/a/SKILL.md', 'bunfig.toml', 'hooks/x.test.ts', 'skills/a/scripts/a_test.py', 'conftest.py'])
  test('a tracked source or doc file outside tests and fixtures is production', () => {
    expect(isProduction('hooks/x.ts', tracked)).toBe(true)
    expect(isProduction('skills/a/SKILL.md', tracked)).toBe(true)
  })
  test('tests, helpers, fixtures, test files, runner config and untracked paths are not', () => {
    for (const p of ['tests/helpers/tmp.ts', 'skills/a/tests/f.py', 'skills/a/fixtures/in.txt', 'bunfig.toml',
      'hooks/x.test.ts', 'skills/a/scripts/a_test.py', 'conftest.py', 'hooks/untracked.ts'])
      expect(isProduction(p, tracked)).toBe(false)
  })
})

describe('computeMetrics', () => {
  const lines = (o: Record<string, number[]>) => new Map(Object.entries(o).map(([k, v]) => [k, new Set(v)]))
  test('unique counts line units no other test covers, and file-only units no other test touches', () => {
    const m = computeMetrics([
      { path: 'a.test.ts', lines: lines({ 'x.ts': [1, 2, 3] }), files: new Set(['x.ts']) },
      { path: 'b.test.ts', lines: lines({ 'x.ts': [1, 2] }), files: new Set(['x.ts']) },
      { path: 'c.test.ts', lines: lines({}), files: new Set(['cli.ts', 'x.ts']) },
      { path: 'd.test.ts', lines: lines({}), files: new Set(['cli.ts']) },
      { path: 'e.test.ts', lines: lines({}), files: new Set() },
    ])
    expect(m.get('a.test.ts')!.unique).toBe(1)
    expect(m.get('b.test.ts')!.unique).toBe(0)
    expect(m.get('b.test.ts')!.supersets).toEqual(['a.test.ts'])
    // c's x.ts is file-only for c, and a and b touch x.ts; cli.ts is shared with d.
    expect(m.get('c.test.ts')!.unique).toBe(0)
    expect(m.get('d.test.ts')!.supersets).toEqual(['c.test.ts'])
    expect(m.get('a.test.ts')!.supersets).toEqual([])
    expect(m.get('e.test.ts')!.coversNothing).toBe(true)
    expect(m.get('e.test.ts')!.supersets).toEqual([])
    expect(m.get('a.test.ts')!.linesCovered).toBe(3)
  })
})

describe('shortlistReasons', () => {
  const now = Date.parse('2026-12-21T00:00:00Z')
  const base = { unique: 4, linesCovered: 10, supersets: [] as string[], coversNothing: false, readsHead: [] as string[],
    testLast: '2026-12-01T00:00:00Z', codeLast: '2026-12-10T00:00:00Z' }
  test('a test with unique coverage, fresh code and no HEAD reads is not shortlisted', () => {
    expect(shortlistReasons(base, now)).toEqual([])
  })
  test('each decidable rule fires on its own', () => {
    // unique==0 shortlists only with line-level evidence and a test that covers all of it.
    expect(shortlistReasons({ ...base, unique: 0, supersets: ['b.test.ts'] }, now)).toEqual(['subsumed'])
    expect(shortlistReasons({ ...base, unique: 0, supersets: [] }, now)).toEqual([])
    // File-only overlap (two tests opening the same doc or CLI) is too coarse to shortlist on.
    expect(shortlistReasons({ ...base, unique: 0, linesCovered: 0, supersets: ['b.test.ts'] }, now)).toEqual([])
    expect(shortlistReasons({ ...base, readsHead: ['show HEAD:x'] }, now)).toEqual(['reads-head'])
    expect(shortlistReasons({ ...base, unique: 0, coversNothing: true }, now)).toEqual(['covers-nothing'])
    const old = new Date(now - 120 * DAY).toISOString()
    expect(shortlistReasons({ ...base, codeLast: old, testLast: new Date(now - 10 * DAY).toISOString(),
      testFirst: new Date(now - 300 * DAY).toISOString() }, now)).toEqual(['stale-code'])
    // A test ADDED after old code (created and never modified since) is new coverage, not drift.
    expect(shortlistReasons({ ...base, codeLast: old, testLast: new Date(now - 10 * DAY).toISOString(),
      testFirst: new Date(now - 10 * DAY).toISOString() }, now)).toEqual([])
    // Code untouched >90 days but the test was not changed since: not stale.
    expect(shortlistReasons({ ...base, codeLast: old, testLast: new Date(now - 200 * DAY).toISOString() }, now)).toEqual([])
  })
})

describe('headContentReads', () => {
  const tracked = new Set(['skills/work/SKILL.md', 'skills/farm-out/scripts/farm.sh'])
  test('flags git show / cat-file of HEAD:<tracked path> and HEAD:${...} interpolation', () => {
    expect(headContentReads(`execFileSync('git', ['show', 'HEAD:skills/work/SKILL.md'])`, tracked)).toHaveLength(1)
    expect(headContentReads('git cat-file -p HEAD:skills/farm-out/scripts/farm.sh', tracked)).toHaveLength(1)
    expect(headContentReads("spawnSync('git', ['show', `HEAD:${p}`])", tracked)).toHaveLength(1)
    expect(headContentReads('subprocess.run(["git", "show", f"HEAD:{path}"])', tracked)).toHaveLength(1)
  })
  test('a fixture repo path, a fixed commit and a comment are not flagged', () => {
    expect(headContentReads(`execFileSync('git', ['show', 'HEAD:b.txt'])`, tracked)).toEqual([])
    expect(headContentReads(`git show ecd3474b7:skills/work/SKILL.md`, tracked)).toEqual([])
    expect(headContentReads(` * computed against \`git show HEAD:skills/work/SKILL.md\``, tracked)).toEqual([])
    expect(headContentReads(`// git show HEAD:skills/work/SKILL.md`, tracked)).toEqual([])
    expect(headContentReads(`# git show HEAD:skills/work/SKILL.md`, tracked)).toEqual([])
  })
})

describe('end to end', () => {
  test('runs each test file alone and writes rows with unique, supersets and the shortlist', () => {
    const repo = mkTmp('test-sweep-repo-')
    const out = mkTmp('test-sweep-out-')
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src', 'lib.ts'),
      'export function a(x: number) {\n  return x + 1\n}\nexport function b(x: number) {\n  return x * 2\n}\n')
    writeFileSync(join(repo, 'src', 'wide.test.ts'),
      "import { test, expect } from 'bun:test'\nimport { a, b } from './lib.ts'\ntest('w', () => { expect(a(1)).toBe(2); expect(b(2)).toBe(4) })\n")
    writeFileSync(join(repo, 'src', 'narrow.test.ts'),
      "import { test, expect } from 'bun:test'\nimport { a } from './lib.ts'\ntest('n', () => { expect(a(1)).toBe(2) })\n")
    writeFileSync(join(repo, 'src', 'head.test.ts'),
      "import { test, expect } from 'bun:test'\nimport { execFileSync } from 'node:child_process'\n" +
      "test('h', () => { expect(execFileSync('git', ['show', 'HEAD:src/lib.ts'], { encoding: 'utf8' })).toContain('a') })\n")
    // Two python tests over two different modules, run concurrently: each must see only its own.
    writeFileSync(join(repo, 'src', 'pa.py'), 'def pa(x):\n    return x + 1\n')
    writeFileSync(join(repo, 'src', 'pb.py'), 'def pb(x):\n    return x * 2\n')
    writeFileSync(join(repo, 'src', 'pa_test.py'), 'import sys, os\nsys.path.insert(0, os.path.dirname(__file__))\nfrom pa import pa\ndef test_pa():\n    assert pa(1) == 2\n')
    writeFileSync(join(repo, 'src', 'pb_test.py'), 'import sys, os\nsys.path.insert(0, os.path.dirname(__file__))\nfrom pb import pb\ndef test_pb():\n    assert pb(2) == 4\n')
    writeFileSync(join(repo, '.python-version'), '3.12\n')
    // A browser's singleton socket lives under TMPDIR and is capped near 107 bytes: keep it short.
    writeFileSync(join(repo, 'src', 'tmp.test.ts'),
      "import { test, expect } from 'bun:test'\ntest('t', () => { expect(process.env.TMPDIR!.length).toBeLessThan(40) })\n")
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' })
    git('init', '-q'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')

    const r = spawnSync('bun', [SCRIPT, '--repo', repo, '--out', out, '--jobs', '6', '--no-strace'],
      { encoding: 'utf8', timeout: 120_000 })
    expect(r.status, r.stderr).toBe(0)
    const rows = readFileSync(join(out, 'rows.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const by = Object.fromEntries(rows.map((x: any) => [x.path, x]))
    expect(Object.keys(by).sort()).toEqual(['src/head.test.ts', 'src/narrow.test.ts', 'src/pa_test.py', 'src/pb_test.py', 'src/tmp.test.ts', 'src/wide.test.ts'])
    expect(by['src/tmp.test.ts'].exit_code).toBe(0)
    expect(by['src/pa_test.py'].touched).toEqual(['src/pa.py'])
    expect(by['src/pb_test.py'].touched).toEqual(['src/pb.py'])
    expect(by['src/wide.test.ts'].unique).toBeGreaterThan(0)
    expect(by['src/narrow.test.ts'].unique).toBe(0)
    expect(by['src/narrow.test.ts'].supersets).toContain('src/wide.test.ts')
    expect(by['src/head.test.ts'].reads_head).toHaveLength(1)
    expect(by['src/head.test.ts'].shortlist).toContain('reads-head')
    expect(by['src/wide.test.ts'].exit_code).toBe(0)
    // Read-only on the repo: no coverage data file or other artifact lands in the tree.
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(typeof by['src/wide.test.ts'].runtime_ms).toBe('number')
    expect(by['src/narrow.test.ts'].shortlist).toEqual(['subsumed'])
    const short = readFileSync(join(out, 'shortlist.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).path)
    expect(short.sort()).toEqual(['src/head.test.ts', 'src/narrow.test.ts', 'src/tmp.test.ts'])
  }, 120_000)
})
