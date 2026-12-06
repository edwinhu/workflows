/**
 * Contract tests for T2:
 *  - farm.sh --workflow appends one `type:"row"` outcomes line (kind:"workflow", label from --out's
 *    dir, route, rowId, promptSha256, promptLength, and T1 telemetry keys) without changing --out or exit.
 *  - WORK_RUN_ID stamps `runId` on both --workflow and --tasks rows when non-empty; absent when unset/empty.
 *  - work-round.sh exports WORK_RUN_ID = basename(RUN) to every farm.sh call it makes.
 *  - scripts/test.sh strips WORK_RUN_ID so fixture rows inside a work run are never stamped.
 */
import { test, expect, setDefaultTimeout } from 'bun:test'
import { writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'
import { baseArgs, task } from '../skills/work/scripts/workflow-harness.mjs'

const mkTmp = useTmp()
setDefaultTimeout(120_000)

const ROOT = join(import.meta.dir, '..')
const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')
const WORK_ROUND = join(ROOT, 'skills', 'work', 'scripts', 'work-round.sh')
const WORK_STAGE = join(ROOT, 'skills', 'work', 'scripts', 'work-stage.mjs')
const TEST_SH = join(ROOT, 'scripts', 'test.sh')

const T1_KEYS = [
  'usage',
  'tools',
  'numTurns',
  'durationMs',
  'durationApiMs',
  'subtype',
  'terminalReason',
  'permissionDenials',
  'modelTokens',
] as const

function readOutcomeRows(outcomesPath: string): Record<string, any>[] {
  if (!existsSync(outcomesPath)) return []
  return readFileSync(outcomesPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.type === 'row')
}

function runWorkflowFarm(opts: { runDirName?: string; workRunId?: string | null } = {}) {
  const root = mkTmp('farm-wf-row-')
  const bin = join(root, 'bin')
  const tmp = join(root, 'tmp')
  const runDir = join(root, '.work', opts.runDirName ?? '1206-demo')
  mkdirSync(bin, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  mkdirSync(runDir, { recursive: true })

  const out = join(runDir, 'raw.json')
  const wfOut = join(root, 'wf.output')
  const outcomes = join(root, 'farm-outcomes.jsonl')

  writeFileSync(
    join(bin, 'claude-code'),
    `#!/usr/bin/env bash
cat > /dev/null
sleep 0.2
printf '{"summary":"ok","result":{"stage":"agents","ok":true}}\\n' > "${wfOut}"
printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"claude-x","content":[{"type":"tool_use","id":"tu_wf","name":"Workflow","input":{}}],"usage":{"input_tokens":100,"cache_creation_input_tokens":40,"cache_read_input_tokens":200,"output_tokens":20}}}'
printf '{"type":"system","subtype":"task_notification","task_id":"wrow1","tool_use_id":"tu_wf","status":"completed","output_file":"%s"}\\n' "${wfOut}"
printf '%s\\n' '{"type":"result","subtype":"success","num_turns":2,"duration_ms":3000,"duration_api_ms":1500,"terminal_reason":"completed","permission_denials":[],"modelUsage":{"claude-x":{"inputTokens":100,"outputTokens":20,"cacheReadInputTokens":200,"cacheCreationInputTokens":40}},"result":"ok"}'
`,
  )
  chmodSync(join(bin, 'claude-code'), 0o755)

  const wf = join(root, 'wf.js')
  writeFileSync(wf, 'export const meta = { name: "demo", description: "demo" }\n')

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: tmp,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: outcomes,
    CLAUDE_CODE_SESSION_ID: '',
  }
  if (opts.workRunId === undefined || opts.workRunId === null) delete env.WORK_RUN_ID
  else env.WORK_RUN_ID = opts.workRunId

  const res = spawnSync(
    'bash',
    [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--out', out, '--cwd', root],
    { encoding: 'utf8', timeout: 120_000, env: env as NodeJS.ProcessEnv },
  )
  return { res, out, outcomes, rows: readOutcomeRows(outcomes) }
}

function runTasksFarm(opts: { workRunId?: string | null } = {}) {
  const root = mkTmp('farm-tasks-runid-')
  const bin = join(root, 'bin')
  const cwd = join(root, 'cwd')
  mkdirSync(bin, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  writeFileSync(
    join(bin, 'claude-code'),
    `#!/usr/bin/env bash
cat > /dev/null
sleep 0.2
printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"claude-x","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":5}}}'
printf '%s\\n' '{"type":"result","subtype":"success","num_turns":1,"duration_ms":500,"duration_api_ms":400,"terminal_reason":"completed","permission_denials":[],"result":"ok"}'
`,
  )
  chmodSync(join(bin, 'claude-code'), 0o755)

  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't1', kind: 'review', workflow: 'none', prompt: 'hi' }]))

  const outcomes = join(root, 'farm-outcomes.jsonl')
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: root,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: outcomes,
    CLAUDE_CODE_SESSION_ID: '',
  }
  if (opts.workRunId === undefined || opts.workRunId === null) delete env.WORK_RUN_ID
  else env.WORK_RUN_ID = opts.workRunId

  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
    encoding: 'utf8',
    timeout: 120_000,
    env: env as NodeJS.ProcessEnv,
  })
  return { res, rows: readOutcomeRows(outcomes) }
}

