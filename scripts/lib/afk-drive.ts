#!/usr/bin/env bun
/**
 * afk-drive: the afk driver, parent side. The child side is hooks/afk-answer.ts, which answers or
 * queues each descendant's question, plan and permission prompt from structured input and logs it.
 *
 *   afk-drive arm --until <YYYY-MM-DDTHH:MM>   label this terminal afk-until=<stamp>
 *   afk-drive release                          clear that label, then the work hold (the user's call)
 *   afk-drive scan                             record descendants blocked on something the hook did not take
 *   afk-drive report                           the morning-report section from the decision log
 *
 * NEVER TYPES: the only hc verbs here are `label` and `ls`. No terminal's screen is read, so a greyed
 * prompt suggestion cannot be taken for the user's text, and no keypress can pass for the user's.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const HC_TIMEOUT_MS = 5_000
/** Terminals the hook walks up from a child, itself included (hooks/afk-answer.ts MAX_WALK). */
const MAX_WALK = 8
/** The armed terminal names the log file, so it must be a plain name. */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const UNTIL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const TEXT_MAX = 300
const NOT_UNDER_HC = 'not under hc; children are not driven'
const HOLD = join(import.meta.dir, '../../skills/work/scripts/work-hold.sh')
const USAGE = 'usage: afk-drive arm --until <YYYY-MM-DDTHH:MM> | release | scan | report'

class Usage extends Error {}

type Row = Record<string, unknown>

function hc(verb: 'label' | 'ls', args: string[]): string {
  const r = spawnSync('hc', [verb, ...args], { encoding: 'utf8', timeout: HC_TIMEOUT_MS })
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : `exit ${r.status}: ${(r.stderr ?? '').trim()}`
    throw new Error(`hc ${verb} failed (${why})`)
  }
  return r.stdout ?? ''
}

/** This session's terminal, or null when not under hc. */
function selfTerminal(): string | null {
  const t = process.env.HC_TERMINAL_ID
  if (!t) return null
  if (!FILE_ID.test(t)) throw new Error(`HC_TERMINAL_ID is not a plain hc address: ${JSON.stringify(t.slice(0, 64))}`)
  return t
}

function logPath(armed: string): string {
  return join(process.env.TMPDIR || '/tmp', `afk-drive-${armed}.ndjson`)
}

/** A stamp the hook can read: YYYY-MM-DDTHH:MM naming a real local minute. */
function validStamp(stamp: string): boolean {
  const m = UNTIL.exec(stamp)
  if (!m) return false
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  const at = new Date(y, mo - 1, d, h, mi)
  return at.getFullYear() === y && at.getMonth() === mo - 1 && at.getDate() === d && at.getHours() === h && at.getMinutes() === mi
}

/** Untrusted text (question, cause, address) on one line, without control characters. */
function oneLine(v: unknown): string {
  const s = typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v)
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > TEXT_MAX ? `${flat.slice(0, TEXT_MAX)}…` : flat
}

function readRows(path: string): { rows: Row[]; unreadable: number } {
  if (!existsSync(path)) return { rows: [], unreadable: 0 }
  const rows: Row[] = []
  let unreadable = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      const v = JSON.parse(line)
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) rows.push(v as Row)
      else unreadable++
    } catch {
      unreadable++
    }
  }
  return { rows, unreadable }
}

function arm(args: string[]): number {
  const i = args.indexOf('--until')
  const stamp = i >= 0 ? args[i + 1] : undefined
  if (args.length !== 2 || i !== 0 || stamp === undefined) throw new Usage(USAGE)
  if (!validStamp(stamp)) throw new Usage(`afk-drive arm: --until must be a real local YYYY-MM-DDTHH:MM, got ${JSON.stringify(stamp.slice(0, 64))}`)
  const self = selfTerminal()
  if (!self) {
    console.log(NOT_UNDER_HC)
    return 0
  }
  hc('label', [self, `afk-until=${stamp}`])
  console.log(`afk driver armed on ${self} until ${stamp}: hc descendants' questions, plans and permission prompts are answered or queued under the afk policy; release: afk-drive release`)
  return 0
}

/** A human can answer work-hold.sh's own confirmation only at a terminal. */
function hasTty(): boolean {
  try {
    closeSync(openSync('/dev/tty', 'r'))
    return true
  } catch {
    return false
  }
}

function release(args: string[]): number {
  if (args.length !== 0) throw new Usage(USAGE)
  let code = 0
  const self = selfTerminal()
  if (!self) {
    console.log('not under hc; no afk driver label to clear')
  } else {
    try {
      hc('label', [self, 'afk-until='])
      console.log(`afk driver released on ${self}: children are no longer driven`)
    } catch (e) {
      console.error(`afk-drive release: ${(e as Error).message}; children stay driven until the stamp passes`)
      code = 1
    }
  }
  // Without a tty, work-hold.sh --disarm reads the permissions.ask prompt on its own command text as
  // the user's confirmation; run from here, no prompt fires, so the session must run it as written.
  if (!hasTty()) {
    console.log('hold: release it with `work-hold.sh --disarm`, run as written, so the permission prompt asks the user')
    return code
  }
  const r = spawnSync('bash', [HOLD, '--disarm'], { stdio: 'inherit' })
  return r.status === 0 ? code : r.status ?? 1
}

