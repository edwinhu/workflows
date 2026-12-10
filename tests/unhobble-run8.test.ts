/**
 * Migration contract for three test files that stalled the suite: a synchronous bash spawn blocks the
 * worker's event loop and, under bun 1.4, the child's exit is sometimes missed (tests/helpers/async-spawn.ts).
 * Each file must spawn bash through the awaited spawnAsync helper while keeping its tests and assertions.
 *
 * Source-level only: the files are read and scanned, never run. Test and expect counts are compared with
 * the same file at HEAD (git show), so they guard against a migration that drops or weakens a test.
 * converge-check.test.ts, already migrated, is the positive control; an inline fixture is the negative one.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run8.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
const HELPER = realpathSync(join(ROOT, 'tests', 'helpers', 'async-spawn.ts'))
const FILES = [
  'skills/dev/scripts/check.test.ts',
  'skills/work/scripts/work-checks-plan-cited.test.ts',
  'skills/work/scripts/work-budget.test.ts',
]
const CONTROL = 'skills/work/scripts/converge-check.test.ts'

// ------------------------------------------------------------------ source views

/**
 * Two views of a source, each the same length with newlines kept, so an index maps to the same line:
 * `code` has comments blanked; `bare` also blanks the contents of string, template and regex literals
 * (a template's `${...}` expressions stay code), so prose and fixture text cannot match a code pattern.
 */
function views(src: string): { code: string; bare: string } {
  const code = src.split(''), bare = src.split('')
  const blank = (arr: string[], a: number, b: number) => { for (let k = a; k < b; k++) if (arr[k] !== '\n') arr[k] = ' ' }
  const KW = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await'])
  const regexAllowed = (i: number) => {
    let k = i - 1
    while (k >= 0 && /\s/.test(code[k])) k--
    if (k < 0) return true
    const p = code[k]
    if (/[\w$]/.test(p)) {
      let s = k
      while (s > 0 && /[\w$]/.test(code[s - 1])) s--
      return KW.has(code.slice(s, k + 1).join(''))
    }
    return !/[)\]'"`]/.test(p)
  }
  const tplStack: number[] = []
  let depth = 0
  const n = src.length
  // Scan template text from i; returns the index to resume code at (after the closing ` or the ${).
  const template = (i: number): number => {
    const start = i
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === '`') { blank(bare, start, i); return i + 1 }
      if (src[i] === '$' && src[i + 1] === '{') { blank(bare, start, i); tplStack.push(depth); return i + 2 }
      i++
    }
    blank(bare, start, n)
    return n
  }
  let i = 0
  while (i < n) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      const j = src.indexOf('\n', i) < 0 ? n : src.indexOf('\n', i)
      blank(code, i, j); blank(bare, i, j); i = j; continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2), j = e < 0 ? n : e + 2
      blank(code, i, j); blank(bare, i, j); i = j; continue
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
      blank(bare, i + 1, Math.min(j, n)); i = j + 1; continue
    }
    if (c === '`') { i = template(i + 1); continue }
    if (c === '/' && regexAllowed(i)) {
      let j = i + 1, cls = false
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '[') cls = true
        else if (src[j] === ']') cls = false
        else if (src[j] === '/' && !cls) break
        j++
      }
      blank(bare, i + 1, j); i = j + 1
      while (i < n && /[a-z]/.test(src[i])) i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      if (tplStack.length && tplStack[tplStack.length - 1] === depth) { tplStack.pop(); i = template(i + 1); continue }
      depth--
    }
    i++
  }
  return { code: code.join(''), bare: bare.join('') }
}

const lineOf = (s: string, idx: number) => s.slice(0, idx).split('\n').length
const lineText = (src: string, line: number) => src.split('\n')[line - 1].trim()
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

