#!/usr/bin/env bun
/**
 * plan-preflight.test.ts — TIER 2: the baseline exit-code reader.
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-preflight.test.ts
 *
 * Every case runs real commands in a real temp dir — that is the point of tier 2, and a mocked
 * exit code would test nothing.
 */
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preflight } from './plan-preflight.ts'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-preflight-'))
  mkdirSync(join(dir, 'scripts'))
  const sh = (name: string, code: number) => {
    const p = join(dir, 'scripts', name)
    writeFileSync(p, `#!/bin/bash\nexit ${code}\n`)
    chmodSync(p, 0o755)
  }
  sh('green.sh', 0)
  sh('red.sh', 1)
  const shBody = (name: string, body: string) => {
    const p = join(dir, 'scripts', name)
    writeFileSync(p, `#!/bin/bash\n${body}\n`)
    chmodSync(p, 0o755)
  }
  shBody('cnc-exit2.sh', 'echo "COULD-NOT-CHECK: leg tests printed no count line" >&2\nexit 2')
  shBody('bare-exit2.sh', 'echo "check.sh: --test-cmd is required" >&2\nexit 2')
  shBody('cnc-exit0.sh', 'echo "COULD-NOT-CHECK: leg tests printed no count line"\nexit 0')
  shBody('cnc-exit1.sh', 'echo "COULD-NOT-CHECK: leg tests printed no count line" >&2\nexit 1')
  shBody('replayed-cnc-exit1.sh', [
    'echo "(fail) a gate: check cannot judge at baseline (exit 2): COULD-NOT-CHECK: leg tests printed no count line — fixture"',
    'echo "  > bash scripts/cnc.sh -> 2 | COULD-NOT-CHECK: leg tests printed no count line"',
    'echo "tests: 812 pass, 1 fail across 40 file(s) examined"',
    'exit 1',
  ].join('\n'))
  shBody('prefixed-cnc-exit1.sh', 'echo "work-checks: COULD-NOT-CHECK mechanical:gate tests printed no count line"\nexit 1')
  shBody('leg-cnc-exit1.sh', 'echo "package-spec COULD-NOT-CHECK: spec: missing manifest" >&2\nexit 1')
  shBody('vacuous-exit2.sh', 'echo "COULD-NOT-CHECK: leg lines examined 0 — vacuous: lines: 0 line(s) examined over 1 file(s)" >&2\nexit 2')
  shBody('slow-red.sh', 'sleep 1\nexit 1')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const plan = (over: any = {}) => ({
  tasks: [],
  mechanicalChecks: [],
  reviewLenses: [],
  successCriteria: [],
  verification: [],
  testFirst: {},
  source: 'json' as const,
  ...over,
})
const task = (id: string, redCommand: string | null) => ({
  id,
  name: id,
  work: 'w',
  writablePaths: ['src/'],
  acceptance: 'a',
  redCommand,
  dependsOn: [],
  refs: [],
})
const opts = (over: any = {}) => ({ cwd: dir, timeout: 20, skip: new Set<string>(), unsafe: false, ...over })
const ruleset = (r: { defects: { rule: string }[] }) => r.defects.map(d => d.rule)

test('a red gate that is already GREEN at baseline is a critical defect', async () => {
  const r = await preflight(plan({ tasks: [task('T', 'bash scripts/green.sh')] }), opts())
  expect(ruleset(r)).toContain('red-gate-already-green')
  expect(r.defects[0].severity).toBe('critical')
})

test('a properly red gate produces no defect', async () => {
  const r = await preflight(plan({ tasks: [task('T', 'bash scripts/red.sh')] }), opts())
  expect(ruleset(r)).toEqual([])
})

test('a gate naming a binary this tree does not provide exits 127 and is critical', async () => {
  const r = await preflight(plan({ tasks: [task('T', 'definitely-not-a-real-binary-xyz sub')] }), opts())
  expect(ruleset(r)).toContain('gate-command-not-found')
})

test('a task with no redCommand is not probed', async () => {
  const r = await preflight(plan({ tasks: [task('T', null)] }), opts())
  expect(r.probes).toEqual([])
})

