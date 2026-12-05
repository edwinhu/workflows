// Pure state for the watcher mod (hooks/watch/watcher.ts): parse the farm-events stream, classify each
// run, and render the status line, the /farm table and the wake text. No `$`, no I/O, so plain
// `bun test` covers it (tests/farm-watch-runs.test.ts) as well as the mod kit.
//
// THE STREAM is $TMPDIR/farm-events/<session id>/<pid>.ndjson, written by farm.sh, work-round.sh,
// work-loop.sh, grind.sh and, into the PARENT session's directory, a spawned child's spawn-report.sh:
// `<prefix>: START <label> k=v ...`, `CLAIM <label> path=<p> `,
// `DONE <label> <status> ...`, values percent-encoded by enc(). The directory's session key IS the
// ownership marker; the filename is the pid that lives for the whole run.

/** A run that finishes later than this after its start is history, not news: the watcher does not wake for it. */
export const WAKE_HORIZON_MS = 24 * 3600_000

/** Past the wake horizon at `nowMs`? A grind loop runs for days, so its clock is its latest activity
 *  (the event file's mtime moves with every START, WAIT and DONE line), not its START; a stale file
 *  from a long-dead session still falls past it. Every other kind measures from START. */
export function pastHorizon(v: { kind?: string; startedMs: number; fileMtimeMs?: number }, nowMs: number): boolean {
  const from = v.kind === 'grind' ? Math.max(v.startedMs, v.fileMtimeMs ?? 0) : v.startedMs
  return !!from && nowMs - from > WAKE_HORIZON_MS
}

/** The watcher's tick period. */
export const TICK_MS = 15_000

/** Written into the session's event directory by every tick that completes: epoch seconds. It is the
 *  only evidence the watcher runs in a session — Claude Code can skip loading plugin mods altogether
 *  (version below 2.1.287, or its `tengu_plugin_hooks_modules` rollout switch served off), and nothing
 *  else a hook or script can read says so. Not `<pid>.ndjson`, so no reader takes it for a run. */
export const BEACON = 'watcher.alive'

/** A beacon older than this means no watcher ticks in that session: four missed ticks. */
export const BEACON_FRESH_MS = 4 * TICK_MS

/** Is a beacon's content (epoch seconds) fresh at `nowMs`? */
export function beaconFresh(text: string | undefined, nowMs: number): boolean {
  const s = (text ?? '').trim()
  if (!/^\d+$/.test(s)) return false
  const age = nowMs - Number(s) * 1000
  return age >= -BEACON_FRESH_MS && age <= BEACON_FRESH_MS
}

const WORK_HEARTBEAT = /^\s*and\?\s*\(\s*work\s+run\s+(\S+)\s*\)\s*$/
const FARM_HEARTBEAT = /^\s*and\?\s*\(\s*farm\s+(\S+)\s*\)\s*$/

export type Heartbeat = { kind: 'work' | 'farm'; target: string }

/** Parse a work-dispatch (`and? (work run <id>)`) or farm.sh (`and? (farm <label>)`) heartbeat cron prompt. */
export function parseHeartbeat(text: string): Heartbeat | null {
  const w = WORK_HEARTBEAT.exec(text)
  if (w) return { kind: 'work', target: w[1]! }
  const f = FARM_HEARTBEAT.exec(text)
  if (f) return { kind: 'farm', target: f[1]! }
  return null
}

