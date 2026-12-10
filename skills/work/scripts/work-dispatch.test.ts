// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the task rows and lenses here are INPUT to
// the linter under test, and several omit refs precisely so a test can assert the linter
// catches that. Declaring refs on them would delete the case.
/**
 * work-dispatch.sh executes every active task's `redCommand` BEFORE dispatching, and refuses a
 * probe that could not run or that already passes.
 *
 * the work skill detects `red-not-red` and `green-not-green` at RUN time — after two probe agents, an
 * implementer, a verifier, five lenses and five mechanical checks have already been paid for. Both
 * verdicts are decidable at DISPATCH time from the same command, one round earlier. Observed
 * 2026-08-13: four tasks scored `green-not-green` for a whole round because their `redCommand` was
 * `python3 -m pytest …` and bare `python3` has no pytest — an import error read as a verdict.
 *
 * Run: bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-dispatch.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useTmp } from '../../../tests/helpers/tmp.ts'

const mkTmp = useTmp()

// Tests in this file drive work-dispatch.sh as a real bash subprocess. Bun's 5s per-test default
// is a budget for that subprocess plus whatever else the machine is doing, so under parallel load
// these go red at exactly [5000.xx ms] — contention reported as a defect in the code under test.
// 60s does not hide a hang (a hang never returns and is caught by any finite ceiling); it stops
// standing in for a latency budget this suite never had. Set per file because bun 1.4.0 ignores
// `[test] timeout` in bunfig.toml and applies a preload's setDefaultTimeout to the first file only.
setDefaultTimeout(120_000)

const SCRIPT = `${import.meta.dir}/work-dispatch.sh`
const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

/** A shell script in the fixture, so a `redCommand` is one invocation the way arg-validation demands. */
function script(dir: string, name: string, body: string) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  const p = join(dir, 'scripts', name)
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}

/**
 * A lint-CLEAN plan whose single task carries `redCommand`, so the only refusal a test can produce
 * is the probe one it asks for.
 */
function fixture(opts: { redCommand: string; extraArgs?: Record<string, unknown>; tasks?: unknown[] } ) {
  const dir = mkTmp('work-dispatch-')
  scratch.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  const plan = join(dir, 'plan.md')
  const args = {
    projectDir: dir,
    goal: 'make the thing correct',
    tasks: opts.tasks ?? [{
      id: 'T1', name: 'one', work: 'do the thing', writablePaths: ['src/'], refs: [],
      redCommand: opts.redCommand, acceptance: '`bash scripts/check.sh` exits 0',
    }],
    mechanicalChecks: [{ name: 'tests', cmd: 'bun test' }],
    lens: { agentType: 'Explore', refs: [], prompt: 'raise MAJOR when the work is wrong' },
    ...(opts.extraArgs ?? {}),
  }
  writeFileSync(plan, '# Plan\n\n## Run sizing\n\nnothing parked\n\n' +
    `<!-- work:dispatch\n${JSON.stringify({ runId: 'probe-run', args }, null, 2)}\n-->\n`)
  return { dir, plan, runDir: join(dir, '.work', 'probe-run'), argsPath: join(dir, '.work', 'probe-run', 'args.preview.json') }
}

/** Dispatch, stopped short of the goal self-send and the farm-out. The probe still runs. */
function dispatch(f: { dir: string; plan: string }, ...extra: string[]) {
  try {
    const stdout = execFileSync('bash', [SCRIPT, '--provider', 'claude', ...extra, f.plan], { timeout: 120_000,
      encoding: 'utf8', cwd: f.dir, env: { ...process.env, WORK_DISPATCH_DRYRUN: '1' },
    })
    return { code: 0, out: stdout }
  } catch (e: any) {
    return { code: e.status ?? -1, out: (e.stdout ?? '') + (e.stderr ?? '') }
  }
}

describe('argument parsing', () => {
  test('a flag after the plan path is refused, not ignored', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    try {
      execFileSync('bash', [SCRIPT, f.plan, '--provider', 'gemini'], { timeout: 120_000,
        encoding: 'utf8', cwd: f.dir, env: { ...process.env, WORK_DISPATCH_DRYRUN: '1' },
      })
      throw new Error('should have failed')
    } catch (e: any) {
      expect(e.status).toBe(2)
      const out = (e.stdout || '') + (e.stderr || '')
      expect(out).toMatch(/unexpected argument\(s\) after the plan path/)
      expect(out).toMatch(/--provider gemini/)
      // It should fail before any side effects (run dir is not created)
      expect(existsSync(f.runDir)).toBe(false)
    }
  })
})

describe('the goal names the round budget work actually enforces', () => {
  /**
   * The clause reads `args.rounds` — the per-round counter work-redispatch increments and hard-stops
   * at `maxRounds` (exit 4 beyond it). Composed against `goalTurns` instead, it names a number the
   * counter can never reach: observed 2026-08-27, a goal saying "reads 24 or more" against a
   * maxRounds of 3. The round escape was dead, which is how a 10-minute wall clock became the only
   * escape that ever fired.
   *
   * WORK_GOAL_PRINT composes the goal and stops, running no commands and writing no args.json —
   * the goal is otherwise sent as the last act of a real dispatch, where a test cannot observe it.
   */
  function goalOf(f: { dir: string; plan: string }, env: Record<string, string> = {}) {
    return execFileSync('bash', [SCRIPT, '--provider', 'claude', f.plan], { timeout: 120_000,
      // BOTH seams, deliberately. WORK_GOAL_PRINT is what this test exercises; WORK_DISPATCH_DRYRUN
      // is the backstop. Observed 2026-08-27: while WORK_GOAL_PRINT was still RED, these three
      // tests fell through to a FULL dispatch — a real farm-out against a /tmp fixture, agents paid
      // for, and a `/goal` naming that fixture self-sent into the developer's own session. A test
      // that invokes this script must never be one broken branch away from dispatching.
      encoding: 'utf8', cwd: f.dir,
      env: { ...process.env, WORK_GOAL_PRINT: '1', WORK_DISPATCH_DRYRUN: '1', ...env },
    })
  }

  test('the rounds clause names maxRounds, not goalTurns', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh', extraArgs: { maxRounds: 5 } })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    const goal = goalOf(f)
    expect(goal).toMatch(/reads 5 or more/)
    expect(goal).not.toMatch(/reads 12 or more/)   // goalTurns' default, the value it used to name
  })

  test('the default round budget is work\'s own, so an unstated maxRounds is still reachable', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    expect(goalOf(f)).toMatch(/reads 6 or more/)
  })

  test('composing the goal writes nothing and dispatches nothing', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh', extraArgs: { maxRounds: 5 } })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    goalOf(f)
    expect(existsSync(f.argsPath)).toBe(false)
  })
})

