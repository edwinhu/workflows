/**
 * Contract for unhobble run 16, task T1: every skill description parses as YAML and is at most
 * 1,024 characters (in code points). KNOWN_UNPARSABLE_FRONTMATTER is exempt from the parse check
 * by name; its raw description is still held to the length cap.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run16-descriptions.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  KNOWN_UNPARSABLE_FRONTMATTER,
  ROOT,
  charLen,
  descriptionValue,
  ownSkills,
} from './helpers/boosters'

const MAX = 1024
const rel = (s: string) => `skills/${s}/SKILL.md`
const skills = ownSkills()
const now = (s: string) => readFileSync(join(ROOT, rel(s)), 'utf8')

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
