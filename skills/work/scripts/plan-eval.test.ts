#!/usr/bin/env bun
// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the task rows here are INPUT to the evaluator under test.
/**
 * plan-eval.test.ts — plan-eval.ts: advisory plan metrics, the one-shot split reviewer's contract,
 * and the `run` CLI (driven here by a stub claude binary).
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-eval.test.ts
 */
import { test, expect, setDefaultTimeout, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePlanMarkdown, type Task } from './plan-lint.ts'
import {
  exhibitIds,
  ownedExhibits,
  planMetrics,
  metricsForPlan,
  validateReview,
  applySplit,
  REVIEW_SCHEMA,
  plannerPrompt,
  reviewerPrompt,
} from './plan-eval.ts'
import { lint } from './plan-lint.ts'

setDefaultTimeout(120_000)

const SCRIPT = join(import.meta.dir, 'plan-eval.ts')
let root = ''
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'plan-eval-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const mk = (o: Partial<Task> & { id: string }): Task => ({
  name: o.id,
  work: 'do it',
  writablePaths: ['scripts/x.py'],
  acceptance: '',
  redCommand: null,
  redDisposition: null,
  dependsOn: [],
  refs: [],
  inputs: [],
  ...o,
})

const EXHIBIT_ROWS = [
  '| Exhibit | Role | Result |',
  '|---|---|---|',
  '| Table 1 | sample | — |',
  '| Table 2 | univariate | R1 |',
  '| Table 3 | robustness | — |',
  '| Figure 1 | line | R1 |',
].join('\n')

const planMd = (tasks: unknown[], rows = EXHIBIT_ROWS): string =>
  [
    '---',
    'workflow: ds',
    '---',
    '',
    '# Plan',
    '',
    '## Exhibits',
    '',
    'Mode: paper',
    'Venue: law-review',
    '',
    rows,
    '',
    '## Review Surfaces',
    '',
    'None.',
    '',
    '<!-- work:dispatch',
    JSON.stringify({ args: { tasks } }, null, 1),
    '-->',
    '',
  ].join('\n')

const PANEL = 'data/processed/panel.parquet'
const dataTask = {
  id: 'T1',
  name: 'master panel',
  work: 'Build the panel.',
  writablePaths: ['scripts/build_panel.py', PANEL],
  acceptance: '`python3 -c "pass"` exits 0',
}
const BUNDLED_TASKS = [
  dataTask,
  {
    id: 'T2',
    name: 'all tables and the book',
    work: 'Estimate everything.',
    writablePaths: [
      'scripts/all_tables.py',
      'output/table1.tex',
      'output/table2.tex',
      'output/table3.tex',
      'output/figure1.pdf',
      'paper/book.typ',
    ],
    inputs: [PANEL],
    acceptance: '`python3 -c "pass"` exits 0',
  },
]
const PARALLEL_TASKS = [
  dataTask,
  ...[1, 2, 3].map(n => ({
    id: `T${n + 1}`,
    name: `Table ${n}`,
    work: `Estimate table ${n}.`,
    writablePaths: [`scripts/table${n}.py`, `output/table${n}.tex`],
    inputs: [PANEL],
    acceptance: '`python3 -c "pass"` exits 0',
  })),
  {
    id: 'T5',
    name: 'assemble the book',
    work: 'Assemble.',
    writablePaths: ['paper/book.typ'],
    inputs: ['output/table1.tex', 'output/table2.tex', 'output/table3.tex'],
    acceptance: '`python3 -c "pass"` exits 0',
  },
]

const exhibitsOf = ['Table 1', 'Table 2', 'Table 3', 'Figure 1']

// ---------------------------------------------------------------- exhibitIds / ownedExhibits

test('exhibitIds reads the Exhibit column of the manifest in order; [] without a section', () => {
  expect(exhibitIds(planMd(BUNDLED_TASKS))).toEqual(exhibitsOf)
  expect(exhibitIds('# Plan\n\nno manifest here\n')).toEqual([])
})

test('ownedExhibits: positives from name and writablePaths', () => {
  const ex = ['Table 1', 'Table 2', 'Table 3', 'Figure 2', 'Table IA2']
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/table_03.tex'] }), ex)).toEqual(['Table 3'])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/tab3.tex'] }), ex)).toEqual(['Table 3'])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/fig2.pdf'] }), ex)).toEqual(['Figure 2'])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/fig-02.pdf'] }), ex)).toEqual(['Figure 2'])
  expect(ownedExhibits(mk({ id: 'A', name: 'Table IA2 robustness', writablePaths: ['scripts/a.py'] }), ex)).toEqual(['Table IA2'])
  expect(ownedExhibits(mk({ id: 'A', name: 'build table 1', writablePaths: ['scripts/a.py'] }), ex)).toEqual(['Table 1'])
})

