// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the args and plans are INPUT to the expander and dispatcher.
/**
 * Dispatch presets: `lens: {preset, extra?, ...overrides}` and `authorityExtra: {preset, extra?}` in a
 * work:dispatch block expand to the text in <plugin root>/skills/<wf>/presets.json.
 *
 *   expand-presets.py --plugin-root R < args   the preset's lens with `extra` after a blank line, other
 *                                               lens keys overriding the preset's, ${CLAUDE_PLUGIN_ROOT}
 *                                               replaced by R; unknown workflow / missing file / missing
 *                                               key exits 2 naming the path; "plugin:wf" exits 2
 *   plan-lint.ts <plan.md>                      lints the EXPANDED args, so a preset lens is a lens
 *   WORK_DISPATCH_DRYRUN=1 work-dispatch.sh     args.preview.json holds the expanded text
 *
 * Expected values are built from skills/dev/presets.json by plain string operations, never by the
 * expander. Hermetic like work-dispatch-lens.test.ts: ROUTING_TABLE is the fixture table, the
 * Decisions API is a dead port, FARM_OUTCOMES is a temp file.
 *
 * Run: bun test skills/work/scripts/presets.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HERMETIC_ENV } from '../../../tests/helpers/hermetic-env'

setDefaultTimeout(60_000)

const ROOT = resolve(import.meta.dir, '../../..')
const EXPAND = join(import.meta.dir, 'expand-presets.py')
const PLAN_LINT = join(import.meta.dir, 'plan-lint.ts')
const DISPATCH = join(import.meta.dir, 'work-dispatch.sh')
const DEV_PRESETS = join(ROOT, 'skills/dev/presets.json')
const FIXTURE_TABLE = join(ROOT, 'tests/fixtures/routing/provider-chain.json')
const DEAD = 'http://127.0.0.1:1/'
const VAR = '${CLAUDE_PLUGIN_ROOT}'

const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))
function tmp(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(d)
  return d
}

/** dev's preset, with the plugin root substituted by hand. Fails the test if the file is absent. */
function devPreset(): { lens: any; authorityExtra: string } {
  expect({ exists: existsSync(DEV_PRESETS), path: DEV_PRESETS }).toEqual({ exists: true, path: DEV_PRESETS })
  const p = JSON.parse(readFileSync(DEV_PRESETS, 'utf8'))
  expect(typeof p.lens?.prompt).toBe('string')
  expect(p.lens.prompt.length).toBeGreaterThan(100)
  expect(typeof p.authorityExtra).toBe('string')
  const sub = (s: string) => s.split(VAR).join(ROOT)
  return {
    lens: {
      ...p.lens,
      prompt: sub(p.lens.prompt),
      refs: (p.lens.refs ?? []).map(sub),
    },
    authorityExtra: sub(p.authorityExtra),
  }
}

function expand(args: object, pluginRoot = ROOT) {
  const r = spawnSync('python3', [EXPAND, '--plugin-root', pluginRoot], {
    input: JSON.stringify(args), encoding: 'utf8', timeout: 30_000,
  })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function expanded(args: object) {
  const r = expand(args)
  expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, stderr: '' })
  return JSON.parse(r.stdout)
}

const TASKS = [{
  id: 'T1', name: 'one', work: 'do the thing', writablePaths: ['src/'], refs: [],
  redCommand: 'bash scripts/check.sh', acceptance: '`bash scripts/check.sh` exits 0',
}]

