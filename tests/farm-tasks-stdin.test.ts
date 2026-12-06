import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'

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
