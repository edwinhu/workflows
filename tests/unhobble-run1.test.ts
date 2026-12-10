// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the lens and task literals here are
// test INPUTS to workflow.js, not workflow declarations carrying domain rules.
/**
 * Red suite for the unhobbling run 1 plan: three blocks, one per task, each selected by `-t <block>`.
 *
 *   problems channel  T1 — legs report a broken task or environment; result.problems, outcomes count
 *   effort            T2 — implementer default high; the dispatched effort on each implemented record and row
 *   limits            T3 — limits-measure: relaunches after a cap, work rows by level, reported issue count
 *
 * Test names in a block carry that block's keyword and no other block's, so `-t` selects one block.
 * Every spawn of work-outcomes.ts sets FARM_OUTCOMES to a temp file: the real outcomes file under the
 * home state directory is never touched.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run1.test.ts [-t problems|effort|limits]
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { run, runCatching, baseArgs, task, replies } from '../skills/work/scripts/workflow-harness.mjs'

setDefaultTimeout(60_000)

const ROOT = join(import.meta.dir, '..')
const OUTCOMES = join(ROOT, 'skills/work/scripts/work-outcomes.ts')
const LIMITS = join(ROOT, 'scripts/lib/limits-measure.ts')

const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))
function tmp(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(d)
  return d
}

// ---------------------------------------------------------------- work-outcomes.ts helpers
// Copied from tests/work-outcomes.test.ts: hermetic env, a temp FARM_OUTCOMES, a .work/<runId>/ dir.

function env(dir: string): Record<string, string> {
  const { FARM_OUTCOMES: _o, ROUTING_TABLE: _t, WORK_HOLD_DECISIONS_MODEL: _m, ...base } = HERMETIC_ENV
  return {
    ...base,
    TMPDIR: dir,
    FARM_OUTCOMES: join(dir, 'farm-outcomes.jsonl'),
    WORK_HOLD_DECISIONS_URL: 'http://127.0.0.1:1/',
    WORK_HOLD_JUDGE_TOKEN: 'test-token',
    WORK_FARM: '/bin/false',
  }
}

function runDir(runId: string, args: object, result: object) {
  const dir = tmp('unhobble-outcomes-')
  const R = join(dir, '.work', runId)
  mkdirSync(R, { recursive: true })
  writeFileSync(join(R, 'args.json'), JSON.stringify({ projectDir: dir, goal: 'g', ...args }, null, 2))
  writeFileSync(join(R, 'result.json'), JSON.stringify(result, null, 2))
  return { dir, R, outcomes: join(dir, 'farm-outcomes.jsonl') }
}

async function outcomes(f: { dir: string; R: string }) {
  const p = Bun.spawn(['bun', OUTCOMES, f.R], { cwd: f.dir, env: env(f.dir), stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, stdout, stderr }
}

const lines = (path: string): any[] =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const rowFor = (path: string, rowId: string) => lines(path).find(l => l.type === 'row' && l.rowId === rowId)

const otask = (id: string, over: object = {}) =>
  ({ id, name: id, work: `do ${id}`, acceptance: 'a', writablePaths: ['src/'], refs: [], ...over })
const passed = (...ids: string[]) => ids.map(id => ({ id, pass: true, evidence: 'e', failures: [] }))

// ---------------------------------------------------------------- problems channel (T1)

describe('problems channel', () => {
  const one = [task()]
  const IMPL_PROBLEM = { what: 'input path missing', tool: 'Read' }
  const LENS_PROBLEM = { what: 'credential rejected', tool: 'Bash', error: 'HTTP 401' }
  const lensWith = (problems: unknown[]) => ({ routes: [], findings: [], carried: [], dispositions: [], problems })
  const implWith = (problems: unknown[]) => ({ T1: { id: 'T1', done: true, changedFiles: ['x'], evidence: 'e', problems } })

  test('problems from the implementer and the lens reach result.problems labelled by dispatch leg', async () => {
    const { result } = await run({ ...baseArgs, tasks: one },
      replies({ impl: implWith([IMPL_PROBLEM]), lens: lensWith([LENS_PROBLEM]) }))
    expect(result.problems).toEqual([
      { leg: 'implement:T1', what: 'input path missing', tool: 'Read' },
      { leg: 'lens', what: 'credential rejected', tool: 'Bash', error: 'HTTP 401' },
    ])
  })

  test('problems reported by a verifier carry the verify leg label', async () => {
    const { result } = await run({ ...baseArgs, tasks: one },
      replies({ verify: { T1: { id: 'T1', pass: true, evidence: 'e', failures: [], problems: [{ what: 'fixture dir absent' }] } } }))
    expect(result.problems).toEqual([{ leg: 'verify:T1', what: 'fixture dir absent' }])
  })

  test('problems is [] on a round where no leg reported any', async () => {
    const { result } = await run({ ...baseArgs, tasks: one }, replies())
    expect(result.problems).toEqual([])
  })

  test('malformed problems entries are dropped, never thrown on', async () => {
    const r = await runCatching({ ...baseArgs, tasks: one },
      replies({ impl: implWith(['a bare string', null, { tool: 'Read' }, { what: '' }, { what: 42 }, { what: 'kept entry' }]) }))
    expect(r.threw).toBe(false)
    expect(r.result.problems).toEqual([{ leg: 'implement:T1', what: 'kept entry' }])
  })

  test('problems are read by no verdict: overallPass, selectors and scoreTable match with and without them', async () => {
    // Two rounds per scenario, one with problems from every leg and one without; a passing and a
    // failing round both, so the comparison is not only over the all-clean shape.
    const scenarios = [
      { impl: {}, verify: {} },
      { impl: {}, verify: { T1: { id: 'T1', pass: false, evidence: 'e', failures: ['criterion not met'] } } },
    ]
    for (const s of scenarios) {
      const without = await run({ ...baseArgs, tasks: one }, replies({ verify: s.verify }))
      const withP = await run({ ...baseArgs, tasks: one },
        replies({ verify: s.verify, impl: implWith([IMPL_PROBLEM]), lens: lensWith([LENS_PROBLEM]) }))
      expect(withP.result.overallPass).toBe(without.result.overallPass)
      expect(withP.result.verdict).toBe(without.result.verdict)
      for (const k of ['tasksThatFlagged', 'mechanicalThatFailed', 'lensesThatFlagged', 'planFindings'])
        expect(withP.result[k]).toEqual(without.result[k])
      expect(withP.result.scoreTable).toEqual(without.result.scoreTable)
    }
  })

  test('problems field is named in the implement, verify and lens prompts', async () => {
    const { prompts } = await run({ ...baseArgs, tasks: one }, replies())
    for (const label of ['implement:T1', 'verify:T1', 'lens']) {
      expect(prompts.has(label)).toBe(true)
      expect({ label, mentions: /\bproblems\b/.test(String(prompts.get(label))) }).toEqual({ label, mentions: true })
    }
  })

  test('problems: work-outcomes writes a count per task row and never the problem text', async () => {
    const f = runDir('problems-run', { tasks: [otask('T1'), otask('T2')] }, {
      overallPass: true, verdict: 'PASS', verified: passed('T1', 'T2'), red: [],
      implemented: [{ id: 'T1', done: true }, { id: 'T2', done: true }],
      problems: [
        { leg: 'implement:T1', what: 'input path missing zq-marker', tool: 'Read' },
        { leg: 'lens', what: 'lens-only complaint zq-lens-marker' },
      ],
    })
    const r = await outcomes(f)
    expect(r.code, r.stderr).toBe(0)
    expect(rowFor(f.outcomes, 'work:problems-run:r1:T1')).toMatchObject({ problems: 1 })
    expect(rowFor(f.outcomes, 'work:problems-run:r1:T2')).toMatchObject({ problems: 0 })
    const raw = readFileSync(f.outcomes, 'utf8')
    expect(raw).not.toContain('zq-marker')
    expect(raw).not.toContain('zq-lens-marker')
  })

  test('problems from both the implement and verify legs of a task are counted on its row', async () => {
    const f = runDir('problems-both', { tasks: [otask('T1')] }, {
      overallPass: true, verdict: 'PASS', verified: passed('T1'), red: [],
      implemented: [{ id: 'T1', done: true }],
      problems: [{ leg: 'implement:T1', what: 'a' }, { leg: 'verify:T1', what: 'b' }],
    })
    const r = await outcomes(f)
    expect(r.code, r.stderr).toBe(0)
    expect(rowFor(f.outcomes, 'work:problems-both:r1:T1')).toMatchObject({ problems: 2 })
  })
})

// ---------------------------------------------------------------- effort (T2)

describe('effort', () => {
  const one = [task()]

  test('effort: a kind-less task with no effort args dispatches its implementer at high', async () => {
    const { optsMap } = await run({ ...baseArgs, tasks: one }, replies())
    expect(optsMap.get('implement:T1').effort).toBe('high')
  })

  test('effort: xhigh named on the task or in implementerEffort is still dispatched as xhigh', async () => {
    const onTask = await run({ ...baseArgs, tasks: [task({ effort: 'xhigh' })] }, replies())
    expect(onTask.optsMap.get('implement:T1').effort).toBe('xhigh')
    const onArgs = await run({ ...baseArgs, implementerEffort: 'xhigh', tasks: one }, replies())
    expect(onArgs.optsMap.get('implement:T1').effort).toBe('xhigh')
  })

  test('effort: the implemented record carries the level its leg was dispatched with', async () => {
    const { result } = await run({ ...baseArgs, tasks: one }, replies())
    expect(result.implemented[0].effort).toBe('high')
    const named = await run({ ...baseArgs, tasks: [task({ effort: 'xhigh' })] }, replies())
    expect(named.result.implemented[0].effort).toBe('xhigh')
  })

  test('effort: implementerEffort null records effort null on the implemented record', async () => {
    const { result, optsMap } = await run({ ...baseArgs, implementerEffort: null, tasks: one }, replies())
    expect('effort' in optsMap.get('implement:T1')).toBe(false)
    expect(result.implemented[0]).toHaveProperty('effort', null)
  })

  test('effort: work-outcomes writes the implemented record effort on each row, null when absent', async () => {
    // implementerEffort in args differs from the records on purpose: the row reads the record, it
    // does not recompute the precedence.
    const f = runDir('effort-run', { implementerEffort: 'low', tasks: [otask('T1'), otask('T2'), otask('T3')] }, {
      overallPass: true, verdict: 'PASS', verified: passed('T1', 'T2', 'T3'), red: [],
      implemented: [{ id: 'T1', done: true, effort: 'high' }, { id: 'T2', done: true, effort: null }, { id: 'T3', done: true }],
      problems: [],
    })
    const r = await outcomes(f)
    expect(r.code, r.stderr).toBe(0)
    expect(rowFor(f.outcomes, 'work:effort-run:r1:T1')).toHaveProperty('effort', 'high')
    expect(rowFor(f.outcomes, 'work:effort-run:r1:T2')).toHaveProperty('effort', null)
    expect(rowFor(f.outcomes, 'work:effort-run:r1:T3')).toHaveProperty('effort', null)
  })
})

// ---------------------------------------------------------------- limits (T3)

describe('limits', () => {
  function fixture(): string {
    const at = (h: number) => `2026-12-04T${String(h).padStart(2, '0')}:00:00Z`
    const farm = (rowId: string, h: number, over: object = {}) =>
      ({ type: 'row', rowId, ts: at(h), label: rowId, kind: 'review', route: { model: 'm1' }, effort: 'high', turns: 10, tokensW: 100, capped: null, exit: 0, ok: true, ...over })
    const work = (rowId: string, over: object = {}) =>
      ({ type: 'row', source: 'work', rowId, ts: at(12), kind: 'judgement', route: { model: 'm1' }, ...over })
    const ls = [
      // an earlier row with the sha of the unmatched capped row: earlier never counts
      farm('early', 9, { promptSha256: 'b'.repeat(64) }),
      // capped and relaunched later with the same prompt: the one that counts
      farm('capA', 10, { capped: 'requests', turns: 250, ok: false, promptSha256: 'a'.repeat(64) }),
      farm('relA', 11, { promptSha256: 'a'.repeat(64) }),
      // capped, no later row with its sha
      farm('capB', 10, { capped: 'tokens', ok: false, promptSha256: 'b'.repeat(64) }),
      // capped without a sha, followed by another sha-less row: never a match
      farm('capC', 10, { capped: 'requests', turns: 250, ok: false }),
      farm('nosha', 11),
      // capped with an empty sha, followed by another empty sha: never a match
      farm('capD', 10, { capped: 'tokens', ok: false, promptSha256: '' }),
      farm('emptysha', 11, { promptSha256: '' }),
      work('work:runA:r1:T1', { effort: 'high', problems: 2 }),
      work('work:runA:r1:T2', { effort: 'high', problems: 1 }),
      work('work:runA:r1:T3', { effort: 'xhigh', problems: 0 }),
      work('work:runB:r1:T1', { effort: null }),
      { type: 'verdict', rowId: 'work:runA:r1:T1', verdict: 'correct', ts: at(12) },
      { type: 'verdict', rowId: 'work:runA:r1:T1', verdict: 'wrong', ts: at(13) },
      { type: 'verdict', rowId: 'work:runA:r1:T2', verdict: 'correct', ts: at(12) },
      { type: 'verdict', rowId: 'work:runA:r1:T3', verdict: 'wrong', ts: at(12) },
    ]
    const f = join(tmp('unhobble-limits-'), 'farm-outcomes.jsonl')
    writeFileSync(f, ls.map(l => JSON.stringify(l)).join('\n') + '\n')
    return f
  }

  const measure = () => {
    const r = Bun.spawnSync(['bun', LIMITS, '--file', fixture(), '--since', '2026-11-28', '--json'], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 })
    expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0)
    return JSON.parse(new TextDecoder().decode(r.stdout))
  }

  test('limits: relaunchedAfterCap counts capped rows a later row re-ran with the same prompt hash', () => {
    const j = measure()
    expect(j.farm.capped).toEqual({ requests: 2, tokens: 2 })
    expect(j.farm.relaunchedAfterCap).toBe(1)
  })

  test('limits: work rows are grouped by dispatch level, unset for null, last verdict wins, sorted by name', () => {
    expect(measure().work.byEffort).toEqual([
      { effort: 'high', rows: 2, labelled: 2, wrong: 1, wrongRate: 0.5 },
      { effort: 'unset', rows: 1, labelled: 0, wrong: 0, wrongRate: null },
      { effort: 'xhigh', rows: 1, labelled: 1, wrong: 1, wrongRate: 1 },
    ])
  })

  test('limits: work rows sum their reported-issue counts', () => {
    expect(measure().work.problems).toBe(3)
  })
})
