import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// A writing row's gate grades the deliverables the row declares, not every file it touched: a row's notes file, a
// scratch report or a dummy .docx drew findings that no revision of the deliverable could clear. `deliverables` names
// them; without it the row's `expect` paths do; with neither the gate falls back to every touched file. `final` and
// `placeholders` decide whether an unfilled placeholder is a finding (wikipedia-template-artifacts).
const ROOT = join(import.meta.dir, '..')
const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')
const RUNNER = join(ROOT, 'bin', 'workflow-check')
const RULES_STUB = join(import.meta.dir, 'fixtures', 'ds-gate', 'rule-check-clean.sh')

const LETTER = 'We find a different result from the expected one, and the court held the statute applied.\n'
const NOTES = 'This is a rich tapestry of ideas.\n'
const cleanEnv = (extra: Record<string, string> = {}) =>
  ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('WRITING_'))), ...extra }) as Record<string, string>

// ---- the runner (bin/workflow-check) on a farmed row's scope, directly --------------------------

function row(wf: string, args: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'wgscope-'))
  const cwd = join(root, 'cwd'); mkdirSync(cwd)
  writeFileSync(join(root, 'stamp'), '')
  const past = new Date(Date.now() - 60_000); utimesSync(join(root, 'stamp'), past, past)
  writeFileSync(join(cwd, 'letter.md'), LETTER); writeFileSync(join(cwd, 'NOTES.md'), NOTES)
  const write = (p: string, content: string) => ({ type: 'tool_use', name: 'Write', input: { file_path: join(cwd, p), content } })
  writeFileSync(join(root, 'log'), JSON.stringify({ type: 'assistant', message: { content: [write('letter.md', LETTER), write('NOTES.md', NOTES)] } }) + '\n')
  const r = spawnSync('python3', [RUNNER, wf, '--constraints-only', '--cwd', cwd, '--stamp', join(root, 'stamp'), '--log', join(root, 'log'), ...args],
    { encoding: 'utf8', timeout: 120_000, env: cleanEnv({ WORKFLOW_CHECKS_PATH: ROOT }) })
  rmSync(root, { recursive: true, force: true })
  return { rc: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
}

test('writing gate: a declared deliverable is the whole scope, even when expect also names a notes file', () => {
  const r = row('writing', ['--expect', 'letter.md', '--expect', 'NOTES.md', '--deliverable', 'letter.md'])
  expect(r.rc, r.out + r.err).toBe(0)
  expect(r.out).not.toContain('NOTES.md')
  expect(r.out).toContain('deliverables only: 1 declared')
}, 120_000)

test('writing gate: with no --deliverable the expect paths are the deliverables', () => {
  const one = row('writing', ['--expect', 'letter.md'])
  expect(one.rc, one.out + one.err).toBe(0)
  expect(one.out).not.toContain('NOTES.md')
  expect(one.out).toContain('deliverables only')
  const both = row('writing', ['--expect', 'letter.md', '--expect', 'NOTES.md'])
  expect(both.rc, both.out + both.err).toBe(1)
  expect(both.out).toMatch(/^NOTES\.md:1: /m)
}, 240_000)

test('writing gate: a row that declares nothing falls back to every touched file, and says so', () => {
  const r = row('writing', [])
  expect(r.rc, r.out + r.err).toBe(1)
  expect(r.out).toMatch(/^NOTES\.md:1: /m)
  expect(r.out).toContain('no declared deliverable: every touched file')
}, 120_000)

test('dev gate: a farmed row\'s scope is unchanged by the writing rule', () => {
  const r = row('dev', ['--expect', 'letter.md'])
  expect(r.out + r.err).not.toContain('deliverables only')
  expect(r.out + r.err).not.toContain('no declared deliverable')
}, 120_000)

// ---- farm.sh end to end: the row fields reach the gate --------------------------------------------

