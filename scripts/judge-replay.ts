#!/usr/bin/env bun
// judge-replay: replay labelled judge cases against one or more judge models and score how well each
// model's probabilities separate the labels. Read-only: no hook changes, and the only file it leaves is --out.
//
//   bun scripts/judge-replay.ts [--early-cases <cases.json>] [--run <work run dir>]... --model a,b,...
//       [--runs N (default 2)] [--limit N] [--max-calls N] [--concurrency N (default 4)] --out <path>
//
// Early-stop cases (--early-cases; the labelled set is ~/.local/state/workflows/early-stop-cal/cases.json and
// holds private session text, so it never enters the repo): judgeState over the case's request, final
// message and context, asked INSTRUCTIONS under QUESTION_KEY, as hooks/early-stop.ts asks. EARLY is positive.
// Hold cases (--run, repeatable): result.json with verdict PASS is MET, each result-round<N>.json with
// verdict FAIL is UNMET; runFacts over that file, asked goalQuestions with args.json's goal, as
// hooks/work-hold.ts asks. A case id is `<run dir name>/<file>`.
//
// Every model gets the identical state and question, cache and fallback off, so an answer comes from the
// model named: gpt-6-luna through lunaFallback's OpenAI Decisions call, any other model through
// decisionsCall's OpenRouter one. Each call is in the Jev call log under the caller judge-replay.
//
// --out JSON: { runs, models, judges: { <judge>: { <model>: { answered, unavailable, bar, falsePositives,
// falseNegatives, auc, bestBar, bestBarErrors, cases: [{ id, label, probabilities }] } } } }. A case's score is
// the mean of its answered runs; bar is decisionThreshold of the production bar over the model's replies
// (0.95 for an OpenAI answer). A case no run answered is unavailable, never a 0, and with nothing answered
// every metric is null. No state or case text reaches --out or stdout.
import { isMainThread, parentPort, Worker } from 'node:worker_threads'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DEFAULT_THRESHOLD, INSTRUCTIONS, QUESTION_KEY, judgeState } from '../hooks/early-stop.ts'
import {
  GOAL_THRESHOLD, LUNA_MODEL, decisionThreshold, decisionsCall, goalQuestions, lunaFallback, runFacts,
} from '../hooks/work-hold.ts'

const CALLER = 'judge-replay'
/** decisionsCall's default request cap, given to both transports alike. */
const MAX_TIME_SECONDS = 60

type Questions = ReturnType<typeof goalQuestions>
type JudgeName = 'early-stop' | 'hold'
interface Case { id: string; label: string; positive: boolean; state: string; questions: Questions }
interface Judge { name: JudgeName; bar: number; cases: Case[] }
/** One answered ask: the probability, and the bar production holds that reply to. */
interface Answer { p: number; bar: number }
interface Job { model: string; state: string; questions: Questions; bar: number }

class Refusal extends Error {}

// ------------------------------------------------------------------------------------------ the ask

function ask({ model, state, questions, bar }: Job): Answer | null {
  const r = model === LUNA_MODEL
    ? lunaFallback(state, questions, {
        caller: CALLER, session: process.env.CLAUDE_CODE_SESSION_ID || '-', cwd: process.cwd(),
        stateBytes: Buffer.byteLength(state), questions: Object.keys(questions).length,
      }, MAX_TIME_SECONDS)
    : decisionsCall(state, questions, { model, caller: CALLER, cache: false, fallback: false, maxTimeSeconds: MAX_TIME_SECONDS })
  if (!r?.stdout) return null
  try {
    const p = JSON.parse(r.stdout)?.answers?.[Object.keys(questions)[0]]?.noul
    return typeof p === 'number' && Number.isFinite(p) ? { p, bar: decisionThreshold(r.stdout, bar) } : null
  } catch {
    return null
  }
}

