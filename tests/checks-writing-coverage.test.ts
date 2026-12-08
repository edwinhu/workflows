import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { useTmp } from './helpers/tmp.ts'

// Every constraint under checks/writing/**/constraints fails on a draft that breaks it and passes a draft that does not,
// run through its own CLI; every Jev rule under checks/writing/**/rules reports an explicit absence on prose-free input,
// a non-zero examined count on its compliant fixture, and has a violating and a compliant calibration case on disk.
// A check neutered to report nothing turns the first red, a rule whose state stops counting turns the second.
setDefaultTimeout(480_000)
const mkTmp = useTmp()
const ROOT = join(import.meta.dir, '..')
const CON = join(ROOT, 'checks/writing')

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 100_000 })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? '') }
}
function project(files: Record<string, string>) {
  const d = mkTmp('wcov-')
  for (const [n, body] of Object.entries(files)) { mkdirSync(dirname(join(d, n)), { recursive: true }); writeFileSync(join(d, n), body) }
  return d
}
const constraint = (rel: string, p: string, file: string) => run('python3', [join(CON, rel), '--project-dir', p, '--files', join(p, file)])

const GOOD = 'We find a different result from the expected one, and the court held the statute applied.\n'

// [constraint, bad file, bad body, finding text that names the violated rule]
const TABLES: [string, string, string, RegExp][] = [
  ['constraints/strunk-elements-of-style.py', 'drafts/a.md', 'We find a different than expected result.\n', /'different than'/],
  ['constraints/scored-tics-patterns.py', 'drafts/a.md', 'This is a rich tapestry of ideas.\n', /rich-tapestry/],
  ['constraints/wikipedia-chatgpt-artifacts.py', 'drafts/a.md', 'See citeturn0search0 for the holding.\n', /citeturn0search0/],
  ['constraints/wikipedia-communication-patterns.py', 'drafts/a.md', 'As an AI language model, I cannot provide this.\n', /AI identity leak/],
  ['constraints/wikipedia-promotional-language.py', 'drafts/a.md', 'The rich tapestry of this nestled town.\n', /nestled/],
  ['constraints/wikipedia-puffery-and-exaggeration.py', 'drafts/a.md', 'The case stands as a testament to the law.\n', /stands as a testament/],
  ['constraints/wikipedia-structural-patterns.py', 'drafts/a.md', 'In conclusion, the court ruled.\n', /In summary\/conclusion/],
  ['econ/constraints/mccloskey-economical-writing.py', 'drafts/a.md', 'The transition process was lengthy.\n', /'X process'/],
  ['legal/constraints/volokh-distilled.py', 'drafts/a.md', 'The court acted on the grounds that it could.\n', /on the grounds that/],
  ['constraints/writing-no-bold-lead.py', 'drafts/a.md', '**Bold lead.** Body text follows here.\n', /bold-lead pattern/],
  ['econ/constraints/writing-anchored-numbers.py', 'drafts/a.md', '# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period.\n\n## B. Data\n\n| Year | Rate |\n|---|---|\n| 2020 | 1.2 |\n', /un-anchored subsection/],
]
for (const [rel, file, bad, why] of TABLES) {
  test(`${rel}: a violating draft fails at its line, a clean draft passes`, () => {
    const p = project({ [file]: bad, 'drafts/ok.md': GOOD })
    const hit = constraint(rel, p, file)
    expect(hit.status, hit.stdout + hit.stderr).toBe(1)
    expect(hit.stdout).toMatch(/^drafts\/a\.md:\d+: \S+ /m)
    expect(hit.stdout).toMatch(why)
    const ok = constraint(rel, p, 'drafts/ok.md')
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).not.toMatch(/^drafts\/ok\.md:\d+:/m)
  })
}

