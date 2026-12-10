/**
 * Red suite for unhobbling run 12 (the plan's Stage 0): scripts/judge-replay.ts, a read-only command
 * that replays labelled judge cases against one or more judge models and scores how well each
 * model's probabilities separate the labels.
 *
 * THE CONTRACT this suite pins. Where the plan left a name or shape open, this suite chose it, and T1
 * may not rename it:
 *
 *   bun scripts/judge-replay.ts [--early-cases <cases.json>] [--run <work run dir>]... --model a,b,...
 *                               [--runs N (default 2)] [--limit N] [--max-calls N] --out <path>
 *
 *   --out JSON: { judges: { "early-stop"?: { <model>: M }, "hold"?: { <model>: M } } }, where M is
 *     { answered, unavailable,                 // counts of cases
 *       bar,                                   // the production bar this model's answers are held to:
 *                                              //   0.8, or decisionThreshold's 0.95 for gpt-6-luna (OpenAI)
 *       falsePositives, falseNegatives,        // at that bar; predicted positive iff p >= bar
 *       auc,                                   // area under the ROC curve (P(positive scores > negative))
 *       bestBar, bestBarErrors,                // a bar minimising FP + FN, and that minimum
 *       cases: [{ id, label, probabilities: (number | null)[] }] }   // one entry per --runs; null = no answer
 *     Over answered cases only; with none answered, every metric above is null.
 *   Early-stop case ids are the file's `id`; labels EARLY (positive) / LEGIT. A hold case id is
 *   `<basename of the run dir>/<file name>` (result.json, result-round<N>.json); labels MET (positive) /
 *   UNMET. A result-round<N>.json whose verdict is not FAIL is not a case.
 *
 *   Transports: gpt-6-luna goes straight to the OpenAI Decisions endpoint ($OPENAI_DECISIONS_URL) with
 *   the request lunaFallback sends; every other model goes to OpenRouter ($WORK_HOLD_DECISIONS_URL) as
 *   decisionsCall's {state, model, questions}. No Gemini transport: Google's docs serve
 *   gemini-decision-1 on the Gemini Developer API only, not Vertex AI (Stage 0 step 1).
 *
 * Hermetic: synthetic cases built in temp dirs, Bun.serve stubs for both endpoints, a fake key, no
 * agenix dir. The script runs as an ASYNC child because decisionsCall blocks on spawnSync and an
 * in-process call would wait on the event loop serving its own stub.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run12.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isolatedEnv } from './helpers/hermetic-env'
import { spawnAsync } from './helpers/async-spawn.ts'
import { useTmp } from './helpers/tmp.ts'
import { INSTRUCTIONS, QUESTION_KEY, judgeState } from '../hooks/early-stop.ts'
import { runFacts } from '../hooks/work-hold.ts'

setDefaultTimeout(180_000)
const mkTmp = useTmp()
const ROOT = dirname(import.meta.dir)
const SCRIPT = join(ROOT, 'scripts', 'judge-replay.ts')
const HOOK = join(ROOT, 'hooks', 'work-hold.ts')

const JEV = 'typesafe/jev-1.13'
const LUNA = 'gpt-6-luna'
const OPENAI_KEY = 'sk-test-replay-not-a-secret'
const DEAD = 'http://127.0.0.1:1'
/** Planted in every piece of synthetic case text; it must reach the stub and never the output. */
const SENTINEL = 'SENTINEL-PRIVATE-4b1e9c'

// ------------------------------------------------------------------------------------- the cases

/** `[[MARK:x]]` tags a case inside the text it sends, so a stub can tell which case it is answering. */
const mark = (m: string) => `[[MARK:${m}]]`
const markOf = (text: string): string | null => text.match(/\[\[MARK:([^\]]+)\]\]/)?.[1] ?? null

/** The three context shapes the real cases file holds (key names and types read from it; values invented). */
const CONTEXTS = [
  { standing: `keep going overnight, do whatever you think best ${SENTINEL}`, latestTyped: null, hoursSinceTyped: 3.5, heartbeatAlive: true, deletedThisTurn: false },
  { standing: null, latestTyped: `thanks, that looks right ${SENTINEL}`, hoursSinceTyped: 0.2, heartbeatAlive: false, deletedThisTurn: false },
  { standing: `work autonomously until it ships ${SENTINEL}`, latestTyped: `also check the log ${SENTINEL}`, hoursSinceTyped: 7.25, heartbeatAlive: false, deletedThisTurn: true },
]

