import { test, expect, setDefaultTimeout } from 'bun:test'
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs'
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