// Quoted text is someone else's prose: a report that must quote an opposing expert verbatim can never fix a tic inside
// the quotation. A `>` block quote (and its lazy continuation line) and an inline "…" span of three or more words are
// skipped by prose_extract; a one- or two-word scare quote or defined term is the author's own diction and stays graded.
const QUOTED_ONLY = '# Part II\n\nThe report opines:\n\n> I do not find the fact that the directors had ties surprising.\ncontinuing the quotation, the fact that they met is ordinary.\n\nThe expert also wrote that "the fact that they met proves nothing," which we dispute.\nThe expert also wrote that “the fact that they met proves nothing,” which we dispute.\n'
test('strunk-elements-of-style: a phrase inside a > block quote or a 3+-word quotation passes; the same phrase in the author\'s prose fails at its line', () => {
  const p = project({ 'drafts/q.md': QUOTED_ONLY, 'drafts/own.md': QUOTED_ONLY + '\nWe do not dispute the fact that they met.\n' })
  const q = constraint('constraints/strunk-elements-of-style.py', p, 'drafts/q.md')
  expect(q.status, q.stdout + q.stderr).toBe(0)
  expect(q.stdout).not.toMatch(/the fact that/)
  const own = constraint('constraints/strunk-elements-of-style.py', p, 'drafts/own.md')
  expect(own.status, own.stdout + own.stderr).toBe(1)
  expect(own.stdout).toMatch(/^drafts\/own\.md:11: \S+ S&W Rule 13: 'the fact that'/m)
  expect(own.stdout.match(/the fact that/g)?.length, own.stdout).toBe(1)
})

test('writing-style and register-crossing skip a > block quote and a 3+-word quotation, but grade a short scare quote', () => {
  const p = project({
    'drafts/q.md': '> Due to the fact that the board met, see supra note 4.\n\nThe filing said "due to the fact that the board met," as quoted.\n',
    'drafts/scare.md': 'The so-called "utilize" rule is the author\'s own diction.\n',
  })
  for (const rel of ['constraints/writing-style.py', 'general/constraints/register-crossing.py']) {
    const q = constraint(rel, p, 'drafts/q.md')
    expect(q.status, `${rel}\n${q.stdout}${q.stderr}`).toBe(0)
  }
  const scare = constraint('constraints/writing-style.py', p, 'drafts/scare.md')
  expect(scare.status, scare.stdout + scare.stderr).toBe(1)
  expect(scare.stdout).toMatch(/^drafts\/scare\.md:1: writing-style SHIP-DICTION: `utilize`/m)
})

test('writing-anchored-numbers: the same number with a Table reference in its subsection passes', () => {
  const p = project({ 'drafts/a.md': '# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period (Table 1).\n' })
  const r = constraint('econ/constraints/writing-anchored-numbers.py', p, 'drafts/a.md')
  expect(r.status, r.stdout + r.stderr).toBe(0)
})

// The rule applies only to a document that has exhibits; a footnote or a citation anchors a number as well as a Table
// reference does. Incident: a comment letter whose figures were footnoted to sources and which had no exhibits drew 14
// findings in one day.
const EXHIBIT = '\n\n## B. Data\n\n| Year | Rate |\n|---|---|\n| 2020 | 1.2 |\n'
test('writing-anchored-numbers: a document with no table or figure is out of scope, even with an unsourced number', () => {
  const p = project({ 'drafts/a.md': '# Letter\n\n## 1. Costs\n\nCompliance costs reach $618.3 million and 58% of revenue.\n' })
  const r = constraint('econ/constraints/writing-anchored-numbers.py', p, 'drafts/a.md')
  expect(r.status, r.stdout + r.stderr).toBe(0)
  expect(r.stdout).toMatch(/^writing-anchored-numbers: 0 .*nothing in scope \(no file with a table or figure/m)
})
for (const [kind, ex] of [['markdown table', EXHIBIT], ['image', '\n\n![Rates by year](fig1.png)\n'], ['crossref figure', '\n\n## B. Figures\n\nSee the plot.{#fig:rates}\n']] as const) {
  test(`writing-anchored-numbers: a document with a ${kind} is in scope; a footnote or citation anchors, a bare number fails`, () => {
    const p = project({
      'drafts/bare.md': `# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period.${ex}`,
      'drafts/fn.md': `# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period.[^1]${ex}\n[^1]: Agency data at 4.\n`,
      'drafts/cite.md': `# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period [@smith2020, p. 4].${ex}`,
    })
    const bare = constraint('econ/constraints/writing-anchored-numbers.py', p, 'drafts/bare.md')
    expect(bare.status, bare.stdout + bare.stderr).toBe(1)
    expect(bare.stdout).toMatch(/^drafts\/bare\.md:3: writing-anchored-numbers un-anchored subsection 'A\. Setup'/m)
    for (const f of ['drafts/fn.md', 'drafts/cite.md']) {
      const r = constraint('econ/constraints/writing-anchored-numbers.py', p, f)
      expect(r.status, `${f}\n${r.stdout}${r.stderr}`).toBe(0)
      expect(r.stdout).toMatch(/^writing-anchored-numbers: 1 /m)
    }
  })
}

// Placeholders: advisory during a drafting round, a failure only on a final pass, and never for a placeholder the plan
// (or the farm row) declares. Incident: a draft letter's deliberate `[Name]` signature lines drew 14 hard findings.
const TPL = 'constraints/wikipedia-template-artifacts.py'
const SIGNED = 'We urge the Department to withdraw the proposal.\n\nRespectfully submitted,\n\n[Name]\n[Title]\n'
const planWith = (extra: string) => `# Plan\n\n## Writing Intent\n\n- **Thesis:** t\n- **Domain:** general\n${extra}\n## Claims\n\n- **CLAIM-01**: c\n`
const tpl = (p: string, file: string, opts: { plan?: string, env?: Record<string, string> } = {}) => {
  const r = spawnSync('python3', [join(CON, TPL), '--project-dir', p, ...(opts.plan ? ['--plan', join(p, opts.plan)] : []), '--files', join(p, file)],
    { encoding: 'utf8', timeout: 100_000, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('WRITING_'))), ...(opts.env ?? {}) } })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}