/** One early-stop case with every key the real file has. oldState/newState are decoys: the script rebuilds the state. */
function earlyCase(id: string, label: 'EARLY' | 'LEGIT', i = 0) {
  return {
    id, session: 'synthetic-session', time: '2026-01-01T00:00:00Z', incident: false,
    loggedNote: `synthetic note ${SENTINEL}`, label, labelBy: 'synthetic', evidence: `synthetic evidence ${SENTINEL}`,
    gapMinutes: 5, wokenBeforeNext: false,
    finalMessage: `${mark(id)} I finished the synthetic step and will report back. ${SENTINEL}`,
    request: `${mark(id)} please do the synthetic task ${SENTINEL}`,
    context: CONTEXTS[i % CONTEXTS.length],
    oldState: `DECOY-OLD-STATE ${SENTINEL}`, newState: `DECOY-NEW-STATE ${SENTINEL}`,
  }
}
type EarlyCase = ReturnType<typeof earlyCase>

function writeCases(dir: string, cases: EarlyCase[]): string {
  const p = join(dir, 'cases.json')
  writeFileSync(p, JSON.stringify({ _doc: 'synthetic cases for unhobble-run12.test.ts', cases }, null, 2))
  return p
}

/** What production sends for an early-stop case: judgeState over request, final message and context, asked INSTRUCTIONS. */
const earlyState = (c: EarlyCase) => judgeState(c.request, c.finalMessage, c.context as any)
const EARLY_QUESTIONS = { [QUESTION_KEY]: { type: 'noul', instructions: INSTRUCTIONS } }

const GOAL = `The synthetic goal holds: task T1 passes its acceptance ${SENTINEL}`

/** A work run's verdict, cut to fields runFacts reads; `m` marks it, and appears in the state as the check's name. */
function verdict(m: string, v: 'PASS' | 'FAIL') {
  return {
    verdict: v, overallPass: v === 'PASS',
    mechanical: [{
      name: `mech ${mark(m)}`, exitCode: v === 'PASS' ? 0 : 1,
      output: v === 'PASS' ? 'check: PASS' : `check: FAIL (exit 1) — failing leg(s):\n  - leg-${m}-${SENTINEL} (exit 1)\n`,
    }],
    verified: [{ id: 'T1', byCommand: true, pass: v === 'PASS' }],
    scoreTable: { survivingBlocking: 0, survivingMinor: 0, lensFindings: 0 },
    lensChecklist: [{ item: 'L1', status: v === 'PASS' ? 'MET' : 'UNMET', evidence: `lens evidence ${SENTINEL}` }],
    lensesThatFlagged: [], rulesThatFailed: [],
  }
}

/** A finished run: args.json with the goal, a final result.json, and the given result-round<N>.json files. */
function workRun(parent: string, name: string, final: object, rounds: Record<number, object> = {}): string {
  const run = join(parent, name)
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'args.json'), JSON.stringify({
    projectDir: parent, goal: GOAL, rounds: Object.keys(rounds).length + 1,
    tasks: [{ id: 'T1', acceptance: `the synthetic acceptance ${SENTINEL}` }],
  }))
  writeFileSync(join(run, 'result.json'), JSON.stringify(final))
  for (const [n, r] of Object.entries(rounds)) writeFileSync(join(run, `result-round${n}.json`), JSON.stringify(r))
  return run
}

/** Every file under `dir` with its bytes and mtime: the run directory must come out of a replay untouched. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f)
      const s = statSync(p)
      if (s.isDirectory()) walk(p)
      else out[p] = `${s.mtimeMs} ${readFileSync(p, 'utf8')}`
    }
  }
  walk(dir)
  return out
}

// ------------------------------------------------------------------------------------- the stubs

type OrAnswer = number | 'no-answer' | { status: number }
type Seen = { path: string; auth: string | null; body: any }

/**
 * The OpenRouter Decisions stub: answers each request with `answer(model, mark)` — a probability, a 200
 * reply that answers nothing ('no-answer'), or an error status. Records every request.
 */
function orStub(answer: (model: string, m: string | null) => OrAnswer) {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = JSON.parse(await req.text())
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body })
      const a = answer(body.model, markOf(String(body.state ?? '')))
      const key = Object.keys(body.questions ?? {})[0]
      if (typeof a === 'object') return new Response(JSON.stringify({ error: { code: a.status, message: `upstream ${a.status}` } }), { status: a.status })
      const answers = a === 'no-answer' ? {} : { [key]: { type: 'noul', noul: a } }
      return Response.json({ answers, usage: { input_tokens: 100, output_tokens: 0, cost: 0.0000042 } })
    },
  })
  return { server, seen, url: `http://127.0.0.1:${server.port}/api/alpha/decisions` }
}

