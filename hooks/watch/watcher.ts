// The watcher mod, registered from hooks/watch/watcher.ts: the farm-out runs and work rounds THIS session launched, read from files only.
//
//   wake          $.prompt.submit ONCE per run that reaches DONE or GONE, remembered in $.store (skipped
//                 for harnessReported attended farm runs, whose exit notice wakes the session itself;
//                 WAIT alerts are unchanged); a finished run's wake names its report path and, for a
//                 work loop, its verdict; never the report text
//   spawn         a spawned session's report (scripts/spawn-report.sh) wakes once, naming the summary
//                 and report path; outcome() reads nothing for it, so the report text is never pasted
//   /farm         a table of this session's runs, printed at once, no turn
//   beacon        <TMPDIR>/farm-events/<session>/watcher.alive, rewritten by every tick that completes:
//                 the one thing outside this module that can tell a session whose mods never loaded
//
// It draws no status line: the running line is bin/farm-status, a statusLine segment that rebuilds it
// from the same farm-events through ./snapshot.ts.
//
// It replaces the farm-runs plugin monitor, which never re-armed once it stopped. A timer started
// in session.start comes back with every reload. A headless session (`claude -p`, the SDK, a farm
// child with FARM_OUT_CHILD=1) registers nothing: it has nobody to draw for, and a farm child
// waking itself about its own runs would loop.
import type { EngineInterface, On } from 'claude-code'
import {
  BEACON, beaconFresh, dirname, harnessReported, holdLive, parseAfkHeartbeat, parseHeartbeat, pastHorizon, quietHeartbeatRun, table, TICK_MS, wakeable, wakeText, waitText, type Outcome, type View,
} from './runs.ts'
import { buildViews, psArgv, psPids, type Caches, type SnapshotIO } from './snapshot.ts'
import { setForecastCache } from '../jev/forecast-mod.ts'
import { objectiveOf, registerDrivingBand, setDriving, type Driving } from './band.ts'

// The Jev forecast band's sampling tick (hooks/jev/forecast-mod.ts): ten minutes, and the script's
// own hourly gate decides whether that reaches the network.
const FORECAST_TICK_MS = 10 * 60_000

// Notified keys older than this are pruned from the shared store.
const KEEP_NOTIFIED_MS = 7 * 24 * 3600_000

// Module state: lost on reload by design. The store holds what must survive one.
const sessions = new Set<string>()
const caches: Caches = { firstSeen: new Map(), parsed: new Map() }
const woke = new Set<string>()
let ticking = false

async function tmpRoot($: EngineInterface): Promise<string> {
  return ((await $.env.get('TMPDIR')) || '/tmp').replace(/\/+$/, '')
}

async function eventDirs($: EngineInterface): Promise<string[]> {
  const sid = await $.session.id()
  if (sid) sessions.add(sid)
  const roots = [...new Set([await tmpRoot($), '/tmp'])]
  const dirs: string[] = []
  for (const root of roots) for (const s of sessions) dirs.push(`${root.replace(/\/+$/, '')}/farm-events/${s}`)
  return dirs
}

/** The snapshot's reads, through the engine. */
function engineIO($: EngineInterface): SnapshotIO {
  return {
    list: (dir) => $.fs.list(dir),
    read: (p) => $.fs.read(p),
    stat: (p) => $.fs.stat(p),
    alivePids: async (pids) => psPids((await $.process.run(psArgv(pids), { timeoutMs: 5000 })).stdout),
  }
}

async function readText($: EngineInterface, p: string): Promise<string | undefined> {
  try { return await $.fs.read(p) } catch { return undefined }
}

async function snapshot($: EngineInterface): Promise<{ views: View[]; nowMs: number }> {
  const nowMs = await $.clock.now()
  return { views: await buildViews(engineIO($), await eventDirs($), nowMs, caches), nowMs }
}

/** A finished work loop's result.json, read once just before its wake for the verdict. Nothing else is
 *  read for any run, so no report text reaches a wake. */
async function outcome($: EngineInterface, v: View): Promise<Outcome | undefined> {
  if (v.state !== 'done' || v.kind !== 'work-loop') return undefined
  return { resultJson: (await readText($, `${v.runDir ?? dirname(v.out)}/result.json`)) ?? null }
}

