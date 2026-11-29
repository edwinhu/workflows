/**
 * `human-review-gate.sh --surface S --marks M [--reviewer NAME]...`: on a document surface an
 * APPROVE/REJECT counts as a verdict only when its mark says the reviewer wrote it (`authorMe: true`)
 * or its `author` is named with `--reviewer`. Anyone else's verdict-looking comment is an ordinary
 * comment — a finding when unresolved — so a coauthor's "APPROVE" can never pass the gate, and their
 * "REJECT" can never block it.
 *
 * herdr and tuicr are stubbed on PATH as failing programs that record their own invocation.
 * Run:
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate-owner.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from '../../../tests/helpers/tmp.ts'

const mkTmp = useTmp()
const GATE = `${import.meta.dir}/human-review-gate.sh`

const RECORDING_STUB = (name: string) => `#!/usr/bin/env bash
echo "${name} $*" >> "$STUB_CALLS"
exit 1
`

type Mark = { text: string; author?: string; authorMe?: boolean | null; resolved?: boolean }

let seq = 0
function mark(m: Mark) {
  seq += 1
  const out: Record<string, unknown> = {
    id: `u${seq}`, kind: 'comment', author: m.author ?? 'Coauthor', created: `2026-11-28T10:00:0${seq % 10}Z`,
    text: m.text, quoted: 'the anchored sentence', resolved: m.resolved ?? false, replies: [],
    where: { page: null, heading: 'Plan', heading_source: 'tab', rect: null }, strokes: null, png: null,
  }
  if ('authorMe' in m) out.authorMe = m.authorMe
  return out
}

function run(marks: Mark[], extra: string[] = []) {
  const dir = mkTmp('hrg-owner-')
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const home = join(dir, 'home'); mkdirSync(home)
  for (const n of ['tuicr', 'herdr']) {
    writeFileSync(join(bin, n), RECORDING_STUB(n)); chmodSync(join(bin, n), 0o755)
  }
  const callsFile = join(dir, 'stub-calls.log')
  const marksPath = join(dir, 'marks.json')
  writeFileSync(marksPath, JSON.stringify({
    source: 'drive', file: 'DOC123', mtime: '2026-11-28T10:00:09Z', marks: marks.map(mark),
  }, null, 1))
  const r = spawnSync('bash', [GATE, '--surface', 'google-docs', '--marks', marksPath, ...extra], {
    cwd: dir,
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: dir,
      STUB_CALLS: callsFile, HERDR_WORKSPACE_ID: 'wX', TUICR_WAIT_MAX: '3',
    },
    encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const launched = existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : ''
  return { ...r, launched }
}

function verdictOf(r: ReturnType<typeof run>) {
  expect({ status: r.status, stderr: r.status === 0 ? '' : r.stderr }).toEqual({ status: 0, stderr: '' })
  expect(r.launched).toBe('')
  return JSON.parse(r.stdout)
}

describe('human-review-gate --surface: only the reviewer\'s verdicts count', () => {
  test('an APPROVE whose mark is authorMe is approval, whatever anyone else wrote', () => {
    expect(verdictOf(run([{ text: 'APPROVE', author: 'Edwin Hu', authorMe: true }])).verdict).toBe('approved')
    const out = verdictOf(run([
      { text: 'REJECT — start over', author: 'Coauthor', authorMe: false },
      { text: 'APPROVE', author: 'Edwin Hu', authorMe: true },
    ]))
    expect(out.verdict).toBe('approved')
  }, 90_000)

  test('an APPROVE from someone else is a finding, not approval', () => {
    const out = verdictOf(run([{ text: 'APPROVE', author: 'Coauthor', authorMe: false }]))
    expect(out.verdict).toBe('findings')
    expect(out.comments.map((c: any) => c.content)).toEqual(['APPROVE'])
  }, 30_000)

  test('a REJECT from someone else is not a rejection', () => {
    const lone = verdictOf(run([{ text: 'REJECT — wrong approach', author: 'Coauthor', authorMe: false }]))
    expect(lone.verdict).toBe('findings')
    const resolved = verdictOf(run([
      { text: 'REJECT — wrong approach', author: 'Coauthor', authorMe: false, resolved: true },
    ]))
    expect(resolved.verdict).not.toBe('rejected')
    const beside = verdictOf(run([
      { text: 'REJECT — wrong approach', author: 'Coauthor', authorMe: false, resolved: true },
      { text: 'APPROVE', author: 'Edwin Hu', authorMe: true },
    ]))
    expect(beside.verdict).toBe('approved')
    const own = verdictOf(run([
      { text: 'APPROVE', author: 'Coauthor', authorMe: false },
      { text: 'REJECT — wrong approach', author: 'Edwin Hu', authorMe: true },
    ]))
    expect(own.verdict).toBe('rejected')  // the reviewer's own REJECT still rejects
  }, 90_000)

  test('--reviewer NAME makes that author\'s APPROVE count', () => {
    const marks: Mark[] = [{ text: 'APPROVE', author: 'Edwin Hu' }]
    expect(verdictOf(run(marks)).verdict).not.toBe('approved')
    expect(verdictOf(run(marks, ['--reviewer', 'Edwin Hu'])).verdict).toBe('approved')
    expect(verdictOf(run(marks, ['--reviewer', 'Someone Else'])).verdict).toBe('findings')
  }, 60_000)

  test('marks without authorMe and no --reviewer cannot approve or reject', () => {
    const approve = verdictOf(run([{ text: 'APPROVE', author: 'Edwin Hu' }]))
    expect(approve.verdict).toBe('findings')
    const nul = verdictOf(run([{ text: 'APPROVE', author: 'Edwin Hu', authorMe: null }]))
    expect(nul.verdict).toBe('findings')
    const reject = verdictOf(run([{ text: 'REJECT', author: 'Edwin Hu' }]))
    expect(reject.verdict).toBe('findings')
  }, 60_000)
})
