// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the plan block is an INPUT to work-dispatch.sh.
/**
 * A work round in a SHARED dirty tree is judged on its own edits, not on other sessions'.
 *
 * Over the real path (work-dispatch.sh -> work-loop.sh -> work-round.sh -> farm.sh -> work-checks.sh ->
 * lens -> assemble), with only the model stubbed (tests/helpers/stub-model-cli.mjs). The fixture repo:
 *   a.txt   the one task's file; a.test.js is red until it reads `new`
 *   b.txt   dirty BEFORE dispatch (another session's WIP); b.test.js compares it to HEAD
 *   c.txt   written into the project by "another session" while the round runs
 * Without isolation the tests leg fails on b.txt and the scope leg on c.txt, so the round FAILs to the
 * plan. With it, the round runs in a run-level worktree, passes, and lands a.txt alone in the project.
 * Run: bun test tests/work-dispatch-isolation.test.ts
 */
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'
import { isolatedEnv } from './helpers/hermetic-env.ts'

const RUN_TIMEOUT = 120_000
setDefaultTimeout(150_000)

const ROOT = join(import.meta.dir, '..')
const WORK = join(ROOT, 'skills', 'work', 'scripts')
const DEV = join(ROOT, 'skills', 'dev')
const STUB = join(import.meta.dir, 'helpers', 'stub-model-cli.mjs')
const mkTmp = useTmp()

let judge: ReturnType<typeof Bun.serve>

const sh = async (cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env as Record<string, string>, stdout: 'pipe', stderr: 'pipe', timeout: RUN_TIMEOUT })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out + err }
}

const OTHER_WIP = 'another session is editing this\n'
const OTHER_NEW_LINE = 'written by another session mid-round'
const OTHER_NEW = `${OTHER_NEW_LINE}\n`

type Run = { dir: string; runDir: string; dispatch: { code: number | null; out: string } }
/** A dispatch of the fixture. `want` is what a.test.js needs a.txt to read; `farmHook` and `roundHook` are bash
 *  run before each farm.sh / work-round.sh call ($DIR the project, $RUN the run dir, $N the call count). */
type Scenario = { want: string; edits?: Record<string, string>; appends?: Record<string, string>; rounds: number; farmHook?: string; roundHook?: string }
const SCENARIOS: Record<string, Scenario> = {
  // b.txt dirty before dispatch, c.txt written by a neighbour as the agents start
  'neighbour': { want: 'new\n', edits: { 'a.txt': 'new\n' }, rounds: 1,
    farmHook: `[ -e "$DIR/c.txt" ] || printf '%s\\n' '${'written by another session mid-round'}' > "$DIR/c.txt"` },
  // one line appended per implementer call, two needed: round 1 FAILs, round 2 continues in the tree. Between
  // rounds d.txt lands in the tree; the scope leg exempts it only against the TREE's round baseline.
  'two-round': { want: 'old\nx\nx\n', appends: { 'a.txt': 'x' }, rounds: 2,
    roundHook: `[ "$N" = 2 ] && printf 'between rounds\\n' > "$RUN/tree/d.txt"` },
  // the project's a.txt changes after the round's agents and before landing: git apply cannot land it
  'land-conflict': { want: 'new\n', edits: { 'a.txt': 'new\n' }, rounds: 1,
    farmHook: `[ "$N" = 2 ] && printf 'conflict\\n' > "$DIR/a.txt"` },
}
const runs: Record<string, Run> = {}

/** A wrapper that counts its calls in BIN/<name>.n and runs `hook` before exec'ing the real script. */
function hooked(bin: string, name: string, real: string, vars: string, hook = ''): string {
  const w = join(bin, `${name}.sh`)
  writeFileSync(w, `#!/usr/bin/env bash
${vars}
N=$(( $(cat ${JSON.stringify(join(bin, name + '.n'))} 2>/dev/null || echo 0) + 1 )); echo "$N" > ${JSON.stringify(join(bin, name + '.n'))}
${hook || ':'}
exec bash ${JSON.stringify(real)} "$@"
`, { mode: 0o755 })
  return w
}

