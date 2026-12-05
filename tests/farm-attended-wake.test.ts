/**
 * Attended farm runs: parseEvents records `attended=1`, `harnessReported(view)` is true only for
 * attended farm-kind views, and `liveOwnedRuns` excludes attended runs because the harness (not the
 * watcher) owns their wake.
 */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as runs from '../hooks/watch/runs.ts'
import { liveOwnedRuns } from '../hooks/early-stop.ts'

const T = 1_800_000_000
const SID = 'farm-attended-wake-test'

function facts(over: Partial<runs.Facts> = {}): runs.Facts {
  return {
    alive: new Set(),
    present: new Set(),
    firstSeen: new Map(),
    loopExit: new Map(),
    round: new Map(),
    phase: new Map(),
    ...over,
  }
}

describe('parseEvents: attended field on START', () => {
  test('sets attended: true from attended=1 and leaves it falsy without', () => {
    const parsed = runs.parseEvents(
      `farm: START att-row cwd=/w out= expect=1 t=${T} attended=1\n` +
      `farm: START plain-row cwd=/w out= expect=1 t=${T}\n`,
      '/e/10.ndjson',
      10,
      SID,
    )
    const att = parsed.find(r => r.label === 'att-row') as (runs.Run & { attended?: boolean }) | undefined
    const plain = parsed.find(r => r.label === 'plain-row') as (runs.Run & { attended?: boolean }) | undefined
    expect(att?.attended).toBe(true)
    expect(Boolean(plain?.attended)).toBe(false)
  })
})

describe('harnessReported(view)', () => {
  test('is true only for kind farm with attended=true', () => {
    const fn = (runs as { harnessReported?: (v: runs.View) => boolean }).harnessReported
    expect(typeof fn).toBe('function')

    const parsed = runs.parseEvents(
      `farm: START att-farm cwd=/w out= expect=1 t=${T} attended=1\n` +
      `farm: START unatt-farm cwd=/w out= expect=1 t=${T}\n` +
      `farm: START work-round cwd=/w out=/w/.work/1204-x/result.json expect=1 t=${T} attended=1\n`,
      '/e/20.ndjson',
      20,
      SID,
    )
    const views = runs.classify(parsed, facts({ alive: new Set([20]) }))
    const attFarm = views.find(v => v.label === 'att-farm')!
    const unattFarm = views.find(v => v.label === 'unatt-farm')!
    const attWorkRound = views.find(v => v.label === 'work-round')!

    expect(attFarm.kind).toBe('farm')
    expect(unattFarm.kind).toBe('farm')
    expect(attWorkRound.kind).toBe('work-round')

    expect(fn!(attFarm)).toBe(true)
    expect(fn!(unattFarm)).toBe(false)
    expect(fn!(attWorkRound)).toBe(false)
  })
})

describe('liveOwnedRuns: excludes attended farm runs', () => {
  function withSandboxEvents(session: string, content: string, run: (nowMs: number) => void) {
    const root = mkdtempSync(join(tmpdir(), 'farm-attended-wake-'))
    const dir = join(root, 'farm-events', session)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${process.pid}.ndjson`), content)
    const prevTmp = process.env.TMPDIR
    process.env.TMPDIR = root
    try {
      run(Date.now())
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevTmp
      rmSync(root, { recursive: true, force: true })
    }
  }

  test('returns the label of an unattended running row and [] for an attended one', () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const sidUnatt = `farm-attended-wake-unatt-${process.pid}-${nowSec}`
    withSandboxEvents(
      sidUnatt,
      `farm: START unatt-live cwd=/w out= expect=1 t=${nowSec}\n`,
      nowMs => {
        expect(liveOwnedRuns(sidUnatt, nowMs)).toEqual(['unatt-live'])
      },
    )

    const sidAtt = `farm-attended-wake-att-${process.pid}-${nowSec}`
    withSandboxEvents(
      sidAtt,
      `farm: START att-live cwd=/w out= expect=1 t=${nowSec} attended=1\n`,
      nowMs => {
        expect(liveOwnedRuns(sidAtt, nowMs)).toEqual([])
      },
    )
  })
})
