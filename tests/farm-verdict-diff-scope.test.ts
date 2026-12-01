import { expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// A farmed row's output gate (and so its automatic "wrong" verdict) judges the lines the row changed, not the
// whole file it touched: a violation already in the file before the row started is the caller's, not the row's.
setDefaultTimeout(300_000)
const ROOT = join(import.meta.dir, '..')
const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')

// Line 2 loads data with no schema contract (ds-schema-contracts); it is committed before any row runs.
const COMMITTED = 'import pandas as pd\nraw = pd.read_csv("in.csv")\nn_raw = len(raw)\n'
// Uncommitted work the caller left in the file before dispatching the row: a second unchecked load.
const WIP = 'extra = pd.read_csv("more.csv")\n'

/** Run one ds row through farm.sh in a git repo holding COMMITTED + WIP; the stub child appends `append`. */
function row(append: string) {
  const root = mkdtempSync(join(tmpdir(), 'farmscope-'))
  const cwd = join(root, 'cwd'); const bin = join(root, 'bin')
  mkdirSync(join(cwd, 'scripts'), { recursive: true }); mkdirSync(bin, { recursive: true })
  const git = (...a: string[]) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30_000 })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  const file = join(cwd, 'scripts', 'panel.py')
  writeFileSync(file, COMMITTED); git('add', '-A'); git('commit', '-qm', 'base')
  writeFileSync(file, COMMITTED + WIP)
  const tail = join(root, 'tail.py'); writeFileSync(tail, append)
  writeFileSync(join(bin, 'claude-code'),
    `#!/usr/bin/env bash\nsleep 1.1\ncat ${JSON.stringify(tail)} >> scripts/panel.py\nprintf '{"type":"result","result":"edited scripts/panel.py"}\\n'\n`)
  chmodSync(join(bin, 'claude-code'), 0o755)
  // Records what the gate hands rule-check: argv and the --changed-lines JSON on stdin.
  const rec = join(root, 'rc.json')
  const stub = join(root, 'rc-stub.sh')
  writeFileSync(stub, `#!/usr/bin/env bash\npython3 -c 'import json,sys; json.dump({"argv":sys.argv[2:],"stdin":sys.stdin.read() if "-" in sys.argv[2:] else ""},open(sys.argv[1],"w"))' ${JSON.stringify(rec)} "$@"\necho '{"verdicts":[],"unavailable":[]}'\n`)
  chmodSync(stub, 0o755)
  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 'scope', agent: 'ds', prompt: 'Append the summary step to scripts/panel.py.' }]))
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
    encoding: 'utf8', timeout: 300_000, cwd: root,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'outcomes.jsonl'),
           TMPDIR: root, CLAUDE_CODE_SESSION_ID: 'farm-verdict-diff-scope-test', DOMAIN_GATE_RULE_CHECK: stub, WORKFLOW_CHECKS_PATH: ROOT } })
  const outcomes = existsSync(join(root, 'outcomes.jsonl')) ? readFileSync(join(root, 'outcomes.jsonl'), 'utf8') : ''
  const out = { status: res.status, stderr: res.stderr, file, rows: JSON.parse(res.stdout || '[]'),
                verdicts: outcomes.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.type === 'verdict'),
                rc: existsSync(rec) ? JSON.parse(readFileSync(rec, 'utf8')) as { argv: string[]; stdin: string } : null }
  rmSync(root, { recursive: true, force: true })
  return out
}

test('a clean row on a file with pre-existing violations passes the gate and gets no automatic wrong verdict', () => {
  const r = row('summary = raw.describe()\nprint(summary)\n')
  expect(r.rows[0]?.failure ?? '', r.stderr).not.toContain('constraint gate failed')
  expect(r.rows[0]?.ok, JSON.stringify(r.rows[0])).toBe(true)
  expect(r.verdicts).toEqual([])
  // rule-check is told which lines the row changed (5-6), not the caller's WIP line 4 nor the committed ones
  expect(r.rc, 'rule-check never ran').not.toBeNull()
  expect(r.rc!.argv).toContain('--changed-lines')
  const ranges = JSON.parse(r.rc!.stdin) as Record<string, number[][]>
  const key = Object.keys(ranges).find(k => k.endsWith(join('scripts', 'panel.py')))
  expect(key, r.rc!.stdin).toBeDefined()
  expect(ranges[key!]).toEqual([[5, 6]])
})

test('a violation on a line the row added still fails the gate, naming only that line', () => {
  const r = row('summary = raw.describe()\nfresh = pd.read_csv("new.csv")\n')
  expect(r.rows[0]?.ok).toBe(false)
  const why = r.verdicts.map(v => v.why).join('\n')
  expect(why).toContain('ds-schema-contracts')
  expect(why).toContain('scripts/panel.py:6:')
  expect(why).not.toContain('scripts/panel.py:2:')
  expect(why).not.toContain('scripts/panel.py:4:')
  expect(r.verdicts[0].checks).toContain('ds-constraints')
})
