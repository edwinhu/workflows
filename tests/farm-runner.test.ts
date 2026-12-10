import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(360000);

describe("runner", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

  // A stub wrapper on PATH: farm.sh shells `claude-code`, and this test is about path
  // resolution, not delegation. The stub writes the artifact the row expects, at a path
  // RELATIVE to the cwd farm.sh hands it -- which is the whole question.
  function runFarm(expectPath: string, opts: { writeRelative?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'farmtest-'))
    const agentCwd = join(root, 'agentcwd')
    const bin = join(root, 'bin')
    mkdirSync(agentCwd, { recursive: true }); mkdirSync(bin, { recursive: true })
    const stub = join(bin, 'claude-code')
    const w = opts.writeRelative
    writeFileSync(stub, `#!/usr/bin/env bash\n${w ? `printf 'x\\n' > "${join(agentCwd, w)}"` : ':'}\nprintf '{"type":"result","result":"done"}\\n'\n`)
    chmodSync(stub, 0o755)
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p', expect: expectPath }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', agentCwd], { timeout: 120_000,
      encoding: 'utf8',
      cwd: root,                                   // deliberately NOT agentCwd
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
             // the sandbox's own event stream: a live session's watcher mod would wake on these rows
             TMPDIR: root, CLAUDE_CODE_SESSION_ID: 'farm-runner-test' },
    })
    const parsed = JSON.parse(res.stdout || '[]')
    rmSync(root, { recursive: true, force: true })
    return parsed[0] ?? {}
  }

  test('a relative --expect resolves against --cwd, not the caller cwd', () => {
    const row = runFarm('out.md', { writeRelative: 'out.md' })
    expect(row.missing).toEqual([])
    expect(row.ok).toBe(true)
  }, 120_000)

  test('a relative --expect the agent never wrote is still reported missing', () => {
    const row = runFarm('out.md')
    expect(row.missing).toEqual(['out.md'])
    expect(row.ok).toBe(false)
  }, 120_000)

  // A row's `model` is advertised in farm-out/SKILL.md as a task-row field. The stub records the
  // argv farm.sh built instead of making a call, so the flag is checked without reaching a provider.
  function runRow(row: Record<string, unknown>) {
    const root = mkdtempSync(join(tmpdir(), 'farmtest-'))
    const agentCwd = join(root, 'agentcwd')
    const bin = join(root, 'bin')
    mkdirSync(agentCwd, { recursive: true }); mkdirSync(bin, { recursive: true })
    const argvFile = join(root, 'argv.txt')
    const stub = join(bin, 'claude-code')
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argvFile}"\nprintf '{"type":"result","result":"done"}\\n'\n`)
    chmodSync(stub, 0o755)
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([row]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', agentCwd], { timeout: 120_000,
      encoding: 'utf8',
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
             // the sandbox's own event stream: a live session's watcher mod would wake on these rows
             TMPDIR: root, CLAUDE_CODE_SESSION_ID: 'farm-runner-test' },
    })
    let argv: string[] = []
    try { argv = readFileSync(argvFile, 'utf8').split('\n').filter(Boolean) } catch { /* never invoked */ }
    rmSync(root, { recursive: true, force: true })
    return { argv, status: res.status, stderr: res.stderr }
  }

  test("a row's model reaches the wrapper as --model", () => {
    const { argv } = runRow({ label: 'r', workflow: 'none', prompt: 'p', model: 'gpt-5.6-luna' })
    expect(argv).toContain('--model')
    expect(argv[argv.indexOf('--model') + 1]).toBe('gpt-5.6-luna')
  }, 120_000)

  test('a row with no model passes no --model flag — the wrapper default stands', () => {
    const { argv } = runRow({ label: 'r', workflow: 'none', prompt: 'p' })
    expect(argv.length).toBeGreaterThan(0)
    expect(argv).not.toContain('--model')
  }, 120_000)

  test('a null model is coerced to empty and passes no --model flag', () => {
    const { argv } = runRow({ label: 'r', workflow: 'none', prompt: 'p', model: null })
    expect(argv.length).toBeGreaterThan(0)
    expect(argv).not.toContain('--model')
  }, 120_000)

  test('a model carrying a control character is refused before the wrapper is invoked', () => {
    const { argv, status, stderr } = runRow({ label: 'r', workflow: 'none', prompt: 'p', model: 'good\tbad' })
    expect(argv).toEqual([])
    expect(status).toBe(2)
    expect(stderr).toMatch(/model contains a control character/)
  }, 120_000)

  function runFanout(rows: Record<string, unknown>[], spend: number | null = 0, env: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'farmtest-'))
    try {
      const agentCwd = join(root, 'agentcwd')
      const bin = join(root, 'bin')
      const events = join(root, 'farm-events', 'estimate-test')
      mkdirSync(agentCwd); mkdirSync(bin); mkdirSync(events, { recursive: true })
      writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nprintf '{"type":"result","result":"done"}\\n'\n`)
      chmodSync(join(bin, 'claude-code'), 0o755)
      if (spend !== null) writeFileSync(join(events, 'spend.ndjson'), JSON.stringify({ tokensW: spend }) + '\n')
      const tasks = join(root, 'tasks.json')
      writeFileSync(tasks, JSON.stringify(rows))
      return spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', agentCwd], { timeout: 120_000,
        encoding: 'utf8', cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root,
          CLAUDE_CODE_SESSION_ID: 'estimate-test', FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
          FARM_TASK_BUDGET: '4000000', FARM_RUN_BUDGET: '20000000',
          FARM_TASK_ESTIMATE: '750000', FARM_BUDGET_OVERRIDE: '0', ...env },
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  const sevenRows = Array.from({ length: 7 }, (_, i) => ({ label: `row-${i}`, workflow: 'none', prompt: 'p' }))

  test('seven rows at zero spend use the median estimate, not full task budgets', () => {
    const res = runFanout(sevenRows)
    expect(res.status).toBe(0)
    expect(JSON.parse(res.stdout)).toHaveLength(7)
    expect(res.stderr).toContain('Run estimate: 5250000 tokensW for 7 task(s) (cap 20000000 per run)')
    expect(res.stderr).not.toMatch(/Session spend[^\n]*cap/)
    expect(res.stderr).not.toContain('Run cap:')
    expect(res.stderr).toContain('Session spend so far: 0 tokensW (informational; not enforced)')
    expect(res.stderr).not.toContain('Session spend so far: 00')
  }, 120_000)

  test('earlier session spend does not count against this run', () => {
    const res = runFanout(sevenRows, 15000000)
    expect(res.status).toBe(0)
    expect(res.stderr).toContain('Session spend so far: 15000000 tokensW')
    expect(res.stderr).not.toContain('budget exceeded')
  }, 120_000)

  test('a fan-out whose own estimate reaches the run cap is refused', () => {
    const res = runFanout(sevenRows, 0, { FARM_RUN_BUDGET: '5000000' })
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('Run budget exceeded up front: 5250000')
    expect(res.stdout).toBe('')
  }, 120_000)

  test('FARM_SESSION_BUDGET still sets the run cap when FARM_RUN_BUDGET is unset', () => {
    const res = runFanout(sevenRows, 0, { FARM_RUN_BUDGET: '', FARM_SESSION_BUDGET: '5000000' })
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('Run budget exceeded up front: 5250000')
  }, 120_000)

  test('the estimate is capped at each row budget', () => {
    const res = runFanout([{ label: 'small', workflow: 'none', prompt: 'p', budget: 100000 }])
    expect(res.status).toBe(0)
    expect(res.stderr).toContain('Run estimate: 100000 tokensW for 1 task(s)')
  }, 120_000)

  test('the estimate is capped at the default task budget and accepts an override', () => {
    const res = runFanout([{ label: 'small', workflow: 'none', prompt: 'p' }], 0, { FARM_TASK_ESTIMATE: '5000000' })
    expect(res.status).toBe(0)
    expect(res.stderr).toContain('Run estimate: 4000000 tokensW for 1 task(s)')
  }, 120_000)

  test('empty session event files display a single zero', () => {
    const res = runFanout([{ label: 'zero', workflow: 'none', prompt: 'p' }], null)
    expect(res.stderr).toContain('Session spend so far: 0 tokensW')
    expect(res.stderr).not.toContain('Session spend so far: 00')
  }, 120_000)
});

describe("argv and tokens", () => {
  const mkTmp = useTmp()

  // farm.sh drives a real bash subprocess and a stub that sleeps; the per-test default is too tight.

  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

  /**
   * A stub provider that records its argv size and stdin, sleeps (a real claude is silent for seconds
   * before its first stream line), then streams a turn with usage and six tool calls.
   */
  function rig(extraStub = '', tail = '') {
    const root = mkTmp('farm-argv-')
    const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
    const cwd = join(root, 'cwd'); mkdirSync(cwd, { recursive: true })
    const usage = '"usage":{"input_tokens":1000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":100}'
    const tool = '{"type":"tool_use","id":"t","name":"Bash","input":{}}'
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash
  n=0; for a in "$@"; do n=$((n + \${#a})); done; printf '%s' "$n" > "${root}/argv-bytes"
  cat > "${root}/stdin"
  ${extraStub}
  sleep 1
  printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-5-5","content":[${tool},${tool},${tool}],${usage}}}'
  printf '%s\\n' '{"type":"assistant","message":{"id":"m2","model":"claude-sonnet-5-5","content":[${tool},${tool},${tool}],${usage}}}'
  ${tail}
  printf '%s\\n' '{"type":"result","result":"done"}'
  `)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root, FARM_OUT_CHILD: '1',
                  FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'), CLAUDE_CODE_SESSION_ID: '' }
    const done = () => readdirSync(join(root, 'farm-events'))
      .flatMap(f => readFileSync(join(root, 'farm-events', f), 'utf8').split('\n')).filter(l => l.includes(' DONE '))
    return { root, cwd, env, done, read: (f: string) => readFileSync(join(root, f), 'utf8') }
  }

  // Observed 2026-10-02 (secreg): a 168 KB args payload inlined into `-p` died
  // "claude-code: Argument list too long", exit 126 — Linux caps ONE argv string at 128 KiB.
  test('a --workflow dispatch with a 300 KB args payload never puts it on argv', () => {
    const root = mkTmp('farm-argv-wf-')
    const out = join(root, 'result.json')
    const wf = join(root, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
    const args = join(root, 'args.json')
    writeFileSync(args, JSON.stringify({ projectDir: '/x', marker: 'ARGS-SENTINEL', pad: 'y'.repeat(300_000) }))
    // the stub delivers a workflow .output + task_notification so the run is judged on transport alone
    const wfOut = join(root, 'wf.output')
    const stubbed = rig(`printf '{"summary":"ok","result":{}}\\n' > "${wfOut}"
  r=\${0%/bin/claude-code}; cp -- "$(grep -o 'scriptPath [^ ]*' "$r/stdin" | head -1 | cut -d' ' -f2)" "$r/called.js"`,
      `printf '{"type":"system","subtype":"task_notification","task_id":"wargv1","status":"completed","output_file":"%s"}\\n' "${wfOut}"`)
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', args,
      '--out', out, '--cwd', stubbed.cwd], { encoding: 'utf8', env: stubbed.env, timeout: 120_000 })
    expect(res.stdout + res.stderr).not.toContain('Argument list too long')
    expect(res.status, res.stderr).toBe(0)
    expect(Number(stubbed.read('argv-bytes'))).toBeLessThan(4096)
    // The payload rides in the script the child is told to call, never in the prompt a model
    // would have to retype (tests/farm-workflow-args.test.ts proves the script delivers it intact).
    const stdin = stubbed.read('stdin')
    expect(stdin).not.toContain('ARGS-SENTINEL')
    const called = stubbed.read('called.js')
    expect(called).toContain('ARGS-SENTINEL')
    expect(called).toContain('y'.repeat(300_000))
  }, 120_000)

  // Observed 2026-10-02: a row with 6 tool calls reported W=0, and so had every real DONE event on disk.
  test('a row that streams usage reports non-zero W tokens', () => {
    const r = rig()
    const tasks = join(r.root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', r.cwd],
      { encoding: 'utf8', env: r.env, timeout: 120_000 })
    const row = JSON.parse(res.stdout)[0]
    expect(row.toolCalls).toBe(6)
    // per message: 1000 input + 5 * 100 output = 1500; two messages
    expect(row.tokensW).toBe(3000)
    expect(r.done().join('\n')).toMatch(/ok toolCalls=6 W=3000\b/)
  }, 120_000)

  test('a row whose turn budget is exceeded is stopped and reported, not run to the end', () => {
    const r = rig()
    const tasks = join(r.root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', r.cwd],
      { encoding: 'utf8', env: { ...r.env, FARM_MAX_TURNS: '1' }, timeout: 120_000 })
    const row = JSON.parse(res.stdout)[0]
    expect(row.budgetExceeded).toBe(true)
    expect(row.ok).toBe(false)
  }, 120_000)

  test('a runaway child past its turn cap is actually killed, not waited out', () => {
    const r = rig('', `printf '%s' $$ > "\${0%/bin/claude-code}/child-pid"\nexec sleep 45`)
    const tasks = join(r.root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p' }]))
    const t0 = Date.now()
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', r.cwd],
      { encoding: 'utf8', env: { ...r.env, FARM_MAX_TURNS: '1' }, timeout: 120_000 })
    expect(Date.now() - t0).toBeLessThan(30_000)
    expect(JSON.parse(res.stdout)[0].budgetExceeded).toBe(true)
    const pid = Number(r.read('child-pid'))
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    if (alive) process.kill(pid, 'SIGKILL')
    expect(alive).toBe(false)
  }, 120_000)
});

