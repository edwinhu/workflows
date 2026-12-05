/**
 * farm.sh --tasks attended detection: a --tasks run whose stdout (or its pipeline parent's stdout)
 * is a Claude Code task output file (<root>/claude-<uid>/<proj>/<session>/tasks/<id>.output) carries
 * `attended=1` on its START line in farm-events. Plain log files and --detach relaunches do not.
 */
import { test, expect } from 'bun:test'
import {
  mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync,
  mkdirSync, chmodSync, rmSync, openSync, closeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
const SID = 'farm-attended-test'
const UID = process.getuid ? process.getuid() : 1000

function sandbox(beacon: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'farmattended-'))
  const cwd = join(root, 'cwd')
  const bin = join(root, 'bin')
  const events = join(root, 'farm-events', SID)
  const tasksDir = join(root, `claude-${UID}`, 'p', 's', 'tasks')
  for (const d of [cwd, bin, events, tasksDir]) mkdirSync(d, { recursive: true })
  const out = join(cwd, 'report.md')
  writeFileSync(
    join(bin, 'claude-code'),
    `#!/usr/bin/env bash\nprintf 'row report\\n' > "${out}"\nprintf '{"type":"result","result":"done"}\\n'\n`,
  )
  chmodSync(join(bin, 'claude-code'), 0o755)
  if (beacon) writeFileSync(join(events, 'watcher.alive'), String(Math.floor(Date.now() / 1000)))
  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 'attended-row', workflow: 'none', prompt: 'p', expect: out }]))
  const taskOut = join(tasksDir, 'x.output')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
    TMPDIR: root,
    CLAUDE_CODE_SESSION_ID: SID,
  }
  return { root, cwd, out, events, tasks, taskOut, env }
}

function startLines(events: string): string[] {
  if (!existsSync(events)) return []
  return readdirSync(events)
    .filter(f => f.endsWith('.ndjson'))
    .flatMap(f => readFileSync(join(events, f), 'utf8').split('\n'))
    .filter(line => /^farm: START attended-row\b/.test(line))
}

const doneLine = (events: string) =>
  existsSync(events) &&
  readdirSync(events)
    .filter(f => f.endsWith('.ndjson'))
    .map(f => readFileSync(join(events, f), 'utf8'))
    .join('')
    .includes('DONE attended-row ok')

async function removeWhenQuiet(root: string) {
  for (let i = 0; i < 20; i++) {
    rmSync(root, { recursive: true, force: true })
    await Bun.sleep(500)
    if (!existsSync(root)) return
  }
}

async function until(pred: () => unknown, ms: number) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return true
    await Bun.sleep(200)
  }
  return false
}

test('(a) stdout on <root>/claude-<uid>/p/s/tasks/x.output marks START with attended=1', () => {
  const s = sandbox(false)
  const fd = openSync(s.taskOut, 'w')
  try {
    const r = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', s.tasks, '--cwd', s.cwd], {
      timeout: 60_000,
      encoding: 'utf8',
      env: s.env,
      stdio: ['ignore', fd, 'pipe'],
    })
    expect(r.status).toBe(0)
    const starts = startLines(s.events)
    expect(starts.length).toBe(1)
    expect(starts[0]).toMatch(/\battended=1\b/)
  } finally {
    closeSync(fd)
    rmSync(s.root, { recursive: true, force: true })
  }
}, 60_000)

test('(b) stdout on a plain log file omits attended=', () => {
  const s = sandbox(false)
  const plainLog = join(s.root, 'plain.log')
  const fd = openSync(plainLog, 'w')
  try {
    const r = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', s.tasks, '--cwd', s.cwd], {
      timeout: 60_000,
      encoding: 'utf8',
      env: s.env,
      stdio: ['ignore', fd, 'pipe'],
    })
    expect(r.status).toBe(0)
    const starts = startLines(s.events)
    expect(starts.length).toBe(1)
    expect(starts[0]).not.toContain('attended=')
  } finally {
    closeSync(fd)
    rmSync(s.root, { recursive: true, force: true })
  }
}, 60_000)

test('(c) piped farm.sh | cat whose outer stdout is the tasks output file marks START with attended=1', () => {
  const s = sandbox(false)
  const fd = openSync(s.taskOut, 'w')
  try {
    const r = spawnSync(
      'bash',
      ['-c', 'bash "$FARM" --provider claude --tasks "$TASKS" --cwd "$CWD" | cat'],
      {
        timeout: 60_000,
        encoding: 'utf8',
        env: { ...s.env, FARM, TASKS: s.tasks, CWD: s.cwd },
        stdio: ['ignore', fd, 'pipe'],
      },
    )
    expect(r.status).toBe(0)
    const starts = startLines(s.events)
    expect(starts.length).toBe(1)
    expect(starts[0]).toMatch(/\battended=1\b/)
  } finally {
    closeSync(fd)
    rmSync(s.root, { recursive: true, force: true })
  }
}, 60_000)

test('(d) --detach with a fresh beacon and outer stdout on the tasks output file relaunches unattended', async () => {
  const s = sandbox(true)
  const fd = openSync(s.taskOut, 'w')
  try {
    const r = spawnSync(
      'bash',
      [FARM, '--provider', 'claude', '--tasks', s.tasks, '--cwd', s.cwd, '--detach'],
      {
        timeout: 60_000,
        encoding: 'utf8',
        env: s.env,
        stdio: ['ignore', fd, 'pipe'],
      },
    )
    expect(r.status).toBe(0)
    expect(await until(() => startLines(s.events).length > 0 && doneLine(s.events), 30_000)).toBe(true)
    const starts = startLines(s.events)
    expect(starts.length).toBe(1)
    expect(starts[0]).not.toContain('attended=')
  } finally {
    closeSync(fd)
    await removeWhenQuiet(s.root)
  }
}, 60_000)
