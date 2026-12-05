/**
 * PreToolUse (Bash) BLOCKING GATE over Bash command TEXT: `farm.sh --tasks` run with both
 * `run_in_background` and `--detach`.
 *
 * Combining `run_in_background` with `--detach` wakes this session twice: the harness reports the
 * relaunch's exit at once, then the watcher mod wakes on the run's DONE line. Without `--detach`,
 * `run_in_background` marks the run attended so the harness owns its one wake; without
 * `run_in_background`, `--detach` returns at once and leaves the one wake to the watcher.
 *
 * Denied only when `tool_input.run_in_background === true` and a segment in command position runs
 * farm.sh, directly or as `bash …/farm.sh` (also under timeout/nice/ionice/stdbuf, or `bash -c '…'`),
 * with both `--tasks` and `--detach`. Everything else passes: backgrounded `--tasks` without
 * `--detach`, foreground calls (with or without `--detach`), `--workflow`, work-dispatch.sh, and
 * farm.sh written as echo or heredoc text. Never rewritten, never approved.
 */
import type { Guard } from './core.ts'
import { commandWordIndex, segments, type Word } from './pgrep.ts'

const SHELLS = new Set(['bash', 'sh'])

/** Commands that run their arguments as a command, after their own options (as guards/bun-test.ts). */
const WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'stdbuf'])

/** A wrapper's own option or operand: `-k 10`, `600`, `1.5m`, `KILL`, `VAR=x`. */
const wrapperArg = (t: string): boolean =>
  t.startsWith('-') || /^[\d.]+[smhd]?$/.test(t) || /^[A-Z][A-Z0-9]*$/.test(t) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)

const basename = (t: string): string => t.split('/').pop() ?? t

/** Drop heredoc bodies: a farm.sh line inside `cat <<EOF` is text being written, not run. */
function stripHeredocs(command: string): string {
  const out: string[] = []
  const pending: string[] = []
  for (const line of command.split('\n')) {
    if (pending.length) {
      if (line.trim() === pending[0]) pending.shift()
      continue
    }
    out.push(line)
    for (const m of line.matchAll(/(^|[^<])<<-?\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)) pending.push(m[3]!)
  }
  return out.join('\n')
}

/** Does this segment run `farm.sh --tasks` with `--detach`? */
function detachedTasks(words: Word[]): boolean {
  let i = commandWordIndex(words)
  if (i < 0) return false
  while (i < words.length && !words[i]!.quoted && WRAPPERS.has(basename(words[i]!.text))) {
    i++
    while (i < words.length && wrapperArg(words[i]!.text)) i++
  }
  const head = words[i]
  if (!head) return false
  if (!head.quoted && SHELLS.has(basename(head.text))) {
    i++
    for (; i < words.length && words[i]!.text.startsWith('-'); i++) {
      // `bash -c '<string>'` / `bash -lc '…'`: the operand is itself a command line.
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[i]!.text)) {
        const body = words[i + 1]
        return body !== undefined && detachedFarmTasks(body.text)
      }
    }
  }
  const script = words[i]
  if (!script || basename(script.text) !== 'farm.sh') return false
  const args = words.slice(i + 1).map(w => w.text)
  const tasks = args.some(a => a === '--tasks' || a.startsWith('--tasks='))
  return tasks && args.includes('--detach')
}

/** True when some segment of `command` runs `farm.sh --tasks` with `--detach`. */
export function detachedFarmTasks(command: string): boolean {
  return segments(stripHeredocs(command)).some(seg => detachedTasks(seg.words))
}

export const DENY =
  '🛑 farm.sh --tasks with run_in_background and --detach wakes this session twice: the harness ' +
  "reports the relaunch's exit at once, then the watcher wakes on the run's DONE. Drop --detach " +
  'and keep run_in_background (the harness tracks the run and wakes once), or drop run_in_background ' +
  'and keep --detach.'

export const farmDetachGuard: Guard = async payload => {
  if (payload.tool_name !== 'Bash') return {}
  const toolInput = (payload.tool_input ?? {}) as Record<string, unknown>
  if (toolInput.run_in_background !== true) return {}
  const command = typeof toolInput.command === 'string' ? toolInput.command : ''
  if (!command || !detachedFarmTasks(command)) return {}
  return { deny: DENY }
}
