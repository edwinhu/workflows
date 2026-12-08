#!/usr/bin/env bun
// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the task rows here are INPUT to the linter under test.
/**
 * plan-lint-exhibits-bundled.test.ts — `exhibits-bundled` (R31), the advisory ds rule that flags
 * multi-exhibit plans whose tasks bundle multiple Data Outputs or serialize into 1-task waves.
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-lint-exhibits-bundled.test.ts
 */
import { test, expect, setDefaultTimeout, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lint, type Plan } from './plan-lint.ts'

setDefaultTimeout(60_000)

let root = ''
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'plan-lint-exhibits-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const makeTask = (overrides: Partial<Plan['tasks'][number]> = {}): Plan['tasks'][number] => ({
  id: 'T1',
  name: 'task',
  work: 'Run analysis.',
  writablePaths: ['scripts/run.py'],
  acceptance: '`python3 -c "pass"` exits 0',
  redCommand: null,
  redDisposition: 'test fixture',
  dependsOn: [],
  refs: [],
  ...overrides,
})

const makePlan = (body: string, tasks: Plan['tasks'], workflow = 'ds'): Plan => ({
  tasks,
  mechanicalChecks: [],
  lens: null,
  successCriteria: [],
  verification: [],
  testFirst: {},
  source: 'json',
  projectDir: root,
  planText: `---\nworkflow: ${workflow}\n---\n\n# Plan\n\n${body}\n`,
})

const DATA_OUTPUTS_3 = [
  '## Data Outputs',
  '',
  '| Path | Grain | Key Columns | Required Window |',
  '|---|---|---|---|',
  '| data/output/table1.csv | one row per group | group | n/a |',
  '| data/output/table2.csv | one row per spec | spec | n/a |',
  '| data/output/table3.csv | one row per model | model | n/a |',
].join('\n')

const EXHIBITS_4 = [
  '## Exhibits',
  '',
  'Mode: paper',
  'Venue: law-review',
  '',
  '| Exhibit | Role | Result |',
  '|---|---|---|',
  '| Table 1 | sample | — |',
  '| Table 2 | univariate | R1 |',
  '| Table 3 | robustness | — |',
  '| Figure 1 | line | R1 |',
].join('\n')

const bundled = async (p: Plan) => (await lint(p)).filter(f => f.rule === 'exhibits-bundled')

test('(i) one task covering 3 Data Outputs paths fires one minor exhibits-bundled finding', async () => {
  const t1 = makeTask({
    id: 'T1',
    writablePaths: ['scripts/all_tables.py', 'data/output/table1.csv', 'data/output/table2.csv', 'data/output/table3.csv'],
  })
  const f = await bundled(makePlan(DATA_OUTPUTS_3, [t1]))
  expect(f.length).toBe(1)
  expect(f[0].rule).toBe('exhibits-bundled')
  expect(f[0].severity).toBe('minor')
  expect(f[0].where).toBe('tasks')
  expect(f[0].message).toContain('T1')
  expect(f[0].message).toContain('3')
})

test('(i-b) bundling task detected even when widest wave >= 2 and when writablePaths use an absolute directory prefix', async () => {
  const t1 = makeTask({
    id: 'T1',
    writablePaths: ['scripts/all_tables.py', join(root, 'data/output') + '/'],
  })
  const t2 = makeTask({
    id: 'T2',
    writablePaths: ['scripts/other.py'],
  })
  const f = await bundled(makePlan(DATA_OUTPUTS_3, [t1, t2]))
  expect(f.length).toBe(1)
  expect(f[0].severity).toBe('minor')
  expect(f[0].message).toContain('T1')
  expect(f[0].message).toContain('3')
  expect(f[0].message).not.toContain('every wave holds one task')
})

test('(ii) paper-mode Exhibits manifest with 4 rows and two serial tasks fires a blocking (major) exhibits-bundled', async () => {
  const t1 = makeTask({ id: 'T1', writablePaths: ['scripts/estimates.py'] })
  const t2 = makeTask({ id: 'T2', dependsOn: ['T1'], writablePaths: ['paper/book.typ'] })
  const f = await bundled(makePlan(EXHIBITS_4, [t1, t2]))
  expect(f.length).toBe(1)
  expect(f[0].rule).toBe('exhibits-bundled')
  expect(f[0].severity).toBe('major')
  expect(f[0].message).toContain('paper-mode')
  expect(f[0].message).toContain('serially')
  expect(f[0].where).toBe('tasks')
  expect(f[0].message).toContain('every wave holds one task')
})

test('(ii-b) Exhibits manifest counts rows regardless of Mode (exploratory still fires)', async () => {
  const exploratory = EXHIBITS_4.replace('Mode: paper', 'Mode: exploratory')
  const t1 = makeTask({ id: 'T1', writablePaths: ['scripts/estimates.py'] })
  const t2 = makeTask({ id: 'T2', dependsOn: ['T1'], writablePaths: ['paper/book.typ'] })
  const f = await bundled(makePlan(exploratory, [t1, t2]))
  expect(f.length).toBe(1)
  expect(f[0].severity).toBe('minor')
})

