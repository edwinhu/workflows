import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'
import { startPyStub } from './helpers/stub-server.ts'
import { lastLedgerEntry } from '../hooks/work-hold'

/**
 * work-hold.ts, green check with a goal: when the hold has a check, the check exits 0, and the run it
 * watches ended with loop.exit 0 (the run passed its own gate), the hold releases passed-goal-met
 * without asking the judge. Every neighbouring shape — no loop.exit, a non-zero one, no check, no
 * run, a goalSettledBy run, a red check — keeps today's behaviour.
 *
 * The judge stub answers 0.3, which holds (UNMET at the 0.8 bar), and logs every request body, so a
 * release with zero requests can only be the new branch.
 */

const mkTmp = useTmp()
setDefaultTimeout(150_000)

const HOOK = join(import.meta.dir, '..', 'hooks', 'work-hold.ts')
const GOAL = 'The parser handles every fixture and its suite is green.'
const CHECK = 'true goal-check-green'

/** A Decisions stub answering `noul` under met, recording each request body in `log`. Out of process. */
function recordingJudge(noul: number, log: string) {
  return startPyStub(`
import json, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        open(${JSON.stringify(log)}, "a").write(self.rfile.read(n).decode().replace("\\n", " ") + "\\n")
        b = json.dumps({"answers":{"met":{"type":"noul","noul":${noul}}}}).encode()
        self.send_response(200); self.send_header("content-type","application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
`)
}

const requests = (log: string): number =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.trim()).length : 0

/** A PASS verdict, every field the hold reads. */
const PASSED = {
  verdict: 'PASS',
  overallPass: true,
  mechanical: [{ name: 'dev', exitCode: 0, output: 'leg tests exit=0\n' }],
  red: [{ id: 'T1', command: 'bun test tests/parser.test.ts', verdict: 'red-proven', beforeExit: 1, afterExit: 0,
          beforeOutput: ' 2 pass\n 1 fail\n', afterOutput: ' 3 pass\n 0 fail\n' }],
  scoreTable: { survivingBlocking: 0, survivingMinor: 0, lensFindings: 0 },
  lensesThatFlagged: [], rulesThatFailed: [],
}

/**
 * A landed run that WRITES (no readOnly, so no verdict-reached release): args.json, a non-empty
 * result.json (so not in flight), and loop.exit written after args.json (so it is this round's).
 * `loopExit` null leaves loop.exit absent.
 */
function landedRun(dir: string, loopExit: string | null, args: Record<string, unknown> = {}) {
  const run = join(dir, 'run')
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'args.json'), JSON.stringify({ rounds: 1, tasks: [{ id: 'T1' }], ...args }))
  writeFileSync(join(run, 'result.json'), JSON.stringify(PASSED))
  if (loopExit !== null) writeFileSync(join(run, 'loop.exit'), loopExit + '\n')
  return run
}

/** One Stop through the real hook on a fresh hold, judged by the recording stub. */
async function stop(sid: string, hold: Record<string, unknown>, build: (dir: string) => string | null = () => null) {
  const dir = mkTmp('unhobble13-hold-')
  const run = build(dir)
  const path = join(dir, `work-hold-${sid}.json`)
  writeFileSync(path, JSON.stringify({
    check: CHECK, goal: GOAL, startedAt: Math.floor(Date.now() / 1000),
    ceilingMinutes: 720, maxRounds: 6, rounds: 0, ...(run ? { run } : {}), ...hold,
  }))
  const transcript = join(dir, 't.jsonl')
  writeFileSync(transcript, JSON.stringify({ message: { content: 'the parser suite is green; wiring the CLI next' } }) + '\n')
  const log = join(dir, 'judge-requests.log')
  const srv = await recordingJudge(0.3, log)
  let r: ReturnType<typeof spawnSync>
  try {
    r = spawnSync('bun', [HOOK], {
      timeout: 120_000, encoding: 'utf8',
      input: JSON.stringify({ session_id: sid, transcript_path: transcript }),
      env: {
        ...HERMETIC_ENV, TMPDIR: dir, XDG_RUNTIME_DIR: '/nonexistent-so-no-agenix-key',
        WORK_HOLD_JUDGE_TOKEN: 'test-token',
        WORK_HOLD_DECISIONS_URL: `http://127.0.0.1:${srv.port}/decisions`,
        WORK_HOLD_JUDGE_URL: 'http://127.0.0.1:1/v1/chat/completions',
        JEV_CACHE: 'off',
      },
    })
  } finally {
    srv.kill()
  }
  return {
    stdout: String(r.stdout), stderr: String(r.stderr), run,
    requests: requests(log),
    state: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null,
    entry: lastLedgerEntry(join(dir, `work-hold-${sid}.releases.log`)),
  }
}

