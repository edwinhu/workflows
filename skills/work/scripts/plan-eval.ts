#!/usr/bin/env bun
// <!-- wc-probe: ignore-refs -->
// The task-row shapes below are the reviewer's schema and its output, not task rows this skill dispatches.
/**
 * plan-eval.ts — advisory measurement of a ds plan's shape. Not a gate, not a tier: nothing
 * dispatches or blocks on it.
 *
 *   bun plan-eval.ts metrics <plan.md> [--project-dir D] [--json]
 *   bun plan-eval.ts run --project <dir> --goal <text> --venue journal|law-review --out <dir>
 *                        [--budget-usd N] [--plan <plan.md>] [--no-review]
 *   bun plan-eval.ts table <root>
 *
 * `metrics` computes the plan's wave shape (plan-lint's derived task graph), which tasks own which
 * exhibits (read from task names and writablePaths only), and the R31 count. `run` has a headless
 * planner write the plan for a goal, measures it, then asks ONE no-tools reviewer for a split and
 * measures the split with the same function, so "did the review help" is a difference of metrics.
 */
import {
  parsePlanMarkdown,
  lint,
  taskGraph,
  sectionTableRows,
  type Task,
  type Plan,
  type Finding,
} from './plan-lint.ts'

const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')

// ---------------------------------------------------------------- exhibit ownership

/** The Exhibit column of the `## Exhibits` manifest (`| Exhibit | Role | Result |`), in order. */
const exhibitIds = (planText: string): string[] =>
  sectionTableRows(planText, /^##\s+Exhibits\s*$/i, ['exhibit', 'role', 'result'])
    .map(r => (r.exhibit ?? '').replace(/^`|`$/g, '').trim())
    .filter(Boolean)

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Exhibits a task owns, read ONLY from its name and writablePaths. `Table N` / `Figure N` match the
 * name as a phrase and a path as `table|tab|tbl` / `figure|fig` plus N, where N ends the token and
 * the prefix starts one: a bare `t1`, `results/t1/` or `table13` is not Table 1.
 */
const ownedExhibits = (task: Pick<Task, 'name' | 'writablePaths'>, exhibits: string[]): string[] => {
  const name = task.name ?? ''
  const paths = Array.isArray(task.writablePaths) ? task.writablePaths : []
  const owned: string[] = []
  for (const ex of exhibits) {
    const m = /^(table|figure)\s+(\S+)$/i.exec(ex.trim())
    let hit = false
    if (m) {
      const kind = m[1].toLowerCase()
      const n = escRe(m[2])
      const nameRe = new RegExp(`\\b${kind}\\s*${n}\\b`, 'i')
      const prefix = kind === 'table' ? '(?:table|tab|tbl)' : '(?:figure|fig)'
      const pathRe = new RegExp(`(?<![A-Za-z])${prefix}[_-]?0*${n}(?![A-Za-z0-9])`, 'i')
      hit = nameRe.test(name) || paths.some(p => pathRe.test(String(p)))
    } else {
      hit = name.toLowerCase().includes(ex.trim().toLowerCase())
    }
    if (hit) owned.push(ex)
  }
  return owned
}

// ---------------------------------------------------------------- metrics

type Metrics = {
  tasks: number
  waves: number | null
  maxWaveWidth: number | null
  parallelism: number | null
  cycle: boolean
  exhibitsInManifest: number
  exhibitTasks: number
  exhibitsOwned: number
  multiExhibitTasks: { id: string; exhibits: string[] }[]
  exhibitTasksWithDataInput: number
  r31Hits: number
  blockingFindings: number
}

const planMetrics = (a: { tasks: Task[]; exhibits: string[]; projectDir?: string; findings: Finding[] }): Metrics => {
  const { tasks, exhibits, findings } = a
  const g = taskGraph(tasks, a.projectDir)
  const cycle = g.cycle !== null
  const waves = g.waves ? g.waves.length : null
  const owned = new Map(tasks.map(t => [t.id, ownedExhibits(t, exhibits)]))
  const exhibitTaskList = tasks.filter(t => (owned.get(t.id) ?? []).length > 0)
  const ownedSet = new Set(exhibitTaskList.flatMap(t => owned.get(t.id)!))
  const dataFed = exhibitTaskList.filter(t =>
    g.edges.some(e => e.to === t.id && e.via === 'data' && (owned.get(e.from) ?? []).length === 0),
  )
  return {
    tasks: tasks.length,
    waves,
    maxWaveWidth: g.widestWave,
    parallelism: waves ? Math.round((tasks.length / waves) * 100) / 100 : null,
    cycle,
    exhibitsInManifest: exhibits.length,
    exhibitTasks: exhibitTaskList.length,
    exhibitsOwned: ownedSet.size,
    multiExhibitTasks: exhibitTaskList
      .filter(t => owned.get(t.id)!.length > 1)
      .map(t => ({ id: t.id, exhibits: owned.get(t.id)! })),
    exhibitTasksWithDataInput: dataFed.length,
    r31Hits: findings.filter(f => f.rule === 'exhibits-bundled').length,
    blockingFindings: findings.filter(f => f.severity === 'critical' || f.severity === 'major').length,
  }
}

type Refusal = { refusal: true; reason: string }
type Evaluated = { plan: Plan; exhibits: string[]; findings: Finding[]; metrics: Metrics }

const evaluate = async (planText: string, projectDir?: string): Promise<Evaluated | Refusal> => {
  let plan: Plan
  try {
    plan = await parsePlanMarkdown(planText)
  } catch (e) {
    return { refusal: true, reason: `plan does not parse: ${(e as Error).message}` }
  }
  if (!plan.tasks.length) return { refusal: true, reason: 'plan parses to zero tasks' }
  if (projectDir) plan = { ...plan, projectDir: path.resolve(projectDir) }
  const findings = await lint(plan)
  const exhibits = exhibitIds(planText)
  return { plan, exhibits, findings, metrics: planMetrics({ tasks: plan.tasks, exhibits, projectDir: plan.projectDir, findings }) }
}

const metricsForPlan = async (planText: string, projectDir?: string): Promise<(Metrics & { refusal: false }) | Refusal> => {
  const e = await evaluate(planText, projectDir)
  return 'refusal' in e ? e : { ...e.metrics, refusal: false }
}

// ---------------------------------------------------------------- reviewer contract

const STR = { type: 'string' }
const STRS = { type: 'array', items: STR }
const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['bundled', 'split'],
  properties: {
    bundled: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['task', 'exhibits', 'reason'],
        properties: { task: STR, exhibits: STRS, reason: STR },
      },
    },
    split: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['replaces', 'tasks'],
          properties: {
            replaces: { type: 'array', items: STR, minItems: 1 },
            tasks: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'name', 'writablePaths', 'inputs', 'exhibits'],
                properties: {
                  id: STR,
                  name: STR,
                  writablePaths: { type: 'array', items: STR, minItems: 1 },
                  inputs: STRS,
                  exhibits: STRS,
                },
              },
            },
          },
        },
      ],
    },
  },
} as const

