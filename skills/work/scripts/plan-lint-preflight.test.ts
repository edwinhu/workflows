#!/usr/bin/env bun
// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the plan text and task rows here are INPUT to the linter under test.
/**
 * plan-lint-preflight.test.ts — two tier-1 majors that refuse a plan before dispatch:
 *   R29 `plan-only-check-fails` / `plan-only-check-unrun`            a plan-only constraint (INPUTS = "plan") fails on the plan text itself
 *   R30 `provenance-gate-no-reject-policy` `verify_provenance … exit 0` under a one-job limit, no reject disposition
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-lint-preflight.test.ts
 *
 * Finding fields are `rule` / `severity` / `where` (the plan's "id" and "location"). The job cap and
 * disposition may live in `authorityExtra`, carried here as a string field on the Plan.
 */
import { test, expect, setDefaultTimeout } from 'bun:test'
import { lint, type Plan } from './plan-lint.ts'

setDefaultTimeout(60_000)

type Task = Plan['tasks'][number]
const task = (over: Partial<Task> & { id: string }): Task => ({
  name: 'task',
  work: 'Do the work.',
  writablePaths: [],
  acceptance: '`bash check.sh` exits 0',
  redCommand: null,
  redDisposition: null,
  dependsOn: [],
  refs: [],
  ...over,
})
const plan = (planText: string | undefined, tasks: Task[] = [], authorityExtra?: string): Plan =>
  ({
    tasks,
    mechanicalChecks: [],
    lens: null,
    successCriteria: [],
    verification: [],
    testFirst: {},
    source: 'json',
    planText,
    ...(authorityExtra === undefined ? {} : { authorityExtra }),
  }) as Plan

const planOnly = async (p: Plan) => (await lint(p)).filter(f => f.rule.startsWith('plan-only-'))
const prov = async (p: Plan) => (await lint(p)).filter(f => f.rule === 'provenance-gate-no-reject-policy')

// ---- R29 plan-only-check-fails / -unrun ---------------------------------------------------------------------

const PULL = 'Pull about 60 million rows from the acme external vendor feed into widgets.parquet.'
const dsPlan = (workflow: string, extra = '') =>
  `---\nworkflow: ${workflow}\n---\n\n# Build the acme panel\n\n## Context\n\n${PULL}\n${extra}`
// The passing shape ds-data-pull-profile.py requires: the header, Raw rows / Aggregate / Ratio / Recommend, and the
// COUNT(*) / bytes-per-row notes AND a docs/investigations/ (or pull_profile) pointer.
const TABLE =
  '\n## Data Pull Profile\n\n' +
  '| Source | Raw rows | Raw MB | Aggregate level | Aggregate rows | Aggregate MB | Ratio | Recommendation |\n' +
  '|---|---|---|---|---|---|---|---|\n' +
  '| acme feed | 60,000,000 | 4,800 | one row per widget-day | 900,000 | 70 | 66x | Recommend the aggregate |\n\n' +
  'Notes: COUNT(*) on the source returned 60,000,000; bytes-per-row calibrated at 80 B from a 10k sample; ' +
  'the aggregate keeps every field the analysis reads, so information is preserved. Full profile: docs/investigations/2026-01-05_acme_pull_profile.md.\n'

test('a ds plan with a large pull and no decision table is a major plan-only-check-fails naming ds-data-pull-profile', async () => {
  const f = await planOnly(plan(dsPlan('ds')))
  const hit = f.filter(x => x.rule === 'plan-only-check-fails')
  expect(f.map(x => x.rule), JSON.stringify(f)).toContain('plan-only-check-fails')
  expect(hit.every(x => x.severity === 'major')).toBe(true)
  expect(hit.map(x => x.where).join('\n')).toContain('ds-data-pull-profile')
})

test('the same plan with a valid decision table has no plan-only-* finding', async () => {
  expect(await planOnly(plan(dsPlan('ds', TABLE)))).toEqual([])
})

test('a workflow: work plan has no plan-only-* finding', async () => {
  expect(await planOnly(plan(dsPlan('work')))).toEqual([])
})