/** The asks, `concurrency` at a time: both transports block on a curl child, so each lane is a worker thread. */
async function askAll(jobs: Job[], concurrency: number): Promise<(Answer | null)[]> {
  const out: (Answer | null)[] = jobs.map(() => null)
  let next = 0
  const lane = () => new Promise<void>((done, fail) => {
    const w = new Worker(import.meta.path)
    const feed = () => {
      if (next >= jobs.length) {
        void w.terminate()
        return done()
      }
      const i = next++
      w.postMessage({ i, job: jobs[i] })
    }
    w.on('message', (m: { i: number; answer: Answer | null }) => {
      out[m.i] = m.answer
      feed()
    })
    w.on('error', fail)
    feed()
  })
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, lane))
  return out
}

// ---------------------------------------------------------------------------------------- the cases

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function earlyCases(path: string): Case[] {
  const list = readJson(path)?.cases
  if (!Array.isArray(list)) throw new Refusal(`${path}: no "cases" array`)
  const questions = { [QUESTION_KEY]: { type: 'noul', instructions: INSTRUCTIONS } }
  return list.map((c: any, n: number) => {
    const id = String(c?.id ?? n)
    if (c?.label !== 'EARLY' && c?.label !== 'LEGIT') throw new Refusal(`${path}: case ${id} is labelled neither EARLY nor LEGIT`)
    if (typeof c.request !== 'string' || typeof c.finalMessage !== 'string')
      throw new Refusal(`${path}: case ${id} has no request or finalMessage string`)
    return { id, label: c.label, positive: c.label === 'EARLY', state: judgeState(c.request, c.finalMessage, c.context ?? undefined), questions }
  })
}

/** A result file's verdict, from its last element when it is an array (as the hook's readResult reads it). */
function verdictOf(path: string): unknown {
  const raw = readJson(path)
  return (Array.isArray(raw) ? raw[raw.length - 1] : raw)?.verdict
}

/**
 * runFacts over a round file as the run's result, through a view of symlinks outside the run dir, which is
 * never written. The header names <run>/result.json, as the hook's would had that round been final, so the
 * file name does not hand the judge the label.
 */
function roundFacts(run: string, file: string, scratch: string): string {
  const view = mkdtempSync(join(scratch, 'view-'))
  symlinkSync(join(run, 'args.json'), join(view, 'args.json'))
  symlinkSync(join(run, file), join(view, 'result.json'))
  return runFacts(view).replace(join(view, 'result.json'), join(run, 'result.json'))
}

/** A work run's hold cases, failed rounds in round order and then the passing result.json. */
function holdCases(dir: string, scratch: string): Case[] {
  const run = resolve(dir)
  const goal = readJson(join(run, 'args.json'))?.goal
  if (typeof goal !== 'string' || !goal) throw new Refusal(`${run}: args.json names no goal`)
  const rounds = readdirSync(run)
    .map((f) => ({ f, n: Number(f.match(/^result-round(\d+)\.json$/)?.[1]) }))
    .filter((r) => Number.isInteger(r.n))
    .sort((a, b) => a.n - b.n)
    .map((r) => r.f)
  const cases: Case[] = []
  for (const file of [...rounds, 'result.json']) {
    const final = file === 'result.json'
    if (verdictOf(join(run, file)) !== (final ? 'PASS' : 'FAIL')) continue
    const state = final ? runFacts(run) : roundFacts(run, file, scratch)
    if (!state) continue
    cases.push({ id: `${basename(run)}/${file}`, label: final ? 'MET' : 'UNMET', positive: final, state, questions: goalQuestions(goal, true) })
  }
  return cases
}

// -------------------------------------------------------------------------------------- the metrics

interface Metrics {
  bar: number | null
  falsePositives: number | null
  falseNegatives: number | null
  auc: number | null
  bestBar: number | null
  bestBarErrors: number | null
}

