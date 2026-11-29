/**
 * When a test file stalls longer than TEST_FILE_STALL seconds, scripts/test.sh's report-only
 * watchdog snapshots the stuck file, elapsed time, host load, and bun process tree while the file
 * is still stuck, and prints `test.sh: STALL SNAPSHOT(S):` at the end without killing the run or
 * changing its exit code.
 */
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
const ROOT = dirname(import.meta.dir)

test('a slow file exceeding TEST_FILE_STALL prints a STALL SNAPSHOT and preserves exit code', () => {
  const dir = mkTmp('test-sh-stall-')
  writeFileSync(join(dir, 'slow-stall.test.ts'), `import { test } from 'bun:test'
test('slow', async () => { await Bun.spawn(['sleep', '6']).exited }, 30_000)
`)
  const r = spawnSync('bash', [join(ROOT, 'scripts', 'test.sh'), dir], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TEST_FILE_STALL: '2', TEST_WALL: '60' },
  })
  const out = `${r.stdout}\n${r.stderr}`
  expect(r.status, out).toBe(0)
  expect(out).toContain('test.sh: STALL SNAPSHOT(S):')
  const snap = out.slice(out.indexOf('test.sh: STALL SNAPSHOT(S):'))
  expect(snap, out).toContain('slow-stall.test.ts')
  expect(snap, out).toMatch(/\d+\.\ds/)
  expect(snap, out).toMatch(/\d+\.\d+ \d+\.\d+ \d+\.\d+|unavailable/)
  expect(snap, out).toContain('sleep 6')
}, 60_000)

test('a run with no slow file prints no STALL SNAPSHOT', () => {
  const dir = mkTmp('test-sh-no-stall-')
  writeFileSync(join(dir, 'fast.test.ts'), `import { test } from 'bun:test'
test('fast', () => {})
`)
  const r = spawnSync('bash', [join(ROOT, 'scripts', 'test.sh'), dir], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TEST_FILE_STALL: '2', TEST_WALL: '60' },
  })
  const out = `${r.stdout}\n${r.stderr}`
  expect(r.status, out).toBe(0)
  expect(out).not.toContain('STALL SNAPSHOT')
}, 60_000)