describe("tasks stdin", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const ROWS = JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p', expect: 'out.md' }])

  type Sandbox = { root: string, agentCwd: string, bin: string }

  // The stub wrapper writes the row's expect artifact into the agent cwd, so a row that ran is ok.
  function sandbox(): Sandbox {
    const root = mkdtempSync(join(tmpdir(), 'farmstdin-'))
    const agentCwd = join(root, 'agentcwd')
    const bin = join(root, 'bin')
    mkdirSync(agentCwd, { recursive: true }); mkdirSync(bin, { recursive: true })
    const stub = join(bin, 'claude-code')
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf 'x\\n' > "${join(agentCwd, 'out.md')}"\nprintf '{"type":"result","result":"done"}\\n'\n`)
    chmodSync(stub, 0o755)
    return { root, agentCwd, bin }
  }

  function farmEnv(s: Sandbox, extra: Record<string, string> = {}): Record<string, string> {
    return { ...process.env as Record<string, string>, PATH: `${s.bin}:${process.env.PATH}`,
      FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(s.root, 'farm-outcomes.jsonl'),
      TMPDIR: s.root, CLAUDE_CODE_SESSION_ID: 'farm-tasks-stdin-test',
      FARM_TASK_BUDGET: '4000000', FARM_RUN_BUDGET: '20000000',
      FARM_TASK_ESTIMATE: '750000', FARM_BUDGET_OVERRIDE: '0', ...extra }
  }

  function runFarm(s: Sandbox, args: string[], extraEnv: Record<string, string> = {}): SpawnSyncReturns<string> {
    return spawnSync('bash', [FARM, '--provider', 'claude', ...args, '--cwd', s.agentCwd], {
      timeout: 120_000, encoding: 'utf8', cwd: s.root, env: farmEnv(s, extraEnv),
    })
  }

  // Bun's spawnSync `input` hands the child a regular file, not a pipe ([ -f /dev/stdin ] is true),
  // so the rows go through a real shell pipe to exercise the non-regular path.
  function pipeFarm(s: Sandbox, rows: string, args: string[], extraEnv: Record<string, string> = {}): SpawnSyncReturns<string> {
    return spawnSync('bash', ['-c', 'printf "%s" "$ROWS" | bash "$FARM" --provider claude --tasks /dev/stdin "$@" --cwd "$CWD"', 'pipe', ...args], {
      timeout: 120_000, encoding: 'utf8', cwd: s.root,
      env: farmEnv(s, { FARM, ROWS: rows, CWD: s.agentCwd, ...extraEnv }),
    })
  }

  function parseRows(stdout: string | null): any[] {
    try {
      const v = JSON.parse(stdout || '[]')
      return Array.isArray(v) ? v : []
    } catch { return [] }
  }

  test('--tasks /dev/stdin reads piped rows and runs them', () => {
    const s = sandbox()
    try {
      const res = pipeFarm(s, ROWS, [])
      const rows = parseRows(res.stdout)
      const wrote = existsSync(join(s.agentCwd, 'out.md'))
      expect(res.status).toBe(0)
      expect(rows[0]?.ok).toBe(true)
      expect(rows[0]?.missing).toEqual([])
      expect(wrote).toBe(true)
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)

  test('--tasks <(process substitution) reads the rows from /dev/fd/N', () => {
    const s = sandbox()
    try {
      const res = spawnSync('bash', ['-c', 'bash "$FARM" --provider claude --tasks <(printf "%s" "$ROWS") --cwd "$CWD"'], {
        timeout: 120_000, encoding: 'utf8', cwd: s.root,
        env: farmEnv(s, { FARM, ROWS, CWD: s.agentCwd }),
      })
      const rows = parseRows(res.stdout)
      const wrote = existsSync(join(s.agentCwd, 'out.md'))
      expect(res.status).toBe(0)
      expect(rows[0]?.ok).toBe(true)
      expect(rows[0]?.missing).toEqual([])
      expect(wrote).toBe(true)
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)

  test('piped --tasks needs no writable TMPDIR to reach the run estimate', () => {
    const s = sandbox()
    const ro = join(s.root, 'ro-tmp')
    mkdirSync(ro)
    chmodSync(ro, 0o555)
    try {
      const res = pipeFarm(s, ROWS, [], { TMPDIR: ro })
      const out = `${res.stderr ?? ''}${res.stdout ?? ''}`
      expect(out).toMatch(/Run estimate: \d+ tokensW for 1 task\(s\)/)
      expect(out).not.toContain('no such file')
    } finally {
      chmodSync(ro, 0o755)
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)

  test('a nonexistent --tasks path is still refused as no such file', () => {
    const s = sandbox()
    try {
      const res = runFarm(s, ['--tasks', join(s.root, 'nope.json')])
      expect(res.status).not.toBe(0)
      expect(res.stderr ?? '').toContain('no such file')
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)

  test('piped non-array JSON is refused as not a JSON array', () => {
    const s = sandbox()
    try {
      const res = pipeFarm(s, '{"a":1}', [])
      expect(res.status).not.toBe(0)
      expect(res.stderr ?? '').toContain('must hold a JSON array')
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)

  test('--detach with piped --tasks is refused, naming the pipe', () => {
    const s = sandbox()
    try {
      const res = pipeFarm(s, ROWS, ['--detach'])
      expect(res.status).not.toBe(0)
      expect(res.stderr ?? '').toMatch(/--detach needs a task file, not a pipe/)
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 120_000)
});

describe("expect fresh", () => {
  const mkTmp = useTmp()

  const SCRIPTS = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts')
  const FARM = join(SCRIPTS, 'farm.sh')
  const TEAM = join(SCRIPTS, 'farm-team.sh')
  const SPAWN_MS = 120_000

  const SCHEMA = { type: 'object', required: ['n'], properties: { n: { type: 'number' } } }

  /** An expect file that existed before the row started: written an hour ago, as a previous row would have. */
  function stale(path: string, text = 'from the previous row\n') {
    writeFileSync(path, text)
    const past = Date.now() / 1000 - 3600
    utimesSync(path, past, past)
  }

  /** A stub claude-code: with STUB_SELF it writes STUB_SELF_TEXT there; it streams one result event carrying STUB_SO. */
  function rig() {
    const root = mkTmp('farm-expect-fresh-')
    const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
    const cwd = join(root, 'cwd'); mkdirSync(cwd, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash
  cat > /dev/null
  [ -n "\${STUB_SELF:-}" ] && printf '%s' "$STUB_SELF_TEXT" > "$STUB_SELF"
  printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-5-5","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}'
  jq -cn --argjson so "\${STUB_SO:-null}" '{type:"result",subtype:"success",result:"done",structured_output:$so}'
  `)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const outcomes = join(root, 'farm-outcomes.jsonl')
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root, FARM_OUT_CHILD: '1',
                  FARM_OUTCOMES: outcomes, CLAUDE_CODE_SESSION_ID: '' }
    const run = (rows: any[], extra: Record<string, string> = {}) => {
      const tasks = join(root, 'tasks.json')
      writeFileSync(tasks, JSON.stringify(rows.map(r => ({ workflow: 'none', ...r }))))
      const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd],
        { encoding: 'utf8', env: { ...env, ...extra }, timeout: SPAWN_MS })
      let out: any = null
      try { out = JSON.parse(res.stdout) } catch {}
      return { res, row: out?.[0] }
    }
    const team = (expects: string[], extra: Record<string, string> = {}) => {
      const pf = join(root, 'team-prompt.txt'); writeFileSync(pf, 'lead the team')
      return spawnSync('bash', [TEAM, '--provider', 'claude', '--prompt-file', pf, '--cwd', cwd,
                                ...expects.flatMap(e => ['--expect', e])],
        { encoding: 'utf8', env: { ...env, ...extra }, timeout: SPAWN_MS })
    }
    const verdicts = () => readFileSync(outcomes, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.type === 'verdict')
    return { root, cwd, run, team, verdicts }
  }

  test('an expect file that existed before the row and was left untouched fails the row, named as not written this run', () => {
    const r = rig()
    const out = join(r.cwd, 'report.md'); stale(out)
    const { res, row } = r.run([{ label: 'repair', prompt: 'repair it', expect: out }])
    expect(row?.ok, res.stderr).toBe(false)
    expect(row.missing).toEqual([`not written this run: ${out}`])
    expect(res.stderr).toContain(`not written this run: ${out}`)
    const v = r.verdicts()
    expect(v).toHaveLength(1)
    expect(v[0].verdict).toBe('wrong')
    expect(v[0].why).toContain(`not written this run: ${out}`)
  }, 240_000)

  test('a relative expect path that existed before the row is resolved against --cwd and fails the same way', () => {
    const r = rig()
    mkdirSync(join(r.cwd, 'scratch'), { recursive: true })
    stale(join(r.cwd, 'scratch', 'report.md'))
    const { res, row } = r.run([{ label: 'repair', prompt: 'repair it', expect: 'scratch/report.md' }])
    expect(row?.ok, res.stderr).toBe(false)
    expect(row.missing).toEqual(['not written this run: scratch/report.md'])
  }, 240_000)

  test('the same pre-existing file rewritten by the child counts as delivered', () => {
    const r = rig()
    const out = join(r.cwd, 'report.md'); stale(out)
    const { res, row } = r.run([{ label: 'repair', prompt: 'repair it', expect: out }],
      { STUB_SELF: out, STUB_SELF_TEXT: 'repaired\n' })
    expect(row?.ok, res.stderr).toBe(true)
    expect(row.missing).toEqual([])
    expect(readFileSync(out, 'utf8')).toBe('repaired\n')
  }, 240_000)

  test('a missing expect is still reported as the bare path', () => {
    const r = rig()
    const out = join(r.cwd, 'never.md')
    const { res, row } = r.run([{ label: 'repair', prompt: 'p', expect: out }])
    expect(row?.ok, res.stderr).toBe(false)
    expect(row.missing).toEqual([out])
  }, 240_000)

  test('a schema row whose value the runner writes counts as written this run', () => {
    const r = rig()
    const out = join(r.cwd, 'lens.json')
    const { res, row } = r.run([{ label: 'lens', prompt: 'review', schema: SCHEMA, expect: out }], { STUB_SO: '{"n":1}' })
    expect(row?.ok, res.stderr).toBe(true)
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ n: 1 })
  }, 240_000)

  test('a schema row over a stale expect file: the runner replaces it with this run\'s value and the row is ok', () => {
    const r = rig()
    const out = join(r.cwd, 'lens.json'); stale(out, '{"n":0}\n')
    const { res, row } = r.run([{ label: 'lens', prompt: 'review', schema: SCHEMA, expect: out }], { STUB_SO: '{"n":2}' })
    expect(row?.ok, res.stderr).toBe(true)
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ n: 2 })
  }, 240_000)

  test('a schema row over a stale expect file with no structured value fails as not written this run', () => {
    const r = rig()
    const out = join(r.cwd, 'lens.json'); stale(out, '{"n":0}\n')
    const { res, row } = r.run([{ label: 'lens', prompt: 'review', schema: SCHEMA, expect: out }])
    expect(row?.ok, res.stderr).toBe(false)
    expect(row.missing).toEqual([`not written this run: ${out}`])
    expect(readFileSync(out, 'utf8')).toBe('{"n":0}\n')
  }, 240_000)

  test('farm-team.sh: a pre-existing untouched expect is UNVERIFIED as not written this run; a rewritten one verifies', () => {
    const r = rig()
    const out = join(r.root, 'team.md'); stale(out)
    const bad = r.team([out])
    expect(bad.status, bad.stderr).toBe(1)
    expect(bad.stderr).toContain(`not written this run: ${out}`)
    stale(out)
    const good = r.team([out], { STUB_SELF: out, STUB_SELF_TEXT: 'team wrote this\n' })
    expect(good.status, good.stderr).toBe(0)
    expect(good.stdout).toContain(`verified: ${out}`)
  }, 240_000)

  test('a row with no expect is not failed by its --cwd directory being older than the row', () => {
    const r = rig()
    const past = Date.now() / 1000 - 3600
    utimesSync(r.cwd, past, past)
    const { res, row } = r.run([{ label: 'free', prompt: 'p' }])
    expect(row?.ok, res.stderr).toBe(true)
    expect(row.missing).toEqual([])
  }, 240_000)
});

