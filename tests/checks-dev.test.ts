import { expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(320_000)
const mkTmp = useTmp()

const ROOT = join(import.meta.dir, '..')
const RUNNER = join(ROOT, 'bin', 'workflow-check')

const LEG = /^[\w.-]+: \d+ \S.*examined/
const EMPTY = /^[\w.-]+: 0 \S.*examined.*nothing in scope \([^)]+\)/
const FINDING = /^\S+:\d+: \S+ \S/m

// A missing binary is a null status and no output, never a throw: the assertions on them are what fail.
const sh = (cmd: string, args: string[], env: Record<string, string> = {}, cwd?: string) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 100_000, cwd, env: { ...process.env, ...env } })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? '') }
}
const wcheck = (args: string[], env: Record<string, string> = {}) => sh(RUNNER, args, { WORKFLOW_CHECKS_PATH: ROOT, ...env })
const first = (out: string) => out.split('\n')[0]

/** `checks/…/x.py` tails mentioned in a --list output, whatever its format (JSON, lines). */
const listed = (out: string) => [...new Set([...out.matchAll(/(?<![\w-])checks\/[\w./-]+\.py/g)].map(m => m[0]))].sort()

/** The runnable files of a workflow on disk, parents included, computed from the filesystem. */
function onDisk(root: string, wf: string): string[] {
  const parts = wf.split('/')
  const out: string[] = []
  for (let i = 1; i <= parts.length; i++) for (const kind of ['constraints', 'rules']) {
    const rel = `checks/${parts.slice(0, i).join('/')}/${kind}`
    if (!existsSync(join(root, rel))) continue
    for (const f of readdirSync(join(root, rel))) if (/^[^_.].*\.py$/.test(f) && statSync(join(root, rel, f)).isFile()) out.push(`${rel}/${f}`)
  }
  return out.sort()
}
/** .py files directly in `rel` (none when the directory is gone): an old location must hold no check. */
const pyIn = (rel: string, root = ROOT) => existsSync(join(root, rel)) ? readdirSync(join(root, rel)).filter(f => f.endsWith('.py')) : []

function put(dir: string, files: Record<string, string>) {
  for (const [n, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), body) }
  return dir
}
function project(files: Record<string, string> = {}) {
  const d = mkTmp('wfc-proj-')
  const git = (...a: string[]) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', timeout: 60_000 })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  writeFileSync(join(d, 'README.md'), 'x'); git('add', '-A'); git('commit', '-qm', 'i')
  return put(d, files)
}
function stub(body: string) {
  const f = join(mkTmp('wfc-stub-'), 'rc.sh')
  writeFileSync(f, `#!/usr/bin/env bash\necho '${body}'\n`); chmodSync(f, 0o755)
  return f
}
/** A plugin root holding only the given files (a private layout to prove discovery with). */
const plug = (files: Record<string, string>) => put(mkTmp('wfc-plug-'), files)
/** A constraint that always fires, to show a caller reached the runner and the runner reached the directory. */
const FIRES = (name: string) => `import sys\nprint("${name}: 1 file(s) examined")\nprint("x.py:1: ${name.toUpperCase()} fired")\nsys.exit(1)\n`
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

// T2 — dev joins the layout: its Jev rules and diff-scan live under checks/dev/, one runner reaches them, check.sh calls it.
// Plan: groovy-strolling-octopus.md (Design + T2). Needs T1 (bin/workflow-check and the contract), nothing later.

const DEV_RULES = ['LOOP', 'MOCK', 'NET', 'SHELL', 'WEAK'].map(n => `${n}.py`)

test('dev rules and diff-scan live under checks/dev/ and the old locations hold none of them', () => {
  for (const f of DEV_RULES) expect(existsSync(join(ROOT, 'checks', 'dev', 'rules', f)), `checks/dev/rules/${f}`).toBe(true)
  expect(existsSync(join(ROOT, 'checks', 'dev', 'rules', '_dev.py')), 'the rules\' helper moves with them').toBe(true)
  expect(existsSync(join(ROOT, 'checks', 'dev', 'constraints', 'diff-scan.py')), 'checks/dev/constraints/diff-scan.py').toBe(true)
  expect(existsSync(join(ROOT, 'skills', 'dev', 'scripts', 'diff-scan.py')), 'skills/dev/scripts/diff-scan.py must be gone').toBe(false)
  expect(pyIn('constraints/jev/dev'), 'constraints/jev/dev must hold no .py').toEqual([])
})

