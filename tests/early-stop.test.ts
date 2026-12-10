import { expect, setDefaultTimeout, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'
import { startPyStub } from './helpers/stub-server.ts'
import { DEFAULT_THRESHOLD, INSTRUCTIONS, handLaunches, idleTicks, judgeContext, mandateCeilingMs, NO_WAKE_REASON, STALE_TICKS, afkHold, afkHoldGoal, judgeState, latestUserTurn, noWakeUnderMandate, typedByHuman } from '../hooks/early-stop.ts'

const mkTmp = useTmp()

/**
 * End to end: Stop payload -> hook -> Jev -> decision, plus every path that must NOT reach Jev.
 *
 * The stub Decisions server runs OUT OF PROCESS for the reason judge-integration.test.ts records:
 * `decisionsCall` uses a blocking `spawnSync`, so an in-test `Bun.serve` would be waiting on the
 * same event loop the hook is blocking.
 *
 * Every stub below answers 0.99 — far above the threshold. So each allow assertion is evidence the
 * guard fired BEFORE the judge, not evidence that the judge was lenient or unreachable.
 */

const ROOT = dirname(import.meta.dir)
setDefaultTimeout(240_000) // bun's 5 s default killed tests that wait on a hook child under load
const HOOK = join(ROOT, 'hooks', 'early-stop.ts')

/** The Decisions API's shape: one typed question in, a calibrated probability out. */
function stubDecisions(noul: number) {
  const code = `
import json, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        b = json.dumps({"answers":{"early_stop":{"type":"noul","noul":${noul}}}}).encode()
        self.send_response(200); self.send_header("content-type","application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
`
  return startPyStub(code)
}

/** A server that is up and answering 500. curl exits 0 on a 500, so this is NOT the unreachable case. */
function stubBroken() {
  const code = `
import http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        b = b"upstream is on fire"
        self.send_response(500); self.send_header("content-type","text/plain")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
`
  return startPyStub(code)
}


/**
 * The child env.
 *
 * HERMETIC_ENV strips the ambient session identity; these three are stripped for the same reason one
 * layer down — THIS SUITE RUNS INSIDE A FARM-OUT CHILD, so `FARM_OUT_CHILD=1` is in `process.env`
 * and every block assertion would pass into an allow that proves nothing.
 */
function childEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const {
    FARM_OUT_CHILD: _f,
    GRIND_ITERATION: _g,
    EARLY_STOP_HOOK: _e,
    ...rest
  } = HERMETIC_ENV
  return {
    ...rest,
    TMPDIR: dir,
    // No agenix key: a test must never reach the live, billed Decisions endpoint.
    XDG_RUNTIME_DIR: '/nonexistent-so-no-agenix-key',
    WORK_HOLD_JUDGE_TOKEN: 'test-token',
    ...extra,
  }
}

function fixture(turns: Array<{ uuid: string; text: string }> = [{ uuid: 'turn-1', text: 'build the parser and run the suite' }]) {
  const dir = mkTmp('earlystop-')
  const path = join(dir, 'transcript.jsonl')
  writeTranscript(path, turns)
  return { dir, transcript: path }
}

/**
 * `judged`: every turn also signs off ("going to bed, work autonomously") and carries a timestamp, and
 * a heartbeat cron is created after the last turn. That is a live standing mandate with a live wake,
 * so the stop reaches the judge — neither the no-mandate allow nor the no-wake leg answers first.
 */
function writeTranscript(path: string, turns: Array<{ uuid: string; text: string }>, judged = false) {
  const lines: string[] = []
  let ms = Date.parse('2026-10-07T01:00:00.000Z')
  const ts = (): Record<string, string> => (judged ? { timestamp: new Date((ms += 60_000)).toISOString() } : {})
  for (const t of turns) {
    lines.push(JSON.stringify({ type: 'user', uuid: t.uuid, ...ts(), message: { content: judged ? `${t.text}${SIGN_OFF}` : t.text } }))
    lines.push(JSON.stringify({ type: 'assistant', ...ts(), message: { content: [{ type: 'text', text: 'working' }] } }))
    // A tool result: a `type:"user"` entry that is NOT a turn boundary.
    lines.push(JSON.stringify({
      type: 'user', uuid: `${t.uuid}-tr`, ...ts(), toolUseResult: { stdout: 'ok' },
      message: { content: [{ type: 'tool_result', content: 'ok' }] },
    }))
  }
  if (judged) lines.push(cronCreate('abcd1234', ts().timestamp))
  writeFileSync(path, lines.join('\n') + '\n')
}

const SIGN_OFF = ' — going to bed, work autonomously'

/** `fixture` under a live standing mandate with a live heartbeat: the path where the judge decides. */
function judgedFixture(turns: Array<{ uuid: string; text: string }> = [{ uuid: 'turn-1', text: 'build the parser and run the suite' }]) {
  const dir = mkTmp('earlystop-')
  const path = join(dir, 'transcript.jsonl')
  writeTranscript(path, turns, true)
  return { dir, transcript: path }
}

const EARLY_STOP_MESSAGE =
  'I have wired the parser and the tests are written. Next I should run the suite and fix whatever ' +
  'it reports — want me to go ahead and do that?'

function runHook(
  env: Record<string, string>,
  payload: Record<string, unknown>,
): { out: string; err: string; code: number | null } {
  const p = Bun.spawnSync(['bun', HOOK], { timeout: 120_000,
    cwd: ROOT,
    stdin: Buffer.from(JSON.stringify(payload)),
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode }
}

function stopPayload(session: string, transcript: string, message = EARLY_STOP_MESSAGE) {
  return {
    session_id: session,
    transcript_path: transcript,
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: message,
  }
}

const decisionsAt = (port: number) => ({ WORK_HOLD_DECISIONS_URL: `http://127.0.0.1:${port}/decisions` })
/** A port nothing listens on: curl cannot connect, so `decisionsCall` reports it unreachable. */
const DEAD = { WORK_HOLD_DECISIONS_URL: 'http://127.0.0.1:1/decisions' }

// ------------------------------------------------------------------- the judged decision

test('an early stop at or above the threshold BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-block', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('Do not end a turn while work the user asked for is still owed')
  expect(r.out).toContain('AskUserQuestion')
  expect(r.code).toBe(0)
}, 30000)

test('below the threshold the stop is ALLOWED', async () => {
  const srv = await stubDecisions(0.12)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-low', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('below threshold')
}, 30000)

test('EARLY_STOP_THRESHOLD moves the bar', async () => {
  const srv = await stubDecisions(0.55)
  const port = srv.port
  const high = judgedFixture()
  const rHigh = runHook(childEnv(high.dir, decisionsAt(port)), stopPayload('es-thr-high', high.transcript))
  const low = judgedFixture()
  const rLow = runHook(
    childEnv(low.dir, { ...decisionsAt(port), EARLY_STOP_THRESHOLD: '0.5' }),
    stopPayload('es-thr-low', low.transcript),
  )
  srv.kill()
  expect(rHigh.out).toBe('')                       // 0.55 < 0.8 default
  expect(rLow.out).toContain('"decision":"block"') // 0.55 >= 0.5
}, 30000)

// ------------------------------------------------------------------------ failing open

test('a judge that ERRORS allows the stop', async () => {
  const srv = await stubBroken()
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-500', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('judge unavailable')
}, 30000)

test('an UNREACHABLE judge allows the stop', () => {
  const { dir, transcript } = judgedFixture()
  const r = runHook(childEnv(dir, DEAD), stopPayload('es-dead', transcript))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('judge unavailable')
}, 30000)

test('no key and no token: unavailable, so the stop is allowed', () => {
  const { dir, transcript } = judgedFixture()
  const env = childEnv(dir, decisionsAt(18895))
  delete env.WORK_HOLD_JUDGE_TOKEN
  const r = runHook(env, stopPayload('es-nokey', transcript))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('judge unavailable')
}, 30000)

// --------------------------------------------------------- the paths that never reach the judge

test('FARM_OUT_CHILD=1 allows immediately', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  const r = runHook(
    childEnv(dir, { ...decisionsAt(port), FARM_OUT_CHILD: '1' }),
    stopPayload('es-farm', transcript),
  )
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('FARM_OUT_CHILD=1')
}, 30000)

test('GRIND_ITERATION allows immediately', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  const r = runHook(
    childEnv(dir, { ...decisionsAt(port), GRIND_ITERATION: '7' }),
    stopPayload('es-grind', transcript),
  )
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('GRIND_ITERATION=7')
}, 30000)

test('EARLY_STOP_HOOK=0 opts the session out', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  const r = runHook(
    childEnv(dir, { ...decisionsAt(port), EARLY_STOP_HOOK: '0' }),
    stopPayload('es-optout', transcript),
  )
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('EARLY_STOP_HOOK=0')
}, 30000)

test('an ARMED work-hold stands this hook down, so the two never both block', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  // What `work-hold.sh` arms: the per-session state file, in the same TMPDIR.
  writeFileSync(join(dir, 'work-hold-es-hold.json'), JSON.stringify({
    check: 'bun test', goal: 'every suite green',
    startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 600, maxRounds: 10, rounds: 0,
  }))
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-hold', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
}, 30000)

test('an EMPTY last_assistant_message allows immediately', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-empty', transcript, '   '))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('empty last_assistant_message')
}, 30000)

test('a transcript with no genuine user request allows immediately', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  // Only system injections and tool results — neither is a turn boundary.
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', uuid: 'meta-1', isMeta: true, message: { content: 'Stop hook feedback:\nkeep going' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n') + '\n')
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-noturn', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('no genuine user request')
}, 30000)

// -------------------------------------------------------------------------------- the cap

test('two blocks per user turn, then the third stop is allowed — and a NEW turn blocks again', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const env = childEnv(dir, decisionsAt(port))
  const payload = stopPayload('es-cap', transcript)

  const first = runHook(env, payload)
  const second = runHook(env, payload)
  const third = runHook(env, payload)

  // A blocked stop is recorded by the harness as an isMeta user entry. It must NOT rotate the turn
  // marker, or the cap would reset on this hook's own output and loop forever.
  writeFileSync(transcript, readFileSync(transcript, 'utf8') +
    JSON.stringify({ type: 'user', uuid: 'hook-feedback', isMeta: true, message: { content: 'Stop hook feedback:\nkeep going' } }) + '\n')
  const afterFeedback = runHook(env, payload)

  writeTranscript(transcript, [
    { uuid: 'turn-1', text: 'build the parser and run the suite' },
    { uuid: 'turn-2', text: 'now wire it into the CLI' },
  ], true)
  const newTurn = runHook(env, payload)
  srv.kill()

  expect(first.out).toContain('"decision":"block"')
  expect(second.out).toContain('"decision":"block"')
  expect(third.out).toBe('')
  expect(afterFeedback.out).toBe('')
  expect(newTurn.out).toContain('"decision":"block"')
  const log = readFileSync(join(dir, 'early-stop.log'), 'utf8')
  expect(log).toContain('cap: 2 blocks already this turn')
}, 60000)

