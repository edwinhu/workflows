#!/usr/bin/env bun
// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the task rows and lenses here are INPUT to
// the linter under test, and several omit refs precisely so a test can assert the linter
// catches that. Declaring refs on them would delete the case.
/**
 * plan-lint.test.ts — every TIER 1 rule, pinned to a minimal plan that exhibits it and one that
 * does not.
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-lint.test.ts
 *   (absolute or ./-prefixed — a bare relative path is read as a NAME FILTER and exits 1 having
 *   matched nothing, which is byte-identical to a real failure.)
 *
 * A rule that cannot be stated as "these inputs, that verdict, no judgement" does not belong in
 * tier 1. If a test here needs a repo to pass, the rule is tier 2 and is in the wrong file.
 */
import { test, expect, setDefaultTimeout } from 'bun:test'
import { lint, parseArgs, parseMarkdown, type Plan } from './plan-lint.ts'

// Tests in this file drive work-dispatch.sh as a real bash subprocess. Bun's 5s per-test default
// is a budget for that subprocess plus whatever else the machine is doing, so under parallel load
// these go red at exactly [5000.xx ms] — contention reported as a defect in the code under test.
// 60s does not hide a hang (a hang never returns and is caught by any finite ceiling); it stops
// standing in for a latency budget this suite never had. Set per file because bun 1.4.0 ignores
// `[test] timeout` in bunfig.toml and applies a preload's setDefaultTimeout to the first file only.
setDefaultTimeout(120_000)

const base = (over: Partial<Plan> = {}): Plan => ({
  tasks: [],
  mechanicalChecks: [],
  lens: null,
  successCriteria: [],
  verification: [],
  testFirst: {},
  source: 'json',
  ...over,
})

const task = (over: Partial<Plan['tasks'][0]> = {}) => ({
  id: 'T1',
  name: 'task',
  work: 'do the thing',
  writablePaths: ['src/'],
  acceptance: '`bash scripts/check.sh` exits 0',
  redCommand: 'bash scripts/check.sh',
  dependsOn: [],
  refs: [],
  ...over,
})

const rules = async (p: Plan) => (await lint(p)).map(f => f.rule)

// ---------------------------------------------------------------- scaffoldPaths

// scaffoldPaths is a hole in the write guard: it lets the main thread author a path a task also
// owns, which is the only way a stub can exist before wave 1. A scaffold as wide as the task is
// that hole with a declaration wrapped round it.
test('a scaffold naming one stub inside a wider writable surface is fine', async () => {
  const p = base({ tasks: [task({ writablePaths: ['src/'] })], scaffoldPaths: ['src/stub.py'] })
  expect(await rules(p)).not.toContain('scaffold-swallows-task')
})

test("a scaffold covering the task's whole writable surface is a blanket disarm", async () => {
  const p = base({ tasks: [task({ writablePaths: ['src/'] })], scaffoldPaths: ['src/'] })
  expect(await rules(p)).toContain('scaffold-swallows-task')
  expect((await lint(p)).find(f => f.rule === 'scaffold-swallows-task')!.severity).toBe('major')
})

test('a plan declaring no scaffoldPaths fires nothing', async () => {
  expect(await rules(base({ tasks: [task()] }))).not.toContain('scaffold-swallows-task')
})

test('parseArgs carries scaffoldPaths through from the dispatch block', () => {
  expect(parseArgs({ tasks: [], scaffoldPaths: ['a/b.py', 7] }).scaffoldPaths).toEqual(['a/b.py'])
})

// ---------------------------------------------------------------- acceptance clauses

test('acceptance clause with no command is flagged', async () => {
  const p = base({ tasks: [task({ acceptance: 'the usage text documents the flag' })] })
  expect(await rules(p)).toContain('acceptance-clause-uncommanded')
})

test('acceptance clause naming a bare script path counts as commanded', async () => {
  const p = base({ tasks: [task({ acceptance: '`scripts/assert-x.sh` exits 0' })] })
  expect(await rules(p)).not.toContain('acceptance-clause-uncommanded')
})

test('each uncommanded clause is reported separately', async () => {
  const p = base({
    tasks: [task({ acceptance: 'usage text documents it; the banner is renamed; `bun test` passes' })],
  })
  expect((await rules(p)).filter(r => r === 'acceptance-clause-uncommanded')).toHaveLength(2)
})

// ---------------------------------------------------------------- red gates

test('missing redCommand is flagged', async () => {
  expect(await rules(base({ tasks: [task({ redCommand: null })] }))).toContain('redcommand-missing')
})

test('existence-only redCommand is flagged — satisfiable by touch', async () => {
  for (const rc of ['test -x scripts/a.sh', 'ls scripts/a.sh scripts/b.sh', 'stat scripts/a.sh'])
    expect(await rules(base({ tasks: [task({ redCommand: rc })] }))).toContain('redcommand-existence-only')
})

test('a behavioural redCommand is not flagged as existence-only', async () => {
  const p = base({ tasks: [task({ redCommand: 'bash scripts/assert-x.sh' })] })
  expect(await rules(p)).not.toContain('redcommand-existence-only')
})

test('shell operators outside a bash -c wrapper are flagged', async () => {
  const p = base({ tasks: [task({ redCommand: 'bun test && bunx tsc --noEmit' })] })
  expect(await rules(p)).toContain('gate-shell-operator')
})

test('a bash -c wrapper is NOT an exemption — workflow.js refuses the operator either way', async () => {
  const p = base({ tasks: [task({ redCommand: "bash -c 'cd /r && bun test'" })] })
  expect(await rules(p)).toContain('gate-shell-operator')
})

test('every character workflow.js rejects is flagged, so tier 1 and arg-validation agree', async () => {
  for (const rc of [
    'bun test; true', 'bun test & true', 'bun test | cat', 'bun test `x`', 'bun test $X',
    'bun test > /tmp/o', 'bun test < /tmp/i', 'bun test (x)', 'bun test {x}', 'bun test\ntrue',
  ])
    expect(await rules(base({ tasks: [task({ redCommand: rc })] }))).toContain('gate-shell-operator')
})

// ---------------------------------------------------------------- regex-over-escaped

// 2026-10-23, run 1023-slides-05-sec-review2: the DECODED acceptanceCmd carried two backslashes
// before `b` inside single quotes, so grep -E saw a literal backslash and could never match.
const INCIDENT = String.raw`bash /x/check.sh --course /c 2>&1 | awk '/^=== check:/{ran=1} END{exit !ran}' && grep -qE 'TM line 14(4(7[6-9]|[89][0-9])|5[0-4][0-9])\\b' /c/slides/05-sec/01.typ`
const overEscaped = async (cmd: string, field: 'acceptanceCmd' | 'redCommand' = 'acceptanceCmd') =>
  (await lint(base({ tasks: [task({ [field]: cmd })] }))).filter(f => f.rule === 'regex-over-escaped')

test('the incident acceptanceCmd fires MAJOR, naming JSON over-escaping and the single-backslash fix', async () => {
  const found = await overEscaped(INCIDENT)
  expect(found).toHaveLength(1)
  expect(found[0].severity).toBe('major')
  expect(found[0].message).toMatch(/json\.dumps/)
  expect(found[0].message).toMatch(/literal backslash/)
  expect(found[0].message).toMatch(/\\b/)
})

test('parseArgs carries acceptanceCmd, so the rule reaches a dispatched args file', async () => {
  const p = parseArgs({ tasks: [{ id: 'T1', writablePaths: ['src/'], redCommand: 'bash scripts/check.sh', acceptanceCmd: INCIDENT }] })
  expect((await lint(p)).map(f => f.rule)).toContain('regex-over-escaped')
})

test('a redCommand running rg with a doubled `\\d` fires too', async () => {
  expect(await overEscaped(String.raw`rg -q '\\d+ passed' tests`, 'redCommand')).toHaveLength(1)
})

test('regex-over-escaped stays silent on the correct and the unrelated forms', async () => {
  for (const cmd of [
    String.raw`grep -qE 'TM line 14\b' /c/01.typ`,             // the single-backslash fix
    String.raw`grep -qE "TM line 14\\b" /c/01.typ`,            // bash turns "\\" into one backslash
    String.raw`printf 'a\\nb\\b' > /dev/null`,                 // not grep or rg
    String.raw`grep -q 'TM line 14\\b' /c/01.typ`,             // no E/P flag: not an ERE/PCRE pattern
    String.raw`grep -qF 'C:\\bin' /c/paths.txt`,               // fixed string
    String.raw`grep -E 'a\\(b' /c/x`,                           // doubled backslash, no escape letter
  ])
    expect(await overEscaped(cmd)).toEqual([])
})

test('relative gate path is flagged only when mechanical checks cd absolute', async () => {
  const t = [task({ redCommand: 'bash scripts/a.sh' })]
  expect(await rules(base({ tasks: t }))).not.toContain('redcommand-relative-path')
  const withCd = base({ tasks: t, mechanicalChecks: [{ name: 'm', cmd: "bash -c 'cd /repo && bun test'" }] })
  expect(await rules(withCd)).toContain('redcommand-relative-path')
})

// ---------------------------------------------------------------- task graph

