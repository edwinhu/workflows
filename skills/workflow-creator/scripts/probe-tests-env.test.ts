// probe-tests-env.test.ts — check.sh's probe-tests leg must run the TARGET's suites with
// WORK_RUN_BASELINE removed from their environment. The variable binds a work run to its baseline;
// a target suite that inherits it behaves as if it were inside that run. check.sh's own legs may keep it.
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

setDefaultTimeout(150_000)
const CHECK = join(import.meta.dir, 'check.sh')

const trash: string[] = []
afterAll(() => {
  for (const d of trash) rmSync(d, { recursive: true, force: true })
})

const ENV_TEST =
  "import { expect, test } from 'bun:test'\n" +
  "test('WORK_RUN_BASELINE is not inherited', () => { expect(process.env.WORK_RUN_BASELINE).toBeUndefined() })\n"

// Minimal target, mirroring check.test.ts's fixture: a plugin root marker, a SKILL.md, and a scripts/
// holding the one suite file.
function target(): string {
  const d = mkdtempSync(join(tmpdir(), 'wc-probe-env-'))
  trash.push(d)
  mkdirSync(join(d, '.claude-plugin'))
  writeFileSync(join(d, '.claude-plugin', 'plugin.json'), '{"name":"fixture","version":"0.0.1"}')
  writeFileSync(join(d, 'SKILL.md'), '---\nname: fixture\ndescription: a fixture skill\n---\n\n# fixture\n')
  mkdirSync(join(d, 'scripts'))
  writeFileSync(join(d, 'scripts', 'env.test.ts'), ENV_TEST)
  return d
}

function probeTestsLine(baseline: string | undefined): { line: string; stdout: string; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env }
  if (baseline === undefined) delete env.WORK_RUN_BASELINE
  else env.WORK_RUN_BASELINE = baseline
  const r = spawnSync('bash', [CHECK, '--target', target()], { encoding: 'utf8', timeout: 140_000, env })
  const stdout = r.stdout ?? ''
  const line = stdout.split('\n').find((l) => l.startsWith('leg probe-tests ')) ?? `(no probe-tests leg line; status=${r.status} signal=${r.signal})`
  return { line, stdout, stderr: r.stderr ?? '' }
}

test('probe-tests strips WORK_RUN_BASELINE from the target suites', () => {
  const { line } = probeTestsLine('0123456789abcdef0123456789abcdef01234567')
  expect(line).toMatch(/^leg probe-tests exit=0\b/)
})

test('control: with WORK_RUN_BASELINE unset, probe-tests passes', () => {
  const { line } = probeTestsLine(undefined)
  expect(line).toMatch(/^leg probe-tests exit=0\b/)
})
