/**
 * Red suite for unhobble run 15, task T1 (the plan's Stage 0, item 1): work, dev and ds clarify after
 * a bounded first look instead of before any look.
 *
 * Every text assertion is scoped to the file's Phase 1 section (from its `## Phase 1` heading to the
 * next `## ` heading) and matched case-insensitively over whitespace-collapsed text with `*` emphasis
 * removed, so line wrapping and small wording choices do not decide the result. Sentence-level checks
 * split on `.`, `?` and `!` and drop table rows first.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run15-clarify.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isolatedEnv } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

setDefaultTimeout(120_000)
const mkTmp = useTmp()
const ROOT = dirname(import.meta.dir)
const skillPath = (name: string) => join(ROOT, 'skills', name, 'SKILL.md')

function read(name: string): string {
  const p = skillPath(name)
  expect(existsSync(p), `skills/${name}/SKILL.md missing`).toBe(true)
  return readFileSync(p, 'utf8')
}

/** Raw Phase 1 section: its `## Phase 1` heading up to the next `## ` heading. */
function phase1Raw(name: string): string {
  const lines = read(name).split('\n')
  const at = lines.findIndex(l => /^## Phase 1\b/.test(l))
  expect(at, `skills/${name}/SKILL.md has no "## Phase 1" heading`).toBeGreaterThanOrEqual(0)
  let end = lines.length
  for (let i = at + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break }
  return lines.slice(at, end).join('\n')
}

/** Phase 1 with emphasis stripped and whitespace collapsed. */
const flat = (s: string) => s.replace(/\*/g, '').replace(/\s+/g, ' ').trim()
const phase1 = (name: string) => flat(phase1Raw(name))

/** Prose sentences of Phase 1: table rows dropped, emphasis stripped, split on . ? ! */
function sentences(name: string): string[] {
  const prose = phase1Raw(name).split('\n').filter(l => !l.trimStart().startsWith('|')).join('\n')
  return flat(prose).split(/(?<=[.?!])\s+/).filter(s => s.length > 0)
}

const hasSentence = (name: string, ...res: RegExp[]) => sentences(name).some(s => res.every(r => r.test(s)))

/** Asserts `re` over the flattened Phase 1 of `name`, reporting the pattern rather than the whole section. */
function says(name: string, re: RegExp, yes = true) {
  expect(re.test(phase1(name)), `skills/${name}/SKILL.md Phase 1 ${yes ? 'lacks' : 'still matches'} ${re}`).toBe(yes)
}

// ------------------------------------------------------------------------------------------- work

describe('work Phase 1: a bounded first look, then ask', () => {
  test('no longer says "Before any task reconnaissance"', () => {
    says('work', /before any task reconnaissance/i, false)
  })

  test('states a first look', () => {
    says('work', /\bfirst look\b/i)
  })

  test('names the README, the manifest and the test config', () => {
    says('work', /\breadme\b/i)
    says('work', /\bmanifests?\b/i)
    says('work', /\btest[- ]config(?:uration)?s?\b/i)
  })

  test('states a 6-file bound', () => {
    // a numbered list marker ("6. **Which provider") is not a bound
    const six = String.raw`\b(?:6|six)\b(?!\.\s)`
    const re = new RegExp(String.raw`${six}[^.?!]{0,30}?\bfiles?\b|\bfiles?\b[^.?!]{0,30}?${six}`, 'i')
    says('work', re)
  })

  test('says the first look uses no subagent', () => {
    says('work', /\b(?:no|without(?: an?| any)?|never(?: an?)?|not(?: by)?(?: an?)?)\s+(?:[\w`-]+\s+)?sub-?agents?\b/i)
  })

  test('says outcome and exclusions are asked', () => {
    expect(
      hasSentence('work', /\boutcomes?\b/i, /\bexclusions?\b/i, /\bask(?:s|ed|ing)?\b|askuserquestion/i),
      `no Phase 1 sentence of skills/work/SKILL.md names outcome and exclusions and says they are asked`,
    ).toBe(true)
  })

  test('still asks with AskUserQuestion, in batches of up to 4, on the numbered axes 1-7', () => {
    const raw = phase1Raw('work')
    expect(raw).toContain('AskUserQuestion')
    expect(flat(raw)).toMatch(/batch up to 4/i)
    const missing = [1, 2, 3, 4, 5, 6, 7].filter(n => !new RegExp(String.raw`^${n}\. \S`, 'm').test(raw))
    expect(missing).toEqual([])
  })
})

// -------------------------------------------------------------------------------------------- dev

describe("dev Phase 1: asks after work's first look", () => {
  test('no longer says "Ask them before any reconnaissance"', () => {
    says('dev', /ask them before any reconnaissance/i, false)
  })

  test("names work's first look", () => {
    says('dev', /\bwork`?['’]s\s+(?:[\w-]+\s+){0,2}first look\b/i)
  })

  test('says the first look settles axis 3 and axis 8', () => {
    expect(
      hasSentence('dev', /\bfirst look\b/i, /\b(?:settle[sd]?|answer(?:s|ed)?)\b/i, /\bax[ie]s\s+3\b[^.?!]*?\b8\b/i),
      'no Phase 1 sentence of skills/dev/SKILL.md says the first look settles axis 3 and axis 8',
    ).toBe(true)
  })
})

// --------------------------------------------------------------------------------------------- ds

describe('ds Phase 1: looks at what describes the data, asks before loading it', () => {
  test('no longer says "Ask before you look"', () => {
    says('ds', /ask before you look/i, false)
  })

  test('says no dataset is loaded, queried or profiled before the Outcome and Universe answers', () => {
    expect(
      hasSentence(
        'ds',
        /\bload(?:s|ed|ing)?\b/i,
        /\bquer(?:y|ies|ied|ying)\b|\bprofil(?:e|es|ed|ing)\b/i,
        /\boutcome\b/i,
        /\buniverse\b/i,
        /\b(?:never|not|no|wait|waits|until|before|after)\b/i,
      ),
      'no Phase 1 sentence of skills/ds/SKILL.md says loading/querying/profiling waits for the Outcome and Universe answers',
    ).toBe(true)
  })

  test('keeps the axis table rows Outcome and Universe', () => {
    const raw = phase1Raw('ds')
    expect(raw).toMatch(/^\| Outcome \|/m)
    expect(raw).toMatch(/^\| Universe \|/m)
  })
})

// ------------------------------------------------------------------------------------------ sizes

describe('size ceilings hold', () => {
  test('skills/work/SKILL.md is under 500 lines', () => {
    expect(read('work').split('\n').length).toBeLessThan(500)
  })

  test('skills/work/SKILL.md is under 50,000 bytes', () => {
    expect(statSync(skillPath('work')).size).toBeLessThan(50_000)
  })

  test('skills/dev/SKILL.md is at most 242 lines', () => {
    expect(read('dev').split('\n').length).toBeLessThanOrEqual(242)
  })
})

// -------------------------------------------------------------------------------------- untouched

describe('workflow-creator and expert-production keep asking first', () => {
  for (const name of ['workflow-creator', 'expert-production']) {
    test(`skills/${name}/SKILL.md still says "before any reconnaissance"`, () => {
      expect(read(name)).toContain('before any reconnaissance')
    })
  }
})

// ----------------------------------------------------------------------------------------- probes

describe('the probes stay clean', () => {
  const probe = (script: string, target: string) =>
    spawnSync('bun', [script, '--target', target], {
      cwd: ROOT,
      encoding: 'utf8',
      env: isolatedEnv(mkTmp('run15-probe-')),
      maxBuffer: 64 << 20,
    })

  for (const s of ['work', 'dev', 'ds']) {
    test(`wc-probe --target skills/${s} exits 0`, () => {
      const r = probe('skills/workflow-creator/scripts/wc-probe.ts', `skills/${s}`)
      expect(r.stdout + r.stderr).toContain('wc-probe: END')
      expect(r.status, r.stdout + r.stderr).toBe(0)
    })
  }

  test('sc-probe --target . exits 0', () => {
    const r = probe('skills/skill-creator/scripts/sc-probe.ts', '.')
    expect(r.stdout + r.stderr).toContain('sc-probe: END')
    expect(r.status, r.stdout + r.stderr).toBe(0)
  })
})
