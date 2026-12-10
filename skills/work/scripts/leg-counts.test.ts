/**
 * The non-vacuity convention (leg_counts.py, leg-counts.sh): every mechanical leg prints
 * `<leg>: N <unit> examined`, and a leg with no count line or a bare zero is COULD-NOT-CHECK.
 *
 *   work-checks.sh   audits every command's FULL output and turns an exit 0/1 into 2, naming the leg
 *   canary.sh        assertion 3 reads output through the same parser (no second regex)
 *   check.sh         every leg of the dev, ds, writing and workshop gates goes through legcount_run
 *   rule-check.ts    a rule whose inventory examined 0 over a covered file is unavailable, not MET
 */
import { describe, expect, test, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { useTmp } from '../../../tests/helpers/tmp.ts'
import { collectEvidence, unexamined } from './rule-check.ts'
import { caseInput } from './rule-calibrate.ts'

setDefaultTimeout(60_000)

const mkTmp = useTmp()
const HERE = import.meta.dir
const ROOT = join(HERE, '..', '..', '..')
const CHECKS = join(HERE, 'work-checks.sh')
const PY = join(HERE, 'leg_counts.py')

function checks(mechanical: { name: string; cmd: string }[]) {
  const dir = mkTmp('leg-counts-')
  const a = join(dir, 'args.json'), raw = join(dir, 'raw.json'), out = join(dir, 'checks.json')
  writeFileSync(a, JSON.stringify({ projectDir: dir, tasks: [] }))
  writeFileSync(raw, JSON.stringify({ stage: 'agents', agents: {}, checkPlan: { red: [], acceptance: [], mechanical } }))
  const r = spawnSync('bash', [CHECKS, a, raw, out], { encoding: 'utf8', timeout: 60_000 })
  return { out: (r.stdout || '') + (r.stderr || ''), checks: JSON.parse(readFileSync(out, 'utf8')) }
}
const mech = (r: ReturnType<typeof checks>, name: string) => r.checks.mechanical.find((m: any) => m.name === name)

describe('work-checks.sh records every leg from the full output, not the tail', () => {
  test('a 200-line output with its leg lines at the top keeps every leg verdict and count in `legs`', () => {
    const r = checks([{ name: 'gate', cmd:
      `printf 'leg wc-probe exit=0\\nwc-probe: 4 file(s) examined\\nleg sc-probe exit=1\\nsc-probe: 7 line(s) examined\\n'; seq 1 200` }])
    const m = mech(r, 'gate')
    expect(m.output).not.toContain('wc-probe')
    expect(m.legs).toEqual([
      { name: 'wc-probe', exit: 0, examined: 4, unit: 'file(s)', text: expect.stringContaining('wc-probe: 4 file(s) examined') },
      { name: 'sc-probe', exit: 1, examined: 7, unit: 'line(s)', text: expect.stringContaining('sc-probe: 7 line(s) examined') },
    ])
  })

  test('a header-only leg records examined null; the array is capped and says how many it dropped', () => {
    const many = Array.from({ length: 70 }, (_, i) => `leg l${i} exit=0\\nl${i}: 1 line(s) examined`).join('\\n')
    const r = checks([{ name: 'gate', cmd: `printf '${many}\\n'` }, { name: 'bare', cmd: `printf '=== leg: solo\\n'` }])
    expect(mech(r, 'gate').legs).toHaveLength(64)
    expect(mech(r, 'gate').legsOmitted).toBe(6)
    expect(mech(r, 'bare').legs).toEqual([{ name: 'solo', exit: null, examined: null, unit: null, text: '=== leg: solo' }])
    expect(mech(r, 'bare').legsOmitted).toBeUndefined()
  })
})

describe('work-checks.sh fails a leg that examined nothing', () => {
  test('a leg with no count line turns exit 0 into 2, named in the output tail and the summary', () => {
    const r = checks([{ name: 'gate', cmd: `printf '=== leg: a\\na: 3 line(s) examined\\n=== leg: b\\nall clean\\n'` }])
    expect(mech(r, 'gate').exitCode).toBe(2)
    expect(mech(r, 'gate').output).toContain('COULD-NOT-CHECK: leg b printed no count line')
    expect(mech(r, 'gate').output).not.toContain('leg a printed')
    expect(r.out).toContain('work-checks: COULD-NOT-CHECK mechanical:gate leg b printed no count line')
  })

  test('a bare zero is 2 even over a violation exit; a workflows `leg NAME exit=` header counts as a leg', () => {
    const r = checks([
      { name: 'zero', cmd: `echo 'case-cites: 0 added (CP N) cite(s) examined in 1 file(s), clean'; exit 1` },
      { name: 'dev', cmd: `echo 'leg tests exit=0'` },
    ])
    expect(mech(r, 'zero').exitCode).toBe(2)
    expect(mech(r, 'zero').output).toContain('COULD-NOT-CHECK: leg case-cites examined 0 — vacuous')
    expect(mech(r, 'dev').exitCode).toBe(2)
    expect(mech(r, 'dev').output).toContain('leg tests printed no count line')
  })

  test('a zero that declares an empty scope, a counted leg and a plain command keep their own exit', () => {
    const r = checks([
      { name: 'scope', cmd: `echo 'american-english: 0 added line(s) examined in 1 file(s) — nothing in scope (no line added over HEAD), clean'` },
      { name: 'found', cmd: `printf '=== leg: a\\na: 9 line(s) examined\\n'; exit 1` },
      { name: 'plain', cmd: `echo ok` },
    ])
    expect(mech(r, 'scope').exitCode).toBe(0)
    expect(mech(r, 'found').exitCode).toBe(1)
    expect(mech(r, 'plain').exitCode).toBe(0)
    expect(r.out).not.toContain('COULD-NOT-CHECK')
  })

  test('the audit reads the FULL output: a header cut from the 60-line tail is still audited', () => {
    const r = checks([{ name: 'long', cmd: `echo '=== leg: early'; seq 1 100` }])
    expect(mech(r, 'long').exitCode).toBe(2)
    expect(mech(r, 'long').output.split('\n').length).toBe(60)
    expect(mech(r, 'long').output).toContain('leg early printed no count line')
  })
})

describe('one parser', () => {
  test('canary.sh assertion 3 imports leg_counts and carries no count regex of its own', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'canary.sh'), 'utf8')
    expect(src).toContain('from leg_counts import audit as leg_audit')
    expect(src).not.toMatch(/COUNT = re\.compile/)
    expect(readFileSync(CHECKS, 'utf8')).toContain('from leg_counts import audit')
  })

  test('leg_counts.py tests recognises the runners the gates use, and nothing else', () => {
    const count = (text: string, ...a: string[]) => {
      const f = join(mkTmp('leg-tests-'), 'out.txt')
      writeFileSync(f, text)
      return spawnSync('python3', [PY, 'tests', ...a, f], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()
    }
    expect(count(' 1 pass\n 0 fail\nRan 1 test across 1 file. [7.00ms]\n')).toBe('1 bun')
    expect(count('==== 2 failed, 5 passed in 1.2s ====\n')).toBe('7 pytest')
    expect(count('5 passed, 1 warning in 0.12s\n')).toBe('5 pytest')
    expect(count('ok  \texample.com/a\t0.1s\nok  \texample.com/b\t(cached)\n?   \texample.com/c\t[no test files]\n')).toBe('2 go')
    expect(count('test result: ok. 4 passed; 1 failed; 0 ignored\n')).toBe('5 cargo')
    expect(count('all good\n')).toBe('')
    expect(count('checked 7 cases\n', '--re', 'checked (\\d+) cases')).toBe('7 custom')
  })
})

