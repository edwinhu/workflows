import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(150000);

describe("detach", () => {
  /**
   * farm.sh --tasks --detach: with this session's watcher alive (a fresh farm-events beacon) the call
   * returns at once and the rows still run, filing their DONE where the watcher reads; with no watcher
   * it runs in the foreground and says so. The watcher is then the run's one wake.
   */

  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const SID = 'farm-detach-test'
  const ROW_SECONDS = 4

  /** A sandbox whose stub `claude-code` takes ROW_SECONDS, then writes the row's expect. */
  function sandbox(beacon: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'farmdetach-'))
    const cwd = join(root, 'cwd'), bin = join(root, 'bin'), events = join(root, 'farm-events', SID)
    for (const d of [cwd, bin, events]) mkdirSync(d, { recursive: true })
    const out = join(cwd, 'report.md')
    writeFileSync(join(bin, 'claude-code'),
      `#!/usr/bin/env bash\nsleep ${ROW_SECONDS}\nprintf 'row report\\n' > "${out}"\nprintf '{"type":"result","result":"done"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    if (beacon) writeFileSync(join(events, 'watcher.alive'), String(Math.floor(Date.now() / 1000)))
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'detached-row', workflow: 'none', prompt: 'p', expect: out }]))
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1',
                  FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'), TMPDIR: root, CLAUDE_CODE_SESSION_ID: SID }
    return { root, cwd, out, events, tasks, env }
  }

  function farm(s: ReturnType<typeof sandbox>, ...extra: string[]) {
    const t0 = Date.now()
    const r = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', s.tasks, '--cwd', s.cwd, ...extra],
      { timeout: 60_000, encoding: 'utf8', env: s.env })
    return { ...r, ms: Date.now() - t0 }
  }

  const doneLine = (events: string) =>
    readdirSync(events).filter(f => f.endsWith('.ndjson'))
      .map(f => readFileSync(join(events, f), 'utf8')).join('').match(/DONE detached-row ok\b/)

  /** The detached farm run can still be writing its bookkeeping under `root` after its DONE line is
   *  filed, and a write after rmSync recreates the dir. Remove until it stays gone for a full beat. */
  async function removeWhenQuiet(root: string) {
    for (let i = 0; i < 20; i++) {
      rmSync(root, { recursive: true, force: true })
      await Bun.sleep(500)
      if (!existsSync(root)) return
    }
  }

  async function until(pred: () => unknown, ms: number) {
    const end = Date.now() + ms
    while (Date.now() < end) { if (pred()) return true; await Bun.sleep(250) }
    return false
  }

  test('with the watcher alive, --detach returns before the row finishes and the row still files its DONE', async () => {
    const s = sandbox(true)
    try {
      const r = farm(s, '--detach')
      expect(r.status).toBe(0)
      expect(r.ms).toBeLessThan(ROW_SECONDS * 1000 - 1000)
      expect(r.stdout).toContain('detached')
      const log = r.stdout.match(/(\/\S+)/)?.[1]
      expect(log && existsSync(log)).toBe(true)
      expect(existsSync(s.out)).toBe(false)                          // the row has not run yet
      expect(await until(() => existsSync(s.out) && doneLine(s.events), 30_000)).toBe(true)
      expect(readFileSync(s.out, 'utf8')).toBe('row report\n')
    } finally {
      await removeWhenQuiet(s.root)
    }
  }, 60_000)

  test('with no watcher, --detach is ignored out loud and the row runs in the foreground', () => {
    const s = sandbox(false)
    try {
      const r = farm(s, '--detach')
      expect(r.status).toBe(0)
      expect(r.stderr).toContain('farm: --detach ignored')
      expect(r.ms).toBeGreaterThanOrEqual(ROW_SECONDS * 1000)
      expect(JSON.parse(r.stdout)[0].ok).toBe(true)
      expect(readFileSync(s.out, 'utf8')).toBe('row report\n')
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 60_000)

  test('--detach without --tasks is refused, exit 2', () => {
    const s = sandbox(true)
    try {
      const r = spawnSync('bash', [FARM, '--provider', 'claude', '--workflow', join(s.root, 'wf.js'), '--out', join(s.root, 'o.json'),
        '--cwd', s.cwd, '--detach'], { timeout: 60_000, encoding: 'utf8', env: s.env })
      expect(r.status).toBe(2)
      expect(r.stdout + r.stderr).toContain('--detach needs --tasks')
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  }, 60_000)
});

describe("detach guard", () => {
  /**
   * hooks/farm-detach-guard.ts: a farm.sh --tasks call made with run_in_background AND --detach is
   * denied, because Claude Code reports the relaunch's exit at once AND the watcher mod wakes on the
   * run's DONE: two wakes for one run. Backgrounded --tasks without --detach, foreground calls (with
   * and without --detach), --workflow, work-dispatch.sh and mere mentions pass.
   * Each case spawns the settings-hook script, as tests/bun-parallel-guard.test.ts does.
   */


  const CLI = join(dirname(import.meta.dir), 'hooks', 'guards', 'cli.ts')
  const FARM = '~/.claude/skills/workflows/skills/farm-out/scripts/farm.sh'

  function decide(command: string, background: boolean | undefined, tool = 'Bash'): string | null {
    const tool_input: Record<string, unknown> = { command }
    if (background !== undefined) tool_input.run_in_background = background
    const r = spawnSync('bun', [CLI, 'farm-detach-guard'], {
      timeout: 60_000,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: tool, cwd: '/home/eh/projects/workflows',
        session_id: 'test-session', tool_input,
      }),
    })
    // A gate that exits non-zero is NON-BLOCKING to Claude Code: a silent allow.
    expect(r.status).toBe(0)
    const out = (r.stdout ?? '').trim()
    if (!out) return null
    const o = JSON.parse(out).hookSpecificOutput
    expect(o.permissionDecision).toBe('deny')
    return o.permissionDecisionReason as string
  }

  const DENY: string[] = [
    `bash ${FARM} --tasks /tmp/t.json --cwd /repo --detach`,
    `bash ${FARM} --detach --tasks /tmp/t.json`,
    `bash ${FARM} --provider claude --tasks=/tmp/t.json --cwd /repo --detach`,
    `${FARM} --tasks /tmp/t.json --detach`,
    `cd /repo && bash ${FARM} --tasks /tmp/t.json --cwd /repo --detach`,
    `S=~/.claude/skills/workflows/skills/farm-out/scripts; bash $S/farm.sh --tasks /tmp/t.json --detach`,
  ]

  const ALLOW_TASKS_NO_DETACH: string[] = [
    `bash ${FARM} --tasks /tmp/t.json --cwd /repo`,
    `bash ${FARM} --provider claude --tasks=/tmp/t.json --cwd /repo`,
    `${FARM} --tasks /tmp/t.json`,
    `cd /repo && bash ${FARM} --tasks /tmp/t.json --cwd /repo`,
    `S=~/.claude/skills/workflows/skills/farm-out/scripts; bash $S/farm.sh --tasks /tmp/t.json`,
  ]

  const ALLOW_OTHER_BACKGROUND: string[] = [
    `bash ${FARM} --workflow /abs/wf.js --args /abs/a.json --out /abs/r.json --cwd /repo --provider claude`,
    `bash ~/.claude/skills/workflows/skills/work/scripts/work-dispatch.sh plan.md`,
    `echo "bash ${FARM} --tasks /tmp/t.json --detach"`,
    `until test -s /repo/out.md; do sleep 20; done; cat /repo/out.md`,
  ]

  for (const cmd of DENY) {
    test(`backgrounded with --detach is denied: ${cmd}`, () => {
      const why = decide(cmd, true)
      expect(why).not.toBeNull()
      expect(why!).toContain('--detach')
      expect(why!).toContain('run_in_background')
    })
  }

  for (const cmd of DENY) {
    test(`foreground with --detach runs: ${cmd}`, () => {
      expect(decide(cmd, false)).toBeNull()
      expect(decide(cmd, undefined)).toBeNull()
    })
  }

  for (const cmd of ALLOW_TASKS_NO_DETACH) {
    test(`backgrounded without --detach runs: ${cmd}`, () => {
      expect(decide(cmd, true)).toBeNull()
    })

    test(`foreground without --detach runs: ${cmd}`, () => {
      expect(decide(cmd, false)).toBeNull()
      expect(decide(cmd, undefined)).toBeNull()
    })
  }

  for (const cmd of ALLOW_OTHER_BACKGROUND) {
    test(`backgrounded non-detached-tasks command runs: ${cmd}`, () => {
      expect(decide(cmd, true)).toBeNull()
    })
  }

  test('a heredoc that only writes the command as text runs', () => {
    expect(decide(`cat > /tmp/run.sh <<'EOF'\nbash ${FARM} --tasks /tmp/t.json --detach\nEOF`, true)).toBeNull()
  })
});
