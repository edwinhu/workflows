#!/usr/bin/env bun
/**
 * plan-lint.ts — TIER 1 of work's plan review: the decidable part, computed.
 *
 *   bun ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/plan-lint.ts <plan.md | args.json> [--json]
 *
 * Exit 0 = no findings, 1 = findings reported, 2 = could not parse.
 *
 * Every rule here answers a question about the plan's own structured fields with no agent and no
 * repo access. A rule belongs here only if two readers must reach the same verdict from the plan
 * text alone; anything needing the tree is TIER 2 (pre-flight execution). Three exceptions. R23
 * READS the artifacts a ds plan's `## Data Outputs` declares (it executes nothing), because this is
 * the gate both work-dispatch.sh and work-redispatch.sh run, and a round-2 dispatch is where it pays.
 * R24 reads the checks layout (bin/workflow-check <wf> --list) and the script a mechanical check runs,
 * because the plan's `workflow:` is only kept if its checks are reached, and membership is the tree.
 * R29 runs that workflow's plan-only constraints (workflow-check <wf> --plan-only) on the plan text,
 * because a leg no task can fix should refuse the dispatch rather than fail every round.
 *
 * Accepts a work args object as well as a plan file so a round's dispatched arguments can be
 * linted directly — that is also what the rule corpus was validated against.
 */

import { spawn } from './lib/spawn.ts'

type Task = {
  id: string
  name: string
  work: string
  writablePaths: string[]
  acceptance: string
  redCommand: string | null
  /** The command whose exit code is the task's acceptance; only R28 reads it here. */
  acceptanceCmd?: string | null
  /** A human's filed reason this task carries no red gate. Recorded and echoed, never graded. */
  redDisposition: string | null
  dependsOn: string[]
  refs: string[]
  inputs?: string[]
  /** This task's own implement-leg agent; overrides the run-level `implementerAgentType`. */
  agentType?: string | null
}
type Lens = { key: string; text: string }
type Plan = {
  tasks: Task[]
  /** Paths the plan authors BEFORE dispatch; the guard lets the main thread write these. */
  scaffoldPaths?: string[]
  mechanicalChecks: { name: string; cmd: string }[]
  /**
   * `args.goalCheck` — the ONE command that settles the whole plan's objective, which the dispatch
   * arms a hold on. Optional: a plan that states none gets a check-less, judge-only hold.
   * Never a round verdict; `hold-lint.ts` refuses that as CRITICAL and R22 below reports it here,
   * one dispatch earlier than the arm would.
   */
  goalCheck?: string
  /** `args.goal` — the objective text the hold records and its judge rules on; R22 lints it too. */
  goal?: string
  /**
   * `args.goalSettledBy` — the run facts that settle `args.goal` with no judge: `red:ID`,
   * `mechanical:NAME`, `lens`, `rules`. The hold releases when all are settled (R27).
   */
  goalSettledBy?: string[]
  /** `args.ruleChecks` — the Jev rule runner whose verdicts gate the run as `rulesThatFailed`. */
  ruleChecks?: { name: string; cmd: string } | null
  /**
   * THE single review lens — `args.lens`, or the `Review lens:` line of the Run-sizing block.
   * `null` when the plan declares none, which is legal: `work` supplies a default prompt. Optional
   * on the type so a fixture built before the one-lens change still constructs a Plan.
   */
  lens?: Lens | null
  successCriteria: string[]
  verification: string[]
  testFirst: Record<string, string>
  source: 'md' | 'json'
  /** Verbatim `## Run sizing` section of the plan. */
  runSizingText?: string
  /** The whole plan markdown, when one is reachable: the file itself, or `planPath` from the args. */
  planText?: string
  /** The file `planText` was read from, absolute; R29 checks it in place when no temp copy can be made. */
  planFile?: string
  /** Root the `## Data Outputs` paths resolve against (R23). Default: the ds check's `--project-dir`, else cwd. */
  projectDir?: string
  /** Every agent-type value the args carry, by field name (R25). */
  agentFields?: { field: string; value: string }[]
  /** Every lens / scoredChecks `refs` entry the args carry, by field name (R26). Task refs are read off `tasks`. */
  refFields?: { field: string; value: string }[]
  /** Rows whose cell count differs from their header's, recorded at parse where the count exists. */
  tableArity?: { id: string; row: number; got: number; want: number; text: string }[]
  /** `args.authorityExtra` as dispatched (a preset expanded to its text); every task reads it (R30). */
  authorityExtra?: string
}
/**
 * The shape IMPLEMENT will run. `waves`/`criticalPath`/`widestWave` are null exactly when `cycle`
 * is not: a partial layering of an unschedulable graph would read as a plan that runs.
 */
type TaskEdge = {
  from: string
  to: string
  via: 'dependsOn' | 'data'
  path: string | null
}
type TaskGraph = {
  tasks: number
  waves: string[][] | null
  criticalPath: number | null
  widestWave: number | null
  cycle: string[] | null
  edges: TaskEdge[]
}
type Finding = {
  rule: string
  severity: 'critical' | 'major' | 'minor'
  where: string
  message: string
  evidence?: string
  autoDeclare?: { path: string; keyColumns: string; requiredWindow: string }
}

// ---------------------------------------------------------------- parsing

/** Split on unescaped pipes, edges included — cells legitimately carry `\|` in code spans. */
const splitCells = (line: string): string[] => {
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      cur += '|'
      i++
    } else if (line[i] === '|') {
      cells.push(cur)
      cur = ''
    } else cur += line[i]
  }
  cells.push(cur)
  return cells
}

/** A markdown table row's content cells: the leading and trailing pipe edges dropped. */
const splitRow = (line: string): string[] => splitCells(line).slice(1, -1).map(c => c.trim())

const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, '')

/** Numbered/bulleted list items under a `## <heading>` section, joined per item. */
const sectionItems = (md: string, heading: RegExp): string[] => {
  const lines = md.split('\n')
  const start = lines.findIndex(l => /^##\s/.test(l) && heading.test(l))
  if (start < 0) return []
  const items: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (/^##\s/.test(l)) break
    if (/^\s*(\d+\.|-)\s+/.test(l)) items.push(l.replace(/^\s*(\d+\.|-)\s+/, ''))
    else if (items.length && l.trim()) items[items.length - 1] += ' ' + l.trim()
  }
  return items
}

/** Everything under a `## <heading>` up to the next `## ` — prose and fences alike. */
const sectionText = (md: string, heading: RegExp): string => {
  const lines = md.split('\n')
  const start = lines.findIndex(l => /^##\s/.test(l) && heading.test(l))
  if (start < 0) return ''
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l))
  return lines.slice(start + 1, end < 0 ? lines.length : end).join('\n')
}

/**
 * Data rows of the first markdown table under `## <heading>` whose header contains every column in
 * `requiredCols` (case-insensitive), keyed by lowercase header name. Ignores fenced blocks and
 * separator rows (`|---|---|`).
 */
const sectionTableRows = (md: string, heading: RegExp, requiredCols: string[]): Record<string, string>[] => {
  const sec = sectionText(md, heading)
  if (!sec) return []
  let headers: string[] | null = null
  const rows: Record<string, string>[] = []
  let inFence = false
  for (const line of sec.split('\n')) {
    const t = line.trim()
    if (t.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!t.startsWith('|')) {
      if (headers) break
      continue
    }
    const cells = splitRow(line)
    if (!headers) {
      const lower = cells.map(c => c.toLowerCase())
      if (requiredCols.every(c => lower.includes(c))) headers = lower
      continue
    }
    if (cells.every(c => /^:?-+:?$/.test(c) || !c)) continue
    const row: Record<string, string> = {}
    headers.forEach((h, i) => {
      row[h] = (cells[i] ?? '').trim()
    })
    rows.push(row)
  }
  return rows
}

/** The fenced block under `## Run sizing`, which carries lenses, mechanical checks and test-first. */
const runSizing = (md: string): string => {
  const m = md.match(/##\s*Run sizing[^\n]*\n+```[^\n]*\n([\s\S]*?)```/)
  return m ? m[1] : ''
}

/**
 * Entries in a `Label: key — description` block are continued by indentation, so an entry is
 * joined until the next line that starts a new key at the same or lesser indent.
 */
const blockEntries = (block: string, label: RegExp): string[] => {
  const lines = block.split('\n')
  const start = lines.findIndex(l => label.test(l))
  if (start < 0) return []
  const first = lines[start].replace(label, '').trim()
  const out: string[] = first ? [first] : []
  const baseIndent = lines[start].search(/\S/)
  const keyIndent = lines[start].indexOf(first) >= 0 ? lines[start].indexOf(first) : baseIndent
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim()) continue
    const ind = l.search(/\S/)
    if (ind <= baseIndent) break
    if (ind === keyIndent) out.push(l.trim())
    else if (out.length) out[out.length - 1] += ' ' + l.trim()
  }
  return out
}

const parseMarkdown = (md: string): Plan => {
  const lines = md.split('\n')
  const tasks: Task[] = []
  const tableArity: NonNullable<Plan['tableArity']> = []
  let header: string[] | null = null
  let headerWidth = 0
  for (const [n, line] of lines.entries()) {
    if (!line.trim().startsWith('|')) {
      if (header) header = null
      continue
    }
    const cells = splitRow(line)
    if (!header) {
      const h = cells.map(norm)
      if (h.includes('id') && h.some(c => c.includes('acceptance'))) {
        header = h
        headerWidth = splitCells(line).length
      }
      continue
    }
    if (cells.every(c => /^:?-+:?$/.test(c) || !c)) continue
    // Recorded before the id check: a misaligned row can shift the id column out of existence, and
    // that row is exactly the one worth naming.
    const width = splitCells(line).length
    if (width !== headerWidth)
      tableArity.push({ id: cells[header.indexOf('id')] ?? '', row: n + 1, got: width - 2, want: headerWidth - 2, text: line.trim() })
    // `skip` keeps the loose `red` alias from claiming a `redDisposition` column that precedes it.
    const col = (skip: RegExp | null, ...names: string[]) => {
      const i = header!.findIndex(
        h => (!skip || !skip.test(h)) && names.some(n => h === n || h.includes(n)),
      )
      return i < 0 ? '' : (cells[i] ?? '')
    }
    const at = (...names: string[]) => col(null, ...names)
    const id = at('id')
    if (!id || id === '—') continue
    const dep = at('dependson')
    tasks.push({
      id,
      name: at('name'),
      work: at('work'),
      writablePaths: splitList(at('writablepaths', 'writable')),
      acceptance: at('acceptance'),
      redCommand: cleanCmd(col(/disposition/, 'redcommand', 'red')),
      redDisposition: cellText(at('reddisposition', 'disposition')),
      dependsOn: dep && dep !== '—' && dep !== '-' ? splitList(dep) : [],
      refs: splitList(at('refs')),
      inputs: splitList(at('inputs')),
    })
  }

  const rs = runSizing(md)
  const testFirst: Record<string, string> = {}
  for (const e of blockEntries(rs, /^\s*Test-first:\s*/)) {
    const m = e.match(/^([A-Za-z]\w*)\s*[—-]\s*(.*)$/)
    if (m) testFirst[m[1]] = cleanCmd(m[2]) ?? ''
  }
  const mech = blockEntries(rs, /^\s*Mechanical checks:\s*/).map(e => {
    const m = e.match(/^(\S+)\s*[—-]\s*(.*)$/)
    return { name: m ? m[1] : e, cmd: m ? (cleanCmd(m[2]) ?? '') : '' }
  })
  // ONE lens. `Review lens:` is the current label; `Review lenses:` is still read so a plan written
  // against the old spine lints rather than silently losing its lens. Either way the whole block is
  // the lens's CONDITION — R9/R10 grade that text, so a prose line is graded instead of discarded,
  // which is what happened when the parser insisted on a whitespace-free `key — description` form.
  const lensOf = (label: RegExp): Lens | null => {
    const entries = blockEntries(rs, label)
    if (!entries.length) return null
    const joined = entries.join(' ').trim()
    if (!joined) return null
    // The separator must be a dash WITH whitespace on both sides. A bare `-` matches inside a word, so
    // `gate-integrity, spine-fidelity` otherwise parses as key `gate` and condition `integrity, …`.
    const m = joined.match(/^(\S+)\s+[—–-]\s+([\s\S]*)$/)
    return m && m[2].trim() ? { key: m[1], text: m[2].trim() } : { key: 'lens', text: joined }
  }

  return {
    tasks,
    mechanicalChecks: mech,
    lens: lensOf(/^\s*Review lens(?:es)?:\s*/),
    successCriteria: sectionItems(md, /Success criteria/i),
    verification: sectionItems(md, /Verification/i),
    testFirst,
    // Declared in the dispatch block, not the prose; a markdown-only lint sees none.
    scaffoldPaths: [],
    source: 'md',
    runSizingText: sectionText(md, /Run sizing/i),
    planText: md,
    tableArity,
  }
}

