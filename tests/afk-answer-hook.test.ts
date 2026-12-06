/**
 * Answering hook (`hooks/afk-answer.ts`) and its registration in `hooks/hooks.json`.
 * Uses a fake `hc` script first on PATH and hermetic TMPDIR; never touches any live hc terminal.
 *
 * Run: bash scripts/test.sh ./tests/afk-answer-hook.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(120_000)

const mkTmp = useTmp()
const REPO = join(import.meta.dir, '..')
const HOOK = join(REPO, 'hooks/afk-answer.ts')
const HOOKS_JSON = join(REPO, 'hooks/hooks.json')
const PLAN_LINT = join(REPO, 'skills/work/scripts/plan-lint.ts')

const { HC_TERMINAL_ID: _hcTid, ...BASE_ENV } = HERMETIC_ENV

// Local timestamps: 08:00 is before 09:00, 10:00 is after 09:00 in every timezone.
const UNTIL_STAMP = '2026-12-06T09:00'
const NOW_BEFORE = String(new Date(2026, 11, 6, 8, 0, 0, 0).getTime())
const NOW_AFTER = String(new Date(2026, 11, 6, 10, 0, 0, 0).getTime())

type FakeTerminal = {
  address: string
  parent?: string
  labels?: Record<string, string>
  status?: { state: string; msg?: string }
  turn?: number
}

type FakeHcOptions = {
  terminals?: Record<string, FakeTerminal>
  mode?: 'ok' | 'exit1' | 'garbage'
}

function makeFakeHc(dir: string, opts: FakeHcOptions = {}) {
  const binDir = join(dir, 'fake-bin')
  mkdirSync(binDir, { recursive: true })
  const statePath = join(dir, 'hc-state.json')
  const callsLog = join(dir, 'hc-calls.log')
  writeFileSync(statePath, JSON.stringify({ terminals: opts.terminals ?? {}, mode: opts.mode ?? 'ok' }))

  const implPath = join(dir, 'fake-hc.ts')
  writeFileSync(
    implPath,
    `import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const done = (code) => process.exit(code)
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n')
const cfg = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'))
if (cfg.mode === 'exit1') done(1)
if (cfg.mode === 'garbage') {
  process.stdout.write('not-valid-json{{{')
  done(0)
}
if (args[0] === 'get') {
  const target = args.slice(1).find(a => !a.startsWith('-'))
  const rec = target ? cfg.terminals[target] : null
  if (!rec) done(1)
  process.stdout.write(JSON.stringify(rec) + '\\n')
  done(0)
}
done(1)
`,
  )

  const hcBin = join(binDir, 'hc')
  writeFileSync(hcBin, `#!/bin/sh\nexec "${process.execPath}" "${implPath}" "$@"\n`)
  chmodSync(hcBin, 0o755)
  return { binDir, callsLog }
}

function runHook(
  dir: string,
  payload: Record<string, unknown>,
  envExtra: Record<string, string | undefined> = {},
) {
  const env: Record<string, string> = {
    ...BASE_ENV,
    TMPDIR: dir,
    CLAUDE_PLUGIN_ROOT: REPO,
    AFK_NOW_MS: NOW_BEFORE,
    // bun test runs in UTC; the hook must read local stamps in the zone NOW_* was built in.
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
}

function readNdjson(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

function cleanPlanText(afkRisk: string): string {
  return `---
afk-risk: ${afkRisk}
---

# Sample plan

<!-- work:dispatch
{
  "runId": "sample-run",
  "projectDir": "/tmp",
  "args": {
    "goal": "Implement sample feature",
    "tasks": [
      {
        "id": "T1",
        "name": "sample task",
        "work": "Implement src/sample.ts",
        "writablePaths": ["src/sample.ts"],
        "acceptance": "\`bun test ./tests/sample.test.ts\` exits 0",
        "redCommand": "bun test ./tests/sample.test.ts",
        "dependsOn": [],
        "refs": []
      }
    ],
    "mechanicalChecks": []
  }
}
-->
`
}

const DRIVEN_TREE: Record<string, FakeTerminal> = {
  t1: { address: 't1', labels: { 'afk-until': UNTIL_STAMP }, status: { state: 'working', msg: '' } },
  t2: { address: 't2', parent: 't1', labels: {}, status: { state: 'working', msg: '' } },
  t3: { address: 't3', parent: 't2', labels: {}, status: { state: 'working', msg: '' } },
}

describe('hooks/afk-answer.ts — driven child AskUserQuestion', () => {
  test('(1) pickable AskUserQuestion allows with updatedInput, attribution, and ndjson record', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const q = 'How should we land these commits?'
    const questions = [
      {
        question: q,
        header: 'Land',
        multiSelect: false,
        options: [
          { label: 'tuicr review, then land (Recommended)', description: 'No push and no tag. [risk: none]' },
          { label: 'Merge main, no tag', description: 'Land the commits on main and push. [risk: push]' },
        ],
      },
    ]

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    expect(r.stdout.trim()).not.toBe('')
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow')
    expect(out.hookSpecificOutput?.updatedInput?.questions).toEqual(questions)
    expect(out.hookSpecificOutput?.updatedInput?.answers?.[q]).toBe('tuicr review, then land (Recommended)')
    expect(String(out.hookSpecificOutput?.updatedInput?.annotations?.[q]?.notes ?? '').toLowerCase()).toContain(
      'not by the user',
    )
    expect(String(out.hookSpecificOutput?.additionalContext ?? '').toLowerCase()).toContain('not by the user')

    const log = readNdjson(join(dir, 'afk-drive-t1.ndjson'))
    expect(log).toHaveLength(1)
    expect(log[0].kind).toBe('question')
    expect(log[0].verdict).toBe('picked')
    expect(log[0].terminal).toBe('t2')
    expect(log[0].armed).toBe('t1')
  })

  test('(2) push-tagged Recommended AskUserQuestion denies as queued and logs queued verdict', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const questions = [
      {
        question: 'Push to main?',
        multiSelect: false,
        options: [
          { label: 'Merge main, no tag (Recommended)', description: 'Land the commits on main and push. [risk: push]' },
          { label: 'Hold', description: 'Wait. [risk: none]' },
        ],
      },
    ]

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny')
    const reason = String(out.hookSpecificOutput?.permissionDecisionReason ?? '').toLowerCase()
    expect(reason).toContain('morning report')
    expect(reason).toMatch(/continue|independent/)

    const log = readNdjson(join(dir, 'afk-drive-t1.ndjson'))
    expect(log).toHaveLength(1)
    expect(log[0].kind).toBe('question')
    expect(log[0].verdict).toBe('queued')
    expect(log[0].terminal).toBe('t2')
    expect(log[0].armed).toBe('t1')
  })

  test('(3) untagged AskUserQuestion denies and includes the [risk: grammar in the reason', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const questions = [
      {
        question: 'Pick a format?',
        multiSelect: false,
        options: [
          { label: 'JSON (Recommended)', description: 'Structured output.' },
          { label: 'YAML', description: 'Human-readable output.' },
        ],
      },
    ]

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(String(out.hookSpecificOutput?.permissionDecisionReason ?? '')).toContain('[risk:')
  })

  test('(9) grandchild t3 -> t2 -> t1(labelled) is driven and logs to afk-drive-t1.ndjson', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const q = 'Run local check?'
    const questions = [
      {
        question: q,
        multiSelect: false,
        options: [
          { label: 'Yes (Recommended)', description: 'Read-only local check. [risk: none]' },
          { label: 'No', description: 'Skip. [risk: none]' },
        ],
      },
    ]

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } },
      { HC_TERMINAL_ID: 't3', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow')

    const log = readNdjson(join(dir, 'afk-drive-t1.ndjson'))
    expect(log).toHaveLength(1)
    expect(log[0].terminal).toBe('t3')
    expect(log[0].armed).toBe('t1')
  })
})

describe('hooks/afk-answer.ts — driven child ExitPlanMode', () => {
  test('(4) approves ExitPlanMode when frontmatter is afk-risk: none and plan-lint exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const planFilePath = join(dir, 'clean-plan.md')
    const plan = cleanPlanText('none')
    writeFileSync(planFilePath, plan)

    // Verify the fixture itself passes plan-lint so a fixture break is visible as such.
    const lintCheck = spawnSync(process.execPath, [PLAN_LINT, planFilePath], { encoding: 'utf8', timeout: 60_000 })
    expect(lintCheck.status).toBe(0)

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: { plan, planFilePath } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow')
    expect(out.hookSpecificOutput?.updatedInput?.plan).toBe(plan)
    expect(out.hookSpecificOutput?.updatedInput?.planFilePath).toBe(planFilePath)
    expect(String(out.hookSpecificOutput?.additionalContext ?? '').toLowerCase()).toContain('not by the user')

    const log = readNdjson(join(dir, 'afk-drive-t1.ndjson'))
    expect(log).toHaveLength(1)
    expect(log[0].kind).toBe('plan')
    expect(['picked', 'approved']).toContain(log[0].verdict)
  })

  test('(5) denies ExitPlanMode on a plain plan (afk-risk: none, no dispatch block)', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const planFilePath = join(dir, 'plain-plan.md')
    const plan = '---\nafk-risk: none\n---\n\n# Plain plan with no dispatch block\n'
    writeFileSync(planFilePath, plan)

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: { plan, planFilePath } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny')
  })

  test('(5) denies ExitPlanMode when plan carries afk-risk: needs-user even if plan-lint exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const planFilePath = join(dir, 'needs-user-plan.md')
    const plan = cleanPlanText('needs-user')
    writeFileSync(planFilePath, plan)

    const r = runHook(
      dir,
      { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: { plan, planFilePath } },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny')
  })
})

describe('hooks/afk-answer.ts — driven child PermissionRequest', () => {
  test('(6) denies Bash PermissionRequest, never allows, and records kind permission', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })

    const r = runHook(
      dir,
      {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      },
      { HC_TERMINAL_ID: 't2', PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )

    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput?.hookEventName).toBe('PermissionRequest')
    expect(out.hookSpecificOutput?.decision?.behavior).toBe('deny')
    expect(String(out.hookSpecificOutput?.decision?.message ?? '').length).toBeGreaterThan(0)

    const log = readNdjson(join(dir, 'afk-drive-t1.ndjson'))
    expect(log).toHaveLength(1)
    expect(log[0].kind).toBe('permission')
    expect(log[0].verdict).toBe('queued')
    expect(log[0].terminal).toBe('t2')
    expect(log[0].armed).toBe('t1')
  })
})

describe('hooks/afk-answer.ts — inert / fail-closed cases', () => {
  const pickablePayload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [
        {
          question: 'Proceed?',
          multiSelect: false,
          options: [
            { label: 'Yes (Recommended)', description: 'Safe. [risk: none]' },
            { label: 'No', description: 'Skip. [risk: none]' },
          ],
        },
      ],
    },
  }

  test('(7) HC_TERMINAL_ID unset prints nothing and exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: undefined,
      PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) PermissionRequest with HC_TERMINAL_ID unset prints nothing and exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const r = runHook(
      dir,
      { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { HC_TERMINAL_ID: undefined, PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}` },
    )
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) expired afk-until label prints nothing and exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { terminals: DRIVEN_TREE })
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: 't2',
      AFK_NOW_MS: NOW_AFTER,
      PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) no ancestor labelled prints nothing and exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, {
      terminals: {
        t1: { address: 't1', labels: {} },
        t2: { address: 't2', parent: 't1', labels: {} },
      },
    })
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: 't2',
      PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) hc absent from PATH prints nothing and exits 0', () => {
    const dir = mkTmp('afk-hook-')
    const bunOnlyDir = join(dir, 'bun-only')
    mkdirSync(bunOnlyDir, { recursive: true })
    symlinkSync(process.execPath, join(bunOnlyDir, 'bun'))
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: 't2',
      PATH: bunOnlyDir,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) hc exiting 1 prints nothing and exits 0 (never allows on error)', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { mode: 'exit1' })
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: 't2',
      PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  test('(7) hc printing garbage JSON prints nothing and exits 0 (never allows on error)', () => {
    const dir = mkTmp('afk-hook-')
    const { binDir } = makeFakeHc(dir, { mode: 'garbage' })
    const r = runHook(dir, pickablePayload, {
      HC_TERMINAL_ID: 't2',
      PATH: `${binDir}:${BASE_ENV.PATH ?? '/usr/bin:/bin'}`,
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })
})

describe('hooks/hooks.json registration', () => {
  test('(8) registers afk-answer.ts for PreToolUse (AskUserQuestion and ExitPlanMode) and PermissionRequest', () => {
    const cfg = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const preEntries: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> = cfg.hooks?.PreToolUse ?? []
    const permEntries: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> =
      cfg.hooks?.PermissionRequest ?? []

    const hasAfkCmd = (entry: { hooks?: Array<{ command?: string }> }) =>
      (entry.hooks ?? []).some(h => typeof h.command === 'string' && h.command.includes('hooks/afk-answer.ts'))

    const preAfk = preEntries.filter(hasAfkCmd)
    expect(preAfk.length).toBeGreaterThan(0)
    const coversAsk = preAfk.some(e => e.matcher && new RegExp(`^(?:${e.matcher})$`).test('AskUserQuestion'))
    const coversPlan = preAfk.some(e => e.matcher && new RegExp(`^(?:${e.matcher})$`).test('ExitPlanMode'))
    expect(coversAsk).toBe(true)
    expect(coversPlan).toBe(true)

    const permAfk = permEntries.filter(hasAfkCmd)
    expect(permAfk.length).toBeGreaterThan(0)
  })
})