describe('every leg of every workflows check.sh goes through the audit', () => {
  // `report LEG STATUS` is how a leg reaches the verdict. Its status must be the audited LEG_STATUS
  // (or a literal derived from it, or an undeclared leg's 0, or a refusal's 2) — never `$?` or a
  // variable the audit did not set — and every leg reported must have been run by legcount_run.
  const GATES = ['dev', 'ds', 'writing', 'workshop'].map(s => join(ROOT, 'skills', s, 'scripts', 'check.sh'))
  for (const gate of GATES) {
    test(gate.split('/').slice(-3, -2)[0], () => {
      const src = readFileSync(gate, 'utf8')
      expect(src).toMatch(/^\. "\$HERE\/\.\.\/\.\.\/work\/scripts\/leg-counts\.sh"$/m)
      const reports = [...src.matchAll(/\breport ("?\$?[\w-]+"?) (\S+)/g)].filter(m => m[1] !== '()')
      expect(reports.length).toBeGreaterThan(0)
      for (const [, leg, status] of reports) {
        expect(['"$LEG_STATUS"', '0', '1', '2']).toContain(status)
        const name = leg.replace(/"/g, '')
        expect(src).toContain(`legcount_run ${name === '$name' ? '"$name"' : name} `)
      }
      for (const m of src.matchAll(/\breport ("?\$?[\w-]+"?) 0 "not declared"/g)) {
        expect(src).toMatch(/count_line "?\$?[\w-]+"? 0 "command\(s\)" "— nothing in scope \(not declared\)"/)
      }
    })
  }
})

describe('rule-check: an inventory that examined nothing is unavailable, never MET', () => {
  const state = (lines: number, extra: Record<string, unknown> = {}) => ({ files: [{ path: 'notes/18.typ', lines }], ...extra })

  test('the pure decision', () => {
    expect(unexamined({ state: state(500, { n: 0 }), examinedKey: 'n', examined: 0 })).toMatch(/examined 0 n in 1 covered file/)
    expect(unexamined({ state: state(500), examinedKey: 'n', examined: undefined })).toMatch(/carries no count n/)
    expect(unexamined({ state: state(500), examinedKey: 'n', examined: 3 })).toBeNull()
    expect(unexamined({ state: state(0), examinedKey: 'n', examined: 0 })).toBeNull()       // covers no non-empty file
    expect(unexamined({ state: state(500), examined: 0 })).toBeNull()                        // declares no EXAMINED
  })

  test('end to end: the zero-count rule is unavailable without a judge call; its sibling is judged', async () => {
    const dir = mkTmp('rule-unexamined-')
    const rules = join(dir, 'plug', 'checks', 'x', 'rules')   // a private layout: workflow x
    mkdirSync(rules, { recursive: true })
    const rule = (name: string, n: number) => writeFileSync(join(rules, `${name}.py`), [
      `PROPOSITION = 'Some item is wrong.'`,
      `CRITERIA = {'VIOLATED': 'an item is wrong', 'SATISFIED': 'every item is right'}`,
      `SPANS = ('items',)`,
      `EXAMINED = 'n_items'`,
      `def evidence(files, plan_lines=None):`,
      `    return {'files': [{'path': f[0], 'lines': 10} for f in files], 'items': [], 'n_items': ${n}}`,
      '',
    ].join('\n'))
    rule('R-EMPTY', 0)
    rule('R-READ', 4)
    const target = join(dir, 'notes.typ')
    writeFileSync(target, 'x\n'.repeat(10))
    let calls = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        await req.text(); calls++
        return new Response(JSON.stringify({ answers: { q0: { probabilities: { VIOLATED: 0.1 }, choice: 'MET' } } }))
      },
    })
    try {
      // Async: a spawnSync would block the event loop the stub judge answers on.
      const p = Bun.spawn(['bun', join(HERE, 'rule-check.ts'), '--files', target, '--workflow', 'x'], {
        stdout: 'pipe', stderr: 'pipe',
        env: { ...process.env, WORK_HOLD_DECISIONS_URL: `http://localhost:${server.port}/`, WORK_HOLD_JUDGE_TOKEN: 't', WORKFLOW_CHECKS_PATH: join(dir, 'plug') },
      })
      const r = { stdout: await new Response(p.stdout).text(), status: await p.exited }
      const out = JSON.parse(r.stdout.trim().split('\n').pop()!)
      expect(out.unavailable).toEqual([{ rule: 'R-EMPTY', reason: expect.stringContaining('examined 0 n_items') }])
      expect(out.verdicts.map((v: any) => v.rule)).toEqual(['R-READ'])
      expect(calls).toBe(1)
      expect(r.status).toBe(1)
    } finally {
      server.stop(true)
    }
    expect(existsSync(target)).toBe(true)
  })
})

