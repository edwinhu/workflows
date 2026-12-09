// <!-- wc-probe: ignore-refs -->
// The farm rows below are OUTPUT under test, captured by a farm.sh stub; no model is called.
/**
 * grind.sh advisory reviews — one read-only farm row by the folder's reviewProvider, through
 * work's plan-review.sh --grind.
 *
 *   launch      before the first iteration; skipped on a resume whose prompt/check/gate hash is
 *               already recorded; --no-review skips it
 *   periodic    after iteration i when i % --review-every == 0 (default 10, 0 disables)
 *   stall       one, before a stalled exit 3
 *
 * A review never decides anything: a failing one is recorded with its rc and the loop goes on, and a
 * review record touches no counter (progress, stall, attempts, the next iteration number). The next
 * prompt names the newest findings file as GRIND_REVIEW.
 *
 * WORK_FARM points at a stub that keeps every --tasks file and writes each row's expect.
 *
 * Run: bun test skills/grind/scripts/grind-review.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { grindEnv } from './grind-test-env'
import { useTmp } from '../../../tests/helpers/tmp.ts'

setDefaultTimeout(120_000)
useTmp()

const GRIND = `${import.meta.dir}/grind.sh`
const PLAN_REVIEW = `${import.meta.dir}/../../work/scripts/plan-review.sh`

const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

function script(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}

type Opts = { provider?: string | null; progress?: boolean }

/** A project under a root holding .claude-workflows.json, a farm stub, a prompt-recording runner. */
function fixture({ provider = 'gemini', progress = false }: Opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'grind-review-'))
  scratch.push(root)
  const proj = join(root, 'proj')
  const tmpd = join(root, 'tmp')
  const rows = join(root, 'rows')
  const prompts = join(root, 'prompts')
  for (const d of [proj, tmpd, rows, prompts]) mkdirSync(d)
  if (provider) writeFileSync(join(root, '.claude-workflows.json'), JSON.stringify({ reviewProvider: provider }))
  const farmExit = join(root, 'farm-exit')
  const farm = script(root, 'farm-stub.sh', [
    `n=$(ls '${rows}' | wc -l)`,
    `while [ $# -gt 0 ]; do case "$1" in --tasks) cp "$2" '${rows}'/$n.json; shift 2 ;; *) shift ;; esac; done`,
    `code=$(cat '${farmExit}' 2>/dev/null || echo 0)`,
    `exp=$(jq -r '.[0].expect' '${rows}'/$n.json)`,
    `[ "$code" -eq 0 ] && printf '### [major] review %s\\n> x\\n\\nFix: y\\n' "$n" > "$exp"`,
    `exit $code`,
  ].join('\n'))
  const runner = script(root, 'runner.sh', [
    `n=$(ls '${prompts}' | wc -l); n=$((n + 1))`,
    `prompt=""; while [ $# -gt 0 ]; do [ "$1" = "-p" ] && { prompt="$2"; break; }; shift; done`,
    `printf '%s' "$prompt" > '${prompts}'/$n.txt`,
    progress
      ? `j=$(printf '%s' "$prompt" | sed -n 's/^GRIND_JOURNAL: //p' | head -1); bash '${GRIND}' append --journal "$j" "{\\"kind\\":\\"progress\\",\\"key\\":\\"k$n\\"}"`
      : ':',
    'exit 0',
  ].join('\n'))
  const promptFile = join(root, 'PROMPT.md')
  writeFileSync(promptFile, 'do one unit of work\n')
  const check = script(root, 'check.sh', 'exit 1')
  const env = grindEnv({
    TMPDIR: tmpd,
    HOME: root,
    WORKFLOWS_USER_SETTINGS: join(root, 'no-settings.json'),
    WORK_FARM: farm,
    FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
    GRIND_NO_REVIEW: '',
  })
  return { root, proj, tmpd, rows, prompts, farmExit, runner, promptFile, check, env, journal: join(root, 'run.jsonl') }
}
type F = ReturnType<typeof fixture>

function run(f: F, extra: string[] = [], check = f.check) {
  return spawnSync('bash', [GRIND, 'run', '--journal', f.journal, '--check', check, '--runner', f.runner,
    '--prompt-file', f.promptFile, '--sleep', '0', '--notify', 'none', ...extra],
  { encoding: 'utf8', cwd: f.proj, timeout: 90_000, env: f.env })
}

