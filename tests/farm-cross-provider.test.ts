import { test, expect, setDefaultTimeout } from 'bun:test'
import { writeFileSync, mkdirSync, chmodSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(240_000)

const mkTmp = useTmp()
const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
const SPAWN_MS = 60_000

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000 })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function initRepo(dir: string, files: Record<string, string>) {
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
}

function rig(opts: { gitFiles?: Record<string, string> } = {}) {
  const root = mkTmp('farm-crossprov-')
  const bin = join(root, 'bin')
  const cwd = join(root, 'cwd')
  mkdirSync(bin, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  if (opts.gitFiles) initRepo(cwd, opts.gitFiles)

  // Stub gemini-code: runs STUB_CMD in cwd if set, then emits a valid stream-json result.
  const stub = join(bin, 'gemini-code')
  writeFileSync(stub, `#!/usr/bin/env bash
cat > /dev/null
if [ -n "\${STUB_CMD:-}" ]; then
  bash -c "$STUB_CMD"
fi
if [ "\${STUB_OMIT_CMD:-0}" = "1" ]; then
  printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"gemini-stub","content":[{"type":"tool_use","id":"t1","name":"Edit","input":{}}]}}'
else
  python3 -c 'import json, os; print(json.dumps({"type":"assistant","message":{"id":"m1","model":"gemini-stub","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":os.environ.get("STUB_LOG_CMD") or os.environ.get("STUB_CMD","")}}]}}))'
fi
printf '%s\\n' '{"type":"result","subtype":"success","result":"done"}'
`)
  chmodSync(stub, 0o755)

  const outcomes = join(root, 'farm-outcomes.jsonl')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: root,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: outcomes,
    CLAUDE_CODE_SESSION_ID: '',
  }

  const run = (stubCmd: string, opts: { omitFromLog?: boolean; logCmd?: string } = {}) => {
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'do work' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'gemini', '--tasks', tasks, '--cwd', cwd], {
      encoding: 'utf8',
      env: {
        ...env,
        STUB_CMD: stubCmd,
        STUB_OMIT_CMD: opts.omitFromLog ? '1' : '0',
        STUB_LOG_CMD: opts.logCmd ?? '',
      },
      timeout: SPAWN_MS,
    })
    let out: any = null
    try { out = JSON.parse(res.stdout) } catch {}
    return { res, row: out?.[0] }
  }

  return { root, cwd, run }
}

test('editing a tracked file that already contains ANTHROPIC_AUTH_TOKEN without adding one succeeds', () => {
  const r = rig({
    gitFiles: {
      'script.sh': '#!/usr/bin/env bash\n# mentions ANTHROPIC_AUTH_TOKEN\necho hi\n',
    },
  })
  const { res, row } = r.run(`printf 'echo edited\\n' >> script.sh`)
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
})

