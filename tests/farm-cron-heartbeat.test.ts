import { test, expect, describe, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Same reason as farm-workflow-mode.test.ts: these drive farm.sh as a real bash subprocess, and
// bun's 5s default is a latency budget rather than a hang detector.
setDefaultTimeout(60_000)

const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

/**
 * A --workflow run against a stub wrapper. The stub writes the --out artifact so the run reaches
 * its DONE path, which is where a printout that came too late would still be visible.
 */
function run(args: string[], env: Record<string, string> = {}, beacon?: { sid: string; ageS: number }) {
  const tmp = mkdtempSync(join(tmpdir(), 'farmcron-'))
  if (beacon) {
    mkdirSync(join(tmp, 'farm-events', beacon.sid), { recursive: true })
    writeFileSync(join(tmp, 'farm-events', beacon.sid, 'watcher.alive'), String(Math.floor(Date.now() / 1000) - beacon.ageS))
  }
  const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
  const out = join(tmp, 'runs', 'run-7f3a'); mkdirSync(out, { recursive: true })
  const outFile = join(out, 'result.json')
  const wfOut = join(tmp, 'wf.output')
  writeFileSync(join(bin, 'claude-code'),
    `#!/usr/bin/env bash\nprintf '{"summary":"ok","result":{}}\\n' > "${wfOut}"\nprintf '{"type":"system","subtype":"task_notification","task_id":"wcron1","status":"completed","output_file":"%s"}\\n' "${wfOut}"\nprintf '{"type":"result","result":"ok"}\\n'\n`)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const wf = join(tmp, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
  const tasks = join(tmp, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p' }]))
  const res = spawnSync('bash', [FARM, ...args.map((a) =>
    a === '@wf' ? wf : a === '@out' ? outFile : a === '@tasks' ? tasks : a === '@cwd' ? tmp : a)], { timeout: 120_000,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1', CLAUDE_CODE_SESSION_ID: '', ...env },
  })
  rmSync(tmp, { recursive: true, force: true })
  return res
}

describe('a --workflow run prints the hourly heartbeat instruction', () => {
  test('the default is the CronCreate block, with the hourly expr and the farm nudge', () => {
    const r = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('CronCreate')
    expect(r.stdout).toContain('7 * * * *')
    expect(r.stdout).toContain('and? (farm run-7f3a)')
    expect(r.stdout).toContain('recurring: true')
    expect(r.stdout).toContain('durable:   false')
  }, 120_000)

  test('the instruction precedes the run, so a caller sees it before the 20-60 minute wait', () => {
    const r = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd'])
    // The run's own JSON verdict is printed last; the instruction must come before it.
    expect(r.stdout.indexOf('CronCreate')).toBeLessThan(r.stdout.indexOf('"toolCalls"'))
  }, 120_000)

  test('--no-cron prints no CronCreate block, and says the monitor is the only wake', () => {
    const r = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd', '--no-cron'])
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain('CronCreate')
    expect(r.stdout).not.toContain('and? (farm')
    expect(r.stdout).toContain('--no-cron')
  }, 120_000)

  test('WORK_LOOP_INTERVAL_MINUTES moves the interval', () => {
    const sub = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd'], { WORK_LOOP_INTERVAL_MINUTES: '30' })
    expect(sub.stdout).toContain('7-59/30 * * * *')
    const multi = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd'], { WORK_LOOP_INTERVAL_MINUTES: '240' })
    expect(multi.stdout).toContain('7 */4 * * *')
    // Junk falls back to hourly rather than handing cron an unparseable field.
    const junk = run(['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd'], { WORK_LOOP_INTERVAL_MINUTES: 'soon' })
    expect(junk.stdout).toContain('7 * * * *')
  }, 360_000)
})

describe('a --tasks run prints nothing — the session monitor covers a row', () => {
  test('no CronCreate block, and stdout stays parseable as the fan-out JSON', () => {
    const r = run(['--provider', 'claude', '--tasks', '@tasks', '--cwd', '@cwd'])
    expect(r.stdout).not.toContain('CronCreate')
    expect(() => JSON.parse(r.stdout)).not.toThrow()
  }, 120_000)

  test('--no-cron on a --tasks run is accepted and still silent', () => {
    const r = run(['--provider', 'claude', '--tasks', '@tasks', '--cwd', '@cwd', '--no-cron'])
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain('CronCreate')
    expect(() => JSON.parse(r.stdout)).not.toThrow()
  }, 120_000)
})

// A session that loaded no plugin mod (the secreg session e3b75752, 2026-10-02: Claude Code served
// its hooks-modules rollout switch off) has no watcher, so the cron is its only wake.
describe('a --workflow run from a session with no ticking watcher', () => {
  const ME = { FARM_OUT_CHILD: '', CLAUDE_CODE_SESSION_ID: 'fc-sess' }
  const WF = ['--provider', 'claude', '--workflow', '@wf', '--out', '@out', '--cwd', '@cwd', '--no-cron']

  test('no beacon: it says so; --no-cron stays the caller\'s and the line says what that leaves', () => {
    const r = run(WF, ME)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('NO WATCHER IN THIS SESSION')
    expect(r.stdout).toContain("with --no-cron that cron must be the caller's, or nothing wakes it")
    expect(r.stdout).toContain('/reload-plugins')
  }, 120_000)

  test('no beacon, default cron: the warning precedes the CronCreate block', () => {
    const r = run(WF.filter(a => a !== '--no-cron'), ME)
    expect(r.stdout).toContain('NO WATCHER IN THIS SESSION')
    expect(r.stdout.indexOf('NO WATCHER')).toBeLessThan(r.stdout.indexOf('CronCreate'))
  }, 120_000)

  test('a stale beacon (61 s) is no watcher either', () => {
    const r = run(WF, ME, { sid: 'fc-sess', ageS: 61 })
    expect(r.stdout).toContain('NO WATCHER IN THIS SESSION')
  }, 120_000)

  test('a fresh beacon: --no-cron holds and nothing is said', () => {
    const r = run(WF, ME, { sid: 'fc-sess', ageS: 0 })
    expect(r.stdout).not.toContain('NO WATCHER')
    expect(r.stdout).not.toContain('CronCreate')
  }, 120_000)
})
