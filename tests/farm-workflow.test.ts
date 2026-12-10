import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKFLOW, baseArgs, task } from "../skills/work/scripts/workflow-harness.mjs";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120000);

describe("workflow args", () => {
const mkTmp = useTmp()

const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// Observed 2026-10-07/08 (nevada): --args were retyped by the child model into its Workflow call,
// and above ~30 KB they arrived garbled — a 93 KB set as a string, a 32.8 KB one unparseable.
// The args must reach the script without passing through the model at all.

/** Run farm.sh --workflow --args under a stub child that keeps the script it was told to call. */
function dispatch(argsText: string) {
  const root = mkTmp('farm-wfargs-')
  const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
  const tmp = join(root, 'tmp'); mkdirSync(tmp, { recursive: true })
  const out = join(root, 'result.json')
  const wfOut = join(root, 'wf.output')
  writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash
cat > "${root}/stdin"
sp=$(grep -o 'scriptPath [^ ]*' "${root}/stdin" | head -1 | cut -d' ' -f2)
cp -- "$sp" "${root}/called.js"
printf '{"summary":"ok","result":{}}\\n' > "${wfOut}"
printf '{"type":"system","subtype":"task_notification","task_id":"wargs1","status":"completed","output_file":"%s"}\\n' "${wfOut}"
printf '%s\\n' '{"type":"result","result":"ok"}'
`)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const wf = join(root, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
  const args = join(root, 'args.json'); writeFileSync(args, argsText)
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', args,
    '--out', out, '--cwd', root], { encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1',
           FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'), CLAUDE_CODE_SESSION_ID: '' } })
  return { res, root, tmp, wf: realpathSync(wf), stdin: readFileSync(join(root, 'stdin'), 'utf8'),
           called: readFileSync(join(root, 'called.js'), 'utf8') }
}

/** Execute the script the child called, as the Workflow runtime would, capturing its workflow() call. */
async function execute(src: string) {
  const calls: Array<{ ref: any, args: any }> = []
  const workflow = async (ref: any, a: any) => { calls.push({ ref, args: a }); return { ran: ref.scriptPath } }
  const ret = await new AsyncFunction('workflow', 'args', src.replace('export const meta =', 'const meta ='))(workflow, undefined)
  return { calls, ret }
}

function priorResultsArgs(bytes: number) {
  const priorResults: Record<string, unknown> = {}
  for (let i = 0; JSON.stringify(priorResults).length < bytes; i++) {
    priorResults[`T${i}`] = { status: 'verified', evidence: `ev-${(i * 2654435761 >>> 0).toString(36)}`, files: [`src/f${i}.ts`] }
  }
  return { ...baseArgs, tasks: [task({ redCommand: 'bun test x' })], round: { plan: true }, priorResults }
}

test('a 120 KB args file reaches the script byte-identical, and never through the prompt', async () => {
  const text = JSON.stringify(priorResultsArgs(120_000))
  expect(text.length).toBeGreaterThan(120_000)
  const d = dispatch(text)
  expect(d.res.status, d.res.stderr).toBe(0)
  // the model is told to pass nothing, and is never shown the payload
  expect(d.stdin).toContain('and no args')
  expect(d.stdin.length).toBeLessThan(8_000)
  expect(d.stdin).not.toContain('"priorResults"')
  const { calls, ret } = await execute(d.called)
  expect(calls.length).toBe(1)
  expect(calls[0].ref).toEqual({ scriptPath: d.wf })
  expect(JSON.stringify(calls[0].args)).toBe(text)
  expect(ret).toEqual({ ran: d.wf })
  // the generated script is a run temp file, removed with the run
  expect(readdirSync(d.tmp).filter(f => f.endsWith('.workflow.js'))).toEqual([])
})

test('awkward JSON survives the generated script exactly: __proto__, U+2028, quotes, ${, </script>', async () => {
  const text = `{\n  "__proto__": {"polluted": true},\n  "s": "a b c \\" \\\\ \${x} </script> \`tick\` é 🦀",\n  "n": [1.5e300, -0, null, false]\n}\n`
  const d = dispatch(text)
  expect(d.res.status, d.res.stderr).toBe(0)
  const { calls } = await execute(d.called)
  const got = calls[0].args
  expect(Object.hasOwn(got, '__proto__')).toBe(true)
  expect(JSON.stringify(got)).toBe(JSON.stringify(JSON.parse(text)))
  expect(got).toEqual(JSON.parse(text))
})

// Inline args — the Workflow tool's own `args`, as an object or as the JSON string a model sometimes
// produces — must still work: work's workflow.js decodes a string or fails closed.
const planStage = (a: unknown) => {
  const src = readFileSync(WORKFLOW, 'utf8').replace('export const meta =', 'const meta =')
  const no = () => { throw new Error('plan stage dispatched') }
  return new AsyncFunction('args', 'agent', 'phase', 'parallel', 'pipeline', 'log', src)(a, no, () => {}, no, no, () => {})
}

test('work: 120 KB args agree across the args-file wrapper, an inline object and an inline JSON string', async () => {
  const obj = priorResultsArgs(120_000)
  const text = JSON.stringify(obj)
  const d = dispatch(text)
  expect(d.res.status, d.res.stderr).toBe(0)
  const { calls } = await execute(d.called)
  const fromObj = await planStage(obj)
  expect(fromObj.stage).toBe('plan')
  expect(await planStage(calls[0].args)).toEqual(fromObj)
  expect(await planStage(text)).toEqual(fromObj)
})
});