type Review = {
  bundled: { task: string; exhibits: string[]; reason: string }[]
  split: null | {
    replaces: string[]
    tasks: { id: string; name: string; writablePaths: string[]; inputs: string[]; exhibits: string[] }[]
  }
}

const isStrs = (x: unknown): x is string[] => Array.isArray(x) && x.every(s => typeof s === 'string')
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const normP = (p: string): string => p.trim().replace(/^\.\//, '').replace(/\/+$/, '')
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(b + '/') || b.startsWith(a + '/')

const validateReview = (review: unknown, tasks: Task[], exhibits: string[], projectDir?: string): string[] => {
  const e: string[] = []
  if (!isObj(review)) return ['review is not an object']
  if (!Array.isArray(review.bundled)) e.push('bundled must be an array')
  else
    review.bundled.forEach((b, i) => {
      if (!isObj(b) || typeof b.task !== 'string' || !isStrs(b.exhibits) || typeof b.reason !== 'string')
        e.push(`bundled[${i}] must be { task: string, exhibits: string[], reason: string }`)
    })
  const s = review.split
  if (s === undefined) e.push('split is required (null or an object)')
  else if (s !== null) {
    if (!isObj(s)) e.push('split must be null or an object')
    else {
      if (!isStrs(s.replaces) || s.replaces.length < 1) e.push('split.replaces must be a non-empty string[]')
      if (!Array.isArray(s.tasks) || s.tasks.length < 1) e.push('split.tasks must be a non-empty array')
      else
        s.tasks.forEach((t, i) => {
          if (
            !isObj(t) || typeof t.id !== 'string' || typeof t.name !== 'string' ||
            !isStrs(t.writablePaths) || t.writablePaths.length < 1 || !isStrs(t.inputs) || !isStrs(t.exhibits)
          )
            e.push(`split.tasks[${i}] must be { id, name: string, writablePaths: string[] (non-empty), inputs: string[], exhibits: string[] }`)
        })
    }
  }
  if (e.length) return e

  const r = review as unknown as Review
  const ids = new Set(tasks.map(t => t.id))
  for (const b of r.bundled) if (!ids.has(b.task)) e.push(`bundled task ${b.task} is not a task in the plan`)
  if (r.bundled.length > 0 && r.split === null) e.push('bundled is non-empty but split is null')
  if (r.bundled.length === 0 && r.split !== null) e.push('bundled is empty but split is non-null')
  if (!r.split) return e

  const replaces = new Set(r.split.replaces)
  for (const id of r.split.replaces) if (!ids.has(id)) e.push(`split.replaces names ${id}, which is not a task in the plan`)
  const surviving = tasks.filter(t => !replaces.has(t.id))
  const survivingIds = new Set(surviving.map(t => t.id))
  const seen = new Set<string>()
  for (const t of r.split.tasks) {
    if (seen.has(t.id)) e.push(`new task id ${t.id} is used more than once`)
    seen.add(t.id)
    if (survivingIds.has(t.id)) e.push(`new task id ${t.id} equals a surviving task id`)
  }
  const nt = r.split.tasks
  for (let i = 0; i < nt.length; i++) {
    for (let j = i + 1; j < nt.length; j++)
      for (const a of nt[i].writablePaths.map(normP))
        for (const b of nt[j].writablePaths.map(normP))
          if (overlaps(a, b)) e.push(`new tasks ${nt[i].id} and ${nt[j].id} overlap on ${a === b ? a : `${a} / ${b}`}`)
    for (const s of surviving)
      for (const a of nt[i].writablePaths.map(normP))
        for (const b of (s.writablePaths ?? []).map(normP))
          if (b && overlaps(a, b)) e.push(`new task ${nt[i].id} overlaps surviving task ${s.id} on ${a === b ? a : `${a} / ${b}`}`)
  }
  const covered = new Set(nt.flatMap(t => t.exhibits))
  for (const t of tasks.filter(t => replaces.has(t.id)))
    for (const ex of ownedExhibits(t, exhibits))
      if (!covered.has(ex)) e.push(`exhibit ${ex}, owned by replaced task ${t.id}, is in no new task's exhibits`)
  if (e.length) return e
  // A split that cannot be scheduled is not a valid split.
  const g = taskGraph(applySplit(tasks, r), projectDir)
  if (g.cycle) {
    const cyc = new Set(g.cycle)
    const edges = g.edges.filter(x => cyc.has(x.from) && cyc.has(x.to))
    e.push(
      `split creates a dependency cycle among ${g.cycle.join(', ')}` +
        (edges.length ? ` (${edges.map(x => `${x.from} -> ${x.to} via ${x.via}${x.path ? ` ${x.path}` : ''}`).join('; ')})` : ''),
    )
  }
  return e
}

const applySplit = (tasks: Task[], review: Review): Task[] => {
  const split = review.split
  if (!split) return tasks.map(t => ({ ...t }))
  const replaces = new Set(split.replaces)
  const newTasks: Task[] = split.tasks.map(t => ({
    id: t.id,
    name: t.name,
    work: t.name,
    writablePaths: [...t.writablePaths],
    acceptance: '',
    redCommand: null,
    redDisposition: null,
    dependsOn: [],
    refs: [],
    inputs: [...t.inputs],
  }))
  const newIds = newTasks.map(t => t.id)
  const first = tasks.findIndex(t => replaces.has(t.id))
  const out: Task[] = []
  tasks.forEach((t, i) => {
    if (i === first) out.push(...newTasks)
    if (replaces.has(t.id)) return
    out.push({
      ...t,
      writablePaths: [...(t.writablePaths ?? [])],
      dependsOn: (t.dependsOn ?? []).flatMap(d => (replaces.has(d) ? newIds : [d])),
    })
  })
  if (first < 0) out.push(...newTasks)
  return out
}

/** Metrics of the plan with the split applied, scored against the ORIGINAL exhibit list. */
const splitMetrics = async (plan: Plan, exhibits: string[], review: Review): Promise<Metrics & { tasksJson: Task[] }> => {
  const tasks = applySplit(plan.tasks, review)
  const findings = await lint({ ...plan, tasks })
  return { ...planMetrics({ tasks, exhibits, projectDir: plan.projectDir, findings }), tasksJson: tasks }
}

// ---------------------------------------------------------------- prompts

const plannerPrompt = (goal: string, venue: string): string =>
  `Load the ds skill (Skill tool, workflows:ds) and write its Phase 2 PLAN for the goal below in this project. ` +
  `This is a planning evaluation: CLARIFY is already answered below; never ask a question, never dispatch, never write or edit any file, never run a command that writes. ` +
  `Read the project's current state (CLAUDE.md, recent plans under .planning/ and .work/*/plan-*.md, existing exhibit books) to ground the plan. ` +
  `Return the complete plan markdown — frontmatter \`workflow: ds\`, \`## Data Outputs\`, \`## Exhibits\` (Mode: paper, Venue: ${venue}), \`## Review Surfaces\`, and the \`<!-- work:dispatch\` block with the tasks — in plan_markdown. ` +
  `If you cannot plan, set refused to the reason. ` +
  `Goal: ${goal}. CLARIFY answers: Exhibits: paper; Venue: ${venue}; test command: none; lint command: none.`

const reviewerPrompt = (planText: string, tasks: Task[], exhibits: string[]): string => {
  const taskJson = tasks.map(t => ({
    id: t.id,
    name: t.name,
    writablePaths: t.writablePaths,
    inputs: t.inputs ?? [],
    dependsOn: t.dependsOn ?? [],
  }))
  return [
    'You review a data-science plan for tasks that bundle exhibits. A task bundles when it owns more than one paper exhibit (a table or figure).',
    'Ownership is read from the task name and writablePaths only: an exhibit id in the name (e.g. "Table 2") or in a path (e.g. table2.tex, fig_3.pdf).',
    '',
    'If no task bundles, return { "bundled": [], "split": null }. Otherwise list each bundling task in `bundled` (task id, the exhibits it owns, a one-line reason) and propose ONE `split` that replaces them:',
    '- a master-data task when data building is bundled with exhibits;',
    '- one task per exhibit (or a tight group only when two exhibits share one estimation), each writing only its own script and output paths and listing the data task\'s outputs in `inputs`;',
    '- an assembly task whose `inputs` list the exhibit outputs.',
    'split.replaces lists the ids of the tasks being replaced; split.tasks are the new tasks (new unique ids, writablePaths that do not overlap one another or any task you keep, and `exhibits` naming the exhibit ids each owns). Every exhibit a replaced task owned must appear in some new task\'s `exhibits`. Name exhibit ids and paths so ownership can be read from them.',
    '',
    `Exhibits in the manifest: ${JSON.stringify(exhibits)}`,
    '',
    'Tasks:',
    JSON.stringify(taskJson, null, 2),
    '',
    'Plan:',
    planText,
  ].join('\n')
}

const PLANNER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['plan_markdown', 'refused'],
  properties: { plan_markdown: STR, refused: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
} as const

// ---------------------------------------------------------------- run

const snapshot = (project: string): string => {
  const lines: string[] = ['## git status --porcelain']
  const g = Bun.spawnSync(['git', '-C', project, 'status', '--porcelain'], { timeout: 60_000 })
  if (g.exitCode === 0) lines.push(...g.stdout.toString().split('\n').filter(Boolean).sort())
  else lines.push('(git unavailable)')
  for (const d of ['.planning', '.work']) {
    lines.push(`## ${d} (path, mtimeMs; depth 2)`)
    const walk = (rel: string, depth: number) => {
      let names: string[] = []
      try {
        names = fs.readdirSync(path.join(project, rel))
      } catch {
        return
      }
      for (const n of names.sort()) {
        const r = path.join(rel, n)
        let st: import('node:fs').Stats
        try {
          st = fs.statSync(path.join(project, r))
        } catch {
          continue
        }
        lines.push(`${r}\t${Math.floor(st.mtimeMs)}`)
        if (st.isDirectory() && depth < 2) walk(r, depth + 1)
      }
    }
    walk(d, 1)
  }
  return lines.join('\n') + '\n'
}

const diffSnapshots = (before: string, after: string): string => {
  const b = new Set(before.split('\n'))
  const a = new Set(after.split('\n'))
  const out = [
    ...[...a].filter(l => l && !b.has(l)).map(l => `+ ${l}`),
    ...[...b].filter(l => l && !a.has(l)).map(l => `- ${l}`),
  ]
  return out.length ? out.join('\n') + '\n' : ''
}

type ClaudeResult = { code: number | null; stdout: string; stderr: string; structured: any }

const callClaude = async (args: string[], cwd: string): Promise<ClaudeResult> => {
  const bin = process.env.PLAN_EVAL_CLAUDE || 'claude'
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([bin, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  } catch (e) {
    return { code: 127, stdout: '', stderr: `cannot spawn ${bin}: ${(e as Error).message}`, structured: undefined }
  }
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ])
  const code = await proc.exited
  let structured: any
  try {
    structured = JSON.parse(stdout)?.structured_output
  } catch {
    structured = undefined
  }
  return { code, stdout, stderr, structured }
}

