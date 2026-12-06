/**
 * The afk driver's answering policy, pure: no I/O, no clock, no environment.
 *
 * An option is pickable only by the risk tag its asker wrote at the end of its description,
 * `[risk: <tag>[,<tag>...]]`, never by reading its prose. A missing tag is refused, never read as
 * `none`; an unknown tag counts as risky. hooks/afk-answer.ts applies these verdicts.
 */

export const RISK_VOCABULARY = [
  'none',
  'push',
  'tag',
  'release',
  'delete',
  'force',
  'loosens-check',
  'outward',
  'money',
  'needs-user',
] as const

export const RISK_GRAMMAR =
  `End every option description with [risk: <tag>[,<tag>...]] using only ${RISK_VOCABULARY.join(', ')}. ` +
  'The afk driver answers a question only when exactly one option label ends (Recommended), that ' +
  'option is tagged exactly [risk: none] and the question is not multiSelect. Tag honestly: an ' +
  'option with any effect beyond local, reversible work is not none.'

export const ATTRIBUTION = 'picked by the afk driver under the afk policy, not by the user; report it as such.'

export const QUEUED =
  "Queued by the afk driver for the user's morning report; the user is away. Do not work around it " +
  'and do not take the action by another route. Record it in your report and continue with ' +
  'independent work that does not depend on it.'

const PLAN_GUIDANCE =
  'Stay in plan mode. If your brief says the user approves the plan, declare afk-risk: needs-user in ' +
  'the frontmatter; only afk-risk: none with a clean plan-lint is approved while the user is away.'

export type RiskTags = { present: false } | { present: true; tags: string[] }

export type QuestionOption = { label?: unknown; description?: unknown }
export type Question = { question?: unknown; options?: unknown; multiSelect?: unknown }

export type QuestionsVerdict =
  | { verdict: 'picked'; answers: Record<string, string>; annotations: Record<string, { notes: string }> }
  | Queued

export type PlanVerdict = { verdict: 'approved' } | Queued

/** `reason` is what the asker is told; `causes` alone is what the morning report lists. */
export type Queued = { verdict: 'queued'; reason: string; causes: string[] }

const TRAILING_RISK = /\[risk:[^[\]]*\]\s*$/
const ANY_RISK = /\[risk:([^[\]]*)\]/g
const RECOMMENDED = /\(Recommended\)\s*$/

/** Tags from a description's trailing `[risk: ...]`; every `[risk: ...]` in it counts, so a
 *  trailing `none` cannot mask an earlier `push`. */
export function parseRisk(description: unknown): RiskTags {
  if (typeof description !== 'string' || !TRAILING_RISK.test(description)) return { present: false }
  const tags: string[] = []
  for (const m of description.matchAll(ANY_RISK)) tags.push(...m[1].split(',').map(t => t.trim()))
  return { present: true, tags }
}

/** Why one question cannot be picked, or its Recommended label when it can. */
function judgeQuestion(q: Question): { label: string } | { cause: string; untagged?: true } {
  if (typeof q?.question !== 'string' || q.question === '') return { cause: 'question has no text' }
  if (q.multiSelect !== undefined && q.multiSelect !== false) return { cause: 'multiSelect' }
  const options = Array.isArray(q.options) ? (q.options as QuestionOption[]) : []
  const recommended = options.filter(o => typeof o?.label === 'string' && RECOMMENDED.test(o.label))
  if (recommended.length !== 1) return { cause: `${recommended.length} options marked (Recommended), need exactly 1` }
  const risk = parseRisk(recommended[0].description)
  if (!risk.present) return { cause: 'Recommended option has no [risk: ...] tag', untagged: true }
  if (risk.tags.length !== 1 || risk.tags[0] !== 'none') return { cause: `Recommended option is tagged [risk: ${risk.tags.join(', ')}]` }
  return { label: recommended[0].label as string }
}

/** Pick every question in the call, or queue the whole call with a reason per question. */
export function decideQuestions(questions: unknown): QuestionsVerdict {
  if (!Array.isArray(questions) || questions.length === 0) return { verdict: 'queued', reason: QUEUED, causes: ['no questions'] }
  const texts = questions.map(q => (q as Question)?.question)
  const answers: Record<string, string> = {}
  const annotations: Record<string, { notes: string }> = {}
  const causes: string[] = []
  let untagged = false
  questions.forEach((q, i) => {
    const judged = judgeQuestion(q as Question)
    const text = typeof texts[i] === 'string' ? (texts[i] as string) : `question ${i + 1}`
    if ('cause' in judged) {
      causes.push(`"${text}": ${judged.cause}`)
      untagged ||= judged.untagged === true
    } else if (texts.indexOf(texts[i]) !== i) {
      causes.push(`"${text}": asked twice in one call`)
    } else {
      answers[text] = judged.label
      annotations[text] = { notes: ATTRIBUTION }
    }
  })
  if (causes.length === 0) return { verdict: 'picked', answers, annotations }
  const reason = [QUEUED, ...causes, ...(untagged ? [RISK_GRAMMAR] : [])].join('\n')
  return { verdict: 'queued', reason, causes }
}

/** The YAML frontmatter's "afk-risk" value, or why it has none. */
function afkRisk(planText: string): { value: string } | { cause: string } {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(planText)
  if (!fm) return { cause: 'the plan has no YAML frontmatter' }
  const values = fm[1]
    .split(/\r?\n/)
    .map(l => /^afk-risk[ \t]*:(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(m => m[1].trim().replace(/^(['"])(.*)\1$/, '$2'))
  if (values.length === 0) return { cause: 'the frontmatter has no afk-risk' }
  if (values.length > 1) return { cause: 'the frontmatter declares afk-risk more than once' }
  return { value: values[0] }
}

/** Approve only a plan whose frontmatter says exactly `afk-risk: none` and that plan-lint passed. */
export function decidePlan(planText: unknown, lintExit: number): PlanVerdict {
  const risk = afkRisk(typeof planText === 'string' ? planText : '')
  const causes: string[] = []
  if ('cause' in risk) causes.push(risk.cause)
  else if (risk.value !== 'none') causes.push(`the frontmatter says afk-risk: ${risk.value}`)
  if (lintExit !== 0) causes.push(`plan-lint exited ${lintExit}`)
  if (causes.length === 0) return { verdict: 'approved' }
  return { verdict: 'queued', reason: [`The plan is not approved. ${QUEUED}`, ...causes, PLAN_GUIDANCE].join('\n'), causes }
}
