/**
 * Plan display guard (`hooks/guards/plan-display.ts`, `hooks/plan-display-guard.ts`) and its
 * registration in `hooks/hooks.json`.
 *
 * Run: bun test tests/plan-display-guard.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CC_LINE_MAX,
  FALLBACK_BUDGET,
  FALLBACK_LINE,
  LINE_BUDGET,
  LINE_LIMIT,
  MARK_RUN,
  MAX_PLAN_CHARS,
  planDisplayDefects,
  planDisplayGuard,
} from '../hooks/guards/plan-display.ts'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(60_000)

const mkTmp = useTmp()
const REPO = join(import.meta.dir, '..')
const HOOK = join(REPO, 'hooks/plan-display-guard.ts')
const HOOKS_JSON = join(REPO, 'hooks/hooks.json')

function runHook(payload: Record<string, unknown>, cwd = REPO) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    cwd,
  })
}

describe('planDisplayDefects', () => {
  test('exports constants mirroring Claude Code display limits', () => {
    expect(MAX_PLAN_CHARS).toBe(200_000)
    expect(CC_LINE_MAX).toBe(4096)
    expect(LINE_LIMIT).toBe(4000)
    expect(LINE_BUDGET).toBe(67_108_864)
    expect(FALLBACK_LINE).toBe(1024)
    expect(FALLBACK_BUDGET).toBe(67_108_864)
    expect(MARK_RUN).toBe(8)
  })

  test('line length thresholds: 4097 and 4001 fail naming line; 3999 passes', () => {
    const line4097 = `# Header\nshort line\n${'a'.repeat(4097)}\ntail`
    const d4097 = planDisplayDefects(line4097)
    expect(d4097.length).toBeGreaterThan(0)
    expect(d4097[0]).toContain('line 3')
    expect(d4097[0]).toContain('4097')

    const line4001 = `ok\n${'b'.repeat(4001)}`
    const d4001 = planDisplayDefects(line4001)
    expect(d4001.length).toBeGreaterThan(0)
    expect(d4001[0]).toContain('line 2')
    expect(d4001[0]).toContain('4001')

    const line3999 = 'c'.repeat(3999)
    expect(planDisplayDefects(line3999)).toEqual([])
  })

  test('normal multi-line plans pass: 300x300 and 217 lines with max 3776 (~33 KB)', () => {
    const plan300 = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(3, '0')}: ${'x'.repeat(294)}`).join('\n')
    expect(planDisplayDefects(plan300)).toEqual([])

    const lines217 = [
      'm'.repeat(3776),
      ...Array.from({ length: 216 }, (_, i) => `row-${String(i).padStart(3, '0')}: ${'y'.repeat(126)}`),
    ]
    const plan217 = lines217.join('\n')
    expect(lines217.length).toBe(217)
    expect(plan217.length).toBeGreaterThan(30_000)
    expect(plan217.length).toBeLessThan(36_000)
    expect(planDisplayDefects(plan217)).toEqual([])
  })

  test('running squared-length budget overflow (20 x 3000) and total size > 200,000 fail', () => {
    const budgetOverflow = Array.from({ length: 20 }, (_, i) => `L${String(i).padStart(2, '0')}${'z'.repeat(2997)}`).join('\n')
    const dBudget = planDisplayDefects(budgetOverflow)
    expect(dBudget.length).toBeGreaterThan(0)
    // First 7 lines consume 7 * 9M = 63M <= 67.1M; line 8 triggers fallback truncation (> 1024).
    expect(dBudget[0]).toContain('line 8')

    // 201,000 chars across short lines (200 chars each, ~1000 lines; Σlen² ≈ 40M < 67.1M)
    const oversized = Array.from({ length: 1005 }, () => 's'.repeat(200)).join('\n')
    expect(oversized.length).toBeGreaterThan(200_000)
    const dSize = planDisplayDefects(oversized)
    expect(dSize.length).toBeGreaterThan(0)
    expect(dSize.some(d => d.includes('200000') || d.includes('total'))).toBe(true)
  })

  test('literal truncation marker fails; 9 combining marks fail; 8 combining marks pass', () => {
    const withMarker = 'line 1\nhere is … [+12 graphemes] literally\nline 3'
    const dMarker = planDisplayDefects(withMarker)
    expect(dMarker.length).toBeGreaterThan(0)
    expect(dMarker[0]).toContain('line 2')

    const marks9 = `base${String.fromCharCode(0x0301).repeat(9)} end`
    const dMarks9 = planDisplayDefects(marks9)
    expect(dMarks9.length).toBeGreaterThan(0)
    expect(dMarks9[0]).toContain('line 1')

    const marks8 = `base${String.fromCharCode(0x0301).repeat(8)} end`
    expect(planDisplayDefects(marks8)).toEqual([])
  })

  test('tabs expand to 8 spaces and control/bidi chars count conservatively as 8 chars', () => {
    // 501 tabs => 4008 measured chars > 4000
    expect(planDisplayDefects('\t'.repeat(501)).length).toBeGreaterThan(0)
    // 500 tabs => 4000 measured chars <= 4000
    expect(planDisplayDefects('\t'.repeat(500))).toEqual([])
    // 3995 'a' + 1 U+202E (bidi override => 8 chars) = 4003 > 4000
    expect(planDisplayDefects(`${'a'.repeat(3995)}${String.fromCharCode(0x202e)}`).length).toBeGreaterThan(0)
  })

  test('synthetic plan with one ~5900-char task line fails; pretty-printed JSON passes', () => {
    const dispatchObj = {
      runId: '0101-sample-pipeline',
      goalTurns: 10,
      args: {
        projectDir: '/tmp/sample-repo',
        goal: 'Build and verify the sample ingestion module.',
        tasks: [
          {
            id: 'T1',
            name: 'Build sample ingestion module and contract tests',
            work: 'Implement the parser, schema validator, and fixture loader. '.repeat(40).trim(),
            writablePaths: ['src/ingest.ts', 'src/schema.ts', 'tests/ingest.test.ts'],
            acceptance: 'All unit and integration assertions pass with deterministic fixtures. '.repeat(35).trim(),
            redCommand: 'bun test tests/ingest.test.ts',
            refs: [
              'skills/dev/references/tdd.md',
              'skills/dev/references/writing-good-tests.md',
              'skills/dev/references/lens-security.md',
              'skills/dev/references/lens-performance.md',
            ],
          },
        ],
        lens: { preset: 'dev', refs: ['skills/dev/references/lens-security.md'] },
        authorityExtra: { preset: 'dev' },
      },
    }

    const oneLineTask = JSON.stringify(dispatchObj.args.tasks[0])
    expect(oneLineTask.length).toBeGreaterThan(5000)
    expect(oneLineTask.length).toBeLessThan(6500)

    const badPlan = [
      '# Sample Plan',
      '',
      '<!-- work:dispatch',
      '{',
      `  "runId": ${JSON.stringify(dispatchObj.runId)},`,
      '  "args": {',
      '    "tasks": [',
      `      ${oneLineTask}`,
      '    ]',
      '  }',
      '}',
      '-->',
    ].join('\n')

    const badDefects = planDisplayDefects(badPlan)
    expect(badDefects.length).toBeGreaterThan(0)
    expect(badDefects[0]).toContain('line 8')

    const prettyPlan = [
      '# Sample Plan',
      '',
      '<!-- work:dispatch',
      JSON.stringify(dispatchObj, null, 2),
      '-->',
    ].join('\n')
    expect(planDisplayDefects(prettyPlan)).toEqual([])
  })
})

describe('hooks/plan-display-guard.ts CLI', () => {
  test('denies ExitPlanMode when tool_input.plan has a long line', () => {
    const dir = mkTmp('plan-display-long-')
    const planPath = join(dir, 'plan.md')
    const longPlan = `# Plan\n\n${'x'.repeat(4200)}\n`
    writeFileSync(planPath, longPlan)

    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: longPlan, planFilePath: planPath },
    })

    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout.trim())
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny')
    const reason: string = parsed.hookSpecificOutput?.permissionDecisionReason ?? ''
    expect(reason.startsWith('PLAN DISPLAY GUARD:')).toBe(true)
    expect(reason).toContain('Tell Claude what to change')
    expect(reason).toContain('line 3')
    expect(reason).toContain('work:dispatch')
    expect(reason).toContain('{"preset":"ds"}')
  })

  test('allows ExitPlanMode on a clean plan (exit 0, empty stdout)', () => {
    const dir = mkTmp('plan-display-clean-')
    const planPath = join(dir, 'plan.md')
    const cleanPlan = '# Plan\n\nShort and clean.\n'
    writeFileSync(planPath, cleanPlan)

    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: cleanPlan, planFilePath: planPath },
    })

    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('')
  })

  test('denies ExitPlanMode when tool_input.plan is clean but planFilePath on disk has a long line', () => {
    const dir = mkTmp('plan-display-file-')
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, `# On Disk\n${'q'.repeat(4500)}\n`)

    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: '# Clean inline copy\n', planFilePath: planPath },
    })

    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout.trim())
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(parsed.hookSpecificOutput?.permissionDecisionReason)).toStartWith('PLAN DISPLAY GUARD:')
  })

  test('ignores non-ExitPlanMode tools (e.g. Bash) with exit 0 and empty stdout', () => {
    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi', plan: 'x'.repeat(5000) },
    })

    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('')
  })

  test('synthetic long task object in planFilePath is denied by planDisplayGuard', async () => {
    const dir = mkTmp('plan-display-guard-fn-')
    const planPath = join(dir, 'plan.md')
    const task = {
      id: 'T1',
      name: 'Sample task',
      work: 'Do the work cleanly. '.repeat(290),
      writablePaths: ['src/app.ts'],
      acceptance: 'Tests pass.',
    }
    const plan = `# Plan\n\n<!-- work:dispatch\n{"args":{"tasks":[${JSON.stringify(task)}]}}\n-->\n`
    writeFileSync(planPath, plan)

    const out = await planDisplayGuard(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'ExitPlanMode',
        tool_input: { plan, planFilePath: planPath },
      },
      {
        env: () => undefined,
        cwd: dir,
        pluginRoot: REPO,
        osTmpdir: dir,
        fallbackKey: 'test',
        nowMs: () => 0,
        stat: async () => null,
        read: async p => readFileSync(p, 'utf8'),
        list: async () => null,
        write: async () => {},
        append: async () => {},
      },
    )
    expect(out.deny).toBeDefined()
    expect(out.deny!.startsWith('PLAN DISPLAY GUARD:')).toBe(true)
  })
})

describe('hooks/hooks.json registration', () => {
  test('registers plan-display-guard.ts on PreToolUse matching ExitPlanMode before afk-answer.ts', () => {
    const cfg = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const preEntries: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> = cfg.hooks?.PreToolUse ?? []

    const planIdx = preEntries.findIndex(e =>
      (e.hooks ?? []).some(h => typeof h.command === 'string' && h.command.includes('hooks/plan-display-guard.ts')),
    )
    const afkIdx = preEntries.findIndex(e =>
      (e.hooks ?? []).some(h => typeof h.command === 'string' && h.command.includes('hooks/afk-answer.ts')),
    )

    expect(planIdx).toBeGreaterThanOrEqual(0)
    expect(afkIdx).toBeGreaterThanOrEqual(0)
    expect(planIdx).toBeLessThan(afkIdx)

    const matcher = preEntries[planIdx]?.matcher ?? ''
    expect(new RegExp(`^(?:${matcher})$`).test('ExitPlanMode')).toBe(true)
  })
})
