#!/usr/bin/env bun
/**
 * work-result.test.ts — suite for work-result.sh, the adjudicator on the farm-out return path.
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/work-result.test.ts
 *
 * Three exit codes are under test: 0 PASS, 1 FAIL, 2 REFUSED. Every run gets an args.json
 * sibling, because the script refuses without one.
 *
 * The script is reached by spawning it, never by import, so a not-yet-written or
 * non-executable script fails as N individual failing tests rather than one module-load
 * error that takes the file down and reports a fail count of 0.
 */
import { afterAll, describe, expect, test, setDefaultTimeout } from 'bun:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

setDefaultTimeout(120_000)

const SCRIPT = join(import.meta.dir, 'work-result.sh')

const REQUIRED = [
  'overallPass',
  'verdict',
  'scoreTable',
  'findings',
  'tasksThatFlagged',
  'mechanicalThatFailed',
  'lensesThatFlagged',
  'rulesThatFailed',
] as const

/** A well-formed work gate return: every required key, every type correct. */
const valid = () => ({
  overallPass: true,
  verdict: 'PASS',
  scoreTable: {
    tasksTotal: 2,
    tasksJudgedThisRun: 2,
    implementedDone: 2,
    verifyPassed: 2,
    // ONE lens: lensesRun is always 1 and lensesReported is 1 or 0. `refuted` is gone with the
    // refuter leg; `routes`, `carriedSubmitted`, `carriedOpen` and `planFindings` are what replaced it.
    lensesRun: 1,
    lensesReported: 1,
    lensMode: 'GREEN',
    lensFindings: 1,
    routes: 0,
    survivingBlocking: 0,
    survivingMinor: 0,
    carriedSubmitted: 0,
    carriedOpen: 0,
    planFindings: 0,
    mechanicalRun: 2,
    mechanicalPassed: 2,
  },
  findings: [],
  tasksThatFlagged: [],
  mechanicalThatFailed: [],
  lensesThatFlagged: [],
  rulesThatFailed: [],
})

/** A well-formed FAIL return — non-empty selectors, still a valid shape. */
const validFail = () => ({
  ...valid(),
  overallPass: false,
  verdict: 'FAIL',
  findings: [{ lens: 'scope-fidelity', severity: 'critical', what: 'out-of-scope edit' }],
  tasksThatFlagged: ['T2'],
  mechanicalThatFailed: [{ key: 'node-check', exitCode: 1 }],
  lensesThatFlagged: ['scope-fidelity'],
})