function records(journal: string): any[] {
  if (!existsSync(journal)) return []
  return readFileSync(journal, 'utf8').split('\n').filter(l => l.trim()).flatMap(l => {
    try { return [JSON.parse(l)] } catch { return [] }
  })
}
const reviews = (f: F, phase?: string) => records(f.journal).filter(r => r.kind === 'review' && (!phase || r.phase === phase))
const farmRows = (f: F) => readdirSync(f.rows).sort((a, b) => parseInt(a) - parseInt(b))
  .map(n => JSON.parse(readFileSync(join(f.rows, n), 'utf8')))
const prompt = (f: F, n: number) => readFileSync(join(f.prompts, `${n}.txt`), 'utf8')
const reviewLine = (p: string) => p.split('\n').filter(l => l.startsWith('GRIND_REVIEW:'))

describe('grind.sh launch review', () => {
  test('runs once before iteration 1, as one read-only review row; its record lands before the first iter', () => {
    const f = fixture()
    const r = run(f, ['--max-iters', '2', '--stall-after', '0', '--review-every', '0'])
    expect(r.status).toBe(4)
    const recs = records(f.journal)
    const launch = reviews(f, 'launch')
    expect(launch).toHaveLength(1)
    expect(launch[0]).toMatchObject({ i: 0, rc: 0 })
    expect(launch[0].hash).toMatch(/^[0-9a-f]{64}$/)
    expect(launch[0].findings.startsWith(join(f.tmpd, 'plan-review') + '/')).toBe(true)
    expect(existsSync(launch[0].findings)).toBe(true)
    expect(recs.findIndex(x => x.kind === 'review')).toBeLessThan(recs.findIndex(x => x.kind === 'iter'))
    expect(recs.filter(x => x.kind === 'iter')).toHaveLength(2)

    const rows = farmRows(f)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveLength(1)
    const row = rows[0][0]
    expect(row).toMatchObject({ kind: 'review', provider: 'gemini', workflow: 'none', expect: launch[0].findings })
    expect(row.prompt).toContain(f.promptFile)
    expect(row.prompt).toContain(f.check)
    expect(row.prompt).toMatch(/do NOT run the\s+check/)
  })

  test('a resume with unchanged inputs skips it; an edited prompt file runs it again', () => {
    const f = fixture()
    expect(run(f, ['--max-iters', '1', '--stall-after', '0', '--review-every', '0']).status).toBe(4)
    expect(reviews(f, 'launch')).toHaveLength(1)

    expect(run(f, ['--max-iters', '1', '--stall-after', '0', '--review-every', '0']).status).toBe(4)
    expect(reviews(f, 'launch')).toHaveLength(1)
    expect(farmRows(f)).toHaveLength(1)

    writeFileSync(f.promptFile, 'do one unit of work, and declare what you excluded\n')
    expect(run(f, ['--max-iters', '1', '--stall-after', '0', '--review-every', '0']).status).toBe(4)
    const launch = reviews(f, 'launch')
    expect(launch).toHaveLength(2)
    expect(launch[1].hash).not.toBe(launch[0].hash)
    expect(launch[1].i).toBe(2)
  })

  test('--no-review skips it', () => {
    const f = fixture()
    expect(run(f, ['--no-review', '--max-iters', '2', '--stall-after', '0', '--review-every', '0']).status).toBe(4)
    expect(reviews(f)).toHaveLength(0)
    expect(farmRows(f)).toHaveLength(0)
  })

  test('no reviewProvider: no review record, no farm call, and the loop still runs', () => {
    const f = fixture({ provider: null })
    const r = run(f, ['--max-iters', '4', '--stall-after', '0', '--review-every', '2'])
    expect(r.status).toBe(4)
    expect(reviews(f)).toHaveLength(0)
    expect(farmRows(f)).toHaveLength(0)
    expect(records(f.journal).filter(x => x.kind === 'iter')).toHaveLength(4)
  })
})