describe('the redCommand probe runs at dispatch, not a round later', () => {
  test('a redCommand that genuinely fails a test PROCEEDS — non-zero with a real test result is the RED `work` wants', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-probe T1: red\b/)
    expect(existsSync(f.argsPath)).toBe(true)
  })

  test('exit 127 is refused as could-not-run — the command was never found, so its exit code is not a verdict', () => {
    const f = fixture({ redCommand: 'bash scripts/absent.sh' })
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/BLOCKED/)
    expect(r.out).toMatch(/could-not-run/)
    expect(r.out).toMatch(/T1/)
    expect(r.out).toMatch(/scripts\/absent\.sh/)
  })

  test('the live failure mode: `python3 -m pytest` with no pytest is could-not-run, not green-not-green', () => {
    const f = fixture({ redCommand: 'python3 -m pytest tests/' })
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/could-not-run/)
    expect(r.out).toMatch(/pytest/)
  })

  test('exit 1 is recorded in args.redBefore, and every file a redCommand names is hashed into redSuiteHashes', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-suite: 1 file\(s\) hashed; redBefore recorded for 1 task\(s\)/)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(a.redBefore).toEqual({ T1: { exitCode: 1, output: '1 failed' } })
    const sha = new Bun.CryptoHasher('sha256').update(readFileSync(join(f.dir, 'scripts/check.sh'))).digest('hex')
    expect(a.redSuiteHashes).toEqual({ 'scripts/check.sh': sha })
  })

  // Observed 2026-10-02 (secreg): `--course /home/eh/areas/secreg` hashed all 1290 files of the
  // course tree, .canvas-token included, and the 168 KB args then died E2BIG on farm.sh's argv.
  test('a directory argument contributes only its test files, and a secret-looking file is never read', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh --course course' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const course = join(f.dir, 'course')
    for (const d of ['notes', 'slides', 'tests']) mkdirSync(join(course, d), { recursive: true })
    for (let i = 0; i < 400; i++) writeFileSync(join(course, 'notes', `n${i}.typ`), `= ${i}\n`)
    writeFileSync(join(course, '.canvas-token'), 'SECRET')
    writeFileSync(join(course, '.env'), 'KEY=SECRET')
    writeFileSync(join(course, 'tests', 'test_notes.py'), 'def test(): assert False\n')
    writeFileSync(join(course, 'slides', 'deck.test.ts'), 'test("x", () => {})\n')
    writeFileSync(join(f.dir, 'scripts', 'api-token'), 'SECRET')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(Object.keys(a.redSuiteHashes).sort()).toEqual(
      ['course/slides/deck.test.ts', 'course/tests/test_notes.py', 'scripts/check.sh'])
    expect(JSON.stringify(a).length).toBeLessThan(8_000)
  })

  test('a named test directory contributes all its files, helpers included', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh tests' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    mkdirSync(join(f.dir, 'tests'), { recursive: true })
    writeFileSync(join(f.dir, 'tests', 'helpers.py'), 'X = 1\n')
    expect(dispatch(f).code).toBe(0)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(Object.keys(a.redSuiteHashes).sort()).toEqual(['scripts/check.sh', 'tests/helpers.py'])
  })

  test('a secret-looking file the redCommand names explicitly is still never hashed', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh .canvas-token' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    writeFileSync(join(f.dir, '.canvas-token'), 'SECRET')
    expect(dispatch(f).code).toBe(0)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(Object.keys(a.redSuiteHashes)).toEqual(['scripts/check.sh'])
  })

  // Observed 2026-11-28 (mail-bridge 1128-pimdir-parity-2): T4's only writablePath was also in
  // redSuiteHashes because a redCommand named it; work-checks.sh failed CRITICAL after a full round.
  test('red-suite file overlapping a task writablePath (exact path) refuses dispatch before spending', () => {
    const f = fixture({
      redCommand: 'unused',
      tasks: [
        { id: 'T1', name: 'one', work: 'fix src', writablePaths: ['src/'], refs: [],
          redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts',
          acceptance: '`bash scripts/check.sh tests/gates/archive-removed.test.ts` exits 0' },
        { id: 'T4', name: 'four', work: 'update gate test', writablePaths: ['tests/gates/archive-removed.test.ts'], refs: [],
          redDisposition: 'covered by T1', acceptance: '`bash scripts/check.sh` exits 0' },
      ],
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    mkdirSync(join(f.dir, 'tests/gates'), { recursive: true })
    writeFileSync(join(f.dir, 'tests/gates/archive-removed.test.ts'), 'test("x", () => {})\n')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toContain(
      'red suite file tests/gates/archive-removed.test.ts is writable by T4: the gate pins its hash, so that task cannot edit it — drop it from the red suite (redCommand/redSuite) or make the task verify-only',
    )
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('red-suite file inside a directory writablePath refuses dispatch before spending', () => {
    const f = fixture({
      redCommand: 'unused',
      tasks: [
        { id: 'T1', name: 'one', work: 'fix src', writablePaths: ['src/'], refs: [],
          redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts',
          acceptance: '`bash scripts/check.sh tests/gates/archive-removed.test.ts` exits 0' },
        { id: 'T4', name: 'four', work: 'update gate tests', writablePaths: ['tests/gates/'], refs: [],
          redDisposition: 'covered by T1', acceptance: '`bash scripts/check.sh` exits 0' },
      ],
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    mkdirSync(join(f.dir, 'tests/gates'), { recursive: true })
    writeFileSync(join(f.dir, 'tests/gates/archive-removed.test.ts'), 'test("x", () => {})\n')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toContain(
      'red suite file tests/gates/archive-removed.test.ts is writable by T4: the gate pins its hash, so that task cannot edit it — drop it from the red suite (redCommand/redSuite) or make the task verify-only',
    )
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('red_probe_gate (--red-probe) itself refuses exact, directory-writable, and directory-expanded red-suite overlaps', () => {
    const dir = mkTmp('work-redprobe-overlap-')
    scratch.push(dir)
    script(dir, 'check.sh', 'echo "1 failed"\nexit 1')
    mkdirSync(join(dir, 'tests/gates'), { recursive: true })
    writeFileSync(join(dir, 'tests/gates/archive-removed.test.ts'), 'test("x", () => {})\n')
    const probe = (argsObj: Record<string, unknown>) => {
      const p = join(dir, 'args.json')
      writeFileSync(p, JSON.stringify({ projectDir: dir, ...argsObj }, null, 2))
      try {
        const out = execFileSync('bash', [SCRIPT, '--red-probe', p], { encoding: 'utf8', cwd: dir, timeout: 60_000 })
        return { code: 0, out }
      } catch (e: any) {
        return { code: e.status ?? -1, out: (e.stdout ?? '') + (e.stderr ?? '') }
      }
    }
    const want = 'red suite file tests/gates/archive-removed.test.ts is writable by T4: the gate pins its hash, so that task cannot edit it — drop it from the red suite (redCommand/redSuite) or make the task verify-only'
    // Exact path overlap
    const exact = probe({
      tasks: [
        { id: 'T1', writablePaths: ['src/'], redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts' },
        { id: 'T4', writablePaths: ['tests/gates/archive-removed.test.ts'] },
      ],
    })
    expect(exact.code).toBe(3)
    expect(exact.out).toContain(want)
    // Directory writablePath containing the test file
    const dirW = probe({
      tasks: [
        { id: 'T1', writablePaths: ['src/'], redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts' },
        { id: 'T4', writablePaths: ['tests/'] },
      ],
    })
    expect(dirW.code).toBe(3)
    expect(dirW.out).toContain(want)
    // Directory-expanded redCommand (`tests`) containing a file writable by T4
    const dirExpanded = probe({
      tasks: [
        { id: 'T1', writablePaths: ['src/'], redCommand: 'bash scripts/check.sh tests' },
        { id: 'T4', writablePaths: ['tests/gates/archive-removed.test.ts'] },
      ],
    })
    expect(dirExpanded.code).toBe(3)
    expect(dirExpanded.out).toContain(want)
    // No overlap proceeds
    const clean = probe({
      tasks: [
        { id: 'T1', writablePaths: ['src/'], redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts' },
        { id: 'T4', writablePaths: ['lib/'] },
      ],
    })
    expect(clean.code).toBe(0)
  })

  test('disjoint red-suite file and writablePaths proceed as before', () => {
    const f = fixture({
      redCommand: 'unused',
      tasks: [
        { id: 'T1', name: 'one', work: 'fix src', writablePaths: ['src/'], refs: [],
          redCommand: 'bash scripts/check.sh tests/gates/archive-removed.test.ts',
          acceptance: '`bash scripts/check.sh tests/gates/archive-removed.test.ts` exits 0' },
        { id: 'T4', name: 'four', work: 'fix lib', writablePaths: ['lib/'], refs: [],
          redDisposition: 'covered by T1', acceptance: '`bash scripts/check.sh` exits 0' },
      ],
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    mkdirSync(join(f.dir, 'tests/gates'), { recursive: true })
    writeFileSync(join(f.dir, 'tests/gates/archive-removed.test.ts'), 'test("x", () => {})\n')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(existsSync(f.argsPath)).toBe(true)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(Object.keys(a.redSuiteHashes).sort()).toEqual(['scripts/check.sh', 'tests/gates/archive-removed.test.ts'])
  })

  // Every probed red-not-red refuses (exit 3, nothing dispatched, args untouched) — first dispatch
  // and redispatch alike; carried proven pairs are never probed.
  test('exit 0 on a first dispatch refuses as red-not-red (exit 3, nothing dispatched, args untouched)', () => {
    const f = fixture({ redCommand: 'bash scripts/green.sh' })
    script(f.dir, 'green.sh', 'echo "3 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/BLOCKED:.*redCommand probe\(s\) refused at dispatch/)
    expect(r.out).toMatch(/T1: red-not-red \(exit 0\)/)
    expect(r.out).toMatch(/command: bash scripts\/green\.sh/)
    expect(r.out).toMatch(/output:\s+3 passed/)
    expect(r.out).toMatch(/already passes before the work — if the work is genuinely done, give the task redDisposition/)
    expect(r.out).toMatch(/if a previous round already made this pass, its red-green pair was not proven — disposition the task/)
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('redispatch (priorResults, no proven pair) refuses red-not-red', () => {
    const f = fixture({
      redCommand: 'bash scripts/green.sh',
      extraArgs: { priorResults: { implemented: [{ id: 'T1', done: true }] } },
    })
    script(f.dir, 'green.sh', 'echo "3 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/BLOCKED:.*redCommand probe\(s\) refused at dispatch/)
    expect(r.out).toMatch(/T1: red-not-red \(exit 0\)/)
    expect(r.out).toMatch(/if a previous round already made this pass, its red-green pair was not proven — disposition the task/)
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('--no-red-probe on a first dispatch with exit 0 still records redBefore and does not refuse', () => {
    const f = fixture({ redCommand: 'bash scripts/green.sh' })
    script(f.dir, 'green.sh', 'echo "3 passed"\nexit 0')
    const r = dispatch(f, '--no-red-probe')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-not-red/)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(a.redBefore.T1.exitCode).toBe(0)
    expect(a.redBefore.T1.output).toMatch(/3 passed/)
  })

  test('a non-zero exit with no test output at all is could-not-run — silence is not evidence of a failing test', () => {
    const f = fixture({ redCommand: 'bash scripts/silent.sh' })
    script(f.dir, 'silent.sh', 'exit 1')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/no test output/)
  })

  test('only the tasks that will actually run are probed — a redCommand outside onlyTasks is not executed', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      tasks: [
        { id: 'T1', name: 'one', work: 'w', writablePaths: ['src/a'], refs: [], redCommand: 'bash scripts/check.sh', acceptance: '`bash scripts/check.sh` exits 0' },
        { id: 'T2', name: 'two', work: 'w', writablePaths: ['src/b'], refs: [], redCommand: 'bash scripts/green.sh', acceptance: '`bash scripts/green.sh` exits 0' },
      ],
      extraArgs: { onlyTasks: ['T1'] },
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    script(f.dir, 'green.sh', 'echo "3 passed"\nexit 0')  // would be red-not-red if it were probed
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-probe T1/)
    expect(r.out).not.toMatch(/red-probe T2/)
  })

  test('a suite that never LOADED is could-not-run — an import error is not a behavioural red', () => {
    // dev CLARIFY axis 5 refuses this shape in prose; before this rule the probe accepted it.
    // Measured: pytest exits 2 and prints "1 error in 0.04s", which the EVIDENCE regex matches,
    // so a plan whose surface did not exist yet dispatched on a red that proved nothing.
    const f = fixture({ redCommand: 'bash scripts/collect.sh' })
    script(f.dir, 'collect.sh', 'echo "ERROR test_x.py"\necho "Interrupted: 1 error during collection"\necho "1 error in 0.04s"\nexit 2')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/never loaded/)
  })

  test('a genuine assertion failure is still red — the collection rule must not eat real reds', () => {
    const f = fixture({ redCommand: 'bash scripts/assert.sh' })
    script(f.dir, 'assert.sh', 'echo "E   AssertionError: 2 != 1"\necho "1 failed in 0.05s"\nexit 1')
    const r = dispatch(f)
    expect(r.out).toMatch(/red-probe .*: red /)
  })

  test('a readOnly run probes nothing — no redCommand is dispatched there either', () => {
    const f = fixture({ redCommand: 'bash scripts/green.sh', extraArgs: { readOnly: true } })
    script(f.dir, 'green.sh', 'echo "3 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-probe: readOnly/)
  })

  // TIER 2b. The hole this closes, precisely: red_probe_gate returns early on readOnly, and a
  // readOnly run's entire gate is its mechanicalChecks — so before this, a `readOnly` dispatch
  // executed NOTHING at baseline. Measured 2026-08-13: a slides mechanicalCheck leg exited 127
  // (the script did not exist) and survived eight rounds of plan review, because nothing ran it.
  test('a mechanicalCheck that exits 127 at baseline REFUSES the dispatch', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh',
      extraArgs: { mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/absent-checker.sh' }] } })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/mech-probe gate: exit 127/)
    expect(r.out).toMatch(/CRITICAL gate-command-not-found/)
    expect(r.out).toMatch(/cannot run at BASELINE/)
  })

  test('the mechanical baseline is probed on a readOnly run, where it IS the whole gate', () => {
    const f = fixture({ redCommand: 'bash scripts/green.sh',
      extraArgs: { readOnly: true, tasks: [],
        mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/absent-checker.sh' }] } })
    const r = dispatch(f)
    expect(r.out).toMatch(/red-probe: readOnly/)      // TIER 2 still opts out, as before
    expect(r.code).toBe(3)                             // TIER 2b does not
    expect(r.out).toMatch(/mech-probe gate: exit 127/)
  })

  test('a readOnly plan with tasks: [] is lintable — TIER 1 must not refuse the shape TIER 2b exists for', () => {
    const f = fixture({ redCommand: 'bash scripts/green.sh',
      extraArgs: { readOnly: true, tasks: [],
        mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/passing.sh' }] } })
    script(f.dir, 'passing.sh', 'exit 0')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/0 finding\(s\) over 0 task\(s\)/)
    expect(r.out).toMatch(/mech-probe gate: exit 0/)
  })

  test('a mechanicalCheck that merely FAILS at baseline proceeds — a red baseline is normal', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh',
      extraArgs: { mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/failing.sh' }] } })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    script(f.dir, 'failing.sh', 'echo "2 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/mech-probe gate: exit 1/)
  })

  test('a mechanicalCheck that exits 2 (COULD-NOT-CHECK) at baseline REFUSES the dispatch', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh',
      extraArgs: { mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/cnc.sh' }] } })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    script(f.dir, 'cnc.sh', 'echo "COULD-NOT-CHECK: leg tests printed no count line" >&2\nexit 2')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/mech-probe gate: exit 2/)
    expect(r.out).toMatch(/CRITICAL gate-could-not-check/)
    expect(r.out).toMatch(/leg tests printed no count line/)
  })

  test('--no-mech-probe is the escape hatch and keeps the red probe running', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh',
      extraArgs: { mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/absent-checker.sh' }] } })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f, '--no-mech-probe')
    expect(r.code).toBe(0)
    expect(r.out).not.toMatch(/mech-probe/)
    expect(r.out).toMatch(/red-probe T1: red\b/)       // TIER 2 still ran
  })

  test('--no-red-probe is the escape hatch and keeps plan-lint running', () => {
    const f = fixture({ redCommand: 'bash scripts/absent.sh' })
    const r = dispatch(f, '--no-red-probe')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/finding\(s\) over 1 task\(s\)/)   // plan-lint still ran
  })

  test('--no-lint drops both dispatch gates, as its own text promises', () => {
    const f = fixture({ redCommand: 'bash scripts/absent.sh' })
    expect(dispatch(f, '--no-lint').code).toBe(0)
  })
})

// Observed 2026-10-23 (1023-slides-05-sec-review2): an acceptanceCmd over-escaped to `\\b` could
// never pass, and nothing ran it before the round — the red probe ran redCommand only.
describe('each acceptanceCmd runs once at baseline, beside the red probe, and never refuses', () => {
  const accTask = (id: string, acceptanceCmd: string, redCommand?: string) => ({
    id, name: id, work: 'w', writablePaths: [`src/${id}`], refs: [], acceptanceCmd,
    ...(redCommand ? { redCommand } : { redDisposition: 'acceptance-only task' }),
    acceptance: `\`${acceptanceCmd}\` exits 0`,
  })

  test('acceptanceBefore records each exit code, on the red-probe line and for an acceptance-only task', () => {
    const f = fixture({ redCommand: 'unused', tasks: [
      accTask('T1', 'bash scripts/acc1.sh', 'bash scripts/check.sh'),
      accTask('T2', 'bash scripts/acc2.sh'),
    ] })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    script(f.dir, 'acc1.sh', 'echo "acc one"\nexit 1')
    script(f.dir, 'acc2.sh', 'echo "acc two"\nexit 2')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-probe T1: red \(exit 1\) — .*· acceptance-before: exit 1/)
    expect(r.out).toMatch(/acceptance-before T2: exit 2/)
    expect(r.out).not.toMatch(/WARNING acceptance-before/)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(a.acceptanceBefore).toEqual({
      T1: { exitCode: 1, output: 'acc one' }, T2: { exitCode: 2, output: 'acc two' } })
  })

  test('an acceptanceCmd that exits 0 before the work WARNS and the dispatch still proceeds', () => {
    const f = fixture({ redCommand: 'unused', tasks: [accTask('T1', 'bash scripts/acc.sh')] })
    script(f.dir, 'acc.sh', 'echo ok\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/WARNING acceptance-before T1: acceptanceCmd exits 0 before any work/)
    expect(existsSync(f.argsPath)).toBe(true)
    expect(JSON.parse(readFileSync(f.argsPath, 'utf8')).acceptanceBefore.T1.exitCode).toBe(0)
  })

  test('the acceptance probe honours WORK_RED_PROBE_TIMEOUT and records a timeout as -1, refusing nothing', () => {
    const f = fixture({ redCommand: 'unused', tasks: [accTask('T1', 'bash scripts/slow.sh')] })
    script(f.dir, 'slow.sh', 'sleep 30')
    const t0 = Date.now()
    const out = execFileSync('bash', [SCRIPT, '--provider', 'claude', f.plan], { timeout: 120_000,
      encoding: 'utf8', cwd: f.dir, env: { ...process.env, WORK_DISPATCH_DRYRUN: '1', WORK_RED_PROBE_TIMEOUT: '1' },
    })
    expect(Date.now() - t0).toBeLessThan(25_000)
    expect(out).toMatch(/acceptance-before T1: n\/a/)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(a.acceptanceBefore.T1.exitCode).toBe(-1)
    expect(a.acceptanceBefore.T1.output).toMatch(/still running after 1s/)
  })

  test('--no-red-probe still records acceptanceBefore', () => {
    const f = fixture({ redCommand: 'unused', tasks: [accTask('T1', 'bash scripts/acc.sh', 'bash scripts/check.sh')] })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    script(f.dir, 'acc.sh', 'exit 1')
    expect(dispatch(f, '--no-red-probe').code).toBe(0)
    expect(JSON.parse(readFileSync(f.argsPath, 'utf8')).acceptanceBefore).toEqual({ T1: { exitCode: 1, output: '' } })
  })
})

describe('a probe refusal is atomic — the run is left exactly as it was', () => {
  test('nothing is dispatched and args.json is never created on a first dispatch', () => {
    const f = fixture({ redCommand: 'bash scripts/absent.sh' })
    expect(dispatch(f).code).toBe(3)
    expect(existsSync(f.argsPath)).toBe(false)
    expect(existsSync(join(f.runDir, '.args.lint.json'))).toBe(false)
  })

  test('rounds, args.json and result.json are byte-identical after a refusal', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)                       // a real args.json, from a clean round

    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    a.rounds = 5
    writeFileSync(f.argsPath, JSON.stringify(a, null, 2) + '\n')
    writeFileSync(join(f.runDir, 'result.json'), JSON.stringify({
      overallPass: false, verdict: 'FAIL',
      tasksThatFlagged: ['T1'], mechanicalThatFailed: [], lensesThatFlagged: [],
      findings: [],
    }, null, 2) + '\n')

    const argsBefore = readFileSync(f.argsPath, 'utf8')
    const resultBefore = readFileSync(join(f.runDir, 'result.json'), 'utf8')

    // probe refusals (could-not-run or red-not-red) leave args.json and result.json untouched
    script(f.dir, 'check.sh', 'exit 1')   // non-zero with no test output: could-not-run
    expect(dispatch(f).code).toBe(3)

    expect(readFileSync(f.argsPath, 'utf8')).toBe(argsBefore)
    expect(JSON.parse(readFileSync(f.argsPath, 'utf8')).rounds).toBe(5)
    expect(readFileSync(join(f.runDir, 'result.json'), 'utf8')).toBe(resultBefore)
  }, 240_000)
})

/**
 * The plan file is NOT work's, and nothing preserves it: `.claude/plans/` is gitignored scratch, and
 * re-entering plan mode in the same session OVERWRITES the file the harness told it to overwrite.
 * Measured 2026-08-13: the plan behind dotfiles 025c90a2 was destroyed that way and recoverable only
 * from a session transcript. Each round's work-checks.sh re-hashes `planPath` against `specHash`, so after
 * an overwrite the hash proves only that the spec CHANGED — it cannot say what was approved.
 *
 * So dispatch archives the exact bytes it hashed into the run dir, next to args.json. The name is
 * content-addressed, which is what makes it non-destructive: an amended plan adds an archive and can
 * never overwrite the one an earlier round ran under.
 */
describe('the dispatched plan is archived, so a run carries the plan it was approved with', () => {
  const archives = (runDir: string) => readdirSync(runDir).filter(f => /^plan-[0-9a-f]{12}\.md$/.test(f))

  test('the archive is byte-identical to the plan and named by the hash args.json records', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)

    const found = archives(f.runDir)
    expect(found).toHaveLength(1)
    const planBytes = readFileSync(f.plan, 'utf8')
    expect(readFileSync(join(f.runDir, found[0]), 'utf8')).toBe(planBytes)
    // The archive is the file the run's authority names, not merely a plan-shaped file beside it.
    expect(found[0]).toBe(`plan-${JSON.parse(readFileSync(f.argsPath, 'utf8')).specHash.slice(0, 12)}.md`)
  })

  test('overwriting the plan file afterwards leaves the archive intact — the destruction this exists for', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    const approved = readFileSync(f.plan, 'utf8')

    writeFileSync(f.plan, '# A DIFFERENT plan, written by re-entering plan mode\n')

    const found = archives(f.runDir)
    expect(found).toHaveLength(1)
    expect(readFileSync(join(f.runDir, found[0]), 'utf8')).toBe(approved)
    expect(found[0]).toBe(`plan-${JSON.parse(readFileSync(f.argsPath, 'utf8')).specHash.slice(0, 12)}.md`)
  })

  test('dispatch says where it archived the plan — an archive nobody is told about is not a recovery path', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).out).toMatch(/plan:\s+.*plan-[0-9a-f]{12}\.md/)
  })

  test('a refused dispatch archives nothing — a plan that never ran is not a run artifact', () => {
    const f = fixture({ redCommand: 'bash scripts/absent.sh' })
    expect(dispatch(f).code).toBe(3)
    expect(existsSync(f.runDir) ? archives(f.runDir) : []).toEqual([])
  })

  test('re-dispatching an AMENDED plan adds a second archive and never overwrites the first', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    const first = archives(f.runDir)[0]
    const firstBytes = readFileSync(join(f.runDir, first), 'utf8')

    writeFileSync(f.plan, firstBytes.replace('"work": "do the thing"', '"work": "do the AMENDED thing"'))
    expect(dispatch(f).code).toBe(0)

    const found = archives(f.runDir)
    expect(found).toHaveLength(2)
    expect(readFileSync(join(f.runDir, first), 'utf8')).toBe(firstBytes)
    expect(found.map(n => readFileSync(join(f.runDir, n), 'utf8')))
      .toContain(readFileSync(f.plan, 'utf8'))
  }, 240_000)

  test('re-dispatching the SAME plan does not multiply archives — the name is the content', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    expect(dispatch(f).code).toBe(0)
    expect(archives(f.runDir)).toHaveLength(1)
  }, 240_000)

  test('--run-dir puts the archive with the run it belongs to, not in the tree the run may not write', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const elsewhere = mkTmp('work-runs-')
    scratch.push(elsewhere)
    expect(dispatch(f, '--run-dir', elsewhere).code).toBe(0)
    expect(archives(join(elsewhere, 'probe-run'))).toHaveLength(1)
    expect(existsSync(f.runDir)).toBe(false)
  })
})

/**
 * A task whose work is COMPLETE satisfies neither gate: a redCommand is refused `red-not-red`, and
 * omitting it is refused `redcommand-missing`. `redDisposition` is the declared third answer, and
 * dispatch ECHOES it so the claim is visible rather than silent.
 */
describe('redDisposition breaks the red deadlock and is echoed, never validated', () => {
  const dispositioned = (id: string, disposition: string) => ({
    id, name: id, work: 'do the thing', writablePaths: [`src/${id}`], refs: [],
    redDisposition: disposition, acceptance: '`bash scripts/check.sh` exits 0',
  })

  test('a task declaring redDisposition instead of redCommand dispatches — neither gate refuses it', () => {
    const f = fixture({
      redCommand: 'unused',
      tasks: [dispositioned('T4', 'work complete round 6; covered by extraction-unity lens')],
    })
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).not.toMatch(/redcommand-missing/)
    expect(existsSync(f.argsPath)).toBe(true)
  })

  test('dispatch echoes every disposition alongside the wave graph', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      tasks: [
        { id: 'T1', name: 'one', work: 'w', writablePaths: ['src/a'], refs: [], redCommand: 'bash scripts/check.sh', acceptance: '`bash scripts/check.sh` exits 0' },
        dispositioned('T4', 'work complete round 6; covered by extraction-unity lens'),
        dispositioned('T5', 'tests already pass; verified round 5'),
      ],
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red: 1 gated, 2 dispositioned/)
    expect(r.out).toMatch(/T4\s+"work complete round 6; covered by extraction-unity lens"/)
    expect(r.out).toMatch(/T5\s+"tests already pass; verified round 5"/)
  })

  test('a dispositioned task is not probed — there is no command to run', () => {
    const f = fixture({ redCommand: 'unused', tasks: [dispositioned('T4', 'work complete')] })
    const r = dispatch(f)
    expect(r.out).not.toMatch(/red-probe T4/)
  })

  test('declaring both is refused by plan-lint before any probe runs — REGRESSION GUARD on the gate', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      tasks: [{
        id: 'T1', name: 'one', work: 'w', writablePaths: ['src/a'], refs: [],
        redCommand: 'bash scripts/check.sh', redDisposition: 'work complete',
        acceptance: '`bash scripts/check.sh` exits 0',
      }],
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/red-both-declared/)
    expect(existsSync(f.argsPath)).toBe(false)
  })
})

/**
 * THE SPEC IS THE AUTHORITY, NOT THE PROSE.
 *
 * Dispatch used to hash the whole plan markdown, so the rationale paragraphs around the
 * `work:dispatch` block were authenticated too: fixing a typo in prose invalidated a live run and
 * cost a round. The authored SPEC is the block; the prose explains it. So the hash is over the
 * CANONICAL form of the parsed block — `json.dumps(parsed, sort_keys=True, separators=(',',':'))` —
 * which makes reindenting and key reordering free and any value change loud.
 */
describe('--spec-hash hashes the authored spec, not the bytes around it', () => {
  /** A plan carrying an arbitrary dispatch block plus prose, written to its own temp dir. */
  function planWith(block: unknown, prose = 'Some rationale.\n', indent: number | string = 2) {
    const dir = mkTmp('work-spechash-')
    scratch.push(dir)
    const p = join(dir, 'plan.md')
    writeFileSync(p, `# Plan\n\n${prose}\n<!-- work:dispatch\n${JSON.stringify(block, null, indent as any)}\n-->\n`)
    return p
  }
  function specHash(plan: string) {
    try {
      return { code: 0, out: execFileSync('bash', [SCRIPT, '--spec-hash', plan], { timeout: 120_000, encoding: 'utf8' }) }
    } catch (e: any) {
      return { code: e.status ?? -1, out: (e.stdout ?? '') + (e.stderr ?? '') }
    }
  }
  const BLOCK = {
    runId: 'spec-run',
    args: { projectDir: '/tmp/p', goal: 'g', tasks: [{ id: 'T1', name: 'one', work: 'w', acceptance: 'a' }] },
  }

  test('it prints one 64-hex line and nothing else', () => {
    const r = specHash(planWith(BLOCK))
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^[0-9a-f]{64}\n$/)
  })

  test('reindenting the block does NOT move the hash — formatting is not authority', () => {
    const a = specHash(planWith(BLOCK, 'p\n', 2))
    const b = specHash(planWith(BLOCK, 'p\n', 6))
    expect(a.code).toBe(0)
    expect(b.out).toBe(a.out)
  }, 240_000)

  test('reordering the block keys does NOT move the hash — canonicalisation sorts them', () => {
    const a = specHash(planWith(BLOCK))
    const reordered = { args: BLOCK.args, runId: BLOCK.runId }
    expect(specHash(planWith(reordered)).out).toBe(a.out)
  }, 240_000)

  test('editing PROSE outside the block does NOT move the hash — the whole point of the change', () => {
    const a = specHash(planWith(BLOCK, 'Original rationale.\n'))
    const b = specHash(planWith(BLOCK, 'Original rationale, with a typo fixed and a paragraph added.\n\nMore prose.\n'))
    expect(a.code).toBe(0)
    expect(b.out).toBe(a.out)
  }, 240_000)

  test('editing ANY value inside the block DOES move the hash', () => {
    const a = specHash(planWith(BLOCK))
    const edited = JSON.parse(JSON.stringify(BLOCK))
    edited.args.tasks[0].work = 'DIFFERENT work'
    expect(specHash(planWith(edited)).out).not.toBe(a.out)
  }, 240_000)

  test('a plan with no work:dispatch block fails loudly rather than printing a hash', () => {
    const dir = mkTmp('work-spechash-')
    scratch.push(dir)
    const p = join(dir, 'plan.md')
    writeFileSync(p, '# Plan with prose only\n')
    const r = specHash(p)
    expect(r.code).not.toBe(0)
    expect(r.out).not.toMatch(/[0-9a-f]{64}/)
    expect(r.out).toMatch(/work:dispatch/)
  })

  test('a block that is not valid JSON fails loudly rather than printing a hash', () => {
    const dir = mkTmp('work-spechash-')
    scratch.push(dir)
    const p = join(dir, 'plan.md')
    writeFileSync(p, '# Plan\n\n<!-- work:dispatch\n{ "runId": "x", oops\n-->\n')
    const r = specHash(p)
    expect(r.code).not.toBe(0)
    expect(r.out).not.toMatch(/[0-9a-f]{64}/)
    expect(r.out).toMatch(/JSON/i)
  })
})