test('ownedExhibits: negatives — t1/T1 ids, results/t1/, table13 is not Table 1, a prefix inside a word', () => {
  const ex = ['Table 1', 'Figure 1']
  expect(ownedExhibits(mk({ id: 'T1', name: 'T1', writablePaths: ['results/t1/', 'scripts/t1.py'] }), ex)).toEqual([])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/table13.tex'] }), ex)).toEqual([])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/table1a.tex'] }), ex)).toEqual([])
  expect(ownedExhibits(mk({ id: 'A', writablePaths: ['out/stab1.tex', 'out/config1.json'] }), ex)).toEqual([])
  expect(ownedExhibits(mk({ id: 'A', name: 'Table 13 only', writablePaths: ['x.py'] }), ex)).toEqual([])
})

test('ownedExhibits: other ids are a case-insensitive literal substring of the name only', () => {
  const ex = ['Appendix A', 'Summary Statistics']
  expect(ownedExhibits(mk({ id: 'A', name: 'write summary statistics page' }), ex)).toEqual(['Summary Statistics'])
  expect(ownedExhibits(mk({ id: 'A', name: 'x', writablePaths: ['out/appendix a.tex'] }), ex)).toEqual([])
})

// ---------------------------------------------------------------- metrics

test('bundled fixture: 2 waves, width 1, one exhibit task owning several, R31 fires', async () => {
  const m: any = await metricsForPlan(planMd(BUNDLED_TASKS))
  expect(m.refusal).toBe(false)
  expect(m.tasks).toBe(2)
  expect(m.waves).toBe(2)
  expect(m.maxWaveWidth).toBe(1)
  expect(m.parallelism).toBe(1)
  expect(m.cycle).toBe(false)
  expect(m.exhibitsInManifest).toBe(4)
  expect(m.exhibitTasks).toBe(1)
  expect(m.exhibitsOwned).toBe(4)
  expect(m.multiExhibitTasks.length).toBe(1)
  expect(m.multiExhibitTasks[0].id).toBe('T2')
  expect(m.multiExhibitTasks[0].exhibits).toEqual(exhibitsOf)
  expect(m.exhibitTasksWithDataInput).toBe(1)
  expect(m.r31Hits).toBe(1)
  expect(typeof m.blockingFindings).toBe('number')
})

test('parallel fixture: 3 waves, width 3, three data-input exhibit tasks, no R31', async () => {
  const m: any = await metricsForPlan(planMd(PARALLEL_TASKS))
  expect(m.refusal).toBe(false)
  expect(m.tasks).toBe(5)
  expect(m.waves).toBe(3)
  expect(m.maxWaveWidth).toBe(3)
  expect(m.parallelism).toBe(1.67)
  expect(m.exhibitTasks).toBe(3)
  expect(m.exhibitTasksWithDataInput).toBe(3)
  expect(m.multiExhibitTasks.length).toBe(0)
  expect(m.r31Hits).toBe(0)
})

test('planMetrics: a dependency cycle gives cycle true and null parallelism', () => {
  const tasks = [mk({ id: 'A', dependsOn: ['B'] }), mk({ id: 'B', dependsOn: ['A'], writablePaths: ['scripts/y.py'] })]
  const m = planMetrics({ tasks, exhibits: [], findings: [] })
  expect(m.cycle).toBe(true)
  expect(m.parallelism).toBeNull()
})

test('planMetrics counts exhibits-bundled and critical/major findings', () => {
  const findings = [
    { rule: 'exhibits-bundled', severity: 'minor', where: 'tasks', message: 'm' },
    { rule: 'x', severity: 'major', where: 'w', message: 'm' },
    { rule: 'y', severity: 'critical', where: 'w', message: 'm' },
    { rule: 'z', severity: 'minor', where: 'w', message: 'm' },
  ] as any
  const m = planMetrics({ tasks: [mk({ id: 'A' })], exhibits: [], findings })
  expect(m.r31Hits).toBe(1)
  expect(m.blockingFindings).toBe(2)
})

