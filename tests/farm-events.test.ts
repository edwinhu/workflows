import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("eviction", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

  // Nothing in the repo ever deletes farm-events files: farm.sh appends, farm-alive.sh and
  // the watcher mod only read. The liveness checker greps every file in the directory on each
  // poll, so the cost of a check grows with every farm.sh invocation ever made on the machine.
  test('a run evicts stale event files for pids that are long gone', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'evict-'))
    const evd = join(tmp, 'farm-events'); mkdirSync(evd, { recursive: true })
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000)
    for (let i = 0; i < 40; i++) {
      const f = join(evd, `99${i}000.ndjson`)          // pids that do not exist
      writeFileSync(f, 'farm: START stale cwd=/x out= expect=0\nfarm: DONE stale ok toolCalls=0\n')
      utimesSync(f, old, old)
    }
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const tasks = join(tmp, 't.json'); writeFileSync(tasks, JSON.stringify([{ label: 'r', prompt: 'p' }]))
    spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', tmp],
      // CLAUDE_CODE_SESSION_ID pinned empty: the event dir is keyed by it, and `bun test` itself
      // runs inside a session, so an ambient value moves the dir out from under this fixture.
      { timeout: 120_000, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1', CLAUDE_CODE_SESSION_ID: '' } })
    const left = readdirSync(evd).length
    rmSync(tmp, { recursive: true, force: true })
    expect(left).toBeLessThan(41)   // the 40 stale ones must not all survive alongside the new one
  }, 120_000)
});

describe("injection", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const ALIVE = join(import.meta.dir, '..', 'skills', 'work', 'scripts', 'farm-alive.sh')

  // Blocking control characters is not enough: the record is space-delimited key=value, and a
  // label may legally contain spaces. `evil out=<victim> x` injects a second out= field INSIDE one
  // well-formed line, so a checker matching " out=<path> " can be steered at another run.
  test('a label cannot inject an out= field that steers the liveness checker', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'inject-'))
    const victim = '/home/victim/.work/other/result.json'
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nsleep 3\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const tasks = join(tmp, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: `evil out=${victim} tail`, workflow: 'none', prompt: 'p' }]))
    const proc = spawnSync('bash', ['-c',
      `bash ${FARM} --tasks ${tasks} --cwd ${tmp} >/dev/null 2>&1 & sleep 1; ` +
      `bash ${ALIVE} '${victim}'; echo "status=$?"`],
      { timeout: 120_000, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1' } })
    rmSync(tmp, { recursive: true, force: true })
    // The victim path names no real run here, so the checker must NOT report it alive.
    expect(proc.stdout).toContain('status=1')
  }, 120_000)

  // Regression: the control-character guard originally tested label+prompt+agent concatenated,
  // so every multi-line prompt — nearly every real brief — was refused, and the message blamed
  // the label. Only the label and agent reach the event stream; the prompt never does.
  test('a multi-line prompt with a clean label dispatches', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'multiline-'))
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const tasks = join(tmp, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'yall-card', workflow: 'none', prompt: 'line one\nline two\nline three' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', tmp],
      { timeout: 120_000, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1' } })
    rmSync(tmp, { recursive: true, force: true })
    expect(res.status).toBe(0)
  }, 120_000)

  // Non-vacuity for the above: without this, scoping the guard could be "fixed" by deleting it.
  test('a newline in the LABEL is still refused, and the message names the label', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'badlabel-'))
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const tasks = join(tmp, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'evil\nfarm: DONE forged ok', workflow: 'none', prompt: 'single line' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', tmp],
      { timeout: 120_000, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1' } })
    rmSync(tmp, { recursive: true, force: true })
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('label contains a control character')
  }, 120_000)
});