const writeJson = (file: string, v: unknown) => fs.writeFileSync(file, JSON.stringify(v, null, 2) + '\n')

const flagVal = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const cmdRun = async (args: string[]): Promise<number> => {
  const project = flagVal(args, '--project')
  const goal = flagVal(args, '--goal')
  const venue = flagVal(args, '--venue')
  const outArg = flagVal(args, '--out')
  const budget = flagVal(args, '--budget-usd') ?? '8'
  const givenPlan = flagVal(args, '--plan')
  const noReview = args.includes('--no-review')
  if (!project || !goal || !outArg || (venue !== 'journal' && venue !== 'law-review')) {
    console.error('usage: plan-eval.ts run --project <dir> --goal <text> --venue journal|law-review --out <dir> [--budget-usd N] [--plan <plan.md>] [--no-review]')
    return 2
  }
  const proj = fs.realpathSync(path.resolve(project))
  const out = path.resolve(outArg)
  if (out === proj || out.startsWith(proj + path.sep)) {
    console.error(`plan-eval: --out ${out} is inside --project ${proj}; the evaluation must not write into the project`)
    return 2
  }
  fs.mkdirSync(out, { recursive: true })

  const before = snapshot(proj)
  fs.writeFileSync(path.join(out, 'project-before.txt'), before)

  let planText = ''
  let refusal: string | null = null
  if (givenPlan) {
    planText = fs.readFileSync(path.resolve(givenPlan), 'utf8')
  } else {
    const r = await callClaude(
      [
        '-p', plannerPrompt(goal, venue),
        '--permission-mode', 'plan',
        '--disallowedTools', 'Edit', 'Write', 'NotebookEdit',
        '--output-format', 'json',
        '--json-schema', JSON.stringify(PLANNER_SCHEMA),
        '--max-budget-usd', budget,
      ],
      proj,
    )
    fs.writeFileSync(path.join(out, 'planner.json'), r.stdout)
    fs.writeFileSync(path.join(out, 'planner.err'), r.stderr)
    const s = r.structured
    if (r.code !== 0) refusal = `planner exited ${r.code}`
    else if (!s || typeof s !== 'object') refusal = 'planner returned no structured_output'
    else if (typeof s.refused === 'string' && s.refused.trim()) refusal = `planner refused: ${s.refused}`
    else if (typeof s.plan_markdown !== 'string' || !s.plan_markdown.trim()) refusal = 'planner returned an empty plan_markdown'
    else planText = s.plan_markdown
  }
  fs.writeFileSync(path.join(out, 'plan.md'), planText)

  let ev: Evaluated | null = null
  if (refusal) writeJson(path.join(out, 'metrics.json'), { refusal: true, reason: refusal })
  else {
    const e = await evaluate(planText, proj)
    if ('refusal' in e) {
      refusal = e.reason
      writeJson(path.join(out, 'metrics.json'), e)
    } else {
      ev = e
      writeJson(path.join(out, 'metrics.json'), { ...e.metrics, refusal: false })
    }
  }

  let reviewState = 'skipped'
  let splitM: Metrics | null = null
  if (ev && !noReview) {
    const r = await callClaude(
      [
        '-p', reviewerPrompt(planText, ev.plan.tasks, ev.exhibits),
        '--tools', '',
        '--output-format', 'json',
        '--json-schema', JSON.stringify(REVIEW_SCHEMA),
        '--max-budget-usd', '2',
      ],
      out,
    )
    fs.writeFileSync(path.join(out, 'reviewer.json'), r.stdout)
    fs.writeFileSync(path.join(out, 'reviewer.err'), r.stderr)
    const review = r.structured
    writeJson(path.join(out, 'review.json'), review ?? null)
    const errors = review === undefined || review === null
      ? [`reviewer returned no structured_output (exit ${r.code})`]
      : validateReview(review, ev.plan.tasks, ev.exhibits, ev.plan.projectDir)
    writeJson(path.join(out, 'review-errors.json'), errors)
    reviewState = errors.length ? 'invalid' : (review as Review).split ? 'split' : 'no-split'
    if (!errors.length && (review as Review).split) {
      const sm = await splitMetrics(ev.plan, ev.exhibits, review as Review)
      const { tasksJson, ...metrics } = sm
      writeJson(path.join(out, 'split-tasks.json'), tasksJson)
      writeJson(path.join(out, 'split-metrics.json'), metrics)
      splitM = metrics
    }
  }

  const diff = diffSnapshots(before, snapshot(proj))
  fs.writeFileSync(path.join(out, 'project-diff.txt'), diff)

  console.log(
    JSON.stringify({
      out,
      refusal,
      tasks: ev?.metrics.tasks ?? null,
      maxWaveWidth: ev?.metrics.maxWaveWidth ?? null,
      r31Hits: ev?.metrics.r31Hits ?? null,
      review: reviewState,
      splitMaxWaveWidth: splitM?.maxWaveWidth ?? null,
      projectDiffEmpty: diff === '',
    }),
  )
  return 0
}

