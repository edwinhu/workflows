import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isolatedEnv } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120000);

describe("row telemetry", () => {
  /**
   * Contract tests for T1: watchdog.py extracts tool-call mix and final result-event
   * telemetry from a child's stream-json, and farm.sh carries them plus per-class usage
   * onto each appended `type:"row"` record in FARM_OUTCOMES (with no cost fields anywhere).
   */

  const mkTmp = useTmp()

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
});

describe("session spend", () => {
  const mkTmp = useTmp()

  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const SID = 'spend-sid'

  /** Run farm.sh --workflow under a stub child in a session whose event dir holds `seed` files. */
  function run(seed: Record<string, string>, env: Record<string, string> = {}, child = '') {
    const root = mkTmp('farm-spend-')
    const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
    const tmp = join(root, 'tmp'); const ev = join(tmp, 'farm-events', SID); mkdirSync(ev, { recursive: true })
    for (const [n, t] of Object.entries(seed)) writeFileSync(join(ev, n), t)
    const out = join(root, 'result.json')
    const wfOut = join(root, 'wf.output')
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\ncat >/dev/null\n${child}\nprintf '{"summary":"ok","result":{}}\\n' > "${wfOut}"\nprintf '{"type":"system","subtype":"task_notification","task_id":"wspend1","status":"completed","output_file":"%s"}\\n' "${wfOut}"\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const wf = join(root, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
    const args = join(root, 'args.json'); writeFileSync(args, '{}')
    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', args,
      '--out', out, '--cwd', root], { encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1',
             FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'), CLAUDE_CODE_SESSION_ID: SID, ...env } })
    return { res, ev }
  }

  test('one malformed line costs only itself: the valid lines still sum', () => {
    const { res } = run({
      '111.ndjson': 'farm: {"type":"result","tokensW":4000000.5,"budgetExceeded":true}\n{"type":"result","tokensW":1000}\nbroken "tokensW": {\n',
      '222.ndjson': '{"type":"result","tokensW":2000.5,"budgetExceeded":true}\n',
    }, { FARM_RUN_BUDGET: '1' })
    expect(res.stderr).toContain('Session spend so far: 4003001 tokensW (informational; not enforced)')
    expect(res.stderr).not.toMatch(/Session spend[^\n]*cap/)
    expect(res.stderr).toMatch(/Run estimate: \d+ tokensW for \d+ task\(s\) \(cap 1 per run\)/)
    expect(res.stderr).toMatch(/1 unparseable/)
  })

  test('an event set that yields nothing is warned about, not silently zero', () => {
    const { res } = run({ '333.ndjson': 'bad "tokensW": 1\nnot json "tokensW":\n' },
      { FARM_RUN_BUDGET: '1' })
    expect(res.stderr).toMatch(/2 unparseable/)
    expect(res.stderr).toContain('Session spend so far: 0 tokensW')
  })

  test('a clean event dir prints no warning', () => {
    const { res } = run({ '444.ndjson': '{"type":"result","tokensW":10}\n' }, { FARM_RUN_BUDGET: '1' })
    expect(res.stderr).toContain('Session spend so far: 10 tokensW')
    expect(res.stderr).not.toMatch(/unparseable/)
  })

  test('a session already past the old 20M cap still launches a small run', () => {
    const { res } = run({ '777.ndjson': 'farm: DONE a ok toolCalls=3 W=25000000\n' })
    expect(res.stderr).toContain('Session spend so far: 25000000 tokensW')
    expect(res.status).toBe(0)
  })

  test('the budget-exceeded path writes a result line jq parses', () => {
    // The child emits one assistant message heavy enough to blow the row budget.
    const child = `printf '%s\\n' '{"type":"assistant","message":{"id":"m1","usage":{"output_tokens":900000}}}'; sleep 3`
    const { res, ev } = run({}, { FARM_TASK_BUDGET: '1000', BUDGET: '1000', FARM_RUN_BUDGET: '1000000000' }, child)
    const files = readdirSync(ev).filter(f => /^\d+\.ndjson$/.test(f))
    expect(files.length).toBe(1)
    const lines = readFileSync(join(ev, files[0]), 'utf8').split('\n').filter(l => l.includes('"tokensW"'))
    expect(lines.length).toBe(1)
    const j = JSON.parse(lines[0])
    expect(j.budgetExceeded).toBe(true)
    expect(j.tokensW).toBeGreaterThan(1000)
    void res
  })

  test('DONE W= lines are spend: ok, fail and budget rows all sum', () => {
    const { res } = run({
      '555.ndjson': 'farm: START a cwd=/x\nfarm: DONE a ok toolCalls=3 W=1000.5\nfarm: DONE b fail rc=1 missing=0 orphaned=0 toolCalls=2 W=200\nfarm: DONE c ok toolCalls=0\n',
    }, { FARM_RUN_BUDGET: '1' })
    expect(res.stderr).toContain('Session spend so far: 1200 tokensW')
  })

  test('a budget row with both a DONE W= and a tokensW record counts once', () => {
    const { res } = run({
      '666.ndjson': 'farm: DONE s fail budget W=4014988.1/4000000 toolCalls=206\nfarm: {"type":"result","tokensW":4014988.1,"budgetExceeded":true}\nfarm: DONE t ok toolCalls=1 W=10\n',
    }, { FARM_RUN_BUDGET: '1' })
    expect(res.stderr).toContain('Session spend so far: 4014998 tokensW')
  })

  test('eviction folds a stale file down to its spend, so pruning never lowers the total', () => {
    const root = mkTmp('farm-spend-evict-')
    const tmp = join(root, 'tmp'); const ev = join(tmp, 'farm-events', SID); mkdirSync(ev, { recursive: true })
    const f = join(ev, '991000.ndjson')   // pid that does not exist
    writeFileSync(f, 'farm: START a cwd=/x\nfarm: DONE a ok toolCalls=3 W=1000\nfarm: DONE b fail budget W=500/400\nfarm: {"type":"result","tokensW":500,"budgetExceeded":true}\n')
    const old = new Date(Date.now() - 3 * 3600 * 1000); utimesSync(f, old, old)
    const first = run0(tmp)
    expect(first).toContain('Session spend so far: 1500 tokensW')
    const kept = readFileSync(f, 'utf8')
    expect(kept).not.toContain('START')
    expect(kept.split('\n').filter(Boolean).length).toBe(1)
    expect(run0(tmp)).toContain('Session spend so far: 1500 tokensW')   // idempotent across a second prune
  }, 240_000)

  function run0(tmp: string): string {
    const root = join(tmp, '..')
    const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true })
    const out = join(root, 'result.json')
    writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\ncat >/dev/null\nprintf '{}\\n' > "${out}"\n`)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const wf = join(root, 'wf.js'); writeFileSync(wf, 'export const meta = { name: "x", description: "x" }\n')
    const args = join(root, 'args.json'); writeFileSync(args, '{}')
    return spawnSync('bash', [FARM, '--provider', 'claude', '--no-cron', '--workflow', wf, '--args', args, '--out', out, '--cwd', root],
      { encoding: 'utf8', timeout: 120_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, FARM_OUT_CHILD: '1',
        FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'), CLAUDE_CODE_SESSION_ID: SID, FARM_RUN_BUDGET: '1000000000' } }).stderr
  }
});

describe("usage classes", () => {
  const mkTmp = useTmp()

  const ROOT = join(import.meta.dir, '..')
  const WATCHDOG = join(ROOT, 'skills', 'farm-out', 'scripts', 'watchdog.py')
  const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')

  const CLAUDE_CODE_STUB = [
    '#!/usr/bin/env bash',
    'cat > /dev/null',
    'sleep 0.5',
    'cat "$STUB_STREAM"',
    '',
  ].join('\n')

  interface Usage {
    input_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
    output_tokens: number
  }

  const msg = (id: string, usage: Usage) =>
    JSON.stringify({
      type: 'assistant',
      message: {
        id,
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
        usage,
      },
    })

  // Two distinct messages; m1 is repeated (stream-json emits once per content block, last copy wins).
  // m1 final: input=100, cache_creation=200, cache_read=300, output=40 -> W = 100 + 250 + 30 + 200 = 580
  // m2:       input=50,  cache_creation=80,  cache_read=500, output=20 -> W = 50 + 100 + 50 + 100 = 300
  // Deduplicated sums: input=150, cache_creation=280, cache_read=800, output=60; total W = 880.
  const STREAM_LINES = [
    msg('m1', { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 10 }),
    msg('m1', { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 40 }),
    msg('m2', { input_tokens: 50, cache_creation_input_tokens: 80, cache_read_input_tokens: 500, output_tokens: 20 }),
  ]

  const EXPECTED_USAGE: Usage = {
    input_tokens: 150,
    cache_creation_input_tokens: 280,
    cache_read_input_tokens: 800,
    output_tokens: 60,
  }
  const EXPECTED_TOKENS_W = 880

  test('watchdog.py reports deduplicated per-class token usage alongside tokensW', async () => {
    const log = join(mkTmp('farm-wd-usage-'), 'stream.log')
    writeFileSync(log, STREAM_LINES.join('\n') + '\n')

    const child = Bun.spawn(['sleep', '0.5'])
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
    const parsed = JSON.parse(out)
    expect(parsed.tokensW).toBe(EXPECTED_TOKENS_W)
    expect(parsed.turns).toBe(2)
    expect(parsed.budgetExceeded).toBe(false)
    expect(parsed.usage).toEqual(EXPECTED_USAGE)
  })

  test('farm.sh row record in tasks mode carries deduplicated per-class usage', () => {
    const root = mkTmp('farm-usage-row-')
    const bin = join(root, 'bin')
    const cwd = join(root, 'cwd')
    mkdirSync(bin, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const streamFile = join(root, 'stub-stream.jsonl')
    writeFileSync(
      streamFile,
      [...STREAM_LINES, JSON.stringify({ type: 'result', result: 'done' })].join('\n') + '\n',
    )

    const stub = join(bin, 'claude-code')
    writeFileSync(stub, CLAUDE_CODE_STUB)
    chmodSync(stub, 0o755)

    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 't1', workflow: 'none', prompt: 'p' }]))

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: root,
      FARM_OUT_CHILD: '1',
      FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
      CLAUDE_CODE_SESSION_ID: '',
      STUB_STREAM: streamFile,
    }

    const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
      encoding: 'utf8',
      env,
      timeout: 120_000,
    })
    expect(res.status, res.stderr).toBe(0)

    const row = JSON.parse(res.stdout)[0]
    expect(row.ok).toBe(true)
    expect(row.tokensW).toBe(EXPECTED_TOKENS_W)
    expect(row.usage).toEqual(EXPECTED_USAGE)
  }, 120_000)
});

describe("outcomes isolation", () => {
  /**
   * Test runs never write farm-outcomes rows to the real file.
   *
   * (a) A bare `bun test` from the repo root (so bunfig.toml and any [test] preload apply) with no
   *     FARM_OUTCOMES in its env sees one pointing under its own TMPDIR, never under HOME.
   * (b) isolatedEnv(tmp, pinned) drops ambient farm/work keys, keeps pinned ones, and points
   *     FARM_OUTCOMES at the test's own tmp dir.
   * (c) e2e-work-path uses the shared isolatedEnv instead of a local copy.
   *
   * Run: bun test ./tests/farm-outcomes-isolation.test.ts
   */

  const mkTmp = useTmp()
  const REPO = dirname(import.meta.dir)

  /** realpath of the longest existing ancestor, with the rest re-joined: the file need not exist. */
  function realish(p: string): string {
    let head = p
    while (!existsSync(head) && dirname(head) !== head) head = dirname(head)
    return join(realpathSync(head), p.slice(head.length))
  }

  const PROBE = [
    "import { test } from 'bun:test'",
    "import { writeFileSync } from 'node:fs'",
    "test('probe', () => { writeFileSync(process.env.PROBE_OUT!, process.env.FARM_OUTCOMES ?? '') })",
    '',
  ].join('\n')

  describe('farm-outcomes isolation', () => {
    test('(a) a bare bun test run with no FARM_OUTCOMES gets one under its own TMPDIR', () => {
      const probeDir = mkTmp('foi-probe-')
      const probe = join(probeDir, 'outcomes-probe.test.ts')
      writeFileSync(probe, PROBE)
      const fakeHome = mkTmp('foi-home-')
      const runTmp = mkTmp('foi-runtmp-')
      const out = join(mkTmp('foi-out-'), 'value')
      const { FARM_OUTCOMES: _drop, ...rest } = process.env
      const r = Bun.spawnSync(['bun', 'test', probe], {
        cwd: REPO,
        env: { ...(rest as Record<string, string>), HOME: fakeHome, TMPDIR: runTmp, PROBE_OUT: out },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 50_000,
      })
      const diag = new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr)
      expect(r.exitCode, diag).toBe(0)
      expect(existsSync(out), diag).toBe(true)
      const value = readFileSync(out, 'utf8')
      expect(value).not.toBe('')
      expect(value.startsWith(fakeHome)).toBe(false)
      expect(value.startsWith(realpathSync(fakeHome))).toBe(false)
      expect(realish(value).startsWith(realpathSync(runTmp) + '/'), value).toBe(true)
    })

    describe('(b) isolatedEnv', () => {
      const saved: Record<string, string | undefined> = {}
      afterEach(() => {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      })

      test('drops ambient farm keys, keeps pinned keys, points FARM_OUTCOMES at tmp', () => {
        saved.FARM_OUTCOMES = process.env.FARM_OUTCOMES
        saved.FARM_TASK_BUDGET = process.env.FARM_TASK_BUDGET
        process.env.FARM_OUTCOMES = '/ambient/x.jsonl'
        process.env.FARM_TASK_BUDGET = '1'
        const tmp = mkTmp('foi-iso-')
        const e = isolatedEnv(tmp, { WORK_PINNED: 'keep' })
        expect(e.FARM_OUTCOMES).toBe(tmp + '/farm-outcomes.jsonl')
        expect(e.FARM_TASK_BUDGET).toBeUndefined()
        expect(e.WORK_PINNED).toBe('keep')
        expect(e.TMPDIR).toBe(tmp)
      })
    })

    test('(c) e2e-work-path imports isolatedEnv and keeps no local copy', () => {
      const src = readFileSync(join(REPO, 'tests', 'e2e-work-path.test.ts'), 'utf8')
      const hermeticImport = src.match(/^import\s*\{[^}]*\}\s*from\s*['"]\.\/helpers\/hermetic-env(?:\.ts)?['"]/m)?.[0] ?? ''
      expect(hermeticImport).toMatch(/\{[^}]*\bisolatedEnv\b[^}]*\}/)
      expect(src.match(/const isolated\s*=.*/)?.[0] ?? null).toBeNull()
    })
  })
});
