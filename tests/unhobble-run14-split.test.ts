/**
 * Red suite for unhobbling run 14, task T1 (the plan's Stage 0, item 1): skills/work/SKILL.md is cut
 * under 500 lines and 50,000 bytes by MOVING text into skills/work/references/, with nothing lost.
 *
 * "Nothing lost" is computed against the committed file (`git show HEAD:skills/work/SKILL.md`, or
 * ecd3474b7 once HEAD carries the split): every red-flag row by first cell stays in SKILL.md; every
 * parameter-table row by first cell, the args-schema fence and both wc-probe markers land in
 * references/args.md; every inline code span and every fenced code line is in SKILL.md or a file under
 * skills/work/references/. The only tolerated difference is the path variable: a moved
 * `${CLAUDE_SKILL_DIR}/x` may read `${CLAUDE_PLUGIN_ROOT}/skills/work/x` and vice versa.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run14-split.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { isolatedEnv } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(120_000)
const mkTmp = useTmp()
const ROOT = dirname(import.meta.dir)
const WORK = join(ROOT, 'skills', 'work')
const SKILL = join(WORK, 'SKILL.md')
const REFS = join(WORK, 'references')
const NEW_REFS = ['args.md', 'engine.md', 'readonly-audit.md']
const PRE_SPLIT = 'ecd3474b7'

// ------------------------------------------------------------------------------------ the baseline

function gitShow(rev: string): string {
  const r = spawnSync('git', ['show', `${rev}:skills/work/SKILL.md`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 })
  if (r.status !== 0) throw new Error(`git show ${rev}:skills/work/SKILL.md failed: ${r.stderr}`)
  return r.stdout
}

/** The pre-split file: HEAD while the split is uncommitted, the named pre-split commit after. */
const OLD = (() => {
  const head = gitShow('HEAD')
  return head.split('\n').length > 500 ? head : gitShow(PRE_SPLIT)
})()
const OLD_LINES = OLD.split('\n')

const readNew = () => readFileSync(SKILL, 'utf8')

/** Path-variable forms that resolve to the same file from SKILL.md and from a reference. */
const normPath = (s: string) => s.replaceAll('${CLAUDE_PLUGIN_ROOT}/skills/work/', '${CLAUDE_SKILL_DIR}/')
const normWs = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The first cell of a markdown table row. */
const firstCell = (row: string) => {
  const end = row.indexOf(' |', 1)
  return (end < 0 ? row.slice(1) : row.slice(1, end)).trim()
}