const AFK_STAMPED = /^and\? \(afk until (\d{4}-\d\d-\d\dT\d\d:\d\d):/
const AFK_LEGACY = /^and\? \(afk:/

export type AfkHeartbeat =
  | { kind: 'stamped'; stamp: string; untilMs: number }
  | { kind: 'legacy' }

/** Parse an afk heartbeat cron prompt: stamped (`and? (afk until YYYY-MM-DDTHH:MM:...`) or legacy (`and? (afk:...`). */
export function parseAfkHeartbeat(text: string): AfkHeartbeat | null {
  const m = AFK_STAMPED.exec(text)
  if (m) {
    const stamp = m[1]!
    const [datePart, timePart] = stamp.split('T')
    const [y, mo, d] = datePart!.split('-').map(Number)
    const [h, mi] = timePart!.split(':').map(Number)
    // Local wall-clock time; reject rolled-over dates (e.g. Feb 31) so malformed stamps pass through.
    const dt = new Date(y!, mo! - 1, d!, h!, mi!, 0, 0)
    if (dt.getFullYear() !== y || dt.getMonth() !== mo! - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) {
      return null
    }
    return { kind: 'stamped', stamp, untilMs: dt.getTime() }
  }
  if (AFK_LEGACY.test(text)) return { kind: 'legacy' }
  return null
}

/** Whether a work-hold JSON payload is still before its ceiling at `nowMs`. Throws on malformed input. */
export function holdLive(text: string, nowMs: number): boolean {
  const s = JSON.parse(text) as { startedAt?: unknown; ceilingMinutes?: unknown }
  if (typeof s.startedAt !== 'number' || typeof s.ceilingMinutes !== 'number') {
    throw new Error('invalid hold state')
  }
  return (s.startedAt + s.ceilingMinutes * 60) * 1000 > nowMs
}

/**
 * The in-flight wakeable view a heartbeat cron prompt is polling, if it is still running within the
 * wake horizon and has nothing to report yet. Callers also check that the watcher beacon is fresh and,
 * for a work run, that `result.json` does not exist in `v.runDir`.
 */
export function quietHeartbeatRun(hb: Heartbeat, views: View[], nowMs: number): View | undefined {
  for (const v of wakeable(views)) {
    if (v.state !== 'running' || v.wait || pastHorizon(v, nowMs)) continue
    if (hb.kind === 'work') {
      if ((v.kind === 'work-round' || v.kind === 'work-loop') && v.runDir && basename(v.runDir) === hb.target) return v
    } else if (v.kind === 'farm' && !v.artifactsPresent && (v.label === hb.target || (!!v.out && basename(dirname(v.out)) === hb.target))) {
      return v
    }
  }
  return undefined
}

export type Run = {
  id: string
  file: string
  pid: number
  prefix: string
  label: string
  cwd: string
  out: string
  claims: string[]
  /** Epoch seconds from the START line's t=, absent on lines written before it existed. */
  t?: number
  /** Harness-owned run (START carried attended=1): the harness's own exit notice reports it. */
  attended?: boolean
  /** The event file's mtime (ms), set by its reader; grind measures its wake horizon from it, and a finished work-loop's end is it. */
  fileMtimeMs?: number
  done?: { status: string; detail: string }
  /** The newest WAIT line (grind: a gate shut N passes running). Informational: the run is still live. */
  wait?: { waits: number; why: string; script: string }
}

export type Kind = 'farm' | 'work-round' | 'work-loop' | 'grind' | 'spawn'

export type View = Run & {
  kind: Kind
  /** The work run directory for work-round / work-loop, and for a farm row nested inside one. */
  runDir?: string
  nested: boolean
  alive: boolean
  artifactsPresent: boolean
  /** Some artifact exists non-empty but predates the run's START: an earlier run's, not this one's. */
  artifactsStale: boolean
  /** The artifacts absent or empty, and those present but older than START, each in artifactsOf order. */
  missingArtifacts: string[]
  staleArtifacts: string[]
  state: 'running' | 'done' | 'gone' | 'superseded'
  startedMs: number
  /** For a work-loop: loop.exit's content when present. */
  loopExit?: string
  /** For work: round number and phase, read from loop.log / run*.log. */
  round?: string
  phase?: string
}

export function dec(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

const LINE = /^(\w[\w-]*): (START|CLAIM|DONE|WAIT) (\S+)(?: (.*))?$/

function fields(rest: string): Record<string, string> {
  const f: Record<string, string> = {}
  for (const tok of rest.split(' ')) {
    const i = tok.indexOf('=')
    if (i > 0) f[tok.slice(0, i)] = dec(tok.slice(i + 1))
  }
  return f
}

/** One event file's runs, in START order. `sid` and `pid` make the id; `fallbackStartMs` stands in
 *  for a START with no t=. A DONE pairs with the oldest open START of its label; a DONE whose label
 *  matches none (grind writes its terminal STATE there) closes the file's only open run. */
export function parseEvents(text: string, file: string, pid: number, sid: string): Run[] {
  const runs: Run[] = []
  let n = 0
  for (const raw of text.split('\n')) {
    const m = LINE.exec(raw.trimEnd())
    if (!m) continue
    const [, prefix = '', verb, encLabel = '', rest = ''] = m
    const label = dec(encLabel)
    if (verb === 'START') {
      const f = fields(rest)
      const t = f.t !== undefined && /^\d+$/.test(f.t) ? Number(f.t) : undefined
      runs.push({
        id: `${sid}:${pid}:${n++}:${label}${t ? ':' + t : ''}`,
        file, pid, prefix, label, cwd: f.cwd ?? '', out: f.out ?? f.journal ?? '', claims: [], t,
        ...(f.attended === '1' ? { attended: true } : {}),
      })
    } else if (verb === 'CLAIM') {
      const r = runs.find(x => x.label === label && !x.done)
      const p = fields(rest).path
      if (r && p && !r.claims.includes(p)) r.claims.push(p)
    } else if (verb === 'WAIT') {
      const open = runs.filter(x => !x.done)
      const r = open.find(x => x.label === label) ?? (open.length === 1 ? open[0] : undefined)
      const f = fields(rest)
      const n = f.waits !== undefined && /^\d+$/.test(f.waits) ? Number(f.waits) : undefined
      if (r && n !== undefined) r.wait = { waits: n, why: f.why ?? '', script: f.script ?? '' }
    } else {
      const open = runs.filter(x => !x.done)
      const byLabel = open.find(x => x.label === label)
      const r = byLabel ?? (open.length === 1 ? open[0] : undefined)
      if (r) {
        // Unpaired by label (grind): the label slot holds the terminal state, so it is the status.
        const words = byLabel ? rest.split(' ') : [label, ...rest.split(' ')]
        r.done = { status: words[0] ?? '', detail: words.join(' ').trim() }
      }
    }
  }
  return runs
}

export function dirname(p: string): string {
  const i = p.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

export function basename(p: string): string {
  return p.replace(/\/+$/, '').split('/').pop() ?? p
}

export function kindOf(r: Run): Kind {
  // First: a spawned session names its own label, so a child labelled work-loop is still a spawn.
  if (r.prefix === 'spawn') return 'spawn'
  if (r.label === 'work-round') return 'work-round'
  if (r.label === 'work-loop') return 'work-loop'
  if (r.prefix === 'grind') return 'grind'
  return 'farm'
}

/** The paths that say a run delivered: its claims, else its out=. A grind's journal is not one. */
export function artifactsOf(r: Run): string[] {
  // A spawn's report is written before its events, so its presence cannot stand in for a missing DONE.
  if (kindOf(r) === 'grind' || kindOf(r) === 'spawn') return []
  if (kindOf(r) === 'work-loop') return r.out ? [r.out] : []
  const c = r.claims.length ? r.claims : r.out ? [r.out] : []
  // farm.sh claims the caller's spelling AND its canonical form; a relative one is relative to the
  // run's cwd=, so resolve it there and let the two spellings collapse into one.
  const abs = c.map(p => (p.startsWith('/') || !r.cwd ? p : `${r.cwd.replace(/\/+$/, '')}/${p.replace(/^\.\//, '')}`))
  return [...new Set(abs)]
}

/** The phase of a work round from its run log: the last `work-round: N/5 <word>` step line. */
export function workPhase(log: string): string | undefined {
  let phase: string | undefined
  for (const m of log.matchAll(/^work-round: (\d)\/5 (\w+)/gm)) phase = `${m[1]}/5 ${m[2]}`
  return phase
}

/** The round of a work loop from loop.log: the last `work-loop: round N of M`. */
export function workRound(log: string): string | undefined {
  let round: string | undefined
  for (const m of log.matchAll(/^work-loop: round (\d+) of (\d+)/gm)) round = `${m[1]}/${m[2]}`
  return round
}

export type Facts = {
  alive: Set<number>
  /** Paths that exist non-empty. */
  present: Set<string>
  /** present path -> mtime (ms). A file older than a run's START is an earlier run's, so it is not that run's artifact. */
  presentAt?: Map<string, number>
  /** file -> fallback start time (ms), the first time the watcher saw the file. */
  firstSeen: Map<string, number>
  loopExit: Map<string, string>
  /** loop.exit path -> mtime (ms). A file older than the run's START is a dead earlier loop's, not its verdict. */
  loopExitAt?: Map<string, number>
  round: Map<string, string>
  phase: Map<string, string>
}

const LOOP_EXITS: Record<string, string> = {
  '0': 'gate passed', '2': 'bad arguments or result refused',
  '3': 'redispatch refused at Tier 1', '5': 'NOT CONVERGING', '6': 'loop cap reached, gate failing',
  '7': 'plan defect escalates to a human', '8': 'read-only run reached its verdict', '9': 'dispatch died with no verdict',
}

function loopExitCode(v: Pick<View, 'loopExit' | 'done'>): string | undefined {
  return v.loopExit ?? v.done?.detail.match(/rc=(\d+)/)?.[1]
}

/** A work run that ended without a verdict (GONE, exit 9 / signal / unknown loop exit, or non-ok round). */
function isDeadWithoutVerdict(v: View): boolean {
  if (v.kind !== 'work-loop' && v.kind !== 'work-round') return false
  if (v.state === 'gone') return true
  if (v.state !== 'done') return false
  if (v.kind === 'work-loop') {
    const code = loopExitCode(v)
    return code === undefined || code === '9' || !(code in LOOP_EXITS)
  }
  return v.done !== undefined && v.done.status !== 'ok'
}

export function classify(runs: Run[], facts: Facts): View[] {
  const workDirs = new Set<string>()
  for (const r of runs) {
    const k = kindOf(r)
    if ((k === 'work-round' || k === 'work-loop') && r.out) workDirs.add(dirname(r.out))
  }
  const views: View[] = runs.map(r => {
    const kind = kindOf(r)
    const arts = artifactsOf(r)
    const startedMs = r.t ? r.t * 1000 : facts.firstSeen.get(r.file) ?? 0
    // Several runs can name one path, so freshness is judged per run, against its own START.
    const stale = (p: string) => (facts.presentAt?.get(p) ?? Infinity) < startedMs
    const missingArtifacts = arts.filter(p => !facts.present.has(p))
    const staleArtifacts = arts.filter(p => facts.present.has(p) && stale(p))
    const artifactsPresent = arts.length > 0 && !missingArtifacts.length && !staleArtifacts.length
    const artifactsStale = staleArtifacts.length > 0
    let runDir: string | undefined
    if (kind === 'work-round' || kind === 'work-loop') runDir = r.out ? dirname(r.out) : undefined
    else if (kind === 'farm') runDir = [r.out, ...r.claims].map(p => p && dirname(p)).find(d => d && workDirs.has(d))
    const nested = kind === 'farm' && runDir !== undefined
    const alive = facts.alive.has(r.pid)
    let loopExit = kind === 'work-loop' && r.out ? facts.loopExit.get(r.out) : undefined
    const exitAt = r.out ? facts.loopExitAt?.get(r.out) : undefined
    if (loopExit !== undefined && r.t && exitAt !== undefined && exitAt < r.t * 1000) loopExit = undefined
    let state: View['state']
    if (r.done || loopExit !== undefined) state = 'done'
    else if (alive) state = 'running'
    // Killed after its artifact landed: the deliverable is there, so it finished rather than died.
    else if (artifactsPresent) state = 'done'
    else state = 'gone'
    return {
      ...r, kind, runDir, nested, alive, artifactsPresent, artifactsStale, missingArtifacts, staleArtifacts, state, startedMs, loopExit,
      round: runDir ? facts.round.get(runDir) : undefined,
      phase: runDir ? facts.phase.get(runDir) : undefined,
    }
  })
  // Mark dead-without-verdict work runs superseded when a newer work run exists for the same runDir.
  for (const v of views) {
    if (!v.runDir || !isDeadWithoutVerdict(v)) continue
    const newer = views.some(o =>
      o !== v &&
      o.runDir === v.runDir &&
      (o.kind === 'work-loop' || o.kind === 'work-round') &&
      o.startedMs > v.startedMs &&
      (!isDeadWithoutVerdict(o) || !(v.kind === 'work-round' && o.kind === 'work-loop')),
    )
    if (newer) v.state = 'superseded'
  }
  return views
}

/** True when the harness reports this run's exit itself (an attended farm row), so the watcher skips
 *  its DONE/GONE wake and early-stop does not count it as a watcher wake. */
export function harnessReported(v: View): boolean {
  return v.kind === 'farm' && v.attended === true
}

/** Which views wake the session. Nested farm rows report through their work run; superseded work runs
 *  never wake or own newer rounds; a work round reports through a loop in its run directory that owns
 *  it: one still running, or one whose end (its event file's mtime) is unknown or not before the round's START. */
export function wakeable(views: View[]): View[] {
  // runDir -> the latest START a loop there owns; Infinity for a running loop or one with no known end.
  const ownedUntil = new Map<string, number>()
  for (const v of views) {
    if (v.kind !== 'work-loop' || !v.runDir || v.state === 'superseded') continue
    const end = v.state === 'running' || v.fileMtimeMs === undefined ? Infinity : v.fileMtimeMs
    ownedUntil.set(v.runDir, Math.max(ownedUntil.get(v.runDir) ?? -Infinity, end))
  }
  const owned = (v: View) => !!v.runDir && (ownedUntil.get(v.runDir) ?? -Infinity) >= v.startedMs
  return views.filter(v => !v.nested && v.state !== 'superseded' && !(v.kind === 'work-round' && owned(v)))
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

function name(v: View): string {
  if (v.kind === 'work-round' || v.kind === 'work-loop') return `work ${v.runDir ? basename(v.runDir) : v.label}`
  return v.label
}

/** One line, or undefined when nothing is running. */
export function statusLine(views: View[], nowMs: number): string | undefined {
  const live = wakeable(views).filter(v => v.state === 'running')
  const parts: string[] = []
  const farms = live.filter(v => v.kind === 'farm' || v.kind === 'grind')
  if (farms.length) {
    const each = farms.map(v => `${v.label} ${elapsed(nowMs - v.startedMs)}`).join(', ')
    parts.push(`farm: ${farms.length} running (${each})`)
  }
  for (const v of live.filter(v => v.kind === 'work-round' || v.kind === 'work-loop')) {
    const bits = [name(v)]
    if (v.round) bits.push(`round ${v.round}`)
    if (v.phase) bits.push(v.phase)
    bits.push(elapsed(nowMs - v.startedMs))
    parts.push(bits.join(' '))
  }
  return parts.length ? parts.join(' · ') : undefined
}

function report(v: View): string {
  if (v.kind === 'work-loop' || v.kind === 'work-round') return v.runDir ? `${v.runDir}/result.json` : v.out
  return artifactsOf(v)[0] ?? (v.out || '-')
}

function stateWord(v: View): string {
  if (v.state === 'running') return v.phase ? `running ${v.phase}` : 'running'
  if (v.state === 'superseded') return 'superseded'
  if (v.state === 'gone') return 'GONE'
  if (v.loopExit !== undefined) return `done exit ${v.loopExit}`
  return v.done ? `done ${v.done.status}` : 'done (artifact, no DONE line)'
}

/** The /farm table: every run this session launched, nested rows included and marked. */
export function table(views: View[], nowMs: number): string {
  if (!views.length) return 'No farm or work runs in this session.'
  const rows = views.map(v => [
    (v.nested ? '  ↳ ' : '') + name(v),
    stateWord(v),
    elapsed(nowMs - v.startedMs),
    artifactsOf(v).length ? (v.artifactsPresent ? 'present' : v.artifactsStale ? 'stale' : 'missing') : '-',
    report(v),
  ])
  const head = ['run', 'state', 'elapsed', 'artifact', 'report']
  const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => (r[i] ?? '').length)))
  const fmt = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i] ?? 0))).join('  ')
  return [fmt(head), ...rows.map(fmt)].join('\n')
}

