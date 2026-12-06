/**
 * Contract tests for T1: watchdog.py extracts tool-call mix and final result-event
 * telemetry from a child's stream-json, and farm.sh carries them plus per-class usage
 * onto each appended `type:"row"` record in FARM_OUTCOMES (with no cost fields anywhere).
 */
import { test, expect, setDefaultTimeout } from 'bun:test'
import { writeFileSync, readFileSync, mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
setDefaultTimeout(60_000)

const ROOT = join(import.meta.dir, '..')
const WATCHDOG = join(ROOT, 'skills', 'farm-out', 'scripts', 'watchdog.py')
const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')

const CLAUDE_CODE_STUB = [
  '#!/usr/bin/env bash',
  'cat > /dev/null',
  'sleep 0.3',
  'cat "$STUB_STREAM"',
  '',
].join('\n')

interface Usage {
  input_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  output_tokens: number
}

const assistantMsg = (id: string, content: unknown[], usage: Usage) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      id,
      model: 'claude-x',
      content,
      usage,
    },
  })

// Two distinct assistant messages. m1 is emitted twice (stream-json repeats one message per
// content block): tu_1 (Bash) appears on both m1 lines and must be de-duplicated by block id;
// tu_2 (Read) appears on the second m1 line; tu_3 (Bash) appears on m2.
// Expected tools: { Bash: 2, Read: 1 }.
//
// Usage deduplicated by message id (last copy of m1 wins):
// m1 final: input=100, cache_creation=200, cache_read=300, output=40 -> W = 100 + 250 + 30 + 200 = 580
// m2:       input=50,  cache_creation=80,  cache_read=500, output=20 -> W = 50 + 100 + 50 + 100 = 300
// Sums:     input=150, cache_creation=280, cache_read=800, output=60; total W = 880, turns = 2.
const ASSISTANT_LINES = [
  assistantMsg(
    'm1',
    [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }],
    { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 10 },
  ),
  assistantMsg(
    'm1',
    [
      { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 'tu_2', name: 'Read', input: { file_path: 'a.txt' } },
    ],
    { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 40 },
  ),
  assistantMsg(
    'm2',
    [
      { type: 'tool_use', id: 'tu_3', name: 'Bash', input: { command: 'pwd' } },
      { type: 'text', text: 'ok' },
    ],
    { input_tokens: 50, cache_creation_input_tokens: 80, cache_read_input_tokens: 500, output_tokens: 20 },
  ),
]

const FULL_RESULT_LINE = JSON.stringify({
  type: 'result',
  subtype: 'success',
  num_turns: 3,
  duration_ms: 12400,
  duration_api_ms: 9300,
  terminal_reason: 'completed',
  permission_denials: [
    { tool_name: 'Write', tool_use_id: 'tu_d1' },
    { tool_name: 'Edit', tool_use_id: 'tu_d2' },
  ],
  total_cost_usd: 0.42,
  modelUsage: {
    'claude-x': {
      inputTokens: 150,
      outputTokens: 60,
      cacheReadInputTokens: 800,
      cacheCreationInputTokens: 280,
      costUSD: 0.42,
    },
  },
  result: 'done',
})

const EXPECTED_USAGE: Usage = {
  input_tokens: 150,
  cache_creation_input_tokens: 280,
  cache_read_input_tokens: 800,
  output_tokens: 60,
}
const EXPECTED_TOKENS_W = 880
const EXPECTED_TOOLS = { Bash: 2, Read: 1 }
const EXPECTED_RESULT = {
  numTurns: 3,
  durationMs: 12400,
  durationApiMs: 9300,
  subtype: 'success',
  terminalReason: 'completed',
  permissionDenials: 2,
  modelTokens: {
    'claude-x': {
      input_tokens: 150,
      cache_creation_input_tokens: 280,
      cache_read_input_tokens: 800,
      output_tokens: 60,
    },
  },
}