/** Errors at `bar` (positive iff p >= bar), AUC with ties as half, and the bar with fewest errors, nearest `bar` on a tie. */
function metrics(scored: { positive: boolean; p: number }[], bar: number | null): Metrics {
  if (!scored.length || bar === null)
    return { bar: null, falsePositives: null, falseNegatives: null, auc: null, bestBar: null, bestBarErrors: null }
  const errorsAt = (t: number) => ({
    fp: scored.filter((s) => !s.positive && s.p >= t).length,
    fn: scored.filter((s) => s.positive && s.p < t).length,
  })
  const pos = scored.filter((s) => s.positive).map((s) => s.p)
  const neg = scored.filter((s) => !s.positive).map((s) => s.p)
  const wins = pos.reduce((sum, a) => sum + neg.reduce((w, b) => w + (a > b ? 1 : a === b ? 0.5 : 0), 0), 0)
  // One candidate per split of the distinct scores: below all, between each neighbouring pair, above all
  // (that last only while it is still a bar in [0, 1]).
  const u = [...new Set(scored.map((s) => s.p))].sort((a, b) => a - b)
  const top = u[u.length - 1]
  const candidates = [u[0] / 2, ...u.slice(1).map((v, k) => (u[k] + v) / 2), ...(top < 1 ? [(top + 1) / 2] : [])]
  let best = { bar: candidates[0], errors: Infinity }
  for (const t of candidates) {
    const e = errorsAt(t)
    const errors = e.fp + e.fn
    if (errors < best.errors || (errors === best.errors && Math.abs(t - bar) < Math.abs(best.bar - bar))) best = { bar: t, errors }
  }
  const at = errorsAt(bar)
  return {
    bar,
    falsePositives: at.fp,
    falseNegatives: at.fn,
    auc: pos.length && neg.length ? wins / (pos.length * neg.length) : null,
    bestBar: best.bar,
    bestBarErrors: best.errors,
  }
}

/** One judge x model: per-case run probabilities, the counts, and the metrics over the answered cases. */
function report(cases: Case[], answers: (Answer | null)[][]) {
  const rows = cases.map((c, k) => ({ id: c.id, label: c.label, probabilities: answers[k].map((a) => a?.p ?? null) }))
  const scored = cases.flatMap((c, k) => {
    const ps = answers[k].filter((a): a is Answer => a !== null).map((a) => a.p)
    return ps.length ? [{ positive: c.positive, p: ps.reduce((s, p) => s + p, 0) / ps.length }] : []
  })
  const bars = answers.flat().filter((a): a is Answer => a !== null).map((a) => a.bar)
  return {
    answered: scored.length,
    unavailable: cases.length - scored.length,
    ...metrics(scored, bars.length ? Math.max(...bars) : null),
    cases: rows,
  }
}

// ----------------------------------------------------------------------------------------- the CLI

const USAGE =
  'usage: judge-replay.ts [--early-cases <cases.json>] [--run <work run dir>]... --model a,b,... ' +
  '[--runs N] [--limit N] [--max-calls N] [--concurrency N] --out <path>'

function parseArgs(argv: string[]) {
  const o = {
    earlyCases: null as string | null, runDirs: [] as string[], models: [] as string[],
    runs: 2, limit: null as number | null, maxCalls: null as number | null, concurrency: 4, out: null as string | null,
  }
  const count = (flag: string, v: string | undefined, min: number): number => {
    const n = Number(v)
    if (!Number.isInteger(n) || n < min) throw new Refusal(`${flag} takes a whole number >= ${min}\n${USAGE}`)
    return n
  }
  for (let k = 0; k < argv.length; k += 2) {
    const [flag, v] = [argv[k], argv[k + 1]]
    if (v === undefined) throw new Refusal(`${flag} takes a value\n${USAGE}`)
    if (flag === '--early-cases') o.earlyCases = v
    else if (flag === '--run') o.runDirs.push(v)
    else if (flag === '--model') o.models.push(...v.split(',').map((m) => m.trim()).filter(Boolean))
    else if (flag === '--runs') o.runs = count(flag, v, 1)
    else if (flag === '--limit') o.limit = count(flag, v, 1)
    else if (flag === '--max-calls') o.maxCalls = count(flag, v, 0)
    else if (flag === '--concurrency') o.concurrency = count(flag, v, 1)
    else if (flag === '--out') o.out = v
    else throw new Refusal(`unknown argument ${flag}\n${USAGE}`)
  }
  o.models = [...new Set(o.models)]
  if (!o.models.length || !o.out || (!o.earlyCases && !o.runDirs.length))
    throw new Refusal(`--model, --out and at least one of --early-cases or --run are required\n${USAGE}`)
  return o
}

