/**
 * Test runs never write farm-outcomes rows to the real file.
 *
 * (a) A bare `bun test` from the repo root (so bunfig.toml and any [test] preload apply) with no
 *     FARM_OUTCOMES in its env sees one pointing under its own TMPDIR, never under HOME.
 * (b) isolatedEnv(tmp, pinned) drops ambient farm/work keys, keeps pinned ones, and points
 *     FARM_OUTCOMES at the test's own tmp dir.
 * (c) e2e-work-path uses the shared isolatedEnv instead of a local copy.
 *
 * Run: bun test ./tests/farm-outcomes-isolation.test.ts
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isolatedEnv } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(60_000)
const mkTmp = useTmp()
const REPO = dirname(import.meta.dir)

/** realpath of the longest existing ancestor, with the rest re-joined: the file need not exist. */
function realish(p: string): string {
  let head = p
  while (!existsSync(head) && dirname(head) !== head) head = dirname(head)
  return join(realpathSync(head), p.slice(head.length))
}

const PROBE = [
  "import { test } from 'bun:test'",
  "import { writeFileSync } from 'node:fs'",
  "test('probe', () => { writeFileSync(process.env.PROBE_OUT!, process.env.FARM_OUTCOMES ?? '') })",
  '',
].join('\n')

describe('farm-outcomes isolation', () => {
  test('(a) a bare bun test run with no FARM_OUTCOMES gets one under its own TMPDIR', () => {
    const probeDir = mkTmp('foi-probe-')
    const probe = join(probeDir, 'outcomes-probe.test.ts')
    writeFileSync(probe, PROBE)
    const fakeHome = mkTmp('foi-home-')
    const runTmp = mkTmp('foi-runtmp-')
    const out = join(mkTmp('foi-out-'), 'value')
    const { FARM_OUTCOMES: _drop, ...rest } = process.env
    const r = Bun.spawnSync(['bun', 'test', probe], {
      cwd: REPO,
      env: { ...(rest as Record<string, string>), HOME: fakeHome, TMPDIR: runTmp, PROBE_OUT: out },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 50_000,
    })
    const diag = new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr)
    expect(r.exitCode, diag).toBe(0)
    expect(existsSync(out), diag).toBe(true)
    const value = readFileSync(out, 'utf8')
    expect(value).not.toBe('')
    expect(value.startsWith(fakeHome)).toBe(false)
    expect(value.startsWith(realpathSync(fakeHome))).toBe(false)
    expect(realish(value).startsWith(realpathSync(runTmp) + '/'), value).toBe(true)
  })

  describe('(b) isolatedEnv', () => {
    const saved: Record<string, string | undefined> = {}
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    test('drops ambient farm keys, keeps pinned keys, points FARM_OUTCOMES at tmp', () => {
      saved.FARM_OUTCOMES = process.env.FARM_OUTCOMES
      saved.FARM_TASK_BUDGET = process.env.FARM_TASK_BUDGET
      process.env.FARM_OUTCOMES = '/ambient/x.jsonl'
      process.env.FARM_TASK_BUDGET = '1'
      const tmp = mkTmp('foi-iso-')
      const e = isolatedEnv(tmp, { WORK_PINNED: 'keep' })
      expect(e.FARM_OUTCOMES).toBe(tmp + '/farm-outcomes.jsonl')
      expect(e.FARM_TASK_BUDGET).toBeUndefined()
      expect(e.WORK_PINNED).toBe('keep')
      expect(e.TMPDIR).toBe(tmp)
    })
  })

  test('(c) e2e-work-path imports isolatedEnv and keeps no local copy', () => {
    const src = readFileSync(join(REPO, 'tests', 'e2e-work-path.test.ts'), 'utf8')
    const hermeticImport = src.match(/^import\s*\{[^}]*\}\s*from\s*['"]\.\/helpers\/hermetic-env(?:\.ts)?['"]/m)?.[0] ?? ''
    expect(hermeticImport).toMatch(/\{[^}]*\bisolatedEnv\b[^}]*\}/)
    expect(src.match(/const isolated\s*=.*/)?.[0] ?? null).toBeNull()
  })
})
