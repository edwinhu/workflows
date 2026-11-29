/**
 * bin/transcript-review: computed nightly friction digest over Claude Code session transcripts
 * and farm outcomes. All fixtures are synthetic JSONL written under useTmp() dirs.
 */
import { test, expect, setDefaultTimeout } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(60_000)

const mkTmp = useTmp()
const BIN = join(import.meta.dir, '..', 'bin', 'transcript-review')
const SPAWN_TIMEOUT = 15_000

const T_BEFORE = '2026-11-28T17:00:00.000Z'
const T_IN_1 = '2026-11-28T19:00:00.000Z'
const T_IN_2 = '2026-11-28T19:05:00.000Z'
const T_AFTER = '2026-11-28T23:30:00.000Z'
const SINCE = '2026-11-28T18:30:00Z'
const UNTIL = '2026-11-28T22:00:00Z'

function writeJsonl(path: string, records: unknown[]): void {
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

function toolUseRec(ts: string, id: string, name: string, input: Record<string, unknown>) {
  return {
    type: 'assistant',
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  }
}

function toolErrorRec(ts: string, toolUseId: string, text: string) {
  return {
    type: 'user',
    timestamp: ts,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: text }],
    },
  }
}

function wakeRec(ts: string, wakeLine: string) {
  return {
    type: 'user',
    timestamp: ts,
    message: {
      role: 'user',
      content: `The workflows plugin sent a message:\n${wakeLine}\n\nThis is how Claude Code surfaces a prompt.`,
    },
  }
}

function runReview(args: string[]) {
  return spawnSync(BIN, args, {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT,
    env: { ...process.env, FARM_OUTCOMES: '/nonexistent/farm-outcomes.jsonl' },
  })
}

test('clusters allowlist refusals, working-tree refusals, image-guard refusals, and subagents', () => {
  const dir = mkTmp('trv-guards-')
  const root = join(dir, 'projects')
  const projA = join(root, 'proj-alpha')
  const projB = join(root, 'proj-beta')
  const subDir = join(projA, 'aaaa1111-0000-0000-0000-000000000000', 'subagents')
  mkdirSync(subDir, { recursive: true })
  mkdirSync(projB, { recursive: true })

  const allowlistMsg =
    'PreToolUse:Bash hook error: This project sets `farmOutOnly` in /w/.claude-workflows.json. ' +
    'Refused: `sqlite3` is not on the read allowlist, so this thread cannot run it here.'
  const worktreeMsg =
    'PreToolUse:Bash hook error: This project sets `farmOutOnly` in /w/.claude-workflows.json. ' +
    'Refused: `git merge-tree` changes the working tree of /w'
  const imgPngMsg =
    '<tool_use_error>Use look-at skill instead of Read for images.\n\n' +
    'look_at.sh --file "/w/scratch/shot.png" --goal "Describe"</tool_use_error>'

  writeJsonl(join(projA, 'aaaa1111-0000-0000-0000-000000000000.jsonl'), [
    toolUseRec(T_IN_1, 'u1', 'Bash', { command: 'sqlite3 db.sqlite .tables' }),
    toolErrorRec(T_IN_1, 'u1', allowlistMsg),
    toolUseRec(T_IN_1, 'u2', 'Read', { file_path: '/w/a.png' }),
    toolErrorRec(T_IN_1, 'u2', imgPngMsg),
    toolUseRec(T_IN_2, 'u3', 'Bash', { command: 'git merge-tree HEAD main' }),
    toolErrorRec(T_IN_2, 'u3', worktreeMsg),
  ])

  // Subagent under aaaa1111 adds another png refusal (attributed to parent session aaaa1111)
  writeJsonl(join(subDir, 'agent-sub1.jsonl'), [
    toolUseRec(T_IN_2, 's1', 'Read', { file_path: '/w/b.png' }),
    toolErrorRec(T_IN_2, 's1', imgPngMsg),
  ])

  // Second session in projB hits both sqlite3 allowlist and png image guard
  writeJsonl(join(projB, 'bbbb2222-0000-0000-0000-000000000000.jsonl'), [
    toolUseRec(T_IN_1, 'b1', 'Bash', { command: 'sqlite3 other.db' }),
    toolErrorRec(T_IN_1, 'b1', allowlistMsg),
    toolUseRec(T_IN_2, 'b2', 'Read', { file_path: '/w/c.png' }),
    toolErrorRec(T_IN_2, 'b2', imgPngMsg),
  ])

  const outPath = join(dir, 'report.md')
  const res = runReview(['--root', root, '--since', SINCE, '--until', UNTIL, '--top', '5', '--out', outPath])
  expect(res.status).toBe(0)

  const report = readFileSync(outPath, 'utf8')
  expect(report).toContain('look-at image guard (.png)')
  expect(report).toContain('allowlist refused `sqlite3`')
  expect(report).toContain('working-tree refused `git merge-tree`')
  // Citations from two distinct sessions for sqlite3 and png
  expect(report).toContain('`proj-alpha/aaaa1111:2`')
  expect(report).toContain('`proj-beta/bbbb2222:2`')

  const stdoutLines = res.stdout.trim().split('\n')
  expect(stdoutLines[0]).toBe('3 turns · 3x · look-at image guard (.png) (2 sessions)')
  expect(stdoutLines[1]).toBe('2 turns · 2x · allowlist refused `sqlite3` (2 sessions)')
  expect(stdoutLines[2]).toBe('1 turn · 1x · working-tree refused `git merge-tree` (1 session)')
  expect(stdoutLines[stdoutLines.length - 1]).toBe(`report: ${outPath}`)
})

