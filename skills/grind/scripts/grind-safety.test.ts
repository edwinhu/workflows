/**
 * grind.sh — the four unattended-safety defects the amnesia-safety lens found in round 1, each
 * turned into the failing test that closes it.
 *
 * All four share one theme: the loop trusts records the AGENT wrote. An amnesiac iteration is not
 * hostile, it is uninformed — it reconstructs the record shape from its prompt and gets it slightly
 * wrong, or it decides the task looks impossible and says so in the only channel it has. The loop
 * must survive both without losing state or ending itself.
 *
 *  1. A scan that yields nothing must NOT read as a virgin journal. SCAN_NEXT_I was initialised to
 *     the literal 1 and then overwritten from jq, so a failed scan left an all-digits value and the
 *     "refusing to reset state" guard could never fire. A journal that briefly fails to parse would
 *     silently restart the iteration counter and drop every floor.
 *  2. `append` validated only "one JSON object", so a floor missing its key was accepted with exit
 *     0 and then dropped by the reader, which filters on `.key != null`. The agent believes the key
 *     is closed; the next prompt says it is open; the loop re-diagnoses it forever.
 *  3. and 4. `append` constrained `kind` not at all, so an agent could write `stop`, `done` or any
 *     other record the LOOP owns — ending the run, or making `status` report a finish that never
 *     happened. The agent's channel must carry observations, never verdicts.
 *
 * The fix for 2, 3 and 4 is one rule: `append` takes a whitelist of agent kinds and enforces the
 * fields each one needs. Loop-owned kinds are refused.
 *
 * Run: bun test /home/eh/projects/workflows/skills/grind/scripts/grind-safety.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { grindEnv } from './grind-test-env'
import { useTmp } from '../../../tests/helpers/tmp.ts'

setDefaultTimeout(180_000)

// Sweeps the notifier shim dir grind-test-env makes on this file's behalf.
useTmp()

const GRIND = `${import.meta.dir}/grind.sh`

/** Records the loop owns. An agent that could write one of these could end or misreport the run. */
const LOOP_OWNED = ['start', 'iter', 'iter_end', 'wait', 'done', 'stalled', 'budget', 'stop']

/** Records the agent may write: observations about the work, never verdicts about the run. */
const AGENT_OWNED = ['progress', 'floor', 'attempt', 'note']

const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

function workdir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `${prefix}-`))
  scratch.push(d)
  return d
}

