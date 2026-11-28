/**
 * `human-review-gate.sh --surface S --marks M`: a review held on a document surface reaches the same
 * verdict rule as a tuicr review, read from doc-marks JSON instead of a tuicr session — and tuicr is
 * never launched.
 *
 * The comment list is every unresolved top-level mark plus every mark (resolved or not) whose text
 * carries the approve/reject vocabulary, so a resolved "typo fixed" is no review at all.
 *
 * herdr and tuicr are stubbed on PATH as failing programs that record their own invocation.
 * Run:
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate-surface.test.ts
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

type Mark = { text: string; resolved?: boolean; replies?: object[] }

let seq = 0
function mark(m: Mark) {
  seq += 1
  return {
    id: `u${seq}`, kind: 'comment', author: 'Reviewer', created: `2026-11-28T10:00:0${seq % 10}Z`,
    text: m.text, quoted: 'the anchored sentence', resolved: m.resolved ?? false, replies: m.replies ?? [],
    where: { page: null, heading: 'Plan', heading_source: 'tab', rect: null }, strokes: null, png: null,
  }
}

function marksDoc(marks: Mark[]) {
  return {
    source: 'claude-docs', file: 'https://claude.ai/artifact/TESTDOC', mtime: '2026-11-28T10:00:09Z',
    marks: marks.map(mark),
  }
}

function run(marks: Mark[] | null, opts: { raw?: string } = {}) {
  const dir = mkTmp('hrg-surface-')
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const home = join(dir, 'home'); mkdirSync(home)
  for (const n of ['tuicr', 'herdr']) {
    writeFileSync(join(bin, n), RECORDING_STUB(n)); chmodSync(join(bin, n), 0o755)
  }
  const callsFile = join(dir, 'stub-calls.log')
  const marksPath = join(dir, 'marks.json')
  if (opts.raw !== undefined) writeFileSync(marksPath, opts.raw)
  else if (marks) writeFileSync(marksPath, JSON.stringify(marksDoc(marks), null, 1))
  const r = spawnSync('bash', [GATE, '--surface', 'claude-docs', '--marks', marksPath], {
    cwd: dir,
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: dir,
      STUB_CALLS: callsFile, HERDR_WORKSPACE_ID: 'wX', TUICR_WAIT_MAX: '3',
    },
    encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const launched = existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : ''
  return { ...r, marksPath, launched }
}

function verdictOf(r: ReturnType<typeof run>) {
  expect({ status: r.status, stderr: r.status === 0 ? '' : r.stderr }).toEqual({ status: 0, stderr: '' })
  expect(r.launched).toBe('')
  return JSON.parse(r.stdout)
}

describe('human-review-gate --surface', () => {
  test('an unresolved APPROVE mark is approval', () => {
    const out = verdictOf(run([{ text: 'APPROVE' }]))
    expect(out.verdict).toBe('approved')
  }, 30_000)

  test('a REJECT mark is rejection, even beside an APPROVE', () => {
    const out = verdictOf(run([{ text: 'APPROVE' }, { text: 'REJECT — wrong approach' }]))
    expect(out.verdict).toBe('rejected')
  }, 30_000)

  test('a resolved REJECT still counts: the vocabulary is read regardless of resolution', () => {
    const out = verdictOf(run([{ text: 'REJECT — wrong approach', resolved: true }]))
    expect(out.verdict).toBe('rejected')
  }, 30_000)

  test('a plain unresolved mark is a finding carried in comments', () => {
    const out = verdictOf(run([{ text: 'fix the table' }, { text: 'typo fixed', resolved: true }]))
    expect(out.verdict).toBe('findings')
    const contents = out.comments.map((c: any) => c.content)
    expect(contents).toEqual(['fix the table'])
  }, 30_000)

  test('only resolved non-verdict marks is unreviewed, not approval', () => {
    const out = verdictOf(run([{ text: 'typo fixed', resolved: true }]))
    expect(out.verdict).toBe('unreviewed')
    expect(out.comments).toEqual([])
    expect(out.reviewed_count).toBe(0)
  }, 30_000)

  test('the verdict JSON names the surface and points session_file at the marks', () => {
    const r = run([{ text: 'APPROVE' }])
    const out = verdictOf(r)
    expect(out.surface).toBe('claude-docs')
    expect(out.session_file).toBe(r.marksPath)
    for (const k of ['verdict', 'slug', 'session_file', 'reviewed_count', 'comments']) expect(out).toHaveProperty(k)
  }, 30_000)

  test('a missing marks file exits 2 without launching tuicr', () => {
    const r = run(null)
    expect(r.status).toBe(2)
    expect(r.launched).toBe('')
  }, 30_000)

  test('an unparseable marks file exits 2 without launching tuicr', () => {
    const r = run(null, { raw: '{"marks": [' })
    expect(r.status).toBe(2)
    expect(r.launched).toBe('')
  }, 30_000)
})