test('joins watcher wake lines to loop.log (REPORTED, not refused) and ignores PASS wakes', () => {
  const dir = mkTmp('trv-wake-')
  const root = join(dir, 'projects')
  const proj = join(root, 'proj-work')
  const workDir = join(dir, 'repo', '.work', '1128-demo')
  mkdirSync(proj, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  writeFileSync(
    join(workDir, 'loop.log'),
    [
      'work-loop: round 1 of 4',
      '  red-probe: REPORTED, not refused — T2 already exit 0 before the work.',
      'work-loop: FAIL on round 1',
    ].join('\n') + '\n',
    'utf8',
  )

  const resultJson = join(workDir, 'result.json')
  writeJsonl(join(proj, 'cccc3333-0000-0000-0000-000000000000.jsonl'), [
    wakeRec(T_IN_1, `work 1128-demo: FAIL, exit 3 (redispatch refused), 18m · result ${resultJson}`),
    wakeRec(T_IN_2, `work 1128-good: PASS, exit 0 (gate passed), 25m · result ${resultJson}`),
    wakeRec(T_IN_2, 'farm demo-row: fail, 4m · report /tmp/r.md MISSING'),
  ])

  const outPath = join(dir, 'report.md')
  const res = runReview(['--root', root, '--since', SINCE, '--until', UNTIL, '--top', '5', '--out', outPath])
  expect(res.status).toBe(0)

  const report = readFileSync(outPath, 'utf8')
  expect(report).toContain('wasted work round: REPORTED, not refused')
  expect(report).toContain('1128-demo (18m)')
  expect(report).toContain('wasted farm row: fail')
  expect(report).not.toContain('1128-good')

  const stdoutLines = res.stdout.trim().split('\n')
  expect(stdoutLines[0]).toBe('18m · 1x · wasted work round: REPORTED, not refused (1 session)')
  expect(stdoutLines[1]).toBe('4m · 1x · wasted farm row: fail (1 session)')
  expect(stdoutLines[2]).toBe(`report: ${outPath}`)
})

test('clusters wrong farm verdicts and auto-labelled row failures via --outcomes with deduplication', () => {
  const dir = mkTmp('trv-outcomes-')
  const root = join(dir, 'projects')
  mkdirSync(root, { recursive: true })

  const outcomesPath = join(dir, 'farm-outcomes.jsonl')
  writeJsonl(outcomesPath, [
    // Out-of-window verdict (ignored)
    {
      type: 'verdict',
      rowId: '20261128T100000Z-100-old00001-0',
      verdict: 'wrong',
      why: 'old failure before window',
      ts: T_BEFORE,
    },
    // Paired row(ok=false) + verdict(wrong) with same rowId -> counted ONCE
    {
      type: 'row',
      rowId: '20261128T190000Z-101-abcd1234-0',
      ts: T_IN_1,
      cwd: '/home/eh/projects/workflows',
      label: 'fix-a',
      ok: false,
      failure: 'expect missing: /tmp/a.md',
    },
    {
      type: 'verdict',
      rowId: '20261128T190000Z-101-abcd1234-0',
      verdict: 'wrong',
      why: 'auto [script/gemini-4-neon]: expect missing: /tmp/a.md',
      ts: T_IN_1,
      auto: true,
    },
    // Second row with same normalized failure
    {
      type: 'verdict',
      rowId: '20261128T190500Z-102-ef567890-0',
      verdict: 'wrong',
      why: 'auto [script/claude-sonnet-5-5]: expect missing: /tmp/b.md',
      ts: T_IN_2,
      auto: true,
    },
    // Passing row + right verdict (ignored)
    {
      type: 'row',
      rowId: '20261128T190500Z-103-11112222-0',
      ts: T_IN_2,
      cwd: '/home/eh/projects/workflows',
      label: 'good-row',
      ok: true,
    },
    {
      type: 'verdict',
      rowId: '20261128T190500Z-103-11112222-0',
      verdict: 'right',
      why: 'clean',
      ts: T_IN_2,
    },
  ])

  const outPath = join(dir, 'report.md')
  const res = runReview([
    '--root', root,
    '--since', SINCE,
    '--until', UNTIL,
    '--outcomes', outcomesPath,
    '--top', '3',
    '--out', outPath,
  ])
  expect(res.status).toBe(0)
  const stdoutLines = res.stdout.trim().split('\n')
  expect(stdoutLines[0]).toBe('2 rows · 2x · farm wrong: expect missing: _ (2 sessions)')
  expect(stdoutLines[1]).toBe(`report: ${outPath}`)

  const report = readFileSync(outPath, 'utf8')
  expect(report).not.toContain('old failure before window')
})

test('window filter ignores out-of-window errors and canary projects are skipped', () => {
  const dir = mkTmp('trv-filter-')
  const root = join(dir, 'projects')
  const normalProj = join(root, 'my-proj')
  const canaryProj = join(root, '-tmp-workflows-canary-abc123-diag')
  mkdirSync(normalProj, { recursive: true })
  mkdirSync(canaryProj, { recursive: true })

  writeJsonl(join(normalProj, 'dddd4444-0000-0000-0000-000000000000.jsonl'), [
    toolErrorRec(T_BEFORE, 'e0', 'Error before window should be ignored'),
    toolErrorRec(T_IN_1, 'e1', 'Error inside window should appear'),
    toolErrorRec(T_AFTER, 'e2', 'Error after window should be ignored'),
  ])

  writeJsonl(join(canaryProj, 'eeee5555-0000-0000-0000-000000000000.jsonl'), [
    toolErrorRec(T_IN_1, 'c1', 'Canary error should never appear'),
    toolErrorRec(T_IN_2, 'c2', 'Canary error should never appear'),
  ])

  const outPath = join(dir, 'report.md')
  const res = runReview(['--root', root, '--since', SINCE, '--until', UNTIL, '--out', outPath])
  expect(res.status).toBe(0)

  const report = readFileSync(outPath, 'utf8')
  expect(report).toContain('Error inside window should appear')
  expect(report).not.toContain('Error before window')
  expect(report).not.toContain('Error after window')
  expect(report).not.toContain('Canary error')
  expect(report).toContain('Transcripts scanned (in window): 1')
})

test('stdout enforces --top N, <= 90 chars per line, empty-friction message, and exit 2 on unreadable root', () => {
  const dir = mkTmp('trv-fmt-')
  const root = join(dir, 'projects')
  const proj = join(root, 'proj-fmt')
  mkdirSync(proj, { recursive: true })

  const longErr = 'A very long tool error message that easily exceeds ninety characters when formatted with counts and sessions'
  writeJsonl(join(proj, 'ffff6666-0000-0000-0000-000000000000.jsonl'), [
    toolErrorRec(T_IN_1, 'x1', longErr),
    toolErrorRec(T_IN_1, 'x2', longErr),
    toolErrorRec(T_IN_1, 'x3', 'Second distinct tool error'),
    toolErrorRec(T_IN_1, 'x4', 'Third distinct tool error'),
  ])

  const outPath = join(dir, 'top2.md')
  const res = runReview(['--root', root, '--since', SINCE, '--until', UNTIL, '--top', '2', '--out', outPath])
  expect(res.status).toBe(0)
  const lines = res.stdout.trim().split('\n')
  // Exactly 2 finding lines + 1 report line
  expect(lines.length).toBe(3)
  expect(lines[0]!.length).toBeLessThanOrEqual(90)
  expect(lines[1]!.length).toBeLessThanOrEqual(90)
  expect(lines[2]).toBe(`report: ${outPath}`)

  // Empty-friction window still writes report and prints no-friction summary
  const emptyRoot = join(dir, 'empty-projects')
  const emptyProj = join(emptyRoot, 'clean-proj')
  mkdirSync(emptyProj, { recursive: true })
  writeJsonl(join(emptyProj, '11112222-0000-0000-0000-000000000000.jsonl'), [
    { type: 'user', timestamp: T_IN_1, message: { role: 'user', content: 'all good' } },
  ])
  const emptyOut = join(dir, 'empty.md')
  const emptyRes = runReview(['--root', emptyRoot, '--since', SINCE, '--until', UNTIL, '--out', emptyOut])
  expect(emptyRes.status).toBe(0)
  expect(emptyRes.stdout.trim()).toBe('no friction found (1 transcripts scanned)')
  expect(readFileSync(emptyOut, 'utf8')).toContain('No friction found (1 transcripts scanned).')

  // Unreadable / missing root exits 2
  const badRes = runReview(['--root', join(dir, 'does-not-exist'), '--since', SINCE, '--out', join(dir, 'bad.md')])
  expect(badRes.status).toBe(2)
})