async function wake($: EngineInterface, views: View[], nowMs: number) {
  for (const v of wakeable(views)) {
    // A live run's newest WAIT alert wakes once per waits value: the run stays running.
    if (v.state === 'running' && v.wait) {
      const wid = `${v.id}:wait:${v.wait.waits}`
      if (!woke.has(wid)) {
        woke.add(wid)
        const wkey = `notified:${wid}`
        if (!(await $.store.get(wkey)) && !pastHorizon(v, nowMs)) {
          await $.store.set(wkey, nowMs)
          void $.prompt.submit({ text: waitText(v) })
        }
      }
      continue
    }
    if (v.state === 'running' || v.state === 'superseded' || harnessReported(v) || woke.has(v.id)) continue
    woke.add(v.id)
    const key = `notified:${v.id}`
    if (await $.store.get(key)) continue
    if (pastHorizon(v, nowMs)) continue
    // Read before the record, so a reload mid-read retries the wake rather than losing it.
    const text = wakeText(v, nowMs, await outcome($, v))
    // Recorded BEFORE the submit: a reload between the two must not wake twice.
    await $.store.set(key, nowMs)
    // Never awaited: submit resolves when the turn starts, and this tick may run mid-turn.
    void $.prompt.submit({ text })
  }
}

async function prune($: EngineInterface, nowMs: number) {
  for (const k of await $.store.keys()) {
    if (!k.startsWith('notified:')) continue
    const at = Number(await $.store.get(k))
    if (!(nowMs - at < KEEP_NOTIFIED_MS)) await $.store.delete(k)
  }
}

const HC_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const UNTIL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
const MAX_WALK = 8

/** The terminal whose live afk-until label drives this session (hooks/afk-answer.ts armedTerminal, through hc). */
async function driverOf($: EngineInterface, nowMs: number): Promise<{ stamp: string; terminal: string } | null> {
  const seen = new Set<string>()
  let id: unknown = await $.env.get('HC_TERMINAL_ID')
  while (typeof id === 'string' && HC_ID.test(id) && !seen.has(id) && seen.size < MAX_WALK) {
    seen.add(id)
    const r = await $.process.run(['hc', 'get', id, '--json'], { timeoutMs: 5000 })
    if (r.exitCode !== 0) return null
    const rec = JSON.parse(r.stdout) as { labels?: Record<string, unknown>; parent?: unknown }
    const until = rec.labels?.['afk-until']
    if (typeof until === 'string' && UNTIL.test(until)) {
      const [y, mo, d, h, mi] = until.split(/[-T:]/).map(Number)
      if (new Date(y!, mo! - 1, d!, h!, mi!).getTime() > nowMs && FILE_ID.test(id)) return { stamp: until, terminal: id }
    }
    id = rec.parent
  }
  return null
}

/** The driving band's facts for this tick: the afk driver, and the session's hold. */
async function drivingFacts($: EngineInterface, nowMs: number): Promise<Driving | null> {
  const out: Driving = {}
  try {
    const drv = await driverOf($, nowMs)
    if (drv) {
      const log = await readText($, `${await tmpRoot($)}/afk-drive-${drv.terminal}.ndjson`)
      out.afk = { ...drv, answered: log ? log.split('\n').filter(l => l.trim() !== '').length : undefined }
    }
  } catch { /* not under hc, or hc failed: no afk part */ }
  const sid = await $.session.id()
  if (sid) {
    for (const root of [...new Set([await tmpRoot($), '/tmp'])]) {
      const raw = await readText($, `${root}/work-hold-${sid}.json`)
      if (raw === undefined) continue
      try {
        if (!holdLive(raw, nowMs)) break
        const s = JSON.parse(raw) as { goal?: string; check?: string; run?: string; startedAt: number; lastEvaluatedAt?: number }
        let round: number | undefined
        if (s.run) {
          const n = (JSON.parse((await readText($, `${s.run}/args.json`)) ?? '{}') as { rounds?: unknown }).rounds
          if (typeof n === 'number' && Number.isFinite(n)) round = n
        }
        out.hold = { objective: objectiveOf(s), checkedAtSec: s.lastEvaluatedAt ?? s.startedAt, round }
      } catch { /* unreadable hold: no hold part */ }
      break
    }
  }
  return out.afk || out.hold ? out : null
}