let n = 0
const scratch: string[] = []
afterAll(() => {
  for (const dir of scratch) {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

type RunOpts = {
  /** Object written to args.json; `null` writes none at all. Default: no mechanical checks. */
  args?: unknown
  /** Verbatim args.json body, for malformed-input cases. Wins over `args`. */
  argsRaw?: string
}

/** A fresh run directory holding the result file and (unless suppressed) its args.json sibling. */
function mkRun(body: string, opts: RunOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'work-result-'))
  scratch.push(dir)
  const file = join(dir, `r${n++}.json`)
  writeFileSync(file, body)
  const argsPath = join(dir, 'args.json')
  if (opts.argsRaw !== undefined) writeFileSync(argsPath, opts.argsRaw)
  else if (opts.args !== null) {
    writeFileSync(argsPath, JSON.stringify(opts.args ?? { projectDir: dir, mechanicalChecks: [] }, null, 2))
  }
  return { dir, file, argsPath }
}

/** Write `body` verbatim to a fresh temp file and run the script against it. */
function runRaw(body: string, opts: RunOpts = {}) {
  return runOn(mkRun(body, opts).file)
}

function runOn(file: string) {
  const r = spawnSync(SCRIPT, [file], { timeout: 120_000, encoding: 'utf8' })
  // No numeric status means the binary never ran (script absent / not executable).
  // Asserted here rather than returned as a synthetic non-zero code: "did not run"
  // would otherwise satisfy every `code !== 0` refusal test, and the suite would pass
  // vacuously against no script at all. Checked as a number, not `!== null` — bun
  // leaves status `undefined` on ENOENT, which a null check waves through.
  expect(typeof r.status, `work-result.sh did not execute: ${r.error?.message ?? 'no exit status'}`).toBe('number')
  return { code: r.status as number, stdout: r.stdout || '', stderr: r.stderr || '' }
}

const runJson = (obj: unknown, opts: RunOpts = {}) => runRaw(JSON.stringify(obj, null, 2), opts)

describe('work-result.sh accepts a well-formed gate return', () => {
  test('a valid PASS object exits 0', () => {
    expect(runJson(valid()).code).toBe(0)
  })

  test('a valid FAIL object is a valid shape and exits 1 — the code is the verdict', () => {
    expect(runJson(validFail()).code).toBe(1)
  })

  test('success prints the verdict', () => {
    expect(runJson(valid()).stdout).toContain('PASS')
    expect(runJson(validFail()).stdout).toContain('FAIL')
  }, 240_000)

  test('success prints the score table entries', () => {
    const out = runJson(valid()).stdout
    expect(out).toContain('tasksTotal')
    expect(out).toContain('mechanicalPassed')
    expect(out).toMatch(/tasksTotal\D+2/)
  })

  // overallPass is the exit code, so a transcription must agree with the selectors it was computed from.
  for (const k of ['tasksThatFlagged', 'mechanicalThatFailed', 'lensesThatFlagged', 'rulesThatFailed']) {
    test(`overallPass true beside a non-empty ${k} is REFUSED`, () => {
      const r = runJson({ ...valid(), [k]: ['x'] })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain(k)
    })
  }

  test('a rule-only FAIL (rulesThatFailed the only selector) exits 1', () => {
    expect(runJson({ ...valid(), overallPass: false, verdict: 'FAIL', rulesThatFailed: ['R1'] }).code).toBe(1)
  })

  test('work-result counts rulesThatFailed as a selector', () => {
    const obj = {
      ...valid(),
      overallPass: false,
      verdict: 'FAIL',
      rulesThatFailed: [{ name: 'Rule 3', exitCode: 1 }]
    }
    const r = runJson(obj)
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAIL')
  })

  // residue: blocking-severity findings a freezeFindingSet round raised but did not gate on. Present
  // only on a frozen round, so both presence and absence must adjudicate.
  test('a result carrying residue adjudicates and reports the count', () => {
    const r = runJson({
      ...valid(),
      scoreTable: { ...valid().scoreTable, residue: 2 },
      residue: [
        { title: 'a', severity: 'critical', detail: 'd', lens: 'alpha' },
        { title: 'b', severity: 'major', detail: 'd', lens: 'beta' },
      ],
    })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/residue\D+2/)
  })

  // The count is COUNTED here, not read out of the transcribed table — same reason the mechanical
  // claims are re-run rather than believed.
  test('a scoreTable residue count that disagrees with the residue array is refused', () => {
    const r = runJson({
      ...valid(),
      scoreTable: { ...valid().scoreTable, residue: 0 },
      residue: [{ title: 'a', severity: 'critical', detail: 'd', lens: 'alpha' }],
    })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('residue')
  })

  test('a result with no residue key still adjudicates and says nothing about residue', () => {
    const r = runJson(valid())
    expect(r.code).toBe(0)
    expect(r.stdout).not.toContain('residue')
  })

  test('residue of the wrong type is refused rather than printed', () => {
    for (const bad of ['2', 2, {}, null]) {
      expect(runJson({ ...valid(), residue: bad }).code).toBe(2)
    }
  }, 480_000)

  // `routes` and `planFindings` are the one-lens gate's two new channels: a RED-mode diagnosis per
  // failure, and the blocking items no task's writablePaths can reach. OPTIONAL, not required — a
  // result transcribed off an older spine carries neither, and requiring them would turn a real verdict
  // into exit 2 (could-not-run), the one code a caller cannot act on.
  test('a result carrying routes and planFindings adjudicates', () => {
    const r = runJson({
      ...validFail(),
      routes: [{ failure: 'mechanical check tests exited 1', ownerTask: 'T1', cause: 'c', fix: 'x' }],
      planFindings: [{ title: 'outside every writablePath', severity: 'major', detail: 'd', ownerTask: 'plan' }],
    })
    expect(r.code).toBe(1)     // FAIL, adjudicated — not refused
    expect(r.stdout).toContain('verdict: FAIL')
  })

  test('a result with neither routes nor planFindings still adjudicates', () => {
    expect(runJson(valid()).code).toBe(0)
  })

  test('routes or planFindings of the wrong type is refused', () => {
    for (const bad of ['[]', 3, {}, null]) {
      expect(runJson({ ...valid(), routes: bad }).code).toBe(2)
      expect(runJson({ ...valid(), planFindings: bad }).code).toBe(2)
    }
  }, 960_000)

  // The refuter leg is gone, so nothing in the contract may still demand its key.
  test('a result with no `refuted` key is not refused for missing it', () => {
    const v = valid()
    expect('refuted' in v).toBe(false)
    expect(runJson(v).code).toBe(0)
  })

  test('extra keys beyond the required set do not refuse', () => {
    const r = runJson({ ...valid(), implemented: [], verified: [], red: [], mechanical: [] })
    expect(r.code).toBe(0)
  })
})

// `problems`: a leg naming a broken task or environment. Printed after the score table, never gated,
// so its presence, absence or shape never moves the exit code.
describe('work-result.sh prints the problems legs reported', () => {
  const TWO = [
    { leg: 'implement:T1', what: 'input path missing', tool: 'Read' },
    { leg: 'lens', what: 'credential rejected', tool: 'Bash', error: 'HTTP 401' },
  ]

  test('a PASS carrying problems prints the heading with the count and one line per entry, and still exits 0', () => {
    const r = runJson({ ...valid(), problems: TWO })
    expect(r.code).toBe(0)
    const lines = r.stdout.split('\n')
    const at = lines.indexOf('Problems reported by legs (2):')
    expect(at).toBeGreaterThan(-1)
    expect(lines.slice(at + 1, at + 3)).toEqual(['- implement:T1: input path missing', '- lens: credential rejected'])
  })

  test('a FAIL carrying problems still exits 1 and prints them', () => {
    const r = runJson({ ...validFail(), problems: TWO.slice(0, 1) })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('Problems reported by legs (1):\n- implement:T1: input path missing')
  })

  test('an old result with no problems key, or an empty one, prints no problems heading', () => {
    for (const extra of [{}, { problems: [] }]) {
      const r = runJson({ ...valid(), ...extra })
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('verdict: PASS')
      expect(r.stdout).not.toContain('Problems reported')
    }
  })

  test('a malformed problems value or entry neither refuses nor changes the exit code', () => {
    for (const bad of ['oops', 3, {}, null]) {
      const r = runJson({ ...valid(), problems: bad })
      expect({ bad, code: r.code, heading: r.stdout.includes('Problems reported') }).toEqual({ bad, code: 0, heading: false })
    }
    const r = runJson({ ...valid(), problems: ['a bare string', { leg: 'verify:T1', what: 'fixture dir absent' }] })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Problems reported by legs (2):\n- ?: ?\n- verify:T1: fixture dir absent')
  }, 240_000)
})

