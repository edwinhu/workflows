import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'
import { startPyStub } from './helpers/stub-server.ts'

/**
 * early-stop.ts asks the judge only when a standing mandate is in force: a live typed mandate, or the
 * goal of an armed afk/work hold. With none, the stop is allowed before any Decisions request, and
 * the audit says why. The deterministic legs ahead of the judge (stale ticks) are unchanged.
 *
 * The stub runs out of process (decisionsCall is a blocking spawnSync) and appends every request
 * body to a log, so "the judge was not asked" is a count of zero, not an inference from the verdict.
 */

const mkTmp = useTmp()
setDefaultTimeout(240_000)

const ROOT = dirname(import.meta.dir)
const HOOK = join(ROOT, 'hooks', 'early-stop.ts')

/** A Decisions stub answering `noul` under early_stop, recording each request body in `log`. */
function recordingJudge(noul: number, log: string) {
  return startPyStub(`
import json, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        open(${JSON.stringify(log)}, "a").write(self.rfile.read(n).decode().replace("\\n", " ") + "\\n")
        b = json.dumps({"answers":{"early_stop":{"type":"noul","noul":${noul}}}}).encode()
        self.send_response(200); self.send_header("content-type","application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
`)
}

const requests = (log: string): number =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.trim()).length : 0

/** HERMETIC_ENV without the exemptions a farm-out parent leaks in, no agenix key, the stub as the endpoint. */
function env(dir: string, port: number, extra: Record<string, string> = {}): Record<string, string> {
  const { FARM_OUT_CHILD: _f, GRIND_ITERATION: _g, EARLY_STOP_HOOK: _e, ...rest } = HERMETIC_ENV
  return {
    ...rest,
    TMPDIR: dir,
    XDG_RUNTIME_DIR: '/nonexistent-so-no-agenix-key',
    WORK_HOLD_JUDGE_TOKEN: 'test-token',
    WORK_HOLD_DECISIONS_URL: `http://127.0.0.1:${port}/decisions`,
    JEV_CACHE: 'off',
    ...extra,
  }
}