describe('dispatch records the run baseline tree in args.json (runBaseline)', () => {
  const git = (d: string, ...a: string[]) => execFileSync('git', ['-C', d, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8', timeout: 10_000 })

  test('a git project: runBaseline is the tree of the WIP at dispatch, kept across a re-dispatch', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    git(f.dir, 'init', '-q'); git(f.dir, 'add', '-A'); git(f.dir, 'commit', '-qm', 'base')
    writeFileSync(join(f.dir, 'wip.txt'), 'pre-existing work\n')
    expect(dispatch(f).code).toBe(0)
    const base = JSON.parse(readFileSync(f.argsPath, 'utf8')).runBaseline
    expect(base).toMatch(/^[0-9a-f]{40,64}$/)
    expect(git(f.dir, 'ls-tree', '--name-only', base)).toContain('wip.txt')
    expect(git(f.dir, 'diff', '--cached', '--name-only')).toBe('')   // the real index was never staged into

    writeFileSync(join(f.dir, 'run-edit.txt'), 'written after dispatch\n')
    expect(dispatch(f).code).toBe(0)
    expect(JSON.parse(readFileSync(f.argsPath, 'utf8')).runBaseline).toBe(base)
  }, 900_000)

  test('a non-git project records none, and a readOnly run records none', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    expect('runBaseline' in JSON.parse(readFileSync(f.argsPath, 'utf8'))).toBe(false)

    const g = fixture({ redCommand: 'bash scripts/check.sh', extraArgs: { readOnly: true } })
    script(g.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    git(g.dir, 'init', '-q')
    dispatch(g, '--run-dir', join(g.dir, 'ro-run'))
    const ro = join(g.dir, 'ro-run', 'probe-run', 'args.preview.json')
    expect(existsSync(ro)).toBe(true)
    expect('runBaseline' in JSON.parse(readFileSync(ro, 'utf8'))).toBe(false)
  }, 900_000)

  test('a readOnly git project records readOnlyBaseline, objects beside args.json and none under its .git', () => {
    const g = fixture({ redCommand: 'bash scripts/check.sh', extraArgs: { readOnly: true } })
    script(g.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    git(g.dir, 'init', '-q'); git(g.dir, 'add', '-A'); git(g.dir, 'commit', '-qm', 'base')
    const before = git(g.dir, 'count-objects')
    dispatch(g, '--run-dir', join(g.dir, 'ro-run'))
    const ro = join(g.dir, 'ro-run', 'probe-run', 'args.preview.json')
    expect(JSON.parse(readFileSync(ro, 'utf8')).readOnlyBaseline).toMatch(/^[0-9a-f]{40,64}$/)
    expect(existsSync(join(g.dir, 'ro-run', 'probe-run', 'readonly-objects'))).toBe(true)
    expect(git(g.dir, 'count-objects')).toBe(before)
  }, 900_000)
})

describe('dispatch injects specHash, and planHash is gone', () => {
  test('args.json carries a 64-hex specHash matching --spec-hash, and no planHash at all', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    const a = JSON.parse(readFileSync(f.argsPath, 'utf8'))
    expect(a.planHash).toBeUndefined()
    expect(a.specHash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.specHash).toBe(execFileSync('bash', [SCRIPT, '--spec-hash', f.plan], { timeout: 120_000, encoding: 'utf8' }).trim())
    expect(a.planPath).toBe(f.plan)
  }, 240_000)

  test('a prose-only edit re-dispatches under the SAME specHash — no round is spent on a typo', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    const before = JSON.parse(readFileSync(f.argsPath, 'utf8')).specHash

    writeFileSync(f.plan, readFileSync(f.plan, 'utf8').replace('# Plan', '# Plan\n\nA sentence added to the rationale.'))
    expect(dispatch(f).code).toBe(0)
    expect(JSON.parse(readFileSync(f.argsPath, 'utf8')).specHash).toBe(before)
  }, 240_000)

  test('the archived plan is named by the SPEC hash args.json records', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    expect(dispatch(f).code).toBe(0)
    const spec = JSON.parse(readFileSync(f.argsPath, 'utf8')).specHash
    expect(readdirSync(f.runDir).filter(n => /^plan-[0-9a-f]{12}\.md$/.test(n)))
      .toEqual([`plan-${spec.slice(0, 12)}.md`])
  })
})

