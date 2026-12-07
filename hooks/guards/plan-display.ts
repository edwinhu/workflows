// PreToolUse(ExitPlanMode): refuse plans that Claude Code's display sanitizer would truncate
// (causing the approval prompt to withhold approval and offer only "Tell Claude what to change").
// Pure module: no node:* imports (see hooks/guards/core.ts).
import type { Guard } from './core.ts'

export const MAX_PLAN_CHARS = 200_000
export const CC_LINE_MAX = 4096
export const LINE_LIMIT = 4000
export const LINE_BUDGET = 67_108_864
export const FALLBACK_LINE = 1024
export const FALLBACK_BUDGET = 67_108_864
export const MARK_RUN = 8

const MAX_REPORTED_DEFECTS = 8
const PLACEHOLDER_8 = '<U+XXXX>'
const TAB_8 = '        '

// C0/C1 control chars (other than \t), DEL, line/paragraph separators, and bidi controls.
const CONTROL_OR_BIDI_RE = new RegExp(
  '[\\x00-\\x08\\x0B-\\x1F\\x7F-\\x9F\\u061C\\u200E\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]',
  'g',
)

const TRUNCATION_MARKER_RE = /… \[\+\d+ graphemes\]/

const MARK_RUN_RE = new RegExp(
  `(?:\\p{M}|[\\u200B-\\u200F\\u2060-\\u2064\\uFE00-\\uFE0F]){${MARK_RUN + 1},}`,
  'u',
)

function measuredLineLength(line: string): number {
  return line.replace(/\t/g, TAB_8).replace(CONTROL_OR_BIDI_RE, PLACEHOLDER_8).length
}

function markerLength(dropped: number): number {
  return `… [+${dropped} graphemes]`.length
}

function linePreview(line: string): string {
  const head = line.slice(0, 60).replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
  return line.length > 60 ? `${head}...` : head
}

/** Return one human-readable defect per display-sanitizer hazard in `text`; empty when approvable. */
export function planDisplayDefects(text: string): string[] {
  const defects: string[] = []

  if (text.length > MAX_PLAN_CHARS) {
    defects.push(`plan total length is ${text.length} chars (max ${MAX_PLAN_CHARS})`)
  }

  let primary = LINE_BUDGET
  let fallback = FALLBACK_BUDGET
  const lines = text.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (raw === '') continue

    const lineNum = i + 1
    const len = measuredLineLength(raw)
    const preview = JSON.stringify(linePreview(raw))

    if (TRUNCATION_MARKER_RE.test(raw)) {
      defects.push(`line ${lineNum} (${len} chars) contains a literal truncation marker: ${preview}`)
    }

    const markMatch = MARK_RUN_RE.exec(raw)
    if (markMatch) {
      defects.push(
        `line ${lineNum} (${len} chars) has a run of ${markMatch[0].length} combining/zero-width chars (max ${MARK_RUN}): ${preview}`,
      )
    }

    const tooLong = len > LINE_LIMIT
    if (tooLong) {
      defects.push(
        `line ${lineNum} is ${len} chars (limit ${LINE_LIMIT}, Claude Code truncates >${CC_LINE_MAX}): ${preview}`,
      )
    }

    const overCcMax = len > CC_LINE_MAX
    const primaryLen = overCcMax ? CC_LINE_MAX + markerLength(len - CC_LINE_MAX) : len
    const primaryCost = primaryLen * primaryLen
    if (primaryCost <= primary) {
      primary -= primaryCost
    } else {
      const dLen = Math.min(len, FALLBACK_LINE)
      const truncated = dLen < len
      const fallbackLen = dLen + (truncated ? markerLength(len - dLen) : 0)
      const fallbackCost = fallbackLen * fallbackLen
      if (dLen > 0 && fallbackCost <= fallback) {
        fallback -= fallbackCost
        if (truncated && !tooLong) {
          defects.push(
            `line ${lineNum} (${len} chars) exceeds remaining display budget and would be truncated to ${FALLBACK_LINE}: ${preview}`,
          )
        }
      } else if (!tooLong) {
        defects.push(
          `line ${lineNum} (${len} chars) exhausts both display budgets and would be truncated: ${preview}`,
        )
      }
    }
  }

  return defects
}

function formatDeny(defects: string[]): string {
  const shown = defects.slice(0, MAX_REPORTED_DEFECTS)
  const extra =
    defects.length > MAX_REPORTED_DEFECTS
      ? `\n- ... and ${defects.length - MAX_REPORTED_DEFECTS} more defect(s)`
      : ''
  return (
    `PLAN DISPLAY GUARD: Claude Code would withhold approval of this plan (its prompt would offer only "Tell Claude what to change").\n` +
    shown.map(d => `- ${d}`).join('\n') +
    extra +
    `\n\nFix: edit the plan file, then call ExitPlanMode again. ` +
    `Write the work:dispatch JSON pretty-printed with one key per line and each task's fields on their own lines. ` +
    `A single string value over ${LINE_LIMIT} chars must be shortened — name a preset ({"preset":"ds"}) rather than pasting its text, or move the prose into the plan body.`
  )
}

export const planDisplayGuard: Guard = async (payload, io) => {
  if (payload.tool_name !== 'ExitPlanMode') return {}
  const input = payload.tool_input
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const rec = input as Record<string, unknown>

  const defects: string[] = []
  const planText = typeof rec.plan === 'string' ? rec.plan : null
  if (planText !== null) {
    defects.push(...planDisplayDefects(planText))
  }

  if (typeof rec.planFilePath === 'string' && rec.planFilePath !== '') {
    const fileText = await io.read(rec.planFilePath)
    if (fileText !== null && fileText !== planText) {
      const fileDefects = planDisplayDefects(fileText)
      if (planText !== null && fileDefects.length > 0) {
        defects.push(...fileDefects.map(d => `${rec.planFilePath}: ${d}`))
      } else {
        defects.push(...fileDefects)
      }
    }
  }

  if (defects.length === 0) return {}
  return { deny: formatDeny(defects) }
}
