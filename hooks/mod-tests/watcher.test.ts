// The watcher mod (hooks/watch/watcher.ts, entered through hooks/register.ts) under the mod kit: `claude plugin test hooks/mod-tests` from
// the plugin root. No real file, process or store is touched: a fake tree answers $.fs, a fake ps
// answers $.process.run, and the store is a Map that outlives one test, which is what a reload is.
import { expect, mock, test } from 'claude-code/testing'

const SID = 'S1'
const ROOT = '/tmpx'
const T0 = 1_800_000_000 // START t=, epoch seconds
const NOW = T0 * 1000 + 43 * 60_000

type Tree = Record<string, string>

const dir = (sid: string) => `${ROOT}/farm-events/${sid}`

/** A farm session: alpha running, beta finished ok with its report written, gamma killed with its
 *  artifact missing, and another session's run that this one must never show or wake for. */
function farmTree(): Tree {
  return {
    [`${dir(SID)}/100.ndjson`]:
      `farm: START alpha cwd=/w out= expect=1 t=${T0}\nfarm: CLAIM alpha path=/w/alpha.md \n`,
    [`${dir(SID)}/200.ndjson`]:
      `farm: START beta cwd=/w out= expect=1 t=${T0 + 600}\nfarm: CLAIM beta path=/w/beta.md \n` +
      `farm: DONE beta ok toolCalls=12 W=900\n`,
    [`${dir(SID)}/400.ndjson`]:
      `farm: START gamma cwd=/w out= expect=1 t=${T0 + 60}\nfarm: CLAIM gamma path=/w/gamma.md \n`,
    [`${dir('OTHER')}/300.ndjson`]:
      `farm: START theirs cwd=/w out= expect=1 t=${T0}\nfarm: DONE theirs ok toolCalls=1 W=1\n`,
    '/w/beta.md': '# report',
  }
}

/** A work run with a detached loop that finished: the loop wakes, its round and nested rows do not. */
function workTree(): Tree {
  const R = '/w/.work/runs/1001-x'
  return {
    [`${dir(SID)}/500.ndjson`]:
      `farm: START work-round cwd=/w out=${R}/result.json expect=1 t=${T0}\n` +
      `farm: CLAIM work-round path=${R}/result.json \nfarm: DONE work-round ok\n`,
    [`${dir(SID)}/501.ndjson`]:
      `farm: START workflow cwd=/w out=${R}/raw.json expect=1 t=${T0}\nfarm: DONE workflow ok toolCalls=3 W=9\n`,
    [`${dir(SID)}/502.ndjson`]:
      `farm: START work-loop cwd=/w out=${R}/loop.exit expect=1 t=${T0}\nfarm: DONE work-loop rc=0\n`,
    [`${R}/result.json`]: '{}',
    [`${R}/raw.json`]: '{}',
    [`${R}/loop.exit`]: '0\n',
    [`${R}/loop.log`]: 'work-loop: round 1 of 3 — waiting\nwork-loop: PASS on round 1\n',
    [`${R}/run.log`]: '\nwork-round: 1/5 agents (farm.sh --workflow)\n\nwork-round: 2/5 checks (work-checks.sh)\n',
  }
}

/** A work round still running with no loop: the status line names its round phase. */
function liveWorkTree(): Tree {
  const R = '/w/.work/runs/1002-y'
  return {
    [`${dir(SID)}/600.ndjson`]:
      `farm: START work-round cwd=/w out=${R}/result.json expect=1 t=${T0 + 37 * 60}\n` +
      `farm: CLAIM work-round path=${R}/result.json \n`,
    [`${R}/run.log`]: 'work-round: 1/5 agents (farm.sh --workflow)\nwork-round: 2/5 checks (work-checks.sh)\n',
  }
}

type Seen = { submits: string[]; statuses: (string | undefined)[]; commands: string[]; timers: number; runs: string[][] }