/**
 * `--covers` answers the one question main-thread-guard.sh needs while a plan is armed: is this
 * path the run's own output?
 *
 * The guard used to deny EVERY Edit and Write until args.json landed, which deadlocked the thing
 * the work skill requires most — dispatch probes every `redCommand` before wave 1, so the failing suite must
 * already exist, and `self-gating-task` forbids the task that would write it. The suite is
 * therefore in no task's writablePaths, and that is exactly what makes it safe to author in chat:
 * no implementer could have produced it. Anything inside a writable set still belongs to the gate.
 */
describe('--covers separates the run\'s own output from what no task may write', () => {
  function planWith(tasks: unknown[], extra: Record<string, unknown> = {}) {
    const dir = mkTmp('work-covers-')
    scratch.push(dir)
    const p = join(dir, 'plan.md')
    const block = { runId: 'covers-run', args: { projectDir: dir, goal: 'g', tasks, ...extra } }
    writeFileSync(p, `# Plan\n\n<!-- work:dispatch\n${JSON.stringify(block, null, 2)}\n-->\n`)
    return { dir, plan: p }
  }
  /** 0 covered, 1 outside every writable set, 2 undecidable. */
  function covers(plan: string, path: string): number {
    try {
      execFileSync('bash', [SCRIPT, '--covers', plan, path], { timeout: 120_000, encoding: 'utf8' })
      return 0
    } catch (e: any) { return e.status ?? -1 }
  }
  /** 0 declared pre-dispatch scaffolding, 1 not, 2 undecidable. */
  function scaffold(plan: string, path: string): number {
    try {
      execFileSync('bash', [SCRIPT, '--scaffold', plan, path], { timeout: 120_000, encoding: 'utf8' })
      return 0
    } catch (e: any) { return e.status ?? -1 }
  }
  const TASKS = [
    { id: 'T1', writablePaths: ['src/impl.ts'] },
    { id: 'T2', writablePaths: ['lib/'] },
    { id: 'T3', writablePaths: ['/abs/elsewhere/thing.sh'] },
  ]

  test('a file a task may write is covered', () => {
    const f = planWith(TASKS)
    expect(covers(f.plan, join(f.dir, 'src/impl.ts'))).toBe(0)
  })

  test('a file under a writable DIRECTORY is covered', () => {
    const f = planWith(TASKS)
    expect(covers(f.plan, join(f.dir, 'lib/deep/nested.ts'))).toBe(0)
  })

  test('an absolute writablePath is covered without a projectDir join', () => {
    const f = planWith(TASKS)
    expect(covers(f.plan, '/abs/elsewhere/thing.sh')).toBe(0)
  })

  test('the red suite every gate points at is covered by nobody — the deadlock this exists to break', () => {
    const f = planWith(TASKS)
    expect(covers(f.plan, join(f.dir, 'src/impl.test.ts'))).toBe(1)
  })

  test('a sibling whose name merely PREFIXES a writable one is not covered', () => {
    const f = planWith([{ id: 'T1', writablePaths: ['lib/'] }])
    expect(covers(f.plan, join(f.dir, 'library.ts'))).toBe(1)
  })

  test('a DIRECTORY containing a writablePath is not covered — containment is one-directional', () => {
    const f = planWith([{ id: 'T1', writablePaths: ['src/deep/impl.ts'] }])
    expect(covers(f.plan, join(f.dir, 'src'))).toBe(1)
  })

  test('a spec naming no writable surface is undecidable, never a "no"', () => {
    expect(covers(planWith([{ id: 'T1' }]).plan, '/tmp/x')).toBe(2)
    expect(covers(planWith([], { readOnly: true }).plan, '/tmp/x')).toBe(2)
  }, 240_000)

  test('--scaffold: a declared path is 0 even though a task also writes it — the whole point', () => {
    // The deadlock this breaks: a stub is BOTH the implementer's output and a thing that must
    // exist before wave 1, so `--covers` alone can only ever say "deny".
    const f = planWith(TASKS, { scaffoldPaths: ['src/impl.ts'] })
    expect(covers(f.plan, join(f.dir, 'src/impl.ts'))).toBe(0)
    expect(scaffold(f.plan, join(f.dir, 'src/impl.ts'))).toBe(0)
  }, 240_000)

  test('--scaffold: a covered path that was NOT declared stays 1, so the hole is only as wide as the plan says', () => {
    const f = planWith(TASKS, { scaffoldPaths: ['src/impl.ts'] })
    expect(scaffold(f.plan, join(f.dir, 'lib/other.ts'))).toBe(1)
  })

  test('--scaffold: a declared DIRECTORY covers what is under it', () => {
    const f = planWith(TASKS, { scaffoldPaths: ['tests/'] })
    expect(scaffold(f.plan, join(f.dir, 'tests/deep/test_x.py'))).toBe(0)
  })

  test('--scaffold: no scaffoldPaths is a decidable NO, not undecidable — the common plan must not fail closed', () => {
    expect(scaffold(planWith(TASKS).plan, join(tmpdir(), 'x'))).toBe(1)
  })

  test('--scaffold: an unparseable plan is undecidable, so the guard fails closed there too', () => {
    const dir = mkTmp('work-scaffold-')
    scratch.push(dir)
    const p = join(dir, 'plan.md')
    writeFileSync(p, '# Plan\n\nno dispatch block\n')
    expect(scaffold(p, join(dir, 'x'))).toBe(2)
  })

  test('an unparseable or blockless plan is undecidable, so the guard fails closed', () => {
    const dir = mkTmp('work-covers-')
    scratch.push(dir)
    const bad = join(dir, 'bad.md')
    writeFileSync(bad, '# Plan\n\n<!-- work:dispatch\n{not json,\n-->\n')
    expect(covers(bad, '/tmp/x')).toBe(2)
    const none = join(dir, 'none.md')
    writeFileSync(none, '# Plan\n\nno block here\n')
    expect(covers(none, '/tmp/x')).toBe(2)
    expect(covers(join(dir, 'missing.md'), '/tmp/x')).toBe(2)
  }, 360_000)
})

