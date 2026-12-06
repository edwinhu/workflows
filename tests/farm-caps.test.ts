/**
 * farm.sh caps: the child is told BOTH caps the watchdog enforces, and a row the watchdog stops is
 * reported as capped, naming which cap fired, in the DONE line, the row JSON and the outcomes row.
 */
import { expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(120_000)
const mkTmp = useTmp()
const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

// Saves its prompt, emits three assistant messages (input 10, output 50 each => W 260 apiece),
// then sleeps so only the watchdog can end it (unless STUB_FINISH=1).
const STUB = [
  '#!/usr/bin/env bash',
  'cat > "$STUB_PROMPT_FILE"',
  'for i in 1 2 3; do',
  '  printf \'{"type":"assistant","message":{"id":"m%s","model":"stub","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"output_tokens":50}}}\\n\' "$i"',
  'done',
  'if [ "${STUB_FINISH:-0}" = "1" ]; then printf \'{"type":"result","result":"done"}\\n\'; exit 0; fi',
  'exec sleep 30',
  '',
].join('\n')

function rig(extra: Record<string, string>) {
  const root = mkTmp('farm-caps-')
  const bin = join(root, 'bin')
  const cwd = join(root, 'cwd')
  mkdirSync(bin, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(bin, 'claude-code'), STUB)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const { ROUTING_TABLE: _rt, ...baseEnv } = process.env
  const outcomes = join(root, 'farm-outcomes.jsonl')
  const promptFile = join(root, 'prompt.txt')
  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't1', workflow: 'none', kind: 'script', prompt: 'ROW-PROMPT' }]))
  const r = spawnSync('bash', [FARM, '--tasks', tasks, '--cwd', cwd], {
    encoding: 'utf8',
    timeout: 100_000,
    env: {
      ...baseEnv,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: root,
      FARM_OUT_CHILD: '1',
      FARM_OUTCOMES: outcomes,
      CLAUDE_CODE_SESSION_ID: '',
      STUB_PROMPT_FILE: promptFile,
      ...extra,
    },
  })
  const rows = existsSync(outcomes)
    ? readFileSync(outcomes, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === 'row')
    : []
  let results: any[] = []
  try {
    const parsed = JSON.parse(r.stdout)
    results = Array.isArray(parsed) ? parsed : [parsed]
  } catch {}
  return { r, rows, results, prompt: existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : '' }
}

test('caps: the child prompt names the weighted-token cap beside the request cap', () => {
  const { prompt, r } = rig({ FARM_MAX_TURNS: '40', FARM_TASK_BUDGET: '1200000', STUB_FINISH: '1' })
  expect(prompt, r.stderr).toContain('ROW-PROMPT')
  expect(prompt).toContain('40 model requests')
  expect(prompt).toContain('1200000 weighted tokens')
})

test('caps: a row stopped by the request cap is reported capped cap=requests, not as a plain failure', () => {
  const { r, rows, results } = rig({ FARM_MAX_TURNS: '2', FARM_TASK_BUDGET: '4000000' })
  expect(r.stderr).toMatch(/DONE t1 capped cap=requests\b/)
  expect(r.stderr).not.toMatch(/DONE t1 fail budget/)
  const res = results.find((x) => x && x.label === 't1')
  expect(res, r.stdout).toBeDefined()
  expect(res.ok).toBe(false)
  expect(res.capped).toBe('requests')
  const row = rows.find((x) => x.label === 't1')
  expect(row, JSON.stringify(rows)).toBeDefined()
  expect(row.capped).toBe('requests')
  expect(row.turns).toBe(3)
  expect(typeof row.tokensW).toBe('number')
  expect(row.effort).toBe('low')
})

test('caps: a row stopped by the weighted-token cap is reported capped cap=tokens', () => {
  const { r, rows, results } = rig({ FARM_MAX_TURNS: '250', FARM_TASK_BUDGET: '300' })
  expect(r.stderr).toMatch(/DONE t1 capped cap=tokens\b/)
  const res = results.find((x) => x && x.label === 't1')
  expect(res, r.stdout).toBeDefined()
  expect(res.capped).toBe('tokens')
  const row = rows.find((x) => x.label === 't1')
  expect(row, JSON.stringify(rows)).toBeDefined()
  expect(row.capped).toBe('tokens')
})

test('caps: an uncapped row carries capped null in its JSON and outcomes row', () => {
  const { r, rows, results } = rig({ FARM_MAX_TURNS: '250', FARM_TASK_BUDGET: '4000000', STUB_FINISH: '1' })
  expect(r.stderr).toMatch(/DONE t1 ok\b/)
  const res = results.find((x) => x && x.label === 't1')
  expect(res, r.stdout).toBeDefined()
  expect(res.capped).toBeNull()
  const row = rows.find((x) => x.label === 't1')
  expect(row.capped).toBeNull()
  expect(row.turns).toBe(3)
})