function world(on: any, tree: Tree, opts: { alive?: number[]; store?: Map<string, unknown>; mtimes?: Record<string, number>; env?: Record<string, string>; inner?: object; hc?: (id: string) => object } = {}) {
  const seen: Seen = { submits: [], statuses: [], commands: [], timers: 0, runs: [] }
  const store = opts.store ?? new Map<string, unknown>()
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { TMPDIR: ROOT, ...opts.env })
  on('session.start', () => ({ cwd: '/w' }))
  on('session.id', () => ({ value: SID }))
  on('command.register', ($: any, e: any) => { seen.commands.push(e.name); return { value: undefined } })
  on('ui.status', ($: any, e: any) => { seen.statuses.push(e.text); return { value: undefined } })
  on('prompt.submit', ($: any, e: any) => { seen.submits.push(e.text); return { text: e.text } })
  on('store.get', ($: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', ($: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($: any, e: any) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  // the engine's own AbovePrompt: nothing of its own, so a plugin's band is the whole band
  on('ui.render', () => opts.inner ?? { type: 'engine', ref: 0 })
  on('fs.list', ($: any, e: any) => {
    const prefix = e.path.replace(/\/+$/, '') + '/'
    const names = Object.keys(tree).filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length))
    if (!names.length) return { deny: `ENOENT ${e.path}` }
    const direct = [...new Set(names.map(n => n.split('/')[0]))]
    return { value: direct.map(n => ({ name: n, kind: 'file', size: (tree[prefix + n] ?? '').length, mtimeMs: opts.mtimes?.[prefix + n] ?? NOW - 1000, isLink: false })) }
  })
  on('fs.read', ($: any, e: any) => (e.path in tree ? { value: tree[e.path] } : { deny: `ENOENT ${e.path}` }))
  on('fs.write', ($: any, e: any) => { tree[e.path] = e.text; return { value: undefined } })
  on('fs.stat', ($: any, e: any) =>
    (e.path in tree ? { value: { kind: 'file', size: tree[e.path]!.length, mtimeMs: opts.mtimes?.[e.path] ?? NOW, isLink: false } } : { deny: `ENOENT ${e.path}` }))
  on('process.run', ($: any, e: any) => {
    seen.runs.push(e.argv)
    if (e.argv[0] === 'hc') return { value: { exitCode: 0, stdout: JSON.stringify(opts.hc!(e.argv[2])), stderr: '' } }
    const asked = String(e.argv.at(-1)).split(',').map(Number)
    const live = asked.filter(p => (opts.alive ?? []).includes(p))
    return { value: { exitCode: live.length ? 0 : 1, stdout: live.map(p => `  ${p}\n`).join(''), stderr: '' } }
  })
  return { seen, clock, store }
}

async function start($: any, isInteractive = true) {
  await $.session.start({ surface: isInteractive ? 'terminal' : null, isInteractive, cwd: '/w' })
}

// Shared across the two tests below: the second is the module reloaded with the first's store.
const reloadStore = new Map<string, unknown>()

test('DONE and GONE each wake once; another session\'s run never wakes', async ($, on) => {
  const { seen, clock } = world(on, farmTree(), { alive: [100], store: reloadStore })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(2)
  const beta = seen.submits.find(s => s.includes('beta'))!
  expect(beta).toBe('farm beta: ok, 33m · report /w/beta.md')
  const gamma = seen.submits.find(s => s.includes('gamma'))!
  expect(gamma).toBe('farm gamma: GONE after 42m (no DONE line) · expected /w/gamma.md missing')
  expect(seen.submits.some(s => s.includes('theirs'))).toBe(false)
  expect(seen.submits.some(s => s.includes('alpha'))).toBe(false)
})

test('after a reload the store keeps a finished run from waking again', async ($, on) => {
  const { seen, clock } = world(on, farmTree(), { alive: [100], store: reloadStore })
  expect([...reloadStore.keys()].filter(k => k.startsWith('notified:')).length).toBe(2)
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
})

test('a running run draws no mod status line, and /farm lists only this session\'s', async ($, on) => {
  const { seen, clock } = world(on, farmTree(), { alive: [100] })
  await start($)
  await clock.settle()
  expect(seen.statuses).toEqual([])
  expect(seen.commands).toEqual(['farm'])
  const out = await $.command.run({ command: 'farm', args: '' })
  const lines = out.text!.split('\n')
  expect(lines[0]).toMatch(/^run\s+state\s+elapsed\s+artifact\s+report$/)
  expect(out.text).toMatch(/alpha\s+running\s+43m\s+missing\s+\/w\/alpha\.md/)
  expect(out.text).toMatch(/beta\s+done ok\s+33m\s+present\s+\/w\/beta\.md/)
  expect(out.text).toMatch(/gamma\s+GONE\s+42m\s+missing\s+\/w\/gamma\.md/)
  expect(out.text).not.toContain('theirs')
})

test('a run that finishes still wakes, and never draws a mod status line', async ($, on) => {
  const tree = farmTree()
  const { seen, clock } = world(on, tree, { alive: [100] })
  await start($)
  await clock.settle()
  expect(seen.statuses).toEqual([])
  // alpha finishes: its DONE line lands, and the next tick clears the line
  tree[`${dir(SID)}/100.ndjson`] += 'farm: DONE alpha ok toolCalls=4 W=10\n'
  tree['/w/alpha.md'] = '# alpha'
  await clock.advance(15_000)
  expect(seen.statuses).toEqual([])
  expect(seen.submits.some(s => s.startsWith('farm alpha: ok, ') && s.endsWith(' · report /w/alpha.md'))).toBe(true)
})

