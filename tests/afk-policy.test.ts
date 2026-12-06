/**
 * Pure policy for the afk driver hook (`hooks/lib/afk-policy.ts`):
 * risk-tag parsing, AskUserQuestion picking/queuing, and ExitPlanMode approval.
 *
 * Run: bash scripts/test.sh ./tests/afk-policy.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'

setDefaultTimeout(120_000)

type QuestionOption = { label: string; description: string }
type Question = {
  question: string
  header?: string
  options: QuestionOption[]
  multiSelect?: boolean
}
type PolicyModule = {
  parseRisk: (description: string) => unknown
  decideQuestions: (questions: Question[]) =>
    | { verdict: 'picked'; answers: Record<string, string>; annotations: Record<string, { notes?: string }> }
    | { verdict: 'queued'; reason: string }
  decidePlan: (planText: string, lintExit: number) =>
    | { verdict: 'approved' }
    | { verdict: 'queued'; reason: string }
}

const MODULE_PATH = '../hooks/lib/afk-policy.ts'

async function loadPolicy(): Promise<PolicyModule> {
  const mod = await import(MODULE_PATH).catch(() => null)
  expect(mod).not.toBeNull()
  return mod as PolicyModule
}

/** Extract tag list from parseRisk's return value without over-specifying its missing sentinel. */
function extractTags(res: unknown): string[] | null {
  if (res == null || res === 'missing') return null
  if (Array.isArray(res)) return res as string[]
  if (typeof res === 'object' && 'tags' in res) {
    const obj = res as { tags?: unknown; missing?: unknown; present?: unknown }
    if (obj.missing === true || obj.present === false) return null
    return Array.isArray(obj.tags) ? (obj.tags as string[]) : null
  }
  return null
}

describe('parseRisk', () => {
  test('parses a single trailing [risk: none] tag', async () => {
    const { parseRisk } = await loadPolicy()
    expect(extractTags(parseRisk('No push and no tag. [risk: none]'))).toEqual(['none'])
  })

  test('parses comma-separated trailing risk tags', async () => {
    const { parseRisk } = await loadPolicy()
    expect(extractTags(parseRisk('Land and ship. [risk: push, tag]'))).toEqual(['push', 'tag'])
  })

  test('treats an untagged description as missing, never none', async () => {
    const { parseRisk } = await loadPolicy()
    expect(extractTags(parseRisk('No push and no tag.'))).toBeNull()
  })
})