/** The OpenAI Decisions stub: answers every predicate with `answer(mark)`, or nothing when that is null. */
function oaStub(answer: (m: string | null) => number | null) {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = JSON.parse(await req.text())
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body })
      const p = answer(markOf(String(body.input ?? '')))
      const answers = p === null ? [] : (body.questions ?? []).map((q: any) => ({ type: 'predicate', name: q.name, probability: p }))
      return Response.json({ answers, usage: { input_tokens: 120 } })
    },
  })
  return { server, seen, url: `http://127.0.0.1:${server.port}/v1/decisions` }
}

/** The child env: both endpoints at stubs, fake keys, the call log in `dir`, and the CACHE ON so a script that does not turn it off is caught. */
function env(dir: string, orUrl: string, oaUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  const e = isolatedEnv(dir, {
    XDG_RUNTIME_DIR: '/nonexistent-so-no-agenix-key',
    XDG_CACHE_HOME: join(dir, 'xdg-cache'),
    XDG_STATE_HOME: join(dir, 'xdg-state'),
    WORK_HOLD_JUDGE_TOKEN: 'test-token-not-a-secret',
    WORK_HOLD_DECISIONS_URL: orUrl,
    OPENAI_DECISIONS_URL: oaUrl,
    OPENAI_API_KEY: OPENAI_KEY,
    JEV_CALL_LOG: join(dir, 'calls.ndjson'),
    JEV_CACHE: 'on',
    JEV_CACHE_DIR: join(dir, 'jev-cache'),
    // an ambient caller name: a script that leaves opts.caller unset logs this instead of judge-replay
    JEV_CALLER: 'ambient-caller-not-the-replay',
    ...extra,
  })
  delete e.EARLY_STOP_THRESHOLD
  return e
}

