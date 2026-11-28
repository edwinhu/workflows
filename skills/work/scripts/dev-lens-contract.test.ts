#!/usr/bin/env bun
/**
 * dev-lens-contract.test.ts — the dev template's ONE lens and its per-task authority.
 *
 *   bun test ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/dev-lens-contract.test.ts
 *
 * `work` takes ONE `lens`, so the four dimensions dev declared as four parallel `reviewLenses`
 * entries are a CHECKLIST inside one prompt. What survived is what each of those four judged, not
 * the array that carried them: criteria, scope, security and performance are each asked for BY NAME,
 * and a dimension dropped out of the prompt is a review nobody runs.
 *
 * NOTHING HERE READS `git show HEAD:` — deliberately. An earlier draft took its baseline from HEAD
 * and asserted the baseline still shipped a tests lens; that holds only while the change is
 * uncommitted, so the suite would have gone permanently red on the first commit and taken the whole
 * work mechanical check (`bun test .../skills/work/scripts/`) with it. A suite whose verdict
 * depends on whether the tree has been committed is not a contract. (That sentence is cited by
 * line number in docs/investigations/2026-08-27_suite-lint-false-positives.md, so it stays put.)
 *
 * The user restored ONE dimension, TEST PINS BEHAVIOUR, as a fifth checklist item (does the RED test
 * assert the behaviour the acceptance names?). That is a lens item, not the retired reference file.
 * The tests LENS stays retired: four mechanical shapes it used to catch late are computed before
 * dispatch, and the eleven Warning Signs it cannot mechanise are better spent shaping tests as they
 * are written than judging them after they exist. So the vendored writing-good-tests.md lives in the
 * per-task refs and authorityExtra, where every implementer reads it before writing a test.
 *
 * Non-vacuity is proved instead by MUTATION: the same parsers are run over synthetic templates that
 * still carry the old `reviewLenses` array, or that drop a checklist dimension, and must report
 * them. A parser that silently found nothing would fail those tests, so "the array is gone" and
 * "all four dimensions are asked for" cannot pass by accident.
 *
 * The lens and authorityExtra text lives in skills/dev/presets.json and the fence names it by
 * preset, so every contract on that text runs over the DISPATCH VIEW: SKILL.md with each preset line
 * replaced by what expand-presets.py (the expander work-dispatch.sh and plan-lint.ts run) makes of
 * it — the text agents receive. The dimension mutation edits a copy of presets.json, so a dimension
 * dropped from the preset is caught through the whole fence → expander → parser chain. The fence
 * repeats the lens `refs` for wc-probe P7, and the two copies are pinned equal.
 *
 * skills/dev/SKILL.md is context-loaded on EVERY dev invocation, so every line is a recurring token
 * cost paid by every agent. The ceiling below is absolute rather than HEAD-relative for the same
 * reason: a budget measured against a moving baseline is not a budget.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseLenses } from '../../plugin-creator/scripts/pc-probe.ts'

const REPO = join(import.meta.dir, '..', '..', '..')
const SKILL = join(REPO, 'skills/dev/SKILL.md')
const DEV_PRESETS = join(REPO, 'skills/dev/presets.json')
const EXPAND = join(import.meta.dir, 'expand-presets.py')
const now = readFileSync(SKILL, 'utf8')

const scratch: string[] = []
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })))

/** A one-line fence object (bare keys, as the template writes it) read as JSON. */
const bareKeysToJson = (literal: string) =>
  JSON.parse(literal.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":'))

/** An object as a fence literal with bare keys, so the fenced-code parser reads it as the template's own. */
const jsLiteral = (o: Record<string, unknown>) =>
  `{ ${Object.entries(o).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')} }`

/** One field through the real expander, exactly as work-dispatch.sh hands it the block's args. */
function expandField(field: string, spec: unknown, pluginRoot: string): any {
  const r = spawnSync('python3', [EXPAND, '--plugin-root', pluginRoot],
    { input: JSON.stringify({ [field]: spec }), encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) throw new Error(`expand-presets.py exited ${r.status ?? r.signal}: ${(r.stderr ?? '').trim()}`)
  return JSON.parse(r.stdout)[field]
}

/** The fence's lens / authorityExtra object literals, which may span lines; each ends in `},` at end of line. */
const FENCE_FIELD = /^  (lens|authorityExtra): (\{[\s\S]*?\}),$/gm

/**
 * A fence literal as a plan's block carries it: the harness substitutes ${CLAUDE_PLUGIN_ROOT} in
 * SKILL.md before the orchestrator copies the fence, so the block holds the plugin root, not the token.
 */
const delivered = (literal: string) => bareKeysToJson(literal.split('${CLAUDE_PLUGIN_ROOT}').join(REPO))

/**
 * `md` as dispatch sees it: every lens / authorityExtra object in the args fence replaced by its
 * expansion under `pluginRoot` — the lens as a one-line bare-key literal, authorityExtra as one JSON string.
 */
function dispatchView(md: string, pluginRoot = REPO): string {
  return md.replace(FENCE_FIELD, (_line, field: string, literal: string) => {
    const out = expandField(field, delivered(literal), pluginRoot)
    return `  ${field}: ${field === 'lens' ? jsLiteral(out) : JSON.stringify(out)},`
  })
}

/** The `refs` the fence's lens declares, as delivered — the copy wc-probe P7 resolves and an override keeps. */
function fenceLensRefs(md: string): unknown {
  const lens = [...md.matchAll(FENCE_FIELD)].filter(m => m[1] === 'lens')
  expect(lens).toHaveLength(1)
  return delivered(lens[0]![2]).refs
}

/** The `refs` of the lens preset in `presetsPath`, with the plugin root substituted as the expander does. */
const presetLensRefs = (presetsPath: string): string[] =>
  JSON.parse(readFileSync(presetsPath, 'utf8')).lens.refs.map((r: string) => r.split('${CLAUDE_PLUGIN_ROOT}').join(REPO))

/** A plugin root holding only dev's presets.json with `mutate` applied — a preset edit, isolated. */
function rootWithPresets(mutate: (presets: any) => void): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-lens-presets-'))
  scratch.push(root)
  const presets = JSON.parse(readFileSync(DEV_PRESETS, 'utf8'))
  mutate(presets)
  mkdirSync(join(root, 'skills', 'dev'), { recursive: true })
  writeFileSync(join(root, 'skills', 'dev', 'presets.json'), JSON.stringify(presets))
  return root
}

/** The template with its presets expanded: what every lens and authority contract below reads. */
const view = dispatchView(now)

const DOC = 'writing-good-tests.md'

/**
 * The checklist dimensions the four retired lenses judged. Each must be asked for BY NAME in the one
 * prompt — the words are the contract, because a dimension that is not named is not judged.
 */
const DIMENSIONS = ['CRITERIA', 'SCOPE', 'SECURITY', 'PERFORMANCE', 'TEST PINS BEHAVIOUR'] as const

/**
 * The template was 232 lines when the tests lens came out, 233 when that landed, and 223 once four
 * lenses collapsed into one. The ceiling is headroom for ordinary edits, not licence for a new
 * section: every line here is re-read by every agent on every dev invocation.
 */
const LINE_CEILING = 242

/** Use the same fenced-code parser the agent and plugin contracts exercise. */
const declaredLenses = (md: string) => parseLenses(SKILL, md, REPO)

/** Keys of a `reviewLenses: [{ key: "…" }]` array — the retired shape, detected so it cannot return. */
function retiredLensKeys(md: string): string[] {
  const start = md.indexOf('reviewLenses: [')
  if (start < 0) return []
  const end = md.indexOf('\n  ],', start)
  const body = md.slice(start, end < 0 ? md.length : end)
  return [...body.matchAll(/\{\s*key:\s*"([^"]+)"/g)].map(m => m[1])
}

/** Everything between `tasks: [` and the array's close — where a per-task `refs` lives. */
function tasksBlock(md: string): string {
  const start = md.indexOf('tasks: [')
  expect(start).toBeGreaterThan(-1)
  const end = md.indexOf('\n  ],', start)
  expect(end).toBeGreaterThan(start)
  return md.slice(start, end)
}

/** The authorityExtra text in a dispatch view's fence, where it is one JSON string. */
function authorityExtra(md: string): string {
  const line = /^  authorityExtra: ("(?:\\.|[^"\\])*"),$/m.exec(md)
  expect(line).not.toBeNull()
  return JSON.parse(line![1])
}

/** The shipped template with the retired array spliced back in — the mutation these tests must detect. */
function withReviewLensesArray(md: string): string {
  const anchor = '  authorityExtra: '
  expect(md).toContain(anchor)
  return md.replace(anchor,
    '  reviewLenses: [\n    { key: "security",\n      agentType: "Explore",\n      refs: [],\n' +
    '      prompt: "Judge only the security of the changed code." },\n  ],\n\n' + anchor)
}

describe('dev declares exactly ONE lens', () => {
  test('the shipped template carries exactly one `lens` object', () => {
    expect(declaredLenses(view)).toHaveLength(1)
  })

  test('MUTATION: a second lens is detected', () => {
    const duplicate = view.replace('  authorityExtra: ',
      '  lens: { agentType: "Explore", refs: [], prompt: "extra dimension" },\n\n  authorityExtra: ')
    expect(declaredLenses(duplicate)).toHaveLength(2)
  })

  test('no `reviewLenses` array remains', () => {
    for (const md of [now, view]) {
      expect(md).not.toContain('reviewLenses')
      expect(retiredLensKeys(md)).toEqual([])
    }
  })

  test('MUTATION: the same parser DOES report a reviewLenses array when one is present', () => {
    // Without this, `toEqual([])` would pass just as well against a parser that returned an empty
    // array for every input.
    expect(retiredLensKeys(withReviewLensesArray(view))).toEqual(['security'])
  })

  test('the lens carries the agentType, refs and prompt `work` needs', () => {
    const lens = declaredLenses(view)[0]!
    expect(lens.agentType).toBe('Explore')
    expect(lens.refs).not.toBe('')
    expect(lens.prompt).toContain('Severity')
  })

  test('a brace inside the prompt does not truncate the lens object', () => {
    const fixture = '```js\n  lens: {\n    prompt: "route it to {taskId} or \'plan\'",\n    agentType: "Explore",\n  },\n```\n'
    expect(declaredLenses(fixture)[0]?.agentType).toBe('Explore')
  })
})

describe('the one prompt asks for all five checklist dimensions', () => {
  const lens = declaredLenses(view)[0]!

  for (const dim of DIMENSIONS) {
    test(`the checklist names ${dim}`, () => {
      expect(lens.prompt).toContain(dim)
    })
  }

  test('MUTATION: dropping a dimension from the prompt is detectable', () => {
    for (const dim of DIMENSIONS) {
      const root = rootWithPresets(p => { p.lens.prompt = p.lens.prompt.split(dim).join('') })
      const mutated = declaredLenses(dispatchView(now, root))
      expect(mutated).toHaveLength(1)
      expect(mutated[0]!.prompt).not.toContain(dim)
    }
  }, 180_000)

  test('both per-dimension reference files are refs of the one lens', () => {
    for (const ref of ['lens-security.md', 'lens-performance.md']) {
      const path = join(REPO, 'skills/dev/references', ref)
      expect(lens.refs).toContain(JSON.stringify(path))
      expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0)
    }
  })

  test('every ref the expanded lens hands its agent is a file that exists', () => {
    // wc-probe P7 resolves inline refs only; a preset's refs are resolved here.
    const refs: string[] = JSON.parse(`[${lens.refs}]`)
    expect(refs.length).toBeGreaterThan(0)
    expect(refs.filter(r => !existsSync(r))).toEqual([])
  })

  test('the fence lens refs equal the preset refs, so a plan with or without them dispatches the same refs', () => {
    // The fence repeats them for P7 and an override replaces the preset's, so a drifted copy would
    // hand a plan copied from the fence different refs than a bare `preset: "dev"` gets.
    const refs = fenceLensRefs(now)
    expect(refs).toEqual(presetLensRefs(DEV_PRESETS))
    expect((refs as string[]).length).toBeGreaterThan(0)
  })

  test('MUTATION: a fence ref that drifts from the preset is detected', () => {
    const drifted = now.replace('/skills/dev/references/lens-performance.md', '/skills/dev/references/lens-other.md')
    expect(drifted).not.toBe(now)
    expect(fenceLensRefs(drifted)).not.toEqual(presetLensRefs(DEV_PRESETS))
  })

  test('both review modes state their outputs and carried-finding rulings', () => {
    expect(lens.prompt).toMatch(/RED.*diagnose EVERY failure.*route it.*task id.*'plan'/)
    expect(lens.prompt).toMatch(/GREEN.*open-ended pass.*ownerTask/)
    expect(lens.prompt).toMatch(/carried finding open or closed.*evidence/)
  })

  test('the fifth item is a major-finding check on what the RED test asserts', () => {
    expect(lens.prompt).toMatch(/TEST PINS BEHAVIOUR.*went RED.*assert the behaviour.*MAJOR finding/)
  })

  test('item 5 judges a redDisposition task on its acceptanceCmd/verification', () => {
    expect(lens.prompt).toMatch(/redDisposition.*acceptanceCmd\/verification/)
  })

  test('item 5 does not re-grade the shape the MOCK rule decides (P15)', () => {
    expect(lens.prompt).not.toContain('a mock call')
    expect(lens.prompt).not.toMatch(/test double|\bmock\b/i)
  })

  test('no retired `tests` lens came back: still no TESTS dimension', () => {
    expect(lens.prompt).not.toMatch(/\bTESTS\b/)
  })
})