describe("workflow mode", () => {
// Tests in this file drive work-dispatch.sh as a real bash subprocess. Bun's 5s per-test default
// is a budget for that subprocess plus whatever else the machine is doing, so under parallel load
// these go red at exactly [5000.xx ms] — contention reported as a defect in the code under test.
// 60s does not hide a hang (a hang never returns and is caught by any finite ceiling); it stops
// standing in for a latency budget this suite never had. Set per file because bun 1.4.0 ignores
// `[test] timeout` in bunfig.toml and applies a preload's setDefaultTimeout to the first file only.

const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

type StubOpts = {
  /** Shell body for the stub claude-code; receives $TMPDIR, $WF_OUT_FILE, $OUT in env. */
  stubBody?: string
  /** Raw content to write to the fake workflow .output file (omit to skip creating the file). */
  outputContent?: string
  /** Custom relative path under tmp for the .output file (defaults to fake-tasks/wtest1.output). */
  outputRelPath?: string
}

// --workflow is the ONLY mode work-dispatch.sh and work-redispatch.sh use. Every other test
// in this repo drives --tasks, so the production path shipped unverified.
function workflowRun(opts: StubOpts = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'wfmode-'))
  const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
  const out = join(tmp, 'result.json')
  const rel = opts.outputRelPath ?? join('fake-tasks', 'wtest1.output')
  const wfOutFile = join(tmp, rel)
  const defaultBody = `
mkdir -p "$(dirname "${wfOutFile}")"
cat <<'__WFOUT__' > "${wfOutFile}"
${opts.outputContent ?? JSON.stringify({ summary: 'done', agentCount: 1, logs: [], result: { ok: true } })}
__WFOUT__
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>wtest1</task-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "${wfOutFile}"
printf '{"type":"result","result":"done"}\\n'
`
  writeFileSync(join(bin, 'claude-code'),
    `#!/usr/bin/env bash\ncat > "${tmp}/stdin"\n${opts.stubBody ?? defaultBody}\n`)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const wf = join(tmp, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--out', out, '--cwd', tmp], { timeout: 120_000,
    // CLAUDE_CODE_SESSION_ID is pinned empty, not inherited: the event dir is keyed by it, and
    // `bun test` itself runs inside a session, so an ambient value moves the dir under the runner.
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1', CLAUDE_CODE_SESSION_ID: '',
           WF_OUT_FILE: wfOutFile, FARM_TEST_OUT: out },
  })
  const dir = join(tmp, 'farm-events')
  const lines = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n')).filter(Boolean)
  const stdin = readFileSync(join(tmp, 'stdin'), 'utf8')
  const outText = existsSync(out) ? readFileSync(out, 'utf8') : null
  rmSync(tmp, { recursive: true, force: true })
  return { res, lines, out, outText, stdin }
}