// ---------------------------------------------------------------- metrics / table CLI

const cmdMetrics = async (args: string[]): Promise<number> => {
  const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--project-dir')
  if (!file) {
    console.error('usage: plan-eval.ts metrics <plan.md> [--project-dir D] [--json]')
    return 2
  }
  const m = await metricsForPlan(fs.readFileSync(file, 'utf8'), flagVal(args, '--project-dir'))
  if (args.includes('--json')) console.log(JSON.stringify(m, null, 2))
  else if (m.refusal) console.log(`refusal: ${m.reason}`)
  else
    for (const [k, v] of Object.entries(m))
      console.log(`${k.padEnd(26)} ${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`)
  return m.refusal ? 1 : 0
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const cell = (v: unknown): string => (v === null || v === undefined ? '—' : String(v))

const metricCells = (m: any): string[] =>
  m && !m.refusal
    ? [m.tasks, m.waves, m.maxWaveWidth, m.parallelism, m.exhibitsInManifest, m.exhibitTasks, m.multiExhibitTasks.length, m.exhibitTasksWithDataInput, m.r31Hits].map(cell)
    : Array(9).fill('—')

const cmdTable = (args: string[]): number => {
  const rootDir = args[0]
  if (!rootDir) {
    console.error('usage: plan-eval.ts table <root>')
    return 2
  }
  const base = ['tasks', 'waves', 'maxWidth', 'parallelism', 'exhibits', 'exhibit tasks', 'multi-exhibit', 'data-input', 'R31']
  const head = ['project', ...base, 'refusal', ...base.map(c => `split ${c}`), 'project diff empty']
  const rows = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`]
  const dirs = fs.readdirSync(rootDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
  for (const d of dirs) {
    const dir = path.join(rootDir, d)
    const m = readJson(path.join(dir, 'metrics.json'))
    if (!m) continue
    const sm = readJson(path.join(dir, 'split-metrics.json'))
    let diffEmpty = '—'
    try {
      diffEmpty = fs.readFileSync(path.join(dir, 'project-diff.txt'), 'utf8') === '' ? 'yes' : 'no'
    } catch {}
    rows.push(`| ${[d, ...metricCells(m), m.refusal ? `yes: ${String(m.reason).replace(/\|/g, '/')}` : 'no', ...metricCells(sm), diffEmpty].join(' | ')} |`)
  }
  console.log(rows.join('\n'))
  return 0
}

const main = async (): Promise<number> => {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'metrics') return cmdMetrics(rest)
  if (cmd === 'run') return cmdRun(rest)
  if (cmd === 'table') return cmdTable(rest)
  console.error('usage: plan-eval.ts metrics|run|table ...')
  return 2
}

if (import.meta.main) main().then(c => process.exit(c))

export {
  exhibitIds,
  ownedExhibits,
  planMetrics,
  metricsForPlan,
  evaluate,
  validateReview,
  applySplit,
  splitMetrics,
  plannerPrompt,
  reviewerPrompt,
  REVIEW_SCHEMA,
  PLANNER_SCHEMA,
  type Metrics,
  type Review,
}
