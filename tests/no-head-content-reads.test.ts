// No test may read a tracked file's content at git HEAD. Such a check compares the working tree with
// the last commit: on a clean checkout it compares a file with itself, and on a dirty one it fails on
// any unrelated edit, so it never pins behaviour. The 2026-12-20/21 sweeps removed every one; the
// allowlist is empty and stays empty. Pin a fixed commit or the property itself instead.
// The detector (scripts/test-sweep.ts headContentReads) ignores comments and fixture-repo paths.
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { headContentReads } from '../scripts/test-sweep.ts'

const ROOT = dirname(import.meta.dir)

test('no test file reads a tracked file at git HEAD', () => {
  const ls = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)
  const tracked = new Set(ls)
  const tests = ls.filter(p => /\.test\.(ts|tsx|js|mjs|sh)$|(^|\/)test_[^/]*\.py$|_test\.py$/.test(p) && !p.startsWith('scratch/')
    // the detector's own unit tests hold sample HEAD reads as inputs, not as checks
    && p !== 'tests/test-sweep.test.ts')
  expect(tests.length).toBeGreaterThan(100)
  const hits: string[] = []
  for (const p of tests) {
    let src: string
    try { src = readFileSync(join(ROOT, p), 'utf8') } catch { continue }
    for (const h of headContentReads(src, tracked)) hits.push(`${p}: ${h}`)
  }
  expect(hits.join('\n')).toBe('')
})
