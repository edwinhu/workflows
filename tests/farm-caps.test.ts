import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hermeticEnv } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120000);

describe("caps", () => {
  /**
   * farm.sh caps: the child is told BOTH caps the watchdog enforces, and a row the watchdog stops is
   * reported as capped, naming which cap fired, in the DONE line, the row JSON and the outcomes row.
   */

  const mkTmp = useTmp()
  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')

  // Saves its prompt, emits three assistant messages (input 10, output 50 each => W 260 apiece),
  // then sleeps so only the watchdog can end it (unless STUB_FINISH=1).
  const STUB = [
    '#!/usr/bin/env bash',
    'cat > "$STUB_PROMPT_FILE"',
    'for i in 1 2 3; do',
    '  printf \'{"type":"assistant","message":{"id":"m%s","model":"stub","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"output_tokens":50}}}\\n\' "$i"',
    'done',
    'if [ "${STUB_FINISH:-0}" = "1" ]; then printf \'{"type":"result","result":"done"}\\n\'; exit 0; fi',
    'exec sleep 30',
    '',
  ].join('\n')

  function rig(extra: Record<string, string>) {
    const root = mkTmp('farm-caps-')
    const bin = join(root, 'bin')
    const cwd = join(root, 'cwd')
    mkdirSync(bin, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(bin, 'claude-code'), STUB)
    chmodSync(join(bin, 'claude-code'), 0o755)
    const { ROUTING_TABLE: _rt, ...baseEnv } = process.env
    const outcomes = join(root, 'farm-outcomes.jsonl')
    const promptFile = join(root, 'prompt.txt')
    const tasks = join(root, 'tasks.json')
    writeFileSync(tasks, JSON.stringify([{ label: 't1', workflow: 'none', kind: 'script', prompt: 'ROW-PROMPT' }]))
    const r = spawnSync('bash', [FARM, '--tasks', tasks, '--cwd', cwd], {
      encoding: 'utf8',
      timeout: 100_000,
      env: {
        ...baseEnv,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: root,
        FARM_OUT_CHILD: '1',
        FARM_OUTCOMES: outcomes,
        CLAUDE_CODE_SESSION_ID: '',
        STUB_PROMPT_FILE: promptFile,
        ...extra,
      },
    })
    const rows = existsSync(outcomes)
      ? readFileSync(outcomes, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === 'row')
      : []
    let results: any[] = []
    try {
      const parsed = JSON.parse(r.stdout)
      results = Array.isArray(parsed) ? parsed : [parsed]
    } catch {}
    return { r, rows, results, prompt: existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : '' }
  }

  test('caps: the child prompt names the weighted-token cap beside the request cap', () => {
    const { prompt, r } = rig({ FARM_MAX_TURNS: '40', FARM_TASK_BUDGET: '1200000', STUB_FINISH: '1' })
    expect(prompt, r.stderr).toContain('ROW-PROMPT')
    expect(prompt).toContain('40 model requests')
    expect(prompt).toContain('1200000 weighted tokens')
  })

  test('caps: a row stopped by the request cap is reported capped cap=requests, not as a plain failure', () => {
    const { r, rows, results } = rig({ FARM_MAX_TURNS: '2', FARM_TASK_BUDGET: '4000000' })
    expect(r.stderr).toMatch(/DONE t1 capped cap=requests\b/)
    expect(r.stderr).not.toMatch(/DONE t1 fail budget/)
    const res = results.find((x) => x && x.label === 't1')
    expect(res, r.stdout).toBeDefined()
    expect(res.ok).toBe(false)
    expect(res.capped).toBe('requests')
    const row = rows.find((x) => x.label === 't1')
    expect(row, JSON.stringify(rows)).toBeDefined()
    expect(row.capped).toBe('requests')
    expect(row.turns).toBe(3)
    expect(typeof row.tokensW).toBe('number')
    expect(row.effort).toBe('low')
  })

  test('caps: a row stopped by the weighted-token cap is reported capped cap=tokens', () => {
    const { r, rows, results } = rig({ FARM_MAX_TURNS: '250', FARM_TASK_BUDGET: '300' })
    expect(r.stderr).toMatch(/DONE t1 capped cap=tokens\b/)
    const res = results.find((x) => x && x.label === 't1')
    expect(res, r.stdout).toBeDefined()
    expect(res.capped).toBe('tokens')
    const row = rows.find((x) => x.label === 't1')
    expect(row, JSON.stringify(rows)).toBeDefined()
    expect(row.capped).toBe('tokens')
  })

  test('caps: a capped row\'s failure names the cap first, so the orphan and the missing expect read as its consequences', () => {
    const { r, rows, results } = rig({ FARM_MAX_TURNS: '250', FARM_TASK_BUDGET: '300' })
    const res = results.find((x) => x && x.label === 't1')
    expect(res, r.stdout).toBeDefined()
    expect(res.failure, JSON.stringify(res)).toMatch(/^capped: tokens W=\d+\/300\b/)
    const row = rows.find((x) => x.label === 't1')
    expect(row, JSON.stringify(rows)).toBeDefined()
    expect(row.failure).toMatch(/^capped: tokens W=\d+\/300\b/)
  })

  test('caps: an uncapped row carries capped null in its JSON and outcomes row', () => {
    const { r, rows, results } = rig({ FARM_MAX_TURNS: '250', FARM_TASK_BUDGET: '4000000', STUB_FINISH: '1' })
    expect(r.stderr).toMatch(/DONE t1 ok\b/)
    const res = results.find((x) => x && x.label === 't1')
    expect(res, r.stdout).toBeDefined()
    expect(res.capped).toBeNull()
    const row = rows.find((x) => x.label === 't1')
    expect(row.capped).toBeNull()
    expect(row.turns).toBe(3)
  })
});

