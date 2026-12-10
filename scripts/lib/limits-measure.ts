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
 * `kind:"workflow"` rows are work-run hosts: their turns count the host's polling, not agent work,
 * so they are only counted (workflowRows) and rolled into `runs`, never into the per-row statistics.
 * cacheHitRate and apiShare are ratios of sums (cache reads over all input classes; API time over
 * wall time), so a long row weighs more than a short one.
 * Work runs come from `source:"work"` rows, rowId `work:<runId>:r<round>:<taskId>`; a run's round
 * count is its highest round. `runs` joins those to the farm rows stamped with the same `runId`.
 * relaunchedAfterCap counts capped farm rows that a later row (another rowId) re-ran with the same
 * non-empty `promptSha256`; resumedAfterCap counts capped farm rows another row names in `resumedFrom`,
 * and a resumed row is never also a relaunch. capNote splits measured farm rows by their `capNote`
 * (true shown, false hidden, anything else unset) into rows and capped rows. work.byEffort groups work
 * rows by `effort` (missing or null is `unset`); work.problems sums their numeric `problems`.
 * Text output is the markdown body of the weekly audit's section.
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

export interface EffortGroup {
  effort: string
  rows: number
  labelled: number
  wrong: number
  wrongRate: number | null
}

export interface RunGroup {
  runId: string
  rounds: number | null
  rows: number
  tokensW: number
  cacheHitRate: number | null
  apiShare: number | null
}

export interface LimitsReport {
  since: string
  farm: {
    rows: number
    legacyRows: number
    workflowRows: number
    turns: Stats
    tokensW: Stats
    capped: { requests: number; tokens: number }
    cappedShare: number | null
    relaunchedAfterCap: number
    resumedAfterCap: number
    capNote: Record<CapNoteGroup, { rows: number; capped: number }>
    cacheHitRate: number | null
    apiShare: number | null
    subtypes: Record<string, number>
  }
  byRoute: RouteGroup[]
  work: { runs: number; maxRounds: number; atMaxRounds: number; rounds: Stats; byEffort: EffortGroup[]; problems: number }
  runs: RunGroup[]
}

export type CapNoteGroup = 'shown' | 'hidden' | 'unset'

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const num = (v: unknown): number => (isNum(v) ? v : 0)

interface Ratios {
  cacheRead: number
  inputAll: number
  apiMs: number
  wallMs: number
}

const newRatios = (): Ratios => ({ cacheRead: 0, inputAll: 0, apiMs: 0, wallMs: 0 })

function addRatios(t: Ratios, r: Record<string, any>): void {
  if (isObj(r.usage)) {
    const u = r.usage
    t.cacheRead += num(u.cache_read_input_tokens)
    t.inputAll += num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)
  }
  if (isNum(r.durationMs) && isNum(r.durationApiMs) && r.durationMs > 0) {
    t.apiMs += r.durationApiMs
    t.wallMs += r.durationMs
  }
}