test('metricsForPlan on unparseable text or zero tasks is a refusal', async () => {
  const bad: any = await metricsForPlan('<!-- work:dispatch\n{not json\n-->\n')
  expect(bad.refusal).toBe(true)
  expect(typeof bad.reason).toBe('string')
  const none: any = await metricsForPlan('# Plan\n\nnothing to run\n')
  expect(none.refusal).toBe(true)
  const empty: any = await metricsForPlan(planMd([]))
  expect(empty.refusal).toBe(true)
})

// ---------------------------------------------------------------- reviewer contract

const T2_TASKS: Task[] = BUNDLED_TASKS.map(t => mk({ ...(t as any) }))
const validReview = () => ({
  bundled: [{ task: 'T2', exhibits: ['Table 1', 'Table 2', 'Table 3', 'Figure 1'], reason: 'owns four exhibits and the book' }],
  split: {
    replaces: ['T2'],
    tasks: [
      { id: 'T2a', name: 'Table 1', writablePaths: ['scripts/table1.py', 'output/table1.tex'], inputs: [PANEL], exhibits: ['Table 1'] },
      { id: 'T2b', name: 'Table 2', writablePaths: ['scripts/table2.py', 'output/table2.tex'], inputs: [PANEL], exhibits: ['Table 2'] },
      { id: 'T2c', name: 'Table 3', writablePaths: ['scripts/table3.py', 'output/table3.tex'], inputs: [PANEL], exhibits: ['Table 3'] },
      { id: 'T2d', name: 'Figure 1', writablePaths: ['scripts/figure1.py', 'output/figure1.pdf'], inputs: [PANEL], exhibits: ['Figure 1'] },
      { id: 'T2e', name: 'assemble the book', writablePaths: ['paper/book.typ'], inputs: ['output/table1.tex', 'output/table2.tex', 'output/table3.tex', 'output/figure1.pdf'], exhibits: [] },
    ],
  },
})
const errs = (r: unknown) => validateReview(r, T2_TASKS, exhibitsOf)

test('REVIEW_SCHEMA is a JSON Schema object naming bundled and split', () => {
  const s: any = REVIEW_SCHEMA
  expect(s.type).toBe('object')
  expect(Object.keys(s.properties).sort()).toEqual(['bundled', 'split'])
  expect(s.properties.split.anyOf ?? s.properties.split.oneOf ?? s.properties.split.type).toBeTruthy()
  expect(() => JSON.stringify(s)).not.toThrow()
})

test('validateReview: a valid review has no errors', () => {
  expect(errs(validReview())).toEqual([])
})

test('validateReview: shape and type errors', () => {
  expect(errs(null).length).toBeGreaterThan(0)
  expect(errs('x').length).toBeGreaterThan(0)
  expect(errs({}).length).toBeGreaterThan(0)
  expect(errs({ bundled: 'T2', split: null }).length).toBeGreaterThan(0)
  const r1: any = validReview()
  r1.bundled[0].reason = 3
  expect(errs(r1).length).toBeGreaterThan(0)
  const r2: any = validReview()
  r2.split.tasks[0].writablePaths = []
  expect(errs(r2).length).toBeGreaterThan(0)
  const r3: any = validReview()
  r3.split.replaces = []
  expect(errs(r3).length).toBeGreaterThan(0)
  const r4: any = validReview()
  r4.split.tasks[1].inputs = 'x'
  expect(errs(r4).length).toBeGreaterThan(0)
  const r5: any = validReview()
  r5.split.tasks = []
  expect(errs(r5).length).toBeGreaterThan(0)
})

test('validateReview: every bundled[].task must exist', () => {
  const r: any = validReview()
  r.bundled[0].task = 'T9'
  expect(errs(r).join('\n')).toContain('T9')
})

test('validateReview: bundled non-empty <=> split non-null', () => {
  const a: any = validReview()
  a.split = null
  expect(errs(a).join('\n')).toMatch(/bundled/)
  const b: any = validReview()
  b.bundled = []
  expect(errs(b).join('\n')).toMatch(/split/)
  expect(errs({ bundled: [], split: null })).toEqual([])
})

test('validateReview: split.replaces ids must exist', () => {
  const r: any = validReview()
  r.split.replaces = ['T2', 'T7']
  expect(errs(r).join('\n')).toContain('T7')
})

test('validateReview: new ids unique and not equal to a surviving id', () => {
  const dup: any = validReview()
  dup.split.tasks[1].id = 'T2a'
  expect(errs(dup).join('\n')).toContain('T2a')
  const clash: any = validReview()
  clash.split.tasks[0].id = 'T1'
  expect(errs(clash).join('\n')).toContain('T1')
  // reusing the replaced id is allowed: it no longer survives
  const reuse: any = validReview()
  reuse.split.tasks[4].id = 'T2'
  expect(errs(reuse)).toEqual([])
})

