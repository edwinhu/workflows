/**
 * limits-measure — the measurement recipe for the fixed limits: FARM_MAX_TURNS=250 requests per
 * row, the 4,000,000 W token cap per row, work maxRounds=6, and the routing.json effort levels.
 * Read-only over the outcomes file farm.sh and work-outcomes.ts append to; it measures the limits
 * and never changes one. What each number decides is in docs/DESIGN-routing.md, "Measuring the limits".
 *
 *   bun scripts/lib/limits-measure.ts --since <ISO date> [--file <farm-outcomes.jsonl>] [--max-rounds 6] [--json]
 *
 * --file defaults to $FARM_OUTCOMES, else ~/.local/state/workflows/farm-outcomes.jsonl.
 * A row counts when its `ts` is at or after --since. A rowId's LAST row line and LAST verdict win.
 * Farm rows are `type:"row"` lines without `source:"work"`; only those carrying a numeric `turns`
 * are measured, older ones are counted as legacyRows. Percentiles are nearest-rank.
 * Work runs come from `source:"work"` rows, rowId `work:<runId>:r<round>:<taskId>`; a run's round
 * count is its highest round. Text output is the markdown body of the weekly audit's section.
 *
 * Exit 0; 2 on a bad argument or a missing outcomes file (stderr says which).
 */
import { existsSync, readFileSync } from 'node:fs'
import { DEFAULT_OUTCOMES } from './route.ts'

export interface Stats {
  n: number
  p50: number | null
  p90: number | null
  p99: number | null
  max: number | null
}

export interface RouteGroup {
  kind: string
  model: string
  effort: string
  rows: number
  labelled: number
  wrong: number
  wrongRate: number | null
  meanTokensW: number | null
  tokensWPerCorrect: number | null
}

export interface LimitsReport {
  since: string
  farm: {
    rows: number
    legacyRows: number
    turns: Stats
    tokensW: Stats
    capped: { requests: number; tokens: number }
    cappedShare: number | null
  }
  byRoute: RouteGroup[]
  work: { runs: number; maxRounds: number; atMaxRounds: number; rounds: Stats }
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function nearestRank(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1]
}

export function stats(values: number[]): Stats {
  const s = [...values].sort((a, b) => a - b)
  return { n: s.length, p50: nearestRank(s, 50), p90: nearestRank(s, 90), p99: nearestRank(s, 99), max: s.length ? s[s.length - 1] : null }
}

function modelOf(r: Record<string, any>): string {
  return (
    (isObj(r.route) && typeof r.route.model === 'string' && r.route.model) ||
    (Array.isArray(r.models) && typeof r.models[0] === 'string' && r.models[0]) ||
    (isObj(r.route) && typeof r.route.provider === 'string' && `${r.route.provider}:(unpinned)`) ||
    '(unknown)'
  )
}

export function measure(text: string, since: string, maxRounds = 6): LimitsReport {
  const sinceMs = Date.parse(since)
  const rows = new Map<string, Record<string, any>>()
  const verdicts = new Map<string, string>()
  for (const l of text.split('\n')) {
    if (!l.trim()) continue
    let o: unknown
    try {
      o = JSON.parse(l)
    } catch {
      continue
    }
    if (!isObj(o) || typeof o.rowId !== 'string') continue
    if (o.type === 'row') rows.set(o.rowId, o)
    else if (o.type === 'verdict' && (o.verdict === 'correct' || o.verdict === 'wrong')) verdicts.set(o.rowId, o.verdict)
  }

  const turns: number[] = []
  const tokens: number[] = []
  const capped = { requests: 0, tokens: 0 }
  let legacyRows = 0
  const groups = new Map<string, RouteGroup & { tokenSum: number; tokenRows: number; correct: number }>()
  const runRounds = new Map<string, number>()

  for (const [id, r] of rows) {
    const ts = typeof r.ts === 'string' ? Date.parse(r.ts) : NaN
    if (!(ts >= sinceMs)) continue
    if (r.source === 'work') {
      const m = /^work:(.+):r(\d+):(.+)$/.exec(id)
      if (m) runRounds.set(m[1], Math.max(runRounds.get(m[1]) ?? 0, Number(m[2])))
      continue
    }
    if (!isNum(r.turns)) {
      legacyRows++
      continue
    }
    turns.push(r.turns)
    if (isNum(r.tokensW)) tokens.push(r.tokensW)
    if (r.capped === 'requests') capped.requests++
    else if (r.capped === 'tokens') capped.tokens++

    const kind = typeof r.kind === 'string' && r.kind ? r.kind : '(none)'
    const model = modelOf(r)
    const effort = typeof r.effort === 'string' && r.effort ? r.effort : '(default)'
    const key = `${kind}\t${model}\t${effort}`
    let g = groups.get(key)
    if (!g)
      groups.set(key, (g = { kind, model, effort, rows: 0, labelled: 0, wrong: 0, wrongRate: null, meanTokensW: null, tokensWPerCorrect: null, tokenSum: 0, tokenRows: 0, correct: 0 }))
    g.rows++
    if (isNum(r.tokensW)) {
      g.tokenSum += r.tokensW
      g.tokenRows++
    }
    const v = verdicts.get(id)
    if (!v) continue
    g.labelled++
    if (v === 'wrong') g.wrong++
    else g.correct++
  }

  const byRoute = [...groups.values()]
    .map(({ tokenSum, tokenRows, correct, ...g }) => ({
      ...g,
      wrongRate: g.labelled ? g.wrong / g.labelled : null,
      meanTokensW: tokenRows ? tokenSum / tokenRows : null,
      tokensWPerCorrect: correct ? tokenSum / correct : null,
    }))
    .sort((a, b) => (a.kind !== b.kind ? (a.kind < b.kind ? -1 : 1) : a.model !== b.model ? (a.model < b.model ? -1 : 1) : a.effort < b.effort ? -1 : a.effort > b.effort ? 1 : 0))

  const rounds = [...runRounds.values()]
  return {
    since,
    farm: {
      rows: turns.length,
      legacyRows,
      turns: stats(turns),
      tokensW: stats(tokens),
      capped,
      cappedShare: turns.length ? (capped.requests + capped.tokens) / turns.length : null,
    },
    byRoute,
    work: { runs: rounds.length, maxRounds, atMaxRounds: rounds.filter(n => n >= maxRounds).length, rounds: stats(rounds) },
  }
}