test('a task that gates on an assertion script it writes is self-gating', async () => {
  const p = base({
    tasks: [
      task({
        id: 'A',
        work: 'create `scripts/assert-x.sh`',
        writablePaths: ['scripts/'],
        redCommand: 'bash scripts/assert-x.sh',
      }),
    ],
  })
  expect(await rules(p)).toContain('self-gating-task')
})

test('running source the task itself wrote is NOT self-gating — that is the point of a red gate', async () => {
  const p = base({
    tasks: [task({ work: 'new `src/cli.ts`', writablePaths: ['src/'], redCommand: 'bun run src/cli.ts providers' })],
  })
  expect(await rules(p)).not.toContain('self-gating-task')
})

test('a gate on another task’s artifact with no dependsOn edge is flagged', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], redCommand: 'true' }),
      task({ id: 'B', redCommand: 'bash scripts/assert-x.sh', acceptance: '`bash scripts/assert-x.sh` exits 0' }),
    ],
  })
  expect(await rules(p)).toContain('dependson-missing')
})

test('declaring the dependsOn edge clears it', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], redCommand: 'true' }),
      task({ id: 'B', dependsOn: ['A'], redCommand: 'bash scripts/assert-x.sh', acceptance: '`bash scripts/assert-x.sh` exits 0' }),
    ],
  })
  expect(await rules(p)).not.toContain('dependson-missing')
})

test('unordered tasks writing overlapping paths are flagged', async () => {
  const p = base({
    tasks: [task({ id: 'A', writablePaths: ['src/'] }), task({ id: 'B', writablePaths: ['src/cli.ts'] })],
  })
  expect(await rules(p)).toContain('writable-paths-overlap')
})

test('a dependsOn chain makes overlapping paths legal — they cannot share a wave', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', writablePaths: ['src/'] }),
      task({ id: 'B', writablePaths: ['src/cli.ts'], dependsOn: ['A'] }),
    ],
  })
  expect(await rules(p)).not.toContain('writable-paths-overlap')
})

test('transitive ordering counts as ordering', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', writablePaths: ['src/'] }),
      task({ id: 'B', writablePaths: ['lib/'], dependsOn: ['A'] }),
      task({ id: 'C', writablePaths: ['src/cli.ts'], dependsOn: ['B'] }),
    ],
  })
  expect(await rules(p)).not.toContain('writable-paths-overlap')
})

// ---------------------------------------------------------------- the lens (one, per the one-lens gate)

test('a review lens with no severity is decorative and is flagged', async () => {
  const p = base({ tasks: [task()], lens: { key: 'lens', text: 'judge whether the thing is right' } })
  expect(await rules(p)).toContain('lens-missing-severity')
})

test('a review lens stating a severity is clean', async () => {
  const p = base({ tasks: [task()], lens: { key: 'lens', text: 'judge it. MAJOR; CRITICAL if X' } })
  expect(await rules(p)).not.toContain('lens-missing-severity')
})

test('a review lens stating its severity in the schema\'s own lowercase is clean', async () => {
  const p = base({ tasks: [task()], lens: { key: 'lens', text: 'judge it. `major` at minimum, `critical` where X' } })
  expect(await rules(p)).not.toContain('lens-missing-severity')
})

test('a lens declared with no condition at all is flagged', async () => {
  const p = base({ tasks: [task()], lens: { key: 'lens', text: '   ' } })
  expect(await rules(p)).toContain('lens-missing-condition')
})

// An ABSENT lens is legal: work supplies a default prompt, so declaring none is a choice. Flagging it
// would make every plan that relies on the default fail its own Tier 1 gate.
test('a plan declaring no lens raises neither lens rule', async () => {
  const p = base({ tasks: [task()], lens: null })
  expect(await rules(p)).not.toContain('lens-missing-condition')
  expect(await rules(p)).not.toContain('lens-missing-severity')
})

// R9/R10 read `args.lens.prompt` — the single lens object, not an array of them.
test('R9/R10 grade args.lens.prompt', async () => {
  const noSeverity = parseArgs({
    tasks: [{ id: 'A', work: 'w', writablePaths: ['src/'], acceptance: '`bun test` passes', redCommand: 'bun test' }],
    lens: { prompt: 'judge the deliverable against the approved plan', refs: [] },
  })
  expect(noSeverity.lens!.text).toBe('judge the deliverable against the approved plan')
  expect(await rules(noSeverity)).toContain('lens-missing-severity')

  const withSeverity = parseArgs({
    tasks: [{ id: 'A', work: 'w', writablePaths: ['src/'], acceptance: '`bun test` passes', redCommand: 'bun test' }],
    lens: { prompt: 'judge the deliverable. MAJOR at minimum, CRITICAL where it is unreachable', refs: [] },
  })
  expect(await rules(withSeverity)).not.toContain('lens-missing-severity')
})

// The retired array supplies NO lens: workflow.js refuses that arg outright, so the loud failure is
// there rather than in a lint rule that would have to guess which of the entries was meant.
test('the retired reviewLenses array yields no lens and no lens findings', async () => {
  const p = parseArgs({
    tasks: [{ id: 'A', work: 'w', writablePaths: ['src/'], acceptance: '`bun test` passes', redCommand: 'bun test' }],
    reviewLenses: [{ key: 'k', prompt: 'judge it' }],
  })
  expect(p.lens).toBeNull()
  expect(await rules(p)).not.toContain('lens-missing-severity')
})

// ---------------------------------------------------------------- the Run-sizing lens label

const runSizingPlan = (line: string) =>
  ['# Plan', '', '## Run sizing', '', '```', line, 'Mechanical checks: tests — `bun test`', '```', ''].join('\n')

test('the Run-sizing parser accepts `Review lens:` and grades the whole line as the condition', async () => {
  const p = parseMarkdown(runSizingPlan('Review lens: deliverable vs the approved plan — MAJOR at minimum'))
  expect(p.lens).not.toBeNull()
  expect(p.lens!.text).toContain('deliverable vs the approved plan')
  expect(await rules(base({ tasks: [task()], lens: p.lens }))).not.toContain('lens-missing-severity')
})

test('`Review lens:` prose with no severity is flagged rather than silently discarded', async () => {
  const p = parseMarkdown(runSizingPlan('Review lens: judge the deliverable against the approved plan'))
  expect(p.lens).not.toBeNull()
  expect(await rules(base({ tasks: [task()], lens: p.lens }))).toContain('lens-missing-severity')
})

// The old label still parses: a plan written against the previous spine lints instead of losing its
// lens, which would read as "no lens declared" and raise nothing at all.
test('the legacy `Review lenses:` label still parses to the one lens', () => {
  const p = parseMarkdown(runSizingPlan('Review lenses: gate-integrity, spine-fidelity'))
  expect(p.lens).not.toBeNull()
  expect(p.lens!.text).toContain('gate-integrity')
})

test('a plan with no Run-sizing lens line declares no lens', () => {
  const p = parseMarkdown(runSizingPlan('Mechanical checks: tests — `bun test`'))
  expect(p.lens).toBeNull()
})

// ---------------------------------------------------------------- document-level

test('a success criterion naming an artifact no task touches is flagged', async () => {
  const p = base({ tasks: [task()], successCriteria: ['the live map `uidmap.ts` is still opened'] })
  expect(await rules(p)).toContain('criterion-unmapped')
})

test('a stated count that disagrees with the enumeration is flagged', async () => {
  const p = base({
    tasks: [task()],
    verification: ['All four B0 scripts — `a.sh`, `b.sh`, `c.sh`, `d.sh`, `e.sh`'],
  })
  expect(await rules(p)).toContain('count-mismatch')
})

test('a trailing "plus" addition does not count against the stated number', async () => {
  const p = base({
    tasks: [task()],
    verification: ['All four B0 scripts — `a.sh`, `b.sh`, `c.sh`, `d.sh` — plus `extra.sh`'],
  })
  expect(await rules(p)).not.toContain('count-mismatch')
})

test('table and Test-first block declaring different gates is flagged', async () => {
  const p = base({ tasks: [task({ id: 'T1', redCommand: 'bash scripts/a.sh' })], testFirst: { T1: 'bash scripts/b.sh' } })
  expect(await rules(p)).toContain('redcommand-disagreement')
})

test('an elided Test-first entry is not compared', async () => {
  const p = base({ tasks: [task({ id: 'T1', redCommand: 'ls a.sh b.sh c.sh' })], testFirst: { T1: 'ls a.sh …' } })
  expect(await rules(p)).not.toContain('redcommand-disagreement')
})

// ---------------------------------------------------------------- parsing

test('markdown table cells keep escaped pipes inside code spans', () => {
  const md = [
    '| id | name | work | writable paths | acceptance | redCommand | refs | dependsOn |',
    '|---|---|---|---|---|---|---|---|',
    '| B1 | seam | add `x(t: string \\| null)` | `src/` | `bun test` passes | `bun test` | `[]` | B0 |',
  ].join('\n')
  const p = parseMarkdown(md)
  expect(p.tasks).toHaveLength(1)
  expect(p.tasks[0].work).toContain('string | null')
  expect(p.tasks[0].dependsOn).toEqual(['B0'])
})