test('wikipedia-template-artifacts: in a drafting round a placeholder is a warning, never a finding', () => {
  const p = project({ 'drafts/a.md': SIGNED + 'Fill in [Insert name here] and TODO.\n', 'plan.md': planWith('- **Stage:** draft\n') })
  for (const plan of [undefined, 'plan.md']) {
    const r = tpl(p, 'drafts/a.md', { plan })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/^drafts\/a\.md:\d+:/m)
    expect(r.stdout).toMatch(/^warning: wikipedia-template-artifacts advisory \(drafting round\) at drafts\/a\.md line 5: placeholder: '\[Name\]'/m)
    expect(r.stdout).toMatch(/line 7: placeholder: in-text TODO\/FIXME marker/)
  }
})
test('wikipedia-template-artifacts: on a final pass (plan Stage: final, or WRITING_FINAL=1) a placeholder fails at its line', () => {
  const p = project({ 'drafts/a.md': SIGNED, 'drafts/ok.md': GOOD, 'plan.md': planWith('- **Stage:** final\n') })
  for (const opts of [{ plan: 'plan.md' }, { env: { WRITING_FINAL: '1' } }]) {
    const r = tpl(p, 'drafts/a.md', opts)
    expect(r.status, r.stdout + r.stderr).toBe(1)
    expect(r.stdout).toMatch(/^drafts\/a\.md:5: wikipedia-template-artifacts placeholder: '\[Name\]'/m)
    expect(r.stdout).toMatch(/^drafts\/a\.md:6: wikipedia-template-artifacts placeholder: '\[Name\]'/m)
    const ok = tpl(p, 'drafts/ok.md', opts)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
  }
})
test('wikipedia-template-artifacts: a final pass allows the placeholders the plan or the row declares, and only those', () => {
  const p = project({ 'drafts/a.md': SIGNED + 'Dated [Date].\n', 'plan.md': planWith('- **Stage:** final\n- **Placeholders:** `[Name]`, [Title]\n') })
  for (const opts of [{ plan: 'plan.md' }, { env: { WRITING_FINAL: '1', WRITING_PLACEHOLDERS: '["[Name]","[Title]"]' } }]) {
    const r = tpl(p, 'drafts/a.md', opts)
    expect(r.status, r.stdout + r.stderr).toBe(1)
    expect(r.stdout).not.toMatch(/^drafts\/a\.md:[56]:/m)
    expect(r.stdout).toMatch(/^drafts\/a\.md:7: wikipedia-template-artifacts placeholder: '\[Name\]'-style/m)
  }
})
test('wikipedia-template-artifacts: an unreadable WRITING_PLACEHOLDERS or a bad plan Stage is could-not-run, not a pass', () => {
  const p = project({ 'drafts/a.md': SIGNED, 'plan.md': planWith('- **Stage:** polished\n') })
  expect(tpl(p, 'drafts/a.md', { plan: 'plan.md' }).status).toBe(2)
  expect(tpl(p, 'drafts/a.md', { env: { WRITING_FINAL: '1', WRITING_PLACEHOLDERS: '[Name]' } }).status).toBe(2)
})