test('(iii) correctly split plan (data task, parallel exhibit tasks each covering one output, assembly) is clean', async () => {
  const tasks = [
    makeTask({ id: 'T1', name: 'master-data', writablePaths: ['scripts/build_data.py', 'data/processed/panel.parquet'] }),
    makeTask({ id: 'T2', name: 'table1', dependsOn: ['T1'], writablePaths: ['scripts/t1.py', 'data/output/table1.csv'] }),
    makeTask({ id: 'T3', name: 'table2', dependsOn: ['T1'], writablePaths: ['scripts/t2.py', 'data/output/table2.csv'] }),
    makeTask({ id: 'T4', name: 'table3', dependsOn: ['T1'], writablePaths: ['scripts/t3.py', 'data/output/table3.csv'] }),
    makeTask({ id: 'T5', name: 'assemble', dependsOn: ['T2', 'T3', 'T4'], writablePaths: ['paper/book.typ', 'paper/book.pdf'] }),
  ]
  expect(await bundled(makePlan(`${EXHIBITS_4}\n\n${DATA_OUTPUTS_3}`, tasks))).toEqual([])
})

test('(iv) same bundled plan with workflow: dev produces no exhibits-bundled finding', async () => {
  const t1 = makeTask({
    id: 'T1',
    writablePaths: ['scripts/all_tables.py', 'data/output/table1.csv', 'data/output/table2.csv', 'data/output/table3.csv'],
  })
  expect(await bundled(makePlan(DATA_OUTPUTS_3, [t1], 'dev'))).toEqual([])
})

test('(v) only one exhibit produces no exhibits-bundled finding', async () => {
  const oneOutput = [
    '## Data Outputs',
    '',
    '| Path | Grain | Key Columns | Required Window |',
    '|---|---|---|---|',
    '| data/output/table1.csv | one row per group | group | n/a |',
  ].join('\n')
  const t1 = makeTask({ id: 'T1', writablePaths: ['scripts/t1.py', 'data/output/table1.csv'] })
  expect(await bundled(makePlan(oneOutput, [t1]))).toEqual([])

  const oneManifest = [
    '## Exhibits',
    '',
    'Mode: exploratory',
    '',
    '| Exhibit | Role | Result |',
    '|---|---|---|',
    '| Table 1 | sample | — |',
  ].join('\n')
  expect(await bundled(makePlan(oneManifest, [t1]))).toEqual([])
})

test('(vi) exhibits-bundled severity is minor so it does not count as blocking', async () => {
  const t1 = makeTask({
    id: 'T1',
    writablePaths: ['scripts/all_tables.py', 'data/output/table1.csv', 'data/output/table2.csv', 'data/output/table3.csv'],
  })
  const all = await lint(makePlan(DATA_OUTPUTS_3, [t1]))
  const ex = all.filter(f => f.rule === 'exhibits-bundled')
  expect(ex.length).toBe(1)
  expect(ex[0].severity).toBe('minor')
  const blocking = ex.filter(f => f.severity === 'critical' || f.severity === 'major')
  expect(blocking).toEqual([])
})

// Paper-mode serial clause is blocking (major); every other case stays advisory (minor).
const serialTasks = () => [
  makeTask({ id: 'T1', writablePaths: ['scripts/estimates.py'] }),
  makeTask({ id: 'T2', dependsOn: ['T1'], writablePaths: ['paper/book.typ'] }),
]

test('(R31-a) paper-mode + 2 manifest exhibits + serial plan is major and names the split recipe', async () => {
  const two = EXHIBITS_4.replace('| Table 3 | robustness | — |\n| Figure 1 | line | R1 |', '').trimEnd()
  const f = await bundled(makePlan(two, serialTasks()))
  expect(f.length).toBe(1)
  expect(f[0].severity).toBe('major')
  expect(f[0].message).toContain('every exhibit serially')
  expect(f[0].message).toContain('one task per table/figure group')
})

test('(R31-b) same serial plan without Mode: paper stays minor', async () => {
  for (const mode of ['Mode: exploratory', '']) {
    const body = EXHIBITS_4.replace('Mode: paper', mode)
    const f = await bundled(makePlan(body, serialTasks()))
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('minor')
  }
})

test('(R31-c) paper-mode with a 2-wide exhibit wave but a task covering 2 Data Outputs stays minor', async () => {
  const tasks = [
    makeTask({ id: 'T1', name: 'master-data', writablePaths: ['scripts/build_data.py', 'data/processed/panel.parquet'] }),
    makeTask({ id: 'T2', name: 'tables', dependsOn: ['T1'], writablePaths: ['scripts/t12.py', 'data/output/table1.csv', 'data/output/table2.csv'] }),
    makeTask({ id: 'T3', name: 'table3', dependsOn: ['T1'], writablePaths: ['scripts/t3.py', 'data/output/table3.csv'] }),
  ]
  const f = await bundled(makePlan(`${EXHIBITS_4}\n\n${DATA_OUTPUTS_3}`, tasks))
  expect(f.length).toBe(1)
  expect(f[0].severity).toBe('minor')
  expect(f[0].message).not.toContain('every wave holds one task')
})

test('(R31-d) paper-mode with a single manifest exhibit and a serial plan has no finding', async () => {
  const one = [
    '## Exhibits',
    '',
    'Mode: paper',
    '',
    '| Exhibit | Role | Result |',
    '|---|---|---|',
    '| Table 1 | sample | — |',
  ].join('\n')
  expect(await bundled(makePlan(one, serialTasks()))).toEqual([])
})

test('(R31-e) a paper-mode plan that both bundles and serializes is major, exactly one finding', async () => {
  const t1 = makeTask({
    id: 'T1',
    writablePaths: ['scripts/all_tables.py', 'data/output/table1.csv', 'data/output/table2.csv', 'data/output/table3.csv'],
  })
  const f = await bundled(makePlan(`${EXHIBITS_4}\n\n${DATA_OUTPUTS_3}`, [t1]))
  expect(f.length).toBe(1)
  expect(f[0].severity).toBe('major')
})