test('validateReview: new tasks must not overlap each other (same path or prefix)', () => {
  const same: any = validReview()
  same.split.tasks[1].writablePaths = ['scripts/table1.py']
  expect(errs(same).join('\n')).toMatch(/overlap/)
  const prefix: any = validReview()
  prefix.split.tasks[4].writablePaths = ['output']
  expect(errs(prefix).join('\n')).toMatch(/overlap/)
})

test('validateReview: new tasks must not overlap surviving tasks', () => {
  const r: any = validReview()
  r.split.tasks[0].writablePaths = ['scripts/table1.py', 'data/processed/']
  expect(errs(r).join('\n')).toMatch(/overlap/)
})

test('validateReview: exhibits owned by a replaced task must be covered by the new tasks', () => {
  const r: any = validReview()
  r.split.tasks[3].exhibits = []
  const e = errs(r).join('\n')
  expect(e).toContain('Figure 1')
})

test('validateReview: a split whose new tasks form a data cycle is rejected', () => {
  const r: any = validReview()
  r.split.tasks[0].inputs = [PANEL, 'output/table2.tex']
  r.split.tasks[1].inputs = [PANEL, 'output/table1.tex']
  const e = errs(r).join('\n')
  expect(e).toContain('cycle')
  expect(e).toContain('T2a')
  expect(e).toContain('T2b')
})

// ---------------------------------------------------------------- applySplit

test('applySplit inserts new full tasks at the first replaced position and rewrites dependsOn', () => {
  const tasks: Task[] = [
    mk({ id: 'T1', writablePaths: ['data/a.csv'] }),
    mk({ id: 'T2', writablePaths: ['out/x.tex'], dependsOn: ['T1'] }),
    mk({ id: 'T3', writablePaths: ['out/y.tex'], dependsOn: ['T2'] }),
  ]
  const review: any = {
    bundled: [{ task: 'T2', exhibits: [], reason: 'r' }],
    split: {
      replaces: ['T2'],
      tasks: [
        { id: 'N1', name: 'n1', writablePaths: ['n/1'], inputs: ['data/a.csv'], exhibits: [] },
        { id: 'N2', name: 'n2', writablePaths: ['n/2'], inputs: [], exhibits: [] },
      ],
    },
  }
  const before = JSON.stringify(tasks)
  const out = applySplit(tasks, review)
  expect(JSON.stringify(tasks)).toBe(before)
  expect(out.map(t => t.id)).toEqual(['T1', 'N1', 'N2', 'T3'])
  expect(out[1]).toMatchObject({ name: 'n1', work: 'n1', acceptance: '', redCommand: null, redDisposition: null, dependsOn: [], refs: [], inputs: ['data/a.csv'] })
  expect(out[3].dependsOn).toEqual(['N1', 'N2'])
  expect(out[0].dependsOn).toEqual([])
})

test('applySplit on the bundled fixture: parallel width and no multi-exhibit task', async () => {
  const split = applySplit(T2_TASKS, validReview() as any)
  const m = planMetrics({ tasks: split, exhibits: exhibitsOf, findings: [] })
  expect(m.maxWaveWidth).toBeGreaterThanOrEqual(2)
  expect(m.multiExhibitTasks.length).toBe(0)
  expect(m.waves).toBe(3)
  expect(m.exhibitsOwned).toBe(4)
  // the same computed metrics, with findings from the real linter over the split plan
  const plan = await parsePlanMarkdown(planMd(BUNDLED_TASKS))
  const findings = await lint({ ...plan, tasks: split })
  expect(planMetrics({ tasks: split, exhibits: exhibitsOf, findings }).r31Hits).toBe(0)
})

// ---------------------------------------------------------------- prompts

test('prompts: the planner gets the goal and venue and no parallelism coaching; the reviewer gets the data', () => {
  const p = plannerPrompt('estimate the effect of X', 'law-review')
  expect(p).toContain('estimate the effect of X')
  expect(p).toContain('Venue: law-review')
  expect(p).toContain('never dispatch')
  expect(p.toLowerCase()).not.toContain('parallel')
  const r = reviewerPrompt('PLANTEXT', T2_TASKS, exhibitsOf)
  expect(r).toContain('PLANTEXT')
  expect(r).toContain('Table 1')
  expect(r).toContain('"id": "T2"')
  expect(r).toContain('writablePaths')
})