test('a --workflow dispatch emits a START line carrying out=<the --out path>', () => {
  const { lines, out } = workflowRun()
  const starts = lines.filter((l) => l.includes(' START '))
  expect(starts.length).toBeGreaterThan(0)
  expect(starts.some((l) => l.includes(`out=${out}`))).toBe(true)
})

test('a --workflow dispatch emits a DONE line', () => {
  const { lines } = workflowRun()
  expect(lines.some((l) => l.includes(' DONE '))).toBe(true)
})

test('the --workflow wrapper prompt uses a bounded foreground until-loop, forbids bg jobs / pkill, and never asks the child to write --out', () => {
  const { stdin, out } = workflowRun()
  expect(stdin).not.toContain('TaskList')
  expect(stdin).not.toContain('TaskGet')
  expect(stdin).not.toContain('TaskOutput')
  expect(stdin).not.toContain('sleep 120')
  expect(stdin).toContain('until ')
  expect(stdin).toContain('do sleep 20; done')
  expect(stdin).toContain('590000')
  expect(stdin).toContain('tasks/<ID>.output')
  expect(stdin).toContain('${TMPDIR:-/tmp}')
  expect(stdin).toContain('$(id -u)')
  expect(stdin).toContain('$SECONDS')
  expect(stdin).toContain('Start no background jobs')
  expect(stdin).toContain('pkill/pgrep')
  // Model is removed from the return path: prompt never asks child to write $OUT.
  expect(stdin).not.toContain(out)
  expect(stdin).not.toContain('Write tool')
  expect(stdin).not.toContain('Write your deliverable')
})

test('farm.sh extracts .result from task_notification <output-file> into --out without the child writing --out', () => {
  const expected = { stage: 'agents', items: [1, 2, 3], nested: { overallPass: true } }
  const { res, outText } = workflowRun({
    outputContent: JSON.stringify({ summary: 'Workflow done', agentCount: 4, logs: ['a'], result: expected }),
  })
  expect(res.status, res.stderr).toBe(0)
  expect(outText).not.toBeNull()
  expect(JSON.parse(outText!)).toEqual(expected)
})

test('farm.sh extracts .result from system/task_notification output_file event', () => {
  const expected = { stage: 'plan', ok: true }
  const { res, outText } = workflowRun({
    stubBody: `
mkdir -p "$(dirname "$WF_OUT_FILE")"
printf '%s\\n' '${JSON.stringify({ summary: 'ok', result: expected })}' > "$WF_OUT_FILE"
printf '{"type":"system","subtype":"task_notification","task_id":"wsys1","status":"completed","output_file":"%s"}\\n' "$WF_OUT_FILE"
printf '{"type":"result","result":"done"}\\n'
`,
  })
  expect(res.status, res.stderr).toBe(0)
  expect(JSON.parse(outText!)).toEqual(expected)
})

test('farm.sh falls back to Task ID from Workflow tool_result when no task_notification is emitted', () => {
  const uid = process.getuid ? process.getuid() : 1000
  const expected = { stage: 'agents', via: 'task-id-fallback' }
  const { res, outText } = workflowRun({
    outputRelPath: join(`claude-${uid}`, '-proj-dir', 'sess-123', 'tasks', 'wfallback1.output'),
    stubBody: `
mkdir -p "$(dirname "$WF_OUT_FILE")"
printf '%s\\n' '${JSON.stringify({ summary: 'ok', result: expected })}' > "$WF_OUT_FILE"
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_wf1","name":"Workflow","input":{"scriptPath":"/x.js"}}]}}'
printf '%s\\n' '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_wf1","content":"Workflow launched in background. Task ID: wfallback1\\nSummary: test"}]}}'
printf '{"type":"result","result":"done"}\\n'
`,
  })
  expect(res.status, res.stderr).toBe(0)
  expect(JSON.parse(outText!)).toEqual(expected)
})

