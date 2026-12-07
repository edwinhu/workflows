// workflow-check <wf> --plan-only --plan P: run ONLY the constraints that declare INPUTS = "plan"
// (they read the plan and nothing else), no rules. Plan: resilient-floating-eich (lever 3).
// Everything here spawns this checkout's real bin/workflow-check against plan files in fresh temp dirs.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(60_000)
const mkTmp = useTmp()

const ROOT = join(import.meta.dir, '..')
const RUNNER = join(ROOT, 'bin', 'workflow-check')

const wcheck = (args: string[]) => {
  const r = spawnSync(RUNNER, args, {
    encoding: 'utf8',
    timeout: 50_000,
    env: { ...process.env, WORKFLOW_CHECKS_PATH: ROOT },
  })
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? (r.error?.message ?? '')) }
}

/** A plan file in its own fresh dir; returns the plan path and its dir. */
function planIn(text: string, extra: Record<string, string> = {}) {
  const dir = mkTmp('wfc-planonly-')
  for (const [n, body] of Object.entries(extra)) {
    mkdirSync(join(dir, n, '..'), { recursive: true })
    writeFileSync(join(dir, n), body)
  }
  const plan = join(dir, 'PLAN.md')
  writeFileSync(plan, text)
  return { plan, dir }
}

const LARGE_PULL =
  '---\nworkflow: ds\n---\n\n# Build the acme panel\n\n## Context\n\n' +
  'Pull about 60 million rows from the acme external vendor feed into widgets.parquet.\n'
const SMALL_LOCAL =
  '---\nworkflow: ds\n---\n\n# Tidy a local file\n\n## Context\n\n' +
  'Read widgets.parquet (a few hundred rows, already on disk) and write a summary table.\n'

test('a large external pull with no profile decision table fails plan-only: exit 1, ds-data-pull-profile named', () => {
  const { plan, dir } = planIn(LARGE_PULL)
  const r = wcheck(['ds', '--plan-only', '--plan', plan, '--project-dir', dir])
  expect(r.status, r.out).toBe(1)
  expect(r.out).toContain('ds-data-pull-profile')
})

test('a small local-only plan passes plan-only: exit 0', () => {
  const { plan, dir } = planIn(SMALL_LOCAL)
  const r = wcheck(['ds', '--plan-only', '--plan', plan, '--project-dir', dir])
  expect(r.status, r.out).toBe(0)
})

test('plan-only runs only plan-reading constraints: exactly the ds constraints declaring INPUTS = "plan", never ds-dq or ds-determinism, even beside a .py ds-determinism would flag', () => {
  // an unseeded random draw: ds-determinism's own territory, sitting next to the plan
  const bad = 'import random\nx = random.random()\nprint(x)\n'
  const { plan, dir } = planIn(SMALL_LOCAL, { 'src/p.py': bad })
  const r = wcheck(['ds', '--plan-only', '--plan', plan, '--project-dir', dir])
  expect(r.status, r.out).toBe(0)
  const count = /(\d+) check\(s\)/.exec(r.out)
  expect(count, `a count line "N check(s)" in:\n${r.out}`).not.toBeNull()
  const cdir = join(ROOT, 'checks', 'ds', 'constraints')
  const planReaders = readdirSync(cdir).filter(f => /^[^_.].*\.py$/.test(f) && /^INPUTS = "plan"$/m.test(readFileSync(join(cdir, f), 'utf8')))
  expect(planReaders.length).toBeGreaterThan(0)
  expect(Number(count![1])).toBe(planReaders.length)
  expect(r.out).not.toContain('ds-dq')
  expect(r.out).not.toContain('ds-determinism')
})

test('--plan-only without --plan exits 2', () => {
  const { dir } = planIn(SMALL_LOCAL)
  const r = wcheck(['ds', '--plan-only', '--project-dir', dir])
  expect(r.status, r.out).toBe(2)
  // exit 2 must come from --plan-only's own check, not from argparse rejecting an unknown flag
  expect(r.out).not.toMatch(/unrecognized arguments/)
  expect(r.out).toMatch(/--plan-only/)
})

test('--plan-only --rules-only exits 2 and names the clashing flag', () => {
  const { plan, dir } = planIn(SMALL_LOCAL)
  const r = wcheck(['ds', '--plan-only', '--rules-only', '--plan', plan, '--project-dir', dir])
  expect(r.status, r.out).toBe(2)
  expect(r.out).not.toMatch(/unrecognized arguments/)
  expect(r.out).toContain('--plan-only')
  expect(r.out).toContain('--rules-only')
})

test('a workflow with no plan-only constraint (dev) exits 0 and says nothing is in scope', () => {
  const { plan, dir } = planIn('---\nworkflow: dev\n---\n\n# Fix a thing\n')
  const r = wcheck(['dev', '--plan-only', '--plan', plan, '--project-dir', dir])
  expect(r.status, r.out).toBe(0)
  expect(r.out).toContain('nothing in scope (no plan-only constraint)')
})
