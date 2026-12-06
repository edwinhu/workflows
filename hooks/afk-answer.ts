#!/usr/bin/env bun
/**
 * PreToolUse on AskUserQuestion|ExitPlanMode, and PermissionRequest: the afk driver, child side.
 *
 * A session is driven when its hc terminal, or an ancestor up to MAX_WALK terminals up, carries an
 * `afk-until` label later than now. Driven, it answers from hooks/lib/afk-policy.ts: a pickable
 * question or an approvable plan is allowed with driver attribution, everything else is denied as
 * queued, and a permission prompt is always denied as queued. Each decision is one line in
 * ${TMPDIR:-/tmp}/afk-drive-<armed terminal>.ndjson for `afk-drive report`.
 *
 * FAIL CLOSED TO THE NORMAL PROMPT: not under hc, not driven, hc missing, or any error prints
 * nothing and exits 0, so the user's prompt appears as it would without this hook. No error path
 * reaches an allow. Deliberately NOT denyOnCrash: a crash here must not block an unattended session.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { ATTRIBUTION, QUEUED, type Queued, decidePlan, decideQuestions } from './lib/afk-policy.ts'

const MAX_WALK = 8
const HC_TIMEOUT_MS = 5_000
const LINT_TIMEOUT_MS = 30_000
/** An hc address (`t7`, a name, `machine/t7`); never a flag. */
const HC_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/
/** The armed terminal names a file, so it must be a plain name. */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const UNTIL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const NOTE_MAX = 2_000

type Payload = { hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown; cwd?: unknown }
type Decision = { kind: 'question' | 'plan' | 'permission'; verdict: 'picked' | 'queued'; label?: string; cause?: string; question: string }

/** `afk-until` as local epoch ms; a stamp that does not name a real local minute throws. */
function untilMs(stamp: string): number {
  const m = UNTIL.exec(stamp)
  if (!m) throw new Error(`afk-until is not YYYY-MM-DDTHH:MM: ${stamp}`)
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  const at = new Date(y, mo - 1, d, h, mi)
  if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d || at.getHours() !== h || at.getMinutes() !== mi)
    throw new Error(`afk-until is not a real local time: ${stamp}`)
  return at.getTime()
}

function hcGet(id: string): Record<string, unknown> {
  if (!HC_ID.test(id)) throw new Error(`not an hc address: ${id}`)
  const r = spawnSync('hc', ['get', id, '--json'], { encoding: 'utf8', timeout: HC_TIMEOUT_MS })
  if (r.error || r.status !== 0) throw new Error(`hc get ${id} failed`)
  const rec = JSON.parse(r.stdout)
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) throw new Error(`hc get ${id}: not an object`)
  return rec as Record<string, unknown>
}

/** The terminal whose live `afk-until` drives this session, or null when nothing does. */
function armedTerminal(self: string, nowMs: number): string | null {
  const seen = new Set<string>()
  let id: unknown = self
  while (typeof id === 'string' && id !== '' && !seen.has(id) && seen.size < MAX_WALK) {
    seen.add(id)
    const rec = hcGet(id)
    const labels = rec.labels as Record<string, unknown> | undefined
    const until = labels && typeof labels === 'object' ? labels['afk-until'] : undefined
    if (typeof until === 'string' && until !== '' && untilMs(until) > nowMs) {
      if (!FILE_ID.test(id)) throw new Error(`armed terminal is not a plain name: ${id}`)
      return id
    }
    id = rec.parent
  }
  return null
}

function clip(s: string): string {
  return s.length > NOTE_MAX ? `${s.slice(0, NOTE_MAX)}…` : s
}

function questionText(input: Record<string, unknown>): string {
  const qs = Array.isArray(input.questions) ? input.questions : []
  return clip(qs.map(q => String((q as { question?: unknown })?.question ?? '')).join(' | '))
}

function answerQuestions(input: Record<string, unknown>): { out: object; decision: Decision } {
  const v = decideQuestions(input.questions)
  const question = questionText(input)
  if (v.verdict === 'queued') {
    return {
      out: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: v.reason },
      decision: { kind: 'question', verdict: 'queued', cause: clip(v.causes.join('; ')), question },
    }
  }
  const picked = Object.entries(v.answers).map(([q, label]) => `"${q}" -> ${label}`).join('; ')
  return {
    out: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { ...input, answers: v.answers, annotations: v.annotations },
      additionalContext: `The afk driver answered ${picked}. This answer was ${ATTRIBUTION}`,
    },
    decision: { kind: 'question', verdict: 'picked', label: clip(Object.values(v.answers).join(' | ')), question },
  }
}