describe('expand-presets.py', () => {
  test('lens preset with extra and authorityExtra preset expand to the dev preset text', () => {
    const preset = devPreset()
    const out = expanded({
      goal: 'g', tasks: TASKS,
      lens: { preset: 'dev', extra: 'ALSO X' },
      authorityExtra: { preset: 'dev' },
    })
    expect(out.lens.prompt).toBe(preset.lens.prompt + '\n\nALSO X')
    expect(out.lens.prompt.startsWith(preset.lens.prompt)).toBe(true)
    expect(out.lens.refs).toEqual(preset.lens.refs)
    expect(out.lens.refs.length).toBeGreaterThan(0)
    for (const ref of out.lens.refs) {
      expect(ref.includes(VAR)).toBe(false)
      expect(ref.startsWith(ROOT + '/')).toBe(true)
    }
    expect(out.lens.prompt.includes(VAR)).toBe(false)
    expect(out.lens.agentType).toBe(preset.lens.agentType)
    expect('preset' in out.lens).toBe(false)
    expect('extra' in out.lens).toBe(false)
    expect(out.authorityExtra).toBe(preset.authorityExtra)
    expect(out.goal).toBe('g')
    expect(out.tasks).toEqual(TASKS)
  })

  test('another lens key overrides the preset, the rest of the preset stays', () => {
    const preset = devPreset()
    const out = expanded({ goal: 'g', tasks: TASKS, lens: { preset: 'dev', agentType: 'general-purpose' } })
    expect(out.lens.agentType).toBe('general-purpose')
    expect(out.lens.prompt).toBe(preset.lens.prompt)
    expect(out.lens.refs).toEqual(preset.lens.refs)
  })

  test('authorityExtra extra is appended after a blank line', () => {
    const preset = devPreset()
    const out = expanded({ goal: 'g', tasks: TASKS, authorityExtra: { preset: 'dev', extra: 'PLAN RULE' } })
    expect(out.authorityExtra).toBe(preset.authorityExtra + '\n\nPLAN RULE')
  })

  test('args without presets pass through unchanged', () => {
    const args = { goal: 'g', tasks: TASKS, lens: { agentType: 'Explore', refs: [], prompt: 'raise MAJOR when wrong' },
      authorityExtra: 'plain text' }
    expect(expanded(args)).toEqual(args)
  })

  test('an unknown preset exits 2 naming the presets path', () => {
    const r = expand({ goal: 'g', tasks: TASKS, lens: { preset: 'nope' } })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(join('skills', 'nope', 'presets.json'))
  })

  test('a plugin-qualified preset exits 2: other plugins are not supported yet', () => {
    const r = expand({ goal: 'g', tasks: TASKS, lens: { preset: 'teaching:notes' } })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/not supported/i)
  })

  test('a presets file without the requested key exits 2 naming the path', () => {
    const root = tmp('presets-root-')
    mkdirSync(join(root, 'skills', 'wfx'), { recursive: true })
    writeFileSync(join(root, 'skills', 'wfx', 'presets.json'), JSON.stringify({ lens: { prompt: 'p', refs: [] } }))
    const r = expand({ goal: 'g', tasks: TASKS, authorityExtra: { preset: 'wfx' } }, root)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(join(root, 'skills', 'wfx', 'presets.json'))
  })
})

// ---------------------------------------------------------------- plan-lint and work-dispatch

function redScript(dir: string) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  const p = join(dir, 'scripts', 'check.sh')
  writeFileSync(p, '#!/usr/bin/env bash\necho "1 failed, 0 passed"\nexit 1\n')
  chmodSync(p, 0o755)
}

function presetPlan(dir: string, runId: string) {
  const args = {
    projectDir: dir,
    goal: 'make the thing correct',
    tasks: TASKS,
    mechanicalChecks: [{ name: 'tests', cmd: 'bun test' }],
    lens: { preset: 'dev', extra: 'ALSO X' },
    authorityExtra: { preset: 'dev' },
  }
  const plan = join(dir, 'plan.md')
  writeFileSync(plan, '# Plan\n\n## Run sizing\n\nnothing parked\n\n' +
    `<!-- work:dispatch\n${JSON.stringify({ runId, args }, null, 2)}\n-->\n`)
  return plan
}

function env(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const { WORK_HOLD_DECISIONS_MODEL: _m, ROUTING_TABLE: _t, FARM_OUTCOMES: _o, ...base } = HERMETIC_ENV
  return {
    ...base,
    TMPDIR: dir,
    ROUTING_TABLE: FIXTURE_TABLE,
    WORK_HOLD_DECISIONS_URL: DEAD,
    WORK_HOLD_JUDGE_TOKEN: 'test-token',
    FARM_OUTCOMES: join(dir, 'farm-outcomes.jsonl'),
    WORK_FARM: '/bin/false',
    ...extra,
  }
}

describe('plan-lint and work-dispatch see the expanded args', () => {
  test('plan-lint reports no lens finding for a plan whose lens is a preset', () => {
    const dir = tmp('presets-lint-')
    const plan = presetPlan(dir, 'preset-lint')
    const r = spawnSync('bun', [PLAN_LINT, plan, '--json'], { cwd: dir, env: env(dir), encoding: 'utf8', timeout: 60_000 })
    const report = JSON.parse(r.stdout)
    const lensFindings = (report.findings ?? []).filter((f: any) =>
      /lens/i.test(`${f.rule} ${f.where} ${f.message}`))
    expect(lensFindings).toEqual([])
  })

  test('a work-dispatch dry run writes args.preview.json with the expanded lens and authorityExtra', () => {
    const preset = devPreset()
    const dir = tmp('presets-dispatch-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    redScript(dir)
    const plan = presetPlan(dir, 'preset-run')
    const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', timeout: 120_000 })
    g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture')
    const r = spawnSync('bash', [DISPATCH, plan], {
      cwd: dir, env: env(dir, { WORK_DISPATCH_DRYRUN: '1' }), encoding: 'utf8', timeout: 55_000,
    })
    const preview = join(dir, '.work', 'preset-run', 'args.preview.json')
    expect({ code: r.status, preview: existsSync(preview), stderr: r.status === 0 ? '' : r.stderr })
      .toEqual({ code: 0, preview: true, stderr: '' })
    const a = JSON.parse(readFileSync(preview, 'utf8'))
    expect(a.lens.prompt).toBe(preset.lens.prompt + '\n\nALSO X')
    expect(a.lens.refs).toEqual(preset.lens.refs)
    expect(a.authorityExtra).toBe(preset.authorityExtra)
  }, 180_000)
})