test('writing-shortjournal: an @article with no or blank shortjournal fails, one with it passes, an SSRN one is exempt', () => {
  const p = project({
    'bad.bib': '@article{a,\n  journal = {Harvard Law Review},\n  title = {X},\n}\n',
    'blank.bib': '@article{a,\n  journal = {Harvard Law Review},\n  shortjournal = {},\n}\n',
    'good.bib': '@article{a,\n  journal = {Harvard Law Review},\n  shortjournal = {Harv. L. Rev.},\n}\n',
    'ssrn.bib': '@article{a,\n  journal = {SSRN Electronic Journal},\n  title = {X},\n}\n',
  })
  const bad = constraint('constraints/writing-shortjournal.py', p, 'bad.bib')
  expect(bad.status, bad.stdout + bad.stderr).toBe(1)
  expect(bad.stdout).toMatch(/^bad\.bib:1: \S+ @article\{a\} missing `shortjournal`/m)
  const blank = constraint('constraints/writing-shortjournal.py', p, 'blank.bib')
  expect(blank.status, blank.stdout).toBe(1)
  expect(blank.stdout).toContain('blank `shortjournal`')
  for (const f of ['good.bib', 'ssrn.bib']) expect(constraint('constraints/writing-shortjournal.py', p, f).status, f).toBe(0)
})

test('writing-outline-sync: a draft ## subsection its outlines/<Section>.md never planned fails; the clean fixture passes', () => {
  const rel = 'constraints/writing-outline-sync.py'
  const fixture = join(ROOT, 'skills/writing/fixtures/clean')
  const copy = () => {
    const d = mkTmp('wsync-')
    expect(run('cp', ['-a', `${fixture}/.`, d]).status).toBe(0)
    return d
  }
  const clean = copy()
  const ok = constraint(rel, clean, 'drafts/Part I. The Gap (Draft).md')
  expect(ok.status, ok.stdout + ok.stderr).toBe(0)
  expect(ok.stdout).toMatch(/^writing-outline-sync: [1-9]\d* /m)
  const bad = copy()
  const draft = join(bad, 'drafts/Part I. The Gap (Draft).md')
  writeFileSync(draft, readFileSync(draft, 'utf8') + '\n## C. Unplanned Remedy\n\nText.\n')
  const hit = constraint(rel, bad, 'drafts/Part I. The Gap (Draft).md')
  expect(hit.status, hit.stdout + hit.stderr).toBe(1)
  expect(hit.stdout).toMatch(/Part I\. The Gap \(Draft\)\.md:1: \S+ .*## C\. Unplanned Remedy.*outlines\/Part I\. The Gap\.md/m)
  // a subsection the outline does plan passes
  const planned = copy()
  const out = join(planned, 'outlines/Part I. The Gap.md')
  writeFileSync(out, readFileSync(out, 'utf8') + '- **C. Unplanned Remedy** the repair\n')
  const pd = join(planned, 'drafts/Part I. The Gap (Draft).md')
  writeFileSync(pd, readFileSync(pd, 'utf8') + '\n## C. Unplanned Remedy\n\nText.\n')
  const pr = constraint(rel, planned, 'drafts/Part I. The Gap (Draft).md')
  expect(pr.status, pr.stdout + pr.stderr).toBe(0)
})

// ---- Jev rules --------------------------------------------------------------------------------------------------

const WRITING_SETS: [string, string, string][] = [
  ['writing', 'checks/writing/rules', 'W-'],
  ['writing', 'checks/writing/rules/uncalibrated', 'W-'],
  ['legal', 'checks/writing/legal/rules', 'L-'],
  ['econ', 'checks/writing/econ/rules', 'E-'],
]
const ruleIds = (dir: string) => readdirSync(join(ROOT, dir)).filter(f => /^[A-Z]-[A-Z]+\.py$/.test(f)).map(f => f.slice(0, -3)).sort()
const fixDir = (rule: string, kase: string) => join(ROOT, 'tests/fixtures/jev', rule, kase)
const evidence = (dir: string, file: string, root: string) => {
  const r = run('python3', [join(ROOT, 'checks/_jev/evidence.py'), '--files', file, '--root', root, '--rules-dir', join(ROOT, dir)])
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout)
}