async function launch(name: string, s: Scenario): Promise<Run> {
  const t0 = Date.now()
  const root = mkTmp(`work-isolation-${name}-`)
  const dir = join(root, 'project'), state = join(root, 'state'), tmp = join(root, 'tmp'), bin = join(root, 'bin')
  for (const d of [dir, state, tmp, bin]) mkdirSync(d, { recursive: true })
  for (const w of ['claude-code', 'codex-code', 'gemini-code']) symlinkSync(STUB, join(bin, w))

  writeFileSync(join(dir, 'a.txt'), 'old\n')
  writeFileSync(join(dir, 'b.txt'), 'base\n')
  writeFileSync(join(dir, 'a.test.js'), `import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
test('a.txt reads as wanted', () => { expect(readFileSync('a.txt', 'utf8')).toBe(${JSON.stringify(s.want)}) })
`)
  writeFileSync(join(dir, 'b.test.js'), `import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
test('b.txt is as committed', () => {
  expect(readFileSync('b.txt', 'utf8')).toBe(execFileSync('git', ['show', 'HEAD:b.txt'], { encoding: 'utf8' }))
})
`)
  writeFileSync(join(dir, 'package.json'), '{ "name": "isolation-fixture", "type": "module", "private": true }\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.work/\n.claude/\n.planning/\n')
  const runId = `iso-${name}`
  const p = join(dir, 'plan.md')
  const args = {
    projectDir: dir,
    goal: 'a.txt reads `new`, and `bun test` passes.',
    maxRounds: s.rounds,
    tasks: [{
      id: 'T1', name: 'update a.txt',
      work: 'Make a.txt read as a.test.js wants. a.test.js already exists and is red; do not change it.',
      writablePaths: ['a.txt'],
      acceptance: 'a.txt reads as a.test.js asserts.',
      redCommand: 'bun test a.test.js',
      refs: [join(DEV, 'references', 'tdd.md')],
    }],
    mechanicalChecks: [{ name: 'dev', cmd: `bash ${DEV}/scripts/check.sh --project-dir ${dir} --plan ${p} --no-lint-cmd --no-build-cmd --test-cmd "bun test"` }],
    lens: { agentType: 'Explore', refs: [join(DEV, 'references', 'lens-security.md')], prompt: 'Judge the change against the plan. Severity MAJOR at minimum.' },
    authorityExtra: 'fixture: the red test already exists; the task is the edit only.',
    verifierAgentType: 'Explore',
  }
  writeFileSync(p, `---\nworkflow: dev\n---\n\n# isolation\n\n<!-- work:dispatch\n${JSON.stringify({ runId, goalTurns: 1, args }, null, 1)}\n-->\n`)
  const g = await sh(['bash', '-c', 'git init -q && git add -A && git -c user.name=t -c user.email=t@localhost commit -qm fixture'], { cwd: dir })
  if (g.code !== 0) throw new Error(g.out)
  // Another session's WIP, already in the tree when the run is dispatched.
  writeFileSync(join(dir, 'b.txt'), OTHER_WIP)

  const vars = `DIR=${JSON.stringify(dir)}; RUN=$(dirname "$2")`
  const farm = hooked(bin, 'farm', join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh'), `DIR=${JSON.stringify(dir)}`, s.farmHook)
  const round = hooked(bin, 'round', join(WORK, 'work-round.sh'), vars, s.roundHook)

  const sid = `iso-${name}-${process.pid}`
  const env = isolatedEnv(tmp, {
    PATH: `${bin}:${process.env.PATH}`,
    CLAUDE_CODE_SESSION_ID: sid, CLAUDE_PROJECT_DIR: dir, WORKFLOW_CHECKS_PATH: ROOT,
    XDG_STATE_HOME: join(root, 'xdg-state'), XDG_CACHE_HOME: join(root, 'xdg-cache'),
    WORK_NO_SCOPE: '1', WORK_LOOP_POLL: '1', WORK_FARM: farm, WORK_ROUND: round,
    WORK_HOLD_DECISIONS_URL: `http://127.0.0.1:${judge.port}/`, WORK_HOLD_JUDGE_TOKEN: 'stub',
    STUB_EDITS: JSON.stringify(s.edits ?? {}), STUB_APPEND: JSON.stringify(s.appends ?? {}), STUB_FAULT: '',
  })
  const dispatch = await sh(['bash', join(WORK, 'work-dispatch.sh'), '--run-dir', state, '--no-cron', '--loops', String(s.rounds), p], { cwd: dir, env })
  const runDir = join(state, runId)
  const events = join(tmp, 'farm-events', sid)
  const loopDone = () => existsSync(events) && readdirSync(events)
    .some(f => readFileSync(join(events, f), 'utf8').includes('farm: DONE work-loop'))
  while (dispatch.code === 0 && Date.now() - t0 < RUN_TIMEOUT && !(existsSync(join(runDir, 'loop.exit')) && loopDone()))
    await Bun.sleep(250)
  return { dir, runDir, dispatch }
}

beforeAll(async () => {
  judge = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { questions?: Record<string, unknown> }
      const answers = Object.fromEntries(Object.keys(body.questions ?? {}).map(q => [q, { probabilities: { VIOLATED: 0.05 } }]))
      return Response.json({ answers, usage: { input_tokens: 10, output_tokens: 1 } })
    },
  })
  const done = await Promise.all(Object.entries(SCENARIOS).map(async ([n, s]) => [n, await launch(n, s)] as const))
  for (const [n, r] of done) runs[n] = r
}, 150_000)
afterAll(() => judge?.stop(true))