// ------------------------------------------------------------------------- the new release

test('green check, goal, watched run with loop.exit 0: released passed-goal-met with NO judge request, naming the check and the run', async () => {
  const r = await stop('r13-gate', {}, (d) => landedRun(d, '0'))
  expect(r.stdout.trim()).toBe('')
  expect(r.requests).toBe(0)
  expect(r.entry?.verb).toBe('passed-goal-met')
  expect(r.state).toBeNull()
  expect(r.stderr).toContain(CHECK)
  expect(r.stderr).toContain(r.run!)
  expect(r.stderr).toMatch(/no judge/i)
})

// ------------------------------------------------------------- every neighbour is still judged

test('the same hold with loop.exit ABSENT is still judged: a request reaches the judge and 0.3 blocks', async () => {
  const r = await stop('r13-noexit', {}, (d) => landedRun(d, null))
  expect(r.requests).toBeGreaterThanOrEqual(1)
  expect(JSON.parse(r.stdout).decision).toBe('block')
  expect(r.entry).toBeNull()
})

test('loop.exit 1 is still judged: a request reaches the judge and 0.3 blocks', async () => {
  const r = await stop('r13-exit1', {}, (d) => landedRun(d, '1'))
  expect(r.requests).toBeGreaterThanOrEqual(1)
  expect(JSON.parse(r.stdout).decision).toBe('block')
  expect(r.entry).toBeNull()
})

test('a CHECK-LESS hold over a run with loop.exit 0 is still judged: a request reaches the judge and 0.3 blocks', async () => {
  const r = await stop('r13-checkless', { check: '' }, (d) => landedRun(d, '0'))
  expect(r.requests).toBeGreaterThanOrEqual(1)
  expect(JSON.parse(r.stdout).decision).toBe('block')
  expect(r.entry).toBeNull()
})

test('a green check and a goal with NO run is still judged: a request reaches the judge and 0.3 blocks', async () => {
  const r = await stop('r13-norun', {})
  expect(r.requests).toBeGreaterThanOrEqual(1)
  expect(JSON.parse(r.stdout).decision).toBe('block')
  expect(r.entry).toBeNull()
})

test('a goalSettledBy run with an unsettled fact, loop.exit 0 and a green check still BLOCKS naming the fact, with no judge request', async () => {
  const r = await stop('r13-settled', {}, (d) => landedRun(d, '0', { goalSettledBy: ['mechanical:dev', 'mechanical:nope'] }))
  expect(r.requests).toBe(0)
  const out = JSON.parse(r.stdout)
  expect(out.decision).toBe('block')
  expect(out.reason).toContain('mechanical:nope')
  expect(r.entry).toBeNull()
})

test('a RED check over a run with loop.exit 0 still blocks: no release', async () => {
  const r = await stop('r13-red', { check: 'exit 1' }, (d) => landedRun(d, '0'))
  expect(JSON.parse(r.stdout).decision).toBe('block')
  expect(r.entry).toBeNull()
  expect(r.state).not.toBeNull()
  expect(r.requests).toBe(0)
})
