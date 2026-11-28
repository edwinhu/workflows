import { test, expect, setDefaultTimeout } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync, readdirSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Tests in this file drive work-dispatch.sh as a real bash subprocess. Bun's 5s per-test default
// is a budget for that subprocess plus whatever else the machine is doing, so under parallel load
// these go red at exactly [5000.xx ms] — contention reported as a defect in the code under test.
// 60s does not hide a hang (a hang never returns and is caught by any finite ceiling); it stops
// standing in for a latency budget this suite never had. Set per file because bun 1.4.0 ignores
// `[test] timeout` in bunfig.toml and applies a preload's setDefaultTimeout to the first file only.
setDefaultTimeout(120_000)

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