test('farm.sh prefers the Workflow task_notification over unrelated background task notifications', () => {
  const expected = { winner: 'workflow' }
  const { res, outText } = workflowRun({
    stubBody: `
mkdir -p "$(dirname "$WF_OUT_FILE")"
printf '%s\\n' '${JSON.stringify({ summary: 'wf', result: expected })}' > "$WF_OUT_FILE"
OTHER_OUT="$(dirname "$WF_OUT_FILE")/bother1.output"
printf '%s\\n' '{"summary":"bash","result":{"winner":"bash"}}' > "$OTHER_OUT"
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_wf9","name":"Workflow","input":{"scriptPath":"/x.js"}}]}}'
printf '%s\\n' '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_wf9","content":"Workflow launched in background. Task ID: wreal99\\nSummary: test"}]}}'
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>wreal99</task-id>\\\\n<tool-use-id>toolu_wf9</tool-use-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "$WF_OUT_FILE"
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>bother1</task-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "$OTHER_OUT"
printf '{"type":"result","result":"done"}\\n'
`,
  })
  expect(res.status, res.stderr).toBe(0)
  expect(JSON.parse(outText!)).toEqual(expected)
})

test('missing workflow output file marks the row failed with "workflow output not found"', () => {
  const { res, outText } = workflowRun({
    stubBody: `printf '{"type":"result","result":"done"}\\n'`,
  })
  expect(res.status).toBe(1)
  expect(outText).toBeNull()
  expect(res.stderr).toContain('workflow output not found')
  const row = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')))
  expect(row.ok).toBe(false)
  expect(row.failure).toContain('workflow output not found')
})

test('task_notification pointing to a nonexistent file marks the row failed with "workflow output not found"', () => {
  const { res, outText } = workflowRun({
    stubBody: `
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>wmissing</task-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "$WF_OUT_FILE"
printf '{"type":"result","result":"done"}\\n'
`,
  })
  expect(res.status).toBe(1)
  expect(outText).toBeNull()
  expect(res.stderr).toContain('workflow output not found')
})

test('envelope with an error field writes {"error": "..."} to --out', () => {
  const { res, outText } = workflowRun({
    outputContent: JSON.stringify({ summary: 'failed', error: 'ReferenceError: boom is not defined' }),
  })
  expect(res.status, res.stderr).toBe(0)
  expect(JSON.parse(outText!)).toEqual({ error: 'ReferenceError: boom is not defined' })
})

test('envelope with no .result key writes {"error": "..."} to --out', () => {
  const { res, outText } = workflowRun({
    outputContent: JSON.stringify({ summary: 'Workflow aborted before return', agentCount: 1 }),
  })
  expect(res.status, res.stderr).toBe(0)
  const parsed = JSON.parse(outText!)
  expect(typeof parsed.error).toBe('string')
  expect(parsed.error).toContain('Workflow aborted before return')
})

test('non-JSON output file writes {"error": "..."} containing the first 500 chars', () => {
  const body = 'E'.repeat(650)
  const { res, outText } = workflowRun({ outputContent: body })
  expect(res.status, res.stderr).toBe(0)
  const parsed = JSON.parse(outText!)
  expect(typeof parsed.error).toBe('string')
  expect(parsed.error).toContain('E'.repeat(500))
  expect(parsed.error).not.toContain('E'.repeat(501))
})

test('non-object .result still fails the existing JSON-object check on --out', () => {
  const { res } = workflowRun({
    outputContent: JSON.stringify({ summary: 'ok', result: ['not', 'an', 'object'] }),
  })
  expect(res.status).toBe(1)
  expect(res.stderr).toContain('not a JSON object')
})