test('farm.sh --workflow appends one kind:"workflow" row with metadata and T1 telemetry, leaving --out and exit unchanged', () => {
  const { res, out, rows } = runWorkflowFarm({ runDirName: '1206-demo' })
  expect(res.status, res.stderr).toBe(0)
  expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ stage: 'agents', ok: true })

  expect(rows).toHaveLength(1)
  const row = rows[0]
  expect(row.type).toBe('row')
  expect(row.kind).toBe('workflow')
  expect(row.label).toBe('1206-demo')
  expect(row.route).toEqual({ source: 'flag', provider: 'claude', model: null, candidate: null })
  expect(typeof row.rowId).toBe('string')
  expect(row.rowId.length).toBeGreaterThan(0)
  expect(row.promptSha256).toMatch(/^[0-9a-f]{64}$/)
  expect(Number.isInteger(row.promptLength)).toBe(true)
  expect(row.promptLength).toBeGreaterThan(0)

  for (const key of T1_KEYS) {
    expect(Object.hasOwn(row, key), `missing T1 key ${key}`).toBe(true)
  }
  expect(row.usage).toEqual({
    input_tokens: 100,
    cache_creation_input_tokens: 40,
    cache_read_input_tokens: 200,
    output_tokens: 20,
  })
  expect(row.tools).toEqual({ Workflow: 1 })
  expect(row.numTurns).toBe(2)
  expect(row.durationMs).toBe(3000)
  expect(row.durationApiMs).toBe(1500)
  expect(row.subtype).toBe('success')
  expect(row.terminalReason).toBe('completed')
  expect(row.permissionDenials).toBe(0)
  expect(row.modelTokens).toEqual({
    'claude-x': {
      input_tokens: 100,
      cache_creation_input_tokens: 40,
      cache_read_input_tokens: 200,
      output_tokens: 20,
    },
  })
})

test('WORK_RUN_ID stamps runId on both --workflow and --tasks rows; unset or empty omits the key', () => {
  const wfSet = runWorkflowFarm({ runDirName: '1206-demo', workRunId: 'run-xyz' })
  expect(wfSet.res.status, wfSet.res.stderr).toBe(0)
  expect(wfSet.rows).toHaveLength(1)
  expect(wfSet.rows[0].runId).toBe('run-xyz')

  const tasksSet = runTasksFarm({ workRunId: 'run-xyz' })
  expect(tasksSet.res.status, tasksSet.res.stderr).toBe(0)
  expect(tasksSet.rows).toHaveLength(1)
  expect(tasksSet.rows[0].runId).toBe('run-xyz')

  const wfUnset = runWorkflowFarm({ runDirName: '1206-demo', workRunId: null })
  expect(wfUnset.res.status, wfUnset.res.stderr).toBe(0)
  expect(wfUnset.rows).toHaveLength(1)
  expect(Object.hasOwn(wfUnset.rows[0], 'runId')).toBe(false)

  const wfEmpty = runWorkflowFarm({ runDirName: '1206-demo', workRunId: '' })
  expect(wfEmpty.res.status, wfEmpty.res.stderr).toBe(0)
  expect(wfEmpty.rows).toHaveLength(1)
  expect(Object.hasOwn(wfEmpty.rows[0], 'runId')).toBe(false)

  const tasksUnset = runTasksFarm({ workRunId: null })
  expect(tasksUnset.res.status, tasksUnset.res.stderr).toBe(0)
  expect(tasksUnset.rows).toHaveLength(1)
  expect(Object.hasOwn(tasksUnset.rows[0], 'runId')).toBe(false)

  const tasksEmpty = runTasksFarm({ workRunId: '' })
  expect(tasksEmpty.res.status, tasksEmpty.res.stderr).toBe(0)
  expect(tasksEmpty.rows).toHaveLength(1)
  expect(Object.hasOwn(tasksEmpty.rows[0], 'runId')).toBe(false)
}, 720_000)