/**
 * THE WORKFLOW TOOL'S ENVELOPE.
 *
 * `farm.sh --workflow` puts a model in the return path: the child calls the Workflow tool and copies
 * "the returned object" to --out. The TOOL result is an envelope — {summary, agentCount, logs,
 * totalTokens, result, …} — whose `result` is the script's own return, and a child that takes the tool
 * result literally writes the envelope. Observed 2026-09-28 (secreg, .work/0928-already-answered):
 * a complete and correct FAIL verdict sat under `.result` and this script refused it as
 * "missing required key: overallPass" — a real verdict reported as could-not-run, the one code a
 * caller cannot act on. farm.sh's prompt now names the envelope; the reader stays tolerant because the
 * writer is a model and the shape is unambiguous.
 */
describe('work-result.sh unwraps the Workflow tool envelope', () => {
  /** The observed shape: envelope keys at the top, the gate return one level down. */
  const wrapped = (inner: Record<string, unknown>) => ({
    summary: 'work loop core: sequential plan-bound implementation',
    agentCount: 18,
    logs: ['gate: FAIL — all 2 tasks judged this run'],
    totalTokens: 4_000_000,
    totalToolCalls: 900,
    workflowProgress: {},
    result: inner,
  })

  test('a wrapped PASS adjudicates and exits 0, exactly like the bare shape', () => {
    const r = runJson(wrapped(valid()))
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('PASS')
  })

  test('a wrapped FAIL exits 1 — the verdict it carried was real, not malformed', () => {
    const r = runJson(wrapped(validFail()))
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAIL')
  })

  test('the unwrap is announced on stderr, naming the envelope keys — a silent reshape hides the defect', () => {
    const r = runJson(wrapped(valid()))
    expect(r.stderr).toContain('unwrapped the Workflow tool envelope')
    expect(r.stderr).toContain('agentCount')
    expect(r.stdout).not.toContain('agentCount')     // the envelope never reaches the report
  })

  // The adjudication is the whole point of this script and must run on the UNWRAPPED object, not be
  // skipped because the mechanical array is one level down.
  test('mechanical claims inside the envelope are still re-run, and a fabricated pass is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-wrapped-'))
    scratch.push(dir)
    const file = join(dir, 'result.json')
    writeFileSync(file, JSON.stringify(wrapped({
      ...valid(),
      mechanical: [{ name: 'the-check', exitCode: 0, output: 'ok' }],
    }), null, 2))
    writeFileSync(join(dir, 'args.json'), JSON.stringify({
      projectDir: dir, mechanicalChecks: [{ name: 'the-check', cmd: 'exit 3' }],
    }, null, 2))
    const r = runOn(file)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('REFUSED — mechanical check')
    expect(r.stderr).toContain('the shell observed 3')
  })

  // The discriminator is "no gate keys at the top, all of them one level down". A top level that
  // ALREADY carries them is a gate return whose own `result` field means something else, and it must
  // be read as-is.
  test('a bare gate return carrying its own `result` key is NOT unwrapped', () => {
    const r = runJson({ ...valid(), result: { overallPass: false, verdict: 'FAIL' } })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('PASS')
    expect(r.stderr).not.toContain('unwrapped')
  })

  test('an envelope whose `result` is not a gate return is still refused, naming the real keys', () => {
    const r = runJson(wrapped({ notes: 'the workflow threw' } as Record<string, unknown>))
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('missing required key')
  })

  test('an envelope whose `result` is a string is refused, not treated as an object', () => {
    const r = runJson({ summary: 's', agentCount: 1, logs: [], result: 'PASS' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('missing required key: overallPass')
  })
})

describe('work-result.sh refuses a missing required key', () => {
  for (const key of REQUIRED) {
    test(`missing ${key} exits non-zero`, () => {
      const obj: Record<string, unknown> = valid()
      delete obj[key]
      expect(runJson(obj).code).not.toBe(0)
    })

    test(`missing ${key} names it on stderr`, () => {
      const obj: Record<string, unknown> = valid()
      delete obj[key]
      expect(runJson(obj).stderr).toContain(key)
    })

    test(`${key} present but null exits non-zero`, () => {
      expect(runJson({ ...valid(), [key]: null }).code).not.toBe(0)
    })
  }
})

