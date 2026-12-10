/**
 * work-checks.sh records, from a mechanical command's FULL output, every finding line that cites the
 * plan — the plan named by args.planPath or by the command's own `--plan <path>`. The stored output is
 * the last 60 lines, and a check's plan finding prints first: observed 2026-11-24 (board-structuring
 * 1124-slc-edgar-fill), `<plan>:1: ds-data-pull-profile …` was cut off by 2,497 tests' worth of dots,
 * the lens never saw it, and routed the failure to a task that could not fix it.
 *
 * Run: bun test skills/work/scripts/work-checks-plan-cited.test.ts
 */
import { describe, expect, test, setDefaultTimeout } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from '../../../tests/helpers/tmp.ts'
import { spawnAsync } from '../../../tests/helpers/async-spawn.ts'

setDefaultTimeout(60_000)
const mkTmp = useTmp()
const CHECKS = join(import.meta.dir, 'work-checks.sh')

async function mech(cmd: (dir: string) => string) {
  const dir = mkTmp('work-checks-plan-')
  mkdirSync(join(dir, '.planning'), { recursive: true })
  const plan = join(dir, '.planning', 'p.md')
  writeFileSync(plan, '# Plan\n')
  const a = join(dir, 'args.json'), raw = join(dir, 'raw.json'), out = join(dir, 'checks.json')
  writeFileSync(a, JSON.stringify({ projectDir: dir, planPath: plan, tasks: [] }))
  writeFileSync(raw, JSON.stringify({
    stage: 'agents',
    agents: {},
    checkPlan: { red: [], acceptance: [], mechanical: [{ name: 'ds', cmd: cmd(dir) }] },
  }))
  const r = await spawnAsync('bash', [CHECKS, a, raw, out], { timeout: 60_000 })
  expect(r.status, (r.stdout || '') + (r.stderr || '')).toBe(0)
  return { dir, m: JSON.parse(readFileSync(out, 'utf8')).mechanical[0] }
}

describe('work-checks.sh records plan-cited findings from the full output', () => {
  test('[span-routing] a plan finding above a 200-line tail is recorded and kept visible in the output', async () => {
    const line = '.planning/p.md:1: ds-data-pull-profile missing the Data Pull Profile section'
    const { m } = await mech(() => `printf 'ds-gate: 3 check(s) examined\\n${line}\\n'; seq 1 200; echo 'tests: 2497 test(s) examined'; exit 1`)
    expect(m.exitCode).toBe(1)
    expect(m.planCited).toEqual([line])
    expect(m.output).toContain(line)
  })

  test('[span-routing] the plan the command was handed by --plan counts, cited by absolute path', async () => {
    let snap = ''
    const { m } = await mech(dir => {
      mkdirSync(join(dir, '.work', 'r'), { recursive: true })
      snap = join(dir, '.work', 'r', 'plan-0123456789ab.md')
      writeFileSync(snap, '# Plan\n')
      return `true --plan ${snap}; printf 'ds-gate: 1 check(s) examined\\n${snap}:7: ds-external-skill-discovery no section\\n'; exit 1`
    })
    expect(m.planCited).toEqual([`${snap}:7: ds-external-skill-discovery no section`])
  })

  test('[span-routing] a finding in a task file is not plan-cited', async () => {
    const { m } = await mech(() => `printf 'ds-gate: 1 check(s) examined\\nsrc/a.py:3: ds-join-audits merge without audit\\n'; exit 1`)
    expect(m.planCited ?? []).toEqual([])
  })
})