describe('grind.sh periodic and stall reviews', () => {
  test('--review-every 2 fires after iterations 2 and 4, not 1 or 3', () => {
    const f = fixture()
    expect(run(f, ['--no-review', '--max-iters', '5', '--stall-after', '0', '--review-every', '2']).status).toBe(4)
    const per = reviews(f, 'periodic')
    expect(per.map(r => r.i)).toEqual([2, 4])
    // Each lands after iteration i ended and before iteration i+1 began.
    const seq = records(f.journal).map(r => r.kind === 'review' ? `review${r.i}` : `${r.kind}${r.i ?? ''}`)
    expect(seq.indexOf('review2')).toBe(seq.indexOf('iter_end2') + 1)
    expect(seq.indexOf('iter3')).toBe(seq.indexOf('review2') + 1)
    expect(seq.indexOf('review4')).toBe(seq.indexOf('iter_end4') + 1)
    expect(farmRows(f).map(rows => rows[0].prompt).every((p: string) => p.includes(f.journal))).toBe(true)
  })

  test('--review-every 0 never fires a periodic review', () => {
    const f = fixture()
    expect(run(f, ['--no-review', '--max-iters', '5', '--stall-after', '0', '--review-every', '0']).status).toBe(4)
    expect(reviews(f, 'periodic')).toHaveLength(0)
  })

  test('none on done: a review due after the iteration that turned the check green is not spent', () => {
    const f = fixture()
    const counter = join(f.root, 'count')
    writeFileSync(counter, '0')
    const check = script(f.root, 'check2.sh', `c=$(cat ${counter}); c=$((c+1)); echo $c > ${counter}; [ "$c" -gt 2 ]`)
    expect(run(f, ['--no-review', '--max-iters', '10', '--stall-after', '0', '--review-every', '2'], check).status).toBe(0)
    expect(reviews(f)).toHaveLength(0)
  })

  test('a stall exit fires exactly one stall review, before the stalled record and exit 3', () => {
    const f = fixture()
    const r = run(f, ['--no-review', '--max-iters', '10', '--stall-after', '2'])
    expect(r.status).toBe(3)
    expect(reviews(f)).toHaveLength(1)
    const stall = reviews(f, 'stall')
    expect(stall).toHaveLength(1)
    expect(stall[0].i).toBe(2)
    const recs = records(f.journal)
    expect(recs.at(-1)?.kind).toBe('stalled')
    expect(recs.at(-2)).toMatchObject({ kind: 'review', phase: 'stall' })
    const p = farmRows(f)[0][0].prompt
    expect(p).toMatch(/stall/)
    expect(p).toMatch(/verbatim/)
  })

  test('a failing review is recorded with its rc, warned, and the loop continues', () => {
    const f = fixture()
    writeFileSync(f.farmExit, '1')
    const r = run(f, ['--max-iters', '3', '--stall-after', '0', '--review-every', '1'])
    expect(r.status).toBe(4)
    expect(records(f.journal).filter(x => x.kind === 'iter')).toHaveLength(3)
    const all = reviews(f)
    expect(all.map(x => x.phase)).toEqual(['launch', 'periodic', 'periodic'])
    for (const x of all) expect({ rc: x.rc, findings: x.findings }).toEqual({ rc: 1, findings: '' })
    expect(r.stderr).toMatch(/launch review exited 1/)
    for (const n of [1, 2, 3]) expect(reviewLine(prompt(f, n))).toEqual([])
  })

  test('review records change neither the stall count nor the next iteration number', () => {
    // Loop side: a review after every iteration, and the run still stalls after exactly 3.
    const f = fixture()
    expect(run(f, ['--max-iters', '10', '--stall-after', '3', '--review-every', '1']).status).toBe(3)
    const recs = records(f.journal)
    expect(recs.filter(x => x.kind === 'iter').map(x => x.i)).toEqual([1, 2, 3])
    expect(reviews(f).map(x => `${x.phase}${x.i}`)).toEqual(['launch0', 'periodic1', 'periodic2', 'stall3'])

    // Reader side: status over the same journal with every review line removed reads the same.
    const stripped = join(f.root, 'stripped.jsonl')
    writeFileSync(stripped, readFileSync(f.journal, 'utf8').split('\n')
      .filter(l => !l.includes('"kind":"review"')).join('\n'))
    const status = (j: string) => spawnSync('bash', [GRIND, 'status', '--journal', j], { encoding: 'utf8', env: f.env })
      .stdout.split('\n').filter(l => /^(iterations|since progress|floors):/.test(l))
    expect(status(f.journal)).toEqual(status(stripped))
    expect(status(f.journal)).toContain('iterations:     3')
    expect(status(f.journal)).toContain('since progress: 3')
  })

  test('a review after progress leaves the stall counter where progress put it', () => {
    const f = fixture({ progress: true })
    expect(run(f, ['--max-iters', '4', '--stall-after', '2', '--review-every', '1']).status).toBe(4)
    expect(records(f.journal).filter(x => x.kind === 'iter').map(x => x.i)).toEqual([1, 2, 3, 4])
    expect(reviews(f, 'stall')).toHaveLength(0)
  })
})

