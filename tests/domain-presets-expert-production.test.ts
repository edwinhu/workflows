/**
 * expert-production's Phase 4 lens and authority text live in skills/expert-production/presets.json, expanded at dispatch by
 * skills/work/scripts/expand-presets.py, as dev's have since 6.68.0. The move is text-preserving:
 * tests/fixtures/domain-presets/expert-production.json records the lens `agentType`, `prompt` and the joined
 * `authorityExtra` exactly as the SKILL.md fence evaluated before the move, and `fenceKeeps` names the
 * lens keys that stay in the fence (always `refs`, which wc-probe P7 resolves from the fence).
 *
 *   (a) presets.json expands to the fixture values, and so does the fence's own lens/authorityExtra
 *   (b) the Phase 4 fence names `preset: "expert-production"` for both the lens and authorityExtra
 *   (c) the fence no longer carries the prompt or the authority text
 *
 * Run: bun test ./tests/domain-presets-expert-production.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const WF = 'expert-production'
const ROOT = resolve(import.meta.dir, '..')
const EXPAND = join(ROOT, 'skills/work/scripts/expand-presets.py')
const PRESETS = join(ROOT, `skills/${WF}/presets.json`)
const SKILL = join(ROOT, `skills/${WF}/SKILL.md`)
const VAR = '${CLAUDE_PLUGIN_ROOT}'

type Fixture = { agentType: string; prompt: string; authorityExtra: string; fenceKeeps: string[] }
const fixture: Fixture = JSON.parse(readFileSync(join(import.meta.dir, `fixtures/domain-presets/${WF}.json`), 'utf8'))
const sub = (s: string) => s.split(VAR).join(ROOT)
const presetKeys = (['agentType', 'prompt'] as const).filter(k => !fixture.fenceKeeps.includes(k))

/** The Phase 4 ```js fence that holds the lens. */
function phase4Fence(): string {
  const md = readFileSync(SKILL, 'utf8')
  const start = md.indexOf('\n## Phase 4')
  expect(start).toBeGreaterThan(-1)
  const next = md.indexOf('\n## ', start + 1)
  const section = md.slice(start, next < 0 ? undefined : next)
  const fences = [...section.matchAll(/```js\n([\s\S]*?)\n```/g)].map(m => m[1]).filter(f => /\blens:\s*\{/.test(f))
  expect(fences.length).toBe(1)
  return fences[0]
}

/** The source text of the value after `key:` at the fence's top level (balanced brackets, strings skipped). */
function valueSource(fence: string, key: string): string {
  const m = new RegExp(`\\n  ${key}:\\s*`).exec(fence)
  expect({ key, found: !!m }).toEqual({ key, found: true })
  let i = m!.index + m![0].length
  const from = i
  let depth = 0
  for (; i < fence.length; i++) {
    const c = fence[i]
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < fence.length && fence[i] !== c; i++) if (fence[i] === '\\') i++
    } else if (c === '/' && fence[i + 1] === '/') {
      while (i < fence.length && fence[i] !== '\n') i++
    } else if ('{[('.includes(c)) depth++
    else if ('}])'.includes(c)) depth--
    else if (c === ',' && depth === 0) break
  }
  return fence.slice(from, i)
}

/** The fence's lens and authorityExtra, evaluated with the plugin root left as the literal variable. */
function fenceArgs(): { lens: any; authorityExtra: any } {
  const fence = phase4Fence()
  const ev = (src: string) =>
    new Function('CLAUDE_PLUGIN_ROOT', 'typstRules', `return (${src})`)(VAR, '/typst/rules')
  return { lens: ev(valueSource(fence, 'lens')), authorityExtra: ev(valueSource(fence, 'authorityExtra')) }
}

function expand(args: object) {
  const r = spawnSync('python3', [EXPAND, '--plugin-root', ROOT], {
    input: JSON.stringify(args), encoding: 'utf8', timeout: 30_000,
  })
  expect({ code: r.status, stderr: r.status === 0 ? '' : r.stderr }).toEqual({ code: 0, stderr: '' })
  return JSON.parse(r.stdout)
}

describe(`${WF} lens and authority text come from presets.json`, () => {
  test('presets.json expands to the text the fence carried', () => {
    expect({ exists: existsSync(PRESETS), path: PRESETS }).toEqual({ exists: true, path: PRESETS })
    const out = expand({ lens: { preset: WF }, authorityExtra: { preset: WF } })
    for (const k of presetKeys) expect({ [k]: out.lens[k] }).toEqual({ [k]: sub(fixture[k]) })
    expect(out.authorityExtra).toBe(sub(fixture.authorityExtra))

    // The fence as written (preset plus its kept keys) expands to the same text.
    const viaFence = expand(fenceArgs())
    for (const k of ['agentType', 'prompt'] as const) {
      expect({ [k]: viaFence.lens[k] }).toEqual({ [k]: sub(fixture[k]) })
    }
    expect(viaFence.authorityExtra).toBe(sub(fixture.authorityExtra))
  }, 90_000)

  test(`the Phase 4 fence names preset "${WF}" for the lens and authorityExtra`, () => {
    const fence = phase4Fence()
    const lens = valueSource(fence, 'lens')
    expect(lens).toMatch(new RegExp(`^\\{\\s*preset:\\s*"${WF}"`))
    for (const k of fixture.fenceKeeps) expect(lens).toMatch(new RegExp(`\\b${k}:`))
    expect(valueSource(fence, 'authorityExtra')).toMatch(
      new RegExp(`^\\{\\s*preset:\\s*"${WF}"\\s*(,\\s*extra:[\\s\\S]*)?\\}$`))
  })

  test('the fence no longer carries the prompt or the authority text', () => {
    const fence = phase4Fence()
    const lens = valueSource(fence, 'lens')
    if (!fixture.fenceKeeps.includes('prompt')) expect(lens).not.toMatch(/\bprompt:/)
    const pieces = [fixture.prompt, ...fixture.authorityExtra.split('\n')]
      .map(s => s.slice(0, 60)).filter(s => s.length >= 30)
    expect(pieces.length).toBeGreaterThan(0)
    expect(pieces.filter(p => fence.includes(p))).toEqual([])
  })
})
