import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARDS, TOOLS, payloadFor, runGuards } from "../hooks/guards/mod.ts";
import { HERMETIC_ENV } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";
import type { GuardIO } from "../hooks/guards/core.ts";

describe("routing", () => {
  const mkTmp = useTmp()

  /**
   * farm.sh routes each row through route.ts when no --provider is given, and appends one outcome
   * line per row (plus `--verdict` lines) to $FARM_OUTCOMES.
   *
   * The three wrappers are stubs that log their argv and print a canned result, so nothing reaches a
   * provider. Routing makes no Decisions call; the dead port is there to keep it that way.
   */

  const FARM = join(import.meta.dir, '..', 'skills', 'farm-out', 'scripts', 'farm.sh')
  const FIXTURE = join(import.meta.dir, 'fixtures', 'routing', 'table.json')
  const DEAD = 'http://127.0.0.1:1/'
  const KINDS = ['script', 'judgement', 'review', 'bulk', 'vision']

  type Rig = { root: string; agentCwd: string; argvLog: string; outcomes: string; env: Record<string, string> }

  function rig(): Rig {
    const root = mkTmp('farm-routing-')
    const agentCwd = join(root, 'agentcwd')
    const bin = join(root, 'bin')
    mkdirSync(agentCwd); mkdirSync(bin)
    const argvLog = join(root, 'argv.d')
    mkdirSync(argvLog)
    for (const w of ['claude-code', 'gemini-code', 'codex-code']) {
      writeFileSync(join(bin, w),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$(basename "$0") $*" > "$(mktemp "${argvLog}/inv.XXXXXX")"\nprintf '{"type":"result","result":"done"}\\n'\n`)
      chmodSync(join(bin, w), 0o755)
    }
    const outcomes = join(root, 'outcomes.jsonl')
    const { ROUTING_TABLE: _t, WORK_HOLD_DECISIONS_MODEL: _m, ...base } = HERMETIC_ENV as Record<string, string>
    const env = {
      ...base,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: root,
      FARM_OUT_CHILD: '1',
      ROUTING_TABLE: FIXTURE,
      FARM_OUTCOMES: outcomes,
      WORK_HOLD_DECISIONS_URL: DEAD,
      WORK_HOLD_JUDGE_TOKEN: 'test-token',
      FARM_TASK_BUDGET: '4000000', FARM_RUN_BUDGET: '20000000',
      FARM_TASK_ESTIMATE: '750000', FARM_BUDGET_OVERRIDE: '0',
    }
    return { root, agentCwd, argvLog, outcomes, env }
  }

  async function farm(r: Rig, args: string[], env: Record<string, string> = {}) {
    const p = Bun.spawn(['bash', FARM, ...args], {
      cwd: r.root, env: { ...r.env, ...env }, stdout: 'pipe', stderr: 'pipe',
    })
    const killer = setTimeout(() => p.kill(), 25_000)
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    clearTimeout(killer)
    return { code, stdout, stderr }
  }

  async function runRows(r: Rig, rows: Record<string, unknown>[], extra: string[] = [], env: Record<string, string> = {}) {
    const tasks = join(r.root, `tasks-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(tasks, JSON.stringify(rows))
    return farm(r, [...extra, '--tasks', tasks, '--cwd', r.agentCwd], env)
  }

  /** One entry per wrapper invocation: `<wrapper> <argv...>`. */
  function invocations(r: Rig): string[] {
    return readdirSync(r.argvLog).sort().map(f => readFileSync(join(r.argvLog, f), 'utf8').trim()).filter(Boolean)
  }

  function lines(r: Rig): any[] {
    if (!existsSync(r.outcomes)) return []
    return readFileSync(r.outcomes, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  }
  const rowLines = (r: Rig) => lines(r).filter(l => l.type === 'row')

  function modelOf(inv: string): string | null {
    const m = inv.match(/--model (\S+)/)
    return m ? m[1] : null
  }

  test('1. a script row runs on claude-code --model claude-sonnet-5-5 and writes one full row line', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'scr', workflow: 'none', prompt: 'do the thing', kind: 'script' }])
    expect(res.code).toBe(0)
    const inv = invocations(r)
    expect(inv).toHaveLength(1)
    expect(inv[0].startsWith('claude-code ')).toBe(true)
    expect(modelOf(inv[0])).toBe('claude-sonnet-5-5')

    const rows = rowLines(r)
    expect(rows).toHaveLength(1)
    const o = rows[0]
    expect(typeof o.rowId).toBe('string')
    expect(o.rowId.length).toBeGreaterThan(0)
    expect(o.label).toBe('scr')
    expect(o.kind).toBe('script')
    expect(o.route.source).toBe('table')
    expect(o.route.provider).toBe('claude')
    expect(o.route.model).toBe('claude-sonnet-5-5')
    expect(o.promptSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(o.promptLength).toBe('do the thing'.length)
    for (const k of ['exit', 'ok', 'missing', 'toolCalls', 'models', 'ts']) expect(o).toHaveProperty(k)
    expect(o).not.toHaveProperty('shadow')
    expect(o.exit).toBe(0)
    expect(o.ok).toBe(true)
  }, 30_000)

  test('2. a bulk row runs on gemini-code --model gemini-3.7-flash-high', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'blk', workflow: 'none', prompt: 'p', kind: 'bulk' }])
    expect(res.code).toBe(0)
    const inv = invocations(r)
    expect(inv).toHaveLength(1)
    expect(inv[0].startsWith('gemini-code ')).toBe(true)
    expect(modelOf(inv[0])).toBe('gemini-3.7-flash-high')
    expect(rowLines(r)[0]?.route?.provider).toBe('gemini')
  }, 30_000)

  test('3. a row with no kind, provider or model exits 2, names the kinds, runs nothing, logs nothing', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'bare', workflow: 'none', prompt: 'p' }])
    for (const k of KINDS) expect(res.stderr).toContain(k)
    expect(res.code).toBe(2)
    expect(invocations(r)).toEqual([])
    expect(rowLines(r)).toEqual([])
  }, 30_000)

  test('4. an explicit codex provider and model run on codex-code with that model, source explicit', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'exp', workflow: 'none', prompt: 'p', provider: 'codex', model: 'gpt-5.6-luna' }])
    expect(res.code).toBe(0)
    const inv = invocations(r)
    expect(inv).toHaveLength(1)
    expect(inv[0].startsWith('codex-code ')).toBe(true)
    expect(modelOf(inv[0])).toBe('gpt-5.6-luna')
    const o = rowLines(r)[0]
    expect(o?.route?.source).toBe('explicit')
    expect(o?.route?.provider).toBe('codex')
  }, 30_000)

  test('5. legacy --provider gemini with no kind runs gemini-code with no --model, source flag', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'leg', workflow: 'none', prompt: 'p' }], ['--provider', 'gemini'])
    expect(res.code).toBe(0)
    const inv = invocations(r)
    expect(inv).toHaveLength(1)
    expect(inv[0].startsWith('gemini-code ')).toBe(true)
    expect(modelOf(inv[0])).toBeNull()
    const o = rowLines(r)[0]
    expect(o?.route?.source).toBe('flag')
    expect(o?.route?.provider).toBe('gemini')
  }, 30_000)

  test('6. two rows of different kinds each run on their own wrapper, two row lines, distinct rowIds', async () => {
    const r = rig()
    const res = await runRows(r, [
      { label: 'a-script', workflow: 'none', prompt: 'p1', kind: 'script' },
      { label: 'b-bulk', workflow: 'none', prompt: 'p2', kind: 'bulk' },
    ])
    expect(res.code).toBe(0)
    const wrappers = invocations(r).map(i => i.split(' ')[0]).sort()
    expect(wrappers).toEqual(['claude-code', 'gemini-code'])
    const rows = rowLines(r)
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map(o => o.rowId)).size).toBe(2)
    const byLabel = Object.fromEntries(rows.map(o => [o.label, o]))
    expect(byLabel['a-script'].route.provider).toBe('claude')
    expect(byLabel['b-bulk'].route.provider).toBe('gemini')
  }, 30_000)

  test('7. stderr announces each row as `farm: ROW <label> <rowId>` with the outcome rowId', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'announced', workflow: 'none', prompt: 'p', kind: 'review' }])
    expect(res.code).toBe(0)
    const o = rowLines(r)[0]
    expect(o).toBeDefined()
    expect(res.stderr).toContain(`farm: ROW announced ${o.rowId}`)
  }, 30_000)

  test('8. a routed row runs on the table pick, and an ok row gets no automatic verdict', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'plain', workflow: 'none', prompt: 'p', kind: 'judgement' }])
    expect(res.code).toBe(0)
    const inv = invocations(r)
    expect(inv).toHaveLength(1)
    expect(modelOf(inv[0])).toBe('claude-opus-5-5')
    const o = rowLines(r)[0]
    expect(o?.route?.source).toBe('table')
    expect(lines(r).filter(l => l.type === 'verdict')).toHaveLength(0)
  }, 30_000)

  test('9. the prompt text never appears in outcomes.jsonl', async () => {
    const r = rig()
    const secret = 'PELICAN-ORBIT-4417 rewrite the ledger reconciler'
    const res = await runRows(r, [{ label: 'secret', workflow: 'none', prompt: secret, kind: 'script' }])
    expect(res.code).toBe(0)
    expect(rowLines(r)).toHaveLength(1)        // a row line must exist for its absence of the prompt to mean anything
    const text = readFileSync(r.outcomes, 'utf8')
    expect(text).not.toContain('PELICAN-ORBIT-4417')
    expect(text).not.toContain('ledger reconciler')
  }, 30_000)

  test('10a. --verdict <rowId> correct appends a verdict line and runs no wrapper', async () => {
    const r = rig()
    await runRows(r, [{ label: 'judged', workflow: 'none', prompt: 'p', kind: 'script' }])
    const o = rowLines(r)[0]
    expect(o).toBeDefined()
    const before = invocations(r).length
    const res = await farm(r, ['--verdict', o.rowId, 'correct', 'looked right'])
    expect(res.code).toBe(0)
    const v = lines(r).filter(l => l.type === 'verdict')
    expect(v).toHaveLength(1)
    expect(v[0].rowId).toBe(o.rowId)
    expect(v[0].verdict).toBe('correct')
    expect(v[0].why).toBe('looked right')
    expect(typeof v[0].ts).toBe('string')
    expect(invocations(r).length).toBe(before)
  }, 30_000)

  test('10b. --verdict with a verdict other than correct|wrong exits 2 and appends nothing', async () => {
    const r = rig()
    await runRows(r, [{ label: 'judged', workflow: 'none', prompt: 'p', kind: 'script' }])
    const o = rowLines(r)[0]
    expect(o).toBeDefined()                     // the refusal must be about `maybe`, not a missing row
    const before = readFileSync(r.outcomes, 'utf8')
    const res = await farm(r, ['--verdict', o.rowId, 'maybe', 'unsure'])
    expect(res.code).toBe(2)
    expect(readFileSync(r.outcomes, 'utf8')).toBe(before)
  }, 30_000)

  test('10c. --verdict on an unknown rowId exits 2, appends nothing, runs no wrapper', async () => {
    const r = rig()
    await runRows(r, [{ label: 'judged', workflow: 'none', prompt: 'p', kind: 'script' }])
    expect(rowLines(r)).toHaveLength(1)        // a known row exists, so the refusal is about the id
    const before = readFileSync(r.outcomes, 'utf8')
    const nInv = invocations(r).length
    const res = await farm(r, ['--verdict', 'no-such-row-id', 'wrong', 'bad output'])
    expect(res.code).toBe(2)
    expect(readFileSync(r.outcomes, 'utf8')).toBe(before)
    expect(invocations(r).length).toBe(nInv)
  }, 30_000)

  test('11a. a row whose expect artifact is missing gets an automatic wrong verdict naming it', async () => {
    const r = rig()
    const res = await runRows(r, [{ label: 'noart', workflow: 'none', prompt: 'p', kind: 'script', expect: ['out/never.md'] }])
    expect(res.code).toBe(1)
    const o = rowLines(r)[0]
    expect(o.missing).toEqual(['out/never.md'])
    const v = lines(r).filter(l => l.type === 'verdict')
    expect(v).toHaveLength(1)
    expect(v[0]).toMatchObject({
      rowId: o.rowId, verdict: 'wrong', auto: true, checks: ['expect-missing'], kind: 'script', model: 'claude-sonnet-5-5',
    })
    expect(v[0].why).toContain('expect missing: out/never.md')
    expect(v[0].why).toContain('[script/claude-sonnet-5-5]')
  }, 30_000)

  test('11b. a row whose child ends with no result event (GONE) gets an automatic wrong verdict', async () => {
    const r = rig()
    writeFileSync(join(r.root, 'bin', 'claude-code'), '#!/usr/bin/env bash\nexit 137\n')
    const res = await runRows(r, [{ label: 'died', workflow: 'none', prompt: 'p', kind: 'script' }])
    expect(res.code).toBe(1)
    const o = rowLines(r)[0]
    const v = lines(r).filter(l => l.type === 'verdict')
    expect(v).toHaveLength(1)
    expect(v[0]).toMatchObject({ rowId: o.rowId, verdict: 'wrong', auto: true, checks: ['gone'] })
    expect(v[0].why).toContain('GONE')
  }, 30_000)

  test('11c. a hand --verdict after an automatic one is appended, never refused', async () => {
    const r = rig()
    await runRows(r, [{ label: 'noart', workflow: 'none', prompt: 'p', kind: 'script', expect: ['out/never.md'] }])
    const o = rowLines(r)[0]
    const res = await farm(r, ['--verdict', o.rowId, 'correct', 'artifact was written elsewhere and checked'])
    expect(res.code).toBe(0)
    expect(lines(r).filter(l => l.type === 'verdict').map(l => l.verdict)).toEqual(['wrong', 'correct'])
  }, 30_000)
});

describe("routing guard", () => {
  function mkIO(vars: Record<string, string> = {}): GuardIO {
    const none = async () => null
    return {
      env: ((n: string) => vars[n]) as GuardIO['env'],
      cwd: '/tmp',
      pluginRoot: '/tmp',
      osTmpdir: '/tmp',
      fallbackKey: 'farm-routing-test',
      nowMs: () => 1_700_000_000_000,
      stat: none,
      read: none,
      list: none,
      write: async () => {},
      append: async () => {},
    }
  }

  async function run(tool: string, input: Record<string, unknown>, vars: Record<string, string> = {}) {
    const payload = payloadFor({ tool, ...input }, 'PreToolUse', 'sid', '/tmp')
    return runGuards(GUARDS, 'PreToolUse', tool, payload, mkIO(vars))
  }

  describe('farm-routing guard', () => {
    test('TOOLS contains Agent, Task and Workflow', () => {
      for (const t of ['Agent', 'Task', 'Workflow']) expect(TOOLS).toContain(t)
    })

    test('Agent general-purpose is denied with farm.sh and --expect in the reason', async () => {
      const r = await run('Agent', { subagent_type: 'general-purpose', prompt: 'x' })
      expect(r.deny).toBeDefined()
      expect(r.deny).toContain('skills/farm-out/scripts/farm.sh')
      expect(r.deny).toContain('--expect')
    })

    test('Agent with no subagent_type is denied', async () => {
      const r = await run('Agent', { prompt: 'x' })
      expect(r.deny).toBeDefined()
      expect(r.deny).toContain('farm.sh')
    })

    test.each(['Explore', 'Plan', 'librarian', 'workflows:x', 'plugin-dev:x', 'codex:rescue', 'statusline-setup'])(
      'Agent %s is allowed',
      async type => {
        const r = await run('Agent', { subagent_type: type, prompt: 'x' })
        expect(r.deny).toBeUndefined()
      },
    )

    // The harness offers web-fetch as the WebFetch stand-in for sessions without that tool, and
    // calls using it ordinary tool use; denying it pushed sessions to raw curl dumps.
    test('Agent web-fetch is allowed, as the WebFetch stand-in', async () => {
      const r = await run('Agent', { subagent_type: 'web-fetch', prompt: 'read https://example.com' })
      expect(r.deny).toBeUndefined()
    })

    test('Agent web-fetch-ish near miss is still denied', async () => {
      expect((await run('Agent', { subagent_type: 'web-fetcher', prompt: 'x' })).deny).toBeDefined()
    })

    test('Task general-purpose is denied', async () => {
      const r = await run('Task', { subagent_type: 'general-purpose', prompt: 'x' })
      expect(r.deny).toBeDefined()
    })

    test('Workflow is denied with farm.sh in the reason', async () => {
      const r = await run('Workflow', { script: 'x' })
      expect(r.deny).toBeDefined()
      expect(r.deny).toContain('farm.sh')
    })

    test('FARM_OUT_CHILD=1 allows Agent general-purpose and Workflow', async () => {
      const v = { FARM_OUT_CHILD: '1' }
      expect((await run('Agent', { subagent_type: 'general-purpose', prompt: 'x' }, v)).deny).toBeUndefined()
      expect((await run('Workflow', { script: 'x' }, v)).deny).toBeUndefined()
    })

    test('WORKFLOWS_AGENT_TOOL=allow allows Agent general-purpose and Workflow', async () => {
      const v = { WORKFLOWS_AGENT_TOOL: 'allow' }
      expect((await run('Agent', { subagent_type: 'general-purpose', prompt: 'x' }, v)).deny).toBeUndefined()
      expect((await run('Workflow', { script: 'x' }, v)).deny).toBeUndefined()
    })

    test('FARM_OUT_CHILD=0 does not exempt: Agent general-purpose still denied', async () => {
      const r = await run('Agent', { subagent_type: 'general-purpose', prompt: 'x' }, { FARM_OUT_CHILD: '0' })
      expect(r.deny).toBeDefined()
    })

    test('Read is not denied by the farm-routing guard', async () => {
      const r = await run('Read', { file_path: '/x' })
      expect(r.deny ?? '').not.toContain('farm.sh')
    })
  })
});
