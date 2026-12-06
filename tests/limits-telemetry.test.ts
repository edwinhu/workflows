/**
 * Contract tests for T3: scripts/lib/limits-measure.ts excludes kind:"workflow" rows from farm
 * per-row statistics and byRoute (counting them in farm.workflowRows), adds farm.cacheHitRate,
 * farm.apiShare and farm.subtypes, adds top-level runs[] sorted by runId (including workflow rows),
 * and renders the new markdown lines and per-run table.
 */
import { expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
setDefaultTimeout(120_000)

const REPO = dirname(import.meta.dir)
const SCRIPT = join(REPO, 'scripts', 'lib', 'limits-measure.ts')

function runCli(file: string, since: string, extra: string[] = []) {
  const r = Bun.spawnSync(['bun', SCRIPT, '--file', file, '--since', since, ...extra], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  })
  const stdout = new TextDecoder().decode(r.stdout)
  const stderr = new TextDecoder().decode(r.stderr)
  expect(r.exitCode, stderr).toBe(0)
  return stdout
}

/**
 * Fixture 1 (window --since 2026-12-01):
 *
 * Non-workflow measured farm rows (3):
 *   f1 (run-b): turns=10, tokensW=1000, capped=null, subtype="success"
 *               usage={input:200, cache_creation:200, cache_read:0, output:50}    -> denom=400,  read=0    (row rate 0.00)
 *               durationMs=2000, durationApiMs=500                               -> row share 0.25
 *   f2 (run-b): turns=20, tokensW=2000, capped="requests", subtype="error_max_turns"
 *               usage={input:100, cache_creation:100, cache_read:1400, output:80} -> denom=1600, read=1400 (row rate 0.875)
 *               durationMs=8000, durationApiMs=7500                              -> row share 0.9375
 *   f3 (no runId): turns=30, tokensW=3000, capped=null, no usage, no durations, no subtype
 *
 *   Weighted farm.cacheHitRate = (0 + 1400) / (400 + 1600) = 1400 / 2000 = 0.7
 *     (unweighted row mean would be 0.4375; distinguishes sum/sum from mean-of-ratios)
 *   Weighted farm.apiShare     = (500 + 7500) / (2000 + 8000) = 8000 / 10000 = 0.8
 *     (unweighted row mean would be 0.59375)
 *   farm.subtypes = { success: 1, error_max_turns: 1, "(none)": 1 }
 *
 * Legacy row (1): no `turns` -> counted in farm.legacyRows only.
 *
 * Workflow rows (2) — excluded from farm.rows / turns / tokensW / capped / byRoute / farm.*,
 *   counted in farm.workflowRows, INCLUDED in runs[]:
 *   wf1 (run-b): turns=200, tokensW=5000, capped="tokens", subtype="success"
 *                usage={input:500, cache_creation:500, cache_read:1000, output:100} -> denom=2000, read=1000
 *                durationMs=10000, durationApiMs=2000
 *   wf2 (run-c): turns=50, tokensW=800, capped=null, no usage, no durations, no subtype
 *
 * source:"work" rows:
 *   run-a: r1, r2      -> rounds=2, no farm rows -> rows=0, tokensW=0, cacheHitRate=null, apiShare=null
 *   run-b: r1, r2, r3  -> rounds=3, farm rows = f1+f2+wf1 (3), tokensW = 1000+2000+5000 = 8000,
 *                         cacheHitRate = (0+1400+1000) / (400+1600+2000) = 2400 / 4000 = 0.6,
 *                         apiShare     = (500+7500+2000) / (2000+8000+10000) = 10000 / 20000 = 0.5
 *   run-c: (none)      -> rounds=null, farm rows = wf2 (1), tokensW=800, cacheHitRate=null, apiShare=null
 *
 * Out-of-window row (ts 2026-11-15, runId "old-run"): ignored everywhere.
 */