test('live-service commands are skipped by default and run under --unsafe', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'live', cmd: 'systemctl --user is-active whatever' }], tasks: [task('T', 'bash scripts/red.sh')] })
  expect((await preflight(p, opts())).probes.find(x => x.key === 'live')?.skipped).toBeTruthy()
  expect((await preflight(p, opts({ unsafe: true }))).probes.find(x => x.key === 'live')?.skipped).toBeUndefined()
})

test('an explicitly skipped key is not executed', async () => {
  const p = plan({ tasks: [task('T', 'bash scripts/green.sh')] })
  const r = await preflight(p, opts({ skip: new Set(['T']) }))
  expect(ruleset(r)).toEqual([])
  expect(r.probes[0].skipped).toBe('named in --skip')
})

test('a skipped mechanical check does not count as red in the baseline split', async () => {
  const p = plan({
    tasks: [task('T', 'bash scripts/red.sh')],
    mechanicalChecks: [
      { name: 'guard', cmd: 'bash scripts/green.sh' },
      { name: 'live', cmd: 'systemctl --user is-active whatever' },
    ],
  })
  const r = await preflight(p, opts())
  // Only `guard` ran, and it is green — with nothing red there is no split to report.
  expect(ruleset(r)).not.toContain('baseline-split')
})

test('a mixed baseline reports the green/red split so guards must be declared', async () => {
  const p = plan({
    tasks: [task('T', 'bash scripts/red.sh')],
    mechanicalChecks: [
      { name: 'guard', cmd: 'bash scripts/green.sh' },
      { name: 'target', cmd: 'bash scripts/red.sh' },
    ],
  })
  const d = (await preflight(p, opts())).defects.find(x => x.rule === 'baseline-split')
  expect(d?.evidence).toContain('green at baseline: guard')
  expect(d?.evidence).toContain('red at baseline: target')
})

// ---------------------------------------------------------------- acceptance probes

const accept = (acceptance: string, redCommand: string | null = null) => ({
  ...task('T', redCommand),
  acceptance,
})

test('an acceptance command naming a binary this tree does not provide is critical', async () => {
  const r = await preflight(plan({ tasks: [accept('`definitely-not-a-real-binary-xyz sub` exits 0')] }), opts())
  expect(ruleset(r)).toContain('acceptance-command-not-found')
  expect(r.defects.find(d => d.rule === 'acceptance-command-not-found')?.severity).toBe('critical')
})

test('an acceptance green at baseline on a task with no red gate is major', async () => {
  const r = await preflight(plan({ tasks: [accept('`bash scripts/green.sh` exits 0')] }), opts())
  expect(ruleset(r)).toContain('acceptance-green-at-baseline')
  expect(r.defects.find(d => d.rule === 'acceptance-green-at-baseline')?.severity).toBe('major')
})

test('a redCommand exempts the task — the red gate already carries that proof', async () => {
  const r = await preflight(plan({ tasks: [accept('`bash scripts/green.sh` exits 0', 'bash scripts/red.sh')] }), opts())
  expect(ruleset(r)).not.toContain('acceptance-green-at-baseline')
})

test('one red acceptance command is enough — the clause already distinguishes done from not', async () => {
  const p = plan({ tasks: [accept('`bash scripts/green.sh` exits 0; `bash scripts/red.sh` exits 0')] })
  const r = await preflight(p, opts())
  expect(ruleset(r)).not.toContain('acceptance-green-at-baseline')
  expect(r.probes.filter(x => x.kind === 'acceptance').map(x => x.status)).toEqual([0, 1])
})

test('every probed acceptance command is reported with its command and exit code', async () => {
  const r = await preflight(plan({ tasks: [accept('`bash scripts/green.sh` exits 0')] }), opts())
  const pr = r.probes.find(x => x.kind === 'acceptance')
  expect(pr?.key).toBe('T')
  expect(pr?.cmd).toBe('bash scripts/green.sh')
  expect(pr?.status).toBe(0)
})