function scan(args: string[]): number {
  if (args.length !== 0) throw new Usage(USAGE)
  const armed = selfTerminal()
  if (!armed) {
    console.log(NOT_UNDER_HC)
    return 0
  }
  const list = JSON.parse(hc('ls', ['--json'])) as { terminals?: unknown }
  if (!Array.isArray(list?.terminals)) throw new Error('hc ls --json: no terminals array')
  const terminals = list.terminals.filter((t): t is Row => t !== null && typeof t === 'object' && typeof (t as Row).address === 'string')
  const parentOf = new Map<string, string>()
  for (const t of terminals) if (typeof t.parent === 'string') parentOf.set(t.address as string, t.parent)
  const isDescendant = (address: string): boolean => {
    let id = parentOf.get(address)
    for (let depth = 1; id !== undefined && depth < MAX_WALK; depth++) {
      if (id === armed) return true
      id = parentOf.get(id)
    }
    return false
  }

  const path = logPath(armed)
  const seen = new Set(
    readRows(path)
      .rows.filter(r => r.kind === 'unhandled-block')
      .map(r => `${r.terminal}\u0000${r.turn ?? ''}`),
  )
  const added: Row[] = []
  for (const t of terminals) {
    const address = t.address as string
    if (address === armed || !isDescendant(address)) continue
    const st = t.status
    const status = st !== null && typeof st === 'object' ? (st as Row) : null
    const state = typeof st === 'string' ? st : status?.state
    if (state !== 'blocked') continue
    const turn = typeof t.turn === 'number' ? t.turn : null
    const key = `${address}\u0000${turn ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    const msg = oneLine(status?.msg)
    const on = oneLine(status?.kind)
    added.push({
      ts: new Date().toISOString(),
      terminal: address,
      armed,
      kind: 'unhandled-block',
      verdict: 'queued',
      cause: [on, msg].filter(Boolean).join(': ') || 'blocked',
      msg,
      turn,
    })
  }
  if (added.length > 0) appendFileSync(path, added.map(r => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 })
  console.log(
    added.length === 0
      ? 'afk-drive scan: no new unhandled blocks'
      : `afk-drive scan: ${added.length} new unhandled block(s): ${added.map(r => `${oneLine(r.terminal)} (${r.cause})`).join(', ')}`,
  )
  return 0
}

function clock(ts: unknown): string {
  const d = typeof ts === 'string' ? new Date(ts) : null
  if (!d || Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} `
}

function report(args: string[]): number {
  if (args.length !== 0) throw new Usage(USAGE)
  const armed = selfTerminal()
  if (!armed) {
    console.log(NOT_UNDER_HC)
    return 0
  }
  const { rows, unreadable } = readRows(logPath(armed))
  const picked: string[] = []
  const queued: string[] = []
  const unhandled: string[] = []
  for (const r of rows) {
    const head = `- ${clock(r.ts)}${oneLine(r.terminal) || '(unknown terminal)'}`
    if (r.kind === 'unhandled-block') {
      const turn = typeof r.turn === 'number' ? ` (turn ${r.turn})` : ''
      unhandled.push(`${head} blocked${turn}: ${oneLine(r.cause) || oneLine(r.msg) || 'no status message'}`)
    } else if (r.verdict === 'picked') {
      picked.push(`${head} ${oneLine(r.kind)}: ${oneLine(r.question)} -> ${oneLine(r.label)}`)
    } else {
      queued.push(`${head} ${oneLine(r.kind)}: ${oneLine(r.question)} | cause: ${oneLine(r.cause) || 'none recorded'}`)
    }
  }
  const group = (title: string, lines: string[]) => [`${title} (${lines.length}):`, ...(lines.length ? lines : ['- none'])]
  const out = [
    `### afk driver (${armed})`,
    ...group('Picked by the afk driver under the afk policy, not by the user', picked),
    ...group('Queued for the user', queued),
    ...group('Unhandled blocks: children stopped on something the hook did not take', unhandled),
  ]
  if (unreadable > 0) out.push(`(${unreadable} unreadable log line(s) skipped)`)
  console.log(out.join('\n'))
  return 0
}

const COMMANDS: Record<string, (args: string[]) => number> = { arm, release, scan, report }

function main(argv: string[]): number {
  const run = COMMANDS[argv[0] ?? '']
  try {
    if (!run) throw new Usage(USAGE)
    return run(argv.slice(1))
  } catch (e) {
    console.error(e instanceof Usage ? e.message : `afk-drive ${argv[0]}: ${(e as Error).message}`)
    return e instanceof Usage ? 2 : 1
  }
}

process.exit(main(process.argv.slice(2)))