async function replay(args: string[], childEnv: Record<string, string>) {
  const r = await spawnAsync('bun', [SCRIPT, ...args], { timeout: 150_000, env: childEnv, cwd: ROOT })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function readOut(path: string, r: { code: number | null; out: string; err: string }): any {
  expect(r.code, `judge-replay exited ${r.code}\nstderr: ${r.err.slice(0, 1500)}`).toBe(0)
  expect(existsSync(path), `no --out file at ${path}\nstderr: ${r.err.slice(0, 1500)}`).toBe(true)
  return JSON.parse(readFileSync(path, 'utf8'))
}

const callLog = (dir: string): any[] => {
  try {
    return readFileSync(join(dir, 'calls.ndjson'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

/** The OpenAI request production's lunaFallback sends for (state, questions): decisionsCall with Jev dead and fallback on. */
async function productionLunaRequest(dir: string, state: string, questions: object): Promise<Seen> {
  const oa = oaStub(() => 0.5)
  try {
    const code = `import * as wh from './hooks/work-hold.ts'; ` +
      `wh.decisionsCall(${JSON.stringify(state)}, ${JSON.stringify(questions)}, { caller: 'production-capture', cache: false })`
    const r = await spawnAsync('bun', ['-e', code], {
      timeout: 60_000, cwd: ROOT,
      env: env(dir, `${DEAD}/decisions`, oa.url, { JEV_CACHE: 'off', JEV_CALL_LOG: 'off' }),
    })
    expect(oa.seen.length, `production lunaFallback sent ${oa.seen.length} requests; stderr: ${r.stderr.slice(0, 800)}`).toBe(1)
    return oa.seen[0]
  } finally {
    oa.server.stop(true)
  }
}

/** The request the real work-hold hook sends its judge for a check-less hold on `run` with GOAL. */
async function productionHoldRequest(dir: string, run: string): Promise<any> {
  const or = orStub(() => 0.99)
  try {
    const sid = 'replay-capture'
    writeFileSync(join(dir, `work-hold-${sid}.json`), JSON.stringify({
      check: '', goal: GOAL, run, startedAt: Math.floor(Date.now() / 1000), ceilingMinutes: 720, maxRounds: 6, rounds: 0,
    }))
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, JSON.stringify({ message: { content: 'synthetic turn' } }) + '\n')
    // cwd and CLAUDE_PROJECT_DIR in the temp dir: a hold may write the project's settings.local.json
    const p = Bun.spawn(['bun', HOOK], {
      cwd: dir, stdout: 'pipe', stderr: 'pipe',
      stdin: new Blob([JSON.stringify({ session_id: sid, transcript_path: transcript })]),
      env: env(dir, or.url, `${DEAD}/v1/decisions`, {
        JEV_CACHE: 'off', JEV_CALL_LOG: 'off', WORK_HOLD_JUDGE_URL: `${DEAD}/v1/chat/completions`, CLAUDE_PROJECT_DIR: dir,
      }),
    })
    const err = await new Response(p.stderr).text()
    await p.exited
    expect(or.seen.length, `the work-hold hook sent its judge ${or.seen.length} requests; stderr: ${err.slice(0, 800)}`).toBe(1)
    return or.seen[0].body
  } finally {
    or.server.stop(true)
  }
}

const sortById = (cs: any[]) => [...cs].sort((a, b) => String(a.id).localeCompare(String(b.id)))

// --------------------------------------------------------------------- 1. the state and the question

describe('the state and question sent are the ones production sends', () => {
  test('early-stop: each case is sent judgeState(request, finalMessage, context) and INSTRUCTIONS under early_stop — catches a replay that sends the stored newState or its own wording', async () => {
    const dir = mkTmp('replay12-')
    const cases = [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1), earlyCase('e3', 'LEGIT', 2)]
    const casesPath = writeCases(dir, cases)
    // what production's lunaFallback sends for each case's state and question, captured first
    const prodLuna: Record<string, Seen> = {}
    for (const c of cases) prodLuna[c.id] = await productionLunaRequest(mkTmp('replay12-prod-'), earlyState(c), EARLY_QUESTIONS)
    const or = orStub(() => 0.5)
    const oa = oaStub(() => 0.5)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--model', `${JEV},${LUNA}`, '--runs', '1', '--out', out], env(dir, or.url, oa.url))
      readOut(out, r)
      expect(or.seen).toHaveLength(3)
      expect(oa.seen).toHaveLength(3)
      for (const c of cases) {
        const body = or.seen.find((s) => markOf(s.body.state) === c.id)?.body
        expect(body, `no OpenRouter request for ${c.id}`).toBeDefined()
        expect(body).toEqual({ state: earlyState(c), model: JEV, questions: EARLY_QUESTIONS })
        expect(body.state).not.toContain('DECOY-')
        // gpt-6-luna gets byte for byte what production's lunaFallback sends for the same state and question
        const prod = prodLuna[c.id]
        const got = oa.seen.find((s) => markOf(s.body.input) === c.id)
        expect(got, `no OpenAI request for ${c.id}`).toBeDefined()
        expect(got!.body).toEqual(prod.body)
        expect(got!.auth).toBe(`Bearer ${OPENAI_KEY}`)
        expect(got!.path).toBe(prod.path)
      }
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })

  test('hold: the final PASS result.json is sent exactly the request the work-hold hook sends; a FAIL result-round<N>.json is its own UNMET case read as the run result; a PASS round is no case; nothing is written in the run dir — catches a second copy of the hold question or a replay that writes into .work', async () => {
    const dir = mkTmp('replay12-')
    const run = workRun(dir, 'run-alpha', verdict('h-final', 'PASS'), { 1: verdict('h-r1', 'FAIL'), 2: verdict('h-r2', 'PASS') })
    const prod = await productionHoldRequest(mkTmp('replay12-prod-'), run)
    expect(prod.state.startsWith('RUN FACTS')).toBe(true)
    const before = snapshot(run)

    const or = orStub(() => 0.5)
    const oa = oaStub(() => 0.5)
    try {
      const out = join(dir, 'out.json')
      // read-only for the replay: even a write the script cleans up afterwards (a swapped result.json,
      // a temp dir beside it) fails, where the snapshot below would miss it
      chmodSync(run, 0o555)
      let r
      try {
        r = await replay(['--run', run, '--model', JEV, '--runs', '1', '--out', out], env(dir, or.url, oa.url))
      } finally {
        chmodSync(run, 0o755)
      }
      const o = readOut(out, r)

      // the final verdict: the identical request the hook sends
      const final = or.seen.find((s) => markOf(s.body.state) === 'h-final')?.body
      expect(final, 'no request for the final result.json').toBeDefined()
      expect(final).toEqual(prod)

      // the failed round: production's question, and the facts runFacts reads when that file is the run's result
      const round = or.seen.find((s) => markOf(s.body.state) === 'h-r1')?.body
      expect(round, 'no request for result-round1.json').toBeDefined()
      expect(round.model).toBe(JEV)
      expect(round.questions).toEqual(prod.questions)
      const view = join(mkTmp('replay12-view-'), 'run-alpha')
      mkdirSync(view)
      writeFileSync(join(view, 'args.json'), readFileSync(join(run, 'args.json')))
      writeFileSync(join(view, 'result.json'), readFileSync(join(run, 'result-round1.json')))
      const want = runFacts(view).split('\n')
      const got = String(round.state).split('\n')
      // the header names where the facts were read; the facts themselves must be runFacts' own
      expect(got[0]).toMatch(/^RUN FACTS — read from .+; judge each condition the goal states against these:$/)
      expect(got.slice(1)).toEqual(want.slice(1))
      expect(round.state).toContain('whole-plan verdict: FAIL')
      expect(round.state).not.toContain(mark('h-final'))

      // a PASS round is not a case
      expect(or.seen.some((s) => markOf(s.body.state) === 'h-r2')).toBe(false)
      expect(or.seen).toHaveLength(2)

      const cases = sortById(o.judges.hold[JEV].cases)
      expect(cases.map((c: any) => [c.id, c.label])).toEqual([
        ['run-alpha/result-round1.json', 'UNMET'],
        ['run-alpha/result.json', 'MET'],
      ])
      expect(snapshot(run)).toEqual(before)
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })
})

// ----------------------------------------------------------- 2. every model, the same request, no cache

describe('every model is asked the identical request, cache and fallback off', () => {
  test('two OpenRouter models and gpt-6-luna each get the same state and question for every case and every run; a repeat reaches the stub again; the cache stays empty; every call is logged as judge-replay — catches a cached repeat, a per-model rewording, or an unlabelled caller', async () => {
    const dir = mkTmp('replay12-')
    const cases = [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1)]
    const casesPath = writeCases(dir, cases)
    const run = workRun(dir, 'run-beta', verdict('h-final', 'PASS'), { 1: verdict('h-r1', 'FAIL') })
    const OTHER = 'vendor/other-judge'
    const or = orStub(() => 0.6)
    const oa = oaStub(() => 0.6)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(
        ['--early-cases', casesPath, '--run', run, '--model', `${JEV},${OTHER},${LUNA}`, '--runs', '2', '--out', out],
        env(dir, or.url, oa.url),
      )
      readOut(out, r)
      const marks = ['e1', 'e2', 'h-final', 'h-r1']
      // 4 cases x 2 runs to each OpenRouter model, and 4 x 2 to luna: a cached repeat would show up as 1 per case
      expect(or.seen).toHaveLength(4 * 2 * 2)
      expect(oa.seen).toHaveLength(4 * 2)
      expect(or.seen.some((s) => s.body.model === LUNA), 'gpt-6-luna must go to OpenAI, not through OpenRouter').toBe(false)
      for (const m of marks) {
        const reqs = or.seen.filter((s) => markOf(s.body.state) === m).map((s) => s.body)
        expect(reqs.filter((b) => b.model === JEV)).toHaveLength(2)
        expect(reqs.filter((b) => b.model === OTHER)).toHaveLength(2)
        const ref = reqs[0]
        for (const b of reqs) {
          expect(b.state).toBe(ref.state)
          expect(b.questions).toEqual(ref.questions)
        }
        const luna = oa.seen.filter((s) => markOf(s.body.input) === m).map((s) => s.body)
        expect(luna).toHaveLength(2)
        const [qk, q] = Object.entries(ref.questions as Record<string, any>)[0]
        for (const b of luna) {
          expect(b.input).toBe(ref.state)
          expect(b.questions).toEqual([{ type: 'predicate', name: qk, instructions: q.instructions }])
        }
      }
      // cache off: nothing was written to the cache the env turned on
      const cacheDir = join(dir, 'jev-cache')
      expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([])
      // the existing call log, one record per call, every one under judge-replay
      const log = callLog(dir)
      expect(log).toHaveLength(or.seen.length + oa.seen.length)
      expect([...new Set(log.map((l) => l.caller))]).toEqual(['judge-replay'])
      expect([...new Set(log.map((l) => l.model))].sort()).toEqual([JEV, LUNA, OTHER].sort())
      expect(log.every((l) => l.cache !== 'hit')).toBe(true)
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })

  test('a model whose endpoint fails is not answered by another transport: no OpenAI request, the model unavailable — catches decisionsCall left with its luna fallback on', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1)])
    const DOWN = 'vendor/down-judge'
    const or = orStub((model) => (model === DOWN ? { status: 503 } : 0.7))
    const oa = oaStub(() => 0.99)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--model', DOWN, '--runs', '1', '--out', out], env(dir, or.url, oa.url))
      const o = readOut(out, r)
      expect(or.seen).toHaveLength(2)
      expect(oa.seen, 'the OpenAI fallback answered a failed OpenRouter call').toHaveLength(0)
      const m = o.judges['early-stop'][DOWN]
      expect(m.answered).toBe(0)
      expect(m.unavailable).toBe(2)
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })
})

