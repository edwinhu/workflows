// Red suite for unhobbling run 4: a verification ritual becomes a command.
//   nbcheck — skills/notebook-debug/scripts/nb-check.py decides whether an executed notebook ran
//             cleanly by exit code, and the three notebook skills name it instead of a ritual.
//   ritual  — the IDENTIFY → RUN step sequence is gone from the other skills and from the
//             authoring guidance, which now teaches a phase exit as an exit code or a Jev rule.
// Byte ceilings are the sizes at commit 82cbdd4a8: every file here is loaded into context.
import { describe, test, expect } from 'bun:test'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()

const ROOT = join(import.meta.dir, '..')
const BASE = '82cbdd4a8'
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const bytes = (rel: string) => statSync(join(ROOT, rel)).size
const committed = (rel: string) => {
  const r = Bun.spawnSync(['git', 'show', `${BASE}:${rel}`], { cwd: ROOT })
  if (r.exitCode !== 0) throw new Error(`git show ${BASE}:${rel} failed: ${r.stderr.toString()}`)
  return r.stdout.toString()
}
const lines = (s: string) => s.split('\n')
/** The text from the first line matching `start` up to (not including) the first later line matching `end`. */
const span = (text: string, start: RegExp, end: RegExp) => {
  const ls = lines(text)
  const i = ls.findIndex((l) => start.test(l))
  if (i < 0) return null
  let j = ls.findIndex((l, k) => k > i && end.test(l))
  if (j < 0) j = ls.length
  return ls.slice(i, j).join('\n')
}

