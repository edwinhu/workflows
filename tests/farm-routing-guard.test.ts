import { describe, expect, test } from 'bun:test'
import { GUARDS, TOOLS, payloadFor, runGuards } from '../hooks/guards/mod.ts'
import type { GuardIO } from '../hooks/guards/core.ts'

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