function sha256File(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

test('farm.sh --workflow records resultProvenance in sibling args.json on successful .result extraction', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wfprov-'))
  try {
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    const out = join(tmp, 'result.json')
    const argsPath = join(tmp, 'args.json')
    writeFileSync(argsPath, JSON.stringify({ projectDir: tmp, mechanicalChecks: [] }, null, 2))
    const wfOutFile = join(tmp, 'fake-tasks', 'wprov1.output')
    const expected = { overallPass: true, verdict: 'PASS' }
    const envJson = JSON.stringify({ summary: 'done', agentCount: 1, logs: [], result: expected })
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash
cat > /dev/null
mkdir -p "$(dirname "${wfOutFile}")"
cat <<'__WFOUT__' > "${wfOutFile}"
${envJson}
__WFOUT__
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>wprov1</task-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "${wfOutFile}"
printf '{"type":"result","result":"done"}\\n'
`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const wf = join(tmp, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', argsPath, '--out', out, '--cwd', tmp], {
      timeout: 120_000, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1', CLAUDE_CODE_SESSION_ID: '' },
    })
    expect(res.status, res.stderr).toBe(0)
    const args = JSON.parse(readFileSync(argsPath, 'utf8'))
    const prov = args.resultProvenance
    expect(prov).toBeDefined()
    expect(prov.kind).toBe('farm-extract')
    expect(prov.outFile).toBe(realpathSync(out))
    expect(prov.outSha256).toBe(sha256File(out))
    expect(prov.sourceOutputFile).toBe(realpathSync(wfOutFile))
    expect(prov.sourceSha256).toBe(sha256File(wfOutFile))
    expect(prov.taskId).toBe('wprov1')
    expect(typeof prov.extractedAt).toBe('string')
    expect(prov.extractedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('farm.sh --workflow does not record resultProvenance when the envelope carried an error', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wfprov-err-'))
  try {
    const bin = join(tmp, 'bin'); mkdirSync(bin, { recursive: true })
    const out = join(tmp, 'result.json')
    const argsPath = join(tmp, 'args.json')
    writeFileSync(argsPath, JSON.stringify({ projectDir: tmp, mechanicalChecks: [] }, null, 2))
    const wfOutFile = join(tmp, 'fake-tasks', 'werr1.output')
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash
cat > /dev/null
mkdir -p "$(dirname "${wfOutFile}")"
printf '%s\\n' '{"summary":"failed","error":"boom"}' > "${wfOutFile}"
printf '{"type":"user","message":{"role":"user","content":"<task-notification>\\\\n<task-id>werr1</task-id>\\\\n<output-file>%s</output-file>\\\\n<status>completed</status>\\\\n</task-notification>"}}\\n' "${wfOutFile}"
printf '{"type":"result","result":"done"}\\n'
`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const wf = join(tmp, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', argsPath, '--out', out, '--cwd', tmp], {
      timeout: 120_000, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1', CLAUDE_CODE_SESSION_ID: '' },
    })
    expect(res.status, res.stderr).toBe(0)
    const args = JSON.parse(readFileSync(argsPath, 'utf8'))
    expect(args.resultProvenance).toBeUndefined()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
});

describe("workflow row", () => {
/**
 * Contract tests for T2:
 *  - farm.sh --workflow appends one `type:"row"` outcomes line (kind:"workflow", label from --out's
 *    dir, route, rowId, promptSha256, promptLength, and T1 telemetry keys) without changing --out or exit.
 *  - WORK_RUN_ID stamps `runId` on both --workflow and --tasks rows when non-empty; absent when unset/empty.
 *  - work-round.sh exports WORK_RUN_ID = basename(RUN) to every farm.sh call it makes.
 *  - scripts/test.sh strips WORK_RUN_ID so fixture rows inside a work run are never stamped.
 */

const mkTmp = useTmp()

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
});