describe('grind.sh prompt and event stream', () => {
  test('each iteration prompt names the newest findings file as GRIND_REVIEW', () => {
    const f = fixture()
    expect(run(f, ['--max-iters', '3', '--stall-after', '0', '--review-every', '2']).status).toBe(4)
    const [launch, periodic] = [reviews(f, 'launch')[0], reviews(f, 'periodic')[0]]
    const line = (path: string, phase: string, i: number) =>
      `GRIND_REVIEW: ${path} (${phase} review after iteration ${i}). Read it before choosing what to try; it is advisory and the check is the only judge.`
    expect(reviewLine(prompt(f, 1))).toEqual([line(launch.findings, 'launch', 0)])
    expect(reviewLine(prompt(f, 2))).toEqual([line(launch.findings, 'launch', 0)])
    expect(reviewLine(prompt(f, 3))).toEqual([line(periodic.findings, 'periodic', 2)])
  })

  test('no review, no GRIND_REVIEW line', () => {
    const f = fixture({ provider: null })
    expect(run(f, ['--max-iters', '1', '--stall-after', '0']).status).toBe(4)
    expect(reviewLine(prompt(f, 1))).toEqual([])
  })

  test('every review emits a REVIEW event for the watcher', () => {
    const f = fixture()
    expect(run(f, ['--max-iters', '2', '--stall-after', '0', '--review-every', '2']).status).toBe(4)
    const dir = join(f.tmpd, 'farm-events')
    const lines = readdirSync(dir).filter(n => n.endsWith('.ndjson'))
      .flatMap(n => readFileSync(join(dir, n), 'utf8').split('\n')).filter(l => l.includes(' REVIEW '))
    const launch = reviews(f, 'launch')[0]
    expect(lines).toEqual([`grind: REVIEW phase=launch i=0 rc=0 findings=${launch.findings} `])
  })
})

describe('plan-review.sh --grind', () => {
  function review(f: F, args: string[]) {
    return spawnSync('bash', [PLAN_REVIEW, '--grind', ...args], { encoding: 'utf8', cwd: f.proj, env: f.env })
  }

  test('launch and convergence rows: checklist, findings path keyed by journal, phase and iteration', () => {
    const f = fixture()
    writeFileSync(f.journal, '{"kind":"iter","i":1}\n')
    const gate = script(f.root, 'gate.sh', 'exit 0')
    const a = review(f, ['--prompt-file', f.promptFile, '--check', `bash ${f.check} --strict`, '--gate', gate,
      '--journal', f.journal, '--phase', 'launch'])
    expect({ code: a.status, err: a.status === 0 ? '' : a.stderr }).toEqual({ code: 0, err: '' })
    const b = review(f, ['--prompt-file', f.promptFile, '--check', f.check, '--journal', f.journal,
      '--phase', 'periodic', '--iter', '7'])
    expect(b.status).toBe(0)
    const [[la], [cv]] = farmRows(f)
    expect(Object.keys(la).sort()).toEqual(['expect', 'kind', 'label', 'prompt', 'provider', 'workflow'])
    expect(la).toMatchObject({ kind: 'review', provider: 'gemini', workflow: 'none' })
    expect(la.expect).toMatch(new RegExp(`^${f.tmpd}/plan-review/grind-\\d+-launch-0\\.md$`))
    expect(cv.expect).toMatch(new RegExp(`^${f.tmpd}/plan-review/grind-\\d+-periodic-7\\.md$`))
    const key = (p: string) => p.split('/').at(-1)!.split('-')[1]
    expect(key(la.expect)).toBe(key(cv.expect))
    // The check's script file is named so the reviewer reads its source.
    expect(la.prompt).toContain(`  ${f.check}\n`)
    expect(la.prompt).toContain(`  ${gate}\n`)
    for (const needle of ['vacuous', 'never verifies', 'fence', 'forbidden', 'Stop rules', 'disclosure', 'No findings.'])
      expect({ needle, found: la.prompt.includes(needle) }).toEqual({ needle, found: true })
    for (const needle of ['under new keys or subjects', 'weak evidence', 'ranks above', 'oscillating', 'Gate waits',
      'unreachable', 'Quote journal lines verbatim', 'No findings.'])
      expect({ needle, found: cv.prompt.includes(needle) }).toEqual({ needle, found: true })
    expect(a.stdout.trim().split('\n').at(-1)).toBe(`plan-review: findings ${la.expect}`)
  })

  test('called wrong: exit 2, no farm call', () => {
    const f = fixture()
    for (const args of [
      ['--prompt-file', f.promptFile, '--check', 'x', '--journal', f.journal, '--phase', 'sometime'],
      ['--prompt-file', f.promptFile, '--journal', f.journal, '--phase', 'launch'],
      ['--prompt-file', f.promptFile, '--check', 'x', '--journal', f.journal, '--phase', 'launch', 'plan.md'],
    ]) expect(review(f, args).status).toBe(2)
    expect(farmRows(f)).toHaveLength(0)
  })
})
