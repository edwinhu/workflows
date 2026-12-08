/**
 * ExitPlanMode wave-diagram hook (`hooks/plan-graph.ts`) and its registration in `hooks/hooks.json`.
 *
 * Run: bun test ./tests/plan-graph-hook.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

setDefaultTimeout(60_000)

const REPO = join(import.meta.dir, '..')
const HOOK = join(REPO, 'hooks/plan-graph.ts')
const HOOKS_JSON = join(REPO, 'hooks/hooks.json')

function runHook(payload: unknown) {
  return spawnSync(process.execPath, [HOOK], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    cwd: REPO,
  })
}

describe('hooks/plan-graph.ts CLI', () => {
  test('emits one JSON object with flowchart LR systemMessage for a plan with a work:dispatch block', () => {
    const block = {
      runId: 'sample-run',
      args: {
        projectDir: '/tmp/sample',
        tasks: [
          { id: 'T1', name: 'build table', work: 'w', writablePaths: ['out/t1.csv'], acceptance: 'ok' },
          { id: 'T2', name: 'assemble', work: 'w', writablePaths: ['out/book.pdf'], inputs: ['out/t1.csv'], acceptance: 'ok' },
        ],
      },
    }
    const plan = `# Plan\n\n<!-- work:dispatch\n${JSON.stringify(block, null, 2)}\n-->\n`
    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan },
    })
    expect(res.status).toBe(0)
    const out = JSON.parse(res.stdout.trim())
    expect(typeof out.systemMessage).toBe('string')
    expect(out.systemMessage).toContain('work: IMPLEMENT waves computed from the plan\'s tasks (generated, not part of the plan)')
    expect(out.systemMessage).toContain('flowchart LR')
    expect(out.systemMessage).toContain('T1 -->|out/t1.csv| T2')
  })

  test('prints the NONE line as systemMessage on a cyclic plan and still exits 0', () => {
    const block = {
      runId: 'cycle-run',
      args: {
        tasks: [
          { id: 'T1', name: 'a', work: 'w', writablePaths: ['a'], dependsOn: ['T2'], acceptance: 'ok' },
          { id: 'T2', name: 'b', work: 'w', writablePaths: ['b'], dependsOn: ['T1'], acceptance: 'ok' },
        ],
      },
    }
    const plan = `# Plan\n\n<!-- work:dispatch\n${JSON.stringify(block, null, 2)}\n-->\n`
    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan },
    })
    expect(res.status).toBe(0)
    const out = JSON.parse(res.stdout.trim())
    expect(out.systemMessage).toContain('NONE')
    expect(out.systemMessage).toContain('cycle')
  })

  test('exits 0 with empty stdout when the plan has no work:dispatch block', () => {
    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: '# Plain plan\n\nNo dispatch block here.\n' },
    })
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  test('exits 0 with empty stdout when the work:dispatch block has malformed JSON', () => {
    const res = runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { plan: '# Broken\n\n<!-- work:dispatch { not valid json -->\n' },
    })
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })
})

describe('hooks/hooks.json registration', () => {
  test('registers hooks/plan-graph.ts under ExitPlanMode after plan-display-guard.ts', () => {
    const cfg = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const preEntries: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> = cfg.hooks?.PreToolUse ?? []
    const exitEntry = preEntries.find(e => e.matcher === 'ExitPlanMode')
    expect(exitEntry).toBeDefined()
    const hooks = exitEntry!.hooks ?? []
    const displayIdx = hooks.findIndex(h => typeof h.command === 'string' && h.command.includes('hooks/plan-display-guard.ts'))
    const graphIdx = hooks.findIndex(h => typeof h.command === 'string' && h.command.includes('hooks/plan-graph.ts'))
    expect(displayIdx).toBeGreaterThanOrEqual(0)
    expect(graphIdx).toBeGreaterThan(displayIdx)
  })
})