test('workflow-check dev --list is exactly the runnable files on disk', () => {
  const r = wcheck(['dev', '--list'])
  expect(r.status, r.stderr).toBe(0)
  const disk = onDisk(ROOT, 'dev')
  expect(disk.length).toBeGreaterThanOrEqual(DEV_RULES.length + 1)
  expect(listed(r.stdout)).toEqual(disk)
})

test('diff-scan honours the CLI contract: leg count first, path:line finding on an added test.only, empty scope when nothing was added', () => {
  const scan = join(ROOT, 'checks', 'dev', 'constraints', 'diff-scan.py')
  const p = project({ 'src/a.test.ts': "test.only('x', () => {})\n", 'src/b.ts': 'export const b = 1\n' })
  const bad = sh('python3', [scan, '--project-dir', p, '--files', join(p, 'src/a.test.ts')])
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(first(bad.stdout)).toMatch(LEG)
  expect(bad.stdout).toMatch(FINDING)
  expect(bad.stdout).toContain('focused-or-skipped-test')
  const ok = sh('python3', [scan, '--project-dir', p, '--files', join(p, 'src/b.ts')])
  expect(ok.status, ok.stdout + ok.stderr).toBe(0)
  expect(first(ok.stdout)).toMatch(/: [1-9]\d* \S.*examined/)
  const none = sh('python3', [scan, '--project-dir', p, '--files', join(p, 'README.md')])
  expect(none.status, none.stdout + none.stderr).toBe(0)
  expect(first(none.stdout)).toMatch(EMPTY)
}, 360_000)

test('workflow-check dev runs diff-scan on the change: a focused test fails by name, a clean change passes', () => {
  const bad = wcheck(['dev', '--project-dir', project({ 'src/a.test.ts': "it.only('x', () => {})\n" }), '--constraints-only', '--changed'])
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(first(bad.stdout)).toMatch(/^[\w-]+: [1-9]\d* \S.*examined/)
  expect(bad.stdout).toContain('focused-or-skipped-test')
  const ok = wcheck(['dev', '--project-dir', project({ 'src/b.ts': 'export const b = 1\n' }), '--constraints-only', '--changed'])
  expect(ok.status, ok.stdout + ok.stderr).toBe(0)
})

test('workflow-check dev --rules-only scores the dev rules: a VIOLATED verdict is exit 1 and is named', () => {
  const p = project({ 'src/a.ts': 'export const a = 1\n' })
  const hit = wcheck(['dev', '--project-dir', p, '--rules-only', '--changed'], {
    DOMAIN_GATE_RULE_CHECK: stub('{"verdicts":[{"rule":"MOCK","p":0.93,"verdict":"VIOLATED","spans":["src/a.ts:1"]}],"unavailable":[]}') })
  expect(hit.status, hit.stdout + hit.stderr).toBe(1)
  expect(hit.stdout).toContain('MOCK p=0.93')
})

test('dev check.sh reaches workflow-check dev: a constraint dropped into the layout fails the gate with no edit to check.sh', () => {
  const dropped = plug({ 'checks/dev/constraints/zzdev.py': FIRES('zzdev') })
  const p = project({ 'src/a.ts': 'export const a = 1\n' })
  const r = sh('bash', [join(ROOT, 'skills', 'dev', 'scripts', 'check.sh'), '--project-dir', p, '--test-cmd', "echo 'Ran 1 test across 1 file.'", '--no-plan', '--lint-cmd', 'echo lint-ok', '--no-build-cmd'], { WORKFLOW_CHECKS_PATH: dropped })
  expect(r.status, r.stdout + r.stderr).toBe(1)
  expect(r.stdout + r.stderr).toContain('ZZDEV fired')
  expect(read('skills/dev/scripts/check.sh')).toMatch(/workflow-check[^\n]*\bdev\b[^\n]*--constraints-only/)
  expect(read('skills/dev/scripts/check.sh')).not.toContain('domain-gate.py')
})