describe("child request cap", () => {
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
});

describe("watchdog", () => {
  const mkTmp = useTmp()

  const WATCHDOG = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'watchdog.py')
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

  const msg = (id: string, text: string, out: number) => JSON.stringify({
    type: 'assistant',
    message: { id, content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: out } },
  })

  /** Run watchdog.py against a log the "child" is still writing; the child is `sleep` and exits after lifeSec. */
  async function run(log: string, steps: Array<[number, Buffer]>, lifeSec: number, budget = 0, maxTurns = 0) {
    const child = Bun.spawn(['sleep', String(lifeSec)])
    const wd = Bun.spawn(['python3', WATCHDOG, String(child.pid), log, String(budget), String(maxTurns)],
      { stdout: 'pipe', stderr: 'pipe' })
    for (const [delay, chunk] of steps) { await sleep(delay); appendFileSync(log, chunk) }
    const [out, err, code] = await Promise.all([new Response(wd.stdout).text(), new Response(wd.stderr).text(), wd.exited])
    return { out, err, code }
  }

  test('a read landing mid-UTF-8-character or mid-JSON does not crash the watchdog or lose the line', async () => {
    const log = join(mkTmp('farm-wd-'), 'stream.log')
    writeFileSync(log, '')
    const a = Buffer.from(msg('m1', 'first', 1) + '\n')
    const b = Buffer.from(msg('m2', 'em dash — and “quotes”', 2) + '\n')
    const cut = b.indexOf(0xe2) + 1            // inside the 3-byte '—'
    const jsonCut = b.indexOf(Buffer.from('"usage"')) // mid-JSON, after the dash
    const c = Buffer.from(msg('m3', 'tail', 3))  // final line, no trailing newline
    const r = await run(log, [
      [300, Buffer.concat([a, b.subarray(0, cut)])],
      [600, b.subarray(cut, jsonCut)],
      [600, Buffer.concat([b.subarray(jsonCut), c])],
    ], 3)
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    // m1: 10+5*1, m2: 10+5*2, m3: 10+5*3 (the unterminated final line is drained on exit)
    expect(JSON.parse(r.out)).toEqual({ tokensW: 15 + 20 + 25, turns: 3, budgetExceeded: false, capped: null, usage: { input_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 6 }, tools: {}, result: null })
  })

  test('the turn cap still kills the child', async () => {
    const log = join(mkTmp('farm-wd-'), 'stream.log')
    writeFileSync(log, [msg('a', 'x', 1), msg('b', 'y', 1), msg('c', 'z', 1)].join('\n') + '\n')
    const r = await run(log, [], 20, 0, 2)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).budgetExceeded).toBe(true)
    expect(JSON.parse(r.out).capped).toBe('requests')
  })

  test('the token cap kills the child and names itself', async () => {
    const log = join(mkTmp('farm-wd-'), 'stream.log')
    writeFileSync(log, [msg('a', 'x', 1), msg('b', 'y', 1)].join('\n') + '\n')
    const r = await run(log, [], 20, 20, 0)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).budgetExceeded).toBe(true)
    expect(JSON.parse(r.out).capped).toBe('tokens')
  })
});