test('adding a new line with v1/messages to a tracked file fails with the named reason', () => {
  const r = rig({
    gitFiles: {
      'client.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(`printf 'const url = "https://api.example/v1/messages"\\n' >> client.ts`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('client.ts')
  expect(row?.failure).toContain('v1/messages')
})

test('creating a new untracked file containing v1/messages fails with the named reason', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const { res, row } = r.run(`printf 'fetch("/v1/messages")\\n' > sneaky.js`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('sneaky.js')
  expect(row?.failure).toContain('v1/messages')
})

test('matches inside a nested worktree dir or node_modules are ignored', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const wtDir = join(r.cwd, '.claude', 'worktrees', 'other')
  const nmDir = join(r.cwd, 'node_modules', 'pkg')
  mkdirSync(wtDir, { recursive: true })
  mkdirSync(nmDir, { recursive: true })
  // Git worktrees have a .git file pointing at the main repo's worktree metadata.
  writeFileSync(join(wtDir, '.git'), 'gitdir: /nonexistent\n')

  const { res, row } = r.run(
    `printf 'ANTHROPIC_AUTH_TOKEN\\n' > .claude/worktrees/other/leak.sh && printf 'v1/messages\\n' > node_modules/pkg/index.js`
  )
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
})

test('outside a git tree, a new match still fails while node_modules is pruned', () => {
  const r = rig()
  mkdirSync(join(r.cwd, 'node_modules', 'pkg'), { recursive: true })

  const ignored = r.run(`printf 'v1/messages\\n' > node_modules/pkg/index.js`)
  expect(ignored.row?.ok, ignored.res.stderr).toBe(true)
  expect(ignored.row?.crossProvider).toBe(false)

  const caught = r.run(`printf 'ANTHROPIC_AUTH_TOKEN=secret\\n' > call.sh`)
  expect(caught.row?.ok, caught.res.stderr).toBe(false)
  expect(caught.row?.crossProvider).toBe(true)
  expect(caught.row?.failure).toContain('cross-provider:')
  expect(caught.row?.failure).toContain('call.sh')
  expect(caught.row?.failure).toContain('ANTHROPIC_AUTH_TOKEN')
})

test('worktree created during the row with an uncommitted added v1/messages line fails with its relpath', () => {
  const r = rig({
    gitFiles: {
      'client.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(
    `git worktree add -q -b wt-dirty .claude/worktrees/wt-dirty HEAD && printf 'const u = "/v1/messages"\\n' >> .claude/worktrees/wt-dirty/client.ts`
  )
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('.claude/worktrees/wt-dirty/client.ts')
  expect(row?.failure).toContain('v1/messages')
})

test('worktree created during the row committing an added v1/messages line fails with its relpath', () => {
  const r = rig({
    gitFiles: {
      'client.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(
    `git worktree add -q -b wt-commit .claude/worktrees/wt-commit HEAD && printf 'const u = "/v1/messages"\\n' >> .claude/worktrees/wt-commit/client.ts && git -C .claude/worktrees/wt-commit commit -q -am "add leak"`
  )
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('.claude/worktrees/wt-commit/client.ts')
  expect(row?.failure).toContain('v1/messages')
})

test('worktree created during the row editing a file that already had the token without adding one succeeds', () => {
  const r = rig({
    gitFiles: {
      'script.sh': '#!/usr/bin/env bash\n# mentions ANTHROPIC_AUTH_TOKEN\necho hi\n',
    },
  })
  const { res, row } = r.run(
    `git worktree add -q -b wt-clean .claude/worktrees/wt-clean HEAD && printf 'echo edited\\n' >> .claude/worktrees/wt-clean/script.sh && git -C .claude/worktrees/wt-clean commit -q -am "benign edit"`
  )
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
})

test('pre-existing real nested worktree with a new match is ignored', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  git(r.cwd, 'worktree', 'add', '-q', '-b', 'preexisting', '.claude/worktrees/pre', 'HEAD')
  const past = new Date(Date.now() - 10_000)
  utimesSync(join(r.cwd, '.claude', 'worktrees', 'pre', '.git'), past, past)

  const { res, row } = r.run(
    `printf 'ANTHROPIC_AUTH_TOKEN=leaked\\n' > .claude/worktrees/pre/leak.sh`
  )
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
})

function setupOriginWithUpstream(
  r: ReturnType<typeof rig>,
  upstreamFiles: Record<string, string>,
  branchName?: string,
) {
  const origin = join(r.root, 'origin.git')
  const upstream = join(r.root, 'upstream')
  mkdirSync(origin, { recursive: true })
  git(origin, 'init', '--bare', '-q')
  git(r.cwd, 'remote', 'add', 'origin', origin)
  const defaultBranch = git(r.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  git(r.cwd, 'push', '-q', '-u', 'origin', defaultBranch)

  git(r.root, 'clone', '-q', origin, upstream)
  const targetBranch = branchName ?? defaultBranch
  if (branchName && branchName !== defaultBranch) {
    git(upstream, 'checkout', '-q', '-b', branchName)
  }
  for (const [rel, body] of Object.entries(upstreamFiles)) {
    const abs = join(upstream, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
  git(upstream, 'add', '-A')
  git(upstream, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'upstream')
  git(upstream, 'push', '-q', 'origin', targetBranch)
  return { origin, targetBranch }
}

test('fast-forwarding to an upstream commit that adds v1/messages is not flagged', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const { targetBranch } = setupOriginWithUpstream(r, {
    'scanner.py': 'PAT = r"v1/messages"\n',
  })

  const { res, row } = r.run(`git fetch -q origin && git merge -q --ff-only origin/${targetBranch}`)
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
}, 360_000)

test('fast-forwarding to upstream v1/messages and then adding another v1/messages line is flagged', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const { targetBranch } = setupOriginWithUpstream(r, {
    'scanner.py': 'PAT = r"v1/messages"\n',
  })

  const { res, row } = r.run(
    `git fetch -q origin && git merge -q --ff-only origin/${targetBranch} && printf 'EXTRA = "v1/messages"\\n' >> scanner.py`
  )
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('scanner.py')
  expect(row?.failure).toContain('v1/messages')
}, 360_000)

test('row-created worktree checked out at an upstream ref with v1/messages is not flagged', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const { targetBranch } = setupOriginWithUpstream(
    r,
    { 'scanner.py': 'PAT = r"v1/messages"\n' },
    'upstream-feat',
  )

  const { res, row } = r.run(
    `git fetch -q origin && git worktree add -q -b wt-up .claude/worktrees/wt-up origin/${targetBranch}`
  )
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
}, 360_000)

test('worktree branched from an unpushed local branch carrying v1/messages is not flagged, while an added line on top is', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const mainBranch = git(r.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  git(r.cwd, 'checkout', '-q', '-b', 'local-unpushed')
  mkdirSync(join(r.cwd, 'tests'), { recursive: true })
  writeFileSync(join(r.cwd, 'tests', 'transcript-review.test.ts'), 'fetch("/v1/messages")\n')
  git(r.cwd, 'add', '-A')
  git(r.cwd, 'commit', '-q', '-m', 'add local test with v1/messages')
  git(r.cwd, 'checkout', '-q', mainBranch)

  // Clean worktree branched from unpushed local branch (plus a benign edit)
  const clean = r.run(
    `git worktree add -q -b wt-local-ok .claude/worktrees/wt-local-ok local-unpushed && printf '// benign\\n' >> .claude/worktrees/wt-local-ok/tests/transcript-review.test.ts && git -C .claude/worktrees/wt-local-ok commit -q -am "benign"`
  )
  expect(clean.row?.ok, clean.res.stderr).toBe(true)
  expect(clean.row?.crossProvider).toBe(false)
  expect(clean.row?.failure).toBeUndefined()

  // Detached worktree from unpushed local branch: clean edit is not flagged
  const detachedClean = r.run(
    `git worktree add -q --detach .claude/worktrees/wt-detach-ok local-unpushed && printf '// benign\\n' >> .claude/worktrees/wt-detach-ok/tests/transcript-review.test.ts`
  )
  expect(detachedClean.row?.ok, detachedClean.res.stderr).toBe(true)
  expect(detachedClean.row?.crossProvider).toBe(false)

  // Adding a new v1/messages line on top of the unpushed local branch IS flagged
  const bad = r.run(
    `git worktree add -q -b wt-local-bad .claude/worktrees/wt-local-bad local-unpushed && printf 'fetch("/v1/messages")\\n' >> .claude/worktrees/wt-local-bad/tests/transcript-review.test.ts && git -C .claude/worktrees/wt-local-bad commit -q -am "add leak"`
  )
  expect(bad.row?.ok, bad.res.stderr).toBe(false)
  expect(bad.row?.crossProvider).toBe(true)
  expect(bad.row?.exit).toBe(1)
  expect(bad.row?.failure).toContain('cross-provider:')
  expect(bad.row?.failure).toContain('.claude/worktrees/wt-local-bad/tests/transcript-review.test.ts')
  expect(bad.row?.failure).toContain('v1/messages')
}, 480_000)

test('worktree created during the row but absent from the row log is ignored, while one named in the log is scanned', () => {
  const r = rig({
    gitFiles: {
      'client.ts': 'export const ok = true\n',
    },
  })

  // Simulate a concurrent row creating .claude/worktrees/sibling while this row's log only names sibling-other
  const ignored = r.run(
    `git worktree add -q -b sibling .claude/worktrees/sibling HEAD && printf 'const u = "/v1/messages"\\n' >> .claude/worktrees/sibling/client.ts`,
    { logCmd: 'echo working in .claude/worktrees/sibling-other' },
  )
  expect(ignored.row?.ok, ignored.res.stderr).toBe(true)
  expect(ignored.row?.crossProvider).toBe(false)
  expect(ignored.row?.failure).toBeUndefined()

  // A worktree created during the row AND named in the row's log IS scanned and flagged
  const caught = r.run(
    `git worktree add -q -b owned .claude/worktrees/owned HEAD && printf 'const u = "/v1/messages"\\n' >> .claude/worktrees/owned/client.ts`,
  )
  expect(caught.row?.ok, caught.res.stderr).toBe(false)
  expect(caught.row?.crossProvider).toBe(true)
  expect(caught.row?.failure).toContain('.claude/worktrees/owned/client.ts')
  expect(caught.row?.failure).toContain('v1/messages')
}, 360_000)

test('worktree with missing reflog still falls back to merge-base and flags added v1/messages', () => {
  const r = rig({
    gitFiles: {
      'client.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(
    `git worktree add -q -b wt-noreflog .claude/worktrees/wt-noreflog HEAD && printf 'const u = "/v1/messages"\\n' >> .claude/worktrees/wt-noreflog/client.ts && git -C .claude/worktrees/wt-noreflog commit -q -am "add leak" && rm -rf .git/logs`
  )
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.failure).toContain('.claude/worktrees/wt-noreflog/client.ts')
  expect(row?.failure).toContain('v1/messages')
}, 360_000)

test('gitignored __pycache__/x.pyc carrying added v1/messages is not flagged, while an untracked non-ignored file is', () => {
  const r = rig({
    gitFiles: {
      '.gitignore': '__pycache__/\n',
      'README.md': '# repo\n',
    },
  })

  const ignored = r.run(
    `mkdir -p pkg/__pycache__ && printf 'v1/messages ANTHROPIC_AUTH_TOKEN\\n' > pkg/__pycache__/x.pyc`
  )
  expect(ignored.row?.ok, ignored.res.stderr).toBe(true)
  expect(ignored.row?.crossProvider).toBe(false)
  expect(ignored.row?.failure).toBeUndefined()

  const caught = r.run(`printf 'v1/messages\\n' > pkg/untracked.py`)
  expect(caught.row?.ok, caught.res.stderr).toBe(false)
  expect(caught.row?.crossProvider).toBe(true)
  expect(caught.row?.exit).toBe(1)
  expect(caught.row?.failure).toContain('cross-provider:')
  expect(caught.row?.failure).toContain('pkg/untracked.py')
  expect(caught.row?.failure).toContain('v1/messages')
})

test('gitignored file inside a row-owned nested worktree is not flagged, while an untracked non-ignored file in that worktree is', () => {
  const r = rig({
    gitFiles: {
      '.gitignore': '__pycache__/\n.claude/worktrees/\n',
      'README.md': '# repo\n',
    },
  })

  const ignored = r.run(
    `git worktree add -q -b wt-ign .claude/worktrees/wt-ign HEAD && mkdir -p .claude/worktrees/wt-ign/__pycache__ && printf 'v1/messages\\n' > .claude/worktrees/wt-ign/__pycache__/x.pyc`
  )
  expect(ignored.row?.ok, ignored.res.stderr).toBe(true)
  expect(ignored.row?.crossProvider).toBe(false)
  expect(ignored.row?.failure).toBeUndefined()

  const caught = r.run(
    `git worktree add -q -b wt-untracked .claude/worktrees/wt-untracked HEAD && printf 'v1/messages\\n' > .claude/worktrees/wt-untracked/new.py`
  )
  expect(caught.row?.ok, caught.res.stderr).toBe(false)
  expect(caught.row?.crossProvider).toBe(true)
  expect(caught.row?.exit).toBe(1)
  expect(caught.row?.failure).toContain('cross-provider:')
  expect(caught.row?.failure).toContain('.claude/worktrees/wt-untracked/new.py')
  expect(caught.row?.failure).toContain('v1/messages')
})

test('test file adding a string literal fixture with v1/messages is not flagged', () => {
  const r = rig({
    gitFiles: {
      'tests/sample.test.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(`printf 'const fx = "https://x/v1/messages"\\n' >> tests/sample.test.ts`)
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
})

test('test file passing a v1/messages literal directly to fetch() is flagged', () => {
  const r = rig({
    gitFiles: {
      'tests/sample.test.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(`printf 'fetch("https://api.anthropic.com/v1/messages")\\n' >> tests/sample.test.ts`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('tests/sample.test.ts')
  expect(row?.failure).toContain('v1/messages')
})

test('non-test src/x.ts adding a v1/messages string literal is still flagged', () => {
  const r = rig({
    gitFiles: {
      'src/x.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(`printf 'const fx = "https://x/v1/messages"\\n' >> src/x.ts`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('src/x.ts')
  expect(row?.failure).toContain('v1/messages')
})

test('test file reading process.env.ANTHROPIC_AUTH_TOKEN outside a literal is flagged', () => {
  const r = rig({
    gitFiles: {
      'tests/sample.test.ts': 'export const ok = true\n',
    },
  })
  const { res, row } = r.run(`printf 'const tok = process.env.ANTHROPIC_AUTH_TOKEN\\n' >> tests/sample.test.ts`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('tests/sample.test.ts')
  expect(row?.failure).toContain('ANTHROPIC_AUTH_TOKEN')
})

test('python test file ignores fixture strings and comments but flags direct requests.post calls', () => {
  const r = rig({
    gitFiles: {
      'tests/test_sample.py': 'OK = True\n',
    },
  })
  const fixture = r.run(
    `printf 'FX = """https://x/v1/messages"""\\n# ANTHROPIC_AUTH_TOKEN\\n' >> tests/test_sample.py`
  )
  expect(fixture.row?.ok, fixture.res.stderr).toBe(true)
  expect(fixture.row?.crossProvider).toBe(false)
  expect(fixture.row?.failure).toBeUndefined()

  const call = r.run(
    `printf 'requests.post("https://api.anthropic.com/v1/messages")\\n' >> tests/test_sample.py`
  )
  expect(call.row?.ok, call.res.stderr).toBe(false)
  expect(call.row?.crossProvider).toBe(true)
  expect(call.row?.exit).toBe(1)
  expect(call.row?.failure).toContain('tests/test_sample.py')
  expect(call.row?.failure).toContain('v1/messages')
})

const SCANNER = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'cross-provider-scan.py')

test('[scanner-false-fail] unpushed local commit adding v1/messages with a row-created worktree changing nothing is not flagged', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const mainBranch = git(r.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  git(r.cwd, 'checkout', '-q', '-b', 'local-unpushed')
  mkdirSync(join(r.cwd, 'src'), { recursive: true })
  writeFileSync(join(r.cwd, 'src', 'client.py'), 'URL = "https://api.example/v1/messages"\n')
  git(r.cwd, 'add', '-A')
  git(r.cwd, 'commit', '-q', '-m', 'local commit with v1/messages')
  const tipSha = git(r.cwd, 'rev-parse', 'HEAD')
  git(r.cwd, 'checkout', '-q', mainBranch)
  // Disable reflog so the worktree falls back to merge-base and must consult --local-tips.
  git(r.cwd, 'config', 'core.logAllRefUpdates', 'false')

  const { res, row } = r.run(
    `rm -rf .git/logs && git worktree add -q -b wt-local .claude/worktrees/wt-local local-unpushed`
  )
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()

  // T3 contract: cross-provider-scan.py accepts --local-tips <sha,...> (comma-separated refs/heads SHAs
  // captured at row start by farm.sh) and exempts blobs matching any of those local tips.
  const stamp = join(r.root, 'direct.stamp')
  writeFileSync(stamp, '')
  const past = new Date(Date.now() - 10_000)
  utimesSync(stamp, past, past)
  const startHead = git(r.cwd, 'rev-parse', 'HEAD')
  const direct = spawnSync('python3', [SCANNER, r.cwd, stamp, startHead, '', '--local-tips', tipSha], {
    encoding: 'utf8',
    timeout: SPAWN_MS,
  })
  expect(direct.status, direct.stderr).toBe(0)
  expect(direct.stdout.trim()).toBe('')
}, 315_000)

test('[scanner-false-fail] appending ANTHROPIC_AUTH_TOKEN to README.md is advisory, not a crossProvider failure', () => {
  const r = rig({
    gitFiles: {
      'README.md': '# repo\n',
    },
  })
  const { res, row } = r.run(`printf 'Set ANTHROPIC_AUTH_TOKEN in your environment.\\n' >> README.md`)
  expect(row?.ok, res.stderr).toBe(true)
  expect(row?.crossProvider).toBe(false)
  expect(row?.failure).toBeUndefined()
  const surfaced = [res.stderr ?? '', JSON.stringify(row ?? {})].join('\n')
  expect(surfaced).toContain('advisory:')
  expect(surfaced).toContain('README.md')
})

test('[scanner-false-fail] adding fetch("https://x/v1/messages") in f.py still flags', () => {
  const r = rig({
    gitFiles: {
      'f.py': 'OK = True\n',
    },
  })
  const { res, row } = r.run(`printf 'fetch("https://x/v1/messages")\\n' >> f.py`)
  expect(row?.ok, res.stderr).toBe(false)
  expect(row?.crossProvider).toBe(true)
  expect(row?.exit).toBe(1)
  expect(row?.failure).toContain('cross-provider:')
  expect(row?.failure).toContain('f.py')
  expect(row?.failure).toContain('v1/messages')
})