test('a plan-only run that reaches no verdict is a major plan-only-check-unrun naming the fault (fail closed)', async () => {
  // A projectDir that does not exist makes workflow-check exit 2. Emptying PATH instead would trip R24's
  // workflow-unknown first, since workflowLayout also spawns python3; this fault only the plan-only run hits.
  const p = { ...plan(dsPlan('ds')), projectDir: '/nonexistent/acme-project-dir' } as Plan
  const f = await lint(p)
  const hit = f.filter(x => x.rule === 'plan-only-check-unrun')
  expect(f.map(x => x.rule), JSON.stringify(f)).not.toContain('workflow-unknown')
  expect(hit.length, JSON.stringify(f)).toBe(1)
  expect(hit[0].severity).toBe('major')
  expect(hit[0].message).toContain('exit 2')
  expect(hit[0].evidence).toContain('no directory /nonexistent/acme-project-dir')
  expect(f.map(x => x.rule)).not.toContain('plan-only-check-fails')
})

// ---- R30 provenance-gate-no-reject-policy ----------------------------------------------------------------

const GATED = {
  work: 'Extract quotes from each acme filing and submit one job to the batch API.',
  acceptance: '`verify_provenance` exits 0 on every record.',
}

test('verify_provenance exit 0 plus "submit one job" and no reject disposition is a major on that task', async () => {
  const f = await prov(plan(undefined, [task({ id: 'T3', ...GATED })]))
  expect(f.length, JSON.stringify(f)).toBe(1)
  expect(f[0].severity).toBe('major')
  expect(f[0].where).toBe('task T3')
})

test('the job cap only in authorityExtra ("ONE batch job per task") fires the rule too', async () => {
  const t = task({
    id: 'T3',
    work: 'Extract quotes from each acme filing.',
    acceptance: '`verify_provenance` exits 0 on every record.',
  })
  const f = await prov(plan(undefined, [t], 'Run ONE batch job per task.'))
  expect(f.map(x => x.where)).toEqual(['task T3'])
  expect(f[0].severity).toBe('major')
})

test('a reject disposition ("any quote still unfound is listed for the user") is clean', async () => {
  const t = task({ id: 'T3', ...GATED, work: GATED.work + ' Any quote still unfound is listed for the user.' })
  expect(await prov(plan(undefined, [t]))).toEqual([])
})

test('a threshold ("at least 45 of 50 verified, rejects reported") is clean', async () => {
  const t = task({
    id: 'T3',
    ...GATED,
    acceptance: '`verify_provenance` exits 0 with at least 45 of 50 verified, rejects reported.',
  })
  expect(await prov(plan(undefined, [t]))).toEqual([])
})

test('a disposition in authorityExtra clears the rule', async () => {
  const t = task({ id: 'T3', ...GATED })
  expect(await prov(plan(undefined, [t], 'Rejected records are excluded and listed in the report.'))).toEqual([])
})

test('verify_provenance exit 0 with no job cap is clean', async () => {
  const t = task({
    id: 'T3',
    work: 'Extract quotes from each acme filing; batch as many jobs as needed.',
    acceptance: '`verify_provenance` exits 0 on every record.',
  })
  expect(await prov(plan(undefined, [t]))).toEqual([])
})

test('"--check exits 0" next to an unrelated provenance sentence is clean: the two must share a sentence', async () => {
  const t = task({
    id: 'T3',
    work: 'Submit one job. Record the provenance of each acme source in the notes.',
    acceptance: '`bash check.sh --check` exits 0.',
  })
  expect(await prov(plan(undefined, [t]))).toEqual([])
})

test('acceptanceCmd alone naming verify_provenance (no "exit 0" anywhere) under "submit one job" is a major on that task', async () => {
  const t = task({
    id: 'T4',
    work: 'Extract quotes from each acme filing and submit one job to the batch API.',
    acceptance: 'Every record is checked.',
    acceptanceCmd: 'bash scripts/verify_provenance.sh',
  })
  const f = await prov(plan(undefined, [t]))
  expect(f.length, JSON.stringify(f)).toBe(1)
  expect(f[0].severity).toBe('major')
  expect(f[0].where).toBe('task T4')
})

test('the same acceptanceCmd task with "rejected records are listed for the user" in its work is clean', async () => {
  const t = task({
    id: 'T4',
    work: 'Extract quotes from each acme filing and submit one job to the batch API. Rejected records are listed for the user.',
    acceptance: 'Every record is checked.',
    acceptanceCmd: 'bash scripts/verify_provenance.sh',
  })
  expect(await prov(plan(undefined, [t]))).toEqual([])
})