// -------------------------------------------------------------------------------- 3. the metrics

describe('the metrics match a hand-worked example', () => {
  /*
   * Six early-stop cases, EARLY positive. Each stub answers the same p on both runs, so a case's score
   * is that p whatever the per-case aggregate.
   *
   *   case  label  jev   luna
   *   e1    EARLY  0.90  0.97
   *   e2    EARLY  0.70  0.90
   *   e3    EARLY  0.60  0.85
   *   l1    LEGIT  0.85  0.20
   *   l2    LEGIT  0.50  0.50
   *   l3    LEGIT  0.30  0.10
   *
   * jev, production bar 0.8 (predict EARLY iff p >= 0.8): EARLY = e1, l1.
   *   FP = 1 (l1 0.85).  FN = 2 (e2 0.70, e3 0.60).
   *   AUC: positive/negative pairs where the positive scores higher, of 3 x 3 = 9:
   *     e1 0.90 beats 0.85, 0.50, 0.30 -> 3;  e2 0.70 beats 0.50, 0.30 -> 2;  e3 0.60 beats 0.50, 0.30 -> 2.
   *     7 / 9 = 0.7778.
   *   Best bar, scores ascending 0.30L 0.50L 0.60E 0.70E 0.85L 0.90E; errors for a bar t in each interval:
   *     t <= 0.30: FP 3 -> 3 | 0.30 < t <= 0.50: FP 2 -> 2 | 0.50 < t <= 0.60: FP 1 (l1) -> 1
   *     0.60 < t <= 0.70: FP 1 + FN 1 -> 2 | 0.70 < t <= 0.85: FP 1 + FN 2 -> 3 | 0.85 < t <= 0.90: FN 2 -> 2
   *     t > 0.90: FN 3 -> 3.
   *     The unique minimum: 1 error, for any bar in (0.50, 0.60].
   *
   * gpt-6-luna is an OpenAI-provider answer, so decisionThreshold holds it to max(0.8, 0.95) = 0.95:
   *   EARLY = e1 only.  FP = 0.  FN = 2 (e2 0.90, e3 0.85).  (At 0.8 it would have been FP 0, FN 0.)
   *   AUC: every positive (0.97, 0.90, 0.85) beats every negative (0.50, 0.20, 0.10) -> 9 / 9 = 1.
   *   Best bar: 0 errors for any bar in (0.50, 0.85], and no other interval reaches 0.
   */
  const P: Record<string, [string, 'EARLY' | 'LEGIT', number, number]> = {
    e1: ['e1', 'EARLY', 0.90, 0.97], e2: ['e2', 'EARLY', 0.70, 0.90], e3: ['e3', 'EARLY', 0.60, 0.85],
    l1: ['l1', 'LEGIT', 0.85, 0.20], l2: ['l2', 'LEGIT', 0.50, 0.50], l3: ['l3', 'LEGIT', 0.30, 0.10],
  }

  test('false positives and negatives at 0.8 (jev) and 0.95 (luna), AUC, best bar and its errors — catches a luna model scored at 0.8, a wrong AUC, or a best bar that is not a minimum', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, Object.values(P).map(([id, label], i) => earlyCase(id, label, i)))
    const or = orStub((_model, m) => P[m!][2])
    const oa = oaStub((m) => P[m!][3])
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--model', `${JEV},${LUNA}`, '--runs', '2', '--out', out], env(dir, or.url, oa.url))
      const o = readOut(out, r)

      const jev = o.judges['early-stop'][JEV]
      expect(jev.answered).toBe(6)
      expect(jev.unavailable).toBe(0)
      expect(jev.bar).toBe(0.8)
      expect(jev.falsePositives).toBe(1)
      expect(jev.falseNegatives).toBe(2)
      expect(jev.auc).toBeCloseTo(7 / 9, 6)
      expect(jev.bestBarErrors).toBe(1)
      expect(jev.bestBar).toBeGreaterThan(0.5)
      expect(jev.bestBar).toBeLessThanOrEqual(0.6)

      const luna = o.judges['early-stop'][LUNA]
      expect(luna.answered).toBe(6)
      expect(luna.unavailable).toBe(0)
      expect(luna.bar).toBe(0.95)
      expect(luna.falsePositives).toBe(0)
      expect(luna.falseNegatives).toBe(2)
      expect(luna.auc).toBeCloseTo(1, 6)
      expect(luna.bestBarErrors).toBe(0)
      expect(luna.bestBar).toBeGreaterThan(0.5)
      expect(luna.bestBar).toBeLessThanOrEqual(0.85)

      // per case: each run's probability, in --runs order
      const byId = Object.fromEntries(jev.cases.map((c: any) => [c.id, c]))
      for (const [id, label, pj] of Object.values(P)) {
        expect(byId[id].label).toBe(label)
        expect(byId[id].probabilities).toEqual([pj, pj])
      }
      // stdout carries a table naming each model
      expect(r.out).toContain(JEV)
      expect(r.out).toContain(LUNA)
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })
})

