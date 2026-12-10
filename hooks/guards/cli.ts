// Settings-hook / test CLI runner for guards: read stdin, run a guard over node IO, print what the
// hook contract expects. Used directly by plan-display-guard.ts and as a single CLI entry point for
// tests (`bun hooks/guards/cli.ts <guard-name> [--record]`) without keeping 12 top-level shims.
import { allow, context, deny, denyOnCrash, parsePayload } from '../_gate_common.ts'
import type { Guard, GuardIO, Outcome } from './core.ts'
import { nodeIO } from './node-io.ts'

export function guardIO(): GuardIO {
  return nodeIO()
}

export async function readStdin(): Promise<string> {
  return Bun.stdin.text()
}

/** A PreToolUse gate: deny, additionalContext on the payload's own event, or silence. */
export async function runPreToolUse(guard: Guard): Promise<never> {
  const payload = parsePayload(await readStdin())
  return emit(await guard(payload, guardIO()), String(payload.hook_event_name || 'PreToolUse'))
}

/** Print an outcome and exit 0. */
export function emit(out: Outcome, event: string): never {
  if (out.deny !== undefined) deny(out.deny)
  if (out.context !== undefined) context(event, out.context)
  process.exit(0)
}

if (import.meta.main) {
  const { GUARDS } = await import('./mod.ts')
  const name = process.argv[2] ?? ''
  const rest = process.argv.slice(3)
  const key = rest.length ? `${name.endsWith('.ts') ? name : `${name}.ts`} ${rest.join(' ')}` : (name.endsWith('.ts') ? name : `${name}.ts`)
  const spec = GUARDS.find(g => g.script === key) ?? GUARDS.find(g => g.script === `${name}.ts` || g.script === name)
  if (!spec) {
    console.error(`unknown guard: ${key || '(none)'}`)
    process.exit(2)
  }
  if (spec.event === 'PreToolUse') {
    denyOnCrash(spec.gate)
    await runPreToolUse(spec.guard)
  } else {
    let payload: Record<string, unknown>
    try {
      payload = parsePayload(await readStdin())
    } catch {
      allow()
    }
    emit(await spec.guard(payload!, guardIO()), 'PostToolUse')
  }
}
