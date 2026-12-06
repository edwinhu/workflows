/**
 * Parent-side driver CLI (`bin/afk-drive` -> `scripts/lib/afk-drive.ts`):
 * arm, release, scan (including suggestion-vs-typed safety), and report.
 * Uses a fake `hc` first on PATH; never touches any live hc terminal.
 *
 * Run: bash scripts/test.sh ./tests/afk-drive.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(120_000)

const mkTmp = useTmp()
const REPO = join(import.meta.dir, '..')
const BIN = join(REPO, 'bin/afk-drive')
const SRC = join(REPO, 'scripts/lib/afk-drive.ts')

const { HC_TERMINAL_ID: _hcTid, ...BASE_ENV } = HERMETIC_ENV

type FakeHcConfig = {
  ls?: { terminals: Array<Record<string, unknown>> }
  get?: Record<string, Record<string, unknown>>
  readOutput?: Record<string, string>
}

function makeFakeHc(dir: string, cfg: FakeHcConfig = {}) {
  const binDir = join(dir, 'fake-bin')
  mkdirSync(binDir, { recursive: true })
  const statePath = join(dir, 'hc-state.json')
  const callsLog = join(dir, 'hc-calls.log')
  writeFileSync(statePath, JSON.stringify(cfg))

  const implPath = join(dir, 'fake-hc.ts')
  writeFileSync(
    implPath,
    `import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n')
const cfg = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'))
const sub = args[0]
if (sub === 'label') {
  process.exit(0)
}
if (sub === 'ls') {
  process.stdout.write(JSON.stringify(cfg.ls ?? { terminals: [] }) + '\\n')
  process.exit(0)
}
if (sub === 'get') {
  const target = args.slice(1).find(a => !a.startsWith('-'))
  const rec = target ? cfg.get?.[target] : null
  if (!rec) process.exit(1)
  process.stdout.write(JSON.stringify(rec) + '\\n')
  process.exit(0)
}
if (sub === 'read') {
  const target = args.slice(1).find(a => !a.startsWith('-'))
  process.stdout.write((target && cfg.readOutput?.[target]) || '')
  process.exit(0)
}
process.exit(0)
`,
  )

  const hcBin = join(binDir, 'hc')
  writeFileSync(hcBin, `#!/bin/sh\nexec "${process.execPath}" "${implPath}" "$@"\n`)
  chmodSync(hcBin, 0o755)
  return { binDir, callsLog }
}

function readCalls(callsLog: string): string[][] {
  if (!existsSync(callsLog)) return []
  return readFileSync(callsLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

function runDrive(
  dir: string,
  binDir: string,
  args: string[],
  envExtra: Record<string, string | undefined> = {},
) {
  const env: Record<string, string> = {
    ...BASE_ENV,
    TMPDIR: dir,
    PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return spawnSync('sh', [BIN, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
}

function readNdjson(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

describe('bin/afk-drive arm', () => {
  test('(1) arm --until sets afk-until label on HC_TERMINAL_ID via hc label', () => {
    const dir = mkTmp('afk-drive-')
    const { binDir, callsLog } = makeFakeHc(dir)

    const r = runDrive(dir, binDir, ['arm', '--until', '2026-12-06T09:00'], { HC_TERMINAL_ID: 't1' })
    expect(r.status).toBe(0)
    const calls = readCalls(callsLog)
    expect(calls).toContainEqual(['label', 't1', 'afk-until=2026-12-06T09:00'])
  })

  test('(1) arm with HC_TERMINAL_ID unset prints "not under hc", exits 0, and makes no hc label call', () => {
    const dir = mkTmp('afk-drive-')
    const { binDir, callsLog } = makeFakeHc(dir)

    const r = runDrive(dir, binDir, ['arm', '--until', '2026-12-06T09:00'], { HC_TERMINAL_ID: undefined })
    expect(r.status).toBe(0)
    expect(r.stdout.toLowerCase()).toContain('not under hc')
    const labelCalls = readCalls(callsLog).filter(argv => argv[0] === 'label')
    expect(labelCalls).toEqual([])
  })
})

describe('bin/afk-drive release', () => {
  test('(2) release clears afk-until label on HC_TERMINAL_ID and exits 0', () => {
    const dir = mkTmp('afk-drive-')
    const { binDir, callsLog } = makeFakeHc(dir)

    const r = runDrive(dir, binDir, ['release'], {
      HC_TERMINAL_ID: 't1',
      CLAUDE_CODE_SESSION_ID: 'afk-drive-release-test',
    })
    expect(r.status).toBe(0)
    const calls = readCalls(callsLog)
    expect(calls).toContainEqual(['label', 't1', 'afk-until='])
  })
})

describe('bin/afk-drive scan (suggestion-vs-typed)', () => {
  test('(3) records blocked descendant as unhandled-block, skips non-descendants, deduplicates per turn, and never calls read/send/keys/interrupt', () => {
    const dir = mkTmp('afk-drive-')
    const { binDir, callsLog } = makeFakeHc(dir, {
      ls: {
        terminals: [
          { address: 't1', status: 'working', turn: 5 },
          { address: 't2', parent: 't1', status: 'blocked', turn: 7 },
          { address: 't9', parent: 't8', status: 'blocked', turn: 3 },
        ],
      },
      get: {
        t1: { address: 't1', labels: { 'afk-until': '2026-12-06T09:00' }, status: { state: 'working', msg: '' }, turn: 5 },
        t2: { address: 't2', parent: 't1', labels: {}, status: { state: 'blocked', msg: 'AskUserQuestion' }, turn: 7 },
        t9: { address: 't9', parent: 't8', labels: {}, status: { state: 'blocked', msg: 'AskUserQuestion' }, turn: 3 },
      },
      readOutput: {
        t2: 'Waiting for input...\n> push it to main\n',
      },
    })

    const first = runDrive(dir, binDir, ['scan'], { HC_TERMINAL_ID: 't1' })
    expect(first.status).toBe(0)

    const logPath = join(dir, 'afk-drive-t1.ndjson')
    const afterFirst = readNdjson(logPath)
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0].kind).toBe('unhandled-block')
    expect(afterFirst[0].terminal).toBe('t2')

    const forbidden = new Set(['read', 'send', 'keys', 'interrupt'])
    const badCalls = readCalls(callsLog).filter(argv => forbidden.has(argv[0]))
    expect(badCalls).toEqual([])

    const second = runDrive(dir, binDir, ['scan'], { HC_TERMINAL_ID: 't1' })
    expect(second.status).toBe(0)
    const afterSecond = readNdjson(logPath)
    expect(afterSecond).toHaveLength(1)
  })
})

describe('bin/afk-drive report', () => {
  test('(4) renders picked, queued, and unhandled groups with terminal and question/cause per item', () => {
    const dir = mkTmp('afk-drive-')
    const { binDir } = makeFakeHc(dir)
    const logPath = join(dir, 'afk-drive-t1.ndjson')
    const rows = [
      {
        ts: '2026-12-06T04:01:00Z',
        terminal: 't2',
        armed: 't1',
        kind: 'question',
        verdict: 'picked',
        label: 'tuicr review, then land (Recommended)',
        question: 'How should we land the branch?',
      },
      {
        ts: '2026-12-06T04:02:00Z',
        terminal: 't3',
        armed: 't1',
        kind: 'question',
        verdict: 'queued',
        cause: 'risk tag push',
        question: 'Push commits to origin?',
      },
      {
        ts: '2026-12-06T04:03:00Z',
        terminal: 't4',
        armed: 't1',
        kind: 'permission',
        verdict: 'queued',
        cause: 'permission prompt: Bash',
        question: 'git push origin main',
      },
      {
        ts: '2026-12-06T04:04:00Z',
        terminal: 't5',
        armed: 't1',
        kind: 'unhandled-block',
        verdict: 'queued',
        cause: 'AskUserQuestion',
        msg: 'AskUserQuestion',
        turn: 7,
      },
    ]
    writeFileSync(logPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n')

    const r = runDrive(dir, binDir, ['report'], { HC_TERMINAL_ID: 't1' })
    expect(r.status).toBe(0)

    const lower = r.stdout.toLowerCase()
    expect(lower).toContain('picked by the afk driver')
    expect(lower).toContain('queued for the user')
    expect(lower).toContain('unhandled')

    const lines = r.stdout.split('\n')
    expect(lines.some(l => l.includes('t2') && (l.includes('How should we land the branch?') || l.includes('tuicr review')))).toBe(true)
    expect(lines.some(l => l.includes('t3') && (l.includes('Push commits to origin?') || l.includes('risk tag push')))).toBe(true)
    expect(lines.some(l => l.includes('t4') && (l.includes('git push origin main') || l.includes('permission prompt: Bash')))).toBe(true)
    expect(lines.some(l => l.includes('t5') && l.includes('AskUserQuestion'))).toBe(true)
  })
})

describe('scripts/lib/afk-drive.ts static safety pin', () => {
  test('(5) contains no hc read/send/keys/interrupt subprocess invocation', () => {
    expect(existsSync(SRC)).toBe(true)
    const raw = readFileSync(SRC, 'utf8')
    // Strip block and line comments so explanatory prose does not false-positive.
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(code).not.toMatch(/['"]hc['"]\s*,\s*['"](?:read|send|keys|interrupt)['"]/)
    expect(code).not.toMatch(/\bhc\s*\(\s*\[?\s*['"](?:read|send|keys|interrupt)['"]/)
  })
})