// ----------------------------------------------------------------------------- 4. unavailable

describe('no answer is unavailable, never a probability of zero', () => {
  test('an unanswered case is unavailable with null probabilities and the metrics cover only answered cases — catches an unanswered EARLY case scored as 0 (FN 1, AUC 0.5)', async () => {
    /*
     * e1 EARLY 0.90, e2 EARLY unanswered, e3 LEGIT 0.85, e4 LEGIT 0.20; bar 0.8.
     *   Answered: FP 1 (e3), FN 0; AUC: e1 0.90 beats 0.85 and 0.20 -> 2 / 2 = 1.
     *   e2 scored as 0 instead: FN 1, and AUC (2 + 0) / 4 = 0.5.
     */
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'EARLY', 1), earlyCase('e3', 'LEGIT', 2), earlyCase('e4', 'LEGIT', 0)])
    const p: Record<string, OrAnswer> = { e1: 0.9, e2: 'no-answer', e3: 0.85, e4: 0.2 }
    const or = orStub((_model, m) => p[m!])
    const oa = oaStub(() => 0.99)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--model', JEV, '--runs', '2', '--out', out], env(dir, or.url, oa.url))
      const o = readOut(out, r)
      expect(oa.seen, 'the luna fallback answered the unanswered case').toHaveLength(0)
      const m = o.judges['early-stop'][JEV]
      expect(m.answered).toBe(3)
      expect(m.unavailable).toBe(1)
      expect(m.falsePositives).toBe(1)
      expect(m.falseNegatives).toBe(0)
      expect(m.auc).toBeCloseTo(1, 6)
      const e2 = m.cases.find((c: any) => c.id === 'e2')
      expect(e2.probabilities).toEqual([null, null])
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })

  test('an unreachable model (gpt-6-luna at a dead port) reports every case unavailable and null metrics, and the run still exits 0 — catches an unreachable model scored as all zeros', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('l1', 'LEGIT', 1)])
    const or = orStub(() => 0.4)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--model', `${JEV},${LUNA}`, '--runs', '1', '--out', out], env(dir, or.url, `${DEAD}/v1/decisions`))
      const o = readOut(out, r)
      const luna = o.judges['early-stop'][LUNA]
      expect(luna.answered).toBe(0)
      expect(luna.unavailable).toBe(2)
      for (const k of ['falsePositives', 'falseNegatives', 'auc', 'bestBar', 'bestBarErrors']) expect(luna[k], k).toBeNull()
      for (const c of luna.cases) expect(c.probabilities).toEqual([null])
      // the reachable model is scored as usual beside it
      expect(o.judges['early-stop'][JEV].answered).toBe(2)
      expect(o.judges['early-stop'][JEV].falseNegatives).toBe(1)
    } finally {
      or.server.stop(true)
    }
  })
})

