/**
 * Red suite for unhobble run 16, task T1 (the plan's Stage 0, item 4): every skill description is at
 * most 1,024 characters, and the four that were longer (docx-repair, pincite, docx-typst,
 * writing-general) are cut without losing their opening, their routing targets or most triggers.
 *
 * Lengths are of the parsed YAML value, in code points. "HEAD" is `git cat-file` at HEAD; a file absent
 * there is skipped. For each of the four, against its HEAD description: the first eight words stay;
 * every skill name it mentions (any directory name under skills/, matched as a whole token so
 * `docx` is not found inside `docx-repair`) is still mentioned; at least two thirds of its quoted
 * phrases ('...' or "...", opened after a space or bracket) survive verbatim. Every other skill's
 * description is byte-equal to HEAD's. The one frontmatter that was already invalid YAML at baseline,
 * in a file no run 16 task may edit (KNOWN_UNPARSABLE_FRONTMATTER in the helper), is exempt from the
 * parse check by name; its raw description is still held to the length cap.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run16-descriptions.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  KNOWN_UNPARSABLE_FRONTMATTER,
  ROOT,
  SHORTENED_SKILLS,
  charLen,
  descriptionValue,
  firstWords,
  headFiles,
  mentionedSkills,
  ownSkills,
  parsedDescription,
  quotedPhrases,
  rawDescription,
} from './helpers/boosters'

const MAX = 1024
const rel = (s: string) => `skills/${s}/SKILL.md`
const skills = ownSkills()
const now = (s: string) => readFileSync(join(ROOT, rel(s)), 'utf8')
const head = headFiles([...skills.map(rel)])

function parsedOrError(s: string): { value?: unknown; error?: string } {
  try {
    return { value: descriptionValue(rel(s), now(s)) }
  } catch (e) {
    return { error: String((e as Error).message ?? e) }
  }
}

describe('run 16: every skill description parses and fits in 1,024 characters', () => {
  test('every skills/*/SKILL.md frontmatter description parses as YAML to a non-empty string', () => {
    const bad: string[] = []
    for (const s of skills) {
      if (KNOWN_UNPARSABLE_FRONTMATTER.includes(rel(s))) continue
      const { value, error } = parsedOrError(s)
      if (error) bad.push(`${rel(s)}: YAML error: ${error}`)
      else if (typeof value !== 'string' || value.trim() === '') bad.push(`${rel(s)}: description is ${JSON.stringify(value)}`)
    }
    expect(skills.length, 'no skills/*/SKILL.md found').toBeGreaterThan(50)
    expect(bad, bad.join('\n')).toEqual([])
  })

  test(`every skill description is at most ${MAX} characters`, () => {
    const over: string[] = []
    for (const s of skills) {
      const { value } = parsedOrError(s)
      if (typeof value === 'string' && charLen(value) > MAX) over.push(`${rel(s)}: ${charLen(value)} characters`)
    }
    expect(over, `${over.length} description(s) over ${MAX} characters:\n${over.join('\n')}`).toEqual([])
  })
})

describe('run 16: the four shortened descriptions keep what routes them', () => {
  for (const s of SHORTENED_SKILLS) {
    const old = head.get(rel(s))
    const oldDesc = old == null ? null : (parsedDescription(old) as string)
    const newDesc = () => parsedDescription(now(s)) as string

    test.skipIf(oldDesc == null)(`${s}: keeps the first eight words of its HEAD description`, () => {
      expect(firstWords(newDesc(), 8), `${rel(s)}: opening changed`).toBe(firstWords(oldDesc!, 8))
    })

    test.skipIf(oldDesc == null)(`${s}: still names every skill its HEAD description names`, () => {
      const kept = new Set(mentionedSkills(newDesc()))
      const lost = mentionedSkills(oldDesc!).filter(n => !kept.has(n))
      expect(lost, `${rel(s)}: no longer names ${lost.join(', ')}`).toEqual([])
    })

    test.skipIf(oldDesc == null)(`${s}: keeps at least two thirds of its HEAD quoted phrases verbatim`, () => {
      const phrases = [...new Set(quotedPhrases(oldDesc!))]
      expect(phrases.length, `${rel(s)}: HEAD description has no quoted phrase`).toBeGreaterThan(0)
      const kept = new Set(quotedPhrases(newDesc()))
      const lost = phrases.filter(p => !kept.has(p))
      const need = Math.ceil((phrases.length * 2) / 3)
      expect(
        phrases.length - lost.length,
        `${rel(s)}: kept ${phrases.length - lost.length} of ${phrases.length} quoted phrases, need ${need}; dropped:\n` +
          lost.map(p => `  '${p}'`).join('\n'),
      ).toBeGreaterThanOrEqual(need)
    })
  }
})

describe('run 16: no other skill description changes', () => {
  test('every skill description outside the four is byte-equal to HEAD', () => {
    const four = new Set<string>(SHORTENED_SKILLS)
    const changed: string[] = []
    let compared = 0
    for (const s of skills) {
      if (four.has(s)) continue
      const old = head.get(rel(s))
      if (old == null) continue
      compared++
      if (rawDescription(now(s)) !== rawDescription(old)) changed.push(rel(s))
    }
    expect(compared, 'no description was compared with HEAD').toBeGreaterThan(50)
    expect(changed, `description differs from HEAD in ${changed.length} file(s):\n${changed.join('\n')}`).toEqual([])
  })
})
