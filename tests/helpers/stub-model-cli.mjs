#!/usr/bin/env bun
// A stub for the provider wrappers farm.sh launches (claude-code, codex-code, gemini-code): the same
// argv (`-p --output-format stream-json --verbose [--agent X] [--model M] [--json-schema S]`), the
// prompt on stdin, and the stream-json a real CLI writes — assistant messages carrying tool_use
// blocks and usage, then a `result` event (`structured_output` when a schema was passed).
//
// It answers the two prompts a work round sends:
//   AGENTS  "Call the Workflow tool with scriptPath <wrapper>" — runs farm.sh's generated wrapper
//           through work-stage.mjs's loader, with agent() answered here: implement:<id> writes the
//           edits in STUB_EDITS ({relpath: content}, relative to the cwd) and STUB_APPEND ({relpath:
//           line}, appended per call) and reports them; every
//           other label takes workflow-harness.mjs's default reply. Emulates the harness by writing
//           {summary, result} to tasks/<id>.output under $TMPDIR/claude-<uid>/... and emitting the
//           Workflow tool_result + system task_notification so farm.sh extracts .result itself.
//   LENS    anything else with --json-schema: STUB_LENS (JSON) or a lens that found nothing.
//
// STUB_FAULT injects one canary failure class: tool-error (a hook error line in the reply),
// zero-usage (tool calls at 0 tokens), kill-farm (SIGKILL the farm.sh that launched the lens row,
// so its START never gets a DONE). No network, no model.
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { load } from '../../skills/work/scripts/work-stage.mjs'
import { replies } from '../../skills/work/scripts/workflow-harness.mjs'

const argv = process.argv.slice(2)
const flag = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const prompt = readFileSync(0, 'utf8')
const fault = process.env.STUB_FAULT || ''
const model = flag('--model') || 'stub-model'
let n = 0
const usage = () => fault === 'zero-usage'
  ? { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
  : { input_tokens: 1200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 80 }
const say = obj => process.stdout.write(JSON.stringify(obj) + '\n')
const toolUse = (name, input) => {
  const id = `t${++n}`
  say({ type: 'assistant', message: { id: `m${n}`, model, content: [{ type: 'tool_use', id, name, input }], usage: usage() } })
  return id
}

const wf = prompt.match(/Call the Workflow tool with scriptPath (\S+)/)
if (wf) {
  const wfToolUseId = toolUse('Workflow', { scriptPath: wf[1] })
  const taskId = `wf_stub_${process.pid}_${n}`
  say({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: wfToolUseId, content: `Workflow launched in background. Task ID: ${taskId}` }],
    },
  })
  const edits = JSON.parse(process.env.STUB_EDITS || '{}')
  // STUB_APPEND {relpath: line}: one line appended per implementer call, so a test can need two rounds.
  const appends = JSON.parse(process.env.STUB_APPEND || '{}')
  const fallback = replies()
  const agent = async (_p, opts) => {
    toolUse('Agent', { description: opts.label })
    if (opts.label.startsWith('implement:')) {
      for (const [p, body] of Object.entries(edits)) {
        mkdirSync(dirname(resolve(p)), { recursive: true })
        writeFileSync(resolve(p), body)
      }
      for (const [p, line] of Object.entries(appends)) appendFileSync(resolve(p), `${line}\n`)
      return { id: opts.label.slice('implement:'.length), done: true, changedFiles: [...Object.keys(edits), ...Object.keys(appends)], evidence: 'stub implementer wrote the edit' }
    }
    return fallback(opts.label, _p, opts)
  }
  const parallel = ts => Promise.all(ts.map(async t => { try { return await t() } catch { return null } }))
  const pipeline = async (items, ...stages) => {
    const o = []
    for (let i = 0; i < items.length; i++) {
      let v = items[i]
      try { for (const s of stages) v = await s(v, items[i], i); o.push(v) } catch { o.push(null) }
    }
    return o
  }
  const workflow = (spec, a) => load(spec.scriptPath)(a, agent, () => {}, parallel, pipeline, () => {})
  const src = readFileSync(wf[1], 'utf8').replace('export const meta =', 'const meta =')
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  let envelope
  let failed = false
  try {
    const ret = await new AsyncFunction('workflow', src)(workflow)
    envelope = { summary: 'Workflow completed', result: ret }
  } catch (e) {
    failed = true
    envelope = { summary: 'Workflow failed', error: String(e?.stack || e) }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const outFile = join(process.env.TMPDIR || '/tmp', `claude-${uid}`, 'stub-project', 'stub-session', 'tasks', `${taskId}.output`)
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, JSON.stringify(envelope))
  say({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    tool_use_id: wfToolUseId,
    status: failed ? 'failed' : 'completed',
    output_file: outFile,
    summary: envelope.summary,
  })
} else {
  toolUse('Read', { file_path: join(process.cwd(), 'README') })
  if (fault === 'kill-farm') process.kill(process.ppid, 'SIGKILL')
}

const so = argv.includes('--json-schema')
  ? JSON.parse(process.env.STUB_LENS || '{"routes":[],"findings":[],"carried":[],"dispositions":[]}')
  : null
if (so) toolUse('StructuredOutput', so)
const text = (fault === 'tool-error' ? 'PreToolUse:Bash hook error: stub-injected. ' : '') + (so ? JSON.stringify(so) : 'done')
say({ type: 'result', subtype: 'success', result: text, ...(so ? { structured_output: so } : {}) })