const splitList = (s: string): string[] =>
  s
    .split(/[,\n]/)
    .map(x => x.replace(/`/g, '').trim())
    .filter(x => x && x !== '—' && x !== '-' && x !== '[]')

/** A prose cell: backticks stripped, an em-dash placeholder read as empty. */
const cellText = (s: string): string | null => {
  const v = (s ?? '').replace(/`/g, '').trim()
  return !v || v === '—' || v === '-' ? null : v
}

/** Strip a markdown code span and a trailing parenthetical gloss from a command cell. */
const cleanCmd = (s: string): string | null => {
  if (!s) return null
  const span = s.match(/`([^`]+)`/)
  const v = (span ? span[1] : s).trim()
  return !v || v === '—' || v === '-' ? null : v
}

const parseArgs = (j: any): Plan => ({
  ...(typeof j.projectDir === 'string' && j.projectDir ? { projectDir: j.projectDir } : {}),
  // An unexpanded preset object (an args.json read raw) contributes only its own `extra` text.
  ...(typeof j.authorityExtra === 'string'
    ? { authorityExtra: j.authorityExtra }
    : typeof j.authorityExtra?.extra === 'string' ? { authorityExtra: j.authorityExtra.extra } : {}),
  scaffoldPaths: Array.isArray(j.scaffoldPaths) ? j.scaffoldPaths.filter((x: any) => typeof x === 'string') : [],
  tasks: (j.tasks ?? []).map((t: any) => ({
    id: t.id ?? '',
    name: t.name ?? '',
    work: t.work ?? '',
    writablePaths: t.writablePaths ?? [],
    acceptance: t.acceptance ?? '',
    redCommand: t.redCommand ?? null,
    acceptanceCmd: typeof t.acceptanceCmd === 'string' ? t.acceptanceCmd : null,
    redDisposition: typeof t.redDisposition === 'string' ? t.redDisposition : null,
    dependsOn: t.dependsOn == null ? [] : Array.isArray(t.dependsOn) ? t.dependsOn : [t.dependsOn],
    refs: t.refs ?? [],
    inputs: Array.isArray(t.inputs) ? t.inputs : [],
    agentType: typeof t.agentType === 'string' ? t.agentType : null,
  })),
  agentFields: [
    ['implementerAgentType', j.implementerAgentType],
    ['verifierAgentType', j.verifierAgentType],
    ['lens.agentType', j.lens?.agentType],
    ...(j.tasks ?? []).map((t: any) => [`tasks[${t.id ?? ''}].agentType`, t.agentType]),
    ...(Array.isArray(j.scoredChecks) ? j.scoredChecks : []).map((s: any) => [`scoredChecks[${s?.key ?? ''}].agentType`, s?.agentType]),
    ...(Array.isArray(j.attempts) ? j.attempts : []).map((a: any) => [`attempts[${a?.key ?? ''}].agentType`, a?.agentType]),
  ]
    .filter(([, v]) => typeof v === 'string')
    .map(([field, value]) => ({ field, value })),
  refFields: [
    ...(Array.isArray(j.lens?.refs) ? j.lens.refs.map((v: any) => ['lens.refs', v]) : []),
    ...(Array.isArray(j.scoredChecks) ? j.scoredChecks : []).flatMap((s: any) =>
      Array.isArray(s?.refs) ? s.refs.map((v: any) => [`scoredChecks[${s?.key ?? ''}].refs`, v]) : []),
  ]
    .filter(([, v]) => typeof v === 'string')
    .map(([field, value]) => ({ field, value })),
  mechanicalChecks: (j.mechanicalChecks ?? []).map((m: any) => ({
    name: m.name ?? m.key ?? '',
    cmd: m.cmd ?? '',
  })),
  // Absent is the common case and legal; a present-but-unusable value is a finding, not a silent ''.
  goalCheck: j.goalCheck === undefined || j.goalCheck === null ? undefined : String(j.goalCheck),
  goal: j.goal === undefined || j.goal === null ? undefined : String(j.goal),
  goalSettledBy: Array.isArray(j.goalSettledBy) ? j.goalSettledBy.filter((x: any) => typeof x === 'string') : undefined,
  ruleChecks:
    j.ruleChecks && typeof j.ruleChecks === 'object' && typeof j.ruleChecks.name === 'string'
      ? { name: j.ruleChecks.name, cmd: typeof j.ruleChecks.cmd === 'string' ? j.ruleChecks.cmd : '' }
      : null,
  // `args.lens` — one object, so there is one lens to grade. A caller still passing the retired
  // `reviewLenses` array supplies NO lens here; workflow.js refuses that arg outright, so the loud
  // failure is there rather than in a lint rule that would have to guess which entry was meant.
  lens:
    j.lens && typeof j.lens === 'object' && !Array.isArray(j.lens)
      ? { key: 'lens', text: typeof j.lens.prompt === 'string' ? j.lens.prompt : '' }
      : null,
  successCriteria: [],
  verification: [],
  testFirst: Object.fromEntries(
    (j.tasks ?? []).filter((t: any) => t.redCommand).map((t: any) => [t.id, t.redCommand]),
  ),
  source: 'json',
})

// ---------------------------------------------------------------- helpers

// A path, not a prose token: no interior extension, so `bridge.ts/server.ts` is two names, not one.
const ARTIFACT = /(?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|mjs|sh|json|md|toml|sql|py)\b/g
const artifactsIn = (s: string): string[] => [...new Set((s ?? '').match(ARTIFACT) ?? [])]

/** An assertion script — the class that must not be authored by the task it gates. */
const isAssertionScript = (a: string) => /(^|\/)(assert|verify|check)[\w-]*\.(sh|ts)$/.test(a)

/** A clause counts as commanded when it names something a shell could run. */
const RUNNABLE =
  /(^|[\s`(])(bash|sh|ls|test|stat|bun|bunx|npm|npx|node|deno|cargo|go|make|git|rg|grep|jq|systemctl|curl|python3?|pytest|\.\/)\s/
// A bare executable path is as runnable as one with an explicit interpreter.
const isRunnable = (v: string): boolean =>
  RUNNABLE.test(' ' + v + ' ') || /^(?:[\w.-]+\/)*[\w-]+\.(?:sh|ts|js|py)\b/.test(v)

// Stricter than `isRunnable` for prose: a bare filename in a sentence is a noun, not a claim, so an
// executable path only counts as a stated command when it carries at least one argument.
const isProseCommand = (v: string): boolean =>
  RUNNABLE.test(' ' + v + ' ') ||
  /^(?:[\w.-]+\/)*[\w-]+\.(?:sh|ts|js|py)\b\s+\S/.test(v.trim())

/** Code spans in a clause, backticks stripped. */
const spansIn = (clause: string): string[] =>
  (clause.match(/`[^`]+`/g) ?? []).map(s => s.replace(/`/g, '').trim())

const hasCommand = (clause: string): boolean => spansIn(clause).some(isRunnable)

/** Runnable code spans, whitespace-collapsed so two spellings of one command compare equal. */
const commandsIn = (s: string): string[] =>
  spansIn(s ?? '').filter(isRunnable).map(v => v.replace(/\s+/g, ' ').trim())

/** Suite-level words whose presence in a clause is answered by a mechanical check that runs them. */
const SUITE = /\b(tests?|typecheck|tsc|build|lint|dependenc\w+)\b/gi

/**
 * "all pre-existing tests pass" states no command and needs none: the run's `tests` mechanical check
 * executes it. A clause is unchecked only when NOTHING — inline command, named artifact, or
 * mechanical check — can evaluate it.
 */
const coveredByMechanical = (clause: string, mech: { cmd: string }[]): boolean => {
  const tokens = [
    ...artifactsIn(clause),
    ...(clause.match(SUITE) ?? []).map(t => t.toLowerCase().replace(/s$/, '')),
  ]
  return tokens.some(t => mech.some(m => m.cmd.toLowerCase().includes(t.toLowerCase())))
}

/**
 * A clause whose truth is a lens's or a rule runner's VERDICT. A task's verifier runs in the round's
 * agents stage, before work-checks.sh runs the rules and before the lens reads the digest, so the only
 * such verdict it could ever see is last round's, judged on the tree before this task's fix. Both
 * already gate the run: the lens through its surviving blocking findings, ruleChecks through
 * `rulesThatFailed`. MET/VIOLATED are rule-check's own verdict words, matched case-sensitively.
 */