/**
 * The sizing print. It is recomputed from what will actually be dispatched, and it is the number a
 * human reads beside `maxAgents` — so it has to agree with workflow.js's own `fanOut`.
 *
 * ONE lens: the 4-10 parallel lenses plus one refuter per finding were 55% of a round's agents and
 * changed 0 verdicts (measured 2026-09-29/30). The per-prior-finding refuter term is gone with them:
 * carried findings are ruled on by that same one lens and cost no agents of their own.
 */
describe('the fan-out sizing print counts one lens and no refuters', () => {
  test('lens=1 whatever the plan declares, and no prior-refuter term', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/lens=1\b/)
    expect(r.out).not.toMatch(/lenses=/)
    expect(r.out).not.toMatch(/\bprior=/)
    // 2 (implementer+verifier) + 1 lens = 3; red probes and the mechanical check are scripted.
    expect(r.out).toMatch(/fan-out floor 3 vs maxAgents 50/)
    expect(r.out).toMatch(/scripted \(no agent\): red-before=1 acceptanceCmd=0 mech=1/)
  })

  test('carried findings are reported but add nothing to the floor', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: {
        carriedFindings: [{ title: 'a', severity: 'major', detail: 'd' },
                          { title: 'b', severity: 'major', detail: 'd' }],
        priorFindings: [{ title: 'c', severity: 'major', detail: 'd' }],
      },
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/carried=3\b/)
    expect(r.out).toMatch(/fan-out floor 3 vs maxAgents 50/)
  })

  test('the fan-out print counts attempts', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: {
        attempts: [
          { prompt: 'a', refs: [], agentType: 'Explore' },
          { prompt: 'b', refs: [], agentType: 'Explore' },
          { prompt: 'c', refs: [], agentType: 'Explore' }
        ]
      },
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    if (r.code !== 0) console.log(r.out)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/attempts=3\b/)
    expect(r.out).toMatch(/fan-out floor 6 vs maxAgents 50/)
  })

  test('the fan-out print lists ruleChecks as scripted, outside the agent floor', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: {
        ruleChecks: [{ name: 'Rule 1' }]
      },
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    if (r.code !== 0) console.log(r.out)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/scripted \(no agent\):.*rule-checks=1\b/)
    expect(r.out).not.toMatch(/ rule=1\b/)
    expect(r.out).toMatch(/fan-out floor 3 vs maxAgents 50/)
  })

  // M1. A task carrying a PROVEN red pair is not re-probed by workflow.js, so it must not be counted
  // here either — a sizing that charges for probes nobody runs is a sizing the gate does not read.
  test('a carried proven red costs no probe in the floor', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/check.sh', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red: 1 gated/)      // still red-GATED
    expect(r.out).toMatch(/red-before=0\b/)    // but no probe is run
    expect(r.out).toMatch(/fan-out floor 3 vs maxAgents 50/)
  })
})