/** The longest free-text value (label, status, summary, why) a wake takes from an event line, in characters. */
export const SPAWN_FIELD_MAX = 300

/** The longest path a wake takes: Linux PATH_MAX, so no real path is ever cut short. */
const PATH_MAX = 4096

// C0, DEL and C1 controls, plus the two Unicode line separators.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g

/** A value from an event line, made safe to paste: anyone who can write the events file chose it, so it
 *  gets no line break and at most `max` characters. Cut before scrubbing, so the scrub is bounded too. */
function oneLine(s: string, max = SPAWN_FIELD_MAX): string {
  let cut = s.length > max ? s.slice(0, max) : s
  if (cut !== s) cut = cut.replace(/[\uD800-\uDBFF]$/, '') + '…'
  return cut.replace(CONTROL, ' ')
}

/** A path for the wake, whole: the reader opens it next. */
const fullPath = (p: string) => oneLine(p, PATH_MAX)

/** The prompt that wakes the session for a grind loop whose gate keeps waiting. */
export function waitText(v: View): string {
  const w = v.wait!
  return `${oneLine(v.label)}: waiting, ${w.waits} gate waits · ${oneLine(w.why) || '(the gate printed nothing)'} · ` +
    `status: bash ${fullPath(w.script) || 'grind.sh'} status --journal ${fullPath(v.out)}`
}

