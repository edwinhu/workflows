/**
 * Red suite for unhobbling run 14, task T2 (the plan's Stage 0, item 2): the skills that read
 * skills/work/SKILL.md still reach the text T1 moved into skills/work/references/.
 *
 *   - workflow-creator inlines work with a cat bang; a second bang cats references/args.md directly
 *     after it, and args.md is in BOTH lens refs lists, which stay identical.
 *   - expert-production's pointers to the findings-file contents name references/readonly-audit.md,
 *     and that file carries the heading "What the findings file must contain".
 *   - elide-case's pointer to the mechanicalChecks row names references/args.md.
 *   - workflow.js's RETURN CONTRACT comment cites references/args.md for the param table.
 *   - CHANGELOG.md's 6.80.0 section names the three new reference files.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run14-consumers.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ROOT = dirname(import.meta.dir)
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** The blank-line-delimited paragraph holding `needle`, or null. */
function paragraphWith(text: string, needle: string): string | null {
  return text.split(/\n\s*\n/).find(p => p.includes(needle)) ?? null
}

describe('workflow-creator still loads the args schema with work', () => {
  const WC = 'skills/workflow-creator/SKILL.md'
  const WORK_BANG = '!`cat ${CLAUDE_PLUGIN_ROOT}/skills/work/SKILL.md`'
  const ARGS_BANG = '!`cat ${CLAUDE_PLUGIN_ROOT}/skills/work/references/args.md`'
  const ARGS_REF = '${CLAUDE_PLUGIN_ROOT}/skills/work/references/args.md'

  test('a bang line cats references/args.md directly after the one that cats work/SKILL.md', () => {
    const lines = read(WC).split('\n')
    const at = lines.indexOf(WORK_BANG)
    expect(at).toBeGreaterThan(-1)
    let next = at + 1
    while (next < lines.length && lines[next].trim() === '') next++
    expect(lines[next]).toBe(ARGS_BANG)
  })

  test('both lens refs lists name references/args.md and stay identical', () => {
    const lists = [...read(WC).matchAll(/\blens:\s*\{[^{}]*?\brefs:\s*\[([^\]]*)\]/g)]
      .map(m => [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1]))
    expect(lists.length).toBe(2)
    for (const l of lists) expect(l).toContain(ARGS_REF)
    expect(lists[0]).toEqual(lists[1])
  })
})

describe('expert-production points at the file that holds the findings-file contents', () => {
  const EP = 'skills/expert-production/SKILL.md'
  const RO = join(ROOT, 'skills/work/references/readonly-audit.md')

  test('references/readonly-audit.md carries the heading "What the findings file must contain"', () => {
    expect(existsSync(RO)).toBe(true)
    expect(readFileSync(RO, 'utf8')).toMatch(/^#{2,4} What the findings file must contain\b/m)
  })

  test('the paragraph citing *What the findings file must contain* names references/readonly-audit.md', () => {
    const p = paragraphWith(read(EP), 'What the findings file must contain')
    expect(p).not.toBeNull()
    expect(p!).toMatch(/references\/readonly-audit\.md/)
  })

  test('the fence comment that writes findings.md names references/readonly-audit.md', () => {
    const line = read(EP).split('\n').find(l => l.trimStart().startsWith('# write "$V/findings.md"'))
    expect(line).toBeDefined()
    expect(line!).toMatch(/references\/readonly-audit\.md/)
  })
})

describe('elide-case points at the file that holds the mechanicalChecks row', () => {
  test('the paragraph saying overallPass is not the verdict names references/args.md, not work/SKILL.md', () => {
    const p = paragraphWith(read('skills/elide-case/SKILL.md'), 'is not the verdict and must never be read directly')
    expect(p).not.toBeNull()
    expect(p!).toMatch(/work\/references\/args\.md/)
    expect(p!).not.toMatch(/work\/SKILL\.md/)
  })
})

describe('workflow.js cites the param table where it now lives', () => {
  test('the RETURN CONTRACT comment cites references/args.md, not work/SKILL.md', () => {
    const lines = read('skills/work/workflow.js').split('\n')
    const at = lines.findIndex(l => l.includes('RETURN CONTRACT (gate-laws L1'))
    expect(at).toBeGreaterThan(-1)
    const block: string[] = []
    for (let i = at; i < lines.length && lines[i].trimStart().startsWith('//'); i++) block.push(lines[i])
    const comment = block.join('\n')
    expect(comment).toMatch(/work\/references\/args\.md/)
    expect(comment).not.toMatch(/work\/SKILL\.md/)
  })
})

describe('CHANGELOG records the split', () => {
  test('the 6.80.0 section names args.md, engine.md and readonly-audit.md', () => {
    const lines = read('CHANGELOG.md').split('\n')
    const at = lines.indexOf('## [6.80.0] - 2026-12-10')
    expect(at).toBeGreaterThan(-1)
    let end = at + 1
    while (end < lines.length && !/^## \[/.test(lines[end])) end++
    const section = lines.slice(at, end).join('\n')
    for (const f of ['args.md', 'engine.md', 'readonly-audit.md']) expect(section).toContain(f)
  })
})