async function tick($: EngineInterface) {
  if (ticking) return
  ticking = true
  try {
    const { views, nowMs } = await snapshot($)
    await wake($, views, nowMs)
    setDriving(await drivingFacts($, nowMs))
    try { $.ui.invalidate('ui.render') } catch { /* headless */ }
    // Last, so a tick that throws leaves the beacon to go stale. write() creates the directory, so
    // the beacon is there before this session's first run files itself.
    const sid = await $.session.id()
    if (sid) await $.fs.write(`${await tmpRoot($)}/farm-events/${sid}/${BEACON}`, String(Math.floor(nowMs / 1000)))
  } finally {
    ticking = false
  }
}

/** One forecast sample, under credit-warn's hourly gate, then the cache handed to the band. */
async function forecastTick($: EngineInterface): Promise<void> {
  try {
    await $.process.run(['bun', `${$.plugin.root}/scripts/lib/openrouter-credits.ts`, '--sample'], { timeoutMs: 20_000 })
  } catch { /* the read below still shows the last sample */ }
  let c: unknown = null
  try { c = JSON.parse(await $.fs.read(`${await tmpRoot($)}/openrouter-credits.json`)) } catch { /* no cache yet */ }
  setForecastCache(c)
  try { $.ui.invalidate('ui.render') } catch { /* headless */ }
}

export function registerWatcher(on: On) {
  registerDrivingBand(on)
  on('session.start', async ($, e, next) => {
    if (!e.isInteractive || (await $.env.get('FARM_OUT_CHILD')) === '1') return next(e)
    // The promise is returned so a test clock can settle on it; the engine does not wait on it.
    $.clock.every(TICK_MS, () => tick($))
    void tick($)
    void prune($, await $.clock.now())
    // The module's one session.start, so the Jev forecast band's tick starts here too.
    $.clock.every(FORECAST_TICK_MS, () => forecastTick($))
    void forecastTick($)
    await $.command.register({
      name: 'farm',
      description: "This session's farm-out runs and work rounds: state, elapsed, artifact, report",
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: 'farm' }, async ($) => {
    const { views, nowMs } = await snapshot($)
    return { text: table(views, nowMs) }
  })

  // Quiet heartbeat backstop: drop a scheduled `and? (work run <id>)` or `and? (farm <label>)` fire
  // before it starts a model turn when the named run is still in flight (no result.json / artifact)
  // and this session's watcher beacon is fresh; retire an `and? (afk ...)` heartbeat past its ceiling.
  // Any other prompt, or any error, passes through.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind !== 'scheduled-trigger') return next(e)
    const afk = parseAfkHeartbeat(e.text)
    if (afk) {
      try {
        const nowMs = await $.clock.now()
        if (afk.kind === 'stamped') {
          // Stamped heartbeats retire by their own ceiling, even when no hold was armed.
          if (nowMs >= afk.untilMs) {
            return { drop: `afk heartbeat retired: its ceiling ${afk.stamp} has passed — CronDelete it` }
          }
          return next(e)
        }
        const sid = await $.session.id()
        if (!sid) return next(e)
        for (const root of [...new Set([await tmpRoot($), '/tmp'])]) {
          const raw = await readText($, `${root}/work-hold-${sid}.json`)
          if (raw !== undefined && holdLive(raw, nowMs)) return next(e)
        }
        return { drop: 'afk heartbeat retired: no armed hold for this session — CronDelete it' }
      } catch {
        return next(e)
      }
    }
    const hb = parseHeartbeat(e.text)
    if (!hb) return next(e)
    try {
      const nowMs = await $.clock.now()
      const sid = await $.session.id()
      if (!sid) return next(e)
      let fresh = false
      for (const root of [...new Set([await tmpRoot($), '/tmp'])]) {
        if (beaconFresh(await readText($, `${root}/farm-events/${sid}/${BEACON}`), nowMs)) {
          fresh = true
          break
        }
      }
      if (!fresh) return next(e)
      const { views } = await snapshot($)
      const live = quietHeartbeatRun(hb, views, nowMs)
      if (!live) return next(e)
      if (hb.kind === 'work' && live.runDir) {
        try {
          await $.fs.stat(`${live.runDir}/result.json`)
          return next(e)
        } catch {
          /* absent: run has not written result.json yet */
        }
      }
      return { drop: `heartbeat quiet: ${hb.kind === 'work' ? `work run ${hb.target}` : `farm ${hb.target}`} still in flight and watcher active` }
    } catch {
      return next(e)
    }
  })
}
