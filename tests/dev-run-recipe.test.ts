/**
 * dev uses a target repo's recorded run recipe (`/run-skill-generator`'s `.claude/skills/run-<name>/`)
 * when one exists, and changes nothing when none does.
 *
 * The detection rule is the glob list skills/dev/SKILL.md's Phase 1 states in backticks. This test
 * takes those globs out of the file and runs them over fixture repos, so the rule as written is what
 * is checked: a pattern that over- or under-matches fails here, not in a live run.
 *
 * Run: bash scripts/test.sh ./tests/dev-run-recipe.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
const ROOT = dirname(import.meta.dir)
const md = readFileSync(join(ROOT, 'skills', 'dev', 'SKILL.md'), 'utf8')

/** A `## Phase N` section, emphasis stripped and whitespace collapsed. */
function phase(n: number): string {
  const lines = md.split('\n')
  const at = lines.findIndex(l => new RegExp(`^## Phase ${n}\\b`).test(l))
  expect(at, `no "## Phase ${n}" heading`).toBeGreaterThanOrEqual(0)
  let end = lines.length
  for (let i = at + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break }
  return lines.slice(at, end).join('\n')
}
const flat = (s: string) => s.replace(/\*/g, '').replace(/\s+/g, ' ').trim()

/** The detection globs: every backticked `.claude/skills/...` path in Phase 1. */
const globs = [...phase(1).matchAll(/`(\.claude\/skills\/[^`\s]+)`/g)].map(m => m[1])

function repo(files: string[]): string {
  const d = mkTmp('dev-run-recipe-')
  for (const f of files) {
    mkdirSync(dirname(join(d, f)), { recursive: true })
    writeFileSync(join(d, f), '---\nname: x\n---\n')
  }
  return d
}

function detect(dir: string): string[] {
  const hits = new Set<string>()
  for (const g of globs) for (const p of new Bun.Glob(g).scanSync({ cwd: dir, dot: true })) hits.add(p)
  return [...hits].sort()
}

describe('Phase 1 detection globs, run over fixture repos', () => {
  test('Phase 1 states the run-recipe and verify-recipe globs', () => {
    expect(globs).toContain('.claude/skills/run-*/SKILL.md')
    expect(globs).toContain('.claude/skills/verify/SKILL.md')
  })

  test('finds every run recipe and a recorded verify recipe at the repo root', () => {
    const d = repo([
      '.claude/skills/run-web/SKILL.md',
      '.claude/skills/run-api/SKILL.md',
      '.claude/skills/verify/SKILL.md',
    ])
    expect(detect(d)).toEqual([
      '.claude/skills/run-api/SKILL.md',
      '.claude/skills/run-web/SKILL.md',
      '.claude/skills/verify/SKILL.md',
    ])
  })

  test('a repo with no recipe detects nothing', () => {
    expect(detect(repo(['README.md', '.claude/skills/deploy/SKILL.md']))).toEqual([])
  })

  test('near misses are not recipes: a name without the run- prefix, a non-SKILL file, a nested repo', () => {
    const d = repo([
      '.claude/skills/runner/SKILL.md',
      '.claude/skills/run-web/notes.md',
      '.claude/skills/verify-ui/SKILL.md',
      'packages/app/.claude/skills/run-app/SKILL.md',
    ])
    expect(detect(d)).toEqual([])
  })
})

describe('what a detected recipe changes', () => {
  test('Phase 1 says a repo without a recipe runs unchanged and names /run-skill-generator as optional', () => {
    const p1 = flat(phase(1))
    expect(p1).toMatch(/\/run-skill-generator/)
    expect(p1).toMatch(/no (?:recipe|match)[^.]*(?:unchanged|nothing changes|changes nothing)/i)
  })

  test('Phase 2 keeps one invocation: the redCommand is a script that launches the app by the recipe', () => {
    const p2 = flat(phase(2))
    expect(p2).toMatch(/recipe/i)
    expect(p2).toMatch(/redCommand[^.]*script[^.]*recipe|recipe[^.]*script[^.]*redCommand/i)
    expect(p2).toMatch(/one invocation/i)
  })

  test('Phase 2 points the task refs at the recipe', () => {
    expect(flat(phase(2))).toMatch(/refs[^.]*recipe|recipe[^.]*refs/i)
  })

  test('the workflow never invokes /verify', () => {
    const all = flat(md)
    expect(all).toMatch(/never invoke[^.]*\/verify|\/verify[^.]*(?:never|not) invoked/i)
  })
})