const FLATTENED_RESULT_KEYS = [
  'numTurns',
  'durationMs',
  'durationApiMs',
  'subtype',
  'terminalReason',
  'permissionDenials',
  'modelTokens',
] as const

async function runWatchdog(lines: string[]) {
  const log = join(mkTmp('farm-wd-tel-'), 'stream.log')
  writeFileSync(log, lines.join('\n') + (lines.length ? '\n' : ''))

  const child = Bun.spawn(['sleep', '0.3'])
  const wd = Bun.spawn(['python3', WATCHDOG, String(child.pid), log, '0', '0'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(wd.stdout).text(),
    new Response(wd.stderr).text(),
    wd.exited,
  ])
  expect(err).toBe('')
  expect(code).toBe(0)
  return { out, parsed: JSON.parse(out) }
}

function hasCostKey(val: unknown): boolean {
  if (typeof val !== 'object' || val === null) return false
  if (Array.isArray(val)) return val.some(hasCostKey)
  for (const [k, v] of Object.entries(val)) {
    if (/cost/i.test(k) || hasCostKey(v)) return true
  }
  return false
}

function runFarmTask(streamLines: string[]) {
  const root = mkTmp('farm-row-tel-')
  const bin = join(root, 'bin')
  const cwd = join(root, 'cwd')
  mkdirSync(bin, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const streamFile = join(root, 'stub-stream.jsonl')
  writeFileSync(streamFile, streamLines.join('\n') + '\n')

  const stub = join(bin, 'claude-code')
  writeFileSync(stub, CLAUDE_CODE_STUB)
  chmodSync(stub, 0o755)

  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't1', kind: 'review', workflow: 'none', prompt: 'hello' }]))

  const outcomes = join(root, 'farm-outcomes.jsonl')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: root,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: outcomes,
    CLAUDE_CODE_SESSION_ID: '',
    STUB_STREAM: streamFile,
  }

  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
    encoding: 'utf8',
    env,
    timeout: 120_000,
  })
  const lines = readFileSync(outcomes, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  const rows = lines.filter((l) => l.type === 'row')
  return { res, rows }
}

test('watchdog.py deduplicates tool_use by block id, extracts result fields, and emits no cost keys', async () => {
  const { out, parsed } = await runWatchdog([...ASSISTANT_LINES, FULL_RESULT_LINE])

  expect(parsed.tokensW).toBe(EXPECTED_TOKENS_W)
  expect(parsed.turns).toBe(2)
  expect(parsed.budgetExceeded).toBe(false)
  expect(parsed.capped).toBeNull()
  expect(parsed.usage).toEqual(EXPECTED_USAGE)
  expect(parsed.tools).toEqual(EXPECTED_TOOLS)
  expect(parsed.result).toEqual(EXPECTED_RESULT)
  expect(out).not.toMatch(/cost/i)
})

test('watchdog.py returns result: null and tools: {} when no result or tool_use events appear', async () => {
  const plainMsg = assistantMsg(
    'm1',
    [{ type: 'text', text: 'working' }],
    { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 },
  )
  const { parsed } = await runWatchdog([plainMsg])

  expect(parsed.tokensW).toBe(35) // 10 + 5 * 5
  expect(parsed.turns).toBe(1)
  expect(parsed.tools).toEqual({})
  expect(parsed.result).toBeNull()
})

test('watchdog.py maps missing result scalars, permission_denials, and modelUsage to null', async () => {
  const minimalResult = JSON.stringify({ type: 'result', subtype: 'error_max_turns' })
  const { parsed } = await runWatchdog([minimalResult])

  expect(parsed.tools).toEqual({})
  expect(parsed.result).toEqual({
    numTurns: null,
    durationMs: null,
    durationApiMs: null,
    subtype: 'error_max_turns',
    terminalReason: null,
    permissionDenials: null,
    modelTokens: null,
  })
})