test('a work args object parses to the same model as a plan file', () => {
  const p = parseArgs({
    tasks: [{ id: 'A', work: 'w', writablePaths: ['src/'], acceptance: 'a', redCommand: 'bun test' }],
    mechanicalChecks: [{ name: 'tests', cmd: 'bun test' }],
    lens: { prompt: 'p', refs: [] },
  })
  expect(p.tasks[0].id).toBe('A')
  expect(p.tasks[0].dependsOn).toEqual([])
  expect(p.mechanicalChecks[0].name).toBe('tests')
  expect(p.lens).toEqual({ key: 'lens', text: 'p' })
})

test('a clean plan produces no findings at all', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], acceptance: '`bun test tests/scaffold.test.ts` passes', redCommand: 'bun test tests/scaffold.test.ts' }),
      task({ id: 'B', dependsOn: ['A'], writablePaths: ['src/'], acceptance: '`bash scripts/assert-x.sh` exits 0', redCommand: 'bash scripts/assert-x.sh' }),
    ],
    lens: { key: 'lens', text: 'a condition. MAJOR' },
  })
  expect(await lint(p)).toEqual([])
})

// ---------------------------------------------------------------- FP fixes (measured 2026-08-13)

test('a clause a mechanical check already runs is not "uncommanded"', async () => {
  const p = base({
    tasks: [task({ acceptance: 'all pre-existing tests pass' })],
    mechanicalChecks: [{ name: 'tests', cmd: "bash -c 'cd /r && bun test'" }],
  })
  expect(await rules(p)).not.toContain('acceptance-clause-uncommanded')
})

test('the same clause IS flagged when no mechanical check covers it', async () => {
  const p = base({ tasks: [task({ acceptance: 'all pre-existing tests pass' })] })
  expect(await rules(p)).toContain('acceptance-clause-uncommanded')
})

test('multi-sentence acceptance splits on sentences — a mid-sentence `;` is punctuation', async () => {
  const p = base({
    tasks: [
      task({
        acceptance:
          'All five exist and `bash -n` passes on each. `bash scripts/a.sh` exits 0 at HEAD; the rest is the verifier’s job.',
      }),
    ],
  })
  // Two sentences, both carrying a command — the trailing prose is not a third requirement.
  expect(await rules(p)).not.toContain('acceptance-clause-uncommanded')
})

test('acceptance-clause-uncommanded is advisory — deciding whether prose states a requirement is a judgement', async () => {
  const p = base({ tasks: [task({ acceptance: 'the usage text documents the flag' })] })
  const f = (await lint(p)).find(x => x.rule === 'acceptance-clause-uncommanded')
  expect(f?.severity).toBe('minor')
})

test('the rules that DO block are the unambiguous ones', async () => {
  const p = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], redCommand: 'test -x scripts/assert-x.sh', acceptance: '`bash scripts/assert-x.sh` exits 0' }),
    ],
  })
  const blocking = (await lint(p)).filter(f => f.severity !== 'minor').map(f => f.rule)
  expect(blocking).toContain('redcommand-existence-only')
  expect(blocking).toContain('self-gating-task')
})

// ---------------------------------------------------------------- work accretion
// A round's amendment REPLACES the work cell; it does not append to it. Two round markers in one
// cell is the append, and the implementer is then handed every superseded instruction alongside the
// live one. Decidable from the cell alone — no plan history needed.

test('a work cell carrying two round markers is MAJOR', async () => {
  const p = base({ tasks: [task({ work: 'build the thing. ROUND 2 — also fix x. ROUND 3 — and y.' })] })
  const f = (await lint(p)).find(x => x.rule === 'work-accretion')
  expect(f?.severity).toBe('major')
  expect(f?.message).toContain('3')
})

test('a work cell carrying one round marker is silent — that is a replacement', async () => {
  const p = base({ tasks: [task({ work: 'build the thing. ROUND 2 — do it this way instead.' })] })
  expect(await rules(p)).not.toContain('work-accretion')
})

test('a work cell carrying no round marker is silent', async () => {
  expect(await rules(base({ tasks: [task()] }))).not.toContain('work-accretion')
})

test('the mixed-case dashed form counts, and ordinary prose about rounds does not', async () => {
  const dashed = base({ tasks: [task({ work: 'x. Round 2 — do a. Round 3 — do b.' })] })
  expect(await rules(dashed)).toContain('work-accretion')
  const prose = base({ tasks: [task({ work: 'the loop takes 2 rounds; round 3 is the cap and round 4 refuses' })] })
  expect(await rules(prose)).not.toContain('work-accretion')
})

// ------------------------------------------------- the rules, through work-dispatch.sh

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, chmodSync, readFileSync } from 'node:fs'

/**
 * work-dispatch.sh EXECUTES every task's `redCommand` before dispatching and refuses one that
 * could not run, so a fixture reaching that script needs a real, genuinely-red script to name.
 */
function redScript(dir: string) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  const p = join(dir, 'scripts', 'check.sh')
  writeFileSync(p, '#!/usr/bin/env bash\necho "1 failed"\nexit 1\n')
  chmodSync(p, 0o755)
}
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'

const DISPATCH = `${import.meta.dir}/work-dispatch.sh`
const RUN_ID = 'dispatch-run'
const dirs: string[] = []
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

function dispatch(f: { dir: string; plan: string }) {
  try {
    const stdout = execFileSync('bash', [DISPATCH, '--provider', 'claude', f.plan], { timeout: 120_000,
      encoding: 'utf8', cwd: f.dir, env: { ...process.env, WORK_DISPATCH_DRYRUN: '1' },
    })
    return { code: 0, out: stdout }
  } catch (e: any) {
    return { code: e.status ?? -1, out: (e.stdout ?? '') + (e.stderr ?? '') }
  }
}

// ---------------------------------------------------------------- the dependency graph
//
// `dependsOn` decides wall-clock and nothing printed it. The layering here must be the one
// IMPLEMENT will actually run — same Kahn rounds as workflow.js `implementWaves`, same
// tasks[]-order within a wave — or the printed shape is not the shape that runs.

import * as planLint from './plan-lint.ts'

const LINT = `${import.meta.dir}/plan-lint.ts`
/** Called through the namespace so a missing export fails these tests, not the whole file. */
const taskGraph = (tasks: Plan['tasks'], projectDir?: string) => (planLint as any).taskGraph(tasks, projectDir)

const chain = (ids: string[], deps: (i: number) => string[]) =>
  base({ tasks: ids.map((id, i) => task({ id, writablePaths: [`src/${id}/`], dependsOn: deps(i) })) })

test('a fully serial chain layers into one wave per task', () => {
  const g = taskGraph(chain(['T1', 'T2', 'T3'], i => (i ? [`T${i}`] : [])).tasks)
  expect(g.waves).toEqual([['T1'], ['T2'], ['T3']])
  expect(g.criticalPath).toBe(3)
  expect(g.widestWave).toBe(1)
  expect(g.cycle).toBeNull()
})

test('a fully parallel set is one wave', () => {
  const g = taskGraph(chain(['T1', 'T2', 'T3'], () => []).tasks)
  expect(g.waves).toEqual([['T1', 'T2', 'T3']])
  expect(g.criticalPath).toBe(1)
  expect(g.widestWave).toBe(3)
})

test('a diamond layers into three waves with the two middles together', () => {
  const p = base({
    tasks: [
      task({ id: 'T1', writablePaths: ['src/1/'], dependsOn: [] }),
      task({ id: 'T2', writablePaths: ['src/2/'], dependsOn: ['T1'] }),
      task({ id: 'T3', writablePaths: ['src/3/'], dependsOn: ['T1'] }),
      task({ id: 'T4', writablePaths: ['src/4/'], dependsOn: ['T2', 'T3'] }),
    ],
  })
  const g = taskGraph(p.tasks)
  expect(g.waves).toEqual([['T1'], ['T2', 'T3'], ['T4']])
  expect(g.criticalPath).toBe(3)
  expect(g.widestWave).toBe(2)
})

test('a single task is one wave of one', () => {
  const g = taskGraph([task({ id: 'T1' })])
  expect(g.waves).toEqual([['T1']])
  expect(g.criticalPath).toBe(1)
  expect(g.widestWave).toBe(1)
})

test('a cycle yields the leftover ids and NO waves — a partial layering of an unschedulable graph is a lie', () => {
  const p = base({
    tasks: [
      task({ id: 'T1', writablePaths: ['src/1/'], dependsOn: ['T2'] }),
      task({ id: 'T2', writablePaths: ['src/2/'], dependsOn: ['T1'] }),
    ],
  })
  const g = taskGraph(p.tasks)
  expect(g.waves).toBeNull()
  expect(g.criticalPath).toBeNull()
  expect([...(g.cycle ?? [])].sort()).toEqual(['T1', 'T2'])
})

test('a cycle is a hard error at the gate — critical, which work-dispatch.sh refuses', async () => {
  const p = base({
    tasks: [
      task({ id: 'T1', writablePaths: ['src/1/'], dependsOn: ['T2'] }),
      task({ id: 'T2', writablePaths: ['src/2/'], dependsOn: ['T1'] }),
    ],
  })
  expect(await rules(p)).toContain('dependson-cycle')
  expect((await lint(p)).find(x => x.rule === 'dependson-cycle')?.severity).toBe('critical')
})