describe('every Jev rule declares EXAMINED, and no calibration case reads as examined nothing', () => {
  const JEV = join(ROOT, 'checks')
  // every .py under a judges/ directory of the layout (its uncalibrated/ included); mechanical checks are not Jev rules
  const ruleFiles = (dir: string, inRules = false): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? (e.name === '__pycache__' || e.name.startsWith('_') ? [] : ruleFiles(join(dir, e.name), inRules || e.name === 'judges'))
      : inRules && /^[^_].*\.py$/.test(e.name) ? [join(dir, e.name)] : [])

  test('every rule file under checks/<workflow>/judges, wired or uncalibrated, names its count', () => {
    const files = ruleFiles(JEV)
    expect(files.length).toBeGreaterThanOrEqual(46)
    const missing = files.filter(f => !/^EXAMINED = '\w+'$/m.test(readFileSync(f, 'utf8')))
    expect(missing.map(f => f.slice(JEV.length + 1))).toEqual([])
  })

  test('a Python file the AST rules cannot parse is examined 0 and unavailable; the regex rules still read it', async () => {
    const dir = mkTmp('jev-unparsed-')
    const f = join(dir, 'analysis.py')
    writeFileSync(f, 'df = load(\nresult = df.filter(x > 1\nprint(result.height)\n')
    const ev = await collectEvidence({ files: [f], root: dir, rulesDir: join(JEV, 'ds', 'judges') })
    for (const r of ['A1', 'DQ4', 'DQ6', 'M1', 'UNI']) {
      expect(ev[r].examinedKey).toBe('n_lines_searched')
      expect(unexamined(ev[r])).toMatch(/examined 0 n_lines_searched in 1 covered file/)
    }
    for (const r of ['R1', 'E7']) expect(unexamined(ev[r])).toBeNull()
  })

  // The count must be what the extractor READ, never what it matched: a candidate count is 0 on every
  // clean file, which would turn each compliant case UNAVAILABLE. Every calibration case covers its
  // rules' files with a non-zero count, so none of them changes path.
  test('every calibration case: each rule carries its count, and none is unavailable', async () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/jev/calibration.json'), 'utf8'))
    const temps: string[] = []
    const bad: string[] = []
    let judged = 0
    try {
      for (const [set, spec] of Object.entries<any>(manifest.sets)) {
        const dirs = [spec.rulesDir, spec.uncalibratedDir].filter(Boolean).map((d: string) => resolve(ROOT, d))
        const cases = new Map<string, any>()
        for (const cs of Object.values<any[]>(spec.rules)) for (const c of cs) cases.set(c.path, c)
        for (const c of cases.values()) {
          const input = await caseInput(spec.layout, resolve(ROOT, c.path), temps, c.base && resolve(ROOT, c.base))
          for (const dir of dirs) {
            for (const [rule, data] of Object.entries<any>(await collectEvidence({ ...input, rulesDir: dir }))) {
              judged++
              if (!data.examinedKey) bad.push(`${set}/${rule} on ${c.path}: no examinedKey`)
              const why = unexamined(data)
              if (why) bad.push(`${set}/${rule} on ${c.path}: ${why}`)
            }
          }
        }
      }
    } finally {
      for (const d of temps) rmSync(d, { recursive: true, force: true })
    }
    expect(judged).toBeGreaterThan(1000)
    expect(bad).toEqual([])
  }, 300_000)
})

