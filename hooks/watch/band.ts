// The driving band's data and drawing (hooks/watch/watcher.ts): afk and hold state above the prompt.
//
// Node-free like the rest of the mod: the watcher's tick reads the facts through the engine and hands
// them to setDriving; the render hook reads this module's memory only. Display only, nothing here
// changes a hold or an afk label.
import type { On, RenderElement } from 'claude-code'
import { UNEVALUATED_AFTER_SECONDS } from '../guards/hold.ts'

export type Driving = {
  afk?: { stamp: string; terminal: string; answered?: number }
  hold?: { objective: string; checkedAtSec: number; round?: number }
}

const OBJECTIVE_MAX = 60

let driving: Driving | null = null

export function setDriving(d: Driving | null): void {
  driving = d && (d.afk || d.hold) ? d : null
}

/** `5s`, `12m`, `3h 04m` — an age in seconds. */
export function ago(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** The hold's objective: its goal, else its check command, clipped to one short line. */
export function objectiveOf(s: { goal?: unknown; check?: unknown }): string {
  const raw = [s.goal, s.check].find(v => typeof v === 'string' && v.trim() !== '') as string | undefined
  const one = (raw ?? '(no objective)').replace(/\s+/g, ' ').trim()
  return one.length > OBJECTIVE_MAX ? `${one.slice(0, OBJECTIVE_MAX - 1)}…` : one
}

/** `HH:MM` of a `YYYY-MM-DDTHH:MM` afk-until stamp. */
export function stampClock(stamp: string): string {
  return stamp.slice(11, 16)
}

export function registerDrivingBand(on: On) {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const inner = await next(e)
    const d = driving
    if (!d || e.props.hasSurvey) return inner
    const nowSec = (await $.clock.now()) / 1000
    const { Box, Text } = $.ui.resolve(e)
    const parts: unknown[] = []
    if (d.afk) {
      const n = d.afk.answered ? ` · ${d.afk.answered} auto-answered` : ''
      parts.push(Text({ color: 'cyan', children: `AFK until ${stampClock(d.afk.stamp)} (label on ${d.afk.terminal})${n}` }))
    }
    if (d.hold) {
      const age = nowSec - d.hold.checkedAtSec
      const round = d.hold.round === undefined ? '' : ` · round ${d.hold.round}`
      const text = `hold: ${d.hold.objective} · checked ${ago(age)} ago${round}`
      parts.push(age > UNEVALUATED_AFTER_SECONDS ? Text({ color: 'yellow', children: text }) : Text({ dimColor: true, children: text }))
    }
    const line = Box({
      paddingX: 1,
      flexDirection: 'row',
      gap: 2,
      children: parts,
    }) as RenderElement
    if ((inner as { type?: string } | undefined)?.type === 'engine') return line
    return Box({ flexDirection: 'column', children: [line, inner] }) as RenderElement
  })
}