test('a task depending on itself is a cycle, not an ignorable self-edge', () => {
  const g = taskGraph([task({ id: 'T1', dependsOn: ['T1'] })])
  expect(g.cycle).toEqual(['T1'])
})

// REGRESSION GUARD (vacuously true before the feature): no acyclic plan may report a cycle.
test('an acyclic plan reports no cycle finding', async () => {
  expect(await rules(chain(['T1', 'T2'], i => (i ? ['T1'] : [])))).not.toContain('dependson-cycle')
})

test('an edge to an unknown id is dropped, exactly as workflow.js drops one outside activeTasks', () => {
  const g = taskGraph([task({ id: 'T1', dependsOn: ['T9'] })])
  expect(g.waves).toEqual([['T1']])
  expect(g.cycle).toBeNull()
})

test('--json carries the graph so a consumer need not recompute it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-graph-'))
  dirs.push(dir)
  const a = join(dir, 'args.json')
  writeFileSync(a, JSON.stringify({
    tasks: [
      { id: 'T1', name: 'one', work: 'w', writablePaths: ['src/1/'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
      { id: 'T2', name: 'two', work: 'w', writablePaths: ['src/2/'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test', dependsOn: ['T1'] },
    ],
  }))
  let out = ''
  try {
    out = execFileSync('bun', [LINT, a, '--json'], { timeout: 120_000, encoding: 'utf8' })
  } catch (e: any) { out = e.stdout ?? '' }
  const j = JSON.parse(out)
  expect(j.graph.waves).toEqual([['T1'], ['T2']])
  expect(j.graph.criticalPath).toBe(2)
  expect(j.graph.widestWave).toBe(1)
})

// ---------------------------------------------------------------- derived edges & Mermaid

import { run as runWorkflow, baseArgs as wfBaseArgs, task as wfTask, replies as wfReplies } from './workflow-harness.mjs'

test('derived: data edge via inputs layers into two waves and records the data edge', () => {
  const tasks = [
    task({ id: 'T1', writablePaths: ['out/t1.csv'] }),
    task({ id: 'T2', writablePaths: ['out/book.pdf'], inputs: ['out/t1.csv'] } as any),
  ]
  const g = taskGraph(tasks)
  expect(g.waves).toEqual([['T1'], ['T2']])
  expect(g.edges).toEqual([{ from: 'T1', to: 'T2', via: 'data', path: 'out/t1.csv' }])
})

test('derived: absolute ref under projectDir is matched against relative writablePaths', () => {
  const tasks = [
    task({ id: 'T2', writablePaths: ['b'], refs: ['/proj/out/t1.csv'] }),
    task({ id: 'T1', writablePaths: ['out/t1.csv'] }),
  ]
  const g = taskGraph(tasks, '/proj')
  expect(g.waves).toEqual([['T1'], ['T2']])
  expect(g.edges).toEqual([{ from: 'T1', to: 'T2', via: 'data', path: 'out/t1.csv' }])
})

test('derived: ref outside the project gives no edge', () => {
  const tasks = [
    task({ id: 'T1', writablePaths: ['.'], refs: ['/opt/rules/style.md'] }),
    task({ id: 'T2', writablePaths: ['b'], refs: ['/opt/rules/style.md'] }),
  ]
  const g = taskGraph(tasks, '/proj')
  expect(g.waves).toEqual([['T1', 'T2']])
  expect(g.edges).toEqual([])
})

test('derived: mixed hand/data cycle is a critical dependson-cycle whose evidence names the path', async () => {
  const p = base({
    tasks: [
      task({ id: 'T1', writablePaths: ['out/t1.csv'], dependsOn: ['T2'] }),
      task({ id: 'T2', writablePaths: ['out/book'], inputs: ['out/t1.csv'] } as any),
    ],
  })
  const findings = await lint(p)
  const cyc = findings.find(x => x.rule === 'dependson-cycle')
  expect(cyc).toBeDefined()
  expect(cyc!.severity).toBe('critical')
  expect(cyc!.evidence).toContain('out/t1.csv')
  expect(cyc!.evidence).toContain('dependsOn')
})

test('derived: writable-paths-overlap is NOT reported when a data edge orders the two tasks', async () => {
  const p = base({
    tasks: [
      task({ id: 'T1', writablePaths: ['out'] }),
      task({ id: 'T2', writablePaths: ['out/book.pdf'], inputs: ['out/t1.csv'] } as any),
    ],
  })
  expect(await rules(p)).not.toContain('writable-paths-overlap')
})

test('derived: dependson-missing is cleared when the artifact is listed in inputs, and reported without it', async () => {
  const withInputs = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], redCommand: 'true' }),
      task({ id: 'B', inputs: ['scripts/assert-x.sh'], acceptance: '`bash scripts/assert-x.sh` exits 0', redCommand: 'true' } as any),
    ],
  })
  expect(await rules(withInputs)).not.toContain('dependson-missing')

  const withoutInputs = base({
    tasks: [
      task({ id: 'A', work: 'create `scripts/assert-x.sh`', writablePaths: ['scripts/'], redCommand: 'true' }),
      task({ id: 'B', acceptance: '`bash scripts/assert-x.sh` exits 0', redCommand: 'true' }),
    ],
  })
  const findings = await lint(withoutInputs)
  const miss = findings.find(x => x.rule === 'dependson-missing')
  expect(miss).toBeDefined()
  expect(miss!.message).toContain('no edge orders B after A')
  expect(miss!.message).toContain('inputs')
})

test('derived: parseMarkdown reads an inputs column', () => {
  const md = [
    '| id | name | work | writablePaths | inputs | acceptance |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | build | build table | `out/t1.csv` | — | `bun test` exits 0 |',
    '| T2 | assemble | assemble book | `out/book.pdf` | `out/t1.csv`, `out/t2.csv` | `bun test` exits 0 |',
  ].join('\n')
  const p = parseMarkdown(md)
  expect((p.tasks[0] as any).inputs).toEqual([])
  expect((p.tasks[1] as any).inputs).toEqual(['out/t1.csv', 'out/t2.csv'])
})

