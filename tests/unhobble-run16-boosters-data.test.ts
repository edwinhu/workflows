/**
 * Red suite for unhobble run 16, task T2 (the plan's Stage 0, item 2): the data skills' body text
 * carries no all-caps ALWAYS, NEVER, MUST, CRITICAL or IMPORTANT.
 *
 * The data group is T2's writablePaths (DATA_GROUP_PATHS in tests/helpers/boosters.ts). The helper
 * owns the scope and the exemptions: frontmatter, fenced code, inline code spans, headings that
 * contain "Iron Law", and the CRITICAL severity word in the files it names. A heading renamed to drop
 * a label must take its in-file links with it, so every `](#slug)` in the group must still resolve.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run16-boosters-data.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { boosterHits, brokenAnchors, formatAnchors, formatHits, inDataGroup, scopeFiles } from './helpers/boosters'

const dataFiles = scopeFiles().filter(inDataGroup)

describe('run 16 data group: body text without all-caps boosters', () => {
  test('the data group is not empty (the scan has something to read)', () => {
    expect(dataFiles.length, 'no in-scope file falls under T2 writablePaths').toBeGreaterThan(10)
  })

  test('no all-caps ALWAYS, NEVER, MUST, CRITICAL or IMPORTANT outside the exemptions', () => {
    const hits = boosterHits(dataFiles)
    expect(hits.length, formatHits(hits)).toBe(0)
  })

  test('every in-file anchor link resolves to a heading of its file', () => {
    const broken = dataFiles.flatMap(f => brokenAnchors(f))
    expect(broken.length, formatAnchors(broken)).toBe(0)
  })
})