test('watchdog.py uses the LAST result event when more than one appears', async () => {
  const firstResult = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    num_turns: 1,
    duration_ms: 1000,
    duration_api_ms: 800,
    terminal_reason: 'error',
    permission_denials: [{ tool_name: 'Bash' }],
    total_cost_usd: 0.1,
    modelUsage: {
      'claude-old': {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 4,
        costUSD: 0.1,
      },
    },
  })
  const secondResult = JSON.stringify({
    type: 'result',
    subtype: 'success',
    num_turns: 4,
    duration_ms: 5000,
    duration_api_ms: 3500,
    terminal_reason: 'completed',
    permission_denials: [],
    total_cost_usd: 0.25,
    modelUsage: {
      'claude-new': {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 40,
        costUSD: 0.25,
      },
    },
  })
  const { out, parsed } = await runWatchdog([firstResult, secondResult])

  expect(parsed.result).toEqual({
    numTurns: 4,
    durationMs: 5000,
    durationApiMs: 3500,
    subtype: 'success',
    terminalReason: 'completed',
    permissionDenials: 0,
    modelTokens: {
      'claude-new': {
        input_tokens: 10,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 30,
        output_tokens: 20,
      },
    },
  })
  expect(out).not.toMatch(/cost/i)
})

test('farm.sh --tasks writes usage, tools, and flattened result telemetry on the outcomes row with no cost field', () => {
  const { res, rows } = runFarmTask([...ASSISTANT_LINES, FULL_RESULT_LINE])
  expect(res.status, res.stderr).toBe(0)
  expect(rows).toHaveLength(1)

  const row = rows[0]
  // Existing fields unchanged
  expect(typeof row.rowId).toBe('string')
  expect(row.rowId.length).toBeGreaterThan(0)
  expect(row.label).toBe('t1')
  expect(row.kind).toBe('review')
  expect(row.route).toEqual({ source: 'flag', provider: 'claude', model: null, candidate: null })
  expect(row.turns).toBe(2)
  expect(row.tokensW).toBe(EXPECTED_TOKENS_W)
  expect(row.capped).toBeNull()
  expect(row.exit).toBe(0)
  expect(row.ok).toBe(true)

  // New T1 fields
  expect(row.usage).toEqual(EXPECTED_USAGE)
  expect(row.tools).toEqual(EXPECTED_TOOLS)
  expect(row.numTurns).toBe(EXPECTED_RESULT.numTurns)
  expect(row.durationMs).toBe(EXPECTED_RESULT.durationMs)
  expect(row.durationApiMs).toBe(EXPECTED_RESULT.durationApiMs)
  expect(row.subtype).toBe(EXPECTED_RESULT.subtype)
  expect(row.terminalReason).toBe(EXPECTED_RESULT.terminalReason)
  expect(row.permissionDenials).toBe(EXPECTED_RESULT.permissionDenials)
  expect(row.modelTokens).toEqual(EXPECTED_RESULT.modelTokens)

  // No cost key anywhere in the outcomes row
  expect(hasCostKey(row)).toBe(false)
  const { cwd: _cwd, rowId: _rowId, ...rest } = row
  expect(JSON.stringify(rest)).not.toMatch(/cost/i)
}, 120_000)

test('farm.sh --tasks writes all flattened result fields as explicit nulls when the stream has no result event', () => {
  const { res, rows } = runFarmTask(ASSISTANT_LINES)
  expect(res.status, res.stderr).toBe(0)
  expect(rows).toHaveLength(1)

  const row = rows[0]
  expect(row.usage).toEqual(EXPECTED_USAGE)
  expect(row.tools).toEqual(EXPECTED_TOOLS)
  for (const key of FLATTENED_RESULT_KEYS) {
    expect(Object.hasOwn(row, key), `missing key ${key}`).toBe(true)
    expect(row[key], `expected ${key} to be null`).toBeNull()
  }
}, 120_000)