test('derived: formatGraph / --graph emits Mermaid with wave subgraphs, data edge and dotted dependsOn edge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-graph-mermaid-'))
  dirs.push(dir)
  const a = join(dir, 'args.json')
  writeFileSync(a, JSON.stringify({
    projectDir: dir,
    tasks: [
      { id: 'T1', name: 'build table', work: 'w', writablePaths: ['out/t1.csv'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
      { id: 'T2', name: 'assemble', work: 'w', writablePaths: ['out/book.pdf'], inputs: ['out/t1.csv'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
      { id: 'T3', name: 'publish', work: 'w', writablePaths: ['dist/'], dependsOn: ['T2'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
    ],
  }))
  const out = execFileSync('bun', [LINT, a, '--graph'], { timeout: 120_000, encoding: 'utf8' })
  expect(out).toContain('```mermaid')
  expect(out).toContain('flowchart LR')
  expect(out).toContain('subgraph W1')
  expect(out).toContain('T1 -->|out/t1.csv| T2')
  expect(out).toContain('T2 -.->|dependsOn| T3')
  expect(typeof (planLint as any).mermaidOf).toBe('function')
})

test('derived: a no-edge plan --graph keeps its first two lines byte-identical to today', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-graph-noedge-'))
  dirs.push(dir)
  const a = join(dir, 'args.json')
  writeFileSync(a, JSON.stringify({
    tasks: [
      { id: 'T1', name: 'T1', work: 'w', writablePaths: ['a/'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
      { id: 'T2', name: 'T2', work: 'w', writablePaths: ['b/'], refs: [], acceptance: '`bun test` passes', redCommand: 'bun test' },
    ],
  }))
  const out = execFileSync('bun', [LINT, a, '--graph'], { timeout: 120_000, encoding: 'utf8' })
  const lines = out.split('\n')
  expect(lines[0]).toBe('  waves 1: T1,T2')
  expect(lines[1]).toBe('  critical path 1 of 2 tasks — widest wave 2')
})

test('derived: single source of truth — plan-lint.ts has no pending.size Kahn loop and workflow.js carries both markers', () => {
  const lintSrc = readFileSync(join(import.meta.dir, 'plan-lint.ts'), 'utf8')
  const wfSrc = readFileSync(join(import.meta.dir, '..', 'workflow.js'), 'utf8')
  expect(lintSrc).not.toContain('pending.size')
  expect(wfSrc).toContain('// ── task-graph:begin (pure; plan-lint.ts compiles exactly these lines) ──')
  expect(wfSrc).toContain('// ── task-graph:end ──')
})

test('derived: parity — plan-lint taskGraph waves equal workflow.js plan-stage graph.waves on a mixed diamond', async () => {
  const rawTasks = [
    wfTask({ id: 'T1', writablePaths: ['out/base.parquet'] }),
    wfTask({ id: 'T2', writablePaths: ['out/t1.tex'], inputs: ['out/base.parquet'] }),
    wfTask({ id: 'T3', writablePaths: ['out/t2.tex'], dependsOn: ['T1'] }),
    wfTask({ id: 'T4', writablePaths: ['out/book.pdf'], inputs: ['out/t1.tex'], refs: [`${wfBaseArgs.projectDir}/out/t2.tex`] }),
  ]
  const wfRes = await runWorkflow({ ...wfBaseArgs, round: { plan: true }, tasks: rawTasks }, wfReplies())
  const parsed = parseArgs({ projectDir: wfBaseArgs.projectDir, tasks: rawTasks })
  const lintGraph = taskGraph(parsed.tasks, parsed.projectDir)
  expect(lintGraph.waves).toEqual([['T1'], ['T2', 'T3'], ['T4']])
  expect(lintGraph.waves).toEqual(wfRes.result.graph.waves)
  expect(lintGraph.edges).toEqual(wfRes.result.graph.edges)
})

// ------------------------------------------------- the same shape, printed by work-dispatch.sh

/** A clean multi-task plan whose only interesting property is its dependsOn edges. */
function graphFixture(spec: [string, string[]][]) {
  const dir = mkdtempSync(join(tmpdir(), 'work-graph-'))
  dirs.push(dir)
  redScript(dir)
  const plan = join(dir, 'plan.md')
  const block = {
    runId: RUN_ID,
    args: {
      projectDir: dir,
      goal: 'a goal',
      tasks: spec.map(([id, dependsOn]) => ({
        id, name: id, work: 'do the thing', writablePaths: [`src/${id}/`], refs: [], dependsOn,
        redCommand: 'bash scripts/check.sh', acceptance: '`bash scripts/check.sh` exits 0',
      })),
      mechanicalChecks: [{ name: 'tests', cmd: 'bun test' }],
      lens: { agentType: 'Explore', refs: [], prompt: 'raise MAJOR when the work is wrong' },
    },
  }
  writeFileSync(plan, `# Plan\n\n## Run sizing\n\n<!-- work:dispatch\n${JSON.stringify(block, null, 2)}\n-->\n`)
  return { dir, plan, args: join(dir, '.work', RUN_ID, 'args.json') }
}

test('work-dispatch.sh prints a serial chain as one wave per task', () => {
  const r = dispatch(graphFixture([['T1', []], ['T2', ['T1']], ['T3', ['T2']]]))
  expect(r.code).toBe(0)
  expect(r.out).toContain('waves 3: T1 | T2 | T3')
  expect(r.out).toContain('critical path 3 of 3 tasks — widest wave 1')
})

test('work-dispatch.sh prints a parallel set as one wave', () => {
  const r = dispatch(graphFixture([['T1', []], ['T2', []], ['T3', []]]))
  expect(r.out).toContain('waves 1: T1,T2,T3')
  expect(r.out).toContain('critical path 1 of 3 tasks — widest wave 3')
})

test('work-dispatch.sh prints a diamond with its middle wave paired', () => {
  const r = dispatch(graphFixture([['T1', []], ['T2', ['T1']], ['T3', ['T1']], ['T4', ['T2', 'T3']]]))
  expect(r.out).toContain('waves 3: T1 | T2,T3 | T4')
  expect(r.out).toContain('critical path 3 of 4 tasks — widest wave 2')
})

test('work-dispatch.sh refuses a cyclic plan and prints no layering', () => {
  const f = graphFixture([['T1', ['T2']], ['T2', ['T1']]])
  const r = dispatch(f)
  expect(r.code).toBe(3)
  expect(r.out).toMatch(/cycle/i)
  expect(r.out).not.toMatch(/waves \d+:/)
  expect(existsSync(f.args)).toBe(false)
})

// ---------------------------------------------------------------- red dispositions
//
// A task whose work is already COMPLETE can satisfy neither gate: declare a redCommand and the
// red-at-dispatch probe refuses it (`red-not-red`), omit it and R2 fires. `redDisposition` is the
// third answer — the same shape `work` already uses for open plan findings, a claim a human filed.

test('a task declaring only redDisposition does not fire redcommand-missing', async () => {
  const p = base({
    tasks: [task({ redCommand: null, redDisposition: 'work complete round 6; covered by extraction-unity lens' })],
  })
  expect(await rules(p)).not.toContain('redcommand-missing')
})

test('a task declaring BOTH redCommand and redDisposition is MAJOR — pick one', async () => {
  const p = base({
    tasks: [task({ redCommand: 'bash scripts/check.sh', redDisposition: 'work complete' })],
  })
  expect(await rules(p)).toContain('red-both-declared')
  expect((await lint(p)).find(f => f.rule === 'red-both-declared')!.severity).toBe('major')
})

test('an empty-string redDisposition is treated as absent — REGRESSION GUARD', async () => {
  for (const d of ['', '   ', '\t\n'])
    expect(await rules(base({ tasks: [task({ redCommand: null, redDisposition: d })] }))).toContain('redcommand-missing')
})

test('neither redCommand nor redDisposition is still redcommand-missing — REGRESSION GUARD', async () => {
  const p = base({ tasks: [task({ redCommand: null, redDisposition: null })] })
  expect(await rules(p)).toContain('redcommand-missing')
  expect(await rules(p)).not.toContain('red-both-declared')
})

const devText = '---\nworkflow: dev\n---\n\n# P\n'

test('dev refuses a free-text redDisposition on an implementation task', async () => {
  const p = base({ planText: devText, tasks: [task({ redCommand: null, redDisposition: 'already implemented' })] })
  const f = (await lint(p)).find(x => x.rule === 'dev-red-disposition')
  expect(f).toBeDefined()
  expect(f!.severity).toBe('major')
})

test('dev accepts redDisposition only as no-behaviour: or already-covered: with a reason', async () => {
  for (const d of ['no-behaviour: docs-only rename', 'already-covered: tests/foo.test.ts pins it'])
    expect(await rules(base({ planText: devText, tasks: [task({ redCommand: null, redDisposition: d })] }))).not.toContain('dev-red-disposition')
  expect(await rules(base({ planText: devText, tasks: [task({ redCommand: null, redDisposition: 'no-behaviour:' })] }))).toContain('dev-red-disposition')
})

test('non-dev plans keep free-text redDisposition — REGRESSION GUARD', async () => {
  expect(await rules(base({ tasks: [task({ redCommand: null, redDisposition: 'already implemented' })] }))).not.toContain('dev-red-disposition')
})

test('a redCommand with no disposition is unchanged — REGRESSION GUARD', async () => {
  const p = base({ tasks: [task({ redCommand: 'bash scripts/check.sh', redDisposition: null })] })
  expect(await rules(p)).not.toContain('redcommand-missing')
  expect(await rules(p)).not.toContain('red-both-declared')
})

test('parseArgs carries redDisposition through from an args object', () => {
  const p = parseArgs({ tasks: [{ id: 'T4', redDisposition: 'work complete round 6' }] })
  expect(p.tasks[0].redDisposition).toBe('work complete round 6')
  expect(p.tasks[0].redCommand).toBe(null)
})

test('parseMarkdown reads a redDisposition column without mistaking it for redCommand', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redDisposition |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T4 | four | do it | src/ | `bun test` exits 0 | work complete round 6 |',
  ].join('\n')
  const p = parseMarkdown(md)
  expect(p.tasks[0].redDisposition).toBe('work complete round 6')
  expect(p.tasks[0].redCommand).toBe(null)
  expect((await lint(p)).map(f => f.rule)).not.toContain('redcommand-missing')
})

// ------------------------------------------- the plan is the args, not the prose (D1/D2, R17-R19)
//
// A claim that is not a `tasks[].acceptance` clause or a `mechanicalChecks` entry is a sentence
// nothing runs. These four rules decide the shapes that survived three plan-lens rounds on one
// real plan while zero artifacts were built.

test('a command in prose that no field runs is flagged', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Verification',
    '',
    '```bash',
    'bash scripts/check-slides.sh --target notes | tee /tmp/mech.log',
    '```',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).toContain('prose-command')
})

test('the same prose command IS run by an acceptance — nothing to report', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check-slides.sh --target notes` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Verification',
    '',
    '```bash',
    'bash scripts/check-slides.sh --target notes',
    '```',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('prose-command')
})

test('a mechanicalCheck command quoted in prose is not a prose-command', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    'The gate runs `bun test scripts/` on a quiet tree, which is why T1 may not edit it.',
    '',
    '## Run sizing',
    '',
    '```',
    'Mechanical checks: tests — `bun test scripts/`',
    '```',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('prose-command')
})

test('a bare script name in prose is a noun, not a stated command', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Out of scope',
    '',
    '- Publication — `generate-notes.sh` / `generate-slides.sh` stay behind a human decision.',
    '- The dispatcher `work-dispatch.sh` and `workflows/work.js` are unchanged.',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('prose-command')
})

test('a bare script path WITH an argument in prose is still a stated command', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Verification',
    '',
    '```bash',
    'scripts/check-slides.sh --target notes',
    '```',
  ].join('\n')
  const f = (await lint(parseMarkdown(md))).filter(x => x.rule === 'prose-command')
  expect(f).toHaveLength(1)
})

test('an inline span in Context prose describes the system, not the gate', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Context',
    '',
    'Today `work-hold.sh --disarm` and `bun hooks/work-hold.ts --uncap` both restore the record.',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('prose-command')
})

test('a fenced command in Context is still a stated command', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Context',
    '',
    '```bash',
    'scripts/check-slides.sh --target notes',
    '```',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).toContain('prose-command')
})

