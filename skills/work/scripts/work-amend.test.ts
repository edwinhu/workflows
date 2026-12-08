/**
 * work-amend.sh decides whether a plan defect is MECHANICALLY fixable, and refuses to guess when
 * the fix would mean choosing scope.
 *
 * The narrow AUTO set is the whole point. Three of the four defect classes the brief named —
 * an acceptance clause naming no command, a redCommand that cannot go red, a writablePath that
 * denied a write — are fixed by AUTHORING a criterion or WIDENING a permission, and both are scope
 * decisions. An amender that invented those would launder a broken brief past the gate. So only
 * three plan-lint rules are auto-amendable, and everything else escalates:
 *
 *   work-accretion            collapse the work cell to its LATEST round marker (by REPLACEMENT,
 *                             which is what the doctrine already mandates for a round amendment)
 *   redcommand-relative-path  rewrite the relative gate path against projectDir
 *   data-outputs-undeclared   when carrying autoDeclare (writable output, passes once declared, no
 *                             task-owned gap), update Data Outputs cells, add a note under the
 *                             table, and append to block.amendments so the spec hash moves
 *
 * Exit codes: 0 an AUTO set exists (and was applied under --apply), 7 something escalates,
 * 1 there are no blocking findings at all.
 *
 * Run: bun test /home/eh/projects/workflows/skills/work/scripts/work-amend.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Tests in this file drive work-dispatch.sh as a real bash subprocess. Bun's 5s per-test default
// is a budget for that subprocess plus whatever else the machine is doing, so under parallel load
// these go red at exactly [5000.xx ms] — contention reported as a defect in the code under test.
// 60s does not hide a hang (a hang never returns and is caught by any finite ceiling); it stops
// standing in for a latency budget this suite never had. Set per file because bun 1.4.0 ignores
// `[test] timeout` in bunfig.toml and applies a preload's setDefaultTimeout to the first file only.
setDefaultTimeout(60_000)

const SCRIPT = `${import.meta.dir}/work-amend.sh`
const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

/** plan-lint's own marker regex is /\bROUND \d+\b|\bRound \d+\s*[—–-]/g — two matches is the defect. */
const ROUND_MARKER = /\bROUND \d+\b|\bRound \d+\s*[—–-]/g

/**
 * A plan and the args.json derived from it, sharing one task table — which is the relationship
 * work-dispatch.sh creates and the amender has to preserve when it rewrites the plan's block.
 */
function fixture(task: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'work-amend-'))
  scratch.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  const plan = join(dir, 'plan.md')
  const argsPath = join(dir, 'args.json')
  const args: Record<string, unknown> = {
    projectDir: dir,
    goal: 'make the thing correct',
    planPath: plan,
    mechanicalChecks: [],
    reviewLenses: [{ key: 'k', agentType: 'Explore', refs: [], prompt: 'raise MAJOR when the work is wrong' }],
    tasks: [task],
  }
  writeFileSync(plan, '# Plan\n\n## Run sizing\n\nnothing parked\n\n' +
    `<!-- work:dispatch\n${JSON.stringify({ runId: 'amend-run', args }, null, 2)}\n-->\n`)
  writeFileSync(argsPath, JSON.stringify(args, null, 2))
  return { dir, plan, argsPath }
}

const CLEAN_TASK = {
  id: 'T1', name: 'one', work: 'Build the thing.', writablePaths: ['src/'], refs: [],
  redCommand: 'bash /abs/scripts/check.sh', acceptance: '`bash /abs/scripts/check.sh` exits 0',
}

/** A work cell carrying two round markers: plan-lint rule work-accretion, severity major. */
const ACCRETED_TASK = {
  ...CLEAN_TASK,
  work: 'ROUND 1 build the thing. ROUND 2 build the thing but handle the empty case too.',
}

/** No redCommand and no redDisposition: plan-lint rule redcommand-missing, severity major. */
const ESCALATING_TASK = {
  id: 'T1', name: 'one', work: 'Build the thing.', writablePaths: ['src/'], refs: [],
  acceptance: 'the thing works',
}

function amend(f: { plan: string; argsPath: string }, ...extra: string[]) {
  try {
    const out = execFileSync('bash', [SCRIPT, '--plan', f.plan, '--args', f.argsPath, ...extra], {
      encoding: 'utf8', timeout: 60_000,
    })
    return { code: 0, out }
  } catch (e: any) {
    return { code: e.status ?? -1, out: (e.stdout ?? '') + (e.stderr ?? '') }
  }
}