describe('work-result.sh refuses a wrong type', () => {
  const wrong: Array<[string, unknown]> = [
    ['overallPass as a string', { ...valid(), overallPass: 'true' }],
    ['overallPass as a number', { ...valid(), overallPass: 1 }],
    ['verdict as a number', { ...valid(), verdict: 0 }],
    ['verdict as an array', { ...valid(), verdict: ['PASS'] }],
    ['scoreTable as an array', { ...valid(), scoreTable: [] }],
    ['scoreTable as a string', { ...valid(), scoreTable: 'tasksTotal=2' }],
    ['findings as an object', { ...valid(), findings: {} }],
    ['findings as a string', { ...valid(), findings: '' }],
    ['tasksThatFlagged as a string', { ...valid(), tasksThatFlagged: 'T2' }],
    ['tasksThatFlagged as an object', { ...valid(), tasksThatFlagged: {} }],
    ['mechanicalThatFailed as a number', { ...valid(), mechanicalThatFailed: 0 }],
    ['lensesThatFlagged as an object', { ...valid(), lensesThatFlagged: {} }],
  ]
  for (const [label, obj] of wrong) {
    test(`${label} exits non-zero`, () => {
      expect(runJson(obj).code).not.toBe(0)
    })
  }

  test('a top-level array is not a gate return', () => {
    expect(runJson([valid()]).code).not.toBe(0)
  })

  test('a top-level scalar is not a gate return', () => {
    expect(runRaw('"PASS"').code).not.toBe(0)
  })

  test('top-level null is not a gate return', () => {
    expect(runRaw('null').code).not.toBe(0)
  })
})

describe('work-result.sh refuses unreadable input', () => {
  test('an empty file exits non-zero', () => {
    expect(runRaw('').code).not.toBe(0)
  })

  test('a whitespace-only file exits non-zero', () => {
    expect(runRaw('   \n\n  ').code).not.toBe(0)
  })

  test('a non-JSON file exits non-zero', () => {
    expect(runRaw('the workflow returned PASS with 2 of 2 tasks done\n').code).not.toBe(0)
  })

  test('truncated JSON exits non-zero', () => {
    expect(runRaw('{"overallPass": true, "verdict": "PA').code).not.toBe(0)
  })

  test('a nonexistent path exits non-zero', () => {
    expect(runOn(join(tmpdir(), 'work-result-does-not-exist-9d3f.json')).code).not.toBe(0)
  })

  test('no argument at all exits non-zero', () => {
    const r = spawnSync(SCRIPT, [], { timeout: 120_000, encoding: 'utf8' })
    expect(typeof r.status).toBe('number')
    expect(r.status).not.toBe(0)
  })

  test('a refusal writes nothing that could be mistaken for a verdict on stdout', () => {
    const obj: Record<string, unknown> = valid()
    delete obj.verdict
    expect(runJson(obj).stdout).not.toContain('PASS')
  })
})

/** A result claiming `exitCode` for one check named m1. */
const claiming = (exitCode: number, over: Record<string, unknown> = {}) => ({
  ...valid(),
  ...over,
  mechanical: [{ name: 'm1', exitCode, output: '' }],
})
/** args.json declaring one check m1 running `cmd` from `projectDir`. */
const declaring = (cmd: string, projectDir: string) => ({
  projectDir,
  mechanicalChecks: [{ name: 'm1', cmd }],
})

describe('work-result.sh adjudicates every claimed mechanical pass against the shell', () => {
  test('a claimed exitCode 0 for a command that really exits 1 is REFUSED with exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(0), { args: declaring('exit 1', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claims exitCode 0, the shell observed 1/)
    expect(r.stderr).toContain('m1')
    expect(r.stdout).toBe('')
  })

  test('the refusal names the offending check when an earlier one is honest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(
      { ...valid(), mechanical: [{ name: 'ok', exitCode: 0, output: '' }, { name: 'liar', exitCode: 0, output: '' }] },
      {
        args: {
          projectDir: dir,
          mechanicalChecks: [{ name: 'ok', cmd: 'true' }, { name: 'liar', cmd: 'exit 3' }],
        },
      },
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('liar')
    expect(r.stderr).toMatch(/observed 3/)
  })

  test('an honest claim with overallPass false exits 1 and still prints the verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(0, { overallPass: false, verdict: 'FAIL' }), { args: declaring('true', dir) })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAIL')
    expect(r.stdout).toContain('score table')
  })

  test('an honest claim with overallPass true exits 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(0), { args: declaring('true', dir) })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('PASS')
  })

  test('the re-run happens in the run projectDir, not the caller cwd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    writeFileSync(join(dir, 'sentinel'), 'x')
    expect(runJson(claiming(0), { args: declaring('test -f sentinel', dir) }).code).toBe(0)
    // Same command, a projectDir without the sentinel: the check really runs there.
    const empty = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(empty)
    expect(runJson(claiming(0), { args: declaring('test -f sentinel', empty) }).code).toBe(2)
  }, 240_000)

  test('a claimed FAILURE is re-run too — the file is a transcription, not the gate object', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const marker = join(dir, 'ran')
    const r = runJson(claiming(1, { overallPass: false, verdict: 'FAIL' }), {
      args: declaring(`touch ${marker}; exit 1`, dir),
    })
    expect(r.code).toBe(1)
    expect(existsSync(marker)).toBe(true)
  })

  test('a fabricated FAILURE claim — exitCode 1 for a command that exits 0 — is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(1, { overallPass: false, verdict: 'FAIL' }), { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claims exitCode 1, the shell observed 0/)
    expect(r.stdout).toBe('')
  })

  test('a claimed exit code the shell contradicts in value alone is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(1, { overallPass: false, verdict: 'FAIL' }), { args: declaring('exit 7', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claims exitCode 1, the shell observed 7/)
  })

  test('a fabricated PASS verdict over a claimed-failed check is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    // overallPass true is arithmetically impossible beside a non-zero mechanical claim; the
    // transcription, not the gate, is what wrote it.
    const r = runJson(claiming(1), { args: declaring('exit 1', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('m1')
    expect(r.stdout).toBe('')
  })

  test('a fabricated PASS is refused even when the honest checks around it agree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(
      {
        ...valid(),
        mechanical: [
          { name: 'ok', exitCode: 0, output: '' },
          { name: 'broken', exitCode: 2, output: '' },
        ],
      },
      {
        args: {
          projectDir: dir,
          mechanicalChecks: [{ name: 'ok', cmd: 'true' }, { name: 'broken', cmd: 'exit 2' }],
        },
      },
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('broken')
  })
})