test('the same inline span under Verification is still flagged', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '',
    '## Verification',
    '',
    'Run `bun hooks/work-hold.ts --uncap` and confirm the style is restored.',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).toContain('prose-command')
})

test('a misaligned task-table row is flagged, naming the row', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '| T2 | two | do it | src/ | `bash scripts/check.sh` exits 0 |',
  ].join('\n')
  const f = (await lint(parseMarkdown(md))).filter(x => x.rule === 'plan-table-column-arity')
  expect(f).toHaveLength(1)
  expect(f[0].where).toContain('T2')
})

test('an aligned table reports no arity finding', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | do it | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
    '| T2 | two | do it | lib/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('plan-table-column-arity')
})

test('an escaped pipe inside a cell is not an extra column', async () => {
  const md = [
    '| id | name | work | writablePaths | acceptance | redCommand |',
    '| --- | --- | --- | --- | --- | --- |',
    '| T1 | one | add `x(t: string \\| null)` | src/ | `bash scripts/check.sh` exits 0 | `bash scripts/check.sh` |',
  ].join('\n')
  expect(await rules(parseMarkdown(md))).not.toContain('plan-table-column-arity')
})

test('an acceptance that pipes and then reads $? is flagged', async () => {
  const p = base({
    tasks: [task({ acceptance: '`bash scripts/gate.sh | tee /tmp/l; echo $?` prints 2' })],
  })
  const f = (await lint(p)).filter(x => x.rule === 'pipeline-exit-code')
  expect(f).toHaveLength(1)
  expect(f[0].severity).toBe('major')
})

test('set -o pipefail makes the same pipeline sound — the rule does not ban pipes', async () => {
  const p = base({
    tasks: [task({ acceptance: '`set -o pipefail; bash scripts/gate.sh | tee /tmp/l; echo $?` prints 2' })],
  })
  expect(await rules(p)).not.toContain('pipeline-exit-code')
})

test('${PIPESTATUS[0]} reads the right stage and is not flagged', async () => {
  const p = base({
    tasks: [task({ acceptance: '`bash scripts/gate.sh | tee /tmp/l; echo ${PIPESTATUS[0]}` prints 2' })],
  })
  expect(await rules(p)).not.toContain('pipeline-exit-code')
})

test('a pipe with no $? read is not this defect', async () => {
  const p = base({ tasks: [task({ acceptance: '`bash scripts/gate.sh | grep -q ok` succeeds' })] })
  expect(await rules(p)).not.toContain('pipeline-exit-code')
})

test('|| is not a pipeline — $? after it is not this defect', async () => {
  const p = base({
    tasks: [task({ acceptance: '`bash scripts/gate.sh || true; echo $?` prints 0' })],
  })
  expect(await rules(p)).not.toContain('pipeline-exit-code')
})

test('an acceptance whose every command is a mechanicalCheck is flagged', async () => {
  const p = base({
    tasks: [task({ acceptance: '`bash scripts/check.sh --target notes` exits 0', redCommand: null, redDisposition: 'work complete' })],
    mechanicalChecks: [{ name: 'check', cmd: 'bash scripts/check.sh --target notes' }],
  })
  const f = (await lint(p)).filter(x => x.rule === 'acceptance-is-the-mechanical-check')
  expect(f).toHaveLength(1)
  expect(f[0].where).toContain('T1')
})

test('one distinguishing clause is enough — the acceptance is no longer only the mechanical check', async () => {
  const p = base({
    tasks: [task({
      acceptance: '`bash scripts/check.sh --target notes` exits 0; `bash scripts/assert-new.sh` exits 0',
      redCommand: null,
      redDisposition: 'work complete',
    })],
    mechanicalChecks: [{ name: 'check', cmd: 'bash scripts/check.sh --target notes' }],
  })
  expect(await rules(p)).not.toContain('acceptance-is-the-mechanical-check')
})

// A chain's terminal task carries the whole gate as its redCommand, and red-at-dispatch refuses
// the round (`red-not-red`) when that command already exits 0 — so an acceptance that spells the
// same command is PROVEN false before the work. Flagging it left the task no lint-clean way to state
// its acceptance: the bare "that same command exits 0" is R1's uncommanded clause (secreg 18,
// 2026-10-02, teaching's notes/slides/exams repair and create templates).
test("an acceptance that is the task's own redCommand is not flagged — red-at-dispatch proves it false before the work", async () => {
  const gate = 'bash scripts/check.sh --target notes'
  const p = base({
    tasks: [task({ acceptance: `\`${gate}\` exits 0.`, redCommand: gate })],
    mechanicalChecks: [{ name: 'check', cmd: gate }],
  })
  expect(await lint(p)).toEqual([])
})

test("the redCommand exemption is the task's own red, not any red in the plan", async () => {
  const gate = 'bash scripts/check.sh --target notes'
  const p = base({
    tasks: [
      task({ id: 'T1', acceptance: `\`${gate}\` exits 0`, redCommand: null, redDisposition: 'chain red sits on T2' }),
      task({ id: 'T2', acceptance: `\`${gate}\` exits 0`, redCommand: gate }),
    ],
    mechanicalChecks: [{ name: 'check', cmd: gate }],
  })
  const f = (await lint(p)).filter(x => x.rule === 'acceptance-is-the-mechanical-check')
  expect(f.map(x => x.where)).toEqual(['task T1'])
})

test('an acceptance naming no command at all is not this rule — that is R1', async () => {
  const p = base({
    tasks: [task({ acceptance: 'the usage text documents the flag' })],
    mechanicalChecks: [{ name: 'check', cmd: 'bash scripts/check.sh' }],
  })
  expect(await rules(p)).not.toContain('acceptance-is-the-mechanical-check')
})

// ---------------------------------------------------------------- R22: args.goalCheck
//
// The dispatch ARMS A HOLD on this string, so it is linted by hold-lint.ts — the linter that owns
// holds — rather than by a second copy of its rules here. Only CRITICALs block. Reported at dispatch
// because the arm happens after the run is detached, where a refusal would leave a live run with no
// hold and nothing saying so.

test('no goalCheck is the common case and clean: a judge-only hold', async () => {
  expect(await rules(base({ mechanicalChecks: [{ name: 'm', cmd: 'bun test' }] }))).not.toContain('goalcheck-empty')
})

test('a clean goalCheck raises nothing', async () => {
  const p = base({ mechanicalChecks: [{ name: 'm', cmd: 'bun test' }], goalCheck: 'bun test tests/' })
  expect((await rules(p)).filter(r => r.startsWith('goalcheck-'))).toEqual([])
})

test('a goalCheck that reads a ROUND VERDICT is critical — hold-lint refuses it', async () => {
  const p = base({
    mechanicalChecks: [{ name: 'm', cmd: 'bun test' }],
    goalCheck: 'bash skills/work/scripts/work-result.sh .work/r/result.json',
  })
  const f = (await lint(p)).find(x => x.rule === 'goalcheck-round-verdict')
  expect(f, 'no goalcheck-round-verdict finding').toBeDefined()
  expect(f!.severity).toBe('critical')
  expect(f!.where).toBe('args.goalCheck')
  expect(f!.message).toContain('ROUND VERDICT')
})

test('an APOSTROPHE in the goalCheck is critical too — it ends the quote work-hold wraps it in', async () => {
  const p = base({
    mechanicalChecks: [{ name: 'm', cmd: 'bun test' }],
    goalCheck: "bash scripts/check.sh --lint vendor-lint.sh's exemption",
  })
  expect(await rules(p)).toContain('goalcheck-apostrophe')
})

test("hold-lint's non-critical findings do NOT block: the arm prints them itself", async () => {
  // `test -f` is hold-lint's R1 milestone rule, severity MAJOR.
  const p = base({ mechanicalChecks: [{ name: 'm', cmd: 'bun test' }], goalCheck: 'test -f report.md' })
  expect((await rules(p)).filter(r => r.startsWith('goalcheck-'))).toEqual([])
})

test('a declared-but-empty goalCheck is critical — omit the field instead of arming on nothing', async () => {
  const p = base({ mechanicalChecks: [{ name: 'm', cmd: 'bun test' }], goalCheck: '   ' })
  expect(await rules(p)).toContain('goalcheck-empty')
})

test('parseArgs reads goalCheck off the args object, and leaves it undefined when absent', () => {
  expect(parseArgs({ tasks: [], goalCheck: 'bun test' }).goalCheck).toBe('bun test')
  expect(parseArgs({ tasks: [] }).goalCheck).toBeUndefined()
})

test('per-document LLM coding triggers a major finding', async () => {
  const p = base({ tasks: [task({ work: 'code each document in the folder' })] })
  expect((await lint(p)).find(f => f.rule === 'per-document-batch-extraction')?.severity).toBe('major')
})

test('per-document batch extraction rule is case-insensitive', async () => {
  const p = base({ tasks: [task({ work: 'Hand-code each filing' })] })
  expect(await rules(p)).toContain('per-document-batch-extraction')
})

// ---------------------------------------------------------------- a plan .md is linted through its dispatch block
//
// secreg 2026-10-02: `plan-lint.ts plan.md` on a readOnly plan said "has no task table and no
// mechanicalChecks — nothing to lint" while its work:dispatch block carried a mechanicalCheck, and
// on a three-task plan whose tasks live only in the block. The .md must lint what is dispatched.