const ratiosOf = (t: Ratios) => ({ cacheHitRate: t.inputAll ? t.cacheRead / t.inputAll : null, apiShare: t.wallMs ? t.apiMs / t.wallMs : null })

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
  let workflowRows = 0
  const farmRatios = newRatios()
  const subtypeCounts = new Map<string, number>()
  const groups = new Map<string, RouteGroup & { tokenSum: number; tokenRows: number; correct: number }>()
  const runRounds = new Map<string, number>()
  const runFarm = new Map<string, { rows: number; tokensW: number; ratios: Ratios }>()
  const efforts = new Map<string, EffortGroup>()
  let problems = 0
  const tsOf = (r: Record<string, any>) => (typeof r.ts === 'string' ? Date.parse(r.ts) : NaN)
  const shaOf = (r: Record<string, any>) => (typeof r.promptSha256 === 'string' ? r.promptSha256 : '')
  const bySha = new Map<string, { id: string; ts: number }[]>()
  for (const [id, r] of rows) {
    const sha = shaOf(r)
    if (!sha) continue
    let seen = bySha.get(sha)
    if (!seen) bySha.set(sha, (seen = []))
    seen.push({ id, ts: tsOf(r) })
  }
  let relaunchedAfterCap = 0
  let resumedAfterCap = 0
  const resumed = new Set<string>()
  for (const [id, r] of rows) if (typeof r.resumedFrom === 'string' && r.resumedFrom !== id) resumed.add(r.resumedFrom)
  const capNote: Record<CapNoteGroup, { rows: number; capped: number }> = { shown: { rows: 0, capped: 0 }, hidden: { rows: 0, capped: 0 }, unset: { rows: 0, capped: 0 } }

  for (const [id, r] of rows) {
    const ts = tsOf(r)
    if (!(ts >= sinceMs)) continue
    if (r.source === 'work') {
      const m = /^work:(.+):r(\d+):(.+)$/.exec(id)
      if (m) runRounds.set(m[1], Math.max(runRounds.get(m[1]) ?? 0, Number(m[2])))
      const effort = typeof r.effort === 'string' && r.effort ? r.effort : 'unset'
      let e = efforts.get(effort)
      if (!e) efforts.set(effort, (e = { effort, rows: 0, labelled: 0, wrong: 0, wrongRate: null }))
      e.rows++
      const v = verdicts.get(id)
      if (v) {
        e.labelled++
        if (v === 'wrong') e.wrong++
      }
      problems += num(r.problems)
      continue
    }
    if (typeof r.runId === 'string' && r.runId) {
      let run = runFarm.get(r.runId)
      if (!run) runFarm.set(r.runId, (run = { rows: 0, tokensW: 0, ratios: newRatios() }))
      run.rows++
      run.tokensW += num(r.tokensW)
      addRatios(run.ratios, r)
    }
    if (r.kind === 'workflow') {
      workflowRows++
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
    const isCapped = r.capped === 'requests' || r.capped === 'tokens'
    if (isCapped && resumed.has(id)) resumedAfterCap++
    else if (isCapped && bySha.get(shaOf(r))?.some(o => o.id !== id && o.ts > ts)) relaunchedAfterCap++
    const note = capNote[r.capNote === true ? 'shown' : r.capNote === false ? 'hidden' : 'unset']
    note.rows++
    if (isCapped) note.capped++
    addRatios(farmRatios, r)
    const subtype = typeof r.subtype === 'string' ? r.subtype : '(none)'
    subtypeCounts.set(subtype, (subtypeCounts.get(subtype) ?? 0) + 1)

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

  const byEffort = [...efforts.values()]
    .map(e => ({ ...e, wrongRate: e.labelled ? e.wrong / e.labelled : null }))
    .sort((a, b) => (a.effort < b.effort ? -1 : a.effort > b.effort ? 1 : 0))
  const rounds = [...runRounds.values()]
  const runs = [...new Set([...runRounds.keys(), ...runFarm.keys()])]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((runId): RunGroup => {
      const farm = runFarm.get(runId)
      return { runId, rounds: runRounds.get(runId) ?? null, rows: farm?.rows ?? 0, tokensW: farm?.tokensW ?? 0, ...ratiosOf(farm?.ratios ?? newRatios()) }
    })
  const subtypes = Object.fromEntries([...subtypeCounts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
  return {
    since,
    farm: {
      rows: turns.length,
      legacyRows,
      workflowRows,
      turns: stats(turns),
      tokensW: stats(tokens),
      capped,
      cappedShare: turns.length ? (capped.requests + capped.tokens) / turns.length : null,
      relaunchedAfterCap,
      resumedAfterCap,
      capNote,
      ...ratiosOf(farmRatios),
      subtypes,
    },
    byRoute,
    work: { runs: rounds.length, maxRounds, atMaxRounds: rounds.filter(n => n >= maxRounds).length, rounds: stats(rounds), byEffort, problems },
    runs,
  }
}

const fmt = (v: number | null, digits = 0) => (v === null ? '-' : digits ? v.toFixed(digits) : Math.round(v).toLocaleString('en-US'))
const pct = (k: number, n: number) => (n ? `${k}/${n} (${((100 * k) / n).toFixed(1)}%)` : `${k}/0`)
const line = (s: Stats) => `n=${s.n} p50=${fmt(s.p50)} p90=${fmt(s.p90)} p99=${fmt(s.p99)} max=${fmt(s.max)}`
const share = (v: number | null) => (v === null ? '-' : `${(100 * v).toFixed(1)}%`)

export function renderMarkdown(r: LimitsReport, file: string): string {
  const f = r.farm
  const subtypes = Object.entries(f.subtypes).map(([k, n]) => `${k} ${n}`).join(', ') || '-'
  const byEffort = r.work.byEffort.map(e => `${e.effort} rows=${e.rows} wrong ${pct(e.wrong, e.labelled)}`).join('; ') || '-'
  const out = [
    `Since ${r.since}, from \`${file}\`. Measured only; no limit changes until docs/DESIGN-routing.md's rule says so.`,
    '',
    `- requests per row (FARM_MAX_TURNS=250): ${line(f.turns)}`,
    `- tokensW per row (cap 4,000,000 W): ${line(f.tokensW)}`,
    `- capped shares: requests ${pct(f.capped.requests, f.rows)}, tokens ${pct(f.capped.tokens, f.rows)}`,
    `- capped rows relaunched later with the same prompt: ${pct(f.relaunchedAfterCap, f.capped.requests + f.capped.tokens)}`,
    `- capped rows by cap note: shown ${pct(f.capNote.shown.capped, f.capNote.shown.rows)}, hidden ${pct(f.capNote.hidden.capped, f.capNote.hidden.rows)}, unset ${pct(f.capNote.unset.capped, f.capNote.unset.rows)}; capped rows resumed from their session: ${pct(f.resumedAfterCap, f.capped.requests + f.capped.tokens)}`,
    `- cache hit rate: ${share(f.cacheHitRate)}`,
    `- API time share: ${share(f.apiShare)}`,
    `- result subtypes: ${subtypes}`,
    `- rows without \`turns\` (legacy, not measured): ${f.legacyRows}`,
    `- rounds per work run (maxRounds=${r.work.maxRounds}): runs=${r.work.runs} p50=${fmt(r.work.rounds.p50)} p90=${fmt(r.work.rounds.p90)} max=${fmt(r.work.rounds.max)}, at maxRounds ${pct(r.work.atMaxRounds, r.work.runs)}`,
    `- work rows by effort: ${byEffort}`,
    `- problems reported by work legs: ${r.work.problems}`,
    '',
  ]
  if (!r.byRoute.length) out.push('_No measured farm rows by kind x model x effort._')
  else {
    out.push('| kind | model | effort | rows | labelled | wrong | wrong rate | mean tokensW | tokensW per correct row |')
    out.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const g of r.byRoute)
      out.push(`| ${g.kind} | \`${g.model}\` | ${g.effort} | ${g.rows} | ${g.labelled} | ${g.wrong} | ${fmt(g.wrongRate, 2)} | ${fmt(g.meanTokensW)} | ${fmt(g.tokensWPerCorrect)} |`)
  }
  out.push('')
  if (!r.runs.length) out.push('_No work runs with a runId._')
  else {
    out.push('| run | rounds | rows | tokensW | cache hit | API share |')
    out.push('| --- | ---: | ---: | ---: | ---: | ---: |')
    for (const run of r.runs)
      out.push(`| \`${run.runId}\` | ${fmt(run.rounds)} | ${run.rows} | ${fmt(run.tokensW)} | ${share(run.cacheHitRate)} | ${share(run.apiShare)} |`)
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
