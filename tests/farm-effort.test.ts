import { test, expect, setDefaultTimeout } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(90_000)

const mkTmp = useTmp()

const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

// Constant stub script: reads its output path from $STUB_ARGV_FILE with no JS interpolation.
const STUB_CLAUDE = [
  '#!/usr/bin/env bash',
  'printf "%s\\n" "$@" > "$STUB_ARGV_FILE"',
  'cat >/dev/null',
  'printf "%s\\n" \'{"type":"result","result":"done"}\'',
  '',
].join('\n')

function rig() {
  const root = mkTmp('farm-effort-')
  const bin = join(root, 'bin')
  const cwd = join(root, 'cwd')
  mkdirSync(bin, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(bin, 'claude-code'), STUB_CLAUDE)
  chmodSync(join(bin, 'claude-code'), 0o755)
  const argvFile = join(root, 'argv.txt')
  const { ROUTING_TABLE: _rt, ...baseEnv } = process.env
  const env = {
    ...baseEnv,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: root,
    FARM_OUT_CHILD: '1',
    FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
    CLAUDE_CODE_SESSION_ID: '',
    STUB_ARGV_FILE: argvFile,
  }
  return { root, cwd, argvFile, env }
}

function readArgv(argvFile: string): string[] {
  return readFileSync(argvFile, 'utf8').trim().split('\n').filter(Boolean)
}

function flagValue(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null
}

test('a kind:script row passes --effort low to claude-code', () => {
  const r = rig()
  const tasks = join(r.root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't1', workflow: 'none', kind: 'script', prompt: 'run check' }]))
  const res = spawnSync('bash', [FARM, '--tasks', tasks, '--cwd', r.cwd], {
    encoding: 'utf8',
    env: r.env,
    timeout: 60_000,
  })
  expect(res.status, res.stderr).toBe(0)
  const argv = readArgv(r.argvFile)
  expect(flagValue(argv, '--effort')).toBe('low')
}, 90_000)

test('a row effort overrides the kind effort (effort:high on kind:script)', () => {
  const r = rig()
  const tasks = join(r.root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't2', workflow: 'none', kind: 'script', effort: 'high', prompt: 'run check' }]))
  const res = spawnSync('bash', [FARM, '--tasks', tasks, '--cwd', r.cwd], {
    encoding: 'utf8',
    env: r.env,
    timeout: 60_000,
  })
  expect(res.status, res.stderr).toBe(0)
  const argv = readArgv(r.argvFile)
  expect(flagValue(argv, '--effort')).toBe('high')
}, 90_000)

test('a row effort works under legacy --provider override', () => {
  const r = rig()
  const tasks = join(r.root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't3', workflow: 'none', effort: 'xhigh', prompt: 'run check' }]))
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', r.cwd], {
    encoding: 'utf8',
    env: r.env,
    timeout: 60_000,
  })
  expect(res.status, res.stderr).toBe(0)
  const argv = readArgv(r.argvFile)
  expect(flagValue(argv, '--effort')).toBe('xhigh')
}, 90_000)

test('legacy --provider override with no kind and no row effort passes no --effort', () => {
  const r = rig()
  const tasks = join(r.root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't4', workflow: 'none', prompt: 'run check' }]))
  const res = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', r.cwd], {
    encoding: 'utf8',
    env: r.env,
    timeout: 60_000,
  })
  expect(res.status, res.stderr).toBe(0)
  const argv = readArgv(r.argvFile)
  expect(argv).not.toContain('--effort')
}, 90_000)

test('an invalid row effort ("bogus") exits 2 and runs nothing', () => {
  const r = rig()
  const tasks = join(r.root, 'tasks.json')
  writeFileSync(tasks, JSON.stringify([{ label: 't5', workflow: 'none', kind: 'script', effort: 'bogus', prompt: 'run check' }]))
  const res = spawnSync('bash', [FARM, '--tasks', tasks, '--cwd', r.cwd], {
    encoding: 'utf8',
    env: r.env,
    timeout: 60_000,
  })
  expect(res.status).toBe(2)
  expect(existsSync(r.argvFile)).toBe(false)
}, 90_000)