/** The task table as it currently stands inside the plan's work:dispatch block. */
function taskInPlan(plan: string): Record<string, any> {
  const src = readFileSync(plan, 'utf8')
  const m = /<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(src)
  if (!m) throw new Error('plan lost its work:dispatch block')
  return JSON.parse(m[1]).args.tasks[0]
}

describe('classification, without --apply', () => {
  test('an accreted work cell is AUTO and exits 0, naming the rule', () => {
    const f = fixture(ACCRETED_TASK)
    const r = amend(f)
    expect(r.code).toBe(0)
    expect(r.out).toContain('work-accretion')
    expect(r.out).toMatch(/AUTO/)
  })

  test('classification alone changes nothing on disk — the plan is byte-identical afterwards', () => {
    const f = fixture(ACCRETED_TASK)
    const before = readFileSync(f.plan, 'utf8')
    expect(amend(f).code).toBe(0)
    expect(readFileSync(f.plan, 'utf8')).toBe(before)
  })

  test('a defect whose fix means choosing SCOPE escalates with exit 7 and is never guessed at', () => {
    const f = fixture(ESCALATING_TASK)
    const r = amend(f)
    expect(r.code).toBe(7)
    expect(r.out).toMatch(/ESCALATE/)
    expect(r.out).toContain('redcommand-missing')
  })

  test('a plan with no blocking findings exits 1 — there is nothing to amend', () => {
    const f = fixture(CLEAN_TASK)
    expect(amend(f).code).toBe(1)
  })
})

describe('application, with --apply', () => {
  test('applying collapses the work cell to ONE round marker and prints a unified diff', () => {
    const f = fixture(ACCRETED_TASK)
    expect((ACCRETED_TASK.work.match(ROUND_MARKER) ?? []).length).toBe(2)
    const r = amend(f, '--apply')
    expect(r.code).toBe(0)
    const work: string = taskInPlan(f.plan).work
    expect((work.match(ROUND_MARKER) ?? []).length).toBe(1)
    // REPLACEMENT, not accretion: the superseded round-1 instruction must be gone, and the
    // surviving instruction must be the LATEST one.
    expect(work).toContain('empty case')
    expect(r.out).toMatch(/^--- /m)
    expect(r.out).toMatch(/^\+\+\+ /m)
  })

  test('the amended plan passes the rule it was amended for — an auto-edit cannot smuggle a broken brief through', () => {
    const f = fixture(ACCRETED_TASK)
    expect(amend(f, '--apply').code).toBe(0)
    // Re-derive args from the amended plan and re-lint: work-accretion must be gone.
    const block = JSON.parse(/<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(readFileSync(f.plan, 'utf8'))![1])
    writeFileSync(f.argsPath, JSON.stringify(block.args, null, 2))
    let lintOut = ''
    try {
      lintOut = execFileSync('bun', [`${import.meta.dir}/plan-lint.ts`, f.argsPath, '--json'], { timeout: 120_000, encoding: 'utf8' })
    } catch (e: any) { lintOut = e.stdout ?? '' }
    const findings = JSON.parse(lintOut).findings as { rule: string; severity: string }[]
    expect(findings.filter(x => x.rule === 'work-accretion')).toEqual([])
  }, 180_000)

  test('--apply on an escalating plan refuses with exit 7 and leaves the plan byte-identical', () => {
    const f = fixture(ESCALATING_TASK)
    const before = readFileSync(f.plan, 'utf8')
    const r = amend(f, '--apply')
    expect(r.code).toBe(7)
    expect(readFileSync(f.plan, 'utf8')).toBe(before)
  })

  test('the prose outside the dispatch block is never touched', () => {
    const f = fixture(ACCRETED_TASK)
    expect(amend(f, '--apply').code).toBe(0)
    const src = readFileSync(f.plan, 'utf8')
    expect(src.startsWith('# Plan\n\n## Run sizing\n\nnothing parked\n')).toBe(true)
  })
})

