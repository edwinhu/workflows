// The per-edit Jev mod (hooks/jev/mod.ts, entered through hooks/register.ts) under the mod kit:
// `scripts/mod-test.sh`. No network and no real process: $.process.run is answered by a fake
// bin/workflow-check --list (the layout: which workflows have rules) and a fake rule-check that
// records its argv and stdin, so "one Jev call per edit" is one batched rule-check run per edit, and
// the fake decides what Jev said.
import { expect, mock, test } from 'claude-code/testing'

type Tree = Record<string, string>
type Run = { argv: readonly string[]; stdin?: string }

const NOW = 1_800_000_000_000
const HEDGE = 'The prose hedges more than its evidence warrants'

function world(
  on: any,
  opts: {
    tree?: Tree; env?: Record<string, string>; surfaces?: string[]; verdicts?: { rule: string; p: number; statement?: string }[]
    fail?: 'throw' | 'exit'; layout?: string[]
  } = {},
) {
  const tree: Tree = { ...(opts.tree ?? {}) }
  const runs: Run[] = []
  // The workflows this plugin's layout gives rules; teaching's join only when a test installs them.
  const layout = new Set(opts.layout ?? ['writing', 'writing/legal', 'writing/econ', 'dev', 'ds', 'authoring', 'workshop', 'elide'])
  const lists: string[] = []
  const logs: string[] = []
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/u', TMPDIR: '/tmpx', ...(opts.env ?? {}) })
  on('session.id', () => ({ value: 'S1' }))
  on('session.cwd', () => ({ value: '/home/u/p' }))
  on('session.surfaces', () => ({ value: opts.surfaces ?? ['terminal'] }))
  on('fs.read', (_$: any, e: any) => (e.path in tree ? { value: tree[e.path] } : { deny: 'ENOENT' }))
  on('fs.stat', (_$: any, e: any) =>
    e.path in tree ? { value: { kind: 'file', size: tree[e.path]!.length, mtimeMs: 1, isLink: false } } : { deny: 'ENOENT' })
  on('fs.list', () => ({ deny: 'ENOENT' }))
  on('fs.write', (_$: any, e: any) => { tree[e.path] = e.text; return { value: undefined } })
  on('ui.log', (_$: any, e: any) => { logs.push(e.text); return { value: undefined } })
  on('process.run', (_$: any, e: any) => {
    const argv = e.argv as readonly string[]
    if (argv[0] === 'git') return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (argv[1]?.endsWith('/bin/workflow-check') && argv[3] === '--list') {
      lists.push(argv[2]!)
      const known = layout.has(argv[2]!)
      const stdout = known ? JSON.stringify({ workflow: argv[2], ruleDirs: [`/plug/checks/${argv[2]}/judges`] }) : ''
      return { value: { exitCode: known ? 0 : 2, stdout, stderr: known ? '' : `workflow-check: no workflow \`${argv[2]}\``, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    runs.push({ argv, stdin: e.init?.stdin })
    if (opts.fail === 'throw') return { deny: 'spawn bun ENOENT' }
    if (opts.fail === 'exit') return { value: { exitCode: 1, stdout: '', stderr: 'evidence.py failed', isStdoutTruncated: false, isStderrTruncated: false } }
    const verdicts = opts.verdicts ?? []
    const stdout = JSON.stringify({ verdicts, unavailable: [] })
    return { value: { exitCode: verdicts.some(v => v.p >= 0.85) ? 2 : 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // The tool itself: the edit lands in the tree, then answers.
  on('tool.call', (_$: any, e: any) => {
    if (e.tool === 'Write') tree[e.file_path.startsWith('/') ? e.file_path : `/home/u/p/${e.file_path}`] = e.content
    if (e.new_string === 'BOOM') return { isError: true, result: 'String to replace not found', text: 'String to replace not found' }
    return { result: 'ran' }
  })
  return { tree, runs, logs, clock, lists }
}

const hedgy = { rule: 'W-HEDGE', p: 0.93, statement: HEDGE }
const write = (file_path: string, content = 'It may perhaps possibly be the case.\n') => ({ tool: 'Write', file_path, content }) as const
const jevLines = (r: any) => (r.context ?? []).filter((c: string) => c.includes('Jev '))
const scored = (run: Run) => run.argv[run.argv.indexOf('--workflow') + 1]

test('a prose Write with a rule at p >= 0.85 gets one Jev line after the result, from ONE batched rule-check run', async ($, on) => {
  const w = world(on, { verdicts: [hedgy, { rule: 'W-ATTRIB', p: 0.4, statement: 'x' }, { rule: 'W-SIGNPOST', p: 0.84, statement: 'y' }] })
  const r = await $.tool.call(write('notes/a.md'))
  expect(r.result).toBe('ran')
  expect(r.deny).toBeUndefined()
  expect(jevLines(r)).toEqual([`Jev W-HEDGE: notes/a.md:1 — ${HEDGE} (p=0.93)`])
  expect(w.runs.length).toBe(1)
  const argv = w.runs[0]!.argv
  expect(argv).toContain('--batch')
  expect(scored(w.runs[0]!)).toBe('writing')
  expect(argv.some(a => a.includes('uncalibrated'))).toBe(false)
  expect(argv[argv.indexOf('--files') + 1]).toBe('/home/u/p/notes/a.md')
  expect(JSON.parse(w.runs[0]!.stdin!)).toEqual({ '/home/u/p/notes/a.md': [[1, 1]] })
})

test('nothing reaches the bar: the result comes back with no Jev line', async ($, on) => {
  world(on, { verdicts: [{ ...hedgy, p: 0.2 }] })
  const r = await $.tool.call(write('/home/u/p/clean.md', 'The rate rose by two points.\n'))
  expect(r.result).toBe('ran')
  expect(jevLines(r)).toEqual([])
})

test('an Edit reports the lines its new string occupies; a .py under a ds workflow uses the ds rules', async ($, on) => {
  const w = world(on, {
    tree: {
      '/home/u/p/.planning/ACTIVE_WORKFLOW.md': '---\nworkflow: ds\n---\n',
      '/home/u/p/src/build.py': 'import polars as pl\n\nx = raw.filter(a)\ny = x.join(b)\n',
    },
    verdicts: [{ rule: 'DQ4', p: 0.9, statement: 'The row-count chain is BROKEN' }],
  })
  const r = await $.tool.call({ tool: 'Edit', file_path: 'src/build.py', old_string: 'q', new_string: 'x = raw.filter(a)\ny = x.join(b)' })
  expect(jevLines(r)).toEqual(['Jev DQ4: src/build.py:3-4 — The row-count chain is BROKEN (p=0.90)'])
  expect(scored(w.runs[0]!)).toBe('ds')
})

test('prose under a `style: legal` writing run scores writing/legal (writing\'s rules and legal\'s); `style: general` is writing', async ($, on) => {
  const w = world(on, {
    tree: {
      '/home/u/p/.planning/ACTIVE_WORKFLOW.md': '---\nworkflow: writing\nstyle: legal\n---\n',
      '/home/u/q/.planning/ACTIVE_WORKFLOW.md': '---\nworkflow: writing\nstyle: general\n---\n',
    },
    verdicts: [{ rule: 'L-ID', p: 0.95, statement: 'An "Id." short form has no single antecedent authority' }],
  })
  const r = await $.tool.call(write('drafts/part-ii.md', 'Text.[^1]\n\n[^1]: Id.\n'))
  expect(jevLines(r)).toEqual(['Jev L-ID: drafts/part-ii.md:1-3 — An "Id." short form has no single antecedent authority (p=0.95)'])
  expect(scored(w.runs[0]!)).toBe('writing/legal')
  await $.tool.call(write('/home/u/q/drafts/memo.md', 'Text.\n'))
  expect(scored(w.runs[1]!)).toBe('writing')
})

test('a `workflow: writing/econ` cursor scores writing/econ with no style line', async ($, on) => {
  const w = world(on, { tree: { '/home/u/p/.planning/ACTIVE_WORKFLOW.md': '---\nworkflow: writing/econ\n---\n' }, verdicts: [hedgy] })
  await $.tool.call(write('drafts/s3.md', 'We find that rates rose.\n'))
  expect(scored(w.runs[0]!)).toBe('writing/econ')
})

const TEACHING = ['writing', 'notes', 'slides', 'exams']

test("a lecture's notes and deck use the notes and slides workflows when the layout has them", async ($, on) => {
  const w = world(on, { layout: TEACHING, verdicts: [{ rule: 'N-HOLLOW', p: 0.9, statement: 'At least one candidate bullet is HOLLOW' }] })
  const r = await $.tool.call(write('notes/14-10b5.typ', '- There are six scenarios; let us walk through each.\n'))
  expect(jevLines(r)).toEqual(['Jev N-HOLLOW: notes/14-10b5.typ:1 — At least one candidate bullet is HOLLOW (p=0.90)'])
  await $.tool.call(write('/home/u/p/slides/05-10b5/14.typ', '#slide[\n=== The answer:\n]\n'))
  expect(w.runs.map(scored)).toEqual(['notes', 'slides'])
})

test("an exam question .typ uses the exams workflow's rules", async ($, on) => {
  const w = world(on, { layout: TEACHING, verdicts: [{ rule: 'EX-KEY', p: 0.96, statement: "At least one MC question's ANSWER KEY IS INCONSISTENT WITH ITS STEM" }] })
  const r = await $.tool.call(write('/home/u/c/.planning/mc/03.typ', '1. Which are correct?\n'))
  expect(jevLines(r)).toEqual(["Jev EX-KEY: /home/u/c/.planning/mc/03.typ:1 — At least one MC question's ANSWER KEY IS INCONSISTENT WITH ITS STEM (p=0.96)"])
  expect(scored(w.runs[0]!)).toBe('exams')
})

test('the secreg lecture 18 paths: notes and deck reach the teaching workflows and the Jev line', async ($, on) => {
  // secreg 2026-10-02: per-edit Jev "never observed" by the orchestrator, which edited no lecture file;
  // the implementers' transcripts carry the lines. Pinned with the exact paths.
  const uncited = { rule: 'N-UNCITED', p: 0.96, statement: 'At least one listed answer block REQUIRES a source cite and has none' }
  const w = world(on, { layout: TEACHING, env: { HOME: '/home/eh' }, verdicts: [uncited] })
  const r = await $.tool.call(write('/home/eh/areas/secreg/notes/18-insider.typ', '- Q: What did the Court hold in _Chiarella_?\n'))
  expect(jevLines(r)).toEqual([`Jev N-UNCITED: /home/eh/areas/secreg/notes/18-insider.typ:1 — ${uncited.statement} (p=0.96)`])
  await $.tool.call(write('/home/eh/areas/secreg/slides/06-insider/18.typ', '#slide[\n=== Chiarella\n]\n'))
  expect(w.runs.map(scored)).toEqual(['notes', 'slides'])
})

test('the layout is asked through bin/workflow-check --list, once per workflow, however many edits', async ($, on) => {
  const w = world(on, { verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/a.md'))
  await $.tool.call(write('/home/u/p/b.md'))
  await $.tool.call(write('/home/u/p/c.md'))
  expect(w.runs.length).toBe(3)
  expect(w.lists.filter(x => x === 'writing').length).toBeLessThanOrEqual(1)
})

test('no teaching workflow in the layout: lecture notes are scored by the writing rules, and the fallback is logged', async ($, on) => {
  const w = world(on, { verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/notes/14-10b5.typ'))
  expect(scored(w.runs[0]!)).toBe('writing')
  expect(w.logs.some(l => l.includes('scored as writing'))).toBe(true)
})

test('a file whose workflows all lack rules in the layout is left alone: no rule-check run', async ($, on) => {
  const w = world(on, { layout: [], verdicts: [hedgy] })
  const r = await $.tool.call(write('/home/u/p/a.md'))
  expect(w.runs.length).toBe(0)
  expect(jevLines(r)).toEqual([])
})

test('a file no rule set covers is left alone: no run, no context', async ($, on) => {
  const w = world(on, { tree: { '/home/u/p/src/build.py': 'x = 1\n' }, verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/data.json', '{}'))
  await $.tool.call({ tool: 'Edit', file_path: '/home/u/p/src/build.py', old_string: 'y', new_string: 'x = 1' })
  expect(w.runs.length).toBe(0)
})

test('a rule-check that cannot start adds nothing and goes to the debug log', async ($, on) => {
  const w = world(on, { verdicts: [hedgy], fail: 'throw' })
  const r = await $.tool.call(write('/home/u/p/throw.md'))
  expect(r.result).toBe('ran')
  expect(r.deny).toBeUndefined()
  expect(jevLines(r)).toEqual([])
  expect(w.logs.some(l => l.startsWith('jev-edit:'))).toBe(true)
})

test('a rule-check that exits with no JSON adds nothing and goes to the debug log', async ($, on) => {
  const w = world(on, { verdicts: [hedgy], fail: 'exit' })
  const r = await $.tool.call(write('/home/u/p/exit.md'))
  expect(r.result).toBe('ran')
  expect(r.deny).toBeUndefined()
  expect(jevLines(r)).toEqual([])
  expect(w.logs.some(l => l.startsWith('jev-edit:'))).toBe(true)
})

test('an errored edit is not scored', async ($, on) => {
  const w = world(on, { verdicts: [hedgy] })
  const r = await $.tool.call({ tool: 'Edit', file_path: '/home/u/p/a.md', old_string: 'x', new_string: 'BOOM' })
  expect(r.isError).toBe(true)
  expect(w.runs.length).toBe(0)
})

test('debounce: one evaluation per file per 10 s; later edits in the window collapse into one deferred evaluation', async ($, on) => {
  const w = world(on, { verdicts: [hedgy] })
  const first = await $.tool.call(write('/home/u/p/a.md'))
  expect(jevLines(first).length).toBe(1)
  await w.clock.advance(2_000)
  const second = await $.tool.call(write('/home/u/p/a.md', 'one\nIt may possibly be.\n'))
  await w.clock.advance(1_000)
  const third = await $.tool.call(write('/home/u/p/a.md', 'one\ntwo\nIt may possibly be.\n'))
  expect(jevLines(second)).toEqual([])
  expect(jevLines(third)).toEqual([])
  expect(w.runs.length).toBe(1)
  // another file has its own window
  await $.tool.call(write('/home/u/p/b.md'))
  expect(w.runs.length).toBe(2)
  await w.clock.advance(7_000)
  await w.clock.settle()
  // the third edit superseded the second: ONE deferred run over both edits' lines
  expect(w.runs.length).toBe(3)
  expect(JSON.parse(w.runs[2]!.stdin!)).toEqual({ '/home/u/p/a.md': [[1, 3]] })
  expect(w.logs.filter(l => l.includes('failed'))).toEqual([])
  // its line rides the next tool result, whatever the tool, once
  const next = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(jevLines(next)).toEqual([`Jev W-HEDGE: a.md:1-3 — ${HEDGE} (p=0.93)`])
  expect(jevLines(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toEqual([])
})

test('headless with no JEV_EDIT_MOD: off', async ($, on) => {
  const w = world(on, { surfaces: [], env: {}, verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/h.md'))
  expect(w.runs.length).toBe(0)
})

test('headless with JEV_EDIT_MOD=1: on', async ($, on) => {
  const w = world(on, { surfaces: [], env: { JEV_EDIT_MOD: '1' }, verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/h.md'))
  expect(w.runs.length).toBe(1)
})

test('interactive with JEV_EDIT_MOD=0: off', async ($, on) => {
  const w = world(on, { surfaces: ['terminal'], env: { JEV_EDIT_MOD: '0' }, verdicts: [hedgy] })
  await $.tool.call(write('/home/u/p/h.md'))
  expect(w.runs.length).toBe(0)
})

test('never a decision: the result is what the tool settled to, plus context at most', async ($, on) => {
  world(on, { verdicts: [hedgy] })
  for (const call of [write('/home/u/p/x.md'), { tool: 'Edit', file_path: '/home/u/p/y.sh', old_string: 'a', new_string: 'b' }] as const) {
    const r: any = await $.tool.call(call)
    expect(r.deny).toBeUndefined()
    expect(r.result).toBe('ran')
    for (const k of Object.keys(r)) expect(['result', 'context', 'ref', 'text', 'isReadOnly']).toContain(k)
  }
})