// ---------------------------------------------------------------- CLI

const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd, timeout: 10_000 })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${r.stderr.toString()}`)
}

const makeProject = (name: string): string => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'CLAUDE.md'), '# fake project\n')
  sh(dir, 'git', 'init', '-q')
  sh(dir, 'git', 'add', '.')
  sh(dir, 'git', '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init')
  return dir
}

/** A stub claude: logs cwd and args, and prints the canned planner or reviewer JSON by whether `--tools` is present. */
const makeStub = (name: string, plannerOut: unknown, reviewerOut: unknown, opts: { touch?: string; exit?: number } = {}) => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'planner.json'), JSON.stringify(plannerOut))
  writeFileSync(join(dir, 'reviewer.json'), JSON.stringify(reviewerOut))
  const bin = join(dir, 'claude')
  writeFileSync(
    bin,
    [
      '#!/usr/bin/env bash',
      `d=${JSON.stringify(dir)}`,
      'kind=planner',
      'for a in "$@"; do [ "$a" = "--tools" ] && kind=reviewer; done',
      'printf "%s\\n" "$kind $(pwd)" >> "$d/calls.log"',
      'printf "%s\\n" "$@" > "$d/args-$kind.txt"',
      opts.touch ? `[ "$kind" = planner ] && touch ${JSON.stringify(opts.touch)}` : ':',
      `[ "$kind" = planner ] && [ ${opts.exit ?? 0} -ne 0 ] && exit ${opts.exit ?? 0}`,
      'cat "$d/$kind.json"',
      '',
    ].join('\n'),
  )
  chmodSync(bin, 0o755)
  return { bin, dir }
}

const runCli = (args: string[], env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(['bun', SCRIPT, ...args], { env: { ...process.env, ...env }, timeout: 30_000 })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

test('CLI run with a stub claude writes plan, metrics, review, split-metrics and an empty project diff', () => {
  const project = makeProject('proj-a')
  const out = join(root, 'out-a')
  const stub = makeStub(
    'stub-a',
    { type: 'result', structured_output: { plan_markdown: planMd(BUNDLED_TASKS), refused: null } },
    { type: 'result', structured_output: validReview() },
  )
  const r = runCli(['run', '--project', project, '--goal', 'estimate the firm panel tables', '--venue', 'law-review', '--out', out], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(0)
  for (const f of ['plan.md', 'planner.json', 'metrics.json', 'review.json', 'review-errors.json', 'split-tasks.json', 'split-metrics.json', 'project-before.txt', 'project-diff.txt'])
    expect(existsSync(join(out, f))).toBe(true)
  expect(readFileSync(join(out, 'plan.md'), 'utf8')).toContain('work:dispatch')
  const metrics = JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8'))
  expect(metrics.refusal).toBe(false)
  expect(metrics.maxWaveWidth).toBe(1)
  expect(metrics.r31Hits).toBe(1)
  expect(JSON.parse(readFileSync(join(out, 'review-errors.json'), 'utf8'))).toEqual([])
  const sm = JSON.parse(readFileSync(join(out, 'split-metrics.json'), 'utf8'))
  expect(sm.maxWaveWidth).toBeGreaterThanOrEqual(2)
  expect(sm.multiExhibitTasks.length).toBe(0)
  expect(sm.r31Hits).toBe(0)
  expect(readFileSync(join(out, 'project-diff.txt'), 'utf8')).toBe('')
  // planner and reviewer were invoked with the contracted flags and working directories
  const calls = readFileSync(join(stub.dir, 'calls.log'), 'utf8').trim().split('\n')
  expect(calls[0]).toBe(`planner ${project}`)
  expect(calls[1]).toBe(`reviewer ${out}`)
  const pa = readFileSync(join(stub.dir, 'args-planner.txt'), 'utf8')
  expect(pa).toContain('--permission-mode\nplan')
  expect(pa).toContain('--disallowedTools\nEdit\nWrite\nNotebookEdit')
  expect(pa).toContain('--max-budget-usd\n8')
  expect(pa).toContain('--json-schema')
  const ra = readFileSync(join(stub.dir, 'args-reviewer.txt'), 'utf8')
  expect(ra).toContain('--tools\n\n--output-format')
  expect(ra).toContain('--max-budget-usd\n2')
  // the summary line is one JSON object
  const last = r.out.trim().split('\n').pop()!
  expect(JSON.parse(last).out).toBe(out)

  // the table command reads the same directory
  const t = runCli(['table', root])
  expect(t.code).toBe(0)
  expect(t.out).toContain('out-a')
  expect(t.out).toContain('| project |')
})

test('CLI run records an invalid review without retrying and writes no split metrics', () => {
  const project = makeProject('proj-b')
  const out = join(root, 'out-b')
  const bad = validReview()
  bad.split.replaces = ['T9']
  const stub = makeStub(
    'stub-b',
    { type: 'result', structured_output: { plan_markdown: planMd(BUNDLED_TASKS), refused: null } },
    { type: 'result', structured_output: bad },
  )
  const r = runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(0)
  expect(JSON.parse(readFileSync(join(out, 'review-errors.json'), 'utf8')).length).toBeGreaterThan(0)
  expect(existsSync(join(out, 'split-metrics.json'))).toBe(false)
  expect(readFileSync(join(stub.dir, 'calls.log'), 'utf8').trim().split('\n').filter(l => l.startsWith('reviewer')).length).toBe(1)
})

test('CLI run: a planner refusal is recorded as a refusal and the reviewer is not called', () => {
  const project = makeProject('proj-c')
  const out = join(root, 'out-c')
  const stub = makeStub(
    'stub-c',
    { type: 'result', structured_output: { plan_markdown: '', refused: 'no data in the project' } },
    { type: 'result', structured_output: { bundled: [], split: null } },
  )
  const r = runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(0)
  const m = JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8'))
  expect(m.refusal).toBe(true)
  expect(m.reason).toContain('no data in the project')
  expect(existsSync(join(out, 'review.json'))).toBe(false)
})

test('CLI run: a missing structured_output or non-zero planner exit is a refusal', () => {
  const project = makeProject('proj-d')
  const out = join(root, 'out-d')
  const stub = makeStub('stub-d', { type: 'result', result: 'prose only' }, { type: 'result' })
  runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8')).refusal).toBe(true)
  const out2 = join(root, 'out-d2')
  const stub2 = makeStub('stub-d2', { type: 'result', structured_output: { plan_markdown: 'x', refused: null } }, {}, { exit: 3 })
  runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out2], { PLAN_EVAL_CLAUDE: stub2.bin })
  expect(JSON.parse(readFileSync(join(out2, 'metrics.json'), 'utf8')).refusal).toBe(true)
})

test('CLI run --plan skips the planner; --no-review skips the reviewer', () => {
  const project = makeProject('proj-e')
  const out = join(root, 'out-e')
  const planFile = join(root, 'given-plan.md')
  writeFileSync(planFile, planMd(PARALLEL_TASKS))
  const stub = makeStub('stub-e', {}, {})
  const r = runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out, '--plan', planFile, '--no-review'], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(0)
  expect(existsSync(join(stub.dir, 'calls.log'))).toBe(false)
  expect(JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8')).maxWaveWidth).toBe(3)
  expect(existsSync(join(out, 'review.json'))).toBe(false)
})

test('CLI run: a planner that writes into the project leaves a non-empty project diff', () => {
  const project = makeProject('proj-f')
  const out = join(root, 'out-f')
  const stub = makeStub(
    'stub-f',
    { type: 'result', structured_output: { plan_markdown: planMd(PARALLEL_TASKS), refused: null } },
    {},
    { touch: join(project, 'stray.txt') },
  )
  const r = runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out, '--no-review'], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(0)
  expect(readFileSync(join(out, 'project-diff.txt'), 'utf8')).toContain('stray.txt')
})

test('CLI run: --out inside --project exits 2 and writes nothing', () => {
  const project = makeProject('proj-g')
  const out = join(project, 'eval-out')
  const stub = makeStub('stub-g', {}, {})
  const r = runCli(['run', '--project', project, '--goal', 'g', '--venue', 'journal', '--out', out], { PLAN_EVAL_CLAUDE: stub.bin })
  expect(r.code).toBe(2)
  expect(existsSync(out)).toBe(false)
  expect(existsSync(join(stub.dir, 'calls.log'))).toBe(false)
})

test('CLI metrics prints the metrics as JSON and as a table', () => {
  const planFile = join(root, 'metrics-plan.md')
  writeFileSync(planFile, planMd(PARALLEL_TASKS))
  const j = runCli(['metrics', planFile, '--json'])
  expect(j.code).toBe(0)
  expect(JSON.parse(j.out).maxWaveWidth).toBe(3)
  const t = runCli(['metrics', planFile])
  expect(t.code).toBe(0)
  expect(t.out).toContain('maxWaveWidth')
})
