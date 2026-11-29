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
printf '%s\\n' '{"type":"assistant","message":{"id":"m1","model":"gemini-stub","content":[{"type":"tool_use","id":"t1","name":"Edit","input":{}}]}}'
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

  const run = (stubCmd: string) => {
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 'r', workflow: 'none', prompt: 'do work' }]))
    const res = spawnSync('bash', [FARM, '--provider', 'gemini', '--tasks', tasks, '--cwd', cwd], {
      encoding: 'utf8',
      env: { ...env, STUB_CMD: stubCmd },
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