function richFixture(): string {
  const ts = '2026-12-05T12:00:00Z'
  const lines = [
    {
      type: 'row',
      rowId: 'f1',
      ts,
      label: 'f1',
      kind: 'review',
      route: { model: 'm1' },
      effort: 'high',
      turns: 10,
      tokensW: 1000,
      capped: null,
      exit: 0,
      ok: true,
      runId: 'run-b',
      usage: { input_tokens: 200, cache_creation_input_tokens: 200, cache_read_input_tokens: 0, output_tokens: 50 },
      durationMs: 2000,
      durationApiMs: 500,
      subtype: 'success',
    },
    {
      type: 'row',
      rowId: 'f2',
      ts,
      label: 'f2',
      kind: 'review',
      route: { model: 'm1' },
      effort: 'high',
      turns: 20,
      tokensW: 2000,
      capped: 'requests',
      exit: 0,
      ok: false,
      runId: 'run-b',
      usage: { input_tokens: 100, cache_creation_input_tokens: 100, cache_read_input_tokens: 1400, output_tokens: 80 },
      durationMs: 8000,
      durationApiMs: 7500,
      subtype: 'error_max_turns',
    },
    {
      type: 'row',
      rowId: 'f3',
      ts,
      label: 'f3',
      kind: 'review',
      route: { model: 'm1' },
      effort: 'high',
      turns: 30,
      tokensW: 3000,
      capped: null,
      exit: 0,
      ok: true,
    },
    {
      type: 'row',
      rowId: 'legacy1',
      ts,
      label: 'legacy1',
      kind: 'script',
      route: { model: 'm2' },
      exit: 0,
      ok: true,
    },
    {
      type: 'row',
      rowId: 'wf1',
      ts,
      label: 'run-b',
      kind: 'workflow',
      route: { source: 'flag', provider: 'claude', model: null, candidate: null },
      turns: 200,
      tokensW: 5000,
      capped: 'tokens',
      exit: 0,
      ok: false,
      runId: 'run-b',
      usage: { input_tokens: 500, cache_creation_input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 100 },
      durationMs: 10000,
      durationApiMs: 2000,
      subtype: 'success',
    },
    {
      type: 'row',
      rowId: 'wf2',
      ts,
      label: 'run-c',
      kind: 'workflow',
      route: { source: 'flag', provider: 'claude', model: null, candidate: null },
      turns: 50,
      tokensW: 800,
      capped: null,
      exit: 0,
      ok: true,
      runId: 'run-c',
    },
    {
      type: 'row',
      rowId: 'old1',
      ts: '2026-11-15T00:00:00Z',
      label: 'old1',
      kind: 'review',
      route: { model: 'm1' },
      turns: 99,
      tokensW: 9999,
      capped: null,
      exit: 0,
      ok: true,
      runId: 'old-run',
      usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 999, output_tokens: 1 },
      durationMs: 1000,
      durationApiMs: 1000,
      subtype: 'success',
    },
    { type: 'row', source: 'work', rowId: 'work:run-b:r1:T1', ts, kind: 'judgement', route: { model: 'm1' } },
    { type: 'row', source: 'work', rowId: 'work:run-b:r2:T1', ts, kind: 'judgement', route: { model: 'm1' } },
    { type: 'row', source: 'work', rowId: 'work:run-b:r3:T2', ts, kind: 'judgement', route: { model: 'm1' } },
    { type: 'row', source: 'work', rowId: 'work:run-a:r1:T1', ts, kind: 'judgement', route: { model: 'm1' } },
    { type: 'row', source: 'work', rowId: 'work:run-a:r2:T1', ts, kind: 'judgement', route: { model: 'm1' } },
  ]
  const f = join(mkTmp('limits-tel-rich-'), 'farm-outcomes.jsonl')
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return f
}

/**
 * Fixture 2: no qualifying rows for cacheHitRate (missing usage / zero denominator) or apiShare
 * (missing durations / durationMs === 0), no workflow rows, no runId / source:"work" rows.
 */
function emptyTelemetryFixture(): string {
  const ts = '2026-12-05T12:00:00Z'
  const lines = [
    {
      type: 'row',
      rowId: 'g1',
      ts,
      label: 'g1',
      kind: 'review',
      route: { model: 'm1' },
      turns: 5,
      tokensW: 100,
      capped: null,
      exit: 0,
      ok: true,
    },
    {
      type: 'row',
      rowId: 'g2',
      ts,
      label: 'g2',
      kind: 'review',
      route: { model: 'm1' },
      turns: 10,
      tokensW: 200,
      capped: null,
      exit: 0,
      ok: true,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 },
      durationMs: 0,
      durationApiMs: 0,
    },
  ]
  const f = join(mkTmp('limits-tel-empty-'), 'farm-outcomes.jsonl')
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return f
}