describe('the second AUTO rule — redcommand-relative-path', () => {
  /**
   * The AUTO set has exactly two rules and only one of them was exercised, so half the auto-amend
   * surface shipped unverified. A relative gate path is auto-fixable precisely because there is no
   * scope decision in it: the correct absolute path is projectDir + the relative path, computed,
   * not chosen.
   */
  const RELATIVE_TASK = {
    id: 'T1', name: 'one', work: 'Build the thing.', writablePaths: ['src/'], refs: [],
    redCommand: 'bash scripts/check.sh',
    acceptance: '`bash scripts/check.sh` exits 0',
  }

  /** The rule only fires when a mechanical check `cd`s to an absolute root, so the two disagree. */
  function relativeFixture() {
    const f = fixture(RELATIVE_TASK)
    const src = readFileSync(f.plan, 'utf8')
    const block = JSON.parse(/<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(src)![1])
    block.args.mechanicalChecks = [{ name: 'tests', cmd: `cd ${f.dir} && bun test` }]
    writeFileSync(f.plan, '# Plan\n\n## Run sizing\n\nnothing parked\n\n' +
      `<!-- work:dispatch\n${JSON.stringify(block, null, 2)}\n-->\n`)
    writeFileSync(f.argsPath, JSON.stringify(block.args, null, 2))
    return f
  }

  test('a relative gate path beside an absolute-cd mechanical check is classified, not ignored', () => {
    const r = amend(relativeFixture())
    // Either it is AUTO (exit 0) — never ESCALATE, and never "nothing to amend".
    expect(r.code).toBe(0)
    expect(r.out).toContain('redcommand-relative-path')
  })

  test('applying rewrites the gate path against projectDir and leaves it a single invocation', () => {
    const f = relativeFixture()
    expect(amend(f, '--apply').code).toBe(0)
    const rc: string = taskInPlan(f.plan).redCommand
    expect(rc).toContain(f.dir)
    expect(rc).not.toMatch(/(^|\s)scripts\/check\.sh/)   // no surviving relative spelling
    // `work` refuses every shell operator in a redCommand at arg-validation, so the rewrite must
    // not have introduced one.
    expect(rc).not.toMatch(/[;&|`$><(){}\n]/)
  })
})

describe('argument handling', () => {
  test('a missing plan or args file is refused with exit 2, never treated as "nothing to amend"', () => {
    const f = fixture(CLEAN_TASK)
    for (const args of [
      ['--plan', join(f.plan, 'absent.md'), '--args', f.argsPath],
      ['--plan', f.plan, '--args', join(f.argsPath, 'absent.json')],
    ]) {
      let code = 0
      try {
        execFileSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
      } catch (e: any) { code = e.status ?? -1 }
      expect(code).toBe(2)
    }
  })
})

describe('the third AUTO rule — data-outputs-undeclared (R23)', () => {
  const DISPATCH = `${import.meta.dir}/work-dispatch.sh`

  function specHash(plan: string): string {
    return execFileSync('bash', [DISPATCH, '--spec-hash', plan], { encoding: 'utf8', timeout: 60_000 }).trim()
  }

  function dataOutputsFixture(opts: {
    tasks?: Record<string, unknown>[]
    rows?: string
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'work-amend-r23-'))
    scratch.push(dir)
    mkdirSync(join(dir, 'data'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(
      join(dir, 'data/table.csv'),
      'statistic,group,event_date,value,numerator,denominator\n' +
        'share,a,2022-01-01,0.1,1,10\nshare,b,2022-01-02,0.2,4,20\n' +
        ['median', 'se', 'diff', 'n']
          .flatMap((s, i) => [`${s},a,2022-01-0${i + 3},1.0,,`, `${s},b,2022-01-0${i + 3},2.0,,`])
          .join('\n') + '\n',
    )
    const plan = join(dir, 'plan.md')
    const argsPath = join(dir, 'args.json')
    const tasks = opts.tasks ?? [{
      id: 'T1',
      name: 'table',
      work: 'Build data/table.csv.',
      writablePaths: ['data/'],
      refs: [],
      redCommand: 'bash /abs/scripts/check.sh',
      acceptance: '`bash /abs/scripts/check.sh` exits 0',
    }]
    const args: Record<string, unknown> = {
      projectDir: dir,
      goal: 'produce summary table',
      planPath: plan,
      mechanicalChecks: [],
      reviewLenses: [{ key: 'k', agentType: 'Explore', refs: [], prompt: 'raise MAJOR when the work is wrong' }],
      tasks,
    }
    const rows = opts.rows ??
      '| data/table.csv | one row per statistic x group | statistic, group | event_date: 2020-01-01..2025-12-31 |\n'
    writeFileSync(
      plan,
      '# Plan\n\n## Data Outputs\n\n' +
        '| Path | Grain | Key Columns | Required Window |\n' +
        '|---|---|---|---|\n' +
        rows +
        '\n## Run sizing\n\nnothing parked\n\n' +
        `<!-- work:dispatch\n${JSON.stringify({ runId: 'r23-run', args }, null, 2)}\n-->\n`,
    )
    writeFileSync(argsPath, JSON.stringify(args, null, 2))
    return { dir, plan, argsPath }
  }

  test('R23 findings with autoDeclare classify AUTO, --apply rewrites table/note/block, moves spec hash, and clears on re-run', () => {
    const f = dataOutputsFixture()
    const hashBefore = specHash(f.plan)

    // Classify only: exit 0, plan untouched
    const beforePlan = readFileSync(f.plan, 'utf8')
    const cls = amend(f)
    expect(cls.code).toBe(0)
    expect(cls.out).toContain('data-outputs-undeclared')
    expect(cls.out).toMatch(/AUTO/)
    expect(readFileSync(f.plan, 'utf8')).toBe(beforePlan)

    // Apply: exit 0, prints AUTO-DECLARED before diff, rewrites table + note + block.amendments
    const app = amend(f, '--apply')
    expect(app.code).toBe(0)
    const autoLine = 'AUTO-DECLARED data/table.csv: Key Columns "statistic, group" -> "pk: statistic, group; sparse: numerator, denominator"; Required Window "event_date: 2020-01-01..2025-12-31" -> "n/a"'
    expect(app.out).toContain(autoLine)
    expect(app.out.indexOf(autoLine)).toBeLessThan(app.out.indexOf('--- '))

    const afterPlan = readFileSync(f.plan, 'utf8')
    expect(afterPlan).toContain(
      '| data/table.csv | one row per statistic x group | pk: statistic, group; sparse: numerator, denominator | n/a |',
    )
    expect(afterPlan).toMatch(
      /\| data\/table\.csv \|[^\n]*\|\n\nAmended by work-amend \(\d{4}-\d{2}-\d{2}\): auto-declared Key Columns\/Required Window for data\/table\.csv; the computed declaration cures every ds-dq check it raised\. Recorded in the dispatch block's amendments\.\n/,
    )

    // Block carries top-level amendments entry
    const m = /<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(afterPlan)
    expect(m).not.toBeNull()
    const block = JSON.parse(m![1])
    expect(Array.isArray(block.amendments)).toBe(true)
    expect(block.amendments.length).toBe(1)
    expect(block.amendments[0].rule).toBe('data-outputs-undeclared')
    expect(block.amendments[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(block.amendments[0].declared).toEqual([{
      path: 'data/table.csv',
      keyColumns: 'pk: statistic, group; sparse: numerator, denominator',
      requiredWindow: 'n/a',
      was: {
        keyColumns: 'statistic, group',
        requiredWindow: 'event_date: 2020-01-01..2025-12-31',
      },
    }])

    // Spec hash moved so redispatch archives the amended snapshot
    const hashAfter = specHash(f.plan)
    expect(hashAfter).not.toBe(hashBefore)

    // Re-run of work-amend on the amended plan reports no blocking finding
    const rerun = amend(f)
    expect(rerun.code).toBe(1)
    expect(rerun.out).toContain('nothing to amend')
  }, 360_000)

  test('an undeclared output outside writablePaths escalates (exit 7) and --apply leaves the plan byte-identical', () => {
    const f = dataOutputsFixture({
      tasks: [{
        id: 'T1',
        name: 'code',
        work: 'Edit src/app.py.',
        writablePaths: ['src/'],
        refs: [],
        redCommand: 'bash /abs/scripts/check.sh',
        acceptance: '`bash /abs/scripts/check.sh` exits 0',
      }],
    })
    const before = readFileSync(f.plan, 'utf8')
    const cls = amend(f)
    expect(cls.code).toBe(7)
    expect(cls.out).toMatch(/ESCALATE/)
    expect(cls.out).toContain('data-outputs-undeclared')

    const app = amend(f, '--apply')
    expect(app.code).toBe(7)
    expect(readFileSync(f.plan, 'utf8')).toBe(before)
  }, 180_000)

  test('R23 autoDeclare findings alongside an escalating blocking finding exit 7 and amend nothing', () => {
    const f = dataOutputsFixture({
      tasks: [{
        id: 'T1',
        name: 'table',
        work: 'Build data/table.csv.',
        writablePaths: ['data/'],
        refs: [],
        // Missing redCommand & redDisposition -> redcommand-missing (major, escalating)
        acceptance: 'table is built',
      }],
    })
    const before = readFileSync(f.plan, 'utf8')
    const cls = amend(f)
    expect(cls.code).toBe(7)
    expect(cls.out).toMatch(/ESCALATE/)
    expect(cls.out).toContain('redcommand-missing')

    const app = amend(f, '--apply')
    expect(app.code).toBe(7)
    expect(readFileSync(f.plan, 'utf8')).toBe(before)
  }, 180_000)

  test('R23 autoDeclare and work-accretion apply together in one --apply pass', () => {
    const f = dataOutputsFixture({
      tasks: [{
        id: 'T1',
        name: 'table',
        work: 'ROUND 1 build data/table.csv. ROUND 2 rebuild data/table.csv cleanly.',
        writablePaths: ['data/'],
        refs: [],
        redCommand: 'bash /abs/scripts/check.sh',
        acceptance: '`bash /abs/scripts/check.sh` exits 0',
      }],
    })
    const r = amend(f, '--apply')
    expect(r.code).toBe(0)
    expect(r.out).toContain('AUTO-DECLARED data/table.csv:')
    const work: string = taskInPlan(f.plan).work
    expect((work.match(ROUND_MARKER) ?? []).length).toBe(1)
    expect(work).toContain('rebuild data/table.csv cleanly')
    expect(readFileSync(f.plan, 'utf8')).toContain(
      '| data/table.csv | one row per statistic x group | pk: statistic, group; sparse: numerator, denominator | n/a |',
    )
  }, 180_000)

  test('R23 --apply exits 2 and leaves the plan byte-identical when the table row or header column is missing', () => {
    const f = dataOutputsFixture()
    // Stub plan-lint emitting an autoDeclare for a path absent from the Data Outputs table
    const stub = join(f.dir, 'stub-lint.ts')
    writeFileSync(
      stub,
      `console.log(JSON.stringify({ findings: [{ rule: 'data-outputs-undeclared', severity: 'major', where: 'data output data/missing.csv', message: 'm', autoDeclare: { path: 'data/missing.csv', keyColumns: 'pk: id', requiredWindow: 'n/a' } }] }))\n`,
    )
    const before = readFileSync(f.plan, 'utf8')
    let code = 0
    let out = ''
    try {
      out = execFileSync('bash', [SCRIPT, '--plan', f.plan, '--args', f.argsPath, '--apply'], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, WORK_PLAN_LINT: stub },
      })
    } catch (e: any) {
      code = e.status ?? -1
      out = (e.stdout ?? '') + (e.stderr ?? '')
    }
    expect(code).toBe(2)
    expect(out).toMatch(/work-amend:/)
    expect(readFileSync(f.plan, 'utf8')).toBe(before)

    // Missing required header column (Required Window omitted)
    const badHeaderPlan = join(f.dir, 'bad-header.md')
    const raw = readFileSync(f.plan, 'utf8').replace(
      '| Path | Grain | Key Columns | Required Window |\n|---|---|---|---|\n| data/table.csv | one row per statistic x group | statistic, group | event_date: 2020-01-01..2025-12-31 |',
      '| Path | Grain | Key Columns |\n|---|---|---|\n| data/missing.csv | one row | id |',
    )
    writeFileSync(badHeaderPlan, raw)
    code = 0
    out = ''
    try {
      out = execFileSync('bash', [SCRIPT, '--plan', badHeaderPlan, '--args', f.argsPath, '--apply'], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, WORK_PLAN_LINT: stub },
      })
    } catch (e: any) {
      code = e.status ?? -1
      out = (e.stdout ?? '') + (e.stderr ?? '')
    }
    expect(code).toBe(2)
    expect(out).toMatch(/work-amend:/)
    expect(readFileSync(badHeaderPlan, 'utf8')).toBe(raw)
  })
})