describe('work-result.sh refuses rather than skipping the adjudication', () => {
  test('a missing args.json is REFUSED, never waved through', () => {
    const r = runJson(valid(), { args: null })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('args.json')
    expect(r.stdout).toBe('')
  })

  test('an unreadable args.json is REFUSED', () => {
    const { file, argsPath } = mkRun(JSON.stringify(valid()))
    chmodSync(argsPath, 0o000)
    const r = runOn(file)
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
  })

  test('an args.json that is not JSON is REFUSED', () => {
    expect(runJson(valid(), { argsRaw: 'projectDir=/tmp\n' }).code).toBe(2)
  })

  test('an args.json that is a JSON array is REFUSED', () => {
    expect(runJson(valid(), { argsRaw: '[]' }).code).toBe(2)
  })

  test('an args.json with no projectDir is REFUSED', () => {
    expect(runJson(valid(), { args: { mechanicalChecks: [] } }).code).toBe(2)
  })

  test('a projectDir that does not exist is REFUSED', () => {
    const r = runJson(valid(), { args: { projectDir: join(tmpdir(), 'work-no-such-dir-8b2a'), mechanicalChecks: [] } })
    expect(r.code).toBe(2)
  })

  test('a declared check the result reports no outcome for is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(valid(), { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('m1')
  })

  test('a mechanicalChecks entry with no cmd is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(0), { args: { projectDir: dir, mechanicalChecks: [{ name: 'm1' }] } })
    expect(r.code).toBe(2)
  })

  test('a non-integer claimed exitCode is REFUSED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson({ ...valid(), mechanical: [{ name: 'm1', output: '' }] }, { args: declaring('true', dir) })
    expect(r.code).toBe(2)
  })

  test('a result with no declared checks needs no re-run and still carries its verdict', () => {
    expect(runJson(valid()).code).toBe(0)
    expect(runJson({ ...valid(), overallPass: false, verdict: 'FAIL' }).code).toBe(1)
  }, 240_000)
})

/** A return whose `mechanical` array is empty while args.json still declares checks. */
const emptyMechanical = () => ({
  ...valid(),
  overallPass: false,
  verdict: 'FAIL',
  scoreTable: {
    ...valid().scoreTable,
    tasksJudgedThisRun: null,
    implementedDone: null,
    verifyPassed: null,
    lensesRun: null,
    lensesReported: null,
    lensFindings: null,
    survivingBlocking: null,
    survivingMinor: null,
    mechanicalRun: 0,
    mechanicalPassed: 0,
  },
  findings: [{ lens: 'lens', severity: 'critical', what: 'out-of-scope edit' }],
  mechanical: [],
})

describe('work-result.sh refuses a declared check that reports no outcome', () => {
  test('an empty mechanical array beside a claimed PASS can never launder it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson({ ...emptyMechanical(), overallPass: true, verdict: 'PASS' }, { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('m1')
  })

  test('a FAIL whose scoreTable shows the mechanical phase DID run is still refused for a missing outcome', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    // overallPass false and mechanical [], but the lens dimensions are real counts: a declared
    // check with no reported outcome is a defect, not a design.
    const r = runJson({ ...emptyMechanical(), scoreTable: valid().scoreTable }, { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('m1')
  })
})

/**
 * `exitCode: -1` is workflow.js's fail-closed sentinel for a probe that died or was skipped
 * (workflow.js:1013/1016): NO claim was made, so there is nothing to re-run against. That is a
 * legitimate FAIL, never a refusal — refusing would convert every dead-probe run into exit 2 and
 * lose the verdict the gate already computed correctly.
 */