test('a work run wakes once through its loop; its round and nested rows stay quiet', async ($, on) => {
  const { seen, clock } = world(on, workTree(), { alive: [] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  // result.json is '{}': no overallPass, so the verdict is unreadable and the exit code speaks.
  expect(seen.submits[0]).toBe('work 1001-x: result.json unreadable, exit 0 (gate passed), 43m · result /w/.work/runs/1001-x/result.json')
  const out = await $.command.run({ command: 'farm', args: '' })
  expect(out.text).toContain('↳ workflow')
})

test('a live work round neither wakes nor draws a mod status line', async ($, on) => {
  const { seen, clock } = world(on, liveWorkTree(), { alive: [600] })
  await start($)
  await clock.settle()
  expect(seen.statuses).toEqual([])
  expect(seen.submits).toEqual([])
})

test('a headless session registers nothing that wakes or draws', async ($, on) => {
  const { seen, clock } = world(on, farmTree(), { alive: [100] })
  await start($, false)
  await clock.settle()
  await clock.advance(60_000)
  expect(seen.commands).toEqual([])
  expect(seen.statuses).toEqual([])
  expect(seen.submits).toEqual([])
})

test('a farm child (FARM_OUT_CHILD=1) registers nothing either', async ($, on) => {
  const seen: string[] = []
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { FARM_OUT_CHILD: '1', TMPDIR: ROOT })
  on('session.start', () => ({ cwd: '/w' }))
  on('command.register', ($: any, e: any) => { seen.push(e.name); return { value: undefined } })
  on('ui.status', ($: any, e: any) => { seen.push(String(e.text)); return { value: undefined } })
  await start($)
  await clock.advance(60_000)
  expect(seen).toEqual([])
})

test('every tick rewrites the session\'s beacon, which is how a hook tells the watcher runs here', async ($, on) => {
  const tree = farmTree()
  const { clock } = world(on, tree, { alive: [100] })
  await start($)
  await clock.settle()
  expect(tree[`${dir(SID)}/watcher.alive`]).toBe(String(Math.floor(NOW / 1000)))
  await clock.advance(15_000)
  expect(tree[`${dir(SID)}/watcher.alive`]).toBe(String(Math.floor(NOW / 1000) + 15))
  // Written for this session only; another session's directory gets no beacon from us.
  expect(`${dir('OTHER')}/watcher.alive` in tree).toBe(false)
})

test('a headless session writes no beacon: no watcher runs there', async ($, on) => {
  const tree = farmTree()
  const { clock } = world(on, tree, { alive: [100] })
  await start($, false)
  await clock.settle()
  await clock.advance(60_000)
  expect(`${dir(SID)}/watcher.alive` in tree).toBe(false)
})

// The secreg session e3b75752 (2026-10-02): its slides diagnose 1002-slides-18-diag, verbatim from
// $TMPDIR/farm-events/e3b75752-…/{2656363,2656379,2657005,2697872}.ndjson. The work-loop's DONE rc=3
// landed at 22:09:45 and no wake reached the session — because the session loaded no mods at all, not
// because these lines are mis-read: with the watcher running they wake it exactly once.
test('secreg 1002-slides-18-diag: the loop\'s DONE rc=3 wakes once; its round, workflow and lens rows do not', async ($, on) => {
  const R = '/home/eh/.local/state/craft/1002-slides-18-diag'
  const D = dir('e3b75752-8459-4201-8118-4b52c8e0bc9c')
  const tree: Tree = {
    [`${D}/2656363.ndjson`]:
      `farm: START work-round cwd=/home/eh/areas/secreg out=${R}/result.json expect=1 t=1790992951\n` +
      `farm: CLAIM work-round path=${R}/result.json \nfarm: DONE work-round ok\n`,
    [`${D}/2656379.ndjson`]:
      `farm: START workflow cwd=/home/eh/areas/secreg out=${R}/raw.json expect=1 t=1790992951\n` +
      `farm: CLAIM workflow path=${R}/raw.json \nfarm: CLAIM workflow path=${R}/raw.json \n` +
      `farm: DONE workflow ok toolCalls=4 W=0\n`,
    [`${D}/2657005.ndjson`]:
      `farm: START work-loop cwd=/home/eh/areas/secreg out=${R}/loop.exit expect=1 t=1790992953\n` +
      `farm: DONE work-loop rc=3\n`,
    [`${D}/2697872.ndjson`]:
      `farm: START lens cwd=/home/eh/areas/secreg out= expect=1 t=1790993251\n` +
      `farm: CLAIM lens path=${R}/lens.json \nfarm: DONE lens ok toolCalls=23 W=0\n`,
    [`${R}/result.json`]: '{}', [`${R}/raw.json`]: '{}', [`${R}/lens.json`]: '{}', [`${R}/loop.exit`]: '3\n',
  }
  const seen: string[] = []
  // 22:09:50 EDT, five seconds after the DONE line.
  const clock = mock.clock(on, { now: 1790993390_000 })
  mock.env(on, { TMPDIR: ROOT })
  on('session.start', () => ({ cwd: '/home/eh/areas/secreg' }))
  on('session.id', () => ({ value: 'e3b75752-8459-4201-8118-4b52c8e0bc9c' }))
  on('command.register', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('prompt.submit', ($: any, e: any) => { seen.push(e.text); return { text: e.text } })
  const store = new Map<string, unknown>()
  on('store.get', ($: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', ($: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.delete', ($: any, e: any) => { store.delete(e.key); return { value: undefined } })
  on('fs.list', ($: any, e: any) => {
    const prefix = e.path.replace(/\/+$/, '') + '/'
    const names = Object.keys(tree).filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length).split('/')[0]!)
    if (!names.length) return { deny: `ENOENT ${e.path}` }
    return { value: [...new Set(names)].map(n => ({ name: n, kind: 'file', size: (tree[prefix + n] ?? '').length, mtimeMs: 1790993385_000, isLink: false })) }
  })
  on('fs.read', ($: any, e: any) => (e.path in tree ? { value: tree[e.path] } : { deny: `ENOENT ${e.path}` }))
  on('fs.stat', ($: any, e: any) =>
    (e.path in tree ? { value: { kind: 'file', size: tree[e.path]!.length, mtimeMs: 1790993385_000, isLink: false } } : { deny: `ENOENT ${e.path}` }))
  on('fs.write', ($: any, e: any) => { tree[e.path] = e.text; return { value: undefined } })
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }))
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.length).toBe(1)
  expect(seen[0]).toBe('work 1002-slides-18-diag: result.json unreadable, exit 3 (redispatch refused at Tier 1), 7m · result /home/eh/.local/state/craft/1002-slides-18-diag/result.json')
  expect([...store.keys()]).toEqual(['notified:e3b75752-8459-4201-8118-4b52c8e0bc9c:2657005:0:work-loop:1790992953'])
  expect(tree[`${D}/watcher.alive`]).toBe('1790993405')
})