import { spawnSync } from 'node:child_process'

const lintFile = (name: string, body: string, ...flags: string[]) => {
  const d = mkdtempSync(join(tmpdir(), 'plan-lint-md-'))
  dirs.push(d)
  const f = join(d, name)
  writeFileSync(f, body)
  const r = spawnSync('bun', [LINT, f, ...flags], { timeout: 60_000, encoding: 'utf8' })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), file: f, dir: d }
}
const planWithBlock = (block: unknown) =>
  `# Plan\n\n| NN | deck |\n|---|---|\n| 18 | a.typ |\n\n## Run sizing\n\n<!-- work:dispatch\n${typeof block === 'string' ? block : JSON.stringify(block, null, 2)}\n-->\n`

test('a readOnly plan .md whose block carries only mechanicalChecks lints, not "nothing to lint"', () => {
  const r = lintFile('plan.md', planWithBlock({ runId: 'ro', args: {
    goal: 'reach a verdict', readOnly: true, tasks: [], mechanicalChecks: [{ name: 'mech', cmd: 'bash check.sh' }],
  } }))
  expect(r.out).not.toContain('nothing to lint')
  expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 0, out: '0 finding(s) over 0 task(s) — 0 distinct rule(s)' })
})

test('a plan .md lints the tasks in its block, with the same findings as the args.json the gate lints', () => {
  const args = {
    goal: 'g', mechanicalChecks: [{ name: 'tests', cmd: 'bun test' }],
    tasks: [task({ acceptance: 'the usage text documents the flag' })],
  }
  const md = lintFile('plan.md', planWithBlock({ runId: 'r', args }), '--json')
  const viaArgs = lintFile('args.json', JSON.stringify({ ...args, planPath: md.file }), '--json')
  expect(md.code).toBe(1)
  const rulesOf = (o: string) => JSON.parse(o).findings.map((f: any) => f.rule).sort()
  expect(JSON.parse(md.out).tasks).toBe(1)
  expect(rulesOf(md.out)).toContain('acceptance-clause-uncommanded')
  expect(rulesOf(md.out)).toEqual(rulesOf(viaArgs.out))
})

test('a plan .md with a malformed dispatch block fails loudly, never falling back to the prose', () => {
  const r = lintFile('plan.md', planWithBlock('{ "runId": "x", "args": { "tasks": [ }'))
  expect(r.code).toBe(2)
  expect(r.out).toContain('work:dispatch block is not valid JSON')
})

test('a plan .md whose block has no args object fails loudly', () => {
  const r = lintFile('plan.md', planWithBlock({ runId: 'x' }))
  expect(r.code).toBe(2)
  expect(r.out).toContain('work:dispatch block needs an args object')
})

test('a plan .md with no block and no task table is still "nothing to lint", exit 2', () => {
  const r = lintFile('plan.md', '# Plan\n\nprose only\n')
  expect(r.code).toBe(2)
  expect(r.out).toContain('nothing to lint')
})

// ---------------------------------------------------------------- acceptance naming a verdict

// A task's verifier runs before the round's rules and lens, so a lens or rule verdict in an
// acceptance is one it can never read — secreg 1002-notes-18-repair-b routed exactly this to the plan.
const verdict = async (acceptance: string, over: Partial<Plan> = {}) =>
  (await lint(base({ tasks: [task({ acceptance })], ...over }))).filter(f => f.rule === 'acceptance-names-a-verdict')

test("the real r18-style clause naming the lens's style item is a major", async () => {
  const f = await verdict("That same command names no failing leg other than `hierarchy`, and the lens's lecture-18 style item returns no surviving COLD transition, NARRATION bullet or HOLLOW bullet.")
  expect(f.map(x => x.severity)).toEqual(['major'])
  expect(f[0].message).toContain('ruleChecks (rulesThatFailed)')
})

test('an auditor lens verdict is caught, and is not double-reported as uncommanded', async () => {
  const p = base({ tasks: [task({ acceptance: 'The `notes-auditor` lens returns no surviving MAJOR for a MISSING inventory item.' })] })
  expect(await rules(p)).toContain('acceptance-names-a-verdict')
  expect(await rules(p)).not.toContain('acceptance-clause-uncommanded')
})

test('a rule verdict is caught by the ruleChecks name or by a hyphenated rule id, command or not', async () => {
  const rc = { ruleChecks: { name: 'jev-notes-rules', cmd: 'bun rule-check.ts' } }
  expect(await verdict('jev-notes-rules reports N-UNCITED MET', rc)).toHaveLength(1)
  expect(await verdict('`bun rule-check.ts --workflow notes` shows N-COLD, N-NARRATION and N-HOLLOW all MET')).toHaveLength(1)
})

test('a bare goal MET, a lens as subject matter, and a ruleChecks name without a verdict are not verdict clauses', async () => {
  const rc = { ruleChecks: { name: 'jev-notes-rules', cmd: 'bun rule-check.ts' } }
  expect(await verdict('`bun test tests/work-hold.test.ts` passes and the judge reports MET')).toHaveLength(0)
  expect(await verdict('the notes read the case through the lens of agency theory')).toHaveLength(0)
  expect(await verdict('`bun rule-calibrate.ts jev-notes-rules` exits 0', rc)).toHaveLength(0)
})

test('parseArgs carries ruleChecks through', () => {
  expect(parseArgs({ tasks: [], ruleChecks: { name: 'r', cmd: 'c' } }).ruleChecks).toEqual({ name: 'r', cmd: 'c' })
  expect(parseArgs({ tasks: [] }).ruleChecks).toBeNull()
})

// ---------------------------------------------------------------- R24: the workflow's checks are reached