/** What wake() read for a finished run: a work loop's result.json, null when the read failed. */
export type Outcome = { resultJson?: string | null }

/** A work loop's verdict from its result.json text, unwrapping the Workflow tool envelope (`.result`)
 *  as work-result.sh does. Anything without a boolean overallPass is unreadable. */
export function verdictText(json: string | null): string {
  const unreadable = 'result.json unreadable'
  let r: any
  try { r = JSON.parse(json ?? '') } catch { return unreadable }
  const isObj = (x: unknown) => typeof x === 'object' && x !== null && !Array.isArray(x)
  if (isObj(r) && !('overallPass' in r) && isObj(r.result) && 'overallPass' in r.result) r = r.result
  if (!isObj(r) || typeof r.overallPass !== 'boolean') return unreadable
  return r.overallPass ? 'PASS' : 'FAIL'
}

/** A spawned session's wake: its outcome, summary and report path, never the report text. */
function spawnWake(v: View): string {
  const label = oneLine(v.label)
  if (!v.done) return `spawn ${label}: incomplete report (no DONE line)`
  const summary = oneLine(fields(v.done.detail).summary ?? '')
  return `spawn ${label}: ${oneLine(v.done.status)} · ${summary} · report ${fullPath(v.out)}`
}

/** The one line that wakes the session for a finished or dead run: the run, how it ended, how long it
 *  took and the full path to read next. `outcome` is a finished work loop's result.json, whose verdict
 *  leads its line; nothing is ever read out of a report. */