/** The credit-warn cache with a day of hourly samples spending $3.40/day, newest at NOW, $19.77 left. */
function creditsTree(perDay = 3.4, last = 19.77): Tree {
  const samples: [number, number][] = []
  for (let i = 24; i >= 0; i--) samples.push([NOW - i * 3_600_000, +(last + (i * perDay) / 24).toFixed(6)])
  return { [`${ROOT}/openrouter-credits.json`]: JSON.stringify({ checkedAt: NOW, balance: last, samples }) }
}

const band = (hasSurvey = false) => ({
  plugin: 'workflows', surface: 'terminal' as const, component: 'AbovePrompt' as const,
  props: { hasSurvey, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 9, contentRows: 1 } } as any,
})

test('the Jev forecast band: the tick samples through credit-warn, the band draws the cache', async ($, on) => {
  const { seen, clock } = world(on, creditsTree())
  await start($)
  await clock.settle()
  expect(seen.runs.filter(a => a.includes('--sample')).map(a => a.slice(-2).join(' ')))
    .toEqual([`${seen.runs.find(a => a.includes('--sample'))![1]} --sample`])
  expect(seen.runs.find(a => a.includes('--sample'))![1]).toMatch(/\/scripts\/lib\/openrouter-credits\.ts$/)
  const ui = await $.ui.mount(band())
  expect((await ui.find({ type: 'Text', text: /^Jev / }))?.text).toBe('Jev $19.77 · $3.40/day · ~6 days')
  await ui.unmount()
  // the next sample is ten minutes on, not every watcher tick
  await clock.advance(15_000)
  expect(seen.runs.filter(a => a.includes('--sample')).length).toBe(1)
  await clock.advance(10 * 60_000)
  expect(seen.runs.filter(a => a.includes('--sample')).length).toBe(2)
})

test('the Jev forecast band names an empty account', async ($, on) => {
  const out = world(on, creditsTree(3.4, -0.24))
  await start($)
  await out.clock.settle()
  const ui = await $.ui.mount(band())
  expect((await ui.find({ type: 'Text', text: /OUT OF CREDITS/ }))?.text)
    .toBe('Jev OUT OF CREDITS — top up at https://openrouter.ai/settings/credits (balance -$0.24)')
  await ui.unmount()
})

test('the Jev forecast band stays away with no samples (a cache from before the samples)', async ($, on) => {
  const { seen, clock } = world(on, { [`${ROOT}/openrouter-credits.json`]: JSON.stringify({ checkedAt: NOW, balance: 19.77 }) })
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  expect(await ui.find({ type: 'Text', text: /^Jev / })).toBeUndefined()
  await ui.unmount()
  expect(seen.runs.filter(a => a.includes('--sample')).length).toBe(1)
})

test('a headless session never samples credits', async ($, on) => {
  const { seen, clock } = world(on, creditsTree())
  await start($, false)
  await clock.settle()
  expect(seen.runs.filter(a => a.includes('--sample'))).toEqual([])
})

// hidden-figures 1004-published-apps (2026-10-04): a dead loop left loop.exit=1; ten seconds after the
// re-dispatch the watcher read it as the NEW loop's verdict and woke the session with a false failure.
test('a loop.exit older than the loop\'s START never classifies the live loop as finished', async ($, on) => {
  const R = '/w/.work/runs/1004-x'
  const tree: Tree = {
    [`${dir(SID)}/700.ndjson`]: `farm: START work-loop cwd=/w out=${R}/loop.exit expect=1 t=${T0}\n`,
    [`${R}/loop.exit`]: '1\n',
    [`${R}/loop.log`]: 'work-loop: round 1 of 3 — waiting\n',
  }
  const { seen, clock } = world(on, tree, { alive: [700], mtimes: { [`${R}/loop.exit`]: (T0 - 3600) * 1000 } })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
  expect(seen.statuses).toEqual([])
})