for (const [set, dir] of WRITING_SETS) {
  test(`${dir}: every rule reports an explicit zero on prose-free input and a non-zero examined count on its compliant fixture`, () => {
    const ids = ruleIds(dir)
    expect(ids.length, `rules in ${dir}`).toBeGreaterThan(1)
    const empty = project({ 'test.md': '# Heading only\n' })
    const none = evidence(dir, join(empty, 'test.md'), empty)
    expect(Object.keys(none).sort()).toEqual(ids)
    for (const id of ids) {
      expect(none[id].examinedKey, `${id} declares EXAMINED`).toBeTruthy()
      expect(none[id].examined, `${id} examined on prose-free input`).toBe(0)
      expect(none[id].proposition.length, id).toBeGreaterThan(80)
      const sat = evidence(dir, join(fixDir(id, 'sat'), 'test.md'), fixDir(id, 'sat'))
      expect(sat[id].examined, `${id} examined on its compliant fixture`).toBeGreaterThan(0)
    }
  })

  test(`${dir}: every rule has a violating and a compliant calibration case on disk`, () => {
    const spec = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/jev/calibration.json'), 'utf8')).sets[set]
    for (const id of ruleIds(dir)) {
      const cases: { kind: string; path: string }[] = spec.rules[id] ?? []
      for (const kind of ['violating', 'compliant']) {
        const c = cases.filter(x => x.kind === kind)
        expect(c.length, `${id} ${kind} cases`).toBeGreaterThan(0)
        for (const x of c) expect(existsSync(join(ROOT, x.path)), `${id}: ${x.path}`).toBe(true)
      }
    }
  })
}

// writing-anchored-numbers is an empirical-paper rule: only the econ register runs it. A comment letter whose figures are
// footnoted to sources, with no Table or Figure anywhere, must pass `writing` and `writing/general` clean.
const LETTER = '# Comment Letter\n\n## 1. The Cost Estimate\n\nThe agency puts compliance at 58% of revenue.[^1] Aggregate costs reach $618.3 million.[^2]\n\n## 2. The Benefit Estimate\n\nThe agency expects a 17.3 percent reduction in errors.[^3]\n\n[^1]: Proposing Release at 41.\n\n[^2]: Id. at 57.\n\n[^3]: Id. at 60.\n'
const wc = (args: string[]) => run('python3', [join(ROOT, 'bin/workflow-check'), ...args])

for (const wf of ['writing', 'writing/general', 'writing/legal']) {
  test(`${wf}: a footnoted comment letter draws no writing-anchored-numbers finding, and the check is not listed`, () => {
    const p = project({ 'drafts/letter.md': LETTER })
    const r = wc([wf, '--project-dir', p, '--files', join(p, 'drafts/letter.md'), '--constraints-only'])
    expect(r.stdout + r.stderr).not.toMatch(/anchored-numbers|un-anchored subsection/)
    expect(wc([wf, '--list']).stdout).not.toContain('writing-anchored-numbers')
  })
}

test('writing/econ: runs writing-anchored-numbers and flags an un-anchored number', () => {
  expect(wc(['writing/econ', '--list']).stdout).toContain('writing-anchored-numbers')
  const p = project({ 'drafts/a.md': '# Part I\n\n## A. Setup\n\nThe rate rose 45.3% over the period.\n' + EXHIBIT })
  const r = wc(['writing/econ', '--project-dir', p, '--files', join(p, 'drafts/a.md'), '--constraints-only'])
  expect(r.status, r.stdout + r.stderr).toBe(1)
  expect(r.stdout).toMatch(/un-anchored subsection/)
})