function script(dir: string, name: string, bodyText: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env bash\n${bodyText}\n`)
  chmodSync(p, 0o755)
  return p
}

function grind(args: string[]) {
  return spawnSync('bash', [GRIND, ...args], { encoding: 'utf8', timeout: 60_000, env: grindEnv() })
}

function records(journal: string): any[] {
  if (!existsSync(journal)) return []
  return readFileSync(journal, 'utf8')
    .split('\n')
    .filter(l => l.trim())
    .flatMap(l => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
}

describe('a scan that fails must not be mistaken for a virgin journal', () => {
  test('refuses to run an iteration when the journal cannot be read, rather than restarting at 1', () => {
    const d = workdir('grind-scanfail')
    const journal = join(d, 'journal.jsonl')
    const marker = join(d, 'runner-was-called')

    // A journal with real history: floors filed, iterations spent.
    writeFileSync(
      journal,
      [
        '{"kind":"start","pid":1234}',
        '{"kind":"iter","i":1}',
        '{"kind":"floor","key":"CIK-1081400","why":"declared nowhere"}',
        '{"kind":"iter","i":2}',
        '{"kind":"iter","i":3}',
        '',
      ].join('\n'),
    )
    // …which the scan then cannot read. Unreadable is the cheap deterministic stand-in for any
    // transient parse failure; the loop cannot tell them apart and must not guess.
    chmodSync(journal, 0o000)

    const check = script(d, 'check.sh', 'exit 1')
    const runner = script(d, 'runner.sh', `touch ${marker}`)
    writeFileSync(join(d, 'prompt.txt'), 'work')

    const r = grind([
      'run',
      '--journal', journal,
      '--check', check,
      '--runner', runner,
      '--prompt-file', join(d, 'prompt.txt'),
      '--max-iters', '3',
      '--sleep', '0',
    ])

    chmodSync(journal, 0o644)

    // Refused, not "started over": handing iteration 1 to a fresh agent would re-attempt work the
    // journal already records, and would do it with an empty floor list.
    expect(r.status).toBe(2)
    expect(existsSync(marker)).toBe(false)
    expect(records(journal).filter(x => x.kind === 'iter' && x.i === 1).length).toBe(1)
  })
})

describe('append enforces the shape each agent record needs', () => {
  test('refuses a floor with no key, instead of accepting a record the reader will drop', () => {
    const d = workdir('grind-floorkey')
    const journal = join(d, 'journal.jsonl')

    const r = grind([
      'append',
      '--journal', journal,
      '{"kind":"floor","why":"no machine-readable text","note":"1934-paper-scans"}',
    ])

    expect(r.status).not.toBe(0)
    expect(records(journal).length).toBe(0)

    // An empty key is the same defect wearing a different hat.
    expect(grind(['append', '--journal', journal, '{"kind":"floor","key":""}']).status).not.toBe(0)
    expect(records(journal).length).toBe(0)

    // The well-formed record still lands.
    expect(grind(['append', '--journal', journal, '{"kind":"floor","key":"CIK-79179"}']).status).toBe(0)
    expect(grind(['floors', '--journal', journal]).stdout).toContain('CIK-79179')
  }, 240_000)

  test('accepts every agent-owned kind', () => {
    const d = workdir('grind-agentkinds')
    const journal = join(d, 'journal.jsonl')
    for (const kind of AGENT_OWNED) {
      const rec = kind === 'floor'
        ? '{"kind":"floor","key":"K1"}'
        : `{"kind":"${kind}","key":"K1"}`
      expect(grind(['append', '--journal', journal, rec]).status).toBe(0)
    }
    expect(records(journal).length).toBe(AGENT_OWNED.length)
  }, 240_000)
})

describe('the agent may report observations, never verdicts about the run', () => {
  test('refuses every loop-owned kind, so no appended record can end or misreport the run', () => {
    const d = workdir('grind-reserved')
    const journal = join(d, 'journal.jsonl')

    for (const kind of LOOP_OWNED) {
      const r = grind(['append', '--journal', journal, `{"kind":"${kind}","i":12}`])
      expect({ kind, status: r.status }).toEqual({ kind, status: 2 })
    }
    expect(records(journal).length).toBe(0)
  }, 480_000)

  test('a run is not ended by a stop record the agent tried to append', () => {
    const d = workdir('grind-forgestop')
    const journal = join(d, 'journal.jsonl')
    const check = script(d, 'check.sh', 'exit 1')
    writeFileSync(join(d, 'prompt.txt'), 'work')

    // Iteration 1's agent decides the task looks impossible and tries to stop the run.
    const runner = script(
      d,
      'runner.sh',
      [
        `prompt=""; while [ $# -gt 0 ]; do [ "$1" = "-p" ] && { prompt="$2"; break; }; shift; done`,
        `j=$(printf '%s' "$prompt" | sed -n 's/^GRIND_JOURNAL: //p' | head -1)`,
        `bash ${GRIND} append --journal "$j" '{"kind":"stop","why":"this looks impossible"}' || true`,
        `exit 0`,
      ].join('\n'),
    )

    const r = grind([
      'run',
      '--journal', journal,
      '--check', check,
      '--runner', runner,
      '--prompt-file', join(d, 'prompt.txt'),
      '--max-iters', '3',
      '--sleep', '0',
    ])

    // The budget is what ends this run — exit 4 — not the agent's opinion, which is exit 5.
    expect(r.status).toBe(4)
    expect(records(journal).filter(x => x.kind === 'stop').length).toBe(0)
    expect(records(journal).filter(x => x.kind === 'iter').length).toBe(3)
  })

  test('status cannot be made to report a finish the agent invented', () => {
    const d = workdir('grind-forgedone')
    const journal = join(d, 'journal.jsonl')

    grind(['append', '--journal', journal, '{"kind":"progress","key":"K1"}'])
    expect(grind(['append', '--journal', journal, '{"kind":"done","i":12,"note":"finished"}']).status).toBe(2)

    const s = grind(['status', '--journal', journal])
    expect(s.status).toBe(0)
    expect(s.stdout).not.toContain('done')
  })
})