describe('the args fence is copy-runnable', () => {
  const fence = now.slice(now.indexOf('const goal ='), now.indexOf('verifierAgentType'))

  test('projectDir is declared before it is used', () => {
    const decl = now.indexOf('const projectDir =')
    expect(decl).toBeGreaterThan(-1)
    expect(decl).toBeLessThan(now.indexOf('  projectDir,'))
  })

  test('the task row carries no <angle> placeholder strings', () => {
    expect(tasksBlock(now)).not.toMatch(/"<[^">]+>"/)
  })

  test('path containment is the scope leg; lens item 2 judges intent only', () => {
    expect(now).toContain('--plan ${planPath} --test-cmd')
    expect(now).toMatch(/`scope` leg.*scope-check\.sh/s)
    expect(view).toMatch(/\(2\) SCOPE intent — path containment is check\.sh's scope leg/)
    expect(view).not.toMatch(/accepted scope gate/)
  })
})

describe('the vendored doc is read by the agents that write the tests', () => {
  test('it is a per-task ref, so every implementer is handed it before writing a test', () => {
    const block = tasksBlock(now)
    expect(block).toContain(DOC)
    expect(/refs: \[[^\]]*writing-good-tests\.md/s.test(block)).toBe(true)
  })

  test('it is named in authorityExtra, which is the text no agent can decline to read', () => {
    expect(authorityExtra(view)).toContain(join(REPO, 'skills/dev/references', DOC))
  })

  test('the ref points at a file that exists and carries the Warning Signs the rules do not mechanise', () => {
    const cited = /\$\{CLAUDE_PLUGIN_ROOT\}\/(\S*writing-good-tests\.md)/.exec(now)?.[1]
    expect(cited).toBeDefined()
    const doc = readFileSync(join(REPO, cited!), 'utf8')
    expect(doc).toContain('Warning Signs')
    expect(doc).toContain('Mutation Check')
  })
})

describe('the file that every dev invocation loads stays small', () => {
  test(`no more than ${LINE_CEILING} lines`, () => {
    expect(now.split('\n').length).toBeLessThanOrEqual(LINE_CEILING)
  })
})