describe('work-result.sh treats a dead-probe sentinel as a FAIL, not a refusal', () => {
  test('a dead-probe exitCode -1 with overallPass false exits 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(-1, { overallPass: false, verdict: 'FAIL' }), { args: declaring('true', dir) })
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAIL')
  })

  test('a dead-probe check is not re-run — there is no claim to adjudicate against', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const marker = join(dir, 'ran')
    const r = runJson(claiming(-1, { overallPass: false, verdict: 'FAIL' }), {
      args: declaring(`touch ${marker}`, dir),
    })
    expect(r.code).toBe(1)
    expect(existsSync(marker)).toBe(false)
  })

  test('a dead probe whose command really fails is still a FAIL, not a refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(-1, { overallPass: false, verdict: 'FAIL' }), { args: declaring('exit 4', dir) })
    expect(r.code).toBe(1)
  })

  test('a dead probe beside overallPass true is REFUSED — the gate cannot pass a failed check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(-1), { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('m1')
    expect(r.stdout).toBe('')
  })

  test('a dead probe does not excuse the honest checks beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(
      {
        ...valid(),
        overallPass: false,
        verdict: 'FAIL',
        mechanical: [
          { name: 'dead', exitCode: -1, output: 'probe agent died or was skipped' },
          { name: 'liar', exitCode: 0, output: '' },
        ],
      },
      {
        args: {
          projectDir: dir,
          mechanicalChecks: [{ name: 'dead', cmd: 'true' }, { name: 'liar', cmd: 'exit 1' }],
        },
      },
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('liar')
  })

  test('a negative claim other than -1 is not a sentinel and is adjudicated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    const r = runJson(claiming(-2, { overallPass: false, verdict: 'FAIL' }), { args: declaring('true', dir) })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claims exitCode -2, the shell observed 0/)
  })
})

describe('work-result.sh does not let a re-run consume the check list', () => {
  test('a check that reads stdin does not swallow the checks after it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-proj-'))
    scratch.push(dir)
    // `greedy` drains stdin. If the re-run inherits the loop's own feed, `liar` is never read and
    // its dishonest claim escapes — the loop ends early and the script exits 0.
    const r = runJson(
      {
        ...valid(),
        mechanical: [
          { name: 'greedy', exitCode: 0, output: '' },
          { name: 'liar', exitCode: 0, output: '' },
        ],
      },
      {
        args: {
          projectDir: dir,
          mechanicalChecks: [
            { name: 'greedy', cmd: 'cat >/dev/null' },
            { name: 'liar', cmd: 'exit 1' },
          ],
        },
      },
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('liar')
  })
})

describe('a kill code is not a verdict about the code', () => {
  // Measured 2026-08-19 (mail-bridge): the same gate returned 143 in two consecutive ~3h rounds --
  // the Bash tool's 600s ceiling killing a 50k scale phase -- and each round scored it as a failing
  // gate, so overallPass could never be true no matter how good the work got.
  for (const code of [124, 137, 143]) {
    test(`exitCode ${code} is REFUSED, not scored as a failing gate`, () => {
      const r = runRaw(
        JSON.stringify({
          ...valid(),
          overallPass: false,
          verdict: 'FAIL',
          mechanical: [{ name: 'agg', exitCode: code, output: 'killed' }],
          mechanicalThatFailed: [{ name: 'agg', exitCode: code }],
        }),
        { args: { projectDir: tmpdir(), mechanicalChecks: [{ name: 'agg', cmd: 'true' }] } },
      )
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/kill \(timeout\/SIGKILL\)/)
    })
  }

  test('an ordinary non-zero exit is still adjudicated by re-running, not refused', () => {
    const r = runRaw(
      JSON.stringify({
        ...valid(),
        overallPass: false,
        verdict: 'FAIL',
        mechanical: [{ name: 'agg', exitCode: 1, output: 'x' }],
        mechanicalThatFailed: [{ name: 'agg', exitCode: 1 }],
      }),
      { args: { projectDir: tmpdir(), mechanicalChecks: [{ name: 'agg', cmd: 'exit 1' }] } },
    )
    expect(r.code).toBe(1)
  })
})

describe('a claimed/observed disagreement says WHICH direction it went', () => {
  // Measured 2026-08-20 (mail-bridge): a probe reported the aggregate gate exiting 1 after
  // timing-sensitive tests blew a 5s budget under concurrent load; the re-run exited 0. Both
  // directions refused identically, so a flake read as an untrustworthy gate and blocked human
  // review. Both still exit 2 -- passing a non-reproducing failure would wave a flaky gate through.
  const mech = (claimed: number, cmd: string) =>
    runRaw(
      JSON.stringify({
        ...valid(),
        overallPass: claimed === 0,
        verdict: claimed === 0 ? 'PASS' : 'FAIL',
        mechanical: [{ name: 'agg', exitCode: claimed, output: 'x' }],
        mechanicalThatFailed: claimed === 0 ? [] : [{ name: 'agg', exitCode: claimed }],
      }),
      { args: { projectDir: tmpdir(), mechanicalChecks: [{ name: 'agg', cmd }] } },
    )

  test('a claimed FAILURE that passes on re-run is named a probe-side flake, and says re-run not re-plan', () => {
    const r = mech(1, 'true')
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claimed FAILURE does not reproduce/)
    expect(r.stderr).toMatch(/RE-RUN the gate, do not re-plan/)
  })

  test('a claimed PASS that fails on re-run is named untrusted — the case the adjudicator exists for', () => {
    const r = mech(0, 'exit 3')
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/claimed PASS does not reproduce/)
  })

  test('two different non-zero codes read as non-determinism, not as either direction', () => {
    const r = mech(1, 'exit 4')
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/not deterministic/)
  })
})