describe("verdict diff scope", () => {
  // A farmed row's output gate (and so its automatic "wrong" verdict) judges the lines the row changed, not the
  // whole file it touched: a violation already in the file before the row started is the caller's, not the row's.
  const ROOT = join(import.meta.dir, '..')
  const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')

  // Line 2 loads data with no schema contract (ds-schema-contracts); it is committed before any row runs.
  const COMMITTED = 'import pandas as pd\nraw = pd.read_csv("in.csv")\nn_raw = len(raw)\n'
  // Uncommitted work the caller left in the file before dispatching the row: a second unchecked load.
  const WIP = 'extra = pd.read_csv("more.csv")\n'

  /** Run one ds row through farm.sh in a git repo holding COMMITTED + WIP; the stub child appends `append`. */
  function row(append: string) {
    const root = mkdtempSync(join(tmpdir(), 'farmscope-'))
    const cwd = join(root, 'cwd'); const bin = join(root, 'bin')
    mkdirSync(join(cwd, 'scripts'), { recursive: true }); mkdirSync(bin, { recursive: true })
    const git = (...a: string[]) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30_000 })
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
    const file = join(cwd, 'scripts', 'panel.py')
    writeFileSync(file, COMMITTED); git('add', '-A'); git('commit', '-qm', 'base')
    writeFileSync(file, COMMITTED + WIP)
    const tail = join(root, 'tail.py'); writeFileSync(tail, append)
    writeFileSync(join(bin, 'claude-code'),
      `#!/usr/bin/env bash\nsleep 1.1\ncat ${JSON.stringify(tail)} >> scripts/panel.py\nprintf '{"type":"result","result":"edited scripts/panel.py"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    // Records what the gate hands rule-check: argv and the --changed-lines JSON on stdin.
    const rec = join(root, 'rc.json')
    const stub = join(root, 'rc-stub.sh')
    writeFileSync(stub, `#!/usr/bin/env bash\npython3 -c 'import json,sys; json.dump({"argv":sys.argv[2:],"stdin":sys.stdin.read() if "-" in sys.argv[2:] else ""},open(sys.argv[1],"w"))' ${JSON.stringify(rec)} "$@"\necho '{"verdicts":[],"unavailable":[]}'\n`)
    chmodSync(stub, 0o755)
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'scope', agent: 'ds', prompt: 'Append the summary step to scripts/panel.py.' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
      encoding: 'utf8', timeout: 300_000, cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'outcomes.jsonl'),
             TMPDIR: root, CLAUDE_CODE_SESSION_ID: 'farm-verdict-diff-scope-test', DOMAIN_GATE_RULE_CHECK: stub, WORKFLOW_CHECKS_PATH: ROOT } })
    const outcomes = existsSync(join(root, 'outcomes.jsonl')) ? readFileSync(join(root, 'outcomes.jsonl'), 'utf8') : ''
    const out = { status: res.status, stderr: res.stderr, file, rows: JSON.parse(res.stdout || '[]'),
                  verdicts: outcomes.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.type === 'verdict'),
                  rc: existsSync(rec) ? JSON.parse(readFileSync(rec, 'utf8')) as { argv: string[]; stdin: string } : null }
    rmSync(root, { recursive: true, force: true })
    return out
  }

  test('a clean row on a file with pre-existing violations passes the gate and gets no automatic wrong verdict', () => {
    const r = row('summary = raw.describe()\nprint(summary)\n')
    expect(r.rows[0]?.failure ?? '', r.stderr).not.toContain('constraint gate failed')
    expect(r.rows[0]?.ok, JSON.stringify(r.rows[0])).toBe(true)
    expect(r.verdicts).toEqual([])
    // rule-check is told which lines the row changed (5-6), not the caller's WIP line 4 nor the committed ones
    expect(r.rc, 'rule-check never ran').not.toBeNull()
    expect(r.rc!.argv).toContain('--changed-lines')
    const ranges = JSON.parse(r.rc!.stdin) as Record<string, number[][]>
    const key = Object.keys(ranges).find(k => k.endsWith(join('scripts', 'panel.py')))
    expect(key, r.rc!.stdin).toBeDefined()
    expect(ranges[key!]).toEqual([[5, 6]])
  })

  test('a violation on a line the row added still fails the gate, naming only that line', () => {
    const r = row('summary = raw.describe()\nfresh = pd.read_csv("new.csv")\n')
    expect(r.rows[0]?.ok).toBe(false)
    const why = r.verdicts.map(v => v.why).join('\n')
    expect(why).toContain('ds-schema-contracts')
    expect(why).toContain('scripts/panel.py:6:')
    expect(why).not.toContain('scripts/panel.py:2:')
    expect(why).not.toContain('scripts/panel.py:4:')
    expect(r.verdicts[0].checks).toContain('ds-constraints')
  })
});