test('dev check.sh refuses (exit 2) an omitted --lint-cmd / --build-cmd unless --no-lint-cmd / --no-build-cmd declares the skip', () => {
  const p = project({ 'src/a.ts': 'export const a = 1\n' })
  const base = [join(ROOT, 'skills', 'dev', 'scripts', 'check.sh'), '--project-dir', p, '--test-cmd', "echo 'Ran 1 test across 1 file.'", '--no-plan']
  const none = sh('bash', base)
  expect(none.status, none.stdout + none.stderr).toBe(2)
  expect(none.stderr).toMatch(/--lint-cmd or --no-lint-cmd/)
  const lintOnly = sh('bash', [...base, '--no-lint-cmd'])
  expect(lintOnly.status, lintOnly.stdout + lintOnly.stderr).toBe(2)
  expect(lintOnly.stderr).toMatch(/--build-cmd or --no-build-cmd/)
  const both = sh('bash', [...base, '--no-lint-cmd', '--no-build-cmd'])
  expect(both.status, both.stdout + both.stderr).toBe(0)
  expect(both.stdout).toMatch(/leg lint exit=0 \(declined\)/)
  expect(both.stdout).toMatch(/leg build exit=0 \(declined\)/)
}, 360_000)

test('skills/dev/SKILL.md\'s example dispatch names the workflow instead of a rules directory', () => {
  const lines = read('skills/dev/SKILL.md').split('\n').filter(l => /ruleChecks/.test(l))
  expect(lines.length).toBeGreaterThan(0)
  for (const l of lines) {
    expect(l).toMatch(/--workflow\s+dev\b|workflow-check\s+dev\b/)
    expect(l).not.toContain('constraints/jev')
  }
})

function writeLogWithEdit(logPath: string, filePath: string) {
  const ev = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: filePath } }] },
  }
  writeFileSync(logPath, JSON.stringify(ev) + '\n')
}

const gitIn = (cwd: string, ...a: string[]) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 15_000 })

test('workflow-check walk honours .gitignore and never descends into nested git worktrees or repos', () => {
  const p = project()
  put(p, {
    '.gitignore': '.claude/worktrees/\nignored/\n',
    'src/preexisting.test.ts': "test.only('preexisting', () => {})\n", // scan: allow
  })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'add gitignore and preexisting test').status).toBe(0)

  // Stamp predates worktree creation and file writes (simulates farm.sh touching $log.stamp at row start)
  const meta = mkTmp('wfc-meta-')
  const stamp = join(meta, 'row.stamp')
  const emptyLog = join(meta, 'row.log')
  writeFileSync(stamp, '')
  writeFileSync(emptyLog, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  // 1) Gitignored sibling worktree, 2) un-gitignored nested worktree, 3) un-gitignored nested repo, 4) gitignored file
  const siblingWt = join(p, '.claude', 'worktrees', 'sibling')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'sibling', siblingWt).status).toBe(0)
  const unignoredWt = join(p, 'unignored-wt')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'unignored-wt', unignoredWt).status).toBe(0)
  const nestedRepo = join(p, 'nested-repo')
  mkdirSync(nestedRepo, { recursive: true })
  expect(gitIn(nestedRepo, 'init', '-q').status).toBe(0)
  put(p, {
    'nested-repo/bad.test.ts': "test.only('nested', () => {})\n", // scan: allow
    'ignored/bad.test.ts': "test.only('ignored', () => {})\n", // scan: allow
    'src/clean.ts': 'export const ok = 1\n',
  })

  // Farmed-row mode (--cwd/--stamp/--log)
  const farmed = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', emptyLog, '--constraints-only'])
  expect(farmed.status, farmed.stdout + farmed.stderr).toBe(0)
  expect(farmed.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(farmed.stdout).not.toContain('sibling')
  expect(farmed.stdout).not.toContain('unignored-wt')
  expect(farmed.stdout).not.toContain('nested-repo')
  expect(farmed.stdout).not.toContain('ignored/bad.test.ts')

  // Directory passed to --files
  const byDir = wcheck(['dev', '--project-dir', p, '--constraints-only', '--files', p])
  expect(byDir.status, byDir.stdout + byDir.stderr).toBe(0)
  expect(byDir.stdout).toContain('diff-scan: 1 added line(s) examined')

  // Whole-tree mode (no baseline, no --changed, no --files)
  const whole = wcheck(['dev', '--project-dir', p, '--constraints-only'])
  expect(whole.status, whole.stdout + whole.stderr).toBe(0)
  expect(whole.stdout).toContain('diff-scan: 1 added line(s) examined')
}, 480_000)