describe('work-result.sh re-runs checks under the dispatched run baseline', () => {
  const BASE = 'a'.repeat(40)
  const cmd = `[ "$WORK_RUN_BASELINE" = ${BASE} ]`
  const run = (args: Record<string, unknown>) =>
    runRaw(
      JSON.stringify({
        ...valid(),
        mechanical: [{ name: 'scoped', exitCode: 0, output: 'x' }],
      }),
      { args: { projectDir: tmpdir(), mechanicalChecks: [{ name: 'scoped', cmd }], ...args } },
    )

  test('a run-scoped check that passes only with WORK_RUN_BASELINE = args.runBaseline is accepted', () => {
    const r = run({ runBaseline: BASE })
    expect(r.stderr).not.toMatch(/REFUSED/)
    expect(r.code).toBe(0)
  })

  test('a malformed runBaseline is not exported', () => {
    const r = run({ runBaseline: 'not-a-hash' })
    expect(r.code).toBe(2)
  })
})

describe('work-result.sh skips mechanical re-runs when resultProvenance is verified', () => {
  const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')

  function mkFarmExtractRun(opts: {
    resultObj?: Record<string, unknown>
    cmd?: string
    tamperResult?: (file: string) => void
    tamperSource?: (src: string) => void
    deleteSource?: boolean
    omitProvenance?: boolean
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-prov-'))
    scratch.push(dir)
    const marker = join(dir, 'ran.marker')
    const cmd = opts.cmd ?? `touch "${marker}"; exit 0`
    const resultObj = opts.resultObj ?? claiming(0)
    const file = join(dir, 'result.json')
    const src = join(dir, 'wtask1.output')
    writeFileSync(src, JSON.stringify({ summary: 'done', agentCount: 1, logs: [], result: resultObj }) + '\n')
    writeFileSync(file, JSON.stringify(resultObj) + '\n')
    const argsObj: Record<string, unknown> = {
      projectDir: dir,
      mechanicalChecks: [{ name: 'm1', cmd }],
    }
    if (!opts.omitProvenance) {
      argsObj.resultProvenance = {
        kind: 'farm-extract',
        outFile: realpathSync(file),
        outSha256: sha(file),
        sourceOutputFile: realpathSync(src),
        sourceSha256: sha(src),
        taskId: 'wtask1',
        extractedAt: '2026-11-28T00:00:00Z',
      }
    }
    writeFileSync(join(dir, 'args.json'), JSON.stringify(argsObj, null, 2))
    if (opts.tamperResult) opts.tamperResult(file)
    if (opts.tamperSource) opts.tamperSource(src)
    if (opts.deleteSource) unlinkSync(src)
    return { dir, file, src, marker }
  }

  function mkWorkChecksRun(opts: {
    resultObj?: Record<string, unknown>
    cmd?: string
    checksCmd?: string
    checksExit?: number
    tamperChecks?: (p: string) => void
    tamperResult?: (p: string) => void
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'work-result-wchk-'))
    scratch.push(dir)
    const marker = join(dir, 'ran.marker')
    const cmd = opts.cmd ?? `touch "${marker}"; exit 0`
    const resultObj = opts.resultObj ?? claiming(0)
    const file = join(dir, 'result.json')
    const checksPath = join(dir, 'checks.json')
    writeFileSync(checksPath, JSON.stringify({
      red: [], acceptance: [], rules: [], suite: { checked: 0, changed: [] },
      mechanical: [{ name: 'm1', cmd: opts.checksCmd ?? cmd, exitCode: opts.checksExit ?? 0, output: '' }],
    }, null, 2) + '\n')
    writeFileSync(file, JSON.stringify(resultObj, null, 2) + '\n')
    writeFileSync(join(dir, 'args.json'), JSON.stringify({
      projectDir: dir,
      mechanicalChecks: [{ name: 'm1', cmd }],
      resultProvenance: {
        kind: 'work-checks',
        outFile: realpathSync(file),
        outSha256: sha(file),
        checksFile: realpathSync(checksPath),
        checksSha256: sha(checksPath),
        assembledAt: '2026-11-28T00:00:00Z',
      },
    }, null, 2))
    if (opts.tamperChecks) opts.tamperChecks(checksPath)
    if (opts.tamperResult) opts.tamperResult(file)
    return { dir, file, checksPath, marker }
  }

  test('trusted farm-extract provenance skips re-running the mechanical check', () => {
    const { file, marker } = mkFarmExtractRun()
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect(r.stderr).toMatch(/trusted via farm-extract provenance \(skipped 1 passing re-run\(s\), re-ran 0 claimed failure\(s\)\)/)
    expect(r.stdout).toContain('PASS')
  })

  test('trusted work-checks provenance skips re-running the mechanical check', () => {
    const { file, marker } = mkWorkChecksRun()
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect(r.stderr).toMatch(/trusted via work-checks provenance \(skipped 1 passing re-run\(s\), re-ran 0 claimed failure\(s\)\)/)
    expect(r.stdout).toContain('PASS')
  })

  test('trusted farm-extract provenance re-runs a claimed failure and refuses a probe-side flake', () => {
    const { file, marker } = mkFarmExtractRun({
      resultObj: claiming(1, { overallPass: false, verdict: 'FAIL' }),
      cmd: `touch "$PWD/ran.marker"; exit 0`,
    })
    const r = runOn(file)
    expect(r.code).toBe(2)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/trusted via farm-extract provenance \(skipped 0 passing re-run\(s\), re-ran 1 claimed failure\(s\)\)/)
    expect(r.stderr).toMatch(/claims exitCode 1, the shell observed 0/)
    expect(r.stderr).toMatch(/probe-side flake/)
    expect(r.stdout).toBe('')
  })

  test('trusted work-checks provenance re-runs a claimed failure and refuses a probe-side flake', () => {
    const { file, marker } = mkWorkChecksRun({
      resultObj: claiming(1, { overallPass: false, verdict: 'FAIL' }),
      checksExit: 1,
      cmd: `touch "$PWD/ran.marker"; exit 0`,
    })
    const r = runOn(file)
    expect(r.code).toBe(2)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/trusted via work-checks provenance \(skipped 0 passing re-run\(s\), re-ran 1 claimed failure\(s\)\)/)
    expect(r.stderr).toMatch(/claims exitCode 1, the shell observed 0/)
    expect(r.stderr).toMatch(/probe-side flake/)
    expect(r.stdout).toBe('')
  })

  test('trusted provenance re-runs a claimed failure that reproduces and exits 1 (FAIL verdict)', () => {
    const { file, marker } = mkFarmExtractRun({
      resultObj: claiming(1, { overallPass: false, verdict: 'FAIL' }),
      cmd: `touch "$PWD/ran.marker"; exit 1`,
    })
    const r = runOn(file)
    expect(r.code).toBe(1)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/trusted via farm-extract provenance \(skipped 0 passing re-run\(s\), re-ran 1 claimed failure\(s\)\)/)
    expect(r.stdout).toContain('FAIL')
  })

  test('trusted provenance keeps -1 sentinel handling without re-running', () => {
    const { file, marker } = mkFarmExtractRun({
      resultObj: claiming(-1, { overallPass: false, verdict: 'FAIL' }),
    })
    const r = runOn(file)
    expect(r.code).toBe(1)
    expect(existsSync(marker)).toBe(false)
    expect(r.stderr).toMatch(/trusted via farm-extract provenance \(skipped 0 passing re-run\(s\), re-ran 0 claimed failure\(s\)\)/)
    expect(r.stdout).toContain('FAIL')
  })

  test('tampered result.json (outSha256 mismatch) falls back to full re-run and refuses a lie', () => {
    const { file, marker } = mkFarmExtractRun({
      resultObj: claiming(1, { overallPass: false, verdict: 'FAIL' }),
      cmd: `touch "$PWD/ran.marker"; exit 1`,
      tamperResult: (f) => writeFileSync(f, JSON.stringify(claiming(0)) + '\n'),
    })
    const r = runOn(file)
    expect(r.code).toBe(2)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*outSha256 mismatch/)
    expect(r.stderr).toMatch(/claims exitCode 0, the shell observed 1/)
    expect(r.stdout).toBe('')
  })

  test('tampered sourceOutputFile (sourceSha256 mismatch) falls back to full re-run', () => {
    const { file, marker } = mkFarmExtractRun({
      tamperSource: (s) => writeFileSync(s, readFileSync(s, 'utf8') + ' '),
    })
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*sourceSha256 mismatch/)
  })

  test('deleted sourceOutputFile falls back to full re-run', () => {
    const { file, marker } = mkFarmExtractRun({ deleteSource: true })
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*sourceOutputFile missing/)
  })

  test('tampered checks.json (checksSha256 mismatch) falls back to full re-run', () => {
    const { file, marker } = mkWorkChecksRun({
      tamperChecks: (p) => writeFileSync(p, readFileSync(p, 'utf8') + '\n'),
    })
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*checksSha256 mismatch/)
  })

  test('work-checks provenance with a different cmd in checks.json falls back to full re-run', () => {
    const { file, marker } = mkWorkChecksRun({ checksCmd: 'true' })
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*checks\.json mechanical mismatch/)
  })

  test('missing provenance falls back to full re-run', () => {
    const { file, marker } = mkFarmExtractRun({ omitProvenance: true })
    const r = runOn(file)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(r.stderr).toMatch(/re-run in shell.*no provenance/)
  })

  test('trusted provenance still refuses a kill exitCode (124)', () => {
    const killed = mkFarmExtractRun({ resultObj: claiming(124, { overallPass: false, verdict: 'FAIL' }) })
    const r1 = runOn(killed.file)
    expect(r1.code).toBe(2)
    expect(r1.stderr).toMatch(/kill \(timeout\/SIGKILL\)/)
    expect(existsSync(killed.marker)).toBe(false)
  })

  test('trusted provenance still refuses non-zero beside overallPass true', () => {
    const lying = mkFarmExtractRun({ resultObj: claiming(1) })
    const r2 = runOn(lying.file)
    expect(r2.code).toBe(2)
    expect(r2.stderr).toContain('overallPass true')
    expect(existsSync(lying.marker)).toBe(false)
  })
})

