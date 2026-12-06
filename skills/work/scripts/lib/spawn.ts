/**
 * spawn.ts — the one way work's linters and probes run a child process: an awaited Bun.spawn.
 *
 * Never a synchronous spawn: it blocks the event loop, and under bun 1.4 a missed child exit then
 * left the worker spinning beside a zombie until the suite's wall cap. A spawnSync timeout does not
 * help, because the child has already exited when the exit is missed.
 */

/** How long after the child exits to keep waiting for its pipes to close. */
export const PIPE_GRACE_MS = 3000

export type SpawnOptions = {
  cwd?: string
  /** Written to the child's stdin; without it stdin is /dev/null. */
  input?: string
  /** SIGKILL after this many ms; 0 or absent means no timeout. */
  timeoutMs?: number
  /** The child's whole environment; absent means process.env as it is at the call. */
  env?: Record<string, string | undefined>
}

export type SpawnResult = {
  /** Exit code; null when the child was killed by a signal or never started. */
  status: number | null
  signal: string | null
  stdout: string
  stderr: string
  ms: number
  timedOut: boolean
  /** Set when the child could not be started (a missing binary, a bad cwd). */
  error?: Error
}

export async function spawn(argv: string[], opts: SpawnOptions = {}): Promise<SpawnResult> {
  const t0 = Date.now()
  let proc: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>
  try {
    proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      // Explicit: with no env Bun.spawn uses the environment the process STARTED with, ignoring any
      // later change to process.env (a PATH a caller prepended), which spawnSync honours.
      env: opts.env ?? process.env,
      stdin: opts.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input),
      stdout: 'pipe',
      stderr: 'pipe',
    }) as typeof proc
  } catch (e) {
    return { status: null, signal: null, stdout: '', stderr: '', ms: Date.now() - t0, timedOut: false, error: e as Error }
  }
  let timedOut = false
  // SIGKILL: a child that traps SIGTERM would otherwise outlive its timeout.
  const timer = opts.timeoutMs && opts.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; proc.kill('SIGKILL') }, opts.timeoutMs)
    : undefined
  // A grandchild that inherited a pipe keeps it open after the child exits, so EOF is awaited only
  // for a short grace once `exited` resolves.
  const out: string[] = []
  const err: string[] = []
  const drain = async (s: ReadableStream<Uint8Array>, into: string[]) => {
    const dec = new TextDecoder()
    for await (const chunk of s) into.push(dec.decode(chunk, { stream: true }))
    into.push(dec.decode())
  }
  const readers = Promise.all([drain(proc.stdout, out), drain(proc.stderr, err)]).catch(() => {})
  try {
    const code = await proc.exited
    let grace: ReturnType<typeof setTimeout> | undefined
    await Promise.race([readers, new Promise(r => (grace = setTimeout(r, PIPE_GRACE_MS)))])
    clearTimeout(grace)
    const signal = proc.signalCode ?? null
    return {
      status: signal ? null : code,
      signal,
      stdout: out.join(''),
      stderr: err.join(''),
      ms: Date.now() - t0,
      timedOut,
    }
  } finally {
    clearTimeout(timer)
  }
}