describe('a round dispatched into a tree other sessions are editing', () => {
  test('passes on its own edit: neither the pre-dirty b.txt nor the mid-round c.txt fails a leg', () => {
    expect({ dispatch: runs.neighbour!.dispatch.code, out: runs.neighbour!.dispatch.code === 0 ? '' : runs.neighbour!.dispatch.out }).toEqual({ dispatch: 0, out: '' })
    const result = JSON.parse(readFileSync(join(runs.neighbour!.runDir, 'result.json'), 'utf8'))
    const failed = (result.mechanicalThatFailed ?? []).map((m: { output?: string }) => m.output ?? m)
    expect({ verdict: result.verdict, failed }).toEqual({ verdict: 'PASS', failed: [] })
    expect(readFileSync(join(runs.neighbour!.runDir, 'loop.exit'), 'utf8').trim()).toBe('0')
  })

  test('lands the task\'s edit in the project and leaves the other sessions\' files as they left them', () => {
    expect(readFileSync(join(runs.neighbour!.dir, 'a.txt'), 'utf8')).toBe('new\n')
    expect(readFileSync(join(runs.neighbour!.dir, 'b.txt'), 'utf8')).toBe(OTHER_WIP)
    expect(readFileSync(join(runs.neighbour!.dir, 'c.txt'), 'utf8')).toBe(OTHER_NEW)
  })

  test('the run-level tree is removed once its diff has landed', async () => {
    expect(existsSync(join(runs.neighbour!.runDir, 'tree'))).toBe(false)
    const wt = await sh(['git', 'worktree', 'list', '--porcelain'], { cwd: runs.neighbour!.dir })
    expect(wt.out.match(/^worktree /gm)).toHaveLength(1)
  })
})

describe('a run whose first round FAILs continues in the same tree', () => {
  const r = () => runs['two-round']!
  const json = (f: string) => JSON.parse(readFileSync(join(r().runDir, f), 'utf8'))

  test('round 1 FAILs on T1, round 2 PASSes, and the loop ends 0', () => {
    expect(r().dispatch.code).toBe(0)
    expect(json('result-round1.json').verdict).toBe('FAIL')
    expect(json('result.json').verdict).toBe('PASS')
    expect(readFileSync(join(r().runDir, 'loop.exit'), 'utf8').trim()).toBe('0')
  })

  test('round 2 built on round 1\'s edit in the tree, and the two together landed', () => {
    expect(readFileSync(join(r().dir, 'a.txt'), 'utf8')).toBe('old\nx\nx\n')
    expect(readFileSync(join(r().dir, 'b.txt'), 'utf8')).toBe(OTHER_WIP)
    expect(existsSync(join(r().runDir, 'tree'))).toBe(false)
  })

  test('round 2\'s round baseline is the tree\'s, not the projectDir snapshot work-redispatch.sh stamped', () => {
    // args.json keeps redispatch's stamp, a snapshot of projectDir; the round must not judge against it.
    const stamped = json('args.json').roundBaseline
    expect(stamped).toMatch(/^[0-9a-f]{40,64}$/)
    // d.txt was written into the tree between rounds. Against the tree's round baseline it is a between-round
    // edit and exempt; against projectDir's it is a stray path and the scope leg fails.
    const out = json('result.json').mechanical.map((m: { output: string }) => m.output).join('\n')
    expect(out).toContain('scope-check: exempt 1 path(s) edited between rounds')
    expect(out).toMatch(/exempt[^\n]*\n\s+d\.txt/)
    expect(out).not.toContain('under no task\'s writablePaths')
  })
})

