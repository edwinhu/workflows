/**
 * Contract for unhobble run 16, task T3: outside the data group, the body text of skills,
 * references, rules and agents carries no all-caps ALWAYS, NEVER, MUST, CRITICAL or IMPORTANT
 * outside the helper's exemptions, and every in-file anchor resolves.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run16-boosters-core.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ROOT,
  boosterHits,
  brokenAnchors,
  formatAnchors,
  formatHits,
  inDataGroup,
  scopeFiles,
  submodulePaths,
} from './helpers/boosters'

const coreFiles = scopeFiles().filter(f => !inDataGroup(f))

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