test('an acceptance clause stating no command is not probed', async () => {
  const r = await preflight(plan({ tasks: [accept('the guard is documented in SKILL.md')] }), opts())
  expect(r.probes.filter(x => x.kind === 'acceptance')).toEqual([])
  expect(ruleset(r)).toEqual([])
})

test('--skip and the live-service denylist cover acceptance commands too', async () => {
  const p = plan({ tasks: [accept('`bash scripts/green.sh` exits 0')] })
  expect((await preflight(p, opts({ skip: new Set(['T']) }))).probes[0].skipped).toBe('named in --skip')

  const live = plan({ tasks: [accept('`systemctl --user is-active whatever` exits 0')] })
  const r = await preflight(live, opts())
  expect(r.probes[0].skipped).toBeTruthy()
  // Nothing ran, so nothing may be called green at baseline.
  expect(ruleset(r)).toEqual([])
})

test('--only acceptance probes acceptance and nothing else', async () => {
  const p = plan({
    tasks: [accept('`bash scripts/green.sh` exits 0', 'bash scripts/green.sh')],
    mechanicalChecks: [{ name: 'guard', cmd: 'bash scripts/green.sh' }],
  })
  const r = await preflight(p, opts({ only: 'acceptance' }))
  expect(r.probes.map(x => x.kind)).toEqual(['acceptance'])
  expect(ruleset(r)).toEqual([])
})

// ---------------------------------------------------------------- mechanical COULD-NOT-CHECK

test('a mechanical check exiting 2 at baseline is a critical gate-could-not-check defect with its reason', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/cnc-exit2.sh' }] })
  const r = await preflight(p, opts({ only: 'mechanical' }))
  const d = r.defects.find(x => x.rule === 'gate-could-not-check')
  expect(d?.severity).toBe('critical')
  expect(d?.where).toBe('mechanical gate')
  expect(d?.message).toContain('leg tests printed no count line')
})

test('a mechanical check exiting 2 without COULD-NOT-CHECK text is still critical with its printed reason', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/bare-exit2.sh' }] })
  const r = await preflight(p, opts({ only: 'mechanical' }))
  const d = r.defects.find(x => x.rule === 'gate-could-not-check')
  expect(d?.severity).toBe('critical')
  expect(d?.message).toContain('--test-cmd is required')
})

test('a mechanical check printing COULD-NOT-CHECK with exit 0 or 1 is still a critical defect', async () => {
  for (const script of ['cnc-exit0.sh', 'cnc-exit1.sh', 'prefixed-cnc-exit1.sh', 'leg-cnc-exit1.sh']) {
    const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: `bash scripts/${script}` }] })
    const r = await preflight(p, opts({ only: 'mechanical' }))
    const d = r.defects.find(x => x.rule === 'gate-could-not-check')
    expect(d?.severity).toBe('critical')
    expect(d?.message).toContain('COULD-NOT-CHECK')
  }
})

test('COULD-NOT-CHECK replayed mid-line by a suite exiting 1 is not an audit line', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/replayed-cnc-exit1.sh' }] })
  const r = await preflight(p, opts({ only: 'mechanical' }))
  expect(ruleset(r)).toEqual([])
})

test('a mechanical check that legitimately fails (exit 1) at baseline still passes preflight', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/red.sh' }] })
  const r = await preflight(p, opts({ only: 'mechanical' }))
  expect(ruleset(r)).toEqual([])
})

test('a mechanical check exiting 2 only for vacuous zero-examined at baseline passes preflight', async () => {
  const p = plan({ mechanicalChecks: [{ name: 'gate', cmd: 'bash scripts/vacuous-exit2.sh' }] })
  const r = await preflight(p, opts({ only: 'mechanical' }))
  expect(ruleset(r)).toEqual([])
})

test('preflight leaves the event loop free while a probe runs', async () => {
  let fired = false
  let firedBeforeResolve = false
  setTimeout(() => { fired = true }, 50)
  await Promise.resolve(preflight(plan({ tasks: [task('T', 'bash scripts/slow-red.sh')] }), opts())).then(x => {
    firedBeforeResolve = fired
    return x
  })
  expect(firedBeforeResolve).toBe(true)
}, 10000)