function loadJudges(o: ReturnType<typeof parseArgs>): Judge[] {
  const judges: Judge[] = []
  if (o.earlyCases) judges.push({ name: 'early-stop', bar: DEFAULT_THRESHOLD, cases: earlyCases(o.earlyCases) })
  if (o.runDirs.length) {
    const scratch = mkdtempSync(join(tmpdir(), 'judge-replay-'))
    try {
      judges.push({ name: 'hold', bar: GOAL_THRESHOLD, cases: o.runDirs.flatMap((d) => holdCases(d, scratch)) })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
  for (const j of judges) if (o.limit !== null) j.cases = j.cases.slice(0, o.limit)
  return judges
}

const fmt = (x: number | null, digits = 0) => (x === null ? '-' : x.toFixed(digits))

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2))
  const judges = loadJudges(o)
  const calls = judges.reduce((n, j) => n + j.cases.length, 0) * o.models.length * o.runs
  if (o.maxCalls !== null && calls > o.maxCalls)
    throw new Refusal(`${calls} calls (cases x models x runs) exceed --max-calls ${o.maxCalls}; nothing was asked`)

  // Run-major, so a case's repeat is never queued behind itself.
  const slots: { judge: number; c: number; model: number; run: number }[] = []
  for (let run = 0; run < o.runs; run++)
    judges.forEach((j, judge) => j.cases.forEach((_, c) => o.models.forEach((_, model) => slots.push({ judge, c, model, run }))))
  const answers = await askAll(slots.map((s) => {
    const j = judges[s.judge]
    return { model: o.models[s.model], state: j.cases[s.c].state, questions: j.cases[s.c].questions, bar: j.bar }
  }), o.concurrency)

  const grid = judges.map((j) => o.models.map(() => j.cases.map(() => Array<Answer | null>(o.runs).fill(null))))
  slots.forEach((s, k) => (grid[s.judge][s.model][s.c][s.run] = answers[k]))
  const out = {
    runs: o.runs,
    models: o.models,
    judges: Object.fromEntries(judges.map((j, ji) => [
      j.name, Object.fromEntries(o.models.map((m, mi) => [m, report(j.cases, grid[ji][mi])])),
    ])),
  }
  mkdirSync(dirname(resolve(o.out!)), { recursive: true })
  writeFileSync(o.out!, JSON.stringify(out, null, 2) + '\n')

  const head = ['judge', 'model', 'answered', 'unavailable', 'bar', 'FP', 'FN', 'AUC', 'best bar', 'best errors']
  const table = [head, ...judges.flatMap((j) => o.models.map((m) => {
    const r = out.judges[j.name][m]
    return [j.name, m, String(r.answered), String(r.unavailable), fmt(r.bar, 2), fmt(r.falsePositives), fmt(r.falseNegatives),
      fmt(r.auc, 3), fmt(r.bestBar, 3), fmt(r.bestBarErrors)]
  }))]
  const widths = head.map((_, i) => Math.max(...table.map((row) => row[i].length)))
  console.log(table.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n'))
  console.error(`judge-replay: ${calls} calls; wrote ${o.out}`)
  return 0
}

if (!isMainThread) {
  parentPort!.on('message', (m: { i: number; job: Job }) => parentPort!.postMessage({ i: m.i, answer: ask(m.job) }))
} else if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`judge-replay: ${e instanceof Refusal ? e.message : e?.stack || e}`)
      process.exit(e instanceof Refusal ? 2 : 1)
    },
  )
}