/**
 * M1's dispatch-time half. A task whose PROVEN red pair is carried in priorResults.red has already
 * been made to pass by its implementer, so probing it again observes exit 0, the classifier calls it
 * `red-not-red`, and the ROUND IS REFUSED over a task that is fixed. That was the measured dead end.
 */
describe('the red probe skips a task carrying a proven red adjudication', () => {
  test('onlyTasks [] dispatches no red probe even without a carried red record', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: {
        onlyTasks: [],
        priorResults: { implemented: [{ id: 'T1', done: true }], verified: [{ id: 'T1', pass: true }] },
      },
    })
    script(f.dir, 'check.sh', 'echo probed > probe-ran\necho "1 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(existsSync(join(f.dir, 'probe-ran'))).toBe(false)
    expect(r.out).toMatch(/no active task needs a probe/)
    expect(r.out).toMatch(/fan-out floor 1 vs maxAgents 50/)
  })

  test('a PASSING redCommand with a carried red-green is skipped, not refused', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/check.sh', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo "1 passed"\nexit 0')   // the FIXED command
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/red-probe T1: carried red-green — not re-probed/)
    expect(r.out).not.toMatch(/red-not-red/)
  })

  test('a carried red proof for a different command does not skip the current command', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/old.sh', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo probed > probe-ran\necho "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(existsSync(join(f.dir, 'probe-ran'))).toBe(true)
    expect(r.out).toMatch(/red-probe T1: red \(exit 1\)/)
    expect(r.out).not.toMatch(/red-probe T1: carried/)
    expect(r.out).toMatch(/red-before=1\b/)
    expect(r.out).toMatch(/fan-out floor 3 vs maxAgents 50/)
  })

  test('a stale red proof cannot bypass the before-run of a currently passing command', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/old.sh', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo probed > probe-ran\necho "1 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(existsSync(join(f.dir, 'probe-ran'))).toBe(true)
    expect(r.out).toMatch(/BLOCKED:/)
    expect(r.out).toMatch(/red-not-red/)
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('a legacy carried red proof with no command does not skip the probe', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo probed > probe-ran\necho "1 failed"\nexit 1')
    const r = dispatch(f)
    expect(r.code).toBe(0)
    expect(existsSync(join(f.dir, 'probe-ran'))).toBe(true)
    expect(r.out).toMatch(/red-probe T1: red \(exit 1\)/)
    expect(r.out).toMatch(/red-before=1\b/)
  })

  test('the same fixture WITHOUT the carried adjudication is refused as red-not-red', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/BLOCKED:/)
    expect(r.out).toMatch(/red-not-red/)
    expect(existsSync(f.argsPath)).toBe(false)
  })

  // Only a PROVEN pair skips. A carried failure verdict is not evidence of anything.
  test('a carried NON-proven verdict does not skip the probe', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/check.sh', verdict: 'red-unproven' }] } },
    })
    script(f.dir, 'check.sh', 'echo "1 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/BLOCKED:/)
    expect(r.out).toMatch(/red-not-red/)
    expect(existsSync(f.argsPath)).toBe(false)
  })

  test('every gated task carrying a proven pair leaves nothing to probe, and the message says so', () => {
    const f = fixture({
      redCommand: 'bash scripts/check.sh',
      extraArgs: { priorResults: { red: [{ id: 'T1', command: 'bash scripts/check.sh', verdict: 'red-green' }] } },
    })
    script(f.dir, 'check.sh', 'echo "1 passed"\nexit 0')
    const r = dispatch(f)
    expect(r.out).toMatch(/no active task needs a probe/)
  })
})

