// <!-- wc-probe: ignore-refs -->
// The farm row below is the OUTPUT under test, captured from a farm.sh stub; no model is called.
/**
 * plan-review.sh — one advisory pass over a written plan by the folder's reviewProvider.
 *
 *   no reviewProvider        prints `plan-review: no reviewProvider set`, exits 0, never calls farm.sh
 *   reviewProvider P         ONE farm.sh --tasks row: kind review, provider P, workflow none, label
 *                            plan-review, expect = a .md under $TMPDIR; run in the foreground (no
 *                            --detach) with --cwd the project dir; the findings path is printed
 *   bad reviewProvider       exit 2 naming the file and the key; farm.sh never called
 *   farm.sh fails            its exit code is returned and the line says no findings were written
 *
 * WORK_FARM points at a stub that records its argv and the --tasks file, then writes the expect.
 *
 * Run: bun test skills/work/scripts/plan-review-provider.test.ts
 */
import { describe, expect, test, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMETIC_ENV } from '../../../tests/helpers/hermetic-env'

const SCRIPT = `${import.meta.dir}/plan-review.sh`
const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

function fixture(config?: unknown, farmExit = 0) {
  const root = mkdtempSync(join(tmpdir(), 'plan-review-sh-'))
  scratch.push(root)
  const proj = join(root, 'proj')
  const tmpd = join(root, 'tmp')
  mkdirSync(proj, { recursive: true })
  mkdirSync(tmpd)
  if (config !== undefined) writeFileSync(join(root, '.claude-workflows.json'), JSON.stringify({ reviewProvider: config }))
  const plan = join(proj, 'my-plan.md')
  writeFileSync(plan, '# Plan\n\n- [ ] T1 does a thing\n')
  const argvLog = join(root, 'farm-argv.txt')
  const rowsCopy = join(root, 'farm-tasks.json')
  const stub = join(root, 'farm-stub.sh')
  writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$@" > '${argvLog}'
while [ $# -gt 0 ]; do case "$1" in --tasks) cp "$2" '${rowsCopy}'; shift 2 ;; *) shift ;; esac; done
exp=$(jq -r '.[0].expect' '${rowsCopy}')
[ ${farmExit} -eq 0 ] && printf '### [major] x\\n' > "$exp"
exit ${farmExit}
`)
  chmodSync(stub, 0o755)
  const env = {
    ...HERMETIC_ENV,
    TMPDIR: tmpd,
    HOME: root,
    WORKFLOWS_USER_SETTINGS: join(root, 'no-settings.json'),
    WORK_FARM: stub,
    FARM_OUTCOMES: join(root, 'farm-outcomes.jsonl'),
  }
  return { root, proj, tmpd, plan, argvLog, rowsCopy, env, cfg: join(root, '.claude-workflows.json') }
}

async function run(f: ReturnType<typeof fixture>, extra: string[] = ['--project-dir', f.proj]) {
  const p = Bun.spawn(['bash', SCRIPT, f.plan, ...extra], { cwd: f.root, env: f.env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { stdout, stderr, code }
}

describe('plan-review.sh', () => {
  test('no reviewProvider: says so, exits 0, never calls farm.sh', async () => {
    const f = fixture()
    const r = await run(f)
    expect({ code: r.code, out: r.stdout.trim() }).toEqual({ code: 0, out: 'plan-review: no reviewProvider set' })
    expect(existsSync(f.argvLog)).toBe(false)
  })

  test('reviewProvider gemini: one read-only review row, run in the foreground, findings path printed', async () => {
    const f = fixture('gemini')
    const r = await run(f)
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, stderr: '' })
    const rows = JSON.parse(readFileSync(f.rowsCopy, 'utf8'))
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row).toMatchObject({ kind: 'review', provider: 'gemini', workflow: 'none', label: 'plan-review' })
    expect(Object.keys(row).sort()).toEqual(['expect', 'kind', 'label', 'prompt', 'provider', 'workflow'])
    expect(row.expect.startsWith(f.tmpd + '/')).toBe(true)
    expect(row.expect.endsWith('.md')).toBe(true)
    const prompt: string = row.prompt
    expect(prompt).toContain(f.plan)
    expect(prompt).toContain(row.expect)
    expect(prompt).toMatch(/write nothing but the findings file/i)
    for (const needle of ['acceptance', 'writablePaths', 'Data Outputs', 'risk', 'wave', 'scope', 'severity', 'quote', 'fix'])
      expect({ needle, found: prompt.toLowerCase().includes(needle.toLowerCase()) }).toEqual({ needle, found: true })
    const argv = readFileSync(f.argvLog, 'utf8').trim().split('\n')
    expect(argv).toContain('--tasks')
    expect(argv.slice(argv.indexOf('--cwd'), argv.indexOf('--cwd') + 2)).toEqual(['--cwd', f.proj])
    expect(argv).not.toContain('--detach')
    expect(r.stdout.trim().split('\n').at(-1)).toBe(`plan-review: findings ${row.expect}`)
    expect(readFileSync(row.expect, 'utf8')).toContain('[major]')
  })

  test('--project-dir defaults to the working directory', async () => {
    const f = fixture('codex')
    const r = await run(f, [])
    expect(r.code).toBe(0)
    const argv = readFileSync(f.argvLog, 'utf8').trim().split('\n')
    expect(argv.slice(argv.indexOf('--cwd'), argv.indexOf('--cwd') + 2)).toEqual(['--cwd', f.root])
    expect(JSON.parse(readFileSync(f.rowsCopy, 'utf8'))[0].provider).toBe('codex')
  })

  test('a bad reviewProvider: exit 2 naming the file and the key; farm.sh never called', async () => {
    const f = fixture('openai')
    const r = await run(f)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(f.cfg)
    expect(r.stderr).toContain('reviewProvider')
    expect(existsSync(f.argvLog)).toBe(false)
  })

  test('a missing plan: exit 2, farm.sh never called', async () => {
    const f = fixture('gemini')
    rmSync(f.plan)
    const r = await run(f)
    expect(r.code).toBe(2)
    expect(existsSync(f.argvLog)).toBe(false)
  })

  test('farm.sh failing: its exit code comes back and the line says there are no findings', async () => {
    const f = fixture('gemini', 7)
    const r = await run(f)
    expect(r.code).toBe(7)
    expect(r.stderr).toMatch(/plan-review: farm\.sh exited 7; no findings/)
  })
})