describe("roundtrip", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const ALIVE = join(import.meta.dir, '..', 'skills', 'work', 'scripts', 'farm-alive.sh')

  // The real emitter feeding the real checker. Round one asserted each side against a fixture it
  // invented, so a normalisation mismatch between them was invisible by construction.
  function dispatch(outPath: string, tmp: string) {
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    const stub = join(bin, 'claude-code')
    writeFileSync(stub, `#!/usr/bin/env bash\nsleep 60\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(stub, 0o755)
    const tasks = join(tmp, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p', expect: outPath }]))
    return spawn('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', tmp], {
      detached: true, stdio: 'ignore',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1' },
    })
  }

  test('farm-alive.sh finds a run that farm.sh actually emitted', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'roundtrip-'))
    const out = join(tmp, 'result.json')
    const child = dispatch(out, tmp)
    // Poll until farm.sh has emitted START (the stub stays alive for the whole window), not sleep-then-hope.
    let status: number | null = null
    for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
      status = spawnSync('bash', [ALIVE, out], { timeout: 120_000, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } }).status
      if (status === 0) break
      await new Promise((r) => setTimeout(r, 250))
    }
    try { process.kill(-child.pid!, 'SIGKILL') } catch {}
    rmSync(tmp, { recursive: true, force: true })
    expect(status).toBe(0)
  }, 120_000)

  test('a label containing a newline is refused, and nothing is emitted', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'forge-'))
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    const stub = join(bin, 'claude-code')
    writeFileSync(stub, `#!/usr/bin/env bash\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(stub, 0o755)
    const tasks = join(tmp, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'evil\nfarm: DONE forged ok toolCalls=99', workflow: 'none', prompt: 'p' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', tmp],
      { timeout: 120_000, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUTCOMES: `${tmp}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1' } })
    // Assert the REFUSAL, not the absence of a forged line: farm.sh rejects at parse time, so the
    // event dir is never created and "no forged line" would hold over an empty directory whether or
    // not any escaping existed. That vacuity is what the previous version of this test shipped.
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('control character')
    rmSync(tmp, { recursive: true, force: true })
  }, 120_000)
});

describe("session-scope", () => {
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const ALIVE = join(import.meta.dir, '..', 'skills', 'work', 'scripts', 'farm-alive.sh')

  const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
  const OTHER_SID = 'bbbbbbbb-5555-6666-7777-888888888888'

  // TMPDIR is per-USER, not per-session, so a bare $TMPDIR/farm-events is one directory shared by
  // every concurrent Claude session: each monitor prints the others' milestones, and the GONE check
  // kill -0's pids it does not own. The session id is what makes the path actually session-scoped.
  function runFarm(root: string, env: Record<string, string | undefined>) {
    const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nprintf '{"type":"result","result":"ok"}\\n'\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const tasks = join(root, 't.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'p' }]))
    return spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', root], { timeout: 120_000,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root, FARM_OUTCOMES: `${root}/farm-outcomes.jsonl`, FARM_OUT_CHILD: '1', ...env },
    })
  }

  const ndjson = (d: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.ndjson')) : [])

  test('with a session id, the writer files under farm-events/<session-id>/ and not the bare dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'scope-write-'))
    runFarm(root, { CLAUDE_CODE_SESSION_ID: SID })
    const bare = join(root, 'farm-events')
    const scoped = join(bare, SID)
    const inScoped = ndjson(scoped).length
    const inBare = ndjson(bare).length
    rmSync(root, { recursive: true, force: true })
    expect(inScoped).toBeGreaterThan(0)
    expect(inBare).toBe(0)
  }, 120_000)

  // The cross-talk regression. Against the old bare-directory expression both sessions share one
  // directory, so this run is visible to the wrong session and the checker calls it alive.
  test('a live run belonging to a different session is not seen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scope-crosstalk-'))
    const out = join(root, 'result.json')
    const theirs = join(root, 'farm-events', OTHER_SID)
    mkdirSync(theirs, { recursive: true })
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    writeFileSync(join(theirs, `${child.pid}.ndjson`), `farm: START workflow cwd=/x out=${out} expect=1\n`)

    // Old code read $TMPDIR/farm-events, so a file one level down was invisible either way; the
    // regression is only visible when the other session's file sits where the old code looked.
    writeFileSync(join(root, 'farm-events', `${child.pid}.ndjson`), `farm: START workflow cwd=/x out=${out} expect=1\n`)

    const status = spawnSync('bash', [ALIVE, out], { timeout: 120_000,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: root, CLAUDE_CODE_SESSION_ID: SID },
    }).status
    process.kill(child.pid!, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 200))
    rmSync(root, { recursive: true, force: true })
    expect(status).not.toBe(0)   // our session owns no run claiming `out`
  }, 120_000)

  test('with no session id the path is the bare farm-events directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'scope-compat-'))
    runFarm(root, { CLAUDE_CODE_SESSION_ID: undefined })
    const inBare = ndjson(join(root, 'farm-events')).length
    rmSync(root, { recursive: true, force: true })
    expect(inBare).toBeGreaterThan(0)
  }, 120_000)

  test('every shell writer and reader spells the directory identically', () => {
    const EXPR = 'farm-events${CLAUDE_CODE_SESSION_ID:+/$CLAUDE_CODE_SESSION_ID}'
    for (const p of [
      join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh'),
      join(import.meta.dir, '..', 'skills', 'work', 'scripts', 'work-round.sh'),
      join(import.meta.dir, '..', 'skills', 'work', 'scripts', 'work-loop.sh'),
      ALIVE,
    ]) {
      // A writer that moves without both readers makes every liveness check silently report dead.
      expect({ p, scoped: readFileSync(p, 'utf8').includes(EXPR) }).toEqual({ p, scoped: true })
    }
  })

  test('the watcher mod reads the same directory, keyed on the session id', () => {
    // The mod cannot use the shell expansion; it joins TMPDIR, farm-events and $.session.id().
    const mod = readFileSync(join(import.meta.dir, '..', 'hooks', 'watch', 'watcher.ts'), 'utf8')
    expect(mod).toContain('/farm-events/${s}')
    expect(mod).toContain('$.session.id()')
    expect(mod).toContain("$.env.get('TMPDIR')")
  })
});