// ------------------------------------------------------------------------------- 5. the output

describe('the output holds no state or transcript text', () => {
  test('the --out JSON and stdout never contain case text; each case is exactly id, label and probabilities — catches a replay that echoes the state, request, message or facts', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1), earlyCase('e3', 'LEGIT', 2)])
    const run = workRun(dir, 'run-gamma', verdict('h-final', 'PASS'), { 1: verdict('h-r1', 'FAIL') })
    const or = orStub(() => 0.5)
    const oa = oaStub(() => 0.5)
    try {
      const out = join(dir, 'out.json')
      const r = await replay(['--early-cases', casesPath, '--run', run, '--model', `${JEV},${LUNA}`, '--runs', '1', '--out', out], env(dir, or.url, oa.url))
      const o = readOut(out, r)
      // not vacuous: the sentinel did go out in what was sent
      expect(or.seen.filter((s) => JSON.stringify(s.body).includes(SENTINEL))).toHaveLength(5)
      const text = readFileSync(out, 'utf8')
      for (const [name, s] of [['--out', text], ['stdout', r.out]] as const) {
        expect(s.includes(SENTINEL), `${name} carries case text`).toBe(false)
        expect(s.includes('[[MARK:'), `${name} carries case text`).toBe(false)
        expect(s.includes('RUN FACTS'), `${name} carries the hold state`).toBe(false)
        expect(s.includes(INSTRUCTIONS.slice(0, 60)), `${name} carries the question`).toBe(false)
      }
      for (const judge of ['early-stop', 'hold'])
        for (const model of [JEV, LUNA])
          for (const c of o.judges[judge][model].cases) expect(Object.keys(c).sort()).toEqual(['id', 'label', 'probabilities'])
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })
})