const fmt = (v: number | null, digits = 0) => (v === null ? '-' : digits ? v.toFixed(digits) : Math.round(v).toLocaleString('en-US'))
const pct = (k: number, n: number) => (n ? `${k}/${n} (${((100 * k) / n).toFixed(1)}%)` : `${k}/0`)
const line = (s: Stats) => `n=${s.n} p50=${fmt(s.p50)} p90=${fmt(s.p90)} p99=${fmt(s.p99)} max=${fmt(s.max)}`

export function renderMarkdown(r: LimitsReport, file: string): string {
  const f = r.farm
  const out = [
    `Since ${r.since}, from \`${file}\`. Measured only; no limit changes until docs/DESIGN-routing.md's rule says so.`,
    '',
    `- requests per row (FARM_MAX_TURNS=250): ${line(f.turns)}`,
    `- tokensW per row (cap 4,000,000 W): ${line(f.tokensW)}`,
    `- capped shares: requests ${pct(f.capped.requests, f.rows)}, tokens ${pct(f.capped.tokens, f.rows)}`,
    `- rows without \`turns\` (legacy, not measured): ${f.legacyRows}`,
    `- rounds per work run (maxRounds=${r.work.maxRounds}): runs=${r.work.runs} p50=${fmt(r.work.rounds.p50)} p90=${fmt(r.work.rounds.p90)} max=${fmt(r.work.rounds.max)}, at maxRounds ${pct(r.work.atMaxRounds, r.work.runs)}`,
    '',
  ]
  if (!r.byRoute.length) out.push('_No measured farm rows by kind x model x effort._')
  else {
    out.push('| kind | model | effort | rows | labelled | wrong | wrong rate | mean tokensW | tokensW per correct row |')
    out.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const g of r.byRoute)
      out.push(`| ${g.kind} | \`${g.model}\` | ${g.effort} | ${g.rows} | ${g.labelled} | ${g.wrong} | ${fmt(g.wrongRate, 2)} | ${fmt(g.meanTokensW)} | ${fmt(g.tokensWPerCorrect)} |`)
  }
  return `${out.join('\n')}\n`
}

const USAGE = 'usage: limits-measure.ts --since <ISO date> [--file <farm-outcomes.jsonl>] [--max-rounds N] [--json]'

function cli(argv: string[]): number {
  let file: string | undefined
  let since: string | undefined
  let maxRounds = 6
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') json = true
    else if (a === '--file' || a === '--since' || a === '--max-rounds') {
      const v = argv[++i]
      if (v === undefined) return refuse(`limits-measure: ${a} needs a value\n${USAGE}`)
      if (a === '--file') file = v
      else if (a === '--since') since = v
      else {
        maxRounds = Number(v)
        if (!Number.isInteger(maxRounds) || maxRounds < 1) return refuse(`limits-measure: --max-rounds must be a positive integer, got ${v}`)
      }
    } else return refuse(`limits-measure: unknown argument ${a}\n${USAGE}`)
  }
  if (since === undefined) return refuse(`limits-measure: --since is required\n${USAGE}`)
  if (Number.isNaN(Date.parse(since))) return refuse(`limits-measure: --since is not a date: ${since}`)
  const path = file ?? DEFAULT_OUTCOMES()
  if (!existsSync(path)) return refuse(`limits-measure: no outcomes file at ${path}`)
  const report = measure(readFileSync(path, 'utf8'), since, maxRounds)
  process.stdout.write(json ? `${JSON.stringify(report)}\n` : renderMarkdown(report, path))
  return 0
}

function refuse(msg: string): number {
  process.stderr.write(`${msg}\n`)
  return 2
}

if (import.meta.main) process.exitCode = cli(process.argv.slice(2))
