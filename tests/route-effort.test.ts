import { test, expect, setDefaultTimeout } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadTable, route } from '../scripts/lib/route.ts'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(30_000)

const mkTmp = useTmp()

const ROOT = join(import.meta.dir, '..')
const ROUTE = join(ROOT, 'scripts', 'lib', 'route.ts')
const COMMITTED = join(ROOT, 'scripts', 'lib', 'routing.json')
const DEAD = 'http://127.0.0.1:1/'

const EXPECTED_EFFORT = {
  script: 'low',
  bulk: 'low',
  vision: 'medium',
  review: 'high',
  judgement: 'high',
} as const

const KINDS = ['script', 'bulk', 'vision', 'review', 'judgement'] as const

function committedCopy(edit: (t: Record<string, any>) => void): string {
  const t = JSON.parse(readFileSync(COMMITTED, 'utf8'))
  edit(t)
  const p = join(mkTmp('route-effort-'), 'routing.json')
  writeFileSync(p, JSON.stringify(t, null, 2))
  return p
}

function runRouteCli(row: Record<string, unknown>, table = COMMITTED) {
  const { WORK_HOLD_DECISIONS_MODEL: _m, ROUTING_TABLE: _t, ...base } = HERMETIC_ENV
  return spawnSync('bun', [ROUTE, '--row', JSON.stringify(row), '--table', table], {
    encoding: 'utf8',
    env: { ...base, WORK_HOLD_DECISIONS_URL: DEAD, WORK_HOLD_JUDGE_TOKEN: 'test-token' },
    timeout: 20_000,
  })
}

test('committed routing.json defines the expected effort for every kind', () => {
  const raw = JSON.parse(readFileSync(COMMITTED, 'utf8'))
  const table = loadTable(COMMITTED)
  for (const kind of KINDS) {
    expect(raw.kinds[kind].effort).toBe(EXPECTED_EFFORT[kind])
    expect((table.kinds[kind] as unknown as Record<string, unknown>).effort).toBe(EXPECTED_EFFORT[kind])
  }
})

test('route() returns the kind effort alongside provider and model', () => {
  const table = loadTable(COMMITTED)
  for (const kind of KINDS) {
    const decision = route({ label: kind, prompt: 'run check', kind }, { table }) as unknown as Record<string, unknown>
    expect(decision.source).toBe('table')
    expect(typeof decision.provider).toBe('string')
    expect(typeof decision.model).toBe('string')
    expect(decision.effort).toBe(EXPECTED_EFFORT[kind])
  }
})

test('route.ts CLI --row returns the kind effort in its JSON output', () => {
  for (const kind of KINDS) {
    const res = runRouteCli({ label: kind, prompt: 'run check', kind })
    expect(res.status, res.stderr).toBe(0)
    const lines = res.stdout.trim().split('\n')
    expect(lines).toHaveLength(1)
    const decision = JSON.parse(lines[0]) as Record<string, unknown>
    expect(decision.source).toBe('table')
    expect(typeof decision.provider).toBe('string')
    expect(typeof decision.model).toBe('string')
    expect(decision.effort).toBe(EXPECTED_EFFORT[kind])
  }
}, 120_000)

test('route() preserves kind effort on fallback and provider-constrained resolution', () => {
  const fallbackTable = loadTable(committedCopy(t => {
    t.candidates.sonnet.available = false
  }))
  const fb = route({ label: 'fb', prompt: 'run check', kind: 'script' }, { table: fallbackTable }) as unknown as Record<string, unknown>
  expect(fb.source).toBe('table')
  expect(fb.candidate).toBe('haiku')
  expect(fb.effort).toBe('low')

  const constrained = route(
    { label: 'pc', prompt: 'run check', kind: 'review', provider: 'codex' },
    { table: loadTable(COMMITTED) },
  ) as unknown as Record<string, unknown>
  expect(constrained.source).toBe('table')
  expect(constrained.provider).toBe('codex')
  expect(constrained.effort).toBe('high')
})

test('route() returns no effort for an explicit provider-only row without a kind', () => {
  const decision = route({ label: 'exp', prompt: 'run check', provider: 'claude' }, { table: loadTable(COMMITTED) }) as unknown as Record<string, unknown>
  expect(decision.source).toBe('explicit')
  expect(decision.provider).toBe('claude')
  expect(decision.effort ?? null).toBeNull()
})