/** plan-lint's exit code on the plan file; a timeout, a signal or a spawn failure is non-zero. */
function lintPlan(planFilePath: string, cwd: unknown): { exit: number; output: string } {
  const root = process.env.CLAUDE_PLUGIN_ROOT || join(import.meta.dir, '..')
  const lint = join(root, 'skills/work/scripts/plan-lint.ts')
  const useCwd = typeof cwd === 'string' && isAbsolute(cwd) && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : undefined
  const r = spawnSync(process.execPath, [lint, planFilePath], { encoding: 'utf8', timeout: LINT_TIMEOUT_MS, cwd: useCwd })
  const exit = r.error || r.status === null ? -1 : r.status
  return { exit, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

function approvePlan(input: Record<string, unknown>, cwd: unknown): { out: object; decision: Decision } {
  const path = input.planFilePath
  const question = typeof path === 'string' ? clip(path) : '(no planFilePath)'
  let lint = { exit: -1, output: 'no absolute planFilePath to lint' }
  let fileText: string | null = null
  if (typeof path === 'string' && isAbsolute(path) && existsSync(path)) {
    fileText = readFileSync(path, 'utf8')
    lint = lintPlan(path, cwd)
  }
  // Both the file plan-lint read and the plan the tool carries must declare afk-risk: none.
  const verdicts = [decidePlan(fileText, lint.exit), ...(typeof input.plan === 'string' ? [decidePlan(input.plan, lint.exit)] : [])]
  const queued = verdicts.filter((v): v is Queued => v.verdict === 'queued')
  if (queued.length > 0) {
    const reason = lint.exit !== 0 && lint.output ? `${queued[0].reason}\nplan-lint said:\n${clip(lint.output)}` : queued[0].reason
    const causes = [...new Set(queued.flatMap(v => v.causes))]
    return {
      out: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
      decision: { kind: 'plan', verdict: 'queued', cause: clip(causes.join('; ')), question },
    }
  }
  return {
    out: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: input,
      additionalContext: `The afk driver approved this plan (afk-risk: none, plan-lint clean). The approval was ${ATTRIBUTION}`,
    },
    decision: { kind: 'plan', verdict: 'picked', label: 'plan approved', question },
  }
}

function queuePermission(payload: Payload): { out: object; decision: Decision } {
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : '(unknown tool)'
  const input = payload.tool_input as Record<string, unknown> | undefined
  const detail = input?.command ?? input?.file_path ?? input ?? ''
  const message = `${QUEUED} (permission prompt for ${tool})`
  return {
    out: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } },
    decision: { kind: 'permission', verdict: 'queued', cause: `permission prompt for ${tool}`, question: clip(`${tool}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`) },
  }
}

function record(armed: string, terminal: string, nowMs: number, d: Decision): void {
  try {
    const line = { ts: new Date(nowMs).toISOString(), terminal, armed, ...d }
    appendFileSync(join(process.env.TMPDIR || '/tmp', `afk-drive-${armed}.ndjson`), `${JSON.stringify(line)}\n`, { mode: 0o600 })
  } catch {
    // A lost record never changes the decision already made.
  }
}

async function main(): Promise<void> {
  const self = process.env.HC_TERMINAL_ID
  if (!self) return
  const payload = JSON.parse(await Bun.stdin.text()) as Payload
  const event = payload.hook_event_name
  const tool = payload.tool_name
  const input = payload.tool_input
  const isAsk = event === 'PreToolUse' && tool === 'AskUserQuestion'
  const isPlan = event === 'PreToolUse' && tool === 'ExitPlanMode'
  if (!isAsk && !isPlan && event !== 'PermissionRequest') return
  if ((isAsk || isPlan) && (input === null || typeof input !== 'object' || Array.isArray(input))) return

  const nowMs = process.env.AFK_NOW_MS ? Number(process.env.AFK_NOW_MS) : Date.now()
  if (!Number.isFinite(nowMs)) return
  const armed = armedTerminal(self, nowMs)
  if (!armed) return

  const { out, decision } = isAsk
    ? answerQuestions(input as Record<string, unknown>)
    : isPlan
      ? approvePlan(input as Record<string, unknown>, payload.cwd)
      : queuePermission(payload)
  const text = JSON.stringify({ hookSpecificOutput: out })
  record(armed, self, nowMs, decision)
  process.stdout.write(`${text}\n`)
}

try {
  await main()
} catch {
  // Any error: print nothing, so the normal prompt appears. Never an allow.
}