describe('the workflow cursor (.planning/ACTIVE_WORKFLOW.md in projectDir)', () => {
  test('dispatch sets its workflow: line from the plan and keeps the fields another writer put there', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    mkdirSync(join(f.dir, '.planning'), { recursive: true })
    writeFileSync(join(f.dir, '.planning', 'ACTIVE_WORKFLOW.md'), '---\nworkflow: writing\nstyle: legal\n---\n\nScoping marker.\n')
    const out = execFileSync('bash', [SCRIPT, '--provider', 'claude', '--no-red-probe', '--no-mech-probe', '--no-suite-lint', '--loops', '0', '--no-cron', f.plan], {
      timeout: 120_000, encoding: 'utf8', cwd: f.dir,
      env: { ...process.env, TMPDIR: f.dir, CLAUDE_CODE_SESSION_ID: '', WORK_NO_SCOPE: '1', WORK_ROUND: '/bin/true', WORK_FARM: '/bin/false' },
    })
    expect(out).toContain('workflow: work')
    // the fixture plan names no workflow, which is `work`
    expect(readFileSync(join(f.dir, '.planning', 'ACTIVE_WORKFLOW.md'), 'utf8')).toBe('---\nworkflow: work\nstyle: legal\n---\n\nScoping marker.\n')
  })

  test('a readOnly run writes no cursor into the tree it promised not to touch', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh', tasks: [], extraArgs: { readOnly: true, mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/check.sh' }] } })
    script(f.dir, 'check.sh', 'echo "gate: 1 file(s) examined"\nexit 0')
    const r = dispatch(f, '--no-red-probe', '--no-mech-probe', '--no-suite-lint')
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(f.dir, '.planning', 'ACTIVE_WORKFLOW.md'))).toBe(false)
  })
})