test('a live grind loop\'s WAIT wakes once per new waits value, never twice for the same one', async ($, on) => {
  const G = `${dir(SID)}/700.ndjson`
  const head = `grind: START grind%20j.jsonl cwd=/w journal=/w/j.jsonl t=${T0} \n`
  const wait = (n: number) => `grind: WAIT grind%20j.jsonl waits=${n} why=grid%20busy script=/p/grind.sh \n`
  const tree: Tree = { [G]: head + wait(2) }
  const { seen, clock } = world(on, tree, { alive: [700] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([
    'grind j.jsonl: waiting, 2 gate waits · grid busy · status: bash /p/grind.sh status --journal /w/j.jsonl',
  ])
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  tree[G] += wait(4)
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(2)
  expect(seen.submits[1]).toStartWith('grind j.jsonl: waiting, 4 gate waits · ')
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(2)
  // still live: no DONE-style wake
  expect(seen.statuses).toEqual([])
})

const DAY = 24 * 3600_000
const OLD = `grind: START grind%20j.jsonl cwd=/w journal=/w/j.jsonl t=${T0 - 3 * 86400} \n`

test('a grind started 3 days ago with a fresh DONE wakes once', async ($, on) => {
  const tree: Tree = { [`${dir(SID)}/710.ndjson`]: OLD + 'grind: DONE done rc=0\n' }
  const { seen, clock } = world(on, tree)
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  expect(seen.submits[0]).toBe('grind j.jsonl: done, 72h43m · journal /w/j.jsonl')
})

test('a fresh WAIT on a 3-day-old live grind wakes once', async ($, on) => {
  const tree: Tree = { [`${dir(SID)}/711.ndjson`]: OLD + 'grind: WAIT grind%20j.jsonl waits=6 why=grid%20busy script=/p/grind.sh \n' }
  const { seen, clock } = world(on, tree, { alive: [711] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  expect(seen.submits[0]).toStartWith('grind j.jsonl: waiting, 6 gate waits · ')
})

test('a stale event file from a long-dead grind session wakes nobody', async ($, on) => {
  const f = `${dir(SID)}/712.ndjson`
  const tree: Tree = { [f]: OLD + 'grind: DONE done rc=0\n' }
  const { seen, clock } = world(on, tree, { mtimes: { [f]: NOW - 2 * DAY } })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
})

/** A spawned session's report, as scripts/spawn-report.sh writes it into the PARENT's events dir:
 *  one START + DONE pair in one file, its writer's pid long dead. */
function spawnTree(): Tree {
  return {
    [`${dir(SID)}/700.ndjson`]:
      `spawn: START omarchy:child-tab cwd=/w out=/r/child-report.md t=${T0 + 40 * 60}\n` +
      `spawn: DONE omarchy:child-tab BLOCKED summary=needs%20a%20decision%20on%20the%20fallback\n`,
    '/r/child-report.md': '# Full report\nREPORT-BODY-MARKER line the parent must not get pasted\n',
  }
}

const spawnStore = new Map<string, unknown>()

test('a spawned session\'s report wakes the parent once, labelled, with summary and path only', async ($, on) => {
  const { seen, clock } = world(on, spawnTree(), { store: spawnStore })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  const t = seen.submits[0]!
  expect(t).toBe('spawn omarchy:child-tab: BLOCKED · needs a decision on the fallback · report /r/child-report.md')
  expect(t).not.toContain('REPORT-BODY-MARKER')
  expect(t).not.toContain('GONE')
})

test('a spawned session\'s report does not wake the parent again after a reload', async ($, on) => {
  const { seen, clock } = world(on, spawnTree(), { store: spawnStore })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
})

const scheduled = (text: string) => ({ text, isMeta: true as const, wait: false, origin: { kind: 'scheduled-trigger' as const } })

test('heartbeat: suppresses scheduled work-run cron while run is in flight, no result.json, and watcher beacon fresh', async ($, on) => {
  const tree = liveWorkTree()
  const { seen, clock } = world(on, tree, { alive: [600] })
  await start($)
  await clock.settle()
  const res = await $.prompt.submit(scheduled('and? (work run 1002-y)'))
  expect('drop' in res && typeof res.drop === 'string').toBe(true)
  expect(seen.submits).toEqual([])
})

test('heartbeat: suppresses scheduled work-loop cron while loop is in flight, no result.json, and watcher beacon fresh', async ($, on) => {
  const R = '/w/.work/runs/1003-z'
  const tree: Tree = {
    [`${dir(SID)}/610.ndjson`]: `farm: START work-loop cwd=/w out=${R}/loop.exit expect=1 t=${T0 + 37 * 60}\n`,
  }
  const { seen, clock } = world(on, tree, { alive: [610] })
  await start($)
  await clock.settle()
  const res = await $.prompt.submit(scheduled('and? (work run 1003-z)'))
  expect('drop' in res && typeof res.drop === 'string').toBe(true)
  expect(seen.submits).toEqual([])
})

test('heartbeat: passes through when result.json exists in the run dir even if process is still alive', async ($, on) => {
  const tree = liveWorkTree()
  tree['/w/.work/runs/1002-y/result.json'] = '{"overallPass":true}'
  const { seen, clock } = world(on, tree, { alive: [600] })
  await start($)
  await clock.settle()
  const res = await $.prompt.submit(scheduled('and? (work run 1002-y)'))
  expect('drop' in res).toBe(false)
  expect(seen.submits).toEqual(['and? (work run 1002-y)'])
})

test('heartbeat: passes through when watcher beacon is stale or missing', async ($, on) => {
  const tree = liveWorkTree()
  const { seen, clock } = world(on, tree, { alive: [600] })
  await start($)
  await clock.settle()
  const beaconPath = `${dir(SID)}/watcher.alive`
  // Stale beacon: 120s in the past (> BEACON_FRESH_MS = 60s).
  tree[beaconPath] = String(Math.floor(NOW / 1000) - 120)
  const staleRes = await $.prompt.submit(scheduled('and? (work run 1002-y)'))
  expect('drop' in staleRes).toBe(false)
  // Missing beacon.
  delete tree[beaconPath]
  const missingRes = await $.prompt.submit(scheduled('and? (work run 1002-y)'))
  expect('drop' in missingRes).toBe(false)
  expect(seen.submits).toEqual(['and? (work run 1002-y)', 'and? (work run 1002-y)'])
})

test('heartbeat: passes through when the run process is dead', async ($, on) => {
  const tree = liveWorkTree()
  const { seen, clock } = world(on, tree, { alive: [] })
  await start($)
  await clock.settle()
  seen.submits.length = 0
  const res = await $.prompt.submit(scheduled('and? (work run 1002-y)'))
  expect('drop' in res).toBe(false)
  expect(seen.submits).toEqual(['and? (work run 1002-y)'])
})

test('heartbeat: passes through for unrelated scheduled prompts, wrong run ids, and human-typed prompts', async ($, on) => {
  const tree = liveWorkTree()
  tree[`${ROOT}/work-hold-${SID}.json`] = JSON.stringify({
    check: '', goal: 'Afk mandate', startedAt: Math.floor(NOW / 1000) - 60, ceilingMinutes: 120, maxRounds: 1500, rounds: 0,
  })
  const { seen, clock } = world(on, tree, { alive: [600] })
  await start($)
  await clock.settle()
  for (const text of ['and? (afk: keep going)', 'check CI status', 'and? (work run 9999-other)']) {
    const res = await $.prompt.submit(scheduled(text))
    expect('drop' in res).toBe(false)
  }
  const typed = await $.prompt.submit({ text: 'and? (work run 1002-y)', wait: false, origin: { kind: 'composer' } })
  expect('drop' in typed).toBe(false)
  expect(seen.submits).toEqual([
    'and? (afk: keep going)',
    'check CI status',
    'and? (work run 9999-other)',
    'and? (work run 1002-y)',
  ])
})

test('heartbeat: suppresses scheduled farm cron while farm run is in flight, passes through once artifact lands', async ($, on) => {
  const tree: Tree = {
    [`${dir(SID)}/100.ndjson`]:
      `farm: START alpha cwd=/w out= expect=1 t=${T0}\nfarm: CLAIM alpha path=/w/alpha.md \n`,
  }
  const { seen, clock } = world(on, tree, { alive: [100] })
  await start($)
  await clock.settle()
  const r1 = await $.prompt.submit(scheduled('and? (farm alpha)'))
  expect('drop' in r1 && typeof r1.drop === 'string').toBe(true)
  expect(seen.submits).toEqual([])
  // Artifact lands -> pass through even before DONE line arrives.
  tree['/w/alpha.md'] = '# alpha report'
  const r2 = await $.prompt.submit(scheduled('and? (farm alpha)'))
  expect('drop' in r2).toBe(false)
  expect(seen.submits).toEqual(['and? (farm alpha)'])
})

test('superseded work-loop (exit 9) with a newer live work-round: no death wake, /farm shows superseded, newer round wakes when done', async ($, on) => {
  const R = '/w/.work/1128-doc-surfaces'
  const tree: Tree = {
    [`${dir(SID)}/800.ndjson`]: `farm: START work-loop cwd=/w out=${R}/loop.exit expect=1 t=${T0}\nfarm: DONE work-loop rc=9\n`,
    [`${dir(SID)}/801.ndjson`]: `farm: START work-round cwd=/w out=${R}/result.json expect=1 t=${T0 + 60}\nfarm: CLAIM work-round path=${R}/result.json \n`,
    [`${R}/loop.exit`]: '9\n',
  }
  const alive = [801]
  const { seen, clock } = world(on, tree, {
    alive,
    mtimes: {
      [`${dir(SID)}/800.ndjson`]: (T0 + 61) * 1000,
      [`${dir(SID)}/801.ndjson`]: (T0 + 60) * 1000,
      [`${R}/loop.exit`]: (T0 + 61) * 1000,
    },
  })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
  const out = await $.command.run({ command: 'farm', args: '' })
  expect(out.text).toMatch(/work 1128-doc-surfaces\s+superseded/)
  expect(out.text).toMatch(/work 1128-doc-surfaces\s+running/)
  expect(out.text).not.toContain('exit 9')
  // Newer round finishes -> normal wake for the newer round only; superseded loop stays silent.
  alive.length = 0
  tree[`${dir(SID)}/801.ndjson`] += 'farm: DONE work-round ok\n'
  tree[`${R}/result.json`] = '{"overallPass":true}'
  await clock.advance(15_000)
  expect(seen.submits.length).toBe(1)
  expect(seen.submits[0]).toMatch(/^work 1128-doc-surfaces: round ok, .* · result \/w\/\.work\/1128-doc-surfaces\/result\.json$/)
})

test('superseded GONE work-round with a newer live work-round: no GONE wake', async ($, on) => {
  const R = '/w/.work/1128-gone'
  const tree: Tree = {
    [`${dir(SID)}/810.ndjson`]: `farm: START work-round cwd=/w out=${R}/result.json expect=1 t=${T0}\n`,
    [`${dir(SID)}/811.ndjson`]: `farm: START work-round cwd=/w out=${R}/result.json expect=1 t=${T0 + 60}\n`,
  }
  const { seen, clock } = world(on, tree, { alive: [811] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([])
  const out = await $.command.run({ command: 'farm', args: '' })
  expect(out.text).toMatch(/work 1128-gone\s+superseded/)
  expect(out.text).not.toContain('GONE')
})

test('work-loop exit 9 with no newer live round still wakes with death text', async ($, on) => {
  const R = '/w/.work/1128-dead'
  const tree: Tree = {
    [`${dir(SID)}/820.ndjson`]: `farm: START work-loop cwd=/w out=${R}/loop.exit expect=1 t=${T0}\nfarm: DONE work-loop rc=9\n`,
    [`${R}/loop.exit`]: '9\n',
  }
  const { seen, clock } = world(on, tree, { alive: [] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  expect(seen.submits).toEqual([
    `work 1128-dead: result.json unreadable, exit 9 (dispatch died with no verdict), 43m · result ${R}/result.json`,
  ])
})

function localStamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

test('afk heartbeat: stamped prompt after its ceiling is dropped', async ($, on) => {
  const { seen, clock } = world(on, {})
  await start($)
  await clock.settle()
  const past = localStamp(NOW - 5 * 60_000)
  const res = await $.prompt.submit(scheduled(`and? (afk until ${past}: finish the queue — if the queue is empty, start the largest open item)`))
  expect('drop' in res && typeof res.drop === 'string').toBe(true)
  expect((res as { drop: string }).drop).toBe(`afk heartbeat retired: its ceiling ${past} has passed — CronDelete it`)
  expect(seen.submits).toEqual([])
})

test('afk heartbeat: stamped prompt before its ceiling passes through', async ($, on) => {
  const { seen, clock } = world(on, {})
  await start($)
  await clock.settle()
  const future = localStamp(NOW + 60 * 60_000)
  const text = `and? (afk until ${future}: finish the queue — if the queue is empty, start the largest open item)`
  const res = await $.prompt.submit(scheduled(text))
  expect('drop' in res).toBe(false)
  expect(seen.submits).toEqual([text])
})

test('afk heartbeat: legacy prompt with no hold file is dropped', async ($, on) => {
  const { seen, clock } = world(on, {})
  await start($)
  await clock.settle()
  const res = await $.prompt.submit(scheduled('and? (afk: finish the queue)'))
  expect('drop' in res && typeof res.drop === 'string').toBe(true)
  expect((res as { drop: string }).drop).toContain('afk heartbeat retired')
  expect(seen.submits).toEqual([])
})

test('afk heartbeat: legacy prompt with a live hold file passes through', async ($, on) => {
  const tree: Tree = {
    [`${ROOT}/work-hold-${SID}.json`]: JSON.stringify({
      check: '', goal: 'Afk mandate', startedAt: Math.floor(NOW / 1000) - 600, ceilingMinutes: 120, maxRounds: 1500, rounds: 0,
    }),
  }
  const { seen, clock } = world(on, tree)
  await start($)
  await clock.settle()
  const text = 'and? (afk: finish the queue)'
  const res = await $.prompt.submit(scheduled(text))
  expect('drop' in res).toBe(false)
  expect(seen.submits).toEqual([text])
})

test('afk heartbeat: legacy prompt with an expired hold file is dropped', async ($, on) => {
  const tree: Tree = {
    [`${ROOT}/work-hold-${SID}.json`]: JSON.stringify({
      check: '', goal: 'Afk mandate', startedAt: Math.floor(NOW / 1000) - 7200, ceilingMinutes: 60, maxRounds: 1500, rounds: 0,
    }),
  }
  const { seen, clock } = world(on, tree)
  await start($)
  await clock.settle()
  const res = await $.prompt.submit(scheduled('and? (afk: finish the queue)'))
  expect('drop' in res && typeof res.drop === 'string').toBe(true)
  expect((res as { drop: string }).drop).toContain('afk heartbeat retired')
  expect(seen.submits).toEqual([])
})

test('afk heartbeat: non-scheduled (user-typed) stamped prompt in the past passes through', async ($, on) => {
  const { seen, clock } = world(on, {})
  await start($)
  await clock.settle()
  const past = localStamp(NOW - 5 * 60_000)
  const text = `and? (afk until ${past}: finish the queue)`
  const res = await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  expect('drop' in res).toBe(false)
  expect(seen.submits).toEqual([text])
})

test('attended=1 farm runs (DONE and GONE) submit nothing, while an unattended DONE in the same tree wakes once', async ($, on) => {
  const tree: Tree = {
    [`${dir(SID)}/901.ndjson`]:
      `farm: START att-done cwd=/w out= expect=1 t=${T0 + 600} attended=1\n` +
      `farm: CLAIM att-done path=/w/att-done.md \n` +
      `farm: DONE att-done ok toolCalls=4 W=10\n`,
    [`${dir(SID)}/902.ndjson`]:
      `farm: START att-gone cwd=/w out= expect=1 t=${T0 + 60} attended=1\n` +
      `farm: CLAIM att-gone path=/w/att-gone.md \n`,
    [`${dir(SID)}/903.ndjson`]:
      `farm: START unatt-done cwd=/w out= expect=1 t=${T0 + 600}\n` +
      `farm: CLAIM unatt-done path=/w/unatt-done.md \n` +
      `farm: DONE unatt-done ok toolCalls=4 W=10\n`,
    '/w/att-done.md': '# attended done',
    '/w/unatt-done.md': '# unattended done',
  }
  const { seen, clock, store } = world(on, tree, { alive: [] })
  await start($)
  await clock.settle()
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(seen.submits).toEqual(['farm unatt-done: ok, 33m · report /w/unatt-done.md'])
  expect([...store.keys()].filter(k => k.startsWith('notified:'))).toHaveLength(1)
})



// ---- the driving band: afk and hold state above the prompt (hooks/watch/band.ts)

const HOLD = `${ROOT}/work-hold-${SID}.json`
const holdJson = (over: object = {}) => JSON.stringify({
  check: 'true', goal: 'ship the watcher band', startedAt: T0, lastEvaluatedAt: T0 + 40 * 60, ceilingMinutes: 600, maxRounds: 9, rounds: 0, ...over,
})

test('the driving band adds nothing with no hold and no afk', async ($, on) => {
  const { clock } = world(on, creditsTree())
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  expect(await ui.find({ type: 'Text', text: /hold:|AFK/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^Jev / }))?.text).toBe('Jev $19.77 · $3.40/day · ~6 days')
  await ui.unmount()
})

test('the driving band shows an active hold, its objective and when it was checked', async ($, on) => {
  const { clock } = world(on, { [HOLD]: holdJson() })
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  const t = await ui.find({ type: 'Text', text: /^hold: / })
  expect(t?.text).toBe('hold: ship the watcher band · checked 3m ago')
  expect(JSON.stringify(t)).not.toContain('yellow')
  await ui.unmount()
})

test('the driving band turns yellow once the hold has gone unevaluated', async ($, on) => {
  const { clock } = world(on, { [HOLD]: holdJson({ lastEvaluatedAt: T0 + 10 * 60 }) })
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  const s = await ui.find({ type: 'Text', text: /^hold: / })
  expect(s?.text).toBe('hold: ship the watcher band · checked 33m ago')
  expect(JSON.stringify(s)).toContain('yellow')
  await ui.unmount()
})

test('the driving band names the driving terminal when afk', async ($, on) => {
  const until = new Date(NOW + 3_600_000)
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${until.getFullYear()}-${p(until.getMonth() + 1)}-${p(until.getDate())}T${p(until.getHours())}:${p(until.getMinutes())}`
  const { clock } = world(on, {}, {
    env: { HC_TERMINAL_ID: 't9' },
    hc: id => (id === 't9' ? { parent: 't4k', labels: {} } : { labels: { 'afk-until': stamp } }),
  })
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  expect((await ui.find({ type: 'Text', text: /^AFK until / }))?.text).toBe(`AFK until ${stamp.slice(11)} (label on t4k)`)
  await ui.unmount()
})

test('the driving band stacks on an inner AbovePrompt band', async ($, on) => {
  const { clock } = world(on, { ...creditsTree(), [HOLD]: holdJson() })
  await start($)
  await clock.settle()
  const ui = await $.ui.mount(band())
  expect(await ui.find({ type: 'Text', text: /^hold: / })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Jev / }))?.text).toBe('Jev $19.77 · $3.40/day · ~6 days')
  await ui.unmount()
})