export function wakeText(v: View, nowMs: number, outcome?: Outcome): string {
  const took = elapsed(nowMs - v.startedMs)
  if (v.kind === 'spawn') return spawnWake(v)
  const gone = `GONE after ${took} (no DONE line)`
  const status = v.done ? oneLine(v.done.status) || 'done' : 'done (no DONE line)'
  if (v.kind === 'work-loop' || v.kind === 'work-round') {
    const dir = v.runDir ?? dirname(v.out)
    const head = `work ${oneLine(basename(dir))}`
    const result = fullPath(`${dir}/result.json`)
    if (v.state === 'superseded') return `${head}: superseded after ${took}`
    if (v.state === 'gone') return `${head}: ${gone} · expected ${result} missing`
    if (v.kind === 'work-round') return `${head}: round ${v.done ? status : 'done'}, ${took} · result ${result}`
    const code = oneLine(loopExitCode(v) ?? '?')
    const verdict = outcome && outcome.resultJson !== undefined ? `${verdictText(outcome.resultJson)}, ` : ''
    return `${head}: ${verdict}exit ${code} (${LOOP_EXITS[code] ?? 'see loop.log'}), ${took} · result ${result}`
  }
  if (v.kind === 'grind') {
    return `${oneLine(v.label)}: ${v.state === 'gone' ? gone : `${status}, ${took}`} · journal ${fullPath(v.out)}`
  }
  const head = `farm ${oneLine(v.label)}`
  const arts = artifactsOf(v)
  const missing = new Set(v.missingArtifacts), stale = new Set(v.staleArtifacts)
  if (v.state === 'gone') {
    const lost = arts.filter(p => missing.has(p) || stale.has(p)).map(p => `${fullPath(p)} ${missing.has(p) ? 'missing' : 'stale'}`)
    return `${head}: ${gone}` + (lost.length ? ` · expected ${lost.join(', ')}` : '')
  }
  const report = arts.map(p => fullPath(p) + (missing.has(p) ? ' MISSING' : stale.has(p) ? ' STALE' : ''))
  return `${head}: ${status}, ${took}` + (report.length ? ` · report ${report.join(', ')}` : '')
}