/** Body rows (header and separator dropped) of the table inside the `## Red flags` section. */
function redFlagFirstCells(text: string): string[] {
  const lines = text.split('\n')
  const at = lines.indexOf('## Red flags')
  if (at < 0) return []
  const rows: string[] = []
  for (let i = at + 1; i < lines.length && !/^## /.test(lines[i]); i++) if (lines[i].startsWith('|')) rows.push(lines[i])
  return rows.slice(2).map(firstCell)
}

/** First cells of the committed parameter table (header `| param | type | effect |`). */
function paramFirstCells(text: string): string[] {
  const lines = text.split('\n')
  const at = lines.findIndex(l => l.startsWith('| param | type | effect |'))
  const out: string[] = []
  if (at < 0) return out
  for (let i = at + 2; i < lines.length && lines[i].startsWith('|'); i++) out.push(firstCell(lines[i]))
  return out
}

/** First cells of every table body row in a file. */
function allFirstCells(text: string): Set<string> {
  return new Set(text.split('\n').filter(l => l.startsWith('|') && !/^\|[-| :]+\|\s*$/.test(l)).map(firstCell))
}

/** Fenced code lines (fence delimiters excluded, indented fences included) and the prose blocks
 *  between them: a table row is its own block, otherwise a block is a blank-line-delimited paragraph. */
function splitFences(text: string): { fenceLines: string[]; blocks: string[] } {
  const fenceLines: string[] = []
  const blocks: string[] = []
  let cur: string[] = []
  let inFence = false
  const flush = () => { if (cur.length) blocks.push(cur.join('\n')); cur = [] }
  for (const l of text.split('\n')) {
    if (/^\s*```/.test(l)) { flush(); inFence = !inFence; continue }
    if (inFence) { if (l.trim()) fenceLines.push(l.trimEnd()); continue }
    if (!l.trim()) { flush(); continue }
    if (l.startsWith('|')) { flush(); blocks.push(l); continue }
    cur.push(l)
  }
  flush()
  return { fenceLines, blocks }
}

/** Inline code spans, delimiters included, paired by backtick-run length as CommonMark does. */
function codeSpans(text: string): string[] {
  const out: string[] = []
  for (const b of splitFences(text).blocks) {
    for (const m of b.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)) out.push(m[0])
  }
  return out
}

function refFiles(): string[] {
  if (!existsSync(REFS)) return []
  return (readdirSync(REFS, { recursive: true }) as string[])
    .map(f => join(REFS, f))
    .filter(p => statSync(p).isFile())
}

const tocLines = () => [
  OLD_LINES.find(l => l.startsWith('**What this skill carries**')),
  OLD_LINES.find(l => l.startsWith('!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc')),
]

// ---------------------------------------------------------------------------------------- the suite

describe('baseline: the committed file the split is measured against', () => {
  test('is the pre-split file: over 500 lines, 48 red-flag rows, 33 parameter rows', () => {
    expect(OLD_LINES.length).toBeGreaterThan(500)
    const rf = redFlagFirstCells(OLD)
    expect(rf.length).toBe(48)
    expect(new Set(rf).size).toBe(48)
    expect(paramFirstCells(OLD).length).toBe(33)
    expect(tocLines().every(Boolean)).toBe(true)
  })
})

describe('size: one Read returns the whole file', () => {
  test('skills/work/SKILL.md is under 500 lines', () => {
    expect(readNew().split('\n').length).toBeLessThan(500)
  })

  test('skills/work/SKILL.md is under 50,000 bytes', () => {
    expect(statSync(SKILL).size).toBeLessThan(50_000)
  })

  test('no line of the new SKILL.md is longer than the longest line of the committed one (no joined lines)', () => {
    const oldMax = Math.max(...OLD_LINES.map(l => Buffer.byteLength(l)))
    const over = readNew().split('\n').map((l, i) => ({ line: i + 1, bytes: Buffer.byteLength(l) })).filter(x => x.bytes > oldMax)
    expect(over).toEqual([])
  })
})

describe('what the main session acts on stays in SKILL.md', () => {
  test('the five Phase headings, ## State and ## Red flags are present', () => {
    const want = [...OLD_LINES.filter(l => /^## Phase \d/.test(l)), '## State', '## Red flags']
    expect(want.length).toBe(7)
    const lines = new Set(readNew().split('\n'))
    expect(want.filter(h => !lines.has(h))).toEqual([])
  })

  test('both TOC lines are byte-identical to the committed ones', () => {
    const lines = new Set(readNew().split('\n'))
    for (const t of tocLines()) expect(lines.has(t!)).toBe(true)
  })

  test('the phrase "Dispatch through farm-out" is present', () => {
    expect(readNew()).toContain('Dispatch through farm-out')
  })

  test('result handling has its own heading, "On the result"', () => {
    expect(readNew()).toMatch(/^#{2,4} On the result\b/m)
  })

  test('every red-flag row of the committed file is in the new Red flags table, by first cell', () => {
    const now = new Set(redFlagFirstCells(readNew()))
    expect(redFlagFirstCells(OLD).filter(c => !now.has(c))).toEqual([])
  })
})

describe('the three new references exist and SKILL.md names each', () => {
  for (const f of NEW_REFS) {
    test(`references/${f} exists and is named in SKILL.md`, () => {
      expect(existsSync(join(REFS, f))).toBe(true)
      expect(readNew()).toContain(`references/${f}`)
    })
  }
})

describe('references/args.md carries the args schema and the parameter table', () => {
  const ARGS = join(REFS, 'args.md')
  const START = '<!-- wc-probe: ignore-entry-point:start -->'
  const END = '<!-- wc-probe: ignore-entry-point:end -->'

  test('holds the args-schema js fence between both wc-probe ignore-entry-point markers', () => {
    expect(existsSync(ARGS)).toBe(true)
    const args = normPath(readFileSync(ARGS, 'utf8'))
    const m = OLD.match(/```js\n\{\n[\s\S]*?\n```/)
    expect(m).not.toBeNull()
    expect(m![0]).toContain('specHash:')
    const fence = normPath(m![0])
    const s = args.indexOf(START), f = args.indexOf(fence), e = args.indexOf(END)
    expect(s).toBeGreaterThan(-1)
    expect(f).toBeGreaterThan(s)
    expect(e).toBeGreaterThan(f)
  })

  test('holds every parameter-table row of the committed file, by first cell', () => {
    expect(existsSync(ARGS)).toBe(true)
    const have = allFirstCells(readFileSync(ARGS, 'utf8'))
    expect(paramFirstCells(OLD).filter(c => !have.has(c))).toEqual([])
  })
})

describe('nothing lost: every code span and fenced line is in SKILL.md or a work reference', () => {
  const corpus = () => [SKILL, ...refFiles()].map(p => normPath(readFileSync(p, 'utf8')))

  test('every inline code span of the committed file', () => {
    const hay = normWs(corpus().join('\n'))
    const spans = [...new Set(codeSpans(OLD).map(s => normWs(normPath(s))))]
    expect(spans.length).toBeGreaterThan(500)
    expect(spans.filter(s => !hay.includes(s))).toEqual([])
  })

  test('every non-blank fenced code line of the committed file', () => {
    const have = new Set(corpus().flatMap(t => t.split('\n').map(l => l.trimEnd())))
    const want = [...new Set(splitFences(OLD).fenceLines.map(normPath))]
    expect(want.length).toBeGreaterThan(80)
    expect(want.filter(l => !have.has(l))).toEqual([])
  })
})

describe('the probes stay clean', () => {
  const probe = (script: string, target: string) =>
    spawnSync('bun', [script, '--target', target], { cwd: ROOT, encoding: 'utf8', env: isolatedEnv(mkTmp('run14-probe-')), maxBuffer: 64 << 20 })

  test('wc-probe --target skills/work exits 0', () => {
    const r = probe('skills/workflow-creator/scripts/wc-probe.ts', 'skills/work')
    expect(r.stdout + r.stderr).toContain('wc-probe: END')
    expect(r.status).toBe(0)
  })

  test('sc-probe --target . exits 0', () => {
    const r = probe('skills/skill-creator/scripts/sc-probe.ts', '.')
    expect(r.stdout + r.stderr).toContain('sc-probe: END')
    expect(r.status).toBe(0)
  })
})