describe('legcount_recap keeps failing leg findings in work-checks 60-line tail', () => {
  const LEG_COUNTS_SH = join(HERE, 'leg-counts.sh')

  test('failing early leg A survives 100 lines of passing leg B stderr in mechanical output', () => {
    const dir = mkTmp('leg-recap-fail-')
    const script = join(dir, 'check.sh')
    writeFileSync(script, [
      '#!/usr/bin/env bash',
      'set -uo pipefail',
      `. "${LEG_COUNTS_SH}"`,
      'leg_a() { echo "A: 1 file(s) examined"; echo "src/x.py:3: FINDING-MARKER"; return 1; }',
      'leg_b() { seq 1 100 >&2; echo "B: 100 test(s) examined" >&2; return 0; }',
      'legcount_run A leg_a; printf "leg A exit=%s\\n" "$LEG_STATUS"',
      'legcount_run B leg_b; printf "leg B exit=%s\\n" "$LEG_STATUS"',
      'legcount_recap',
      'exit 1',
      '',
    ].join('\n'))
    const r = checks([{ name: 'gate', cmd: `bash "${script}"` }])
    const m = mech(r, 'gate')
    expect(m.exitCode).toBe(1)
    expect(m.output).toContain('── failing legs (recap) ──')
    expect(m.output).toContain('── A exit=1 ──')
    expect(m.output).toContain('FINDING-MARKER')
    expect(m.legs.find((l: any) => l.name === 'A')?.examined).toBe(1)
  })

  test('a failing leg leaves no recap file when the caller exits without legcount_recap', () => {
    const dir = mkTmp('leg-recap-noexit-')
    const tmp = join(dir, 'tmp'); mkdirSync(tmp)
    const script = join(dir, 'check.sh')
    writeFileSync(script, [
      '#!/usr/bin/env bash',
      `. "${LEG_COUNTS_SH}"`,
      'leg_a() { echo "A: 1 file(s) examined"; echo "FINDING-MARKER"; return 1; }',
      'legcount_run A leg_a',
      'exit "$LEG_STATUS"',
      '',
    ].join('\n'))
    const r = spawnSync('bash', [script], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, TMPDIR: tmp } })
    expect(r.status).toBe(1)
    expect(readdirSync(tmp)).toEqual([])
  })

  test('legcount_recap prints the failing leg after a passing one and leaves nothing behind', () => {
    const dir = mkTmp('leg-recap-direct-')
    const tmp = join(dir, 'tmp'); mkdirSync(tmp)
    const script = join(dir, 'check.sh')
    writeFileSync(script, [
      '#!/usr/bin/env bash',
      `. "${LEG_COUNTS_SH}"`,
      'leg_a() { echo "A: 1 file(s) examined"; echo "first finding"; echo "second finding" >&2; return 1; }',
      'leg_b() { echo "B: 2 file(s) examined"; return 0; }',
      'legcount_run A leg_a; legcount_run B leg_b',
      'legcount_recap 2>recap.txt; legcount_recap 2>>recap.txt',
      '',
    ].join('\n'))
    const r = spawnSync('bash', [script], { encoding: 'utf8', timeout: 30_000, cwd: dir, env: { ...process.env, TMPDIR: tmp } })
    expect(r.status).toBe(0)
    expect(readFileSync(join(dir, 'recap.txt'), 'utf8')).toBe(
      '── failing legs (recap) ──\n── A exit=1 ──\n  first finding\n  second finding\n')
    expect(readdirSync(tmp)).toEqual([])
  })

  test('no recap text is printed when every leg passes', () => {
    const dir = mkTmp('leg-recap-pass-')
    const script = join(dir, 'check.sh')
    writeFileSync(script, [
      '#!/usr/bin/env bash',
      'set -uo pipefail',
      `. "${LEG_COUNTS_SH}"`,
      'leg_a() { echo "A: 1 file(s) examined"; echo "all clean"; return 0; }',
      'leg_b() { echo "B: 5 test(s) examined" >&2; return 0; }',
      'legcount_run A leg_a; printf "leg A exit=%s\\n" "$LEG_STATUS"',
      'legcount_run B leg_b; printf "leg B exit=%s\\n" "$LEG_STATUS"',
      'legcount_recap',
      'exit 0',
      '',
    ].join('\n'))
    const r = checks([{ name: 'gate', cmd: `bash "${script}"` }])
    const m = mech(r, 'gate')
    expect(m.exitCode).toBe(0)
    expect(m.output).not.toContain('failing legs (recap)')
    expect(m.output).not.toContain('── ')
  })
})

describe('leg_counts audit never reads its own echo as a leg', () => {
  test('a tail holding one vacuous leg plus its COULD-NOT-CHECK echoes yields exactly one finding', () => {
    const dir = mkTmp('leg-counts-echo-')
    const f = join(dir, 'tail.txt')
    writeFileSync(f, [
      '=== leg: lines', 'lines: 0 line(s) examined',
      'COULD-NOT-CHECK: leg lines examined 0 — vacuous: lines: 0 line(s) examined',
      'COULD-NOT-CHECK: COULD-NOT-CHECK: leg lines examined 0 — vacuous: lines: 0 line(s) examined',
      'COULD-NOT-CHECK: leg COULD-NOT-CHECK examined 0 — vacuous: COULD-NOT-CHECK: leg lines examined 0',
    ].join('\n') + '\n')
    const r = spawnSync('python3', [PY, 'audit', f], { encoding: 'utf8', timeout: 30_000 })
    expect(r.status).toBe(2)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(r.stderr).toContain('leg lines examined 0 — vacuous')
  })
})