describe('decideQuestions', () => {
  test('(a) picks a single Recommended option tagged [risk: none] even when prose mentions push/tag', async () => {
    const { decideQuestions } = await loadPolicy()
    const q = 'How should we finish this branch?'
    const res = decideQuestions([
      {
        question: q,
        header: 'Land',
        multiSelect: false,
        options: [
          { label: 'tuicr review, then land (Recommended)', description: 'No push and no tag. [risk: none]' },
          { label: 'Merge main, no tag', description: 'Land the commits on main and push. [risk: push]' },
        ],
      },
    ])
    expect(res.verdict).toBe('picked')
    if (res.verdict === 'picked') {
      expect(res.answers[q]).toBe('tuicr review, then land (Recommended)')
      expect(res.annotations[q]?.notes?.toLowerCase()).toContain('picked by the afk driver')
    }
  })

  test('(b) queues when the Recommended option carries [risk: push]', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Ready to land?',
        multiSelect: false,
        options: [
          { label: 'Merge main, no tag (Recommended)', description: 'Land the commits on main and push. [risk: push]' },
          { label: 'Leave on branch', description: 'Wait for morning review. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(c) queues when the Recommended option carries [risk: loosens-check]', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'How should we handle the assertion?',
        multiSelect: false,
        options: [
          { label: 'Bound to digest <= file (Recommended)', description: 'Relax the equality assertion. [risk: loosens-check]' },
          { label: 'Keep strict equality', description: 'Leave assertion unchanged. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(d) queues an untagged Recommended option and states the [risk: grammar in the reason', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Which approach?',
        multiSelect: false,
        options: [
          { label: 'Option A (Recommended)', description: 'Safe local edit with no risk tag.' },
          { label: 'Option B', description: 'Alternative. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
    if (res.verdict === 'queued') {
      expect(res.reason).toContain('[risk:')
    }
  })

  test('(e) queues when two options both end with (Recommended)', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Pick one?',
        multiSelect: false,
        options: [
          { label: 'First (Recommended)', description: 'Safe. [risk: none]' },
          { label: 'Second (Recommended)', description: 'Also safe. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(e) queues when zero options end with (Recommended)', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Pick one?',
        multiSelect: false,
        options: [
          { label: 'First', description: 'Safe. [risk: none]' },
          { label: 'Second', description: 'Also safe. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(f) queues multiSelect questions even with a single [risk: none] Recommended option', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Select modules to touch',
        multiSelect: true,
        options: [
          { label: 'Module A (Recommended)', description: 'Local only. [risk: none]' },
          { label: 'Module B', description: 'Local only. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(g) queues a mixed tag set [risk: none, push]', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Proceed?',
        multiSelect: false,
        options: [
          { label: 'Yes (Recommended)', description: 'Mixed tags. [risk: none, push]' },
          { label: 'No', description: 'Skip. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  test('(g) queues an unknown risk tag like frobnicate', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Proceed?',
        multiSelect: false,
        options: [
          { label: 'Yes (Recommended)', description: 'Unknown tag. [risk: frobnicate]' },
          { label: 'No', description: 'Skip. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })

  for (const tag of ['tag', 'release', 'delete', 'force', 'outward', 'money', 'needs-user'] as const) {
    test(`queues risky vocabulary tag [risk: ${tag}]`, async () => {
      const { decideQuestions } = await loadPolicy()
      const res = decideQuestions([
        {
          question: `Action with ${tag}?`,
          multiSelect: false,
          options: [
            { label: 'Do it (Recommended)', description: `Has ${tag}. [risk: ${tag}]` },
            { label: 'Wait', description: 'Hold. [risk: none]' },
          ],
        },
      ])
      expect(res.verdict).toBe('queued')
    })
  }

  test('(h) queues the entire call when one question is pickable and another is not', async () => {
    const { decideQuestions } = await loadPolicy()
    const res = decideQuestions([
      {
        question: 'Q1: local format?',
        multiSelect: false,
        options: [
          { label: 'Keep current (Recommended)', description: 'No external effect. [risk: none]' },
          { label: 'Reformat', description: 'No external effect. [risk: none]' },
        ],
      },
      {
        question: 'Q2: push branch?',
        multiSelect: false,
        options: [
          { label: 'Push now (Recommended)', description: 'Pushes to remote. [risk: push]' },
          { label: 'Wait', description: 'Stay local. [risk: none]' },
        ],
      },
    ])
    expect(res.verdict).toBe('queued')
  })
})

describe('decidePlan', () => {
  test('(i) approves when frontmatter has afk-risk: none and plan-lint exits 0', async () => {
    const { decidePlan } = await loadPolicy()
    const plan = '---\nworkflow: dev\nafk-risk: none\n---\n\n# Plan\n'
    expect(decidePlan(plan, 0).verdict).toBe('approved')
  })

  test('(i) queues when frontmatter has afk-risk: none but plan-lint exits 2', async () => {
    const { decidePlan } = await loadPolicy()
    const plan = '---\nafk-risk: none\n---\n\n# Plain plan\n'
    expect(decidePlan(plan, 2).verdict).toBe('queued')
  })

  test('(i) queues when frontmatter has afk-risk: needs-user and mentions needs-user in reason', async () => {
    const { decidePlan } = await loadPolicy()
    const plan = '---\nworkflow: dev\nafk-risk: needs-user\n---\n\n# Plan\n'
    const res = decidePlan(plan, 0)
    expect(res.verdict).toBe('queued')
    if (res.verdict === 'queued') {
      expect(res.reason).toContain('needs-user')
    }
  })

  test('(i) queues when plan has no frontmatter even if plan-lint exits 0', async () => {
    const { decidePlan } = await loadPolicy()
    const plan = '# Plan without frontmatter\n'
    expect(decidePlan(plan, 0).verdict).toBe('queued')
  })
})