test('limits-measure --json excludes workflow rows from farm stats/byRoute and computes telemetry + per-run rollup', () => {
  const j = JSON.parse(runCli(richFixture(), '2026-12-01', ['--json']))

  // Workflow rows excluded from farm.rows, turns, tokensW, capped, and byRoute
  expect(j.farm.rows).toBe(3)
  expect(j.farm.workflowRows).toBe(2)
  expect(j.farm.legacyRows).toBe(1)
  expect(j.farm.turns).toEqual({ n: 3, p50: 20, p90: 30, p99: 30, max: 30 })
  expect(j.farm.tokensW).toEqual({ n: 3, p50: 2000, p90: 3000, p99: 3000, max: 3000 })
  expect(j.farm.capped).toEqual({ requests: 1, tokens: 0 })
  expect(j.byRoute).toHaveLength(1)
  expect(j.byRoute[0]).toMatchObject({ kind: 'review', model: 'm1', effort: 'high', rows: 3 })

  // Telemetry ratios (exact weighted sums; see fixture comment above)
  expect(j.farm.cacheHitRate).toBeCloseTo(0.7, 10)
  expect(j.farm.apiShare).toBeCloseTo(0.8, 10)
  expect(j.farm.subtypes).toEqual({ success: 1, error_max_turns: 1, '(none)': 1 })

  // Per-run rollup sorted by runId, workflow rows included
  expect(j.runs).toHaveLength(3)
  expect(j.runs.map((r: any) => r.runId)).toEqual(['run-a', 'run-b', 'run-c'])
  expect(j.runs[0]).toEqual({
    runId: 'run-a',
    rounds: 2,
    rows: 0,
    tokensW: 0,
    cacheHitRate: null,
    apiShare: null,
  })
  expect(j.runs[1].runId).toBe('run-b')
  expect(j.runs[1].rounds).toBe(3)
  expect(j.runs[1].rows).toBe(3)
  expect(j.runs[1].tokensW).toBe(8000)
  expect(j.runs[1].cacheHitRate).toBeCloseTo(0.6, 10)
  expect(j.runs[1].apiShare).toBeCloseTo(0.5, 10)
  expect(j.runs[2]).toEqual({
    runId: 'run-c',
    rounds: null,
    rows: 1,
    tokensW: 800,
    cacheHitRate: null,
    apiShare: null,
  })
})

test('limits-measure --json returns null cacheHitRate/apiShare and empty runs when no rows qualify', () => {
  const j = JSON.parse(runCli(emptyTelemetryFixture(), '2026-12-01', ['--json']))

  expect(j.farm.rows).toBe(2)
  expect(j.farm.workflowRows).toBe(0)
  expect(j.farm.cacheHitRate).toBeNull()
  expect(j.farm.apiShare).toBeNull()
  expect(j.farm.subtypes).toEqual({ '(none)': 2 })
  expect(j.runs).toEqual([])
})

test('limits-measure markdown includes telemetry lines after capped shares and renders the per-run table', () => {
  const md = runCli(richFixture(), '2026-12-01')
  const lines = md.split('\n')

  const idxCapped = lines.findIndex((l) => l.startsWith('- capped shares: '))
  const idxCache = lines.findIndex((l) => l.startsWith('- cache hit rate: '))
  const idxApi = lines.findIndex((l) => l.startsWith('- API time share: '))
  const idxSubtypes = lines.findIndex((l) => l.startsWith('- result subtypes: '))
  const idxRouteTbl = lines.findIndex((l) => l.startsWith('| kind | model | effort |'))
  const idxRunTbl = lines.findIndex((l) => l === '| run | rounds | rows | tokensW | cache hit | API share |')

  expect(idxCapped).toBeGreaterThan(-1)
  expect(idxCache).toBeGreaterThan(idxCapped)
  expect(idxApi).toBeGreaterThan(idxCapped)
  expect(idxSubtypes).toBeGreaterThan(idxCapped)
  expect(idxRouteTbl).toBeGreaterThan(idxSubtypes)
  expect(idxRunTbl).toBeGreaterThan(idxRouteTbl)

  expect(lines[idxCache]).toMatch(/70(\.0)?%/)
  expect(lines[idxApi]).toMatch(/80(\.0)?%/)
  expect(lines[idxSubtypes]).toContain('success')
  expect(lines[idxSubtypes]).toContain('error_max_turns')
  expect(lines[idxSubtypes]).toContain('(none)')

  const runLines = lines.slice(idxRunTbl + 2)
  const idxA = runLines.findIndex((l) => /\|\s*`?run-a`?\s*\|/.test(l))
  const idxB = runLines.findIndex((l) => /\|\s*`?run-b`?\s*\|/.test(l))
  const idxC = runLines.findIndex((l) => /\|\s*`?run-c`?\s*\|/.test(l))
  expect(idxA).toBeGreaterThan(-1)
  expect(idxB).toBeGreaterThan(idxA)
  expect(idxC).toBeGreaterThan(idxB)
  expect(runLines[idxB]).toMatch(/60(\.0)?%/)
  expect(runLines[idxB]).toMatch(/50(\.0)?%/)
  expect(md).not.toContain('_No work runs with a runId._')
})

test('limits-measure markdown prints dashes for null telemetry ratios and the empty-runs notice when no runId exists', () => {
  const md = runCli(emptyTelemetryFixture(), '2026-12-01')

  expect(md).toContain('- cache hit rate: -')
  expect(md).toContain('- API time share: -')
  expect(md).toContain('- result subtypes: ')
  expect(md).toContain('_No work runs with a runId._')
  expect(md).not.toContain('| run | rounds | rows | tokensW | cache hit | API share |')
})
