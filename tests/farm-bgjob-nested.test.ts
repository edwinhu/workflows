import { test, expect, afterEach, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

setDefaultTimeout(70_000)

const ROOT = join(import.meta.dir, '..')
const BGJOBS = join(ROOT, 'skills', 'farm-out', 'scripts', 'bgjobs.py')

const NESTED_HOOK_SCRIPT = [
  '#!/usr/bin/env python3',
  'import os, subprocess',
  "with open(os.environ['PAYLOAD_FILE'], 'rb') as fin, \\",
  "     open(os.environ['OUT_FILE'], 'wb') as fout, \\",
  "     open(os.environ['ERR_FILE'], 'wb') as ferr:",
  "    subprocess.run(['python3', os.environ['BGJOBS_SCRIPT'], 'hook'], stdin=fin, stdout=fout, stderr=ferr, check=True)",
  '',
].join('\n')

const OUTER_ROW_SCRIPT = [
  '#!/usr/bin/env python3',
  'import os, subprocess, time',
  'SNAP_SLEEP = "eval \'sleep 99999\' < /dev/null"',
  'SNAP_RUN = \'"$2"\'',
  "bg = subprocess.Popen(['/usr/bin/bash', '-c', SNAP_SLEEP, 'snapshot', os.environ['SNAP_PATH']], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "with open(os.environ['PID_FILE'], 'w') as fh:",
  '    fh.write(f"{bg.pid}\\n")',
  'for _ in range(100):',
  '    try:',
  '        with open(f"/proc/{bg.pid}/cmdline", "rb") as fh:',
  '            if b"shell-snapshots/snapshot-" in fh.read():',
  '                break',
  '    except OSError:',
  '        pass',
  '    time.sleep(0.1)',
  "subprocess.run(['/usr/bin/bash', '-c', SNAP_RUN, 'snapshot', os.environ['SNAP_PATH'], os.environ['NESTED_BIN']], check=True)",
  '',
].join('\n')

const PLAIN_ROW_SCRIPT = [
  '#!/usr/bin/env python3',
  'import os, subprocess, time',
  'SNAP_SLEEP = "eval \'sleep 99999\' < /dev/null"',
  "bg = subprocess.Popen(['/usr/bin/bash', '-c', SNAP_SLEEP, 'snapshot', os.environ['SNAP_PATH']], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "with open(os.environ['PID_FILE'], 'w') as fh:",
  '    fh.write(f"{bg.pid}\\n")',
  'for _ in range(100):',
  '    try:',
  '        with open(f"/proc/{bg.pid}/cmdline", "rb") as fh:',
  '            if b"shell-snapshots/snapshot-" in fh.read():',
  '                break',
  '    except OSError:',
  '        pass',
  '    time.sleep(0.1)',
  "with open(os.environ['PAYLOAD_FILE'], 'rb') as fin, \\",
  "     open(os.environ['OUT_FILE'], 'wb') as fout, \\",
  "     open(os.environ['ERR_FILE'], 'wb') as ferr:",
  "    subprocess.run(['python3', os.environ['BGJOBS_SCRIPT'], 'hook'], stdin=fin, stdout=fout, stderr=ferr, check=True)",
  '',
].join('\n')

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    try { fn() } catch {}
  }
})

function parseDecision(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  return JSON.parse(trimmed).decision
}

function killBgJob(pidFile: string) {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (pid > 0) {
      spawnSync('pkill', ['-KILL', '-P', String(pid)], { timeout: 10_000 })
      process.kill(pid, 'SIGKILL')
    }
  } catch {}
}

test('a nested claude child inside a farm row is not blocked by the parent row background job', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmbg-nested-'))
  const snapDir = join(root, 'shell-snapshots')
  const outerDir = join(root, 'outer')
  const nestedDir = join(root, 'nested')
  mkdirSync(snapDir, { recursive: true })
  mkdirSync(outerDir, { recursive: true })
  mkdirSync(nestedDir, { recursive: true })

  const snap = join(snapDir, 'snapshot-bash-1-x.sh')
  writeFileSync(snap, '')

  const payload = join(root, 'payload.json')
  writeFileSync(
    payload,
    JSON.stringify({ session_id: 'sess-nested-1', transcript_path: '/nonexistent', stop_hook_active: false }),
  )

  const pidFile = join(root, 'parent-bg.pid')
  const outFile = join(root, 'out.json')
  const errFile = join(root, 'err.txt')

  const nested = join(nestedDir, 'claude')
  writeFileSync(nested, NESTED_HOOK_SCRIPT)
  chmodSync(nested, 0o755)

  const outer = join(outerDir, 'claude')
  writeFileSync(outer, OUTER_ROW_SCRIPT)
  chmodSync(outer, 0o755)

  cleanups.push(() => {
    killBgJob(pidFile)
    rmSync(root, { recursive: true, force: true })
  })

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TMPDIR: root,
    FARM_ROW_ID: `row-test-1-${process.pid}-${Date.now()}`,
    FARM_OUT_CHILD: '1',
    BGJOBS_SCRIPT: BGJOBS,
    PAYLOAD_FILE: payload,
    OUT_FILE: outFile,
    ERR_FILE: errFile,
    SNAP_PATH: snap,
    PID_FILE: pidFile,
    NESTED_BIN: nested,
  }

  const res = spawnSync(outer, [], { env, timeout: 60_000, encoding: 'utf8' })
  expect(res.status).toBe(0)

  const out = readFileSync(outFile, 'utf8')
  expect(parseDecision(out)).not.toBe('block')
}, 70_000)

test('a plain farm child with a snapshot-shell background job is still blocked', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmbg-plain-'))
  const snapDir = join(root, 'shell-snapshots')
  mkdirSync(snapDir, { recursive: true })

  const snap = join(snapDir, 'snapshot-bash-1-x.sh')
  writeFileSync(snap, '')

  const payload = join(root, 'payload.json')
  writeFileSync(
    payload,
    JSON.stringify({ session_id: 'sess-plain-1', transcript_path: '/nonexistent', stop_hook_active: false }),
  )

  const pidFile = join(root, 'job.pid')
  const outFile = join(root, 'out.json')
  const errFile = join(root, 'err.txt')

  const fake = join(root, 'claude')
  writeFileSync(fake, PLAIN_ROW_SCRIPT)
  chmodSync(fake, 0o755)

  cleanups.push(() => {
    killBgJob(pidFile)
    rmSync(root, { recursive: true, force: true })
  })

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TMPDIR: root,
    FARM_ROW_ID: `row-test-2-${process.pid}-${Date.now()}`,
    FARM_OUT_CHILD: '1',
    BGJOBS_SCRIPT: BGJOBS,
    PAYLOAD_FILE: payload,
    OUT_FILE: outFile,
    ERR_FILE: errFile,
    SNAP_PATH: snap,
    PID_FILE: pidFile,
  }

  const res = spawnSync(fake, [], { env, timeout: 60_000, encoding: 'utf8' })
  expect(res.status).toBe(0)

  const out = readFileSync(outFile, 'utf8')
  const parsed = JSON.parse(out)
  const bgPid = readFileSync(pidFile, 'utf8').trim()
  expect(parsed.decision).toBe('block')
  expect(parsed.reason).toContain('sleep 99999')
  expect(parsed.reason).toContain(`(pid ${bgPid})`)
}, 70_000)