// A temporary plugin root whose checks/zz/ holds one constraint, so R24 has a gate to demand. The shapes are
// teaching's: notes' check.sh calls the runner through a sourced helper function whose source path is
// computed at run time; slides' check.sh reaches it two scripts down.
test('R24 credits a check.sh that reaches workflow-check through a helper function or a script it runs, and refuses one that never does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'r24-reach-'))
  const put = (rel: string, body: string) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body) }
  put('checks/zz/mechanical/a.py', 'print("a: 0 file(s) examined — nothing in scope (test)")\n')
  const s = 'skills/zz/scripts'
  put(`${s}/helper-call.sh`, '#!/usr/bin/env bash\n. "$(dirname "$LEG_COUNTS_SH")/workflow-check.sh"\nworkflow_check_leg constraints zz "$PROJ" "$@"\n')
  put(`${s}/nested.sh`, '#!/usr/bin/env bash\nHERE="$(cd "$(dirname "$0")" && pwd)"\nbash "$HERE/verdict.sh" "$@"\n')
  put(`${s}/verdict.sh`, '#!/usr/bin/env bash\nSCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"\nbash "$SCRIPT_DIR/report.sh" --json "$@"\n')
  put(`${s}/report.sh`, '#!/usr/bin/env bash\n. "$SCRIPT_DIR/../../../lib/workflow-check.sh"\nOUT=$(workflow_check_leg constraints zz "$PWD" "$@")\n')
  put('lib/workflow-check.sh', '#!/usr/bin/env bash\nworkflow_check_leg() { "$WORKFLOWS_ROOT/bin/workflow-check" "$2" --constraints-only --project-dir "$3"; }\n')
  put(`${s}/never.sh`, '#!/usr/bin/env bash\n# workflow-check zz is named only in this comment\nbash "$HERE/other.sh"\n')
  put(`${s}/other.sh`, '#!/usr/bin/env bash\necho ok\n')
  put(`${s}/wrong-wf.sh`, '#!/usr/bin/env bash\nworkflow_check_leg constraints yy "$PROJ" "$@"\n')
  const plan = (script: string) => base({ planText: '---\nworkflow: zz\n---\n\n# P\n', mechanicalChecks: [{ name: 'm', cmd: `bash ${join(root, s, script)} --project-dir /x` }] })
  const saved = process.env.WORKFLOW_CHECKS_PATH
  process.env.WORKFLOW_CHECKS_PATH = root
  try {
    expect(await rules(plan('helper-call.sh'))).not.toContain('workflow-gate-unreached')
    expect(await rules(plan('nested.sh'))).not.toContain('workflow-gate-unreached')
    expect(await rules(plan('never.sh'))).toContain('workflow-gate-unreached')
    expect(await rules(plan('wrong-wf.sh'))).toContain('workflow-gate-unreached')
  } finally {
    if (saved === undefined) delete process.env.WORKFLOW_CHECKS_PATH
    else process.env.WORKFLOW_CHECKS_PATH = saved
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- refs are absolute paths (R26)
// A ref goes verbatim into an agent prompt that says "Read in full"; `~/x` or a relative path
// resolves to nothing there. Existence is not checked: a ref may be produced by an earlier task.
const refFinds = async (p: Plan) => (await lint(p, () => true)).filter(f => f.rule === 'ref-not-absolute')

test('a task ref that is not absolute is a major naming the task; a ~ ref names the expanded path', async () => {
  const home = process.env.HOME ?? ''
  const found = await refFinds(base({ tasks: [task({ refs: ['~/x.md', 'rel/y.md', '/abs/z.md'] })] }))
  expect(found.map(f => f.evidence)).toEqual(['~/x.md', 'rel/y.md'])
  expect(found.every(f => f.severity === 'major' && f.where === 'tasks[T1].refs')).toBe(true)
  expect(found[0].message).toContain(`${home}/x.md`)
})

test('lens and scoredChecks refs are checked through parseArgs; absolute and absent refs are clean', async () => {
  const bad = parseArgs({ tasks: [], lens: { prompt: 'p', refs: ['~/l.md'] }, scoredChecks: [{ key: 'k', refs: ['r.md'] }] })
  expect((await refFinds(bad)).map(f => f.where)).toEqual(['lens.refs', 'scoredChecks[k].refs'])
  const ok = parseArgs({ tasks: [{ id: 'T1', refs: ['/a/b.md'] }], lens: { prompt: 'p', refs: ['/l.md'] }, scoredChecks: [{ key: 'k' }] })
  expect(await refFinds(ok)).toEqual([])
})

// ---------------------------------------------------------------- agent-type fields (R25)
// `agentType` on a task row names the persona agent that task's implement leg runs as. A name no
// agent file answers to makes the harness fall back to the default agent, silently dropping the
// restriction the plan named it for — so an unresolvable name refuses dispatch. Resolution is
// injected here; the default resolver reads the plugin's agent dirs and ~/.claude/agents.
const agentsKnown = (...names: string[]) => (n: string) => names.includes(n)
const lintAgents = async (p: Plan, ...known: string[]) => (await lint(p, agentsKnown(...known))).filter(f => f.rule.startsWith('agent-type'))

test('a per-task agentType that names no agent file is a CRITICAL naming the task', async () => {
  const p = base({ tasks: [task({ agentType: 'ghost-solver' })] })
  const found = await lintAgents(p, 'writer')
  expect(found.map(f => f.rule)).toEqual(['agent-type-unresolvable'])
  expect(found[0].severity).toBe('critical')
  expect(found[0].where).toContain('T1')
  expect(found[0].message).toContain('ghost-solver')
})

test('a per-task agentType that resolves, a built-in, and an absent one are clean', async () => {
  expect(await lintAgents(base({ tasks: [task({ agentType: 'blind-solver' })] }), 'blind-solver')).toEqual([])
  expect(await lintAgents(base({ tasks: [task({ agentType: 'Explore' })] }))).toEqual([])
  expect(await lintAgents(base({ tasks: [task()] }))).toEqual([])
})

test('parseArgs carries a task agentType and the run-level agent fields through', () => {
  const p = parseArgs({ tasks: [{ id: 'T1', agentType: 'blind-solver' }], implementerAgentType: 'writer', verifierAgentType: 'Explore', lens: { prompt: 'p', agentType: 'Explore' } })
  expect(p.tasks[0].agentType).toBe('blind-solver')
  expect(p.agentFields).toEqual([
    { field: 'implementerAgentType', value: 'writer' },
    { field: 'verifierAgentType', value: 'Explore' },
    { field: 'lens.agentType', value: 'Explore' },
    { field: 'tasks[T1].agentType', value: 'blind-solver' },
  ])
})

// An unsubstituted template placeholder (`"<writing|writing-legal|writing-econ>"`) names no agent.
test('an agent-type field still holding a template placeholder is a CRITICAL naming the field', async () => {
  for (const value of ['<writing|writing-legal|writing-econ>', '<agent>', 'a|b', 'x>']) {
    for (const field of ['implementerAgentType', 'verifierAgentType', 'lens.agentType', 'tasks[T1].agentType']) {
      const found = (await lint(base({ agentFields: [{ field, value }] }), () => true)).filter(f => f.rule === 'agent-type-placeholder')
      expect(found.length).toBe(1)
      expect(found[0].severity).toBe('critical')
      expect(found[0].where).toBe(field)
      expect(found[0].evidence).toBe(value)
    }
  }
})

test('a rendered agent name is not a placeholder, and the real args path catches the template', async () => {
  const ok = parseArgs({ tasks: [], implementerAgentType: 'writing-legal', verifierAgentType: 'Explore', lens: { prompt: 'p', agentType: 'plugin:name' } })
  expect((await lint(ok, () => true)).filter(f => f.rule === 'agent-type-placeholder')).toEqual([])
  const tpl = parseArgs({ tasks: [], implementerAgentType: '<writing|writing-legal|writing-econ>' })
  expect((await lint(tpl, () => true)).filter(f => f.rule === 'agent-type-placeholder').map(f => f.where)).toEqual(['implementerAgentType'])
})

// Every agentType field workflow.js reads: implementerAgentType, verifierAgentType, lens.agentType,
// tasks[].agentType, scoredChecks[].agentType, attempts[].agentType.
test('parseArgs carries scoredChecks and attempts agentType into agentFields', () => {
  const p = parseArgs({ tasks: [], scoredChecks: [{ key: 'c1', agentType: 'Explore' }], attempts: [{ key: 'a1', agentType: 'Plan' }] })
  expect(p.agentFields).toEqual([
    { field: 'scoredChecks[c1].agentType', value: 'Explore' },
    { field: 'attempts[a1].agentType', value: 'Plan' },
  ])
})

test('a template placeholder in scoredChecks/attempts agentType is a CRITICAL naming the field', async () => {
  const p = parseArgs({ tasks: [], scoredChecks: [{ key: 'c1', agentType: '<a|b>' }], attempts: [{ key: 'a1', agentType: '<agent>' }] })
  const found = (await lint(p, () => true)).filter(f => f.rule === 'agent-type-placeholder')
  expect(found.map(f => f.where)).toEqual(['scoredChecks[c1].agentType', 'attempts[a1].agentType'])
})

test('an unresolvable run-level agentType is a CRITICAL naming the field', async () => {
  const p = parseArgs({
    tasks: [], implementerAgentType: 'ghost-impl', verifierAgentType: 'ghost-ver', lens: { prompt: 'p', agentType: 'ghost-lens' },
    scoredChecks: [{ key: 'c1', agentType: 'ghost-sc' }], attempts: [{ key: 'a1', agentType: 'ghost-at' }],
  })
  const found = await lintAgents(p)
  expect(found.map(f => f.rule)).toEqual(Array(5).fill('agent-type-unresolvable'))
  expect(found.map(f => f.where)).toEqual([
    'implementerAgentType', 'verifierAgentType', 'lens.agentType', 'scoredChecks[c1].agentType', 'attempts[a1].agentType',
  ])
  expect(await lintAgents(p, 'ghost-impl', 'ghost-ver', 'ghost-lens', 'ghost-sc', 'ghost-at')).toEqual([])
})

// R25 against the real resolver: the project's own .claude/agents/ is a root the harness discovers.
test('an agent defined only in the project .claude/agents resolves; a missing one still refuses', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const proj = mkdtempSync(join(require('node:os').tmpdir(), 'r25-proj-'))
  try {
    mkdirSync(join(proj, '.claude', 'agents'), { recursive: true })
    writeFileSync(join(proj, '.claude', 'agents', 'proj-only-impl.md'), '---\nname: proj-only-impl\n---\n')
    const resolves = async (agentType: string) => {
      const p = parseArgs({ projectDir: proj, tasks: [{ id: 'T1', agentType }] })
      return (await lint(p)).filter(f => f.rule === 'agent-type-unresolvable')
    }
    expect(await resolves('proj-only-impl')).toEqual([])
    const missing = await resolves('proj-ghost-impl')
    expect(missing).toHaveLength(1)
    expect(missing[0].message).toContain('.claude/agents')
  } finally { rmSync(proj, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- goalSettledBy

// The hold releases on these tokens with no judge, so one that names nothing would hold the session
// to its ceiling on a typo. Each must name a red-gated task, a mechanical check, `lens` or `rules`.
test('goalSettledBy naming a red-gated task, a mechanical check, lens and rules is fine', async () => {
  const p = base({ tasks: [task()], mechanicalChecks: [{ name: 'dev', cmd: 'bash check.sh' }],
    goalSettledBy: ['red:T1', 'mechanical:dev', 'lens', 'rules'] } as any)
  expect(await rules(p)).not.toContain('goal-settled-by-unknown')
})

test('goalSettledBy naming an unknown task, a task with no redCommand, or an unknown check is MAJOR', async () => {
  const p = base({ tasks: [task(), task({ id: 'T2', redCommand: undefined, redDisposition: 'no-behaviour: docs' })],
    mechanicalChecks: [{ name: 'dev', cmd: 'bash check.sh' }],
    goalSettledBy: ['red:T9', 'red:T2', 'mechanical:nope', 'vibes'] } as any)
  const f = (await lint(p)).filter(x => x.rule === 'goal-settled-by-unknown')
  expect(f.map(x => x.severity)).toEqual(['major', 'major', 'major', 'major'])
  for (const tok of ['red:T9', 'red:T2', 'mechanical:nope', 'vibes']) expect(f.some(x => x.message.includes(tok))).toBe(true)
})

test('parseArgs carries goalSettledBy from the dispatch block', () => {
  const p = parseArgs({ tasks: [], goalSettledBy: ['lens'] })
  expect((p as any).goalSettledBy).toEqual(['lens'])
})