test('work-round.sh exports WORK_RUN_ID = basename of the RUN dir to every farm.sh call', () => {
  const repoDir = mkTmp('work-round-repo-')
  mkdirSync(join(repoDir, 'scripts'), { recursive: true })
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'scripts', 'red.sh'), 'echo "1 passed"; exit 0\n')
  writeFileSync(join(repoDir, 'src', 'a.ts'), 'export const a = 1\n')
  const gitInit = spawnSync(
    'bash',
    ['-c', 'git init -q && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -qm init'],
    { cwd: repoDir, encoding: 'utf8', timeout: 60_000 },
  )
  expect(gitInit.status, gitInit.stderr).toBe(0)

  const cap = mkTmp('work-round-runid-')
  const agents = join(cap, 'agents.mjs')
  writeFileSync(
    agents,
    `
import { readFileSync, writeFileSync } from 'node:fs'
import { load } from ${JSON.stringify(WORK_STAGE)}
const [argsPath, out] = process.argv.slice(2)
const args = JSON.parse(readFileSync(argsPath, 'utf8'))
const agent = async (_p, o) => {
  const id = o.label.split(':')[1]
  if (o.label.startsWith('implement:')) return { id, done: true, changedFiles: ['src/a.ts'], evidence: 'e' }
  if (o.label.startsWith('verify:')) return { id, pass: true, evidence: 'e', failures: [] }
  return null
}
const parallel = ts => Promise.all(ts.map(async t => { try { return await t() } catch { return null } }))
const pipeline = async (items, ...st) => { const o = []; for (let i = 0; i < items.length; i++) { let v = items[i]; try { for (const s of st) v = await s(v, items[i], i); o.push(v) } catch { o.push(null) } } return o }
const r = await load()(args, agent, () => {}, parallel, pipeline, () => {})
writeFileSync(out, JSON.stringify(r))
`,
  )

  const stubFarm = join(cap, 'farm.sh')
  writeFileSync(
    stubFarm,
    `#!/usr/bin/env bash
set -eu
rows=""; a=""; out=""
while [ $# -gt 0 ]; do case $1 in
  --args) a=$2; shift 2;;
  --out) out=$2; shift 2;;
  --tasks) rows=$2; shift 2;;
  --provider|--workflow|--cwd|--budget) shift 2;;
  *) shift;;
esac; done
mode=$([ -n "$rows" ] && echo tasks || echo workflow)
echo "$mode=\${WORK_RUN_ID-unset}" >> "$CAPTURE/run-ids"
if [ -n "$rows" ]; then
  printf '%s' '{"routes":[],"findings":[],"carried":[],"dispositions":[]}' > "$(jq -r '.[0].expect[0]' "$rows")"
  exit 0
fi
bun "$CAPTURE/agents.mjs" "$a" "$out"
`,
  )
  chmodSync(stubFarm, 0o755)

  const runDir = join(cap, '1206-demo-run')
  mkdirSync(runDir, { recursive: true })
  const argsPath = join(runDir, 'args.json')
  const resultPath = join(runDir, 'result.json')
  const args = {
    ...baseArgs,
    projectDir: repoDir,
    tasks: [task({ writablePaths: ['src/'], redCommand: 'bash scripts/red.sh', acceptanceCmd: 'true' })],
    redBefore: { T1: { exitCode: 1, output: '1 failed' } },
    mechanicalChecks: [{ name: 'tests', cmd: 'true' }],
    lens: { prompt: 'check diff', refs: ['docs/x.md'], model: 'gpt-6.1-sol', agentType: 'code-reviewer' },
    routing: { source: 'flag', provider: 'claude', lens: { provider: 'codex', model: 'gpt-6.1-sol', kind: 'review' } },
  }
  writeFileSync(argsPath, JSON.stringify(args))

  const env: Record<string, string | undefined> = {
    ...process.env,
    WORK_FARM: stubFarm,
    CAPTURE: cap,
    TMPDIR: cap,
    FARM_OUTCOMES: join(cap, 'farm-outcomes.jsonl'),
  }
  delete env.WORK_RUN_ID

  const r = spawnSync('bash', [WORK_ROUND, argsPath, resultPath, repoDir, 'claude'], {
    encoding: 'utf8',
    timeout: 120_000,
    env: env as NodeJS.ProcessEnv,
  })
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)

  const seen = readFileSync(join(cap, 'run-ids'), 'utf8').trim().split('\n')
  expect(seen).toEqual(['workflow=1206-demo-run', 'tasks=1206-demo-run'])
}, 180_000)

test('scripts/test.sh unsets WORK_RUN_ID before running the suite', () => {
  const dir = mkTmp('test-sh-work-run-id-')
  const probe = join(dir, 'probe.test.ts')
  writeFileSync(
    probe,
    `import { expect, test } from 'bun:test'
test('WORK_RUN_ID is unset', () => {
  expect(process.env.WORK_RUN_ID).toBeUndefined()
})
`,
  )
  const env: Record<string, string | undefined> = { ...process.env, WORK_RUN_ID: 'leak' }
  delete env.KEEP_TMP

  const r = spawnSync('bash', [TEST_SH, probe], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    env: env as NodeJS.ProcessEnv,
  })
  const out = `${r.stdout}\n${r.stderr}`
  expect(out).not.toContain('LEAK GUARD FAILED')
  expect(out).toContain('leak guard ok')
  expect(out).toMatch(/\b1 pass\b/)
  expect(r.status, out).toBe(0)
})