test('an UNWRITABLE counter fails open rather than blocking uncapped', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  // A READ-ONLY counter, holding a valid record for a DIFFERENT turn: it reads cleanly and says
  // zero blocks spent on this turn, so the judge is reached and a block is decided — and then the
  // write fails with EACCES. The audit log beside it is still writable, so the log is the evidence
  // this failed open at the counter write rather than anywhere earlier.
  const counter = join(dir, 'early-stop-es-nocounter.json')
  writeFileSync(counter, JSON.stringify({ turn: 'some-older-turn', blocks: 1 }))
  chmodSync(counter, 0o444)
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-nocounter', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('counter unwritable')
}, 30000)

/**
 * The ENOENT distinction, which is the whole reason the counter read is not a bare try/catch.
 *
 * Absent means "no block spent yet" and is safe to block on, because the write that follows records
 * it. Present-but-unreadable means the cap is ALREADY broken: treating it as zero would block, fail
 * to learn anything, and read zero again at the next stop — the 2,2,2,2,2,2 loop
 * teammate-idle-report-check.sh measured. Each case below answers 0.99, so an allow can only come
 * from the counter, never from a lenient judge.
 */
test('a counter that EXISTS but cannot be parsed fails open', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  writeFileSync(join(dir, 'early-stop-es-garbage.json'), 'this is not json{{{')
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-garbage', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('counter unreadable')
}, 30000)

test('a counter that EXISTS but cannot be READ fails open', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  // A DIRECTORY at the counter path: readFileSync raises EISDIR, which is not ENOENT.
  mkdirSync(join(dir, 'early-stop-es-unreadable.json'))
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-unreadable', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('counter unreadable')
}, 30000)

test('an ABSENT counter is the only read that counts as zero blocks: it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-absent', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
  expect(JSON.parse(readFileSync(join(dir, 'early-stop-es-absent.json'), 'utf8')))
    .toEqual({ turn: 'turn-1', blocks: 1 })
}, 30000)

test('a TMPDIR that does not exist survives: no counter, no audit, still an allow', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const r = runHook(
    childEnv(dir, { ...decisionsAt(port), TMPDIR: join(dir, 'no', 'such', 'dir') }),
    stopPayload('es-notmp', transcript),
  )
  srv.kill()
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
}, 30000)

// ------------------------------------------------------------------------------ the audit

test('every decision writes one audit line: session, turn, p, verdict', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  runHook(childEnv(dir, decisionsAt(port)), stopPayload('es-audit', transcript))
  srv.kill()
  const lines = readFileSync(join(dir, 'early-stop.log'), 'utf8').trim().split('\n')
  expect(lines.length).toBe(1)
  const f = lines[0].split('\t')
  expect(f[1]).toBe('es-audit')
  expect(f[2]).toBe('turn-1')
  expect(f[3]).toBe('99')
  expect(f[4]).toBe('block')
}, 30000)

// ------------------------------------------------------------------------------- the wiring

test('registered in hooks.json under Stop, after work-hold.ts, with a 20 s timeout', () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
  const commands: string[] = []
  let entry: { command: string; timeout?: number } | undefined
  for (const group of cfg.hooks.Stop ?? []) {
    for (const h of group.hooks ?? []) {
      commands.push(h.command)
      if (h.command.includes('early-stop.ts')) entry = h
    }
  }
  expect(entry, 'early-stop.ts is not wired under Stop').toBeDefined()
  expect(entry!.command).toBe('bun ${CLAUDE_PLUGIN_ROOT}/hooks/early-stop.ts')
  expect(entry!.timeout).toBe(20)
  const iHold = commands.findIndex((c) => c.includes('work-hold.ts'))
  const iEarly = commands.findIndex((c) => c.includes('early-stop.ts'))
  expect(iHold).toBeGreaterThanOrEqual(0)
  expect(iEarly).toBeGreaterThan(iHold)
})

// ------------------------------------------------- owned runs the watcher will wake the session for

/** A fake `claude` binary: the hook reads the version from `$CLAUDE_CODE_EXECPATH --version`. */
function fakeClaude(dir: string, version: string): string {
  const bin = join(dir, `claude-${version}`)
  mkdirSync(bin, { recursive: true })
  const exe = join(bin, 'claude')
  writeFileSync(exe, `#!/bin/sh\necho '${version} (Claude Code)'\n`)
  chmodSync(exe, 0o755)
  return exe
}

