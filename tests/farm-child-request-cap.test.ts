import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { hermeticEnv } from './helpers/hermetic-env'

const ROOT = dirname(import.meta.dir)
const FARM = join(ROOT, 'skills', 'farm-out', 'scripts', 'farm.sh')

const CLAUDE_CODE_STUB = [
  '#!/usr/bin/env bash',
  'cat > "$STUB_PROMPT_FILE"',
  'printf \'{"type":"result","result":"done"}\\n\'',
  '',
].join('\n')

const scratch: string[] = []
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })))

function workdir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `${prefix}-`))
  scratch.push(d)
  return d
}

function extractChildStanding(src: string): string {
  const m = src.match(/^CHILD_STANDING='[^']*'/m)
  expect(m, 'CHILD_STANDING block not found in farm.sh').not.toBeNull()
  return m![0]
}

describe('farm.sh child request cap notice', () => {
  test('appends the request cap paragraph using FARM_MAX_TURNS to the child prompt', () => {
    const d = workdir('child-req-cap')
    const agentCwd = join(d, 'agentcwd')
    const bin = join(d, 'bin')
    mkdirSync(agentCwd, { recursive: true })
    mkdirSync(bin, { recursive: true })

    const promptFile = join(d, 'prompt.txt')
    const wrapper = join(bin, 'claude-code')
    writeFileSync(wrapper, CLAUDE_CODE_STUB)
    chmodSync(wrapper, 0o755)

    const tasks = join(d, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 't1', workflow: 'none', prompt: 'ROW-PROMPT-SENTINEL' }]))

    const r = spawnSync('bash', [FARM, '--provider', 'claude', '--tasks', tasks, '--cwd', agentCwd], {
      encoding: 'utf8',
      cwd: d,
      timeout: 120_000,
      env: hermeticEnv(d, {
        PATH: `${bin}:${process.env.PATH}`,
        FARM_OUT_CHILD: '1',
        FARM_MAX_TURNS: '40',
        STUB_PROMPT_FILE: promptFile,
      }),
    })

    expect(existsSync(promptFile), `farm.sh never invoked the wrapper; stderr: ${r.stderr}`).toBe(true)
    const p = readFileSync(promptFile, 'utf8')
    expect(p).toContain('ROW-PROMPT-SENTINEL')
    expect(p).toContain('stopped after 40 model requests')
  }, 120_000)

  test('CHILD_STANDING block in farm.sh is byte-identical to HEAD', () => {
    const head = spawnSync('git', ['show', 'HEAD:skills/farm-out/scripts/farm.sh'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(head.status, head.stderr).toBe(0)

    const workingSrc = readFileSync(FARM, 'utf8')
    expect(extractChildStanding(workingSrc)).toBe(extractChildStanding(head.stdout))
  }, 30_000)
})