// A stub claude-code that copies the fixture named by `FIXTURE=<dir>` in its prompt into <dir>/ under its cwd, so rows
// running in parallel in one cwd each write their own directory.
function farm(rows: Record<string, unknown>[], fixtures: Record<string, Record<string, string>>, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wgfarm-'))
  const cwd = join(root, 'cwd'); const bin = join(root, 'bin'); const fx = join(root, 'fx')
  mkdirSync(cwd, { recursive: true }); mkdirSync(bin, { recursive: true })
  for (const [d, files] of Object.entries(fixtures)) {
    mkdirSync(join(fx, d), { recursive: true })
    for (const [n, body] of Object.entries(files)) writeFileSync(join(fx, d, n), body)
  }
  writeFileSync(join(bin, 'claude-code'), `#!/usr/bin/env bash\nd=$(grep -o 'FIXTURE=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)\n[ -n "$d" ] && mkdir -p "$d" && cp "${fx}/$d"/* "$d"/\nprintf '{"type":"result","result":"wrote %s/"}\\n' "$d"\n`)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const tasks = join(root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify(rows))
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', cwd], {
    encoding: 'utf8', timeout: 300_000, cwd: root,
    env: cleanEnv({ PATH: `${bin}:${process.env.PATH}`, FARM_OUT_CHILD: '1', FARM_OUTCOMES: join(root, 'outcomes.jsonl'), TMPDIR: root,
                    CLAUDE_CODE_SESSION_ID: 'writing-gate-scope-test', DOMAIN_GATE_RULE_CHECK: RULES_STUB, WORKFLOW_CHECKS_PATH: ROOT, ...env }) })
  const out = { status: res.status, stderr: res.stderr ?? '', rows: JSON.parse(res.stdout || '[]') as Record<string, any>[] }
  rmSync(root, { recursive: true, force: true })
  return out
}
const writingRow = (label: string, extra: Record<string, unknown>) =>
  ({ label, agent: 'writing', workflow: 'writing', kind: 'judgement', prompt: `Draft the letter. FIXTURE=${label}`, ...extra })
const SIGNED = LETTER + '\n[Name]\n'

test('farm.sh: deliverables narrow a writing row\'s gate; without them its expect list is graded', () => {
  const both = { 'letter.md': LETTER, 'NOTES.md': NOTES }
  const r = farm([
    writingRow('decl', { expect: ['decl/letter.md', 'decl/NOTES.md'], deliverables: ['decl/letter.md'] }),
    writingRow('undecl', { expect: ['undecl/letter.md', 'undecl/NOTES.md'] }),
  ], { decl: both, undecl: both })
  expect(r.status, r.stderr).not.toBe(2)
  const by = Object.fromEntries(r.rows.map(x => [x.label, x]))
  expect(by.decl.ok, JSON.stringify(by.decl)).toBe(true)
  expect(by.undecl.ok, JSON.stringify(by.undecl)).toBe(false)
  expect(by.undecl.failure).toContain('writing constraint gate failed')
  expect(by.undecl.failure).toContain('NOTES.md')
}, 300_000)

test('farm.sh: a placeholder fails only a final row, and never one the row declares; a parent WRITING_FINAL does not leak', () => {
  const r = farm([
    writingRow('fin', { expect: ['fin/letter.md'], final: true }),
    writingRow('finok', { expect: ['finok/letter.md'], final: true, placeholders: ['[Name]'] }),
    writingRow('draft', { expect: ['draft/letter.md'] }),
  ], { fin: { 'letter.md': SIGNED }, finok: { 'letter.md': SIGNED }, draft: { 'letter.md': SIGNED } },
  { WRITING_FINAL: '1', WRITING_PLACEHOLDERS: '["[Name]"]' })
  expect(r.status, r.stderr).not.toBe(2)
  const by = Object.fromEntries(r.rows.map(x => [x.label, x]))
  expect(by.fin.ok, JSON.stringify(by.fin)).toBe(false)
  expect(by.fin.failure).toContain('wikipedia-template-artifacts')
  expect(by.fin.failure).toContain('letter.md:3:')
  expect(by.finok.ok, JSON.stringify(by.finok)).toBe(true)
  expect(by.draft.ok, JSON.stringify(by.draft)).toBe(true)
}, 300_000)

test('farm.sh refuses a malformed deliverables, final or placeholders field at launch', () => {
  for (const [extra, why] of [
    [{ deliverables: 5 }, 'deliverables'],
    [{ deliverables: ['a.md', 3] }, 'deliverables'],
    [{ final: 'yes' }, 'final'],
    [{ placeholders: '[Name]' }, 'placeholders'],
  ] as const) {
    const r = farm([writingRow('bad', { expect: ['bad/letter.md'], ...extra })], {})
    expect(r.status, JSON.stringify(extra) + r.stderr).toBe(2)
    expect(r.stderr).toContain(`task 0: "${why}"`)
    expect(r.rows).toEqual([])
  }
}, 300_000)