// ---------------------------------------------------------------------------------------------
describe('nbcheck', () => {
  const SCRIPT = join(ROOT, 'skills', 'notebook-debug', 'scripts', 'nb-check.py')
  const dir = mkTmp('nbcheck-')

  type Cell = Record<string, unknown>
  const code = (n: number | null, src: string, outputs: unknown[] = []): Cell => ({
    cell_type: 'code', execution_count: n, metadata: {}, source: [src], outputs,
  })
  const md = (src: string): Cell => ({ cell_type: 'markdown', metadata: {}, source: [src] })
  const stdout = (n: number, text: string) => ({ output_type: 'execute_result', execution_count: n, metadata: {}, data: { 'text/plain': [text] } })
  const nb = (name: string, cells: Cell[]) => {
    const p = join(dir, name)
    writeFileSync(p, JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' } }, cells,
    }, null, 1))
    return p
  }
  // One markdown cell plus three code cells: the count line must report 3 code cells, not 4 cells.
  const clean = (name: string) => nb(name, [
    md('# title'),
    code(1, 'x = 1', []),
    code(2, 'x + 1', [stdout(2, '2')]),
    code(3, 'print(x)', [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }]),
  ])

  // python3 exits 2 when it cannot open the script — the very code the could-not-run cases
  // assert — so an absent script is reported as a null exit code rather than spawned.
  const run = (...paths: string[]) => {
    if (!existsSync(SCRIPT)) return { code: null as number | null, out: '', err: `${SCRIPT} does not exist`, last: '' }
    const r = Bun.spawnSync(['python3', SCRIPT, ...paths], { cwd: dir })
    const out = r.stdout.toString()
    const err = r.stderr.toString()
    const outLines = out.split('\n').filter((l) => l.trim() !== '')
    return { code: r.exitCode as number | null, out, err, last: outLines.at(-1) ?? '' }
  }
  // Loose count-line match: the last stdout line carries the notebook and code-cell counts.
  const countLine = (last: string, notebooks: number, cells: number) => {
    expect(last).toMatch(new RegExp(`\\b${notebooks}\\b`))
    expect(last).toMatch(new RegExp(`\\b${cells}\\b`))
  }
  // A failure is one line naming the notebook and the cell index (0- or 1-based: index 2 here).
  const namesFailure = (out: string, path: string) => {
    const hit = lines(out).filter((l) => l.includes(basename(path)) && /\b[23]\b/.test(l))
    expect(hit.length).toBeGreaterThan(0)
  }

  test('nbcheck: a clean executed notebook exits 0 and ends with a count line', () => {
    const p = clean('clean.ipynb')
    const r = run(p)
    expect(r.code).toBe(0)
    countLine(r.last, 1, 3)
  })

  test('nbcheck: the count line covers every notebook and every code cell examined', () => {
    const a = clean('clean-a.ipynb')
    const b = nb('clean-b.ipynb', [code(1, 'a = 1'), code(2, 'b = 2'), md('note'), code(3, 'c = 3'), code(4, 'd = 4')])
    const r = run(a, b)
    expect(r.code).toBe(0)
    countLine(r.last, 2, 7)
  })

  test('nbcheck: an error output exits 1, names the cell, and still ends with a count line', () => {
    const p = nb('error.ipynb', [
      code(1, 'x = 1'),
      code(2, 'y = 2'),
      code(3, '1/0', [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero', traceback: ['ZeroDivisionError: division by zero'] }]),
    ])
    const r = run(p)
    expect(r.code).toBe(1)
    namesFailure(r.out, p)
    countLine(r.last, 1, 3)
  })

  test('nbcheck: a Traceback inside a stream output exits 1', () => {
    const p = nb('stream-tb.ipynb', [
      code(1, 'x = 1'),
      code(2, 'y = 2'),
      code(3, 'run()', [{ output_type: 'stream', name: 'stderr', text: ['Traceback (most recent call last):\n', '  File "<stdin>", line 1\n', 'ValueError: bad\n'] }]),
    ])
    const r = run(p)
    expect(r.code).toBe(1)
    namesFailure(r.out, p)
    countLine(r.last, 1, 3)
  })

  test('nbcheck: a code cell with source that never executed exits 1', () => {
    const p = nb('unexecuted.ipynb', [code(1, 'x = 1'), code(2, 'y = 2'), code(null, 'z = 3')])
    const r = run(p)
    expect(r.code).toBe(1)
    namesFailure(r.out, p)
    countLine(r.last, 1, 3)
  })

  test('nbcheck: execution counts out of file order exit 1', () => {
    const p = nb('out-of-order.ipynb', [code(1, 'x = 1'), code(3, 'y = 2'), code(2, 'z = 3')])
    const r = run(p)
    expect(r.code).toBe(1)
    namesFailure(r.out, p)
    countLine(r.last, 1, 3)
  })

  test('nbcheck: one failing notebook among clean ones fails the run with exit 1', () => {
    const a = clean('mixed-clean.ipynb')
    const b = nb('mixed-bad.ipynb', [code(1, 'x = 1'), code(2, 'y = 2'), code(null, 'z = 3')])
    const r = run(a, b)
    expect(r.code).toBe(1)
    countLine(r.last, 2, 6)
  })

  const couldNotRun: [string, () => string][] = [
    ['a missing file', () => join(dir, 'does-not-exist.ipynb')],
    ['an empty file', () => { const p = join(dir, 'empty.ipynb'); writeFileSync(p, ''); return p }],
    ['a file that is not JSON', () => { const p = join(dir, 'not-json.ipynb'); writeFileSync(p, 'this is not json\n'); return p }],
    ['JSON that is not a notebook', () => { const p = join(dir, 'not-notebook.ipynb'); writeFileSync(p, '{"foo": 1}\n'); return p }],
  ]
  for (const [what, make] of couldNotRun) {
    test(`nbcheck: ${what} exits 2 (could not run), never 0, and names the path`, () => {
      const p = make()
      const r = run(p)
      expect(r.code).toBe(2)
      expect(r.out + r.err).toContain(basename(p))
      expect(r.last).toMatch(/\d/)
    })
  }

  // --- the three notebook skills ---------------------------------------------------------------
  const SKILLS: Record<string, number> = {
    'skills/notebook-debug/SKILL.md': 8353,
    'skills/marimo/SKILL.md': 21853,
    'skills/jupytext/SKILL.md': 10387,
  }
  // The commands that PRODUCE the executed notebook stay exactly as they are.
  const PRODUCERS: Record<string, string[]> = {
    'skills/notebook-debug/SKILL.md': [
      'marimo export ipynb notebook.py -o __marimo__/notebook.ipynb --include-outputs',
      'jupytext --to notebook --output - script.py | papermill - output.ipynb',
      'papermill input.ipynb output.ipynb',
    ],
    'skills/marimo/SKILL.md': [
      'marimo check notebook.py',
      'marimo export ipynb notebook.py -o __marimo__/notebook.ipynb --include-outputs',
    ],
    'skills/jupytext/SKILL.md': [
      'jupytext --to notebook --output - script.py | papermill - output.ipynb',
    ],
  }
  const PLUGIN_PATH = '${CLAUDE_PLUGIN_ROOT}/skills/notebook-debug/scripts/nb-check.py'
  const OWN_PATH = '${CLAUDE_SKILL_DIR}/scripts/nb-check.py'

  for (const [rel, ceiling] of Object.entries(SKILLS)) {
    test(`nbcheck: ${rel} names the nb-check script by its path`, () => {
      const accepted = rel.startsWith('skills/notebook-debug/') ? [PLUGIN_PATH, OWN_PATH] : [PLUGIN_PATH]
      const naming = lines(read(rel)).filter((l) => accepted.some((a) => l.includes(a)))
      expect(naming.length, `${rel} has no line naming ${accepted.join(' or ')}`).toBeGreaterThan(0)
    })

    test(`nbcheck: ${rel} has no heading that starts with Gate Function`, () => {
      expect(lines(read(rel)).filter((l) => /^#+\s+Gate Function/.test(l))).toEqual([])
    })

    test(`nbcheck: ${rel} drops the checkbox items the script decides`, () => {
      const decided = lines(read(rel)).filter((l) => /^\s*- \[[ x]\]/.test(l) && /traceback|execution_count|error count|\bclaim\b/i.test(l))
      expect(decided).toEqual([])
    })

    test(`nbcheck: ${rel} keeps the commands that produce the executed notebook`, () => {
      const t = read(rel)
      expect(PRODUCERS[rel].filter((cmd) => !t.includes(cmd))).toEqual([])
    })

    test(`nbcheck: ${rel} is no larger than ${ceiling} bytes`, () => {
      expect(bytes(rel)).toBeLessThanOrEqual(ceiling)
    })
  }
})

// ---------------------------------------------------------------------------------------------
describe('ritual', () => {
  const FILES: Record<string, number> = {
    'skills/bluebook/SKILL.md': 18261,
    'skills/law-econ-docx/SKILL.md': 17085,
    '.claude/CLAUDE.md': 13044,
    'references/enforcement-checklist.md': 20693,
    'references/creator-anti-patterns.md': 4261,
    'PHILOSOPHY.md': 35587,
  }
  // The step sequence in either shape it takes today: IDENTIFY then RUN on one line
  // (.claude/CLAUDE.md row, law-econ-docx), or numbered lines opening 1. IDENTIFY, 2. LOCATE|RUN
  // (bluebook's fenced block, the enforcement-checklist template).
  const ONE_LINE = /IDENTIFY\b[^\n]*\bRUN\b/
  const NUMBERED = /^\s*1\.\s*IDENTIFY\b[^\n]*\n\s*2\.\s*(?:RUN|LOCATE)\b/m

  for (const [rel, ceiling] of Object.entries(FILES)) {
    test(`ritual: ${rel} carries no IDENTIFY → RUN step sequence`, () => {
      const t = read(rel)
      expect(lines(t).filter((l) => ONE_LINE.test(l))).toEqual([])
      expect(t.match(NUMBERED)?.[0] ?? null).toBeNull()
    })

    test(`ritual: ${rel} is no larger than ${ceiling} bytes`, () => {
      expect(bytes(rel)).toBeLessThanOrEqual(ceiling)
    })
  }

  test('ritual: bluebook has no heading The Gate Function', () => {
    expect(lines(read('skills/bluebook/SKILL.md')).filter((l) => /^#+\s+The Gate Function/.test(l))).toEqual([])
  })

  test('ritual: law-econ-docx keeps its numbered verification commands untouched', () => {
    const rel = 'skills/law-econ-docx/SKILL.md'
    const kept = span(committed(rel), /^1\. Render:/, /^\*\*`pandoc` exiting 0/)
    expect(kept).not.toBeNull()
    expect(read(rel).includes(kept!.trimEnd()), 'the numbered Render…report steps changed').toBe(true)
  })

  const ROW = /^\| \*\*Gate Functions\*\* \|/
  const row = () => lines(read('.claude/CLAUDE.md')).find((l) => ROW.test(l))

  test('ritual: the CLAUDE.md Gate Functions row says an exit code decides and a judgement is a Jev rule', () => {
    const r = row()
    expect(r).toBeDefined()
    expect(r!).toMatch(/exit code/i)
    expect(r!).toMatch(/\bJev\b/)
  })

  test('ritual: the CLAUDE.md Gate Functions row is no longer than the 99-byte row it replaces', () => {
    const r = row()
    expect(r).toBeDefined()
    expect(Buffer.byteLength(r!, 'utf8')).toBeLessThanOrEqual(99)
  })

  const CHECKLIST = 'references/enforcement-checklist.md'
  const section4 = (text: string) => span(text, /^### 4\. Gate Functions/, /^### 5\./)

  test('ritual: enforcement-checklist section 4 says an exit code decides and a judgement is a Jev rule', () => {
    const s = section4(read(CHECKLIST))
    expect(s).not.toBeNull()
    expect(s!).toMatch(/exit code/i)
    expect(s!).toMatch(/\bJev\b/)
  })

  test('ritual: enforcement-checklist section 4 keeps the Prerequisites template and the key insight line', () => {
    const s = section4(read(CHECKLIST))
    expect(s).not.toBeNull()
    const was = section4(committed(CHECKLIST))!
    const prereq = span(was, /^## Prerequisites$/, /^\s*$/)
    const insight = lines(was).find((l) => l.startsWith('**Key insight:** Gates must be *programmatically verifiable*'))
    expect(prereq).not.toBeNull()
    expect(insight).toBeDefined()
    expect(s!.includes(prereq!), 'Prerequisites template changed').toBe(true)
    expect(s!.includes(insight!), 'key insight line changed').toBe(true)
  })

  test('ritual: the hook-output validity paragraph of the enforcement checklist is byte-identical', () => {
    const para = (text: string) => span(text, /^\*\*If the gate is a HOOK/, /^---$/)
    const was = para(committed(CHECKLIST))
    expect(was).not.toBeNull()
    expect(was!.length).toBeGreaterThan(500)
    expect(para(read(CHECKLIST))).toBe(was)
  })

  test('ritual: PHILOSOPHY.md defines Gate Functions as an exit code or a Jev rule, not multi-step verification', () => {
    const def = lines(read('PHILOSOPHY.md')).filter((l) => /\*\*Gate Functions?\*\*/.test(l))
    expect(def.length).toBe(1)
    expect(def[0]).not.toMatch(/multi-step/i)
    expect(def[0]).toMatch(/exit code/i)
    expect(def[0]).toMatch(/\bJev\b/)
  })

  test('ritual: creator-anti-patterns answers a skipped step with an exit code or a Jev rule, not a Gate Function ritual', () => {
    const ls = lines(read('references/creator-anti-patterns.md'))
    expect(ls.filter((l) => /skipped a step/i.test(l) && /Gate Function/.test(l) && !/exit code/i.test(l))).toEqual([])
    expect(ls.filter((l) => /exit code/i.test(l) && /\bJev\b/.test(l)).length).toBeGreaterThan(0)
  })
})
