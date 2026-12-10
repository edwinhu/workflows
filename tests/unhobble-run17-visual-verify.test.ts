/**
 * Red suite for unhobble run 17, task T2 (the plan's Stage 0, item 2): skills/visual-verify ends its
 * loop on the enumerable defect list, the 0-10 vision score is advisory, and a BLOCKING flag from any
 * one model is still a defect; the one half-converted lseg-data heading is in sentence case.
 *
 * Pass at baseline and must keep passing: the any-model BLOCKING rule, the five-iteration cap, the three
 * prongs, every fenced block that held no "9.5" at HEAD (the loop diagram and any block naming the
 * threshold may change), goal-templates.md byte-identical to HEAD, and every line of the lseg-data file
 * but its one heading equal to HEAD's.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run17-visual-verify.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, fencedBlocks, headFiles } from './helpers/boosters'

const SKILL = 'skills/visual-verify/SKILL.md'
const RATIONALIZATION = 'skills/visual-verify/references/rationalization-prevention.md'
const TEMPLATES = 'skills/visual-verify/references/goal-templates.md'
const LSEG = 'skills/lseg-data/references/workspace-web-cdp.md'
const OLD_HEADING = '## Never OPEN A SECOND WORKSPACE TAB'
const NEW_HEADING = '## Never open a second Workspace tab'

const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const head = headFiles([SKILL, RATIONALIZATION, TEMPLATES, LSEG])
const atHead = (rel: string): string => {
  const s = head.get(rel)
  if (s == null) throw new Error(`${rel} absent at HEAD`)
  return s
}

/** Sentences: paragraphs split on blank lines and list, table, heading or quote lines, then on . ! ? */
function sentences(src: string): string[] {
  return src
    .split(/\n\s*\n|\n(?=\s*(?:[-*+|#>]|\d+\.))/)
    .flatMap(p => p.replace(/\s*\n\s*/g, ' ').split(/(?<=[.!?])\s+/))
    .map(s => s.trim())
    .filter(Boolean)
}

describe('run 17 visual-verify: the defect list ends the loop, the score is advisory', () => {
  test(`${SKILL} names no score threshold (no comparison against 9.5)`, () => {
    const hits = read(SKILL).split('\n').flatMap((l, i) => (/[<>≥≤]=?\s*9\.5/.test(l) ? [`${i + 1}: ${l.trim()}`] : []))
    expect(hits, `threshold comparison(s) remain:\n${hits.join('\n')}`).toEqual([])
  })

  test(`${SKILL} no longer calls 9.5 a "default threshold"`, () => {
    expect(read(SKILL)).not.toContain('default threshold')
  })

  test(`${SKILL} drops "All models must agree" and the "A 9.5 from" score example`, () => {
    const text = read(SKILL)
    expect(text).not.toContain('All models must agree')
    expect(text).not.toContain('A 9.5 from')
  })

  test(`${SKILL} says the score is advisory`, () => {
    const hits = sentences(read(SKILL)).filter(s => /advisory/i.test(s) && /score/i.test(s))
    expect(hits.length, 'no sentence mentions the score and says "advisory"').toBeGreaterThan(0)
  })

  test(`${RATIONALIZATION}: the score is advisory, not "necessary but not sufficient"`, () => {
    const text = read(RATIONALIZATION)
    expect(text).not.toContain('necessary but not sufficient')
    expect(text).toMatch(/advisory/i)
  })
})

describe('run 17 visual-verify: what stays', () => {
  test(`${SKILL} keeps the rule that a BLOCKING flag from any one model is a defect`, () => {
    const hits = sentences(read(SKILL)).filter(s => /any model/i.test(s) && s.includes('BLOCKING'))
    expect(hits.length, 'no sentence names "any model" and BLOCKING').toBeGreaterThan(0)
  })

  test(`${SKILL} keeps the five-iteration cap and the three prongs`, () => {
    const text = read(SKILL)
    expect(text).toContain('5 iterations max')
    for (const n of [1, 2, 3]) expect(text).toMatch(new RegExp(`\\bProng ${n}\\b`))
  })

  test(`${SKILL}: every fenced block that held no "9.5" at HEAD is byte-identical to HEAD's`, () => {
    const before = fencedBlocks(atHead(SKILL))
    const after = fencedBlocks(read(SKILL))
    // Anti-vacuity that holds before and after this run is committed; a 9.5 block at HEAD does not.
    expect(before.length, `${before.length} fenced blocks read at HEAD, expected at least 7`).toBeGreaterThanOrEqual(7)
    expect(
      after.some(b => b.includes('DECIDE') && b.includes('back to step 1')),
      'no fenced block holds the loop diagram (DECIDE ... back to step 1)',
    ).toBe(true)
    expect(after.length, `${after.length} fenced blocks now, ${before.length} at HEAD`).toBe(before.length)
    const diff = before.flatMap((b, i) =>
      b.includes('9.5') || b === after[i] ? [] : [`block ${i + 1}: ${b.split('\n').slice(0, 2).join(' / ')}`],
    )
    expect(diff, `fenced block(s) differ from HEAD:\n${diff.join('\n')}`).toEqual([])
  })

  test(`${TEMPLATES} is byte-identical to HEAD`, () => {
    expect(read(TEMPLATES) === atHead(TEMPLATES), `${TEMPLATES} differs from HEAD`).toBe(true)
  })
})

describe('run 17: the lseg-data heading in sentence case', () => {
  test(`${LSEG} has the heading "${NEW_HEADING}" and not the half-capitalised one`, () => {
    const lines = read(LSEG).split('\n').map(l => l.trimEnd())
    expect(lines).toContain(NEW_HEADING)
    expect(read(LSEG)).not.toContain('Never OPEN A SECOND WORKSPACE TAB')
  })

  test(`${LSEG}: every line but that heading matches HEAD`, () => {
    const before = atHead(LSEG).split('\n')
    const after = read(LSEG).split('\n')
    expect(after.length, `${after.length} lines now, ${before.length} at HEAD`).toBe(before.length)
    const diff = before.flatMap((b, i) =>
      b === after[i] || (b === OLD_HEADING && after[i] === NEW_HEADING) ? [] : [`line ${i + 1}: ${JSON.stringify(after[i])}`],
    )
    expect(diff, `line(s) differ from HEAD:\n${diff.join('\n')}`).toEqual([])
  })
})