test('workflow-check walk outside git never descends into a nested git repo', () => {
  const d = mkTmp('wfc-nongit-')
  const sub = join(d, 'subrepo')
  mkdirSync(sub, { recursive: true })
  expect(gitIn(sub, 'init', '-q').status).toBe(0)
  put(d, { 'top.txt': 'ok\n', 'subrepo/inner.txt': 'nope\n' })
  const recorder = plug({
    'checks/dev/constraints/listfiles.py': [
      'import sys',
      'files = sys.argv[sys.argv.index("--files") + 1:]',
      'print(f"listfiles: {len(files)} file(s) examined")',
      'for f in files:',
      '    print(f"warning: saw {f}")',
    ].join('\n') + '\n',
  })
  const r = wcheck(['dev', '--project-dir', d, '--constraints-only'], { WORKFLOW_CHECKS_PATH: recorder })
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.stdout).toContain('top.txt')
  expect(r.stdout).not.toContain('inner.txt')
})

test('files edited inside a nested worktree are judged against that worktree HEAD, not as untracked outer lines', () => {
  const p = project()
  put(p, {
    '.gitignore': '.claude/worktrees/\n',
    'src/existing.test.ts': "test.only('preexisting', () => {})\n", // scan: allow
  })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'base').status).toBe(0)

  const meta = mkTmp('wfc-wt-meta-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  const expectReport = join(meta, 'report.md')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const wt = join(p, '.claude', 'worktrees', 'my-fix')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'my-fix', wt).status).toBe(0)
  const edited = join(wt, 'src', 'existing.test.ts')

  // Clean edit inside the nested worktree: line 1 is pre-existing in wt HEAD, line 2 is clean
  writeFileSync(edited, "test.only('preexisting', () => {})\n// clean edit\n") // scan: allow
  writeFileSync(expectReport, '# clean report\n')
  writeLogWithEdit(log, edited)

  const clean = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--expect', expectReport, '--constraints-only'])
  expect(clean.status, clean.stdout + clean.stderr).toBe(0)
  expect(clean.stdout).not.toContain('focused-or-skipped-test')

  // Violating edit inside the nested worktree: line 3 must be caught, line 1 still ignored
  writeFileSync(edited, "test.only('preexisting', () => {})\n// clean edit\nit.only('new-bug', () => {})\n") // scan: allow
  const bad = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--expect', expectReport, '--constraints-only'])
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(bad.stdout).toContain('src/existing.test.ts:3: focused-or-skipped-test')
  expect(bad.stdout).not.toContain('src/existing.test.ts:1:')
})

