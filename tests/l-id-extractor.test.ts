import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

// L-ID's evidence names each Id.'s antecedent for the judge. A citation the clause splitter or the
// cite-marker regex misses hands the judge "cites none" or the wrong footnote: these pin three such shapes.
const ROOT = join(import.meta.dir, '..')
const mkTmp = useTmp()

type Site = { footnote: number; antecedent_is: string; antecedent_citation_clauses: string[]; n_antecedent_citation_clauses: number }

function sites(name: string, body: string): Site[] {
  const d = mkTmp('lid-')
  writeFileSync(join(d, name), body)
  const r = spawnSync('python3', [join(ROOT, 'checks/_jev/evidence.py'), '--files', join(d, name), '--root', d,
    '--rules-dir', join(ROOT, 'checks/writing/legal/judges')], { encoding: 'utf8', timeout: 60_000 })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout)['L-ID'].state.id_short_forms
}

test('a lone newspaper cite with a Typst smallcaps reporter and a Mon. D, YYYY date is one citation clause', () => {
  const s = sites('a.typ', 'Text.#footnote[Jane Roe, #emph[Markets Without Memory];, #smallcaps[N.Y. Times];, Dec.~19, 2004, at BU1.] '
    + 'More text.#footnote[#emph[Id.];]\n')
  expect(s.length).toBe(1)
  expect(s[0].antecedent_is).toBe('the whole preceding footnote 1')
  expect(s[0].n_antecedent_citation_clauses).toBe(1)
  expect(s[0].antecedent_citation_clauses[0]).toContain('N.Y. Times, Dec. 19, 2004')
})

test('a lone working-paper cite whose parenthetical holds "Eur. Corp." is one citation clause, not split at "Eur."', () => {
  const s = sites('b.md', 'Text.[^1] More text.[^2]\n\n'
    + '[^1]: *See* Jane Roe, *Proxy Advice Markets* 3 (Eur. Corp. Governance Inst., Fin. Working Paper No. 123/2024, 2026).\n\n'
    + '[^2]: *Id.* at 4.\n')
  expect(s.length).toBe(1)
  expect(s[0].antecedent_is).toBe('the whole preceding footnote 1')
  expect(s[0].n_antecedent_citation_clauses).toBe(1)
  expect(s[0].antecedent_citation_clauses[0]).toContain('Working Paper No. 123/2024, 2026)')
})

test('a "Name, 931 F. Supp. 2d at 306" short form before "see also id." in the same footnote is that Id.\'s antecedent', () => {
  const s = sites('c.md', 'Text.[^1] More text.[^2]\n\n'
    + '[^1]: Acme Corp. v. Beta LLC, 931 F. Supp. 2d 296, 300 (S.D.N.Y. 2013); Acme Corp. v. Beta LLC, 958 F. Supp. 2d 101, 105 (S.D.N.Y. 2013).\n\n'
    + '[^2]: *Acme*, 931 F. Supp. 2d at 306; *see also id.* at 308.\n')
  expect(s.length).toBe(1)
  expect(s[0].footnote).toBe(2)
  expect(s[0].antecedent_is).toBe('the clause before it in the same footnote')
  expect(s[0].n_antecedent_citation_clauses).toBe(1)
  expect(s[0].antecedent_citation_clauses[0]).toBe('Acme, 931 F. Supp. 2d at 306')
})