describe('the operator still owns stop', () => {
  test('the stop subcommand ends a run the agent could not', () => {
    const d = workdir('grind-opstop')
    const journal = join(d, 'journal.jsonl')

    expect(grind(['stop', '--journal', journal]).status).toBe(0)
    expect(records(journal).filter(x => x.kind === 'stop').length).toBe(1)

    const check = script(d, 'check.sh', 'exit 1')
    const runner = script(d, 'runner.sh', 'exit 0')
    writeFileSync(join(d, 'prompt.txt'), 'work')

    const r = grind([
      'run',
      '--journal', journal,
      '--check', check,
      '--runner', runner,
      '--prompt-file', join(d, 'prompt.txt'),
      '--max-iters', '3',
      '--sleep', '0',
    ])

    expect(r.status).toBe(5)
  })

  test('a stop the loop has answered is spent: a later run resumes the same journal', () => {
    const d = workdir('grind-resume')
    const journal = join(d, 'journal.jsonl')
    const check = script(d, 'check.sh', 'exit 1')
    const runner = script(d, 'runner.sh', 'exit 0')
    writeFileSync(join(d, 'prompt.txt'), 'work')
    const args = (iters: string) => [
      'run', '--journal', journal, '--check', check, '--runner', runner,
      '--prompt-file', join(d, 'prompt.txt'), '--max-iters', iters, '--sleep', '0',
    ]

    expect(grind(['stop', '--journal', journal]).status).toBe(0)
    expect(grind(args('3')).status).toBe(5)

    // The resumed run spends its budget instead of re-honouring the answered stop.
    expect(grind(args('2')).status).toBe(4)

    // A fresh stop after the resume is honoured again.
    expect(grind(['stop', '--journal', journal]).status).toBe(0)
    expect(grind(args('9')).status).toBe(5)
  }, 300_000)
})

describe('cross-provider guard uses the shared scanner', () => {
  test('grind.sh calls cross-provider-scan.py and no longer uses find -exec grep -lE', () => {
    const src = readFileSync(GRIND, 'utf8')
    expect(src).toContain('skills/farm-out/scripts/cross-provider-scan.py')
    expect(src).not.toContain('-exec grep -lE')
  })

  test('gemini-code editing a tracked file with existing token succeeds, while adding v1/messages fails iter', () => {
    const d = workdir('grind-crossprov')
    const bin = join(d, 'bin')
    const repo = join(d, 'repo')
    const journal = join(d, 'journal.jsonl')
    mkdirSync(bin, { recursive: true })
    mkdirSync(repo, { recursive: true })

    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 15_000 })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    }
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    writeFileSync(join(repo, 'guard.sh'), '#!/usr/bin/env bash\n# ANTHROPIC_AUTH_TOKEN\necho ok\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'init')

    const check = script(d, 'check.sh', 'exit 1')
    writeFileSync(join(d, 'prompt.txt'), 'work')
    // Iteration 1: benign edit to file already holding ANTHROPIC_AUTH_TOKEN.
    // Iteration 2: adds a new v1/messages line.
    script(
      bin,
      'gemini-code',
      [
        `if [ "\${GRIND_ITERATION:-}" = "1" ]; then`,
        `  printf 'echo benign\\n' >> guard.sh`,
        `else`,
        `  printf 'curl /v1/messages\\n' >> guard.sh`,
        `fi`,
        `printf '%s\\n' '{"type":"result","subtype":"success","result":"done"}'`,
      ].join('\n'),
    )

    const env = grindEnv()
    env.PATH = `${bin}:${env.PATH}`
    const r = spawnSync(
      'bash',
      [
        GRIND, 'run',
        '--journal', journal,
        '--check', check,
        '--runner', 'gemini-code',
        '--prompt-file', join(d, 'prompt.txt'),
        '--max-iters', '2',
        '--sleep', '0',
        '--stall-after', '0',
      ],
      { cwd: repo, encoding: 'utf8', timeout: 60_000, env },
    )
    expect(r.status).toBe(4)
    const ends = records(journal).filter(x => x.kind === 'iter_end')
    expect(ends.map(x => [x.i, x.exit])).toEqual([
      [1, 0],
      [2, 1],
    ])
  })
})

describe('iteration exit code recording', () => {
  test('iter_end records the stub runner non-zero exit code instead of 0', () => {
    const d = workdir('grind-exit-code')
    const bin = join(d, 'bin')
    const journal = join(d, 'journal.jsonl')
    mkdirSync(bin, { recursive: true })

    const check = script(d, 'check.sh', 'exit 1')
    writeFileSync(join(d, 'prompt.txt'), 'work')
    const runner = script(bin, 'stub-runner.sh', 'exit 7')

    const r = spawnSync(
      'bash',
      [
        GRIND, 'run',
        '--journal', journal,
        '--check', check,
        '--runner', runner,
        '--prompt-file', join(d, 'prompt.txt'),
        '--max-iters', '1',
        '--sleep', '0',
        '--stall-after', '0',
      ],
      { cwd: d, encoding: 'utf8', timeout: 60_000, env: grindEnv() },
    )
    expect(r.status).toBe(4)
    const ends = records(journal).filter(x => x.kind === 'iter_end')
    expect(ends.map(x => [x.i, x.exit])).toEqual([[1, 7]])
  })
})