test('committed change inside a nested worktree is judged against merge-base with outer HEAD (diff-scan + rule-check)', () => {
  const p = project()
  const preLine = "test." + "only('preexisting', () => {})\n"
  put(p, {
    '.gitignore': '.claude/worktrees/\n',
    'src/existing.test.ts': preLine,
  })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'base').status).toBe(0)
  const outerHead = gitIn(p, 'rev-parse', 'HEAD').stdout.trim()
  const outerTree = gitIn(p, 'rev-parse', `${outerHead}^{tree}`).stdout.trim()

  const meta = mkTmp('wfc-wt-commit-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const wt = join(p, '.claude', 'worktrees', 'committed-fix')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'committed-fix', wt).status).toBe(0)
  const edited = join(wt, 'src', 'existing.test.ts')

  // Row adds 1 clean line and COMMITS inside the nested worktree (clean working tree vs wt HEAD)
  writeFileSync(edited, preLine + '// one added line\n')
  expect(gitIn(wt, 'add', '-A').status).toBe(0)
  expect(gitIn(wt, 'commit', '-qm', 'row commit').status).toBe(0)
  writeLogWithEdit(log, edited)

  const clean = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(clean.status, clean.stdout + clean.stderr).toBe(0)
  expect(clean.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(clean.stdout).toContain(`nested worktree committed-fix judged against creation commit ${outerHead.slice(0, 8)}`)
  expect(clean.stdout).not.toContain('focused-or-skipped-test')

  // Rule-check receives --project-dir <wt> --since <merge-base tree> --files <edited> and WORK_RUN_BASELINE=<merge-base tree>
  const argsFile = join(meta, 'rc-args.jsonl')
  const rcStub = join(meta, 'rc-record.sh')
  writeFileSync(rcStub, `#!/usr/bin/env bash\npython3 -c 'import json,os,sys; open(sys.argv[1],"a").write(json.dumps({"argv":sys.argv[2:],"baseline":os.environ.get("WORK_RUN_BASELINE")})+"\\n")' ${JSON.stringify(argsFile)} "$@"\necho '{"verdicts":[{"rule":"NET","p":0.01,"verdict":"MET"}],"unavailable":[]}'\n`)
  chmodSync(rcStub, 0o755)
  const rulesRes = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--rules-only'], { DOMAIN_GATE_RULE_CHECK: rcStub })
  expect(rulesRes.status, rulesRes.stdout + rulesRes.stderr).toBe(0)
  const rcCalls = readFileSync(argsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv: string[]; baseline: string | null })
  const wtCall = rcCalls.find(c => c.argv.includes(wt))
  expect(wtCall, JSON.stringify(rcCalls)).toBeDefined()
  expect(wtCall!.argv).toContain('--project-dir')
  expect(wtCall!.argv[wtCall!.argv.indexOf('--project-dir') + 1]).toBe(wt)
  expect(wtCall!.argv).toContain('--since')
  expect(wtCall!.argv[wtCall!.argv.indexOf('--since') + 1]).toBe(outerTree)
  expect(wtCall!.argv).toContain('--files')
  expect(wtCall!.argv).toContain(edited)
  expect(wtCall!.baseline).toBe(outerTree)

  // _dev.py hunks()/added_lines() honour WORK_RUN_BASELINE (1 added line, not 0); without it, behaviour is unchanged (0 over wt HEAD)
  const devProbe = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(join(ROOT, 'checks', '_jev'))})`,
    `sys.path.insert(0, ${JSON.stringify(join(ROOT, 'checks', 'dev', 'rules'))})`,
    'from _dev import hunks, added_lines',
    'p = sys.argv[1]',
    'print(json.dumps({"hunks": hunks(p), "added": sorted(added_lines(p))}))',
  ].join('\n')
  const withBase = sh('python3', ['-c', devProbe, edited], { WORK_RUN_BASELINE: outerTree })
  expect(withBase.status, withBase.stdout + withBase.stderr).toBe(0)
  const withBaseData = JSON.parse(withBase.stdout)
  expect(withBaseData.added).toEqual([2])
  expect(withBaseData.hunks).toHaveLength(1)
  expect(withBaseData.hunks[0].added).toEqual([[2, '// one added line']])

  const noBase = sh('python3', ['-c', devProbe, edited], { WORK_RUN_BASELINE: '' })
  expect(noBase.status, noBase.stdout + noBase.stderr).toBe(0)
  const noBaseData = JSON.parse(noBase.stdout)
  expect(noBaseData.added).toEqual([])
  expect(noBaseData.hunks).toEqual([])

  // A violating committed line on line 3 is caught while line 1 (pre-existing) stays ignored
  const badLine = "it." + "only('committed-bug', () => {})\n"
  writeFileSync(edited, preLine + '// one added line\n' + badLine)
  expect(gitIn(wt, 'add', '-A').status).toBe(0)
  expect(gitIn(wt, 'commit', '-qm', 'row violating commit').status).toBe(0)
  const bad = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(bad.stdout).toContain('diff-scan: 2 added line(s) examined')
  expect(bad.stdout).toContain('src/existing.test.ts:3: focused-or-skipped-test')
  expect(bad.stdout).not.toContain('src/existing.test.ts:1:')
}, 720_000)

test('unrelated nested git repo has no merge-base with outer HEAD and falls back to its own HEAD', () => {
  const p = project()
  const preLine = "test." + "only('preexisting', () => {})\n"
  const sub = join(p, 'unrelated-sub')
  mkdirSync(sub, { recursive: true })
  expect(gitIn(sub, 'init', '-q').status).toBe(0)
  expect(gitIn(sub, 'config', 'user.email', 't@t').status).toBe(0)
  expect(gitIn(sub, 'config', 'user.name', 't').status).toBe(0)
  put(sub, { 'src/sub.test.ts': preLine })
  expect(gitIn(sub, 'add', '-A').status).toBe(0)
  expect(gitIn(sub, 'commit', '-qm', 'sub init').status).toBe(0)

  const meta = mkTmp('wfc-unrelated-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const edited = join(sub, 'src', 'sub.test.ts')
  writeFileSync(edited, preLine + '// uncommitted line in unrelated repo\n')
  writeLogWithEdit(log, edited)

  const r = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(r.stdout).toContain('nested worktree unrelated-sub judged against own HEAD')
  expect(r.stdout).not.toContain('focused-or-skipped-test')
})

test('worktree branched from an unpushed local branch is judged against its creation commit, not merge-base with outer HEAD', () => {
  const p = project()
  const preLine = "test." + "only('from-local-base', () => {})\n"
  put(p, { '.gitignore': '.claude/worktrees/\n' })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'base').status).toBe(0)
  const outerBranch = gitIn(p, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim()

  // Create an unpushed local branch ahead of outer HEAD carrying a pre-existing violation
  expect(gitIn(p, 'checkout', '-q', '-b', 'local-base').status).toBe(0)
  put(p, { 'src/base.test.ts': preLine })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'local base commit').status).toBe(0)
  const localBaseHead = gitIn(p, 'rev-parse', 'HEAD').stdout.trim()
  expect(gitIn(p, 'checkout', '-q', outerBranch).status).toBe(0)

  const meta = mkTmp('wfc-wt-local-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const wt = join(p, '.claude', 'worktrees', 'from-local')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'from-local', wt, 'local-base').status).toBe(0)
  const edited = join(wt, 'src', 'base.test.ts')

  // Clean committed addition on top of local-base: line 1 (from local-base) must NOT be flagged
  writeFileSync(edited, preLine + '// clean line added by row\n')
  expect(gitIn(wt, 'add', '-A').status).toBe(0)
  expect(gitIn(wt, 'commit', '-qm', 'row clean commit').status).toBe(0)
  writeLogWithEdit(log, edited)

  const clean = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(clean.status, clean.stdout + clean.stderr).toBe(0)
  expect(clean.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(clean.stdout).toContain(`nested worktree from-local judged against creation commit ${localBaseHead.slice(0, 8)}`)
  expect(clean.stdout).not.toContain('focused-or-skipped-test')

  // Violating committed line added on top of local-base IS flagged (line 3), line 1 still ignored
  const badLine = "it." + "only('row-bug', () => {})\n"
  writeFileSync(edited, preLine + '// clean line added by row\n' + badLine)
  expect(gitIn(wt, 'add', '-A').status).toBe(0)
  expect(gitIn(wt, 'commit', '-qm', 'row bad commit').status).toBe(0)

  const bad = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(bad.stdout).toContain('diff-scan: 2 added line(s) examined')
  expect(bad.stdout).toContain('src/base.test.ts:3: focused-or-skipped-test')
  expect(bad.stdout).not.toContain('src/base.test.ts:1:')
}, 720_000)

test('workflow-check ignores nested worktrees absent from the row log and scans ones named in the log', () => {
  const p = project()
  put(p, { '.gitignore': '.claude/worktrees/\n' })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'base').status).toBe(0)

  const meta = mkTmp('wfc-wt-own-')
  const stamp = join(meta, 'row.stamp')
  const emptyLog = join(meta, 'empty.log')
  const ownedLog = join(meta, 'owned.log')
  writeFileSync(stamp, '')
  writeFileSync(emptyLog, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const wt = join(p, '.claude', 'worktrees', 'other-row')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'other-row', wt).status).toBe(0)
  const badFile = join(wt, 'src', 'bad.test.ts')
  mkdirSync(dirname(badFile), { recursive: true })
  writeFileSync(badFile, "it." + "only('other-row-bug', () => {})\n")

  // Not named in log (even if passed via --expect): pruned as unowned
  const ignored = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', emptyLog, '--expect', badFile, '--constraints-only'])
  expect(ignored.status, ignored.stdout + ignored.stderr).toBe(0)
  expect(ignored.stdout).not.toContain('focused-or-skipped-test')

  // Named in log: scanned and flagged
  writeLogWithEdit(ownedLog, badFile)
  const caught = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', ownedLog, '--constraints-only'])
  expect(caught.status, caught.stdout + caught.stderr).toBe(1)
  expect(caught.stdout).toContain('src/bad.test.ts:1: focused-or-skipped-test')
}, 600_000)

test('workflow-check falls back to merge-base when a nested worktree reflog is missing', () => {
  const p = project()
  const preLine = "test." + "only('preexisting', () => {})\n"
  put(p, {
    '.gitignore': '.claude/worktrees/\n',
    'src/existing.test.ts': preLine,
  })
  expect(gitIn(p, 'add', '-A').status).toBe(0)
  expect(gitIn(p, 'commit', '-qm', 'base').status).toBe(0)
  const outerHead = gitIn(p, 'rev-parse', 'HEAD').stdout.trim()

  const meta = mkTmp('wfc-wt-noreflog-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  const wt = join(p, '.claude', 'worktrees', 'no-reflog')
  expect(gitIn(p, 'worktree', 'add', '-q', '-b', 'no-reflog', wt).status).toBe(0)
  const edited = join(wt, 'src', 'existing.test.ts')
  writeFileSync(edited, preLine + '// clean line\n')
  expect(gitIn(wt, 'add', '-A').status).toBe(0)
  expect(gitIn(wt, 'commit', '-qm', 'row commit').status).toBe(0)
  // Remove reflogs to force merge-base fallback
  expect(sh('rm', ['-rf', join(p, '.git', 'logs')]).status).toBe(0)
  writeLogWithEdit(log, edited)

  const r = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--constraints-only'])
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(r.stdout).toContain(`nested worktree no-reflog judged against merge-base ${outerHead.slice(0, 8)}`)
  expect(r.stdout).not.toContain('focused-or-skipped-test')
}, 600_000)

test('workflow-check mtime walk charges a row only with files or ancestor dirs its log names', () => {
  const p = project()
  const meta = mkTmp('wfc-mtime-attr-')
  const stamp = join(meta, 'row.stamp')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)

  put(p, {
    'a/clean.ts': 'export const a = 1\n',
    'b/bad.test.ts': 'it.' + "only('sibling-bug', () => {})\n",
  })

  // (a) sibling dirs a/ and b/ both newer than stamp; log names only a/ -> only a/ examined, b/ ignored
  const logA = join(meta, 'only-a.log')
  writeFileSync(logA, JSON.stringify({ type: 'result', result: 'wrote output under a/' }) + '\n')
  const onlyA = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', logA, '--constraints-only'])
  expect(onlyA.status, onlyA.stdout + onlyA.stderr).toBe(0)
  expect(onlyA.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(onlyA.stdout).not.toContain('focused-or-skipped-test')
  expect(onlyA.stdout).not.toContain('b/bad.test.ts')

  // (b) log naming a file directly -> kept
  const logFile = join(meta, 'direct-file.log')
  writeFileSync(logFile, JSON.stringify({ type: 'result', result: 'updated b/bad.test.ts' }) + '\n')
  const direct = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', logFile, '--constraints-only'])
  expect(direct.status, direct.stdout + direct.stderr).toBe(1)
  expect(direct.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(direct.stdout).toContain('b/bad.test.ts:1: focused-or-skipped-test')

  // (c) no log (missing or empty) -> both kept (unchanged behaviour)
  const missingLog = join(meta, 'missing.log')
  const noLog = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', missingLog, '--constraints-only'])
  expect(noLog.status, noLog.stdout + noLog.stderr).toBe(1)
  expect(noLog.stdout).toContain('diff-scan: 2 added line(s) examined')
  expect(noLog.stdout).toContain('b/bad.test.ts:1: focused-or-skipped-test')

  const emptyLog = join(meta, 'empty.log')
  writeFileSync(emptyLog, '')
  const emptyRes = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', emptyLog, '--constraints-only'])
  expect(emptyRes.status, emptyRes.stdout + emptyRes.stderr).toBe(1)
  expect(emptyRes.stdout).toContain('diff-scan: 2 added line(s) examined')
  expect(emptyRes.stdout).toContain('b/bad.test.ts:1: focused-or-skipped-test')

  // Nested shared parent (scratch/row1/ vs scratch/row2/): naming scratch/row1/ must not match scratch/row2/ via shared ancestor scratch/
  put(p, {
    'scratch/row1/clean.ts': 'export const r1 = 1\n',
    'scratch/row2/bad.test.ts': 'it.' + "only('nested-sibling-bug', () => {})\n",
  })
  const logRow1 = join(meta, 'row1.log')
  writeFileSync(logRow1, JSON.stringify({ type: 'result', result: 'wrote scratch/row1/' }) + '\n')
  const nestedRes = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', logRow1, '--constraints-only'])
  expect(nestedRes.status, nestedRes.stdout + nestedRes.stderr).toBe(0)
  expect(nestedRes.stdout).toContain('diff-scan: 1 added line(s) examined')
  expect(nestedRes.stdout).not.toContain('scratch/row2/bad.test.ts')
}, 600_000)




test('a farmed row is gated only on files under --cwd: a logged write and an --expect outside it are dropped', () => {
  const p = project()
  const meta = mkTmp('wfc-outside-')
  const stamp = join(meta, 'row.stamp')
  const log = join(meta, 'row.log')
  const outsideWrite = join(meta, 'logged-write.md')
  const outsideExpect = join(meta, 'letter-report.md')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 5_000)
  utimesSync(stamp, past, past)
  put(p, { 'ok.md': 'clean in-tree file\n' })
  writeFileSync(outsideWrite, 'VIOLATION logged\n')
  writeFileSync(outsideExpect, 'VIOLATION expected\n')
  const edit = (f: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: f } }] } })
  writeFileSync(log, [outsideWrite, join(p, 'ok.md')].map(f => JSON.stringify(edit(f))).join('\n') + '\n')
  const recorder = plug({
    'checks/dev/constraints/stubscan.py': [
      'import sys',
      'files = sys.argv[sys.argv.index("--files") + 1:]',
      'print(f"stubscan: {len(files)} file(s) examined")',
      'bad = [f for f in files if "VIOLATION" in open(f).read()]',
      'for f in bad: print(f"{f}:1: stub-violation outside the project")',
      'for f in files: print(f"warning: saw {f}")',
      'sys.exit(1 if bad else 0)',
    ].join('\n') + '\n',
  })
  const r = wcheck(['dev', '--cwd', p, '--stamp', stamp, '--log', log, '--expect', outsideExpect, '--constraints-only'], { WORKFLOW_CHECKS_PATH: recorder })
  expect(r.stdout + r.stderr).not.toContain('letter-report.md')
  expect(r.stdout + r.stderr).not.toContain('logged-write.md')
  expect(r.stdout).toContain('stubscan: 1 file(s) examined')
  expect(r.stdout).toContain('ok.md')
  expect(r.status, r.stdout + r.stderr).toBe(0)
})
