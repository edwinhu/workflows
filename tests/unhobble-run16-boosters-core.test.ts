/**
 * Red suite for unhobble run 16, task T3 (the plan's Stage 0, item 3): outside the data group, the
 * body text of skills, references, rules and agents carries no all-caps ALWAYS, NEVER, MUST, CRITICAL
 * or IMPORTANT.
 *
 * The helper (tests/helpers/boosters.ts) owns the scope and the exemptions: frontmatter, fenced code,
 * inline code spans, headings that contain "Iron Law", and the CRITICAL severity word in skills/work/,
 * skills/workflow-creator/SKILL.md and skills/writing/references/writing-checks.md. The guards that
 * pass at baseline hold the exemptions in place: every in-file anchor resolves, every frontmatter
 * description (skills and user-agents) is byte-equal to HEAD's except the four T1 shortens, and every
 * fenced block of skills/workflow-creator/SKILL.md, the lens prompts among them, is byte-identical to
 * HEAD's. A file absent at HEAD is skipped.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run16-boosters-core.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ROOT,
  SHORTENED_SKILLS,
  boosterHits,
  brokenAnchors,
  fencedBlocks,
  formatAnchors,
  formatHits,
  headFiles,
  inDataGroup,
  ownSkills,
  rawDescription,
  scopeFiles,
  submodulePaths,
} from './helpers/boosters'

const coreFiles = scopeFiles().filter(f => !inDataGroup(f))
const cap = <T>(xs: T[], n = 40) => [...xs.slice(0, n), ...(xs.length > n ? [`... and ${xs.length - n} more`] : [])]

describe('run 16 core: body text without all-caps boosters', () => {
  test('the core scope is not empty (the scan has something to read)', () => {
    expect(coreFiles.length, 'no in-scope file outside the data group').toBeGreaterThan(100)
  })

  test('the scope holds no path inside a .gitmodules submodule and still more than 100 files', () => {
    const subs = submodulePaths()
    expect(subs.length, '.gitmodules lists no submodule path').toBeGreaterThan(0)
    const scope = scopeFiles()
    expect(scope.filter(f => subs.some(p => f === p || f.startsWith(`${p}/`)))).toEqual([])
    expect(scope.length).toBeGreaterThan(100)
  })

  test('no all-caps ALWAYS, NEVER, MUST, CRITICAL or IMPORTANT outside the exemptions', () => {
    const hits = boosterHits(coreFiles)
    expect(hits.length, formatHits(hits)).toBe(0)
  })

  // Ruled after round 1: this one all-caps sentence becomes sentence case, the single edit beyond
  // the five words. tests/gemini_batch_modernization_test.py pins the same string on the pytest leg.
  test('the gemini-vertex Iron Law sentence is in sentence case, bold kept', () => {
    const text = readFileSync(join(ROOT, 'skills/gemini-vertex/SKILL.md'), 'utf8')
    expect(text).toContain('**Never use AI Studio / the Gemini Developer API for production runs.**')
    expect(text).not.toContain('NEVER USE AI STUDIO')
  })

  test('every in-file anchor link resolves to a heading of its file', () => {
    const broken = coreFiles.flatMap(f => brokenAnchors(f))
    expect(broken.length, formatAnchors(broken)).toBe(0)
  })
})

describe('run 16 core: what the booster pass leaves untouched', () => {
  test('every frontmatter description (skills and user-agents) is byte-equal to HEAD, except the four T1 shortens', () => {
    const skip = new Set<string>(SHORTENED_SKILLS.map(s => `skills/${s}/SKILL.md`))
    const files = [
      ...ownSkills().map(s => `skills/${s}/SKILL.md`),
      ...readdirSync(join(ROOT, 'user-agents')).filter(f => f.endsWith('.md')).map(f => `user-agents/${f}`),
    ].filter(f => !skip.has(f))
    const head = headFiles(files)
    const compared: string[] = []
    const changed: string[] = []
    for (const f of files) {
      const old = head.get(f)
      if (old == null) continue
      compared.push(f)
      const now = rawDescription(readFileSync(join(ROOT, f), 'utf8'))
      if (now !== rawDescription(old)) changed.push(f)
    }
    expect(compared.length, 'no description was compared with HEAD').toBeGreaterThan(50)
    expect(changed, `description differs from HEAD in ${changed.length} file(s):\n${cap(changed).join('\n')}`).toEqual([])
  })

  test('every fenced block of skills/workflow-creator/SKILL.md, the lens prompts among them, is byte-identical to HEAD', () => {
    const rel = 'skills/workflow-creator/SKILL.md'
    const old = headFiles([rel]).get(rel)
    if (old == null) return
    expect(existsSync(join(ROOT, rel)), `${rel} missing`).toBe(true)
    const before = fencedBlocks(old)
    const after = fencedBlocks(readFileSync(join(ROOT, rel), 'utf8'))
    expect(before.some(b => /lens/i.test(b)), `${rel} at HEAD has no fenced block naming a lens`).toBe(true)
    expect(after.length, `${rel}: ${after.length} fenced blocks now, ${before.length} at HEAD`).toBe(before.length)
    const diff = before.flatMap((b, i) => (b === after[i] ? [] : [`block ${i + 1}: ${b.split('\n')[0]}`]))
    expect(diff, `${rel}: fenced block(s) differ from HEAD:\n${diff.join('\n')}`).toEqual([])
  })
})