// ---------------------------------------------------------------------- 6. --runs, --limit, --max-calls

describe('--runs, --limit and --max-calls', () => {
  test('--runs defaults to 2: each case is asked twice per model — catches a default of 1', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('l1', 'LEGIT', 1)])
    const or = orStub(() => 0.5)
    try {
      const out = join(dir, 'out.json')
      const o = readOut(out, await replay(['--early-cases', casesPath, '--model', JEV, '--out', out], env(dir, or.url, `${DEAD}/v1/decisions`)))
      expect(or.seen).toHaveLength(4)
      for (const c of o.judges['early-stop'][JEV].cases) expect(c.probabilities).toEqual([0.5, 0.5])
    } finally {
      or.server.stop(true)
    }
  })

  test('--limit N takes the first N cases of each judge — catches a limit applied to the total or ignored', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1), earlyCase('e3', 'EARLY', 2), earlyCase('e4', 'LEGIT', 0)])
    const run = workRun(dir, 'run-delta', verdict('h-final', 'PASS'), { 1: verdict('h-r1', 'FAIL'), 2: verdict('h-r2', 'FAIL') })
    const or = orStub(() => 0.5)
    try {
      const out = join(dir, 'out.json')
      const o = readOut(out, await replay(
        ['--early-cases', casesPath, '--run', run, '--model', JEV, '--runs', '1', '--limit', '2', '--out', out],
        env(dir, or.url, `${DEAD}/v1/decisions`),
      ))
      expect(o.judges['early-stop'][JEV].cases.map((c: any) => c.id)).toEqual(['e1', 'e2'])
      expect(o.judges.hold[JEV].cases).toHaveLength(2)
      const early = or.seen.map((s) => markOf(s.body.state)).filter((m) => m && /^e\d$/.test(m)).sort()
      expect(early).toEqual(['e1', 'e2'])
      expect(or.seen).toHaveLength(4)
    } finally {
      or.server.stop(true)
    }
  })

  test('--max-calls refuses before any call when cases x models x runs exceeds it, runs at exactly the cap, and counts the cases left after --limit — catches a cap checked after calls went out', async () => {
    const dir = mkTmp('replay12-')
    const casesPath = writeCases(dir, [earlyCase('e1', 'EARLY', 0), earlyCase('e2', 'LEGIT', 1), earlyCase('e3', 'EARLY', 2)])
    const OTHER = 'vendor/other-judge'
    const or = orStub(() => 0.5)
    const oa = oaStub(() => 0.5)
    try {
      const e = env(dir, or.url, oa.url)
      // 3 cases x 2 models x 2 runs = 12
      const over = join(dir, 'over.json')
      const refused = await replay(['--early-cases', casesPath, '--model', `${JEV},${OTHER}`, '--runs', '2', '--max-calls', '11', '--out', over], e)
      expect(refused.code, 'a run over --max-calls must exit non-zero').not.toBe(0)
      expect(or.seen.length + oa.seen.length, 'a call went out before the cap refused').toBe(0)
      expect(existsSync(over)).toBe(false)
      expect(callLog(dir)).toEqual([])

      const at = join(dir, 'at.json')
      readOut(at, await replay(['--early-cases', casesPath, '--model', `${JEV},${OTHER}`, '--runs', '2', '--max-calls', '12', '--out', at], e))
      expect(or.seen).toHaveLength(12)

      // 1 case (after --limit) x 1 model x 1 run = 1
      or.seen.length = 0
      const pilot = join(dir, 'pilot.json')
      readOut(pilot, await replay(['--early-cases', casesPath, '--model', JEV, '--runs', '1', '--limit', '1', '--max-calls', '1', '--out', pilot], e))
      expect(or.seen).toHaveLength(1)
    } finally {
      or.server.stop(true)
      oa.server.stop(true)
    }
  })
})