const VERDICT_SOURCE = /\blens(?:'s|es)?\b|\b[\w-]+-auditor\b|\brule-check\b/i
const VERDICT_CLAIM = /\bsurviv(?:ing|es?|ed)\b|\b(?:returns?|reports?|raises?|flags?)\s+no\b/i
const RULE_WORD = /\b(?:MET|VIOLATED)\b/
/** A hyphenated rule id (`N-UNCITED`) carrying a verdict word: a hold judge's bare "goal MET" is not one. */
const RULE_ID_VERDICT = /\b[A-Z][A-Z0-9]*-[A-Z0-9][A-Z0-9-]*\b[^.;]*?\b(?:MET|VIOLATED)\b/
const namesVerdict = (clause: string, ruleRunner: string): boolean => {
  const claims = VERDICT_CLAIM.test(clause) || RULE_WORD.test(clause)
  return (VERDICT_SOURCE.test(clause) && claims) || RULE_ID_VERDICT.test(clause) ||
    (ruleRunner !== '' && clause.includes(ruleRunner) && claims)
}

/** Acceptance cells are semicolon-delimited by work's own plan convention. */
const clausesOf = (acceptance: string): string[] => {
  const text = acceptance ?? ''
  const sentences = text.split(/(?<=\.)\s+(?=[A-Z`])/).filter(s => s.trim())
  // Multi-sentence acceptance is prose: split on sentences, where `;` is punctuation, not structure.
  if (sentences.length > 1) return sentences.map(c => c.trim()).filter(Boolean)
  const out: string[] = []
  let cur = ''
  let inSpan = false
  for (const ch of text) {
    if (ch === '`') inSpan = !inSpan
    if (ch === ';' && !inSpan) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map(c => c.trim()).filter(Boolean)
}

/**
 * R30's three predicates. A provenance verification (`verify_provenance`, or `provenance` then gate,
 * verif* or check within three words) must share ONE sentence with `exit 0`/`exits 0`, so a plan that
 * mentions provenance in one sentence and an exit code in another is not caught.
 */
const PROVENANCE = /\bverify_provenance\b|\bprovenance(?:[\s_-]+[\w-]+){0,3}?[\s_-]+(?:gate|verif\w*|check\w*)\b/i
const EXIT_ZERO = /\bexits?\s+0\b/i
const ONE_JOB = /\b(?:exactly\s+)?one\s+(?:batch\s+)?job\b/i
/** A reject or unfound word followed, within its clause, by what happens to those records. */
const REJECT_DISPOSITION = /\b(?:reject\w*|unfound)\b.*?\b(?:polic\w*|disposition\w*|exclud\w*|drop\w*|listed|report\w*|allow\w*|tolera\w*)/i
const REJECT_THRESHOLD = /\bat\s+least\s+\d+(?:\.\d+)?\s*(?:%|percent\b|of\s+\d+)|(?:<=|≤|\bat\s+most\b|\bno\s+more\s+than\b)\s*\d+\s+reject/i
/** A period inside a filename (`verify_provenance.py`) ends nothing: only one followed by space does. */
const sentencesOf = (s: string): string[] => (s ?? '').split(/(?<=[.!?])\s+|\n+/).filter(x => x.trim())
const hasRejectDisposition = (text: string): boolean =>
  REJECT_THRESHOLD.test(text) || text.split(/[.;!?](?=\s|$)|\n/).some(c => REJECT_DISPOSITION.test(c))
/** The sentence that joins a provenance verification to a required exit 0, or null. */
const provenanceExitGate = (t: Task): string | null => {
  for (const s of [t.work, t.acceptance, t.acceptanceCmd ?? ''].flatMap(sentencesOf))
    if (PROVENANCE.test(s) && EXIT_ZERO.test(s)) return s.trim()
  // acceptanceCmd is the command whose exit 0 accepts the task: naming the verifier there joins the two.
  return t.acceptanceCmd && PROVENANCE.test(t.acceptanceCmd) ? t.acceptanceCmd.trim() : null
}

const pathOverlap = (a: string, b: string): boolean => {
  const na = a.replace(/\/+$/, '')
  const nb = b.replace(/\/+$/, '')
  return na === nb || na.startsWith(nb + '/') || nb.startsWith(na + '/')
}

const coveredBy = (path: string, globs: string[]): boolean =>
  globs.some(g => pathOverlap(path, g.replace(/\*+$/, '').replace(/\/+$/, '')))

/** Resolve a declared Data Output path against `root`, stripping surrounding backticks. */
const absOut = (root: string, raw: string): string => {
  const pathMod = require('node:path')
  const clean = raw.trim().replace(/^`|`$/g, '')
  return pathMod.isAbsolute(clean) ? pathMod.resolve(clean) : pathMod.resolve(root, clean)
}

/** Resolve a writablePaths entry against `root`, stripping backticks, trailing wildcards and slashes. */
const normGlob = (root: string, g: string): string => {
  const pathMod = require('node:path')
  const trimmed = g.trim().replace(/^`|`$/g, '').replace(/\*+$/, '').replace(/\/+$/, '')
  if (!trimmed) return g.trim().startsWith('/') ? '/' : ''
  return pathMod.isAbsolute(trimmed) ? pathMod.resolve(trimmed) : pathMod.resolve(root, trimmed)
}

/** True when `path` (resolved against `root`) falls inside any entry of `globs` (likewise resolved). */
const inWritable = (root: string, path: string, globs: string[]): boolean =>
  coveredBy(absOut(root, path), globs.map(g => normGlob(root, g)).filter(Boolean))

/**
 * M1. A finding's `file` is written by a model reading a diff, so it routinely carries a location:
 * `a/b.go:135`, `a/b.go:135-140`, `a/b.go:135:8`. `writablePaths` name PATHS, so the suffix has to come
 * off before `coveredBy` — with it on, every located finding maps to no task, the round falls back to
 * FULL, and FULL re-probes red commands the last round already fixed (`red-not-red`). The loop dead-ends
 * on work that is done. ONE implementation, exported, because a second spelling of this regex is how
 * the range form (`:135-140`) stayed unhandled after the single-line form was fixed.
 */
const stripLineSuffix = (file: string): string => String(file ?? '').replace(/:\d+(?:-\d+)?(?::\d+)?$/, '')

const TASK_GRAPH_BEGIN = '// ── task-graph:begin (pure; plan-lint.ts compiles exactly these lines) ──'
const TASK_GRAPH_END = '// ── task-graph:end ──'

type TaskDep = { id: string; via: 'dependsOn' | 'data'; path: string | null }
type DerivedTaskGraph = { deps: Record<string, TaskDep[]>; edges: TaskEdge[] }
type LayeredTaskGraph<T> = { waves: T[][] | null; cycle: string[] | null }

/** Compile the pure task-graph block straight out of workflow.js so there is one implementation. */
const { deriveTaskGraph, layerTaskGraph } = ((): {
  deriveTaskGraph: (tasks: Task[], projectDir?: string) => DerivedTaskGraph
  layerTaskGraph: <T extends { id: string }>(
    list: T[],
    deps: Record<string, TaskDep[]>,
    activeIds?: Set<string>,
  ) => LayeredTaskGraph<T>
} => {
  const fs = require('node:fs')
  const path = require('node:path')
  const srcPath = path.join(import.meta.dir, '..', 'workflow.js')
  const src = fs.readFileSync(srcPath, 'utf8')
  const start = src.indexOf(TASK_GRAPH_BEGIN)
  if (start < 0) throw new Error(`plan-lint: missing marker "${TASK_GRAPH_BEGIN}" in ${srcPath}`)
  const afterStart = start + TASK_GRAPH_BEGIN.length
  const end = src.indexOf(TASK_GRAPH_END, afterStart)
  if (end < 0) throw new Error(`plan-lint: missing marker "${TASK_GRAPH_END}" in ${srcPath}`)
  const block = src.slice(afterStart, end)
  return new Function(`${block}\n; return { deriveTaskGraph, layerTaskGraph }`)()
})()

/**
 * Derived + hand-dependsOn task graph, compiled from workflow.js so lint, dispatch and execution
 * share one layering. Hand edges to unknown ids are dropped; a self-edge stays and surfaces as a cycle.
 */
const taskGraph = (tasks: Task[], projectDir?: string): TaskGraph => {
  const ids = new Set(tasks.map(t => t.id))
  const derived = deriveTaskGraph(tasks, projectDir)
  const edges = derived.edges.filter(e => ids.has(e.from) && ids.has(e.to))
  const layered = layerTaskGraph(tasks, derived.deps, ids)
  if (layered.cycle) {
    return { tasks: tasks.length, waves: null, criticalPath: null, widestWave: null, cycle: layered.cycle, edges }
  }
  const waves = layered.waves!.map(w => w.map(t => t.id))
  return {
    tasks: tasks.length,
    waves,
    criticalPath: waves.length,
    widestWave: waves.reduce((m, w) => Math.max(m, w.length), 0),
    cycle: null,
    edges,
  }
}

const escMermaid = (s: string): string =>
  s.replace(/\r?\n/g, ' ').replace(/"/g, '#quot;').replace(/\|/g, '#124;')

/** Generated Mermaid wave diagram for an acyclic non-empty task graph; null otherwise. */
const mermaidOf = (g: TaskGraph, tasks: Pick<Task, 'id' | 'name'>[] = []): string | null => {
  if (!g.tasks || g.cycle || !g.waves) return null
  const byId = new Map(tasks.map(t => [t.id, t]))
  const taskLabel = (id: string): string => {
    const raw = (byId.get(id)?.name ?? '').trim()
    if (!raw || raw === id) return escMermaid(id)
    const clipped = raw.length > 40 ? raw.slice(0, 40) : raw
    return `${escMermaid(id)}: ${escMermaid(clipped)}`
  }
  const lines: string[] = ['```mermaid', 'flowchart LR']
  g.waves.forEach((wave, i) => {
    lines.push(`  subgraph W${i + 1}["wave ${i + 1}"]`)
    for (const id of wave) lines.push(`    ${id}["${taskLabel(id)}"]`)
    lines.push('  end')
  })
  for (const e of g.edges ?? []) {
    if (e.via === 'data') lines.push(`  ${e.from} -->|${escMermaid(e.path ?? '')}| ${e.to}`)
    else lines.push(`  ${e.from} -.->|dependsOn| ${e.to}`)
  }
  lines.push('```')
  return lines.join('\n')
}

/** The two summary lines plus a generated Mermaid block when acyclic; `null` when there is nothing to lay out. */
const formatGraph = (g: TaskGraph, tasks: Pick<Task, 'id' | 'name'>[] = []): string | null => {
  if (!g.tasks) return null
  if (g.cycle)
    return `  waves: NONE — dependency cycle among ${g.cycle.join(', ')}; IMPLEMENT cannot be ordered`
  const header =
    `  waves ${g.waves!.length}: ${g.waves!.map(w => w.join(',')).join(' | ')}\n` +
    `  critical path ${g.criticalPath} of ${g.tasks} tasks — widest wave ${g.widestWave}`
  const diagram = mermaidOf(g, tasks)
  return diagram ? `${header}\n${diagram}` : header
}

/** Case-insensitive: LENS_SCHEMA's enum is lowercase, so a lens instructing ``major`` is naming
 *  the exact string the gate compares — the most correct form, not a near miss. */
const SEVERITY = /\b(CRITICAL|MAJOR|MINOR)\b/i
/** The two forms a round amendment is written in. The mixed-case one needs its dash: `round 3` in
 *  ordinary prose is not a marker. */
const ROUND_MARKER = /\bROUND \d+\b|\bRound \d+\s*[—–-]/g
const SHELL_META = /(\|\||&&|[;|><])/
/** Verbatim workflow.js RED_COMMAND_OPERATORS — the two must not disagree about what a gate may contain. */
const RED_COMMAND_OPERATORS = /[;&|`$><(){}\n\r]/

/**
 * The words of each simple command in `cmd`, as bash hands them to the program: single quotes keep
 * every backslash, double quotes and bare words fold `\\` to one. Only what R28 needs — no
 * expansion, and `|`, `&`, `;` and newline end a command.
 */
const shellCommands = (cmd: string): string[][] => {
  const out: string[][] = []
  let words: string[] = [], w: string | null = null, i = 0
  const end = () => { if (w !== null) words.push(w); w = null }
  while (i < cmd.length) {
    const c = cmd[i]
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1), k = j < 0 ? cmd.length : j
      w = (w ?? '') + cmd.slice(i + 1, k); i = k + 1
    } else if (c === '"') {
      w = w ?? ''
      for (i++; i < cmd.length && cmd[i] !== '"'; i++)
        w += cmd[i] === '\\' && '$`"\\\n'.includes(cmd[i + 1] ?? '') ? cmd[++i] : cmd[i]
      i++
    } else if (c === '\\') {
      w = (w ?? '') + (cmd[i + 1] ?? ''); i += 2
    } else if (/[|&;\n]/.test(c)) {
      end(); if (words.length) out.push(words); words = []; i++
    } else if (/\s/.test(c)) {
      end(); i++
    } else {
      w = (w ?? '') + c; i++
    }
  }
  end(); if (words.length) out.push(words)
  return out
}

/** Pattern-bearing words of a grep -E/-P, egrep or rg invocation that carry a doubled backslash before an escape letter. */
const overEscapedPatterns = (cmd: string): string[] =>
  shellCommands(cmd).flatMap(words => {
    while (words.length && (/^\w+=/.test(words[0]) || ['!', 'command', 'env', 'time', 'sudo'].includes(words[0])))
      words = words.slice(1)
    const prog = (words[0] ?? '').split('/').pop()!
    const flags = words.slice(1).filter(x => x.startsWith('-'))
    const short = flags.filter(x => /^-[A-Za-z]+$/.test(x)).join('')
    const fixed = /F/.test(short) || flags.includes('--fixed-strings')
    const regex =
      prog === 'egrep' || prog === 'rg' ||
      (prog === 'grep' && (/[EP]/.test(short) || flags.some(x => x === '--extended-regexp' || x === '--perl-regexp')))
    return regex && !fixed ? words.slice(1).filter(x => /\\\\[bBdDwWsS]/.test(x)) : []
  })

// ---------------------------------------------------------------- rules

const BUILTIN_AGENTS = new Set(['Explore', 'Plan', 'general-purpose', 'statusline-setup', 'claude'])
/** An agent file in this plugin, the user's agents dir or the project's .claude/agents; `p:n` reads plugin p's dirs. */
const agentResolves = (name: string, projectDir?: string): boolean => {
  const { existsSync } = require('node:fs')
  const { join } = require('node:path')
  const home = require('node:os').homedir()
  const [pl, n] = name.includes(':') ? name.split(':') : [null, name]
  const roots = pl ? [join(home, '.claude', 'skills', pl)] : [join(import.meta.dir, '..', '..', '..')]
  return [
    ...roots.flatMap(r => [join(r, 'user-agents', `${n}.md`), join(r, 'agents', `${n}.md`)]),
    ...(pl ? [] : [join(home, '.claude', 'agents', `${n}.md`), ...(projectDir ? [join(projectDir, '.claude', 'agents', `${n}.md`)] : [])]),
  ].some(c => existsSync(c))
}

const lint = async (p: Plan, agentExists: (name: string) => boolean = n => agentResolves(n, p.projectDir)): Promise<Finding[]> => {
  const f: Finding[] = []
  const add = (
    rule: string,
    severity: Finding['severity'],
    where: string,
    message: string,
    evidence?: string,
    autoDeclare?: Finding['autoDeclare'],
  ) => f.push({ rule, severity, where, message, evidence, ...(autoDeclare ? { autoDeclare } : {}) })

  const byId = new Map(p.tasks.map(t => [t.id, t]))
  const mechCmds = new Set(p.mechanicalChecks.map(m => m.cmd.replace(/\s+/g, ' ').trim()))
  // Which task delivers a given artifact: it is named in the task's work and lands in its
  // writablePaths. Used by both the dependsOn rule and the self-gating rule.
  // A work cell routinely names a deliverable by bare filename ("three scripts under scripts/:
  // assert-x.sh") — resolve those against the task's own writable dirs, and register both spellings
  // so a gate that writes the full path still matches.
  const deliverer = new Map<string, string>()
  for (const t of p.tasks)
    for (const a of artifactsIn(t.work)) {
      const forms = new Set([a])
      if (!a.includes('/'))
        for (const w of t.writablePaths)
          if (w.endsWith('/')) forms.add(w + a)
      for (const form of forms)
        if (coveredBy(form, t.writablePaths) && !deliverer.has(form)) deliverer.set(form, t.id)
    }

  const graph = taskGraph(p.tasks, p.projectDir)
  const depsById = new Map<string, string[]>()
  for (const e of graph.edges) {
    const ds = depsById.get(e.to) ?? []
    ds.push(e.from)
    depsById.set(e.to, ds)
  }

  // R0 — scaffoldPaths is a hole in the write guard, so a scaffold that swallows a whole task's
  // writable surface is a blanket disarm wearing a declaration. The legitimate shape is narrow: the
  // one stub a redCommand needs in order to fail behaviourally instead of failing to import.
  // Callers construct Plan objects directly (the tests, and work's own round linting), so this
  // key is not guaranteed present even though the type declares it.
  const scaffold = p.scaffoldPaths ?? []
  // Containment, not overlap: `coveredBy` is symmetric, so a stub `src/stub.py` would read as
  // "covering" the directory `src/` and flag the very shape this rule is meant to permit.
  const trim = (x: string) => x.replace(/\*+$/, '').replace(/\/+$/, '')
  const inside = (child: string, parent: string) =>
    trim(child) === trim(parent) || trim(child).startsWith(trim(parent) + '/')
  for (const t of p.tasks) {
    if (!t.writablePaths.length || !scaffold.length) continue
    if (t.writablePaths.every(w => scaffold.some(sp => inside(w, sp))))
      add(
        'scaffold-swallows-task',
        'major',
        `task ${t.id}`,
        `every writablePath of this task is inside scaffoldPaths, so the main thread may write the task's entire surface before it is ever dispatched — name the specific stub, not the task's directory`,
        `${t.writablePaths.join(', ')} ⊆ ${scaffold.join(', ')}`,
      )
  }

  for (const t of p.tasks) {
    const where = `task ${t.id}`

    if (/code each (filing|document)|hand-code|label each (filing|document)|agents? read each (filing|document)/i.test(t.work)) {
      add(
        'per-document-batch-extraction',
        'major',
        where,
        'Per-document LLM coding or extraction must be launched as a batch job (batch-router: claude-batch, openai-batch or gemini-vertex) on pre-cut excerpts, not agents reading each document.',
        t.work
      )
    }

    // R1b — an acceptance clause gating on a lens or rule verdict, which no verifier can read.
    const verdictClauses = clausesOf(t.acceptance).filter(c => namesVerdict(c, p.ruleChecks?.name ?? ''))
    for (const c of verdictClauses)
      add(
        'acceptance-names-a-verdict',
        'major',
        where,
        "acceptance clause gates on a lens or rule verdict, which the task's verifier cannot read: it runs before this round's rules and lens, so it could only see last round's verdict on the tree before this fix. Drop the clause — a rule verdict already gates the run through ruleChecks (rulesThatFailed), a lens verdict through the lens prompt's checklist and its surviving findings — and keep the acceptance to commands that are false before the work and true after it",
        c.length > 160 ? c.slice(0, 157) + '…' : c,
      )

    // R1 — an acceptance clause no command checks. The single largest class in the corpus.
    for (const c of clausesOf(t.acceptance)) {
      if (verdictClauses.includes(c)) continue
      if (!hasCommand(c) && !coveredByMechanical(c, p.mechanicalChecks))
        add(
          'acceptance-clause-uncommanded',
          'minor',
          where,
          'acceptance clause names no runnable command, so nothing at the gate can evaluate it',
          c.length > 160 ? c.slice(0, 157) + '…' : c,
        )
    }

    // R18 — `$?` after a pipeline is the LAST stage's status, so the command being asserted is not
    // the one whose exit code is read. `||` is not a pipeline.
    for (const c of clausesOf(t.acceptance)) {
      const piped = /\|/.test(c.replace(/\|\|/g, ''))
      const readsStatus = /\$\?/.test(c) || /PIPESTATUS/.test(c)
      const guarded = /set\s+-[a-zA-Z]*o\s+pipefail/.test(c) || /\$\{PIPESTATUS\[0\]\}/.test(c)
      if (piped && readsStatus && !guarded)
        add(
          'pipeline-exit-code',
          'major',
          where,
          'clause pipes and then reads `$?`, which is the last stage\'s status — the command being asserted is not the one whose exit code is read; use `set -o pipefail`, `${PIPESTATUS[0]}`, or redirect to a file',
          c.length > 160 ? c.slice(0, 157) + '…' : c,
        )
    }

    // R19 — a mechanical check runs whether or not this task did anything, so an acceptance made
    // only of them is true before the work starts. Unless it is the task's OWN redCommand:
    // red-at-dispatch refuses the round when that exits 0 before the work (`red-not-red`), so the
    // clause is proven false-before — and a terminal task's acceptance has no other honest form.
    const acceptCmds = commandsIn(t.acceptance)
    const ownRed = (t.redCommand ?? '').replace(/\s+/g, ' ').trim()
    if (acceptCmds.length && acceptCmds.every(c => mechCmds.has(c)) && !acceptCmds.includes(ownRed)) {
      const ev = acceptCmds.join(' ; ')
      add(
        'acceptance-is-the-mechanical-check',
        'major',
        where,
        'every command in the acceptance is also a mechanicalCheck, which runs whether or not this task did anything — the acceptance needs one clause that is false before the work and true after it',
        ev.length > 160 ? ev.slice(0, 157) + '…' : ev,
      )
    }

    // R2 — a red gate, or the filed reason there is none. A task whose work is already complete
    // can satisfy no executable gate (red-at-dispatch refuses a command that exits 0), so
    // `redDisposition` records the human's claim instead; dispatch echoes it. Its CONTENT is
    // judgement and is deliberately not graded — non-empty is the whole check.
    const disposition = (t.redDisposition ?? '').trim()
    if (t.redCommand && disposition)
      add(
        'red-both-declared',
        'major',
        where,
        'task declares both redCommand and redDisposition — it cannot be both red-gated and dispositioned; pick one',
        disposition,
      )
    else if (!t.redCommand && !disposition)
      add(
        'redcommand-missing',
        'major',
        where,
        'task declares no redCommand and no redDisposition, so it is neither red-gated nor accounted for',
      )

    if (!t.redCommand && disposition && workflowOf(p.planText) === 'dev' && !/^(no-behaviour|already-covered):\s*\S/.test(disposition))
      add(
        'dev-red-disposition',
        'major',
        where,
        'a dev task carries a redCommand; its one sanctioned exception is redDisposition starting `no-behaviour:` (docs/config/rename, nothing to pin) or `already-covered:` (name the test that already pins it), each with a reason',
        disposition,
      )

    if (t.redCommand) {
      const rc = t.redCommand

      // R3 — a gate satisfiable by `touch` + `chmod +x` probes existence, never behaviour.
      if (/^\s*(ls|stat|test\s+-[fxer]+)\b/.test(rc) && !SHELL_META.test(rc))
        add(
          'redcommand-existence-only',
          'major',
          where,
          'redCommand tests only that files exist — satisfiable by `touch`, so no behaviour is gated',
          rc,
        )

      // R5 — the same character class workflow.js refuses (RED_COMMAND_OPERATORS). A `bash -c`
      // wrapper is NOT an exemption there: the probe runs the string verbatim, so any operator is
      // arbitrary code with the probe's authority. A gate this rule passes must be one invocation.
      if (RED_COMMAND_OPERATORS.test(rc))
        add(
          'gate-shell-operator',
          'major',
          where,
          'redCommand contains a shell operator; work rejects every one of `; & | ` $ > < ( ) { }` and newline at arg-validation, wrapper or not — the gate must be a single invocation',
          rc,
        )

      // R4 — a relative gate path is only safe if every other gate agrees about cwd.
      const rel = rc.match(/(?:^|\s)((?!\/)[\w.-]+\/[\w./-]+)/)
      if (rel && p.mechanicalChecks.some(m => /\bcd\s+\//.test(m.cmd)))
        add(
          'redcommand-relative-path',
          'minor',
          where,
          'redCommand uses a repo-relative path while mechanical checks `cd` to an absolute root first — the two disagree about cwd',
          rc,
        )
    }

    // R28 — a doubled backslash before a regex escape letter reaches grep as a literal backslash
    // plus a plain letter, so the pattern can never match: a never-passable gate. Measured
    // 2026-10-23, an acceptanceCmd generated through json.dumps cost a whole round this way.
    for (const [field, cmd] of [['acceptanceCmd', t.acceptanceCmd], ['redCommand', t.redCommand]] as const)
      for (const pat of overEscapedPatterns(cmd ?? ''))
        add(
          'regex-over-escaped',
          'major',
          `${where} ${field}`,
          `${field} hands grep/rg a pattern with a doubled backslash before an escape letter — the program receives a literal backslash, so the pattern can never match. Likely JSON over-escaping (Python json.dumps of an already-escaped string, or \`\\\\\\\\b\` written in raw JSON); write the single-backslash form (\`\\b\` inside single quotes)`,
          pat,
        )

    // R8 — a gate the task itself writes is circular: the task grades its own homework.
    const gateArtifacts = [
      ...artifactsIn(t.redCommand ?? ''),
      ...artifactsIn(t.acceptance),
    ]
    // Running code you just wrote is the point of a red gate; authoring the ASSERTION that grades
    // you is not — that is the circular case, so this fires only on assertion scripts.
    const selfGated = [...new Set(gateArtifacts)].filter(
      a => deliverer.get(a) === t.id && isAssertionScript(a),
    )
    if (selfGated.length)
      add(
        'self-gating-task',
        'major',
        where,
        `gate runs ${selfGated.length} assertion script(s) this same task delivers — the task grades itself`,
        selfGated.join(', '),
      )

    // R7 — a gate that depends on another task's artifact without an edge (hand or derived) ordering them.
    for (const a of new Set(gateArtifacts)) {
      const d = deliverer.get(a)
      if (d && d !== t.id && !graph.edges.some(e => e.from === d && e.to === t.id))
        add(
          'dependson-missing',
          'major',
          where,
          `gate runs \`${a}\`, delivered by ${d}, but no edge orders ${t.id} after ${d} — list \`${a}\` in inputs, or add dependsOn`,
          a,
        )
    }

    // R15 — an acceptance clause that names a file the task must produce, outside its writable set.
    // NOTE: "acceptance names a file no task may create" is deliberately NOT a rule here. Tier 1
    // cannot tell a missing artifact from one that already exists in the tree; that is TIER 2.

    // R14 — a deliverable the plan mandates but no gate anywhere runs or inspects.
    const gateSurface = [
      t.acceptance,
      t.redCommand ?? '',
      ...p.mechanicalChecks.map(m => m.cmd),
      ...p.tasks.map(x => x.acceptance),
    ].join(' ')
    // Scoped to artifacts that exist in order to be RUN — assertion scripts and tests. A source
    // file named in `work` is gated through behaviour, not by name.
    for (const a of artifactsIn(t.work))
      if (
        (isAssertionScript(a) || /\.test\.[jt]s$/.test(a)) &&
        coveredBy(a, t.writablePaths) &&
        !gateSurface.includes(a)
      )
        add(
          'work-artifact-unasserted',
          'major',
          where,
          `work delivers \`${a}\` but no acceptance clause, redCommand or mechanical check names it`,
          a,
        )

    // R15 — accreted rounds. A round's amendment REPLACES the work cell. Appending leaves the
    // implementer holding every superseded instruction beside the live one, and the two runs in the
    // corpus that never converged are exactly the two that did this (21 and 17 markers, against 0
    // everywhere else).
    const markers = t.work.match(ROUND_MARKER) ?? []
    if (markers.length > 1)
      add(
        'work-accretion',
        'major',
        where,
        `work carries ${markers.length} round markers (${markers.join(', ')}) — a round amendment REPLACES this cell, it does not append to it; the implementer is being handed superseded instructions`,
        markers.join(' / '),
      )
  }

  // R20 — the parser reads cells POSITIONALLY, so a misaligned row silently binds a cell under the
  // wrong column name, and markdown renders it wrong too.
  for (const r of p.tableArity ?? [])
    add(
      'plan-table-column-arity',
      'major',
      r.id ? `task ${r.id}` : `row ${r.row}`,
      `table row has ${r.got} cells against the header's ${r.want} — cells are read positionally, so every column after the gap binds the wrong value`,
      r.text.length > 120 ? r.text.slice(0, 117) + '…' : r.text,
    )

  // R21 — only `acceptance`, `redCommand` and `mechanicalChecks` are ever executed; a command
  // stated anywhere else reads as part of the gate and runs nowhere. Containment is one-directional
  // on purpose: prose that ADDS a stage to a command an acceptance runs is the defect, not a match.
  if (p.planText) {
    const collapse = (s: string) => (s ?? '').replace(/`/g, '').replace(/\s+/g, ' ').trim()
    const executed = [
      ...p.tasks.map(t => t.acceptance),
      ...p.tasks.map(t => t.redCommand ?? ''),
      ...p.mechanicalChecks.map(m => m.cmd),
    ].map(collapse)
    const candidates = new Map<string, number>()
    let inFence = false
    let inRunSizing = false
    // Context and Background describe the system as it is; an inline span there names a command,
    // it does not claim one runs. A fenced block there is still read as a stated command.
    let inContext = false
    let inComment = false
    for (const [i, line] of p.planText.split('\n').entries()) {
      const t = line.trim()
      if (inComment) {
        if (t.includes('-->')) inComment = false
        continue
      }
      if (/<!--\s*work:dispatch/.test(t)) {
        inComment = !t.includes('-->')
        continue
      }
      if (/^##\s/.test(t)) {
        inRunSizing = /run sizing/i.test(t)
        inContext = /^##\s+(context|background)\b/i.test(t)
      }
      if (inRunSizing) continue
      if (t.startsWith('```')) {
        inFence = !inFence
        continue
      }
      if (t.startsWith('|')) continue
      for (const c of inFence ? (t ? [t] : []) : inContext ? [] : spansIn(line))
        if (isProseCommand(c) && !candidates.has(collapse(c))) candidates.set(collapse(c), i + 1)
    }
    for (const [cmd, line] of candidates)
      if (!executed.some(e => e.includes(cmd)))
        add(
          'prose-command',
          'major',
          `plan:${line}`,
          'the prose states a command that no acceptance, redCommand or mechanicalCheck runs — it reads as part of the gate and is executed by nothing',
          cmd.length > 140 ? cmd.slice(0, 137) + '…' : cmd,
        )
  }

  // R17 — a cycle is unschedulable: workflow.js throws on it after the run is already dispatched,
  // so it is worth refusing here, where the run is still armed.
  if (graph.cycle) {
    const cycleSet = new Set(graph.cycle)
    const edgeNotes = graph.edges
      .filter(e => cycleSet.has(e.from) && cycleSet.has(e.to))
      .map(e => (e.via === 'dependsOn' ? `${e.to} dependsOn ${e.from}` : `${e.to} reads ${e.path} (written by ${e.from})`))
    add(
      'dependson-cycle',
      'critical',
      `tasks ${graph.cycle.join(' + ')}`,
      'dependency graph contains a cycle, so IMPLEMENT cannot be ordered — a dependency is a read ordering, and a cycle means two tasks each need the other\'s output',
      edgeNotes.length ? edgeNotes.join('; ') : graph.cycle.join(' → '),
    )
  }

  // R6 — two tasks that may run concurrently must not write the same paths.
  /** Does `from` transitively depend on `target` (derived or hand)? Cycles terminate via the visited set. */
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (seen.has(from)) return false
    seen.add(from)
    return (depsById.get(from) ?? []).some(d => d === target || reaches(d, target, seen))
  }
  const related = (a: Task, b: Task): boolean => reaches(a.id, b.id) || reaches(b.id, a.id)
  for (let i = 0; i < p.tasks.length; i++)
    for (let j = i + 1; j < p.tasks.length; j++) {
      const a = p.tasks[i]
      const b = p.tasks[j]
      if (related(a, b)) continue
      for (const pa of a.writablePaths)
        for (const pb of b.writablePaths)
          if (pathOverlap(pa, pb))
            add(
              'writable-paths-overlap',
              'major',
              `tasks ${a.id} + ${b.id}`,
              `writablePaths overlap (\`${pa}\` vs \`${pb}\`) with no dependsOn ordering between them, so they may run in the same wave`,
              `${pa} | ${pb}`,
            )
    }

  // R9/R10 — the lens's prompt, since there is exactly one: a lens with no severity cannot block, and
  // one with no condition cannot fire. An ABSENT lens is silent here: `work` supplies a default prompt,
  // so declaring none is a choice rather than a defect.
  const lens = p.lens
  if (lens) {
    if (!lens.text.trim())
      add(
        'lens-missing-condition',
        'major',
        `review lens ${lens.key}`,
        'lens is named with no finding condition, so what it reports is undefined',
      )
    else if (!SEVERITY.test(lens.text))
      add(
        'lens-missing-severity',
        'major',
        `review lens ${lens.key}`,
        'lens states no severity; work blocks only on critical|major, so a lens without one is decorative',
      )
  }

  // R11 — the task table and the Test-first block are two statements of the same gate.
  for (const [id, cmd] of Object.entries(p.testFirst)) {
    const t = byId.get(id)
    if (!t || !cmd || !t.redCommand) continue
    if (/[…]|\.\.\./.test(cmd)) continue // elided in the block; nothing to compare
    const head = (s: string) => s.replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ')
    if (head(cmd) !== head(t.redCommand))
      add(
        'redcommand-disagreement',
        'major',
        `task ${id}`,
        'the task table and the Run-sizing Test-first block declare different redCommands',
        `table: ${t.redCommand}  ||  test-first: ${cmd}`,
      )
  }

  // R13 — a success criterion naming an artifact no task row touches.
  const taskSurface = p.tasks.map(t => `${t.work} ${t.acceptance} ${t.writablePaths.join(' ')} ${t.redCommand ?? ''}`).join(' ')
  p.successCriteria.forEach((c, i) => {
    for (const a of artifactsIn(c))
      if (!taskSurface.includes(a) && !p.mechanicalChecks.some(m => m.cmd.includes(a)))
        add(
          'criterion-unmapped',
          'major',
          `success criterion ${i + 1}`,
          `criterion names \`${a}\`, which appears in no task row and no mechanical check`,
          a,
        )
  })

  // R12 — a stated count against an enumerated list. A plan that miscounts its own deliverables
  // has two different plans in it.
  const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
  for (const [label, items] of [
    ['verification step', p.verification],
    ['success criterion', p.successCriteria],
  ] as const)
    items.forEach((item, i) => {
      const m = item.match(/\b(two|three|four|five|six|seven|eight|nine|ten|\d+)\s+([A-Za-z][\w-]*)\s+(?:scripts?|checks?|files?|tests?|tasks?|commands?)\b/i)
      const n = m ? (WORDS[m[1].toLowerCase()] ?? Number(m[1])) : null
      if (!n) return
      const listed = artifactsIn(item.split(/\bplus\b|\balong with\b|\bas well as\b/)[0]).length
      if (listed > 0 && listed !== n)
        add(
          'count-mismatch',
          'major',
          `${label} ${i + 1}`,
          `states ${n} but enumerates ${listed}`,
          item.length > 160 ? item.slice(0, 157) + '…' : item,
        )
    })

  // R23 — ds-dq FAILs that only a `## Data Outputs` declaration can cure, on artifacts already on
  // disk. A task whose work cites the check id and the column claims the fix is data, not
  // declaration: reported, not blocking. An output inside some task's writablePaths that passes
  // every computed check once declared and has no task-owned gap carries `autoDeclare`.
  if (p.planText && /^##\s+Data Outputs\s*$/m.test(p.planText)) {
    const dqRoot = require('node:path').resolve(dataOutputRoot(p))
    const owned = (path: string, check: string, col: string) =>
      p.tasks.some(t => inWritable(dqRoot, path, t.writablePaths) && new RegExp(`\\b${check}\\b`).test(t.work) &&
        new RegExp(`\\b${col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t.work))
    const r = await dataOutputGaps(p)
    if ('error' in r)
      add(r.unchecked ? 'data-outputs-unchecked' : 'data-outputs-unparseable', 'major', '## Data Outputs',
        r.unchecked ? `nothing checked the declared artifacts: ${r.error}`
          : `ds-dq cannot read this table, so the ds gate will exit 2 at the end of the round: ${r.error}`)
    else
      for (const o of r.outputs) {
        const anyOwned = o.gaps.some(g => owned(o.path, g.check, g.column))
        const inTaskWritable = p.tasks.some(t => inWritable(dqRoot, o.path, t.writablePaths))
        const autoDeclare =
          inTaskWritable && o.passes_once_declared === true && !anyOwned
            ? { path: o.path, keyColumns: o.key_columns, requiredWindow: o.required_window }
            : undefined
        for (const g of o.gaps)
          add(
            'data-outputs-undeclared',
            owned(o.path, g.check, g.column) ? 'minor' : 'major',
            `data output ${o.path}`,
            `ds-dq would FAIL ${g.check} on \`${g.column}\` in the artifact already on disk, for lack of a declaration (${g.check === 'COV' ? g.cure : `\`${g.cure}\``})` +
              (o.passes_once_declared ? '; declared, it passes every computed check' : '') +
              `. If it is by design, declare it; if it is a defect a task fixes this round, cite ${g.check} and \`${g.column}\` in that task's work`,
            `Key Columns: ${o.key_columns} | Required Window: ${o.required_window}`,
            autoDeclare,
          )
      }
  }

  // R24 — the plan's `workflow:` (frontmatter; none is `work`, which has no checks) decides which
  // checks gate the run, and nothing else may: the layout (bin/workflow-check <wf> --list) names them,
  // a mechanicalChecks entry must reach `workflow-check <wf>` (directly or through the script it runs,
  // the workflow's check.sh), and a ruleChecks the plan carries must score that workflow. Otherwise a
  // plan could name a workflow and run none of its checks. It reads the layout and that script: like
  // R23, an exception to "no repo access", because the membership it checks lives in the tree.
  const wf = workflowOf(p.planText)
  const layout = wf !== 'work' ? await workflowLayout(wf) : null
  if (layout) {
    const lay = layout
    if ('error' in lay)
      add('workflow-unknown', 'critical', 'workflow:', `workflow: ${wf} names no workflow the layout has (${lay.error}); name one bin/workflow-check --list resolves, or drop the line for \`workflow: work\`, which has no checks`)
    else if (lay.constraints.length && !p.mechanicalChecks.some(m => reachesWorkflow(m.cmd, wf, p.projectDir)))
      add('workflow-gate-unreached', 'major', 'mechanicalChecks',
        `no mechanicalChecks entry reaches \`workflow-check ${wf}\`, directly or through the script it runs, so ${lay.constraints.length} constraint(s) under checks/ for workflow ${wf} never run in this work run; use the workflow's check.sh (it calls workflow-check ${wf}) or add \`python3 \${CLAUDE_PLUGIN_ROOT}/bin/workflow-check ${wf} --constraints-only --project-dir <projectDir>\``,
        p.mechanicalChecks.map(m => m.cmd).join(' | ') || '(no mechanicalChecks)')
  }
  if (p.ruleChecks) {
    const named = ruleTargets(p.ruleChecks.cmd)
    if (wf === 'work' ? named.length > 0 : !named.some(t => covers(t, wf)))
      add('rulechecks-workflow', 'major', 'args.ruleChecks',
        wf === 'work'
          ? `ruleChecks scores workflow ${named.join(', ')} but the plan names no workflow: (it is \`work\`, which has no checks); put that workflow in the plan's frontmatter, and work-dispatch.sh fills ruleChecks from it`
          : `ruleChecks scores ${named.length ? `workflow ${named.join(', ')}` : 'no workflow (a rules directory, not a workflow)'} but the plan's workflow: is ${wf}; drop it and work-dispatch.sh fills \`workflow-check ${wf} --rules-only\` from workflow:`,
        p.ruleChecks.cmd)
  }

  // R29 — a constraint that reads only the plan (`INPUTS = "plan"`) fails every round once it fails
  // here, since no task may edit the plan; the round's agents would run before it reported. Like R24
  // it reads the tree. Skipped when the layout did not resolve: `workflow-unknown` already refuses.
  if (layout && !('error' in layout) && p.planText) {
    const r = await planOnlyCheck(wf, p.planText, p.projectDir, p.planFile)
    if ('failing' in r)
      for (const c of r.failing)
        add('plan-only-check-fails', 'major', `plan-only check ${c.name}`,
          `${c.name} reads only the plan, and no task can edit the plan, so this leg of the ${wf} gate fails every round; fix the plan before dispatch`,
          c.evidence)
    else if ('unrun' in r)
      add('plan-only-check-unrun', 'major', 'plan-only check',
        `\`workflow-check ${wf} --plan-only\` did not run to a verdict (${r.unrun}), so nothing has checked the plan-only constraints and the gate may fail every round; fix the fault and re-lint`,
        r.evidence)
  }

  // R30 — `verify_provenance … exit 0` under a one-job limit with no disposition for rejected records:
  // a model batch rarely verifies every record, so the task's gate cannot pass on the one job it may run.
  for (const t of p.tasks) {
    const gate = provenanceExitGate(t)
    if (!gate) continue
    const text = [t.work, t.acceptance, t.acceptanceCmd ?? '', p.authorityExtra ?? ''].join('\n')
    if (ONE_JOB.test(text) && !hasRejectDisposition(text))
      add('provenance-gate-no-reject-policy', 'major', `task ${t.id}`,
        'a model batch rarely verifies every record, so exit 0 under a one-job limit cannot be met without a plan change; declare a reject disposition (rejected or unfound records excluded, listed or reported), a threshold (at least k of n verified), or permission for a second job',
        gate.length > 300 ? gate.slice(0, 297) + '…' : gate)
  }

  // R31 — a ds plan with >= 2 exhibits whose tasks bundle multiple Data Outputs or serialize into
  // 1-task waves cannot parallelize in `work`'s wave runner. Advisory (`minor`), except the serial
  // clause of a `Mode: paper` plan with >= 2 manifest exhibits, which blocks (`major`).
  if (wf === 'ds' && p.planText && p.tasks.length > 0) {
    const exhibitRows = sectionTableRows(p.planText, /^##\s+Exhibits\s*$/i, ['exhibit', 'role', 'result'])
      .filter(r => r.exhibit)
    const dataOutputRows = sectionTableRows(p.planText, /^##\s+Data Outputs\s*$/i, ['path'])
      .map(r => r.path.replace(/^`|`$/g, '').trim())
      .filter(Boolean)
    const exhibitCount = exhibitRows.length > 0 ? exhibitRows.length : dataOutputRows.length
    if (exhibitCount >= 2) {
      const dqRoot = require('node:path').resolve(dataOutputRoot(p))
      const uniqueOutputs = [...new Set(dataOutputRows.map(raw => absOut(dqRoot, raw)))]
      const bundlers = p.tasks
        .map(t => ({ id: t.id, count: uniqueOutputs.filter(out => inWritable(dqRoot, out, t.writablePaths)).length }))
        .filter(x => x.count >= 2)
      const serial = graph.widestWave !== null && graph.widestWave < 2
      if (bundlers.length > 0 || serial) {
        const bundledDesc = bundlers.length === 1
          ? `task ${bundlers[0].id} covers ${bundlers[0].count} Data Outputs`
          : `${bundlers.map(b => `${b.id} (${b.count} outputs)`).join(', ')} each cover multiple Data Outputs`
        const reasons = [...(bundlers.length ? [bundledDesc] : []), ...(serial ? ['every wave holds one task'] : [])]
        const paperMode = sectionText(p.planText, /^##\s+Exhibits\s*$/i).split('\n').some(l => /^\s*Mode:\s*paper\s*$/i.test(l))
        const blocking = serial && paperMode && exhibitRows.length >= 2
        const recipe = `Split into a master-data task, one task per table/figure group writing only its own files and listing the data task's output in \`inputs\` (the edge is derived), and a final assembly task.`
        add(
          'exhibits-bundled',
          blocking ? 'major' : 'minor',
          'tasks',
          blocking
            ? `paper-mode plan declares ${exhibitCount} exhibits but ${reasons.join(' and ')}, so work runs every exhibit serially. ${recipe}`
            : `plan declares ${exhibitCount} exhibits but ${reasons.join(' and ')}, so work cannot parallelize them. ${recipe}`,
        )
      }
    }
  }

  // R22 — `goalCheck` and `goal` are what the dispatch ARMS A HOLD ON, so they are linted by the
  // linter that owns holds rather than by a second copy of those rules here, in one run shaped as
  // the arm's (check with goal, check alone, or goal alone). Only CRITICAL findings block: the
  // rest are hold-lint's advisory tier and the arm prints them itself. Reported at dispatch because
  // the arm happens after the run is already detached — a refusal there would leave the run with no
  // hold and nothing saying so.
  const gc = p.goalCheck?.trim() || undefined
  const goal = p.goal?.trim() || undefined
  if (p.goalCheck !== undefined && !gc)
    add(
      'goalcheck-empty',
      'critical',
      'args.goalCheck',
      'goalCheck is declared but empty; omit the field for a judge-only hold rather than arming on nothing',
    )
  if (gc || goal)
    for (const x of await holdLintCriticals(gc, goal))
      add(x.rule, 'critical', x.where, x.message, x.where === 'args.goal' ? goal : gc)

  // R27 — `goalSettledBy` releases the hold with no judge, and a token naming nothing never settles,
  // so a typo holds the session to its ceiling. Each must be `red:ID` (a task with a redCommand),
  // `mechanical:NAME` (a mechanicalChecks name), `lens` or `rules`.
  const redGated = new Set(p.tasks.filter(t => typeof t.redCommand === 'string' && t.redCommand.trim()).map(t => t.id))
  const mechNames = new Set(p.mechanicalChecks.map(m => m.name))
  for (const tok of p.goalSettledBy ?? []) {
    const ok =
      tok === 'lens' || tok === 'rules' ||
      (tok.startsWith('red:') && redGated.has(tok.slice(4))) ||
      (tok.startsWith('mechanical:') && mechNames.has(tok.slice(11)))
    if (!ok)
      add('goal-settled-by-unknown', 'major', 'args.goalSettledBy',
        `goalSettledBy token "${tok}" names no task with a redCommand (red:ID), no mechanicalChecks name (mechanical:NAME), nor lens or rules, so it can never settle and the hold runs to its ceiling`, tok)
  }

  // R25 — an agent-type field is the persona the harness dispatches a leg as. A template
  // placeholder (`<a|b>`) left in it names no agent, and a per-task name no agent file answers to
  // falls back to the default agent, dropping the restriction it was named for.
  for (const { field, value } of p.agentFields ?? [])
    if (/[<>|]/.test(value))
      add('agent-type-placeholder', 'critical', field,
        `${field} still holds a template placeholder, so it names no agent and the plan cannot dispatch; substitute one agent name`, value)
  const resolvable = [
    ...(p.agentFields ?? []).filter(x => !x.field.startsWith('tasks[')),
    ...p.tasks.flatMap(t => (t.agentType ? [{ field: `tasks[${t.id}].agentType`, value: t.agentType }] : [])),
  ]
  for (const { field, value } of resolvable)
    if (value && !/[<>|]/.test(value) && !BUILTIN_AGENTS.has(value) && !agentExists(value))
      add('agent-type-unresolvable', 'critical', field,
        `${field} "${value}" names no agent file (built-in, plugin user-agents/agents, ~/.claude/agents, or <projectDir>/.claude/agents), so the harness would fall back to the default agent and drop the restriction`, value)

  // R26 — a ref goes verbatim into an agent prompt that says "Read in full"; only an absolute path
  // resolves there. Existence is not checked: a ref may be produced by an earlier task.
  const home = process.env.HOME ?? ''
  for (const { field, value } of [
    ...p.tasks.flatMap(t => t.refs.filter(v => typeof v === 'string').map(value => ({ field: `tasks[${t.id}].refs`, value }))),
    ...(p.refFields ?? []),
  ])
    if (!value.startsWith('/'))
      add('ref-not-absolute', 'major', field,
        `ref "${value}" is not an absolute path, so the agent told to Read it in full cannot resolve it; ` +
          (value === '~' || value.startsWith('~/') ? `write ${home}${value.slice(1)}` : 'write the absolute path'), value)

  return f
}

// ---------------------------------------------------------------- the workflow (R24)

const PLUGIN_ROOT = require('node:path').join(import.meta.dir, '..', '..', '..')

/** `workflow:` from the plan's frontmatter; a plan that names none is `work`, which has no checks. */
const workflowOf = (md?: string): string => {
  const fm = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(md ?? '')
  return (fm && /^workflow:\s*(\S+)\s*$/m.exec(fm[1])?.[1]) || 'work'
}

/** What `bin/workflow-check <wf> --list` resolves from the layout, or why it could not. */
const workflowLayout = async (wf: string): Promise<{ constraints: string[]; rules: string[] } | { error: string }> => {
  const r = await spawn(['python3', require('node:path').join(PLUGIN_ROOT, 'bin', 'workflow-check'), wf, '--list'],
    { timeoutMs: 60_000 })
  try {
    const j = JSON.parse(r.stdout)
    if (r.status === 0 && Array.isArray(j.constraints) && Array.isArray(j.rules)) return j
  } catch {}
  return { error: (r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n').pop() }
}

type PlanOnly = { clean: true } | { failing: { name: string; evidence: string }[] } | { unrun: string; evidence?: string }

/**
 * `bin/workflow-check <wf> --plan-only` over the plan text (R29), from a temp copy that is always
 * removed. When no copy can be made (a read-only TMPDIR) it checks `planFile`, the file the text was
 * read from, in place; with neither the result is `unrun`. Exit 1 yields each failing constraint and
 * its finding lines; anything else that is not exit 0 (a crash, a timeout, python3 missing) is
 * `unrun` and names the fault, so the rule fails closed.
 */
const planOnlyCheck = async (wf: string, planText: string, projectDir?: string, planFile?: string): Promise<PlanOnly> => {
  const fs = require('node:fs')
  const path = require('node:path')
  let dir: string | undefined
  try {
    dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'plan-lint-plan-only-'))
    fs.writeFileSync(path.join(dir, 'plan.md'), planText)
  } catch (e) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = undefined
    if (!planFile) return { unrun: `no temp copy of the plan (${(e as Error).message}) and no plan file to check in place` }
  }
  try {
    const plan = dir ? path.join(dir, 'plan.md') : planFile
    const project = projectDir || (dir ?? path.dirname(planFile))
    const r = await spawn(['python3', path.join(PLUGIN_ROOT, 'bin', 'workflow-check'), wf, '--plan-only', '--plan', plan, '--project-dir', project],
      { timeoutMs: 120_000 })
    if (r.status === 0) return { clean: true }
    // The report: a count line, then one `<constraint> exit <rc>:` block per failing constraint. A
    // constraint prints the plan's path absolute or relative to the project dir; either way it is
    // shown as `plan.md`, so the findings do not depend on whether a copy was made.
    const esc = (s: string) => s.replace(/[^\w]/g, '\\$&')
    const copy = new RegExp(dir
      ? `\\S*${esc(path.basename(dir))}/plan\\.md`
      : `\\S*(?:${[planFile, path.relative(project, planFile)].map(esc).join('|')})`, 'g')
    const blocks: { name: string; rc: number; lines: string[] }[] = []
    for (const line of (r.stdout ?? '').split('\n')) {
      const h = /^([\w.-]+) exit (\d+):$/.exec(line)
      if (h) blocks.push({ name: h[1], rc: Number(h[2]), lines: [] })
      else if (blocks.length && line.trim()) blocks[blocks.length - 1].lines.push(line.replace(copy, 'plan.md').trim())
    }
    const clip = (s: string) => (s.length > 300 ? s.slice(0, 297) + '…' : s)
    const failing = blocks.filter(b => b.rc === 1)
    if (r.status === 1 && failing.length)
      return {
        failing: failing.map(b => {
          const found = b.lines.filter(l => /^\S[^\n]*?:\d+: \S/.test(l))
          return { name: b.name, evidence: clip((found.length ? found : b.lines).join(' | ')) }
        }),
      }
    const fault = r.error ? r.error.message
      : r.timedOut ? 'timed out after 120 s'
      : r.status === 1 ? 'exit 1 with no failing constraint in its report' : r.status === null ? `killed by ${r.signal}` : `exit ${r.status}`
    const crashed = blocks.filter(b => b.rc !== 1).map(b => `${b.name}: ${b.lines.join(' ')}`)
    const evidence = clip(crashed.join(' | ') || (r.stderr ?? '').trim().split('\n').pop() || '')
    return { unrun: fault, ...(evidence ? { evidence } : {}) }
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** A workflow `target` runs `wf`'s checks when it is `wf` or nested under it (a child inherits its parents). */
const covers = (target: string, wf: string) => target === wf || target.startsWith(wf + '/')

/** The first argument of every `workflow-check` call in `text`: a workflow name or a `$` expansion. */
const runnerTargets = (text: string): string[] =>
  [...text.matchAll(/workflow-check["']?\s+["']?([^\s"';|&)]+)/g)].map(m => m[1])

/** The workflows a ruleChecks command scores: `workflow-check <wf>` or `rule-check.ts --workflow <wf>`. */
const ruleTargets = (cmd: string): string[] =>
  [...runnerTargets(cmd), ...[...cmd.matchAll(/--workflow[=\s]+["']?([^\s"']+)/g)].map(m => m[1])]

/**
 * The workflows a `workflow_check*` shell function is called with: the runner under its shell-identifier
 * name, as teaching's scripts/checks/workflow-check.sh defines `workflow_check` and `workflow_check_leg`.
 * Every bare literal argument on the call's line counts, so a leg label before the workflow does not hide it.
 */
const helperTargets = (code: string): string[] =>
  [...code.matchAll(/(?:^|[\s;&|(`])workflow_check\w*[ \t]+([^\n;|&)]*)/gm)]
    .flatMap(m => m[1].split(/\s+/).map(a => a.replace(/^["']|["']$/g, '')).filter(a => a && !/^[-$]/.test(a)))

/**
 * The script files `code` runs or sources, resolved against `dir`, the script's own directory: a path
 * after a leading `$VAR` (`$HERE`, `$SCRIPT_DIR`) is taken relative to it. Only files that exist count.
 */
const calledScripts = (code: string, dir: string): string[] => {
  const fs = require('node:fs')
  const path = require('node:path')
  const out = new Set<string>()
  for (const [tok] of code.matchAll(/[^\s"'`;|&()<>]+\.(?:sh|bash)\b/g)) {
    const rest = tok.replace(/^\$\{?\w+\}?/, '')
    const f = rest !== tok ? path.join(dir, rest) : path.isAbsolute(tok) ? tok : path.join(dir, tok)
    try { if (fs.statSync(f).isFile()) out.add(path.resolve(f)) } catch {}
  }
  return [...out]
}

/**
 * Does a script's `text` call `workflow-check` for `wf` (or a workflow nested under it)? Comment lines
 * do not count. A call passing a `$` expansion (writing's check.sh picks `writing` or
 * `writing/<register>` from the plan's style) reaches `wf` when the script also spells `wf`'s
 * top-level name as a quoted string (`"writing/` for a nested `wf`). A `workflow_check*` helper call
 * naming `wf` reaches it too. Given the script's `dir`, the scripts it runs or sources are followed
 * (teaching's slides check.sh reaches the runner two scripts down).
 */
const scriptReaches = (text: string, wf: string, dir?: string, seen: Set<string> = new Set()): boolean => {
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
  const targets = runnerTargets(code)
  if (targets.some(t => covers(t, wf)) || helperTargets(code).some(t => covers(t, wf))) return true
  const top = wf.split('/')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const spelled = new RegExp(`["']${top}${wf.includes('/') ? '/' : '["\'/]'}`)
  if (targets.some(t => t.startsWith('$')) && spelled.test(code)) return true
  if (!dir) return false
  const fs = require('node:fs')
  const path = require('node:path')
  for (const f of calledScripts(code, dir)) {
    if (seen.has(f) || seen.size >= 32) continue
    seen.add(f)
    if (scriptReaches(fs.readFileSync(f, 'utf8'), wf, path.dirname(f), seen)) return true
  }
  return false
}

/** Does `cmd` run `workflow-check <wf>` (or a nested workflow), directly or through a script file it names? */
const reachesWorkflow = (cmd: string, wf: string, projectDir?: string): boolean => {
  if (runnerTargets(cmd).some(t => covers(t, wf))) return true
  const fs = require('node:fs')
  const path = require('node:path')
  const home = process.env.HOME ?? ''
  for (const raw of cmd.split(/\s+/)) {
    const tok = raw.replace(/^["']|["']$/g, '').replace(/\$\{?CLAUDE_PLUGIN_ROOT\}?/g, PLUGIN_ROOT).replace(/^~(?=\/)/, home)
    if (!/\.(sh|bash|py|ts)$/.test(tok)) continue
    const file = path.resolve(path.isAbsolute(tok) ? tok : path.join(projectDir ?? process.cwd(), tok))
    try {
      if (scriptReaches(fs.readFileSync(file, 'utf8'), wf, path.dirname(file), new Set([file]))) return true
    } catch {}
  }
  return false
}

type DataOutputGaps =
  | { error: string; unchecked?: true }
  | {
      outputs: {
        path: string
        gaps: { check: string; column: string; cure: string }[]
        key_columns: string
        required_window: string
        passes_once_declared: boolean | null
      }[]
    }

const dataOutputRoot = (p: Plan): string => {
  const dsCmd = p.mechanicalChecks.find(m => /--project-dir\s/.test(m.cmd))?.cmd
  return p.projectDir ?? dsCmd?.match(/--project-dir\s+(\S+)/)?.[1] ?? process.cwd()
}

/**
 * `ds-dq.py --declarations` over the plan text — the ds runner itself, so the Key Columns grammar
 * has one parser. Out of process for the same reason as hold-lint, and fails closed the same way.
 */
const dataOutputGaps = async (p: Plan): Promise<DataOutputGaps> => {
  const dq = require('node:path').join(PLUGIN_ROOT, 'checks', 'ds', 'mechanical', 'ds-dq.py')
  const root = dataOutputRoot(p)
  const r = await spawn(['uv', 'run', '--quiet', '--no-project', '--with', 'polars', 'python3', dq, '--declarations', '--plan', '-', '--project-dir', root],
    { input: p.planText, timeoutMs: 120_000 })
  try {
    const j = JSON.parse(r.stdout)
    if (j._error) return { error: j._error.detail }
    if (Array.isArray(j.outputs)) return j
  } catch {}
  return { unchecked: true, error: `ds-dq --declarations did not run (${r.error?.message ?? (r.timedOut ? 'timed out after 120 s' : `exit ${r.status}`)}): ${r.stderr.trim().slice(-200)}` }
}

/**
 * hold-lint's CRITICAL findings for the objective a hold is armed on — the hold linter, run as a
 * process over the check, the goal, or both, as `work-hold.sh` runs it. A critical hold-lint tags
 * `(goal)` lands on `args.goal`; every other one on `args.goalCheck`.
 *
 * Out of process on purpose: `hold-lint.ts` is a script that parses argv and exits at import, so
 * importing it here would run it. String rules only — no `--probe`, which would EXECUTE the check at
 * lint time, before the plan's own gates have been probed.
 *
 * FAILS CLOSED: a lint that cannot run is reported as a critical rather than passed over, because the
 * alternative is a dispatch that arms a hold on an unlinted string and says nothing. Reported once,
 * on the check when there is one, else on the goal.
 */
const holdLintCriticals = async (
  check: string | undefined,
  goal: string | undefined,
): Promise<{ rule: string; where: 'args.goalCheck' | 'args.goal'; message: string }[]> => {
  const lint = require('node:path').join(import.meta.dir, '..', '..', 'work', 'scripts', 'hold-lint.ts')
  const r = await spawn(['bun', lint, ...(check ? [check] : []), ...(goal ? ['--goal', goal] : [])], { timeoutMs: 60_000 })
  if (r.error || r.status === null || r.status > 1) {
    const field = check ? 'goalCheck' : 'goal'
    return [{
      rule: `${field.toLowerCase()}-unlintable`,
      where: `args.${field}`,
      message:
        `hold-lint.ts could not lint this ${check && goal ? 'goalCheck and goal' : field} (${r.error?.message ?? (r.timedOut ? 'timed out after 60 s' : r.status === null ? `killed by ${r.signal}` : `exit ${r.status}`)}), so nothing ` +
        'has checked the string the dispatch will arm a hold on',
    }]
  }
  const out: { rule: string; where: 'args.goalCheck' | 'args.goal'; message: string }[] = []
  const lines = (r.stdout ?? '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^CRITICAL\s+(\S.*)$/.exec(lines[i])
    if (!m) continue
    const name = m[1].trim()
    const onGoal = /\s*\(goal\)$/.test(name)
    const field = onGoal ? 'goal' : 'goalCheck'
    out.push({
      rule: `${field.toLowerCase()}-${name.replace(/\s*\((check|goal)\)$/, '')}`,
      where: `args.${field}`,
      message: `hold-lint CRITICAL on args.${field}: ${(lines[i + 1] ?? '').trim()}`,
    })
  }
  return out
}

// ---------------------------------------------------------------- run context

/**
 * The facts that are not in the args object itself, read from the plan the args name: the dispatch
 * gate lints the ARGS, so without this the rules that need the DOCUMENT — `prose-command` and
 * `plan-table-column-arity` — never run there.
 */
const runContext = (_argsPath: string, j: any): Partial<Plan> => {
  const fs = require('node:fs')
  const out: Partial<Plan> = {}

  if (typeof j.planPath === 'string' && fs.existsSync(j.planPath)) {
    const md = fs.readFileSync(j.planPath, 'utf8')
    out.runSizingText = sectionText(md, /Run sizing/i)
    out.planText = md
    out.planFile = require('node:path').resolve(j.planPath)
    out.tableArity = parseMarkdown(md).tableArity
  }
  return out
}

/**
 * A plan .md that carries a `<!-- work:dispatch -->` block is linted the way the dispatch gate lints
 * it: the block's args (the one regex work-dispatch.sh extracts with), plus the document facts
 * `runContext` adds. The block is what is dispatched, so the prose table is not the plan then — a
 * readOnly plan has no table at all and read as "nothing to lint". A block that is present but
 * unreadable throws rather than falling back to the prose, which would grade something nobody runs.
 */
/**
 * The block's args with `lens`/`authorityExtra` presets expanded by the same expand-presets.py
 * work-dispatch.sh runs, so a preset lens is graded on the text that will be dispatched.
 */
const expandPresets = async (args: object): Promise<any> => {
  const r = await spawn(['python3', require('node:path').join(import.meta.dir, 'expand-presets.py'), '--plugin-root', PLUGIN_ROOT],
    { input: JSON.stringify(args), timeoutMs: 30_000 })
  if (r.status !== 0) throw new Error((r.stderr || '').trim() || `expand-presets.py exited ${r.status ?? r.signal}`)
  return JSON.parse(r.stdout)
}

const parsePlanMarkdown = async (md: string): Promise<Plan> => {
  const m = /<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(md)
  if (!m) return parseMarkdown(md)
  let block: any
  try {
    block = JSON.parse(m[1])
  } catch (e) {
    throw new Error(`work:dispatch block is not valid JSON (${(e as Error).message})`)
  }
  if (!block || typeof block.args !== 'object' || block.args === null || Array.isArray(block.args))
    throw new Error('work:dispatch block needs an args object')
  return {
    ...parseArgs(await expandPresets(block.args)),
    runSizingText: sectionText(md, /Run sizing/i),
    planText: md,
    tableArity: parseMarkdown(md).tableArity,
  }
}

// ---------------------------------------------------------------- main

const main = async () => {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  // --graph prints the shape and nothing else, and always exits 0: it is information, not a gate.
  const asGraph = args.includes('--graph')
  const path = args.find(a => !a.startsWith('--'))
  if (!path) {
    console.error('usage: plan-lint.ts <plan.md | args.json | -> [--json] [--graph]   (- reads args JSON from stdin)')
    process.exit(2)
  }
  let plan: Plan
  try {
    // `-` is args JSON on fd 0, so a caller with no writable path can still lint.
    const raw = require('node:fs').readFileSync(path === '-' ? 0 : path, 'utf8')
    if (path === '-' || path.endsWith('.json')) {
      const j = JSON.parse(raw)
      plan = { ...parseArgs(j), ...runContext(path, j) }
    } else plan = { ...(await parsePlanMarkdown(raw)), planFile: require('node:path').resolve(path) }
  } catch (e) {
    console.error(`plan-lint: cannot read or parse ${path}: ${(e as Error).message}`)
    process.exit(2)
  }
  if (asGraph) {
    const line = formatGraph(taskGraph(plan.tasks, plan.projectDir), plan.tasks)
    if (line) console.log(line)
    process.exit(0)
  }
  // A readOnly run declares `tasks: []` BY DEFINITION and carries its whole gate in
  // mechanicalChecks. Refusing on an empty task table alone made TIER 1 block exactly that run
  // shape, so nothing downstream of it — including the mechanical baseline probe — ever ran.
  if (!plan.tasks.length && !plan.mechanicalChecks.length) {
    console.error(`plan-lint: ${path} has no task table and no mechanicalChecks — nothing to lint`)
    process.exit(2)
  }

  const findings = await lint(plan)
  if (asJson) {
    console.log(
      JSON.stringify({ path, tasks: plan.tasks.length, graph: taskGraph(plan.tasks, plan.projectDir), findings }, null, 2),
    )
  } else {
    const order = { critical: 0, major: 1, minor: 2 }
    for (const x of [...findings].sort((a, b) => order[a.severity] - order[b.severity])) {
      console.log(`${x.severity.toUpperCase().padEnd(8)} ${x.rule}  [${x.where}]`)
      console.log(`         ${x.message}`)
      if (x.evidence) console.log(`         > ${x.evidence}`)
    }
    console.log(
      `\n${findings.length} finding(s) over ${plan.tasks.length} task(s) — ` +
        `${new Set(findings.map(x => x.rule)).size} distinct rule(s)`,
    )
  }
  process.exit(findings.length ? 1 : 0)
}

if (import.meta.main) main()

export { lint, parseMarkdown, parsePlanMarkdown, parseArgs, runContext, taskGraph, formatGraph, mermaidOf, commandsIn, coveredBy, stripLineSuffix, workflowOf, covers, runnerTargets, scriptReaches, sectionTableRows, type Task, type Plan, type Finding, type TaskGraph, type TaskEdge }