describe('a passing round whose diff no longer applies to projectDir', () => {
  const r = () => runs['land-conflict']!

  test('the result is FAIL with a plan-routed isolation finding', () => {
    expect(r().dispatch.code).toBe(0)
    const result = JSON.parse(readFileSync(join(r().runDir, 'result.json'), 'utf8'))
    expect({ verdict: result.verdict, overallPass: result.overallPass }).toEqual({ verdict: 'FAIL', overallPass: false })
    expect(result.planFindings).toContainEqual(expect.objectContaining({ ownerTask: 'plan', failure: 'isolation:land' }))
    expect(readFileSync(join(r().runDir, 'loop.exit'), 'utf8').trim()).not.toBe('0')
  })

  test('the tree is kept with the round\'s edit, and projectDir is left as the other session left it', () => {
    expect(readFileSync(join(r().runDir, 'tree', 'a.txt'), 'utf8')).toBe('new\n')
    expect(readFileSync(join(r().dir, 'a.txt'), 'utf8')).toBe('conflict\n')
    expect(readFileSync(join(r().dir, 'b.txt'), 'utf8')).toBe(OTHER_WIP)
  })

  test('work-result.sh re-read of the amended result is trusted, not refused', async () => {
    const res = await sh(['bash', join(WORK, 'work-result.sh'), join(r().runDir, 'result.json')])
    expect(res.out).not.toContain('REFUSED')
    expect(res.code).toBe(1)
  })
})

describe('run-tree.py prepare leaves a round in projectDir when nothing calls for isolation', () => {
  /** A repo at ROOT/<at> with T1 writing a.txt; `env` overrides the prepare call's environment. */
  const prepare = async (dirtyB: boolean, extra: object, opts: { at?: string; dirtyA?: boolean; shared?: (dir: string) => string | undefined } = {}) => {
    const root = mkTmp('work-isolation-unit-')
    const dir = join(root, opts.at ?? 'project'), run = join(root, 'run')
    mkdirSync(dir, { recursive: true }); mkdirSync(run)
    writeFileSync(join(dir, 'a.txt'), 'old\n'); writeFileSync(join(dir, 'b.txt'), 'base\n')
    const g = await sh(['bash', '-c', 'git init -q && git add -A && git -c user.name=t -c user.email=t@localhost commit -qm f'], { cwd: dir })
    if (g.code !== 0) throw new Error(g.out)
    if (opts.dirtyA ?? true) writeFileSync(join(dir, 'a.txt'), 'mid-edit by this run\n')
    if (dirtyB) writeFileSync(join(dir, 'b.txt'), OTHER_WIP)
    const args = join(root, 'args.json')
    writeFileSync(args, JSON.stringify({ projectDir: dir, tasks: [{ id: 'T1', writablePaths: ['a.txt'] }], ...extra }))
    // HOME is the temp root, so the default list (~/dotfiles) names ROOT/dotfiles; absent `shared` is an empty list.
    const env: Record<string, string | undefined> = { ...process.env, HOME: root, WORK_SHARED_TREES: opts.shared ? opts.shared(dir) : '' }
    if (env.WORK_SHARED_TREES === undefined) delete env.WORK_SHARED_TREES
    const r = await sh(['python3', join(WORK, 'run-tree.py'), 'prepare', args, run], { env })
    const staged = r.out.split('\n')[0]!.split('\t')[1]
    if (staged && existsSync(staged)) rmSync(staged)
    return { code: r.code, isolated: existsSync(join(run, 'tree')), dir, root }
  }

  test('a tree whose only change is under a task\'s writablePaths is not isolated', async () => {
    expect(await prepare(false, {})).toMatchObject({ code: 0, isolated: false })
  })

  test('isolate: false keeps a dirty shared tree in place', async () => {
    expect(await prepare(true, { isolate: false })).toMatchObject({ code: 0, isolated: false })
  })

  test('a change no task covers isolates, and the task\'s own change is copied into the tree', async () => {
    const r = await prepare(true, {})
    expect(r).toMatchObject({ code: 0, isolated: true })
    expect(readFileSync(join(r.root, 'run', 'tree', 'a.txt'), 'utf8')).toBe('mid-edit by this run\n')
    expect(readFileSync(join(r.root, 'run', 'tree', 'b.txt'), 'utf8')).toBe('base\n')
  })

  test('WORK_SHARED_TREES unset: a clean repo at ~/dotfiles is isolated', async () => {
    expect(await prepare(false, {}, { at: 'dotfiles', dirtyA: false, shared: () => undefined }))
      .toMatchObject({ code: 0, isolated: true })
  })

  test('WORK_SHARED_TREES unset: a clean repo anywhere else is not', async () => {
    expect(await prepare(false, {}, { at: 'elsewhere', dirtyA: false, shared: () => undefined }))
      .toMatchObject({ code: 0, isolated: false })
  })

  test('a clean repo named in WORK_SHARED_TREES is isolated, and setting it replaces the ~/dotfiles default', async () => {
    expect(await prepare(false, {}, { at: 'shared', dirtyA: false, shared: dir => `/nonexistent:${dir}` }))
      .toMatchObject({ code: 0, isolated: true })
    expect(await prepare(false, {}, { at: 'dotfiles', dirtyA: false, shared: () => '/nonexistent' }))
      .toMatchObject({ code: 0, isolated: false })
  })
})