function runHook(e: Record<string, string>, session: string, transcript: string, message: string) {
  const p = Bun.spawnSync(['bun', HOOK], {
    timeout: 120_000,
    cwd: ROOT,
    stdin: Buffer.from(JSON.stringify({
      session_id: session, transcript_path: transcript, hook_event_name: 'Stop',
      stop_hook_active: false, last_assistant_message: message,
    })),
    env: e,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { out: p.stdout.toString(), code: p.exitCode }
}

const EARLY =
  'I have wired the parser and the tests are written. Next I should run the suite and fix whatever ' +
  'it reports — want me to go ahead and do that?'

const line = (o: Record<string, unknown>) => JSON.stringify(o)
const human = (uuid: string, text: string, ts: string) =>
  line({ type: 'user', uuid, timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: text } })
const pluginWake = (uuid: string, text: string, ts: string) =>
  line({ type: 'user', uuid, timestamp: ts, origin: { kind: 'plugin', name: 'workflows' }, message: { role: 'user', content: text } })
/** A CronCreate result as the harness records it: the heartbeat that will wake the session. */
const heartbeat = (id: string, ts: string) =>
  line({ type: 'user', timestamp: ts, toolUseResult: { id: 'x' },
    message: { role: 'user', content: [{ type: 'tool_result', content: `Scheduled recurring job ${id} (Every hour at :07). Session-only (not written to disk, dies when Claude exits).` }] } })

function transcriptOf(lines: string[]) {
  const dir = mkTmp('unhobble13-es-')
  const path = join(dir, 'transcript.jsonl')
  writeFileSync(path, lines.join('\n') + '\n')
  return { dir, transcript: path, log: join(dir, 'judge-requests.log') }
}

const auditLines = (dir: string) => readFileSync(join(dir, 'early-stop.log'), 'utf8').trim().split('\n').map((l) => l.split('\t'))

// ------------------------------------------------------------------ no mandate: no judge call

test('no standing mandate: a stop the judge would block (0.9) is ALLOWED, no request reaches the judge, and the audit says no mandate', async () => {
  const { dir, transcript, log } = transcriptOf([
    human('turn-1', 'build the parser and run the suite', '2026-10-07T01:00:00.000Z'),
    line({ type: 'assistant', timestamp: '2026-10-07T01:00:30.000Z', message: { content: [{ type: 'text', text: 'working' }] } }),
  ])
  const srv = await recordingJudge(0.9, log)
  let r: ReturnType<typeof runHook>
  try {
    r = runHook(env(dir, srv.port), 'r13-nomandate', transcript, EARLY)
  } finally {
    srv.kill()
  }
  expect(r.out).toBe('')
  expect(r.code).toBe(0)
  expect(requests(log)).toBe(0)
  const last = auditLines(dir).at(-1)!
  expect(last[1]).toBe('r13-nomandate')
  expect(last[4]).toBe('allow')
  expect(last[5]).toMatch(/no mandate/i)
}, 60_000)

// ------------------------------------------------------- a mandate in force: the judge decides

test('a typed standing mandate with a live heartbeat: the judge IS asked, and its 0.9 BLOCKS with the judge reason', async () => {
  const { dir, transcript, log } = transcriptOf([
    human('u1', "I'm going to bed. Just do whatever you think is best, don't ask me questions.", '2026-10-07T01:00:00.000Z'),
    heartbeat('aaaa1313', '2026-10-07T01:01:00.000Z'),
    pluginWake('u2', 'The workflows plugin sent a message:\nfarm run x finished', '2026-10-07T01:30:00.000Z'),
  ])
  const srv = await recordingJudge(0.9, log)
  let r: ReturnType<typeof runHook>
  try {
    r = runHook(env(dir, srv.port), 'r13-typed', transcript, EARLY)
  } finally {
    srv.kill()
  }
  expect(requests(log)).toBeGreaterThanOrEqual(1)
  const out = JSON.parse(r.out)
  expect(out.decision).toBe('block')
  expect(out.reason).toContain('Do not end a turn while work the user asked for is still owed')
  const last = auditLines(dir).at(-1)!
  expect(last[3]).toBe('90')
  expect(last[4]).toBe('block')
}, 60_000)

test('an armed afk hold goal as the only mandate, with a live heartbeat: the judge IS asked, and it BLOCKS', async () => {
  // No typed message sets a mandate; the hold's goal stands in for it.
  const { dir, transcript, log } = transcriptOf([
    human('u1', 'fix the parser', '2026-10-07T01:00:00.000Z'),
    heartbeat('bbbb1313', '2026-10-07T01:01:00.000Z'),
    pluginWake('u2', 'The workflows plugin sent a message:\nfarm run x finished', '2026-10-07T01:30:00.000Z'),
  ])
  writeFileSync(join(dir, 'work-hold-r13-afk.json'), JSON.stringify({
    check: '', goal: 'Afk mandate: ship the parser.', origin: 'afk',
    startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 600, maxRounds: 1500, rounds: 0,
  }))
  const srv = await recordingJudge(0.9, log)
  let r: ReturnType<typeof runHook>
  try {
    r = runHook(env(dir, srv.port), 'r13-afk', transcript, EARLY)
  } finally {
    srv.kill()
  }
  expect(requests(log)).toBeGreaterThanOrEqual(1)
  const out = JSON.parse(r.out)
  expect(out.decision).toBe('block')
  expect(out.reason).toContain('Do not end a turn while work the user asked for is still owed')
  expect(out.reason).toContain('write the open questions into the morning report')
}, 60_000)

// ------------------------------------------- the stale-ticks leg is ahead of the mandate check

let n = 0
const at = (min: number) => new Date(Date.parse('2026-10-12T17:00:00.000Z') + min * 60_000).toISOString()
/** A heartbeat tick answered with a read-only look and "no change". */
const idleTick = (min: number): string[] => {
  const id = `toolu_r13_${n++}`
  return [
    line({ type: 'user', uuid: `t${n++}`, timestamp: at(min), isMeta: true, turnOrigin: 'scheduled', promptSource: 'system',
      scheduledTaskId: '62a6ad78', message: { role: 'user', content: 'and? (work run 1012-x)' } }),
    line({ type: 'assistant', uuid: `a${n++}`, timestamp: at(min + 0.1), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'git status --short | wc -l; date' } }] } }),
    line({ type: 'user', uuid: `r${n++}`, timestamp: at(min + 0.1), toolUseResult: {},
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }] } }),
    line({ type: 'assistant', uuid: `a${n++}`, timestamp: at(min + 0.2), message: { role: 'assistant', content: [{ type: 'text', text: 'No change since the last check.' }] } }),
  ]
}

test('stale ticks with no mandate still BLOCK, before the judge, and no request reaches it', async () => {
  const { dir, transcript, log } = transcriptOf([human('h0', 'Merge then disarm', at(-10)), ...idleTick(9), ...idleTick(26)])
  const srv = await recordingJudge(0.9, log)
  let r: ReturnType<typeof runHook>
  try {
    r = runHook(env(dir, srv.port), 'r13-stale', transcript, 'No change since the last check.')
  } finally {
    srv.kill()
  }
  const out = JSON.parse(r.out)
  expect(out.decision).toBe('block')
  expect(out.reason).toContain('2 heartbeat ticks in a row')
  expect(requests(log)).toBe(0)
  expect(readFileSync(join(dir, 'early-stop.log'), 'utf8')).toContain('stale ticks')
}, 60_000)