describe('WORK_DISPATCH_DRYRUN writes args.preview.json and leaves no armed run state', () => {
  test('dry run writes args.preview.json, never args.json, and leaves an absent ACTIVE_WORKFLOW.md absent', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    const r = dispatch(f, '--no-red-probe', '--no-mech-probe', '--no-suite-lint')
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(f.runDir, 'args.json'))).toBe(false)
    const previewPath = join(f.runDir, 'args.preview.json')
    expect(existsSync(previewPath)).toBe(true)
    const built = JSON.parse(readFileSync(previewPath, 'utf8'))
    expect(built.projectDir).toBe(f.dir)
    expect(built.goal).toBe('make the thing correct')
    expect(built.specHash).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(join(f.dir, '.planning', 'ACTIVE_WORKFLOW.md'))).toBe(false)
  })

  test('dry run leaves an existing ACTIVE_WORKFLOW.md byte-identical', () => {
    const f = fixture({ redCommand: 'bash scripts/check.sh' })
    script(f.dir, 'check.sh', 'echo "1 failed, 0 passed"\nexit 1')
    mkdirSync(join(f.dir, '.planning'), { recursive: true })
    const cursorPath = join(f.dir, '.planning', 'ACTIVE_WORKFLOW.md')
    const before = '---\nworkflow: writing\nstyle: legal\n---\n\nScoping marker.\n'
    writeFileSync(cursorPath, before)
    const r = dispatch(f, '--no-red-probe', '--no-mech-probe', '--no-suite-lint')
    expect(r.code, r.out).toBe(0)
    expect(existsSync(join(f.runDir, 'args.json'))).toBe(false)
    expect(existsSync(join(f.runDir, 'args.preview.json'))).toBe(true)
    expect(readFileSync(cursorPath, 'utf8')).toBe(before)
  })
})