/** One farm.sh-shaped event file for `pid` under `<dir>/farm-events/<session>`. */
function farmEvents(dir: string, session: string, pid: number, lines: string[]): void {
  const d = join(dir, 'farm-events', session)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${pid}.ndjson`), lines.join('\n') + '\n')
}

/** What a ticking watcher leaves in the session's event directory: epoch seconds, `ageS` ago. */
function beacon(dir: string, session: string, ageS = 0): void {
  const d = join(dir, 'farm-events', session)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'watcher.alive'), String(Math.floor(Date.now() / 1000) - ageS))
}

const START = (label: string) => `farm: START ${label} t=${Math.floor(Date.now() / 1000)} cwd=/x`

/** A pid that has exited: the child is reaped by spawnSync before it returns. */
function deadPid(): number {
  return Bun.spawnSync(['true'], { timeout: 5000 }).pid
}

function interactiveEnv(dir: string, port: number, extra: Record<string, string> = {}) {
  return childEnv(dir, {
    ...decisionsAt(port),
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_EXECPATH: fakeClaude(dir, '2.1.287'),
    ...extra,
  })
}

test('a LIVE owned run with a FRESH watcher beacon ALLOWS: the watcher wakes it', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  // The test runner's own pid: alive for as long as the hook runs.
  farmEvents(dir, 'es-live', process.pid, [START('alpha')])
  beacon(dir, 'es-live')
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-live', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('owned runs live, the watcher wakes the session: alpha')
}, 30000)

test('a FINISHED owned run (DONE line) leaves the judge in charge: it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  farmEvents(dir, 'es-done', process.pid, [START('alpha'), 'farm: DONE alpha ok rc=0'])
  beacon(dir, 'es-done')
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-done', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
}, 30000)

test('a GONE owned run (no DONE, pid dead) leaves the judge in charge: it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  farmEvents(dir, 'es-gone', deadPid(), [START('alpha')])
  beacon(dir, 'es-gone')
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-gone', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
}, 30000)

test("ANOTHER session's live run does not count: it BLOCKS", async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  farmEvents(dir, 'some-other-session', process.pid, [START('theirs')])
  beacon(dir, 'es-mine')
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-mine', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
}, 30000)

test('a LIVE hand-redispatched work round after its loop ENDED ALLOWS: the watcher wakes it, not the dead loop', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  const R = join(dir, 'proj', '.work', '1015-x')
  const now = Math.floor(Date.now() / 1000)
  // Round 1's loop: started two hours ago, ended "DONE rc=2" an hour ago (its event file's mtime).
  const loopPid = deadPid()
  farmEvents(dir, 'es-redispatch', loopPid, [`farm: START work-loop cwd=/x out=${R}/loop.exit expect=1 t=${now - 7200}`, 'farm: DONE work-loop rc=2'])
  utimesSync(join(dir, 'farm-events', 'es-redispatch', `${loopPid}.ndjson`), now - 3600, now - 3600)
  // Round 2, dispatched by hand after the loop had ended, still running (the test runner's own pid).
  farmEvents(dir, 'es-redispatch', process.pid, [`farm: START work-round cwd=/x out=${R}/result.json expect=1 t=${now - 60}`])
  beacon(dir, 'es-redispatch')
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-redispatch', transcript))
  srv.kill()
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('owned runs live, the watcher wakes the session: work-round')
}, 30000)

test('HEADLESS (entrypoint sdk-cli) with a live owned run: no watcher, so it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  farmEvents(dir, 'es-headless', process.pid, [START('alpha')])
  const r = runHook(interactiveEnv(dir, port, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), stopPayload('es-headless', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
}, 30000)

test('a STALE beacon (the watcher stopped ticking) leaves the judge in charge: it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  farmEvents(dir, 'es-stale', process.pid, [START('alpha')])
  beacon(dir, 'es-stale', 61)
  const r = runHook(interactiveEnv(dir, port), stopPayload('es-stale', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
}, 30000)

// The secreg session e3b75752 (2026-10-02): interactive, Claude Code 2.1.287, its notes repair
// 1002-notes-18-repair-b live — and NO beacon, because Claude Code served its hooks-modules rollout
// switch off and loaded no mod: no watcher, so nothing would wake it. The lines are its event files
// 2692394/2692410/2693151 verbatim, with the run dir moved into the fixture and t= made recent.
test('secreg e3b75752: live owned runs on 2.1.287 but NO beacon (mods never loaded): it BLOCKS', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = judgedFixture()
  const R = join(dir, 'craft', '1002-notes-18-repair-b')
  const t = Math.floor(Date.now() / 1000) - 120
  const S = 'e3b75752-8459-4201-8118-4b52c8e0bc9c'
  farmEvents(dir, S, process.pid, [
    `farm: START work-round cwd=/home/eh/areas/secreg out=${R}/result.json expect=1 t=${t}`,
    `farm: CLAIM work-round path=${R}/result.json `,
  ])
  farmEvents(dir, S, process.ppid, [
    `farm: START work-loop cwd=/home/eh/areas/secreg out=${R}/loop.exit expect=1 t=${t + 2}`,
  ])
  const r = runHook(interactiveEnv(dir, port), stopPayload(S, transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain('the watcher wakes the session')
}, 30000)

// ---- the judge input: the standing mandate and the heartbeat fact (no network) ----

const entry = (o: Record<string, unknown>) => JSON.stringify(o)
const human = (uuid: string, text: string, ts: string, extra: Record<string, unknown> = {}) =>
  entry({ type: 'user', uuid, timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: text }, ...extra })
const wake = (uuid: string, text: string, ts: string) =>
  entry({ type: 'user', uuid, timestamp: ts, origin: { kind: 'plugin', name: 'workflows' }, message: { role: 'user', content: text } })
const tick = (uuid: string, ts: string) =>
  entry({ type: 'user', uuid, timestamp: ts, isMeta: true, turnOrigin: 'scheduled', message: { role: 'user', content: 'and? (work run x)' } })
const toolResult = (ts: string, text: string) =>
  entry({ type: 'user', timestamp: ts, toolUseResult: { id: 'x' }, message: { role: 'user', content: [{ type: 'tool_result', content: text }] } })

const MANDATE = "I'm gonna go to bed. Just do whatever you think is best, don't ask me questions."
const NY = 'America/New_York'

test('mandate selection skips ticks, plugin wakes, task notifications and relays: the typed standing message wins', () => {
  const t = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    human('u2', 'and? (grind scratch/x)', '2026-10-07T02:00:00.000Z'),
    tick('u3', '2026-10-07T03:00:00.000Z'),
    wake('u4', 'The workflows plugin sent a message:\ngrind loop x finished', '2026-10-07T04:00:00.000Z'),
    entry({ type: 'user', uuid: 'u5', timestamp: '2026-10-07T05:00:00.000Z', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>b</task-id>' } }),
    entry({ type: 'user', uuid: 'u6', timestamp: '2026-10-07T06:00:00.000Z', message: { role: 'user', content: '<bash-stdout>do whatever you think</bash-stdout>' } }),
  ].join('\n')
  const c = judgeContext(t)
  expect(c.standing).toBe(MANDATE)
  expect(c.latestTyped).toBeNull() // the only typed message IS the mandate
  expect(latestUserTurn(t)?.marker).toBe('u6') // the cap's turn key is untouched by this change
  expect(c.hoursSinceTyped).toBeCloseTo(5, 1)
})

test('a later typed message ends the older mandate: the user is back, and it shows as the latest typed message', () => {
  const t = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    human('u2', 'why is the figure jagged', '2026-10-07T09:00:00.000Z'),
    wake('u3', 'The workflows plugin sent a message:\nrun done', '2026-10-07T09:30:00.000Z'),
  ].join('\n')
  const c = judgeContext(t, null, NY)
  expect(c.standing).toBeNull()
  expect(c.latestTyped).toBe('why is the figure jagged')
  const s = judgeState('The workflows plugin sent a message:\nrun done', 'Nothing left.', c)
  expect(s).not.toContain('STANDING MANDATE')
  expect(s).toContain('why is the figure jagged')
  expect(s.indexOf('LATEST TYPED MESSAGE')).toBeLessThan(s.indexOf('NEWEST REQUEST'))
  expect(s.indexOf('NEWEST REQUEST')).toBeLessThan(s.indexOf("FINAL MESSAGE"))
})

test('a later typed message that is itself a mandate keeps one in force', () => {
  const again = 'going to bed again, work autonomously'
  const t = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    human('u2', again, '2026-10-07T02:00:00.000Z'),
    wake('u3', 'The workflows plugin sent a message:\nrun done', '2026-10-07T03:00:00.000Z'),
  ].join('\n')
  expect(judgeContext(t, null, NY).standing).toBe(again)
})

test('no standing instruction anywhere: no mandate section, the latest typed message still shows', () => {
  const c = judgeContext(human('u1', 'fix the parser', '2026-10-07T01:00:00.000Z'))
  expect(c.standing).toBeNull()
  expect(c.latestTyped).toBe('fix the parser')
  expect(judgeState('fix the parser', 'done', c)).not.toContain('STANDING MANDATE')
})

test('typedByHuman: the origin tag decides, text shape only when the tag is absent', () => {
  expect(typedByHuman({ origin: { kind: 'human' } }, 'hello')).toBe(true)
  expect(typedByHuman({ origin: { kind: 'plugin' } }, 'hello')).toBe(false)
  expect(typedByHuman({ origin: { kind: 'human' } }, 'and? (work run x)')).toBe(false)
  expect(typedByHuman({}, '<task-notification>\n<task-id>')).toBe(false)
  expect(typedByHuman({}, 'plain old transcript line')).toBe(true)
  expect(typedByHuman({ promptSource: 'sdk', turnOrigin: 'sdk' }, 'headless prompt')).toBe(false)
})

const cronCreate = (id: string, ts: string) =>
  toolResult(ts, `Scheduled recurring job ${id} (Every hour at :07). Session-only (not written to disk, dies when Claude exits).`)
const cronDelete = (id: string, ts: string) => toolResult(ts, `Cancelled job ${id}.`)

test('heartbeat cron: alive = created minus cancelled; a refused delete leaves it alive', () => {
  const base = [human('u1', MANDATE, '2026-10-07T01:00:00.000Z'), cronCreate('aaaa1111', '2026-10-07T01:01:00.000Z')]
  expect(judgeContext(base.join('\n')).heartbeatAlive).toBe(true)
  const refused = toolResult('2026-10-07T02:00:00.000Z', 'PreToolUse:CronDelete hook error: A hold is ARMED')
  expect(judgeContext([...base, refused].join('\n')).heartbeatAlive).toBe(true)
  expect(judgeContext([...base, cronDelete('aaaa1111', '2026-10-07T02:00:00.000Z')].join('\n')).heartbeatAlive).toBe(false)
  expect(judgeContext(human('u1', 'hi', '2026-10-07T01:00:00.000Z')).heartbeatAlive).toBe(false)
})

test('a replaced heartbeat stays alive; deleting only the new one does not', () => {
  const t = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    cronCreate('aaaa1111', '2026-10-07T01:01:00.000Z'),
    cronCreate('bbbb2222', '2026-10-07T02:01:00.000Z'),
    cronDelete('aaaa1111', '2026-10-07T02:01:05.000Z'),
  ].join('\n')
  expect(judgeContext(t).heartbeatAlive).toBe(true)
  expect(judgeContext(`${t}\n${cronDelete('bbbb2222', '2026-10-07T03:00:00.000Z')}`).heartbeatAlive).toBe(false)
})

test('deletedThisTurn is true only for a delete AFTER the turn request', () => {
  const before = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    cronCreate('aaaa1111', '2026-10-07T01:01:00.000Z'),
    cronDelete('aaaa1111', '2026-10-07T01:02:00.000Z'),
    wake('u2', 'The workflows plugin sent a message:\nrun done', '2026-10-07T03:00:00.000Z'),
  ].join('\n')
  expect(judgeContext(before).deletedThisTurn).toBe(false)
  const during = [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    cronCreate('aaaa1111', '2026-10-07T01:01:00.000Z'),
    wake('u2', 'The workflows plugin sent a message:\nrun done', '2026-10-07T03:00:00.000Z'),
    cronDelete('aaaa1111', '2026-10-07T03:01:00.000Z'),
  ].join('\n')
  const c = judgeContext(during)
  expect(c.deletedThisTurn).toBe(true)
  expect(c.heartbeatAlive).toBe(false)
  const s = judgeState('x', 'y', c)
  expect(s).toContain('NOT alive')
  expect(s).toContain('DELETED a cron job')
})

test('the judge input is bounded and the instructions keep the four ways and the exemptions', () => {
  const long = 'do whatever you think. ' + 'x'.repeat(20000)
  const s = judgeState('r'.repeat(20000), 'm'.repeat(20000), judgeContext(human('u1', long, '2026-10-07T01:00:00.000Z')))
  expect(s.length).toBeLessThan(2000 + 4000 + 1500 + 600 + 1000)
  for (const phrase of ['(1) a summary', '(4) stopping because', 'genuinely blocking question', 'AskUserQuestion hand-off', 'STANDING MANDATE'])
    expect(INSTRUCTIONS).toContain(phrase)
})

// ---- the bar and the deterministic leg: a stop that leaves no wake under a standing mandate ----

test('the threshold default is 0.8', () => {
  expect(DEFAULT_THRESHOLD).toBe(0.8)
})

/** A transcript whose typed mandate is followed by `extra` entries, then a plugin wake that started this turn. */
function mandateSession(extra: string[] = []) {
  const dir = mkTmp('earlystop-leg-')
  const path = join(dir, 'transcript.jsonl')
  writeFileSync(path, [
    human('u1', MANDATE, '2026-10-07T01:00:00.000Z'),
    ...extra,
    wake('u2', 'The workflows plugin sent a message:\nfarm run x finished', '2026-10-07T06:00:00.000Z'),
  ].join('\n') + '\n')
  return { dir, transcript: path }
}

const LEG_LOG = 'no wake under mandate'

test('leg fires: mandate, no heartbeat, no owned run -> BLOCK before the judge, logged with its own prefix', () => {
  const { dir, transcript } = mandateSession()
  const r = runHook(childEnv(dir, DEAD), stopPayload('leg-fire', transcript, 'All done, nothing is running.'))
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('no wake left')
  expect(r.out).toContain('CronCreate')
  const log = readFileSync(join(dir, 'early-stop.log'), 'utf8')
  expect(log).toContain(LEG_LOG)
  expect(log).not.toContain('judge unavailable')
}, 30000)

test('leg counts toward the same cap: two blocks per user turn, then the third stop is allowed', () => {
  const { dir, transcript } = mandateSession()
  const env = childEnv(dir, DEAD)
  const outs = [1, 2, 3].map(() => runHook(env, stopPayload('leg-cap', transcript)).out)
  expect(outs[0]).toContain('"decision":"block"')
  expect(outs[1]).toContain('"decision":"block"')
  expect(outs[2]).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('cap: 2 blocks already this turn')
}, 60000)

test('leg stays quiet with a live heartbeat cron', () => {
  const { dir, transcript } = mandateSession([cronCreate('aaaa1111', '2026-10-07T01:01:00.000Z')])
  const r = runHook(childEnv(dir, DEAD), stopPayload('leg-cron', transcript))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
}, 30000)

test('leg stays quiet with no standing mandate', () => {
  const { dir, transcript } = fixture()
  const r = runHook(childEnv(dir, DEAD), stopPayload('leg-nomandate', transcript))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
}, 30000)

test('leg stays quiet with a live owned run: the watcher allows it earlier, and a beaconless run still counts', () => {
  const a = mandateSession()
  farmEvents(a.dir, 'leg-run', process.pid, [START('alpha')])
  beacon(a.dir, 'leg-run')
  const withWatcher = runHook(childEnv(a.dir, { ...DEAD, CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_EXECPATH: fakeClaude(a.dir, '2.1.287') }), stopPayload('leg-run', a.transcript))
  expect(withWatcher.out).toBe('')
  expect(readFileSync(join(a.dir, 'early-stop.log'), 'utf8')).toContain('owned runs live, the watcher wakes the session')

  const b = mandateSession()
  farmEvents(b.dir, 'leg-run2', process.pid, [START('beta')])
  const noWatcher = runHook(childEnv(b.dir, DEAD), stopPayload('leg-run2', b.transcript))
  expect(noWatcher.out).toBe('')
  expect(readFileSync(join(b.dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
}, 60000)

test('EARLY_STOP_HOOK=0 opts out of the leg too', () => {
  const { dir, transcript } = mandateSession()
  const r = runHook(childEnv(dir, { ...DEAD, EARLY_STOP_HOOK: '0' }), stopPayload('leg-optout', transcript))
  expect(r.out).toBe('')
}, 30000)

test('noWakeUnderMandate: the three facts, each one alone defeating it', () => {
  const ctx = judgeContext(human('u1', MANDATE, '2026-10-07T01:00:00.000Z'))
  expect(noWakeUnderMandate(ctx, [])).toBe(true)
  expect(noWakeUnderMandate(ctx, ['alpha'])).toBe(false)
  expect(noWakeUnderMandate({ ...ctx, heartbeatAlive: true }, [])).toBe(false)
  expect(noWakeUnderMandate({ ...ctx, monitorLive: true }, [])).toBe(false)
  expect(noWakeUnderMandate({ ...ctx, standing: null }, [])).toBe(false)
  expect(noWakeUnderMandate(undefined, [])).toBe(false)
})

test('a Monitor event in the last 45 minutes is a live wake; an older one is not', () => {
  const note = (ts: string) => entry({ type: 'user', uuid: 'n', timestamp: ts, origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<summary>Monitor event: "farm-out runs"</summary>\n<event>grind: ITER i=3</event>' } })
  const end = wake('w', 'The workflows plugin sent a message:\nx', '2026-10-07T06:00:00.000Z')
  const m = human('u1', MANDATE, '2026-10-07T01:00:00.000Z')
  expect(judgeContext([m, note('2026-10-07T05:40:00.000Z'), end].join('\n')).monitorLive).toBe(true)
  expect(judgeContext([m, note('2026-10-07T04:00:00.000Z'), end].join('\n')).monitorLive).toBe(false)
})

test('the mandate is a typed instruction: pasted prompts, relays and questions about a mandate are not one', () => {
  const at = '2026-10-07T01:00:00.000Z'
  expect(judgeContext(human('u1', '\n\n<pasted_content id="a">\nkeep going until it is done\n</pasted_content>', at)).standing).toBeNull()
  expect(judgeContext(human('u1', 'From the tools session: keep going, do whatever you think', at)).standing).toBeNull()
  expect(judgeContext(human('u1', 'did you use overnight autonomous?', at)).standing).toBeNull()
  expect(judgeContext(human('u1', 'ok i\'m going to bed work overnight autonomously', at)).standing).not.toBeNull()
})

test('an unpunctuated question about overnight mode is not a mandate', () => {
  const at = '2026-10-07T01:00:00.000Z'
  expect(judgeContext(human('u1', 'how do i activate overnight mode', at)).standing).toBeNull()
  expect(judgeContext(human('u1', 'did you use overnight autonomous', at)).standing).toBeNull()
  expect(judgeContext(human('u1', '  Can you work overnight', at)).standing).toBeNull()
  expect(judgeContext(human('u1', 'going to bed, work autonomously', at)).standing).not.toBeNull()
})

test('"do whatever…" and "do not ask…" are mandates, not questions', () => {
  const at = '2026-10-07T01:00:00.000Z'
  expect(judgeContext(human('u1', 'Do whatever you think is best, I\'m going to bed', at)).standing).not.toBeNull()
  expect(judgeContext(human('u1', 'do not ask questions, work overnight', at)).standing).not.toBeNull()
  expect(judgeContext(human('u1', 'do i need to work overnight', at)).standing).toBeNull()
})

test('only clear sign-off phrases set a standing mandate: talk about overnight mode and bare words do not', () => {
  const at = '2026-10-07T01:00:00.000Z'
  for (const t of [
    'i mean i could just have a skill called overnight that i invoke myself',
    'and that has trigger words',
    'the overnight cron stopped',
    'keep going',
    'make it autonomous',
  ]) expect(judgeContext(human('u1', t, at)).standing).toBeNull()
})

test('every incident mandate text from the calibration set is still a mandate, plus the canonical sign-offs', () => {
  const at = '2026-10-07T01:00:00.000Z'
  // the nine incident mandates in the (now local-only) calibration set reduce to these two texts
  const texts = [
    'need you to work autonomously since i am going to bed, so don\'t askquestions, just go with the recommended route, but make sure you are regularly making commits so we have checkpoints',
    'ok i\'m going to bed work overnight autonomously subject to a $50 gemini spend cap',
  ]
  for (const t of [...texts, "Grind away I'm going to bed", "Do whatever you think is best, I'm going to bed", 'do not ask questions, work overnight'])
    expect(judgeContext(human('u1', t, at)).standing).not.toBeNull()
})

test('an armed overnight hold is a mandate in force: its goal stands in, and a typed mandate still wins', () => {
  const at = '2026-10-07T01:00:00.000Z'
  expect(judgeContext(human('u1', 'fix the parser', at), 'ship the parser').standing).toBe('ship the parser')
  expect(judgeContext(human('u1', MANDATE, at), 'ship the parser').standing).toBe(MANDATE)
  expect(afkHoldGoal('no-such-session-for-hold')).toBeNull()
})

// ---- an armed afk hold: work-hold.ts never blocks a check-less one, so this hook speaks for it ----

/** What arm.sh writes: a check-less afk hold, in the hook's TMPDIR. */
function afkHoldFile(dir: string, sid: string, extra: Record<string, unknown> = {}) {
  writeFileSync(join(dir, `work-hold-${sid}.json`), JSON.stringify({
    check: '', goal: 'Afk mandate: ship the parser.', origin: 'afk',
    startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 600, maxRounds: 1500, rounds: 0, ...extra,
  }))
}

test('afk hold, no wake left: the no-wake block sends questions to the morning report, not AskUserQuestion', () => {
  const { dir, transcript } = mandateSession()
  afkHoldFile(dir, 'afk-nowake')
  const r = runHook(childEnv(dir, DEAD), stopPayload('afk-nowake', transcript, 'All done, nothing is running.'))
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('morning report')
  expect(r.out).toContain('do not use AskUserQuestion until the ceiling')
  expect(r.out).not.toContain('ask with AskUserQuestion')
}, 30000)

test('afk hold, judged early stop: the afk BLOCK_REASON variant', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  // A live heartbeat, so the no-wake leg stays quiet and the judge is asked.
  const { dir, transcript } = mandateSession([cronCreate('bbbb2222', '2026-10-07T01:01:00.000Z')])
  afkHoldFile(dir, 'afk-judged')
  const r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('afk-judged', transcript))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('Do not end a turn while work the user asked for is still owed')
  expect(r.out).toContain('write the open questions into the morning report')
  expect(r.out).not.toContain('say what blocks and use AskUserQuestion')
}, 30000)

test('an afk hold past its ceiling, or with a check, still stands this hook down', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const past = fixture()
  afkHoldFile(past.dir, 'afk-past', { startedAt: Math.floor(Date.now() / 1000) - 7200, ceilingMinutes: 60 })
  const rPast = runHook(childEnv(past.dir, decisionsAt(port)), stopPayload('afk-past', past.transcript))
  const checked = fixture()
  afkHoldFile(checked.dir, 'afk-check', { check: 'bun test' })
  const rCheck = runHook(childEnv(checked.dir, decisionsAt(port)), stopPayload('afk-check', checked.transcript))
  srv.kill()
  expect(rPast.out).toBe('')
  expect(rCheck.out).toBe('')
  expect(readFileSync(join(past.dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
  expect(readFileSync(join(checked.dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
}, 30000)

// ---- an afk hold queued behind a borrowed work-run hold (nevada e83fb488, 2026-10-08) ----

const HOLD_SH = join(ROOT, 'skills/work/scripts/work-hold.sh')
const ARM_SH = join(ROOT, 'skills/afk/scripts/arm.sh')
const WORK_HOLD = join(ROOT, 'hooks/work-hold.ts')

/** A work run with its verdict on disk, held by a non-afk hold whose check is `test -f <dir>/DONE`. */
function borrowedHold(dir: string, sid: string) {
  const run = join(dir, 'runs', '1007-nevada-otc')
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'args.json'), JSON.stringify({ planPath: '/plans/otc.md' }))
  writeFileSync(join(run, 'result.json'), '{"overallPass":true}')
  const env = { ...childEnv(dir), CLAUDE_CODE_SESSION_ID: sid, WORK_HOLD_COMPACT_WINDOW: '0' }
  const sh = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(['bash', ...args], { env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 })
  expect(sh([HOLD_SH, `test -f ${join(dir, 'DONE')}`, '--run', run, '--minutes', '600']).exitCode).toBe(0)
  const now = new Date()
  const armed = sh([ARM_SH, sid, 'ship the parser'], { AFK_NOW: `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}` })
  expect(armed.stdout.toString()).toContain('queued behind')
  return { run, env }
}

test('(c) a non-afk hold on top with an afk hold queued: this hook stands down, and the queued mandate is recognised', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = mandateSession([cronCreate('cccc3333', '2026-10-07T01:01:00.000Z')])
  let run = ''
  let r: ReturnType<typeof runHook>
  try {
    run = borrowedHold(dir, 'afk-queued').run
    r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('afk-queued', transcript))
  } finally {
    srv.kill()
  }
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
  expect(JSON.parse(readFileSync(join(dir, 'work-hold-afk-queued.json'), 'utf8')).run).toBe(run)
  const prev = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    const a = afkHold('afk-queued')
    expect(a?.goal).toContain('Afk mandate: ship the parser.')
    expect(a?.silent).toBe(false)
    // A queued afk hold past its own ceiling is no mandate.
    expect(afkHold('afk-queued', Math.floor(Date.now() / 1000) + 25 * 3600)).toBeNull()
  } finally {
    process.env.TMPDIR = prev
  }
}, 60000)

test('(d) after the borrowed hold releases, the promoted afk hold makes this hook use AFK_BLOCK_REASON', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = mandateSession([cronCreate('dddd4444', '2026-10-07T01:01:00.000Z')])
  let r: ReturnType<typeof runHook>
  try {
    const { env } = borrowedHold(dir, 'afk-promoted')
    writeFileSync(join(dir, 'DONE'), '')
    const rel = Bun.spawnSync(['bun', WORK_HOLD], {
      env, stdin: Buffer.from(JSON.stringify({ session_id: 'afk-promoted' })), stdout: 'pipe', stderr: 'pipe', timeout: 60_000,
    })
    expect(rel.stdout.toString().trim()).toBe('')
    expect(JSON.parse(readFileSync(join(dir, 'work-hold-afk-promoted.json'), 'utf8')).origin).toBe('afk')
    r = runHook(childEnv(dir, decisionsAt(port)), stopPayload('afk-promoted', transcript))
  } finally {
    srv.kill()
  }
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('write the open questions into the morning report')
  expect(r.out).not.toContain('say what blocks and use AskUserQuestion')
}, 120_000)

// ---- a typed mandate lapses: the user typed again, or its afk ceiling passed (23a5bbb6, 2026-10-08) ----

/** The 23a5bbb6 shape: signed off 2026-10-06 23:30 EDT, then two days of interactive typing, no heartbeat. */
const STALE_MANDATE = "ok i'm going to bed work overnight autonomously subject to a $50 gemini spend cap"

function staleSession(lines: string[]) {
  const dir = mkTmp('earlystop-stale-')
  const path = join(dir, 'transcript.jsonl')
  writeFileSync(path, lines.join('\n') + '\n')
  return { dir, transcript: path, env: { ...childEnv(dir, DEAD), TZ: NY } }
}

test('regression 23a5bbb6: a mandate typed 2026-10-06 23:30 with typed messages on 10-07 and 10-08 is not live -> ALLOW', () => {
  const lines = [
    human('u1', STALE_MANDATE, '2026-10-07T03:30:00.000Z'),
    wake('u2', 'The workflows plugin sent a message:\nfarm run x finished', '2026-10-07T06:00:00.000Z'),
    human('u3', "let's do a pre-post 2008 binscatter with a linear regression line (mean)", '2026-10-07T18:05:00.000Z'),
    human('u4', 'now the same figure by size tercile', '2026-10-08T14:00:00.000Z'),
    wake('u5', 'The workflows plugin sent a message:\nfarm run y finished', '2026-10-08T15:00:00.000Z'),
  ]
  expect(judgeContext(lines.join('\n'), null, NY).standing).toBeNull()
  const { dir, transcript, env } = staleSession(lines)
  const r = runHook(env, stopPayload('stale-regress', transcript, 'All done, nothing is running.'))
  expect(r.out).toBe('')
  const log = readFileSync(join(dir, 'early-stop.log'), 'utf8')
  expect(log).not.toContain(LEG_LOG)
  expect(log.toLowerCase()).toContain('no mandate')
}, 30000)

test('twin: a mandate typed 30 minutes ago, nothing typed since, no heartbeat -> still BLOCKS', () => {
  const now = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const { dir, transcript, env } = staleSession([
    human('u1', STALE_MANDATE, iso(now - 30 * 60_000)),
    wake('u2', 'The workflows plugin sent a message:\nfarm run x finished', iso(now)),
  ])
  const r = runHook(env, stopPayload('stale-twin', transcript, 'All done, nothing is running.'))
  expect(r.out).toContain('"decision":"block"')
  expect(JSON.parse(r.out).reason).toBe(NO_WAKE_REASON)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(LEG_LOG)
}, 30000)

test('ceiling: a mandate with nothing typed since, evaluated after the next 09:00 -> ALLOW; just before it, live', () => {
  const at = (end: string) => [
    human('u1', STALE_MANDATE, '2026-10-07T03:30:00.000Z'),
    wake('u2', 'The workflows plugin sent a message:\nfarm run x finished', end),
  ]
  expect(judgeContext(at('2026-10-07T12:59:00.000Z').join('\n'), null, NY).standing).toBe(STALE_MANDATE)
  expect(judgeContext(at('2026-10-07T13:00:00.000Z').join('\n'), null, NY).standing).toBeNull()
  const { dir, transcript, env } = staleSession(at('2026-10-07T13:30:00.000Z'))
  const r = runHook(env, stopPayload('stale-ceiling', transcript, 'All done, nothing is running.'))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
}, 30000)

test('an armed afk hold still stands in when the typed mandate has lapsed', () => {
  const t = [
    human('u1', STALE_MANDATE, '2026-10-07T03:30:00.000Z'),
    human('u2', 'thanks', '2026-10-07T12:00:00.000Z'),
  ].join('\n')
  expect(judgeContext(t, 'Afk mandate: ship it.', NY).standing).toBe('Afk mandate: ship it.')
})

test('mandateCeilingMs agrees with arm.sh minute for minute, across the 05:00, 09:00 and 18:00 edges', () => {
  for (const hhmm of ['23:30', '00:10', '04:59', '05:30', '08:30', '08:59', '09:00', '12:00', '17:45', '18:00', '21:15']) {
    const dir = mkTmp('earlystop-arm-')
    const sid = `arm-${hhmm.replace(':', '')}`
    const p = Bun.spawnSync(['bash', ARM_SH, sid, 'x'], {
      env: { ...childEnv(dir), CLAUDE_CODE_SESSION_ID: sid, AFK_NOW: hhmm, AFK_STRICT: '1' }, stdout: 'pipe', stderr: 'pipe', timeout: 60_000,
    })
    expect(p.exitCode).toBe(0)
    const armed = JSON.parse(readFileSync(join(dir, `work-hold-${sid}.json`), 'utf8')).ceilingMinutes
    const [h, m] = hhmm.split(':').map(Number)
    const typed = Date.UTC(2026, 9, 7, h + 4, m) // EDT is UTC-4 on 2026-10-07
    expect([hhmm, (mandateCeilingMs(typed, NY) - typed) / 60_000]).toEqual([hhmm, armed])
  }
}, 660_000)

// ---- stale ticks: heartbeat ticks answered with "no change" (nevada e83fb488, 2026-10-12 13:09-16:50) ----

let sn = 0
const sAt = (min: number) => new Date(Date.parse('2026-10-12T17:00:00.000Z') + min * 60_000).toISOString()
/** A cron tick exactly as the harness records it: isMeta, turnOrigin scheduled, a scheduledTaskId. */
const sTick = (min: number, label = 'work run 1012-checks-residue') =>
  entry({ type: 'user', uuid: `t${sn++}`, timestamp: sAt(min), isMeta: true, turnOrigin: 'scheduled', promptSource: 'system',
    scheduledTaskId: '62a6ad78', message: { role: 'user', content: `and? (${label})` } })
/** One tool call and its result; `isError` marks the result failed. */
const sCall = (min: number, name: string, input: Record<string, unknown>, isError = false): string[] => {
  const id = `toolu_${sn++}`
  return [
    entry({ type: 'assistant', uuid: `a${sn++}`, timestamp: sAt(min), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }),
    entry({ type: 'user', uuid: `r${sn++}`, timestamp: sAt(min), toolUseResult: {},
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError }] } }),
  ]
}
const sSay = (min: number, text: string) =>
  entry({ type: 'assistant', uuid: `a${sn++}`, timestamp: sAt(min), message: { role: 'assistant', content: [{ type: 'text', text }] } })
const IDLE_SAY = "No change since the last check. Workflows main still has the other session's 26 uncommitted files."
/** One tick answered the way the incident answered them: read-only looks, then "no change". */
const idleTurn = (min: number): string[] => [
  sTick(min),
  ...sCall(min + 0.1, 'Bash', { command: 'git -C ~/projects/workflows status --short | wc -l; git -C ~/projects/workflows log --oneline -1; date' }),
  ...sCall(min + 0.2, 'Bash', { command: 'ls -la ~/projects/workflows/.work && rg -n merge notes.md && cat report.md' }),
  ...sCall(min + 0.3, 'Read', { file_path: '/home/eh/projects/workflows/CHANGELOG.md' }),
  sSay(min + 0.4, IDLE_SAY),
]
const REQUEST = human('h0', 'Merge then disarm', sAt(-10))

function staleTicks(lines: string[]) {
  const dir = mkTmp('earlystop-stale-')
  const path = join(dir, 'transcript.jsonl')
  writeFileSync(path, [REQUEST, ...lines].join('\n') + '\n')
  return { dir, transcript: path }
}
const STALE_LOG = 'stale ticks'

test('stale ticks: K is two', () => {
  expect(STALE_TICKS).toBe(2)
})

test('(a) two trailing ticks answered only with read-only calls BLOCK, before the judge, with the stale-tick reason', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  const r = runHook(childEnv(dir, DEAD), stopPayload('st-a', transcript, IDLE_SAY))
  expect(r.out).toContain('"decision":"block"')
  const reason = JSON.parse(r.out).reason as string
  expect(reason).toContain('2 heartbeat ticks in a row')
  expect(reason).toContain('agent-msg list')
  expect(reason).toContain('agent-msg send --as-user')
  expect(reason).toContain('"No change" is not an answer')
  expect(reason).toContain('AskUserQuestion')
  // The order the reason must keep: count, then test the blocker, then act, then ask.
  const at = (s: string) => reason.indexOf(s)
  expect(at('in a row')).toBeLessThan(at('agent-msg list'))
  expect(at('agent-msg list')).toBeLessThan(at('--as-user'))
  expect(at('--as-user')).toBeLessThan(at('AskUserQuestion'))
  const log = readFileSync(join(dir, 'early-stop.log'), 'utf8')
  expect(log).toContain(STALE_LOG)
  expect(log).not.toContain('judge unavailable')
}, 30000)

test('(a) idleTicks counts the trailing run and names the current tick', () => {
  const lines = [REQUEST, ...idleTurn(9), ...idleTurn(26), ...idleTurn(50)]
  const got = idleTicks(lines.join('\n'))
  expect(got.run).toBe(3)
  expect(got.tick).toBe(JSON.parse(lines.filter((l) => l.includes('"turnOrigin":"scheduled"')).at(-1)!).uuid)
})

for (const [what, act] of [
  ['a commit', (m: number) => sCall(m, 'Bash', { command: 'git -C ~/projects/workflows commit -q -m "docs: report"' })],
  ['a merge', (m: number) => sCall(m, 'Bash', { command: 'cd ~/projects/workflows && git merge --ff-only chart-style-gate' })],
  ['a work dispatch', (m: number) => sCall(m, 'Bash', { command: 'bash ~/.claude/skills/workflows/skills/work/scripts/work-dispatch.sh /repo args.json' })],
  ['a work redispatch', (m: number) => sCall(m, 'Bash', { command: 'work-redispatch.sh /repo/.work/1012-x' })],
  ['a farm dispatch', (m: number) => sCall(m, 'Bash', { command: 'bash farm.sh --tasks /tmp/tasks.json --provider gemini' })],
  ['a setsid launch', (m: number) => sCall(m, 'Bash', { command: 'setsid nohup bun run.ts > log 2>&1 &' })],
  ['an agent-msg send', (m: number) => sCall(m, 'Bash', { command: 'agent-msg send --as-user f488bb95 "commit your finished work"' })],
  ['a kill', (m: number) => sCall(m, 'Bash', { command: 'kill 4242' })],
  ['an Edit', (m: number) => sCall(m, 'Edit', { file_path: '/repo/x.md', old_string: 'a', new_string: 'b' })],
  ['a Write', (m: number) => sCall(m, 'Write', { file_path: '/repo/x.md', content: 'b' })],
  ['a CronCreate', (m: number) => sCall(m, 'CronCreate', { cron: '7 * * * *', prompt: 'and? (x)' })],
  ['an answered AskUserQuestion', (m: number) => sCall(m, 'AskUserQuestion', { questions: [] })],
] as const) {
  test(`(b) a tick whose turn made ${what} does not block`, () => {
    const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26).slice(0, -1), ...act(26.35), sSay(26.4, IDLE_SAY)])
    const r = runHook(childEnv(dir, DEAD), stopPayload('st-b', transcript, IDLE_SAY))
    expect(r.out).toBe('')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
  }, 30000)
}

test('(b) an action on the PREVIOUS tick leaves a run of one: no block', () => {
  const jsonl = [REQUEST, ...idleTurn(9).slice(0, -1), ...sCall(9.35, 'Bash', { command: 'agent-msg send --as-user f488bb95 "commit"' }), ...idleTurn(26)].join('\n')
  expect(idleTicks(jsonl).run).toBe(1)
})

test('(b) a FAILED commit and an UNANSWERED AskUserQuestion change nothing: still idle', () => {
  const jsonl = [
    REQUEST, ...idleTurn(9),
    ...idleTurn(26).slice(0, -1),
    ...sCall(26.35, 'Bash', { command: 'git commit -m x' }, true),
    ...sCall(26.36, 'AskUserQuestion', { questions: [] }, true),
    sSay(26.4, IDLE_SAY),
  ].join('\n')
  expect(idleTicks(jsonl).run).toBe(2)
})

test('(b) read-only look-alikes are idle: git log --merges, git merge-base, an echoed word, agent-msg list', () => {
  const jsonl = [
    REQUEST, ...idleTurn(9), sTick(26),
    ...sCall(26.1, 'Bash', { command: 'git log --merges -3; git merge-base HEAD main; echo commit; agent-msg list' }),
    sSay(26.4, IDLE_SAY),
  ].join('\n')
  expect(idleTicks(jsonl).run).toBe(2)
})

test('(c) a single idle tick does not block', () => {
  const { dir, transcript } = staleTicks(idleTurn(9))
  const r = runHook(childEnv(dir, DEAD), stopPayload('st-c', transcript, IDLE_SAY))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
}, 30000)

test('(d) a live owned run is not idle: no block with the watcher, and none without it either', () => {
  const a = staleTicks([...idleTurn(9), ...idleTurn(26)])
  farmEvents(a.dir, 'st-d1', process.pid, [START('wf-merge')])
  beacon(a.dir, 'st-d1')
  expect(runHook(childEnv(a.dir, DEAD), stopPayload('st-d1', a.transcript, IDLE_SAY)).out).toBe('')
  expect(readFileSync(join(a.dir, 'early-stop.log'), 'utf8')).toContain('owned runs live, the watcher wakes the session')

  const b = staleTicks([...idleTurn(9), ...idleTurn(26)])
  farmEvents(b.dir, 'st-d2', process.pid, [START('wf-merge')])
  expect(runHook(childEnv(b.dir, DEAD), stopPayload('st-d2', b.transcript, IDLE_SAY)).out).toBe('')
  expect(readFileSync(join(b.dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
}, 60000)

test('(e) a genuine user turn between the ticks resets the run: no block', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), human('h1', "Why isn't it moving", sAt(20)), sSay(21, 'Checked.'), ...idleTurn(26)])
  const r = runHook(childEnv(dir, DEAD), stopPayload('st-e', transcript, IDLE_SAY))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
}, 30000)

test('(e) a plugin wake or task notification is news and resets too; hook feedback is neither a tick nor a reset', () => {
  const feedback = entry({ type: 'user', uuid: 'fb', timestamp: sAt(26.5), isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\nkeep going' } })
  expect(idleTicks([REQUEST, ...idleTurn(9), wake('w1', 'The workflows plugin sent a message:\nfarm run x finished: ok', sAt(15)), ...idleTurn(26)].join('\n')).run).toBe(1)
  expect(idleTicks([REQUEST, ...idleTurn(9), ...idleTurn(26), feedback, sSay(26.6, IDLE_SAY)].join('\n')).run).toBe(2)
  // The stop is in a typed turn, not a tick: nothing to count.
  expect(idleTicks([REQUEST, ...idleTurn(9), ...idleTurn(26), human('h2', 'and', sAt(40)), sSay(41, 'ok')].join('\n')).run).toBe(0)
})

test('only heartbeat ticks count: a self-contained scheduled job (f488bb95 "AFK re-audit (12h, read-only)") does not', () => {
  const audit = (min: number) => entry({ type: 'user', uuid: `t${sn++}`, timestamp: sAt(min), isMeta: true, turnOrigin: 'scheduled',
    scheduledTaskId: 'aud1', message: { role: 'user', content: 'AFK re-audit (12h, read-only). Find AFK sessions newer than the last audit report.' } })
  const auditTurn = (min: number) => [audit(min), ...sCall(min + 0.1, 'Bash', { command: 'fd -e jsonl . ~/.claude/projects' }), sSay(min + 0.2, 'No new AFK sessions.')]
  expect(idleTicks([REQUEST, ...auditTurn(9), ...auditTurn(26)].join('\n')).run).toBe(0)
  // Between two heartbeats it neither counts nor resets.
  expect(idleTicks([REQUEST, ...idleTurn(9), ...auditTurn(15), ...idleTurn(26)].join('\n')).run).toBe(2)
  // The d73a2eae shape: a heartbeat that names itself one.
  const hb = (min: number) => entry({ type: 'user', uuid: `t${sn++}`, timestamp: sAt(min), isMeta: true, turnOrigin: 'scheduled',
    message: { role: 'user', content: 'Overnight heartbeat (the user is asleep; standing authority from the user)' } })
  expect(idleTicks([REQUEST, hb(9), sSay(9.1, IDLE_SAY), hb(26), sSay(26.1, IDLE_SAY)].join('\n')).run).toBe(2)
})

test('a peer session message is news even though the harness marks it meta: it resets', () => {
  const peer = entry({ type: 'user', uuid: 'p1', timestamp: sAt(15), isMeta: true, origin: { kind: 'peer' },
    message: { role: 'user', content: 'Another Claude session sent a message:\ncommitted 79c3409c' } })
  expect(idleTicks([REQUEST, ...idleTurn(9), peer, ...idleTurn(26)].join('\n')).run).toBe(1)
})

test('cap: one stale block per tick, separate from the user-turn cap; the next idle tick blocks again', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  const env = childEnv(dir, DEAD)
  expect(runHook(env, stopPayload('st-cap', transcript, IDLE_SAY)).out).toContain('"decision":"block"')
  // The same tick again: the leg has spoken for it; the judge (unreachable here) is next.
  expect(runHook(env, stopPayload('st-cap', transcript, IDLE_SAY)).out).toBe('')
  const c = JSON.parse(readFileSync(join(dir, 'early-stop-st-cap.json'), 'utf8'))
  expect(c.blocks).toBe(0)
  expect(c.tickBlocks).toBe(1)
  writeFileSync(transcript, [REQUEST, ...idleTurn(9), ...idleTurn(26), ...idleTurn(50)].join('\n') + '\n')
  expect(runHook(env, stopPayload('st-cap', transcript, IDLE_SAY)).out).toContain('"decision":"block"')
  expect(JSON.parse(readFileSync(join(dir, 'early-stop-st-cap.json'), 'utf8')).tickBlocks).toBe(1)
}, 60000)

test('a spent user-turn cap does not silence the stale leg, and a stale block keeps that count', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  writeFileSync(join(dir, 'early-stop-st-keep.json'), JSON.stringify({ turn: 'h0', blocks: 2 }))
  expect(runHook(childEnv(dir, DEAD), stopPayload('st-keep', transcript, IDLE_SAY)).out).toContain('"decision":"block"')
  expect(JSON.parse(readFileSync(join(dir, 'early-stop-st-keep.json'), 'utf8'))).toMatchObject({ turn: 'h0', blocks: 2, tickBlocks: 1 })
}, 30000)

test('an UNREADABLE counter fails open for the stale leg too', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  writeFileSync(join(dir, 'early-stop-st-bad.json'), 'not json')
  expect(runHook(childEnv(dir, DEAD), stopPayload('st-bad', transcript, IDLE_SAY)).out).toBe('')
}, 30000)

test('an armed work-hold that speaks stands the stale leg down; FARM_OUT_CHILD and GRIND exempt it', () => {
  const a = staleTicks([...idleTurn(9), ...idleTurn(26)])
  writeFileSync(join(a.dir, 'work-hold-st-hold.json'), JSON.stringify({
    check: '', goal: 'merge the branches', startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 600, maxRounds: 10, rounds: 0,
  }))
  expect(runHook(childEnv(a.dir, DEAD), stopPayload('st-hold', a.transcript, IDLE_SAY)).out).toBe('')
  expect(readFileSync(join(a.dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')

  const b = staleTicks([...idleTurn(9), ...idleTurn(26)])
  expect(runHook(childEnv(b.dir, { ...DEAD, FARM_OUT_CHILD: '1' }), stopPayload('st-child', b.transcript, IDLE_SAY)).out).toBe('')
  expect(runHook(childEnv(b.dir, { ...DEAD, GRIND_ITERATION: '3' }), stopPayload('st-grind', b.transcript, IDLE_SAY)).out).toBe('')
}, 60000)

test('a silent afk hold: the stale leg speaks for it, and sends questions to the morning report', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  afkHoldFile(dir, 'st-afk')
  const r = runHook(childEnv(dir, DEAD), stopPayload('st-afk', transcript, IDLE_SAY))
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('2 heartbeat ticks in a row')
  expect(r.out).toContain('morning report')
  expect(r.out).not.toContain('ask the user with AskUserQuestion')
}, 30000)

// ---- hand-launched jobs: a setsid/nohup or run_in_background job the session started itself (e83fb488, 2026-10-10/11) ----

/** Minutes before now: these tests judge file mtimes against tick timestamps, so the ticks must be recent. */
const nAt = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString()
const nTick = (minAgo: number) =>
  entry({ type: 'user', uuid: `t${sn++}`, timestamp: nAt(minAgo), isMeta: true, turnOrigin: 'scheduled', promptSource: 'system',
    scheduledTaskId: '7c1e0d2a', message: { role: 'user', content: 'and? (reverse date-gap lookup)' } })
const nCall = (minAgo: number, input: Record<string, unknown>, result = 'ok'): string[] => {
  const id = `toolu_${sn++}`
  return [
    entry({ type: 'assistant', uuid: `a${sn++}`, timestamp: nAt(minAgo), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } }),
    entry({ type: 'user', uuid: `r${sn++}`, timestamp: nAt(minAgo), toolUseResult: {},
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: false }] } }),
  ]
}
const PROGRESS_SAY = 'No change: the lookup is at 501 of 1,028.'
const nIdle = (minAgo: number): string[] => [
  nTick(minAgo),
  ...nCall(minAgo - 0.1, { command: 'tail -1 lookup.log; date' }),
  entry({ type: 'assistant', uuid: `a${sn++}`, timestamp: nAt(minAgo - 0.2), message: { role: 'assistant', content: [{ type: 'text', text: PROGRESS_SAY }] } }),
]

/** A transcript: the typed request, the launch call in that turn, then two idle heartbeat ticks. */
function handSession(launch: string[]) {
  const dir = mkTmp('earlystop-hand-')
  const path = join(dir, 'transcript.jsonl')
  writeFileSync(path, [human('h0', 'run the reverse date-gap lookup overnight', nAt(60)), ...launch, ...nIdle(25), ...nIdle(2)].join('\n') + '\n')
  return { dir, transcript: path }
}

/** A real detached job (its own session, like setsid), carrying `session` the way every Bash tool process does. */
function spawnJob(argv: string[], out: string, session: string) {
  const fd = openSync(out, 'a')
  const p = spawn(argv[0], argv.slice(1), { detached: true, stdio: ['ignore', fd, fd], env: { ...HERMETIC_ENV, CLAUDE_CODE_SESSION_ID: session } })
  closeSync(fd)
  const exited = new Promise<void>((done) => p.once('exit', () => done()))
  p.unref()
  return { pid: p.pid!, exited, stop: () => { try { process.kill(-p.pid!, 'SIGKILL') } catch {} } }
}
/** Wait until the spawned job has exec'd (a forked child still reads as bun) before the hook samples it, then give its first rows `settle` ms. */
async function jobUp(job: { pid: number }, settle: number) {
  const self = readlinkSync('/proc/self/exe')
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    try { if (readlinkSync(`/proc/${job.pid}/exe`) !== self) break } catch {}
    await Bun.sleep(25)
  }
  await Bun.sleep(settle)
}
const old = (path: string) => { const t = new Date(Date.now() - 40 * 60_000); utimesSync(path, t, t) }
const LOOP = 'while :; do echo row; sleep 0.2; done'

test('hand job (a): a setsid job this session launched, alive and its log growing, exempts the stale leg', async () => {
  const s = 'hj-a'
  const pre = mkTmp('earlystop-hand-job-')
  const script = join(pre, 'run_batches.sh')
  const log = join(pre, 'driver.out')
  writeFileSync(script, LOOP + '\n')
  const { dir, transcript } = handSession(nCall(59, { command: `setsid nohup bash ${script} > ${log} 2>&1 < /dev/null &` }, ''))
  const job = spawnJob(['bash', script], log, s)
  try {
    await jobUp(job, 600)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
    expect(r.out).toBe('')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('hand job (a): a run_in_background job, alive and its task output growing, exempts the stale leg', async () => {
  const s = 'hj-a-bg'
  const pre = mkTmp('earlystop-hand-job-')
  const out = join(pre, 'bzz9.output')
  const launch = nCall(59, { command: LOOP, description: 'lookup', run_in_background: true },
    `Command running in background with ID: bzz9. Output is being written to: ${out}. You will be notified when it completes. To check interim output, use Read on that file path.`)
  const { dir, transcript } = handSession(launch)
  // The harness's own wrapper: a snapshot shell that evals the command as written.
  const wrapper = `source /nonexistent/shell-snapshots/snapshot-bash-0-test.sh 2>/dev/null || true && eval '${LOOP}' < /dev/null && pwd -P >| /dev/null`
  const job = spawnJob(['/usr/bin/bash', '-c', wrapper], out, s)
  try {
    await jobUp(job, 600)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
    expect(r.out).toBe('')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('hand job (a): the e83fb488 shape — redirect target stays empty, the job writes its own log — still exempts', async () => {
  const s = 'hj-a-fd'
  const pre = mkTmp('earlystop-hand-job-')
  const script = join(pre, 'run_batches.sh')
  const driver = join(pre, 'driver2.out')
  writeFileSync(script, `( ${LOOP} ) >> ${join(pre, 'lookup.log')} 2>&1\n`)
  const { dir, transcript } = handSession(nCall(59, { command: `D=${pre}; setsid nohup bash $D/run_batches.sh > $D/driver2.out 2>&1 < /dev/null & echo $! > $D/driver.pid` }, ''))
  const job = spawnJob(['bash', script], driver, s)
  try {
    await jobUp(job, 600)
    old(driver)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
    expect(r.out).toBe('')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(STALE_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('hand job (b): alive but its log unchanged since the previous tick is a hang: it BLOCKS', async () => {
  const s = 'hj-b'
  const pre = mkTmp('earlystop-hand-job-')
  const script = join(pre, 'run_batches.sh')
  const log = join(pre, 'driver.out')
  writeFileSync(script, 'sleep 60\n')
  const { dir, transcript } = handSession(nCall(59, { command: `setsid nohup bash ${script} > ${log} 2>&1 < /dev/null &` }, ''))
  const job = spawnJob(['bash', script], log, s)
  try {
    await jobUp(job, 300)
    old(log)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
    expect(r.out).toContain('"decision":"block"')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(STALE_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('hand job (b): a job launched since the previous tick whose output is still EMPTY has not progressed: it BLOCKS', async () => {
  // Live e83fb488 2026-10-12 21:23: the harness creates a background task's output file at launch, so a
  // silent `until test -s …; do sleep 30; done` waiter has a fresh mtime and 0 bytes.
  const s = 'hj-b-empty'
  const pre = mkTmp('earlystop-hand-job-')
  const wait = 'until test -s /nonexistent/report.md; do sleep 30; done; echo ready'
  const out = join(pre, 'b8copr096.output')
  const { dir, transcript } = handSession(nCall(59, { command: wait, run_in_background: true },
    `Command running in background with ID: b8copr096. Output is being written to: ${out}. You will be notified when it completes.`))
  const wrapper = `source /nonexistent/shell-snapshots/snapshot-bash-0-test.sh 2>/dev/null || true && eval '${wait}' < /dev/null && pwd -P >| /dev/null`
  const job = spawnJob(['/usr/bin/bash', '-c', wrapper], out, s)
  try {
    await jobUp(job, 300)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
    expect(r.out).toContain('"decision":"block"')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(STALE_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('hand job (c): the job exited — a fresh log is not a live job: it BLOCKS', async () => {
  const s = 'hj-c'
  const pre = mkTmp('earlystop-hand-job-')
  const script = join(pre, 'run_batches.sh')
  const log = join(pre, 'driver.out')
  writeFileSync(script, 'echo COMPLETE\n')
  const { dir, transcript } = handSession(nCall(59, { command: `setsid nohup bash ${script} > ${log} 2>&1 < /dev/null &` }, ''))
  const job = spawnJob(['bash', script], log, s)
  await job.exited
  const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, PROGRESS_SAY))
  expect(r.out).toContain('"decision":"block"')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(STALE_LOG)
}, 30000)

test("hand job: the same command running under ANOTHER session is not this session's job: it BLOCKS", async () => {
  const pre = mkTmp('earlystop-hand-job-')
  const script = join(pre, 'run_batches.sh')
  const log = join(pre, 'driver.out')
  writeFileSync(script, LOOP + '\n')
  const { dir, transcript } = handSession(nCall(59, { command: `setsid nohup bash ${script} > ${log} 2>&1 < /dev/null &` }, ''))
  const job = spawnJob(['bash', script], log, 'some-other-session')
  try {
    await jobUp(job, 600)
    const r = runHook(childEnv(dir, DEAD), stopPayload('hj-own', transcript, PROGRESS_SAY))
    expect(r.out).toContain('"decision":"block"')
  } finally {
    job.stop()
  }
}, 30000)

test('handLaunches: setsid/nohup argv and redirect targets, with assignments and cd resolved; run_in_background with its output file', () => {
  const bgOut = '/tmp/x/tasks/bq1.output'
  const done = nCall(55, { command: 'sleep 8', run_in_background: true }, 'Command running in background with ID: bq2. Output is being written to: /tmp/x/tasks/bq2.output. You will be notified.')
  const doneId = JSON.parse(done[0]).message.content[0].id as string
  const jsonl = [
    human('h0', 'go', nAt(60)),
    ...nCall(59, { command: 'cd /data/nv; R=$PWD/.work/r1; FARM_TASK_BUDGET=1 setsid nohup bash /s/work-round.sh $R/args.json "two words" > $R/run.log 2>&1 < /dev/null & echo launched' }),
    ...nCall(58, { command: 'nohup python3 -u job.py >> logs/job.log 2>&1 &' }),
    ...nCall(57, { command: 'setsid nohup bash $(mktemp) > out 2>&1 &' }),
    ...nCall(56, { command: 'sleep 9; echo hi', run_in_background: true }, `Command running in background with ID: bq1. Output is being written to: ${bgOut}. You will be notified when it completes.`),
    ...done,
    entry({ type: 'user', uuid: 'n1', timestamp: nAt(54), origin: { kind: 'task-notification' },
      message: { role: 'user', content: `<task-notification>\n<task-id>bq2</task-id>\n<tool-use-id>${doneId}</tool-use-id>\n<status>completed</status>\n</task-notification>` } }),
  ].join('\n')
  const got = handLaunches(jsonl, '/home/u/proj')
  expect(got).toEqual([
    { kind: 'setsid', argv: ['bash', '/s/work-round.sh', '/data/nv/.work/r1/args.json', 'two words'], outs: ['/data/nv/.work/r1/run.log'] },
    { kind: 'setsid', argv: ['python3', '-u', 'job.py'], outs: ['/home/u/proj/logs/job.log'] },
    { kind: 'bg', cmd: 'sleep 9; echo hi', outs: [bgOut] },
  ])
})

test('idleTicks names the previous tick, the start of the window a hand job must show progress in', () => {
  const lines = [REQUEST, ...idleTurn(9), ...idleTurn(26)]
  expect(idleTicks(lines.join('\n')).since).toBe(sAt(9))
})

// ---- a check-less hold that is not afk: work-hold.ts judges it, so this hook still stands down ----

/** What `work-hold.sh --goal` writes: a check-less, run-less hold with no afk origin. */
function goalHoldFile(dir: string, sid: string, extra: Record<string, unknown> = {}) {
  writeFileSync(join(dir, `work-hold-${sid}.json`), JSON.stringify({
    check: '', goal: 'ship the parser', startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 600, maxRounds: 8, rounds: 0, ...extra,
  }))
}

/** One Stop through the real work-hold.ts, same TMPDIR and payload as the early-stop run beside it. */
function runWorkHold(env: Record<string, string>, payload: Record<string, unknown>) {
  const p = Bun.spawnSync(['bun', WORK_HOLD], { env, stdin: Buffer.from(JSON.stringify(payload)), stdout: 'pipe', stderr: 'pipe', timeout: 60_000 })
  return p.stdout.toString()
}

test('silent (a): a non-afk check-less, run-less hold on idle ticks: work-hold.ts blocks on its goal, so this hook stands down', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  goalHoldFile(dir, 'sh-a')
  const env = childEnv(dir, DEAD)
  const payload = stopPayload('sh-a', transcript, IDLE_SAY)
  const r = runHook(env, payload)
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
  // The hold is not silent: an unreachable judge on a check-less hold blocks rather than releasing on nothing.
  const held = runWorkHold(env, payload)
  expect(JSON.parse(held).decision).toBe('block')
  expect(JSON.parse(held).reason).toContain('judge unavailable')
  const prev = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    expect(afkHold('sh-a')).toBeNull()
  } finally {
    process.env.TMPDIR = prev
  }
}, 60000)

test('silent (b): the same hold with a check stands this hook down', () => {
  const { dir, transcript } = staleTicks([...idleTurn(9), ...idleTurn(26)])
  goalHoldFile(dir, 'sh-b', { check: 'exit 1' })
  const r = runHook(childEnv(dir, DEAD), stopPayload('sh-b', transcript, IDLE_SAY))
  expect(r.out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
}, 30000)

test('silent (c): a non-afk check-less hold under a standing mandate, no heartbeat: work-hold.ts blocks, this hook does not double-block', () => {
  const { dir, transcript } = mandateSession()
  goalHoldFile(dir, 'sh-c')
  const env = childEnv(dir, DEAD)
  const payload = stopPayload('sh-c', transcript, 'All done, nothing is running.')
  expect(runHook(env, payload).out).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
  expect(JSON.parse(runWorkHold(env, payload)).decision).toBe('block')
}, 60000)

test('silent: an afk check-less, run-less hold is the one work-hold.ts never judges, and only it reads as silent', () => {
  const dir = mkTmp('earlystop-silent-')
  afkHoldFile(dir, 'sh-afk')
  afkHoldFile(dir, 'sh-afk-run', { run: join(dir, 'run') })
  const prev = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    expect(afkHold('sh-afk')?.silent).toBe(true)
    expect(afkHold('sh-afk-run')?.silent).toBe(false)
  } finally {
    process.env.TMPDIR = prev
  }
})

// ---- the no-wake leg: a run_in_background job the session launched re-invokes it when it exits ----

const BG_WAIT = 'until test -s /nonexistent/report.md; do sleep 30; done; echo ready'

/** A standing-mandate transcript whose session launched `BG_WAIT` with run_in_background, plus its real process. */
function mandateBgJob(s: string, out: string) {
  const launch = nCall(59, { command: BG_WAIT, run_in_background: true },
    `Command running in background with ID: bnw1. Output is being written to: ${out}. You will be notified when it completes.`)
  const session = mandateSession(launch)
  const wrapper = `source /nonexistent/shell-snapshots/snapshot-bash-0-test.sh 2>/dev/null || true && eval '${BG_WAIT}' < /dev/null && pwd -P >| /dev/null`
  return { ...session, job: spawnJob(['/usr/bin/bash', '-c', wrapper], out, s) }
}

test('no wake (d): a live run_in_background job this session launched is a wake: ALLOW, with no progress required', async () => {
  const s = 'nw-d'
  const out = join(mkTmp('earlystop-nw-'), 'bnw1.output')
  const { dir, transcript, job } = mandateBgJob(s, out)
  try {
    await jobUp(job, 300)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, 'All done, nothing is running.'))
    expect(r.out).toBe('')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain(LEG_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('no wake (e): the same job, exited, is no wake: it BLOCKS', async () => {
  const s = 'nw-e'
  const out = join(mkTmp('earlystop-nw-'), 'bnw1.output')
  const { dir, transcript, job } = mandateBgJob(s, out)
  job.stop()
  await job.exited
  const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, 'All done, nothing is running.'))
  expect(r.out).toContain('"decision":"block"')
  expect(JSON.parse(r.out).reason).toBe(NO_WAKE_REASON)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(LEG_LOG)
}, 30000)

test('no wake (f): a live setsid job notifies nobody when it exits: it BLOCKS', async () => {
  const s = 'nw-f'
  const pre = mkTmp('earlystop-nw-')
  const script = join(pre, 'run_batches.sh')
  const log = join(pre, 'driver.out')
  writeFileSync(script, LOOP + '\n')
  const { dir, transcript } = mandateSession(nCall(59, { command: `setsid nohup bash ${script} > ${log} 2>&1 < /dev/null &` }, ''))
  const job = spawnJob(['bash', script], log, s)
  try {
    await jobUp(job, 600)
    const r = runHook(childEnv(dir, DEAD), stopPayload(s, transcript, 'All done, nothing is running.'))
    expect(r.out).toContain('"decision":"block"')
    expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain(LEG_LOG)
  } finally {
    job.stop()
  }
}, 30000)

test('noWakeUnderMandate: a live background job defeats it; the probe is asked last', () => {
  const ctx = judgeContext(human('u1', MANDATE, '2026-10-07T01:00:00.000Z'))
  expect(noWakeUnderMandate(ctx, [], () => [])).toBe(true)
  expect(noWakeUnderMandate(ctx, [], () => ['bg: sleep 60'])).toBe(false)
  expect(noWakeUnderMandate({ ...ctx, heartbeatAlive: true }, [], () => { throw new Error('probed') })).toBe(false)
})

// ---- the stop right after a block: work-hold.ts skips every stop_hook_active stop, so this hook evaluates it ----

const reblock = (p: Record<string, unknown>) => ({ ...p, stop_hook_active: true })
/** What the harness records for a blocked stop: meta hook feedback, never a turn boundary. */
const feedback = (path: string, n: number) =>
  appendFileSync(path, JSON.stringify({ type: 'user', uuid: `meta-${n}`, isMeta: true, message: { content: 'Stop hook feedback:\nkeep going' } }) + '\n')

test('reblock: an armed hold with a check, stop_hook_active true — this hook EVALUATES the stop instead of standing down', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  goalHoldFile(dir, 'rb-a', { check: 'bun test' })
  const env = childEnv(dir, decisionsAt(port))
  const r = runHook(env, reblock(stopPayload('rb-a', transcript)))
  // The same hold, stop_hook_active false: the stand-down is unchanged, so the two never both block.
  const plain = fixture()
  goalHoldFile(plain.dir, 'rb-a2', { check: 'bun test' })
  const r2 = runHook(childEnv(plain.dir, decisionsAt(port)), stopPayload('rb-a2', plain.transcript))
  srv.kill()
  // The hold's goal is the mandate and nothing will wake the session, so the no-wake leg blocks first.
  expect(JSON.parse(r.out).decision).toBe('block')
  expect(JSON.parse(r.out).reason).toBe(NO_WAKE_REASON)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).not.toContain('work-hold is armed')
  expect(r2.out).toBe('')
  expect(readFileSync(join(plain.dir, 'early-stop.log'), 'utf8')).toContain('work-hold is armed')
  // And work-hold.ts really does skip that stop: without this hook it would go unchecked.
  expect(runWorkHold(env, reblock(stopPayload('rb-a', transcript)))).toBe('')
}, 60000)

test('reblock: the hold goal is the mandate, so the no-wake leg runs on a check-less hold', () => {
  const { dir, transcript } = mandateSession()
  goalHoldFile(dir, 'rb-b')
  const r = runHook(childEnv(dir, DEAD), reblock(stopPayload('rb-b', transcript, 'All done, nothing is running.')))
  expect(r.out).toContain('"decision":"block"')
  expect(JSON.parse(r.out).reason).toBe(NO_WAKE_REASON)
}, 30000)

test('reblock: a hold block followed by this hook\'s blocks is capped per turn — the third stop is allowed', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = fixture()
  goalHoldFile(dir, 'rb-c', { check: 'exit 1' })
  const env = childEnv(dir, decisionsAt(port))
  const outs: string[] = []
  try {
    // Stop 0 is the hold's own block (this hook stands down); every stop after it is stop_hook_active.
    expect(runHook(env, stopPayload('rb-c', transcript)).out).toBe('')
    for (let i = 1; i <= 4; i++) {
      feedback(transcript, i)
      outs.push(runHook(env, reblock(stopPayload('rb-c', transcript))).out)
    }
  } finally {
    srv.kill()
  }
  expect(outs[0]).toContain('"decision":"block"')
  expect(outs[1]).toContain('"decision":"block"')
  expect(outs[2]).toBe('')
  expect(outs[3]).toBe('')
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('cap: 2 blocks already this turn')
}, 60000)

test('reblock: under an afk-silent hold stop_hook_active changes nothing — the same afk block either way', () => {
  const a = mandateSession()
  afkHoldFile(a.dir, 'rb-d')
  const plain = runHook(childEnv(a.dir, DEAD), stopPayload('rb-d', a.transcript, 'All done, nothing is running.'))
  const b = mandateSession()
  afkHoldFile(b.dir, 'rb-d2')
  const active = runHook(childEnv(b.dir, DEAD), reblock(stopPayload('rb-d2', b.transcript, 'All done, nothing is running.')))
  expect(plain.out).toContain('"decision":"block"')
  expect(active.out).toBe(plain.out)
}, 30000)

test('reblock: with a live heartbeat the no-wake leg is quiet and the JUDGE blocks the stop', async () => {
  const srv = await stubDecisions(0.99)
  const port = srv.port
  const { dir, transcript } = mandateSession([cronCreate('eeee5555', '2026-10-07T01:01:00.000Z')])
  goalHoldFile(dir, 'rb-e', { check: 'exit 1' })
  const r = runHook(childEnv(dir, decisionsAt(port)), reblock(stopPayload('rb-e', transcript)))
  srv.kill()
  expect(r.out).toContain('"decision":"block"')
  expect(r.out).toContain('Do not end a turn while work the user asked for is still owed')
}, 30000)