function readAtHead(rel: string): string {
  const r = Bun.spawnSync(['git', '-C', ROOT, 'show', `HEAD:${rel}`], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
  if (r.exitCode !== 0) throw new Error(`git show HEAD:${rel} failed (exit ${r.exitCode}): ${r.stderr.toString()}`)
  return r.stdout.toString()
}

// ------------------------------------------------------------------ the checks

/** Lines holding a spawnSync / Bun.spawnSync call whose command is bash (a string, or a const bound to one). */
function syncBashSpawns(src: string): string[] {
  const { code } = views(src)
  const bashConsts = new Set([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])(?:[^'"`\n]*\/)?bash\2/g)].map(m => m[1]))
  const hits: string[] = []
  for (const m of code.matchAll(/\bspawnSync\s*\(\s*(?:\[\s*)?(?:(['"`])(?:[^'"`\n]*\/)?bash\1|([A-Za-z_$][\w$]*)\b)/g)) {
    if (m[2] !== undefined && !bashConsts.has(m[2])) continue
    const line = lineOf(code, m.index!)
    hits.push(`line ${line}: ${lineText(src, line)}`)
  }
  return hits
}

/** The resolved real paths of every module this file imports spawnAsync from. */
function spawnAsyncImports(absFile: string, src: string): string[] {
  const { code } = views(src)
  const out: string[] = []
  for (const m of code.matchAll(/\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"]+)\3/g)) {
    if (m[1]) continue
    const names = m[2].split(',').map(s => s.trim()).filter(s => !s.startsWith('type '))
    if (!names.some(s => /^spawnAsync(?:\s+as\s+[\w$]+)?$/.test(s))) continue
    const base = resolve(dirname(absFile), m[4])
    const hit = [base, `${base}.ts`, join(base, 'index.ts')].find(p => existsSync(p))
    out.push(hit ? realpathSync(hit) : `${m[4]} (unresolved)`)
  }
  return out
}

/** test( / it( at the start of a statement, with any .each/.if/... chain before the call. */
const testDecls = (src: string) => [...views(src).bare.matchAll(/(?:^|[;{}])[ \t]*(?:test|it)(?:\s*\.\s*[A-Za-z]+)*\s*\(/gm)].length
const expectCalls = (src: string) => [...views(src).bare.matchAll(/(?<![\w$.])expect\s*\(/g)].length
const SKIP_RE = new RegExp(String.raw`\b(?:test|it|describe)\s*\.\s*(?:skip|todo|only)(?:If)?\b|\.\s*${'on' + 'ly'}\b`, 'g')
function skipsOrFocus(src: string): string[] {
  const { bare } = views(src)
  return [...bare.matchAll(SKIP_RE)].map(m => { const l = lineOf(bare, m.index!); return `line ${l}: ${lineText(src, l)}` })
}

/** Module-level async functions: `async function f` and `const f = async ...` starting at column 0. */
function asyncHelpers(src: string): string[] {
  const { bare } = views(src)
  const names = new Set<string>()
  for (const m of bare.matchAll(/^(?:export\s+)?async\s+function\s*\*?\s*([A-Za-z_$][\w$]*)/gm)) names.add(m[1])
  for (const m of bare.matchAll(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=\s*async\b/gm)) names.add(m[1])
  return [...names]
}

const awaitedBefore = (before: string) => /(?:^|[^\w$])(?:await|return)$/.test(before.replace(/[\s(]+$/, ''))

/**
 * Calls of spawnAsync or of a module-level async helper that are neither preceded by await/return
 * (whitespace and opening parentheses allowed between) nor inside an awaited or returned Promise.all(...).
 */
function unawaitedCalls(src: string): string[] {
  const { bare } = views(src)
  const names = ['spawnAsync', ...asyncHelpers(src)]
  const bad: string[] = []
  for (const name of new Set(names)) {
    const esc = name.replace(/\$/g, '\\$')
    for (const m of bare.matchAll(new RegExp(`(?<![\\w$.])${esc}\\s*(?:<[^<>()]*>)?\\s*\\(`, 'g'))) {
      const before = bare.slice(0, m.index!)
      if (/\bfunction\s*\*?\s*$/.test(before)) continue
      if (awaitedBefore(before)) continue
      let ok = false
      for (let k = m.index! - 1, d = 0; k >= 0 && !ok; k--) {
        if (bare[k] === ')') d++
        else if (bare[k] === '(') {
          if (d > 0) { d--; continue }
          const pa = /Promise\s*\.\s*all(?:Settled)?\s*$/.exec(bare.slice(0, k))
          if (pa && awaitedBefore(bare.slice(0, pa.index))) ok = true
        }
      }
      if (ok) continue
      const l = lineOf(bare, m.index!)
      bad.push(`line ${l}: ${name}(…) not awaited — ${lineText(src, l)}`)
    }
  }
  return bad.sort((a, b) => Number(a.split(/[ :]/)[1]) - Number(b.split(/[ :]/)[1]))
}

// ------------------------------------------------------------------ the contract

describe('migration', () => {
  for (const rel of FILES) {
    const abs = join(ROOT, rel)

    test(`${rel}: no synchronous spawn has bash as its command`, () => {
      const hits = syncBashSpawns(read(rel))
      expect(hits, `${rel} still spawns bash synchronously; use await spawnAsync('bash', …):\n${hits.join('\n')}`).toEqual([])
    })

    test(`${rel}: imports spawnAsync from tests/helpers/async-spawn.ts`, () => {
      const from = spawnAsyncImports(abs, read(rel))
      expect(from, `${rel} must import { spawnAsync } from the helper at ${HELPER}; found imports of it from: ${JSON.stringify(from)}`).toContain(HELPER)
    })

    test(`${rel}: same number of test declarations as at HEAD, none skipped, todo or focused`, () => {
      const now = read(rel), head = readAtHead(rel)
      const skips = skipsOrFocus(now)
      expect(skips, `${rel} skips, todos or focuses a test:\n${skips.join('\n')}`).toEqual([])
      expect(testDecls(now), `${rel}: test declarations now vs ${testDecls(head)} at HEAD`).toBe(testDecls(head))
    })

    test(`${rel}: no fewer expect( calls than at HEAD`, () => {
      const now = expectCalls(read(rel)), head = expectCalls(readAtHead(rel))
      expect(now, `${rel}: ${now} expect( calls now, ${head} at HEAD`).toBeGreaterThanOrEqual(head)
    })

    test(`${rel}: every spawnAsync and async-helper call is awaited or returned`, () => {
      const bad = unawaitedCalls(read(rel))
      expect(bad, `${rel} has calls whose promise nobody awaits:\n${bad.join('\n')}`).toEqual([])
    })
  }

  test(`positive control: ${CONTROL}, already migrated, passes the no-sync-bash, import and awaited-call checks`, () => {
    const src = read(CONTROL)
    expect(syncBashSpawns(src)).toEqual([])
    expect(spawnAsyncImports(join(ROOT, CONTROL), src)).toContain(HELPER)
    expect(asyncHelpers(src).sort()).toEqual(['json', 'run'])
    expect(unawaitedCalls(src)).toEqual([])
  })

  test('negative control: the checks catch planted violations and ignore comments, strings and git spawns', () => {
    const fixture = [
      `import { spawnSync } from 'node:child_process'`, // 1
      `import { spawnAsync } from './elsewhere.ts'`, // 2
      `// spawnSync('bash', ['-c', 'true']) in a comment`, // 3
      `const a = spawnSync('bash', ['-c', 'true'])`, // 4
      `const b = Bun.spawnSync(["bash", "-c", "true"])`, // 5
      `const g = spawnSync('git', ['status'])`, // 6
      `async function go() { return 1 }`, // 7
      `const h = async () => 2`, // 8
      `const note = "go() and h() in a string"`, // 9
      `test('x', async () => {`, // 10
      `  const p = go()`, // 11
      `  const q = await go()`, // 12
      `  h()`, // 13
      `  await Promise.all([go(), h()])`, // 14
      `  Promise.all([go()])`, // 15
      `  const r = spawnAsync('bash', [], { timeout: 1 })`, // 16
      `  expect((await h())).toBe(2)`, // 17
      `})`, // 18
    ].join('\n')
    expect(syncBashSpawns(fixture).map(s => s.split(':')[0])).toEqual(['line 4', 'line 5'])
    expect(spawnAsyncImports(join(ROOT, 'tests', 'x.test.ts'), fixture)).not.toContain(HELPER)
    expect(asyncHelpers(fixture).sort()).toEqual(['go', 'h'])
    expect(unawaitedCalls(fixture).map(s => s.split(':')[0])).toEqual(['line 11', 'line 13', 'line 15', 'line 16'])
    expect(testDecls(fixture)).toBe(1)
    expect(expectCalls(fixture)).toBe(1)
  })
})
