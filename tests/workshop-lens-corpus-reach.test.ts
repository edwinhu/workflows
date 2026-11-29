// The workshop lens (workshop-reviewer) must reach the deck-rules BODIES through refs, so item 6 does not
// grade a corpus the lens only claims to hold. Refs name every rule `typst-rules slides,notes,workshop` lists.
// The lens prompt and authorityExtra live in skills/workshop/presets.json, so every contract reads the Phase 4
// fence as dispatch delivers it: plugin root and typstRules substituted, presets expanded by expand-presets.py.
import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const VAR = '${CLAUDE_PLUGIN_ROOT}'
const skill = readFileSync(join(ROOT, 'skills', 'workshop', 'SKILL.md'), 'utf8')
const reviewer = readFileSync(join(ROOT, 'user-agents', 'workshop-reviewer.md'), 'utf8')

function typstRoot(): string {
  try {
    const r = execFileSync('typst-plugin-root', [], { encoding: 'utf8', timeout: 3_000 }).trim()
    if (r) return r
  } catch { /* fall through */ }
  return join(process.env.HOME!, '.claude/skills/typst')
}

const TYPST = typstRoot()
/** What the fence's `typstRules` constant holds: the `typstRules root:` line the skill prints at load. */
const TYPST_RULES = join(TYPST, 'rules')

/** The fence's `lens` or `authorityExtra` as the agents receive it. */
function dispatched(field: 'lens' | 'authorityExtra'): any {
  const found = [...skill.matchAll(new RegExp(`^  ${field}: (\\{[\\s\\S]*?\\}),$`, 'gm'))]
  expect(found).toHaveLength(1)
  const literal = new Function('typstRules', `return (${found[0][1]})`)(TYPST_RULES)
  const spec = JSON.parse(JSON.stringify(literal).split(VAR).join(ROOT))
  const r = spawnSync('python3', [join(ROOT, 'skills/work/scripts/expand-presets.py'), '--plugin-root', ROOT],
    { input: JSON.stringify({ [field]: spec }), encoding: 'utf8', timeout: 30_000 })
  expect({ code: r.status, stderr: r.status === 0 ? '' : r.stderr }).toEqual({ code: 0, stderr: '' })
  return JSON.parse(r.stdout)[field]
}

const expanded = dispatched('lens')
const lens: string = [expanded.agentType, ...expanded.refs, expanded.prompt].join('\n')
const authority: string = dispatched('authorityExtra')
const refs: string[] = expanded.refs.filter((r: string) => r.startsWith(`${TYPST_RULES}/`)).map((r: string) => basename(r))

test('the lens refs carry every rule body the deck-rules index lists', () => {
  const index = execFileSync('typst-rules', ['slides,notes,workshop'], { encoding: 'utf8', timeout: 3_000 })
  const names = [...index.matchAll(/`([^`]+\.md)`/g)].map((m) => basename(m[1]))
  expect(names.length).toBeGreaterThan(0)
  for (const n of names) expect(refs).toContain(n)
})

test('every lens ref resolves to a corpus file', () => {
  for (const f of refs) expect(existsSync(join(TYPST, 'rules', f))).toBe(true)
})

test('item 6 grades against the refs and draws MODULES CONSIDERED from them', () => {
  const item6 = lens.slice(lens.indexOf('(6) DECK CONSTRAINTS'), lens.indexOf('(6) DECK CONSTRAINTS') + 900)
  expect(item6).toMatch(/refs/)
  expect(item6).not.toMatch(/in your context/)
})

test('the reviewer example names only real modules, marked illustrative', () => {
  const line = reviewer.match(/MODULES CONSIDERED: (.*)/)![1]
  const ex = line.split(/\s+\(/)[0].split(/,\s*/).map((s) => s.replace(/\W+$/, '').trim()).filter(Boolean)
  for (const n of ex) expect(existsSync(join(TYPST, 'rules', `${n}.md`))).toBe(true)
  expect(reviewer).toMatch(/illustrative/i)
})

test('no count-equality acceptanceCmd and no stated check count in the authority', () => {
  expect(skill).not.toMatch(/acceptanceCmd:[^\n]*grep -c/)
  for (const text of [skill, lens, authority]) expect(text).not.toMatch(/all \w+ checks/)
})
