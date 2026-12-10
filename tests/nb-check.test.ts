// Edge cases of skills/notebook-debug/scripts/nb-check.py beyond the contract in
// tests/unhobble-run4.test.ts: cells nbclient never runs, Traceback outside stream lists,
// ordering corner cases, and inputs that must read as could-not-run (2), never 0 or 1.
import { describe, test, expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
const SCRIPT = join(import.meta.dir, '..', 'skills', 'notebook-debug', 'scripts', 'nb-check.py')

describe('nbcheck edge cases', () => {
  const dir = mkTmp('nbcheck-edge-')
  type Cell = Record<string, unknown>
  const code = (n: number | null, src: string | string[], outputs: unknown[] = []): Cell => ({
    cell_type: 'code', execution_count: n, metadata: {}, source: src, outputs,
  })
  const md = (src: string): Cell => ({ cell_type: 'markdown', metadata: {}, source: [src] })
  const write = (name: string, body: string | Uint8Array) => { const p = join(dir, name); writeFileSync(p, body); return p }
  const nb = (name: string, cells: Cell[]) =>
    write(name, JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells }, null, 1))

  // python3 exits 2 when it cannot open the script, the code the could-not-run cases assert.
  const run = (...paths: string[]) => {
    if (!existsSync(SCRIPT)) return { code: null as number | null, out: '', err: '', last: '', failures: [] as string[] }
    const r = Bun.spawnSync(['python3', SCRIPT, ...paths], { cwd: dir })
    const out = r.stdout.toString()
    const outLines = out.split('\n').filter((l) => l.trim() !== '')
    return { code: r.exitCode, out, err: r.stderr.toString(), last: outLines.at(-1) ?? '', failures: outLines.slice(0, -1) }
  }

  test('nbcheck: empty and whitespace-only code cells with no execution count pass, as nbclient skips them', () => {
    const p = nb('blank-cells.ipynb', [code(1, ['x = 1']), code(null, []), code(null, '  \n'), code(2, 'y = 2')])
    const r = run(p)
    expect(r.code).toBe(0)
    expect(r.failures).toEqual([])
    expect(r.last).toMatch(/\b4\b/)
  })

  const tracebackOutputs: [string, unknown][] = [
    ['a stream whose text is one string', { output_type: 'stream', name: 'stderr', text: 'Traceback (most recent call last):\nValueError: bad\n' }],
    ['an execute_result text/plain', { output_type: 'execute_result', execution_count: 2, metadata: {}, data: { 'text/plain': ['Traceback (most recent call last):\n', 'KeyError: 1'] } }],
    ['a display_data text/plain string', { output_type: 'display_data', metadata: {}, data: { 'text/plain': 'Traceback (most recent call last):' } }],
  ]
  for (const [what, output] of tracebackOutputs) {
    test(`nbcheck: a Traceback in ${what} exits 1 and names the notebook`, () => {
      const p = nb(`tb-${what.replace(/\W+/g, '-')}.ipynb`, [code(1, 'x = 1'), code(2, 'f()', [output])])
      const r = run(p)
      expect(r.code).toBe(1)
      expect(r.failures.length).toBe(1)
      expect(r.failures[0]).toContain(p)
    })
  }

  test('nbcheck: a repeated execution count is not strictly increasing and exits 1', () => {
    const p = nb('repeat.ipynb', [code(1, 'a'), code(2, 'b'), code(2, 'c')])
    const r = run(p)
    expect(r.code).toBe(1)
    expect(r.failures.length).toBe(1)
    expect(r.failures[0].replace(p, '')).toMatch(/\b[23]\b/)
  })

  test('nbcheck: gaps between execution counts still pass', () => {
    const r = run(nb('gaps.ipynb', [code(1, 'a'), code(3, 'b'), code(7, 'c')]))
    expect(r.code).toBe(0)
    expect(r.failures).toEqual([])
  })

  test('nbcheck: an unexecuted cell is one failure, not also an ordering failure', () => {
    const p = nb('hole.ipynb', [code(1, 'a'), code(null, 'b'), code(2, 'c')])
    const r = run(p)
    expect(r.code).toBe(1)
    expect(r.failures.length).toBe(1)
  })

  test('nbcheck: the failing cell is named by its position in the file, markdown cells included', () => {
    const p = nb('position.ipynb', [md('a'), md('b'), md('c'), code(null, 'z = 3')])
    const r = run(p)
    expect(r.code).toBe(1)
    expect(r.failures.length).toBe(1)
    expect(r.failures[0].replace(p, '')).toMatch(/\b[34]\b/)
  })

  test('nbcheck: the count line reports how many failures were found', () => {
    const p = nb('two-fails.ipynb', [code(1, 'a'), code(null, 'b'), code(null, 'c')])
    const r = run(p)
    expect(r.code).toBe(1)
    expect(r.failures.length).toBe(2)
    // 1 notebook, 3 code cells, 2 failures: 2 can only be the failure count.
    expect(r.last).toMatch(/\b2\b/)
  })

  const couldNotRun: [string, () => string][] = [
    ['a directory', () => { const d = join(dir, 'a-dir.ipynb'); mkdirSync(d); return d }],
    ['a JSON array', () => write('array.ipynb', '[]')],
    ['cells that are not a list', () => write('cells-str.ipynb', '{"nbformat": 4, "cells": "nope"}')],
    ['a cell that is not an object', () => write('cell-int.ipynb', '{"nbformat": 4, "cells": [1]}')],
    ['code-cell outputs that are not a list', () => nb('outputs-obj.ipynb', [{ cell_type: 'code', execution_count: 1, metadata: {}, source: 'x', outputs: {} }])],
    ['an execution count that is not an integer', () => nb('count-str.ipynb', [code('1' as unknown as number, 'x')])],
    ['bytes that are not UTF-8', () => write('binary.ipynb', new Uint8Array([0xff, 0xfe, 0x00, 0x7b]))],
  ]
  for (const [what, make] of couldNotRun) {
    test(`nbcheck: ${what} exits 2 (could not run), not 1, and names the path`, () => {
      const p = make()
      const r = run(p)
      expect(r.code).toBe(2)
      expect(r.out + r.err).toContain(p)
      expect(r.err).not.toContain('Traceback')
    })
  }

  test('nbcheck: no arguments exits 2 with a usage line, never a pass over nothing', () => {
    const r = run()
    expect(r.code).toBe(2)
    expect(r.out + r.err).toMatch(/usage:/i)
    expect(r.last).toMatch(/\b0\b/)
  })

  test('nbcheck: a missing path beside a clean notebook exits 2, and the clean one is still examined', () => {
    const clean = nb('beside-clean.ipynb', [code(1, 'a'), code(2, 'b'), code(3, 'c')])
    const r = run(join(dir, 'gone.ipynb'), clean)
    expect(r.code).toBe(2)
    // 1 notebook and 3 code cells examined.
    expect(r.last).toMatch(/\b1\b/)
    expect(r.last).toMatch(/\b3\b/)
  })

  // The shape `marimo export ipynb nb.py -o x.ipynb [--include-outputs]` writes (marimo 0.26.1):
  // execution_count null on every code cell and a marimo key in the notebook metadata.
  const marimoCell = (id: string, src: string[], outputs: unknown[]): Cell => ({
    cell_type: 'code', execution_count: null, id, metadata: {}, outputs, source: src,
  })
  const marimoExport = (name: string, cells: Cell[]) => write(name, JSON.stringify({
    cells,
    metadata: {
      language_info: { codemirror_mode: { name: 'ipython', version: 3 }, file_extension: '.py', mimetype: 'text/x-python', name: 'python', nbconvert_exporter: 'python', pygments_lexer: 'ipython3' },
      marimo: { marimo_version: '0.26.1' },
    },
    nbformat: 4, nbformat_minor: 5,
  }, null, 1))
  const html = (s: string) => ({ data: { 'text/html': [`<pre class='text-xs'>${s}</pre>`] }, metadata: {}, output_type: 'display_data' })
  const printed = (s: string) => ({ name: 'stdout', output_type: 'stream', text: [s] })
  const marimoCells = (withOutputs: boolean) => [
    marimoCell('Hbol', ['x = 1'], []),
    marimoCell('MJUe', ['y = x + 1\n', 'y'], withOutputs ? [html('2')] : []),
    marimoCell('vblA', ['print(x)'], withOutputs ? [printed('1\n')] : []),
  ]

  test('nbcheck: a marimo export made with --include-outputs passes although every execution_count is null', () => {
    const r = run(marimoExport('marimo-with.ipynb', marimoCells(true)))
    expect(r.code).toBe(0)
    expect(r.failures).toEqual([])
    // 1 notebook, 3 code cells, 0 failures.
    expect(r.last).toMatch(/\b1\b/)
    expect(r.last).toMatch(/\b3\b/)
    expect(r.last).toMatch(/\b0\b/)
  })

  test('nbcheck: a marimo export made without --include-outputs exits 1 with one no-output failure', () => {
    const p = marimoExport('marimo-without.ipynb', marimoCells(false))
    const r = run(p)
    expect(r.code).toBe(1)
    expect(r.failures.length).toBe(1)
    expect(r.failures[0]).toContain(p)
    expect(r.failures[0].replace(p, '')).toMatch(/output/i)
  })

  const marimoBroken: [string, unknown][] = [
    ['an error output', { ename: 'ZeroDivisionError', evalue: 'division by zero', output_type: 'error', traceback: ['Traceback (most recent call last):', '    x / 0', 'ZeroDivisionError: division by zero', ''] }],
    ['a Traceback in a stream', { name: 'stderr', output_type: 'stream', text: ['Traceback (most recent call last):\n', 'ValueError: bad\n'] }],
  ]
  for (const [what, output] of marimoBroken) {
    test(`nbcheck: a marimo export with ${what} still exits 1 and names the cell`, () => {
      const p = marimoExport(`marimo-${what.replace(/\W+/g, '-')}.ipynb`, [marimoCell('Hbol', ['x = 1'], []), marimoCell('MJUe', ['x / 0'], [output])])
      const r = run(p)
      expect(r.code).toBe(1)
      expect(r.failures.length).toBe(1)
      expect(r.failures[0]).toContain(p)
      expect(r.failures[0].replace(p, '')).toMatch(/\b[12]\b/)
    })
  }

  test('nbcheck: a missing path beside a failing notebook exits 2 and still reports the failure', () => {
    const bad = nb('beside-bad.ipynb', [code(1, 'a'), code(null, 'b')])
    const r = run(join(dir, 'gone-too.ipynb'), bad)
    expect(r.code).toBe(2)
    expect(r.failures.filter((l) => l.includes(bad)).length).toBe(1)
  })
})

// The ritual the script replaced: a numbered list whose items open with a capitalised step word.
describe('nbcheck skills', () => {
  const STEP = /^\s*\d+\.\s+(\*\*)?(EXECUTE|CHECK|VERIFY|CLAIM)\b/
  for (const rel of ['skills/notebook-debug/SKILL.md', 'skills/marimo/SKILL.md', 'skills/jupytext/SKILL.md']) {
    test(`nbcheck: ${rel} keeps no numbered capitalised-step verification list`, () => {
      const text = readFileSync(join(import.meta.dir, '..', rel), 'utf8')
      expect(text.split('\n').filter((l) => STEP.test(l))).toEqual([])
    })
  }
})
