// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the lens and task literals here are
// test INPUTS to workflow.js, not workflow declarations carrying domain rules.
//
// Stage-0 red suite for Lever 2: implementers self-check with args.ruleChecks
// scoped via `--files` before returning.
//
// Run: bash scripts/test.sh ./skills/work/scripts/workflow-rule-selfcheck.test.ts
import { test, expect, setDefaultTimeout } from 'bun:test'
import { run, baseArgs, task, replies } from './workflow-harness.mjs'

setDefaultTimeout(60_000)

const EXPLICIT_RULE_CHECKS = {
  name: 'jev-dev-rules',
  cmd: 'bun /abs/skills/work/scripts/rule-check.ts --workflow dev --project-dir /abs/proj --plan /abs/plan.md',
}

// Exact shape work-dispatch.sh fills at lines 1169-1173 for workflow: ds.
const DS_RULES_ONLY_CHECKS = {
  name: 'jev-ds-rules',
  cmd: 'python3 /abs/bin/workflow-check ds --rules-only --project-dir /abs/proj --plan /abs/plan.md',
}

test('1. explicit ruleChecks injects verbatim cmd + " --files", VIOLATED, and blockers into implement:T1', async () => {
  const { prompts } = await run(
    {
      ...baseArgs,
      tasks: [task()],
      lens: { preset: 'dev' },
      ruleChecks: EXPLICIT_RULE_CHECKS,
    },
    replies(),
  )

  const implPrompt = prompts.get('implement:T1')
  expect(implPrompt).toBeDefined()
  expect(implPrompt).toContain(`${EXPLICIT_RULE_CHECKS.cmd} --files`)
  expect(implPrompt).toContain('VIOLATED')
  expect(implPrompt).toContain('blockers')
})

test('2. verify:T1 and lens prompts do NOT receive ruleChecks cmd + " --files"', async () => {
  // Task has no acceptanceCmd so workflow.js dispatches a verify:T1 agent.
  const { prompts } = await run(
    {
      ...baseArgs,
      tasks: [task()],
      lens: { preset: 'dev' },
      ruleChecks: EXPLICIT_RULE_CHECKS,
    },
    replies(),
  )

  const verifyPrompt = prompts.get('verify:T1')
  const lensPrompt = prompts.get('lens')
  expect(verifyPrompt).toBeDefined()
  expect(lensPrompt).toBeDefined()
  expect(verifyPrompt).not.toContain(`${EXPLICIT_RULE_CHECKS.cmd} --files`)
  expect(lensPrompt).not.toContain(`${EXPLICIT_RULE_CHECKS.cmd} --files`)
})

test('3. without ruleChecks, implement:T1 contains neither "--files" nor "rule-check"', async () => {
  const { prompts } = await run(
    {
      ...baseArgs,
      tasks: [task()],
      lens: { preset: 'dev' },
    },
    replies(),
  )

  const implPrompt = prompts.get('implement:T1')
  expect(implPrompt).toBeDefined()
  expect(implPrompt).not.toContain('--files')
  expect(implPrompt).not.toContain('rule-check')
})

test('4. workflow-check --rules-only form for ds is interpolated verbatim followed by " --files"', async () => {
  const { prompts } = await run(
    {
      ...baseArgs,
      tasks: [task()],
      lens: { preset: 'dev' },
      ruleChecks: DS_RULES_ONLY_CHECKS,
    },
    replies(),
  )

  const implPrompt = prompts.get('implement:T1')
  expect(implPrompt).toBeDefined()
  expect(implPrompt).toContain(`${DS_RULES_ONLY_CHECKS.cmd} --files`)
})
