// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the task and routing literals are INPUTS to workflow.js.
/**
 * Implementer effort precedence in skills/work/workflow.js:
 *   1. task.effort (validated against low|medium|high|xhigh|max)
 *   2. explicit args.implementerEffort (null still omits the key)
 *   3. args.routing.decisions[task.kind].effort — only when the task names a kind
 *   4. 'high' default
 *
 * Run: bash scripts/test.sh ./skills/work/scripts/workflow-kind-effort.test.ts
 */
import { describe, expect, test, setDefaultTimeout } from 'bun:test'
import { run, runCatching, baseArgs, task, replies } from './workflow-harness.mjs'

setDefaultTimeout(60_000)

const ROUTING = {
  source: 'table',
  kindModels: {
    judgement: 'judgement-model',
    script: 'script-model',
    review: 'review-model',
  },
  decisions: {
    script: { model: 'm', effort: 'low' },
    judgement: { model: 'm', effort: 'high' },
    review: { model: 'm', effort: 'high' },
  },
}

const makeArgs = (over: Record<string, any> = {}, taskOver: Record<string, any> = {}) => ({
  ...baseArgs,
  routing: ROUTING,
  tasks: [task(taskOver)],
  ...over,
})

const implementOpts = async (args: Record<string, any>) => {
  const opts = new Map<string, any>()
  const reply = replies()
  await run(args, (label: string, prompt: string, o: any) => {
    opts.set(label, o)
    return reply(label, prompt, o)
  })
  return opts.get('implement:T1')
}

describe('implementer effort per task kind', () => {
  test('kind:"script" task with no effort uses decisions.script.effort ("low")', async () => {
    const o = await implementOpts(makeArgs({}, { kind: 'script' }))
    expect(o?.effort).toBe('low')
  })

  test('task.effort ("medium") overrides decisions[task.kind].effort', async () => {
    const o = await implementOpts(makeArgs({}, { kind: 'script', effort: 'medium' }))
    expect(o?.effort).toBe('medium')
  })

  test('task with no kind keeps the "high" default instead of falling back to judgement', async () => {
    // judgement's effort differs from the default here, so a fallback to judgement would show.
    const routing = { ...ROUTING, decisions: { ...ROUTING.decisions, judgement: { model: 'm', effort: 'medium' } } }
    const o = await implementOpts(makeArgs({ routing }))
    expect(o?.effort).toBe('high')
  })

  test('explicit args.implementerEffort ("high") beats decisions[task.kind].effort', async () => {
    const o = await implementOpts(makeArgs({ implementerEffort: 'high' }, { kind: 'script' }))
    expect(o?.effort).toBe('high')
  })

  test('invalid task.effort ("turbo") throws at run start without dispatching', async () => {
    const r = await runCatching(makeArgs({}, { effort: 'turbo' }), replies())
    expect(r.threw).toBe(true)
    expect(String(r.error)).toMatch(/T1/)
    expect(String(r.error)).toMatch(/effort/)
    expect(r.dispatched).toEqual([])
  })
})
