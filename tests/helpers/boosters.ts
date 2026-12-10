/**
 * Shared scanner for unhobble run 16: all-caps booster words in the body text of skills, references,
 * rules and agents, plus the in-file anchor check and the HEAD readers the run 16 suites compare with.
 *
 * Scope: skills/*\/SKILL.md, each skill's references/**\/*.md and rules/**\/*.md, the repo's
 * references/**\/*.md and user-agents/**\/*.md. Markdown under any scripts/ directory is out of scope,
 * and so is a skill directory that is a symlink (docx, pdf, pptx, xlsx point into a vendored
 * submodule this repo does not edit, and may not be checked out).
 * So is any path inside a submodule .gitmodules lists: another repository's files, not this repo's to fix.
 *
 * Exempt, and so never a hit: YAML frontmatter, fenced code blocks, inline code spans, headings that
 * contain "Iron Law" (any case), and the word CRITICAL as a finding severity in the files
 * CRITICAL_SEVERITY_EXEMPT names. Stripping blanks the exempt text in place, so line numbers hold.
 *
 * Anchors: every `](#slug)` link outside code must resolve to a heading of the same file under GitHub
 * slug rules, or to an explicit `<a name|id="...">`. Fifteen anchors were already broken at the run 16
 * baseline (a heading renamed or never written, or, in jupytext's formats.md, headings swallowed by an
 * unbalanced fence); KNOWN_BROKEN_ANCHORS exempts exactly those, by file and slug, and no other.
 *
 * Descriptions: one SKILL.md frontmatter was already invalid YAML at the run 16 baseline (an unquoted
 * description holding `ROUTING: to`), in a file no run 16 task may edit; KNOWN_UNPARSABLE_FRONTMATTER
 * exempts exactly that one from the parse check, and descriptionValue still measures its length.
 *
 * Used by: tests/unhobble-run16-boosters-data.test.ts, tests/unhobble-run16-boosters-core.test.ts,
 * tests/unhobble-run16-descriptions.test.ts.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

export const ROOT = dirname(dirname(import.meta.dir))

export const BOOSTER_WORDS = ['ALWAYS', 'NEVER', 'MUST', 'CRITICAL', 'IMPORTANT'] as const
const BOOSTER_RE = /\b(ALWAYS|NEVER|MUST|CRITICAL|IMPORTANT)\b/g

/** Where CRITICAL names a finding severity: the word is not a hit in these (prefix `/` = directory). */
export const CRITICAL_SEVERITY_EXEMPT = [
  'skills/work/',
  'skills/workflow-creator/SKILL.md',
  'skills/writing/references/writing-checks.md',
]

/** T2's writablePaths in the run 16 plan: the data group. */
export const DATA_GROUP_PATHS = [
  'skills/wrds/SKILL.md',
  'skills/wrds/references/',
  'skills/edgar/references/',
  'skills/lseg-data/references/',
  'skills/ds/references/',
  'skills/ds/rules/',
  'skills/dewey/SKILL.md',
  'skills/hpc/SKILL.md',
  'skills/data-context/SKILL.md',
  'skills/bib-manage/SKILL.md',
]

/** The four skills whose descriptions T1 shortens. */
export const SHORTENED_SKILLS = ['docx-repair', 'pincite', 'docx-typst', 'writing-general'] as const

/** Pre-existing broken in-file anchors at the run 16 baseline, `file#slug`, exempted by name. */
export const KNOWN_BROKEN_ANCHORS: string[] = [
  'skills/jupytext/references/formats.md#myst-markdown-format',
  'skills/jupytext/references/formats.md#r-markdown-format',
  'skills/jupytext/references/formats.md#quarto-format',
  'skills/jupytext/references/formats.md#format-specification-syntax',
  'skills/jupytext/references/formats.md#cell-metadata',
  'skills/wrds/references/lpc-dealscan.md#tables',
  'skills/wrds/references/lpc-dealscan.md#dealscanfacility-key-columns',
  'skills/wrds/references/lpc-dealscan.md#dealscanpackage-key-columns',
  'skills/wrds/references/lpc-dealscan.md#dealscancompany-key-columns',
  'skills/wrds/references/lpc-dealscan.md#dealscanlendershares-key-columns',
  'skills/wrds/references/lpc-dealscan.md#dealscandealscan-flat-table-key-columns',
  'skills/wrds/references/lpc-dealscan.md#using-the-flat-table-for-recent-data-2021',
  'skills/wrds/references/postgres-vs-sas.md#code-examples-same-task-both-approaches',
  'skills/wrds/references/sdc-issuances.md#rule-144a-equity-offerings',
  'skills/wrds/references/sdc-issuances.md#canonical-query-patterns',
]

/** Frontmatter already invalid YAML at the run 16 baseline, exempted from the parse check by name. */
export const KNOWN_UNPARSABLE_FRONTMATTER = ['skills/ai-anti-patterns/SKILL.md']

/** `rel` (repo-relative, `/`-separated) falls under one of `paths` (a trailing `/` marks a directory). */
export function underAny(rel: string, paths: readonly string[]): boolean {
  return paths.some(p => (p.endsWith('/') ? rel.startsWith(p) : rel === p))
}

export const inDataGroup = (rel: string) => underAny(rel, DATA_GROUP_PATHS)

/** Repo-relative paths of the submodules .gitmodules lists. */
export function submodulePaths(): string[] {
  const f = join(ROOT, '.gitmodules')
  if (!existsSync(f)) return []
  return [...readFileSync(f, 'utf8').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map(m => m[1].replace(/\/+$/, ''))
}

/** `rel` is a submodule's path or lies inside one. */
export function inSubmodule(rel: string, subs: readonly string[] = submodulePaths()): boolean {
  return subs.some(p => rel === p || rel.startsWith(`${p}/`))
}

const toRel = (abs: string) => relative(ROOT, abs).split(sep).join('/')

function walkMd(dir: string, out: string[]) {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'scripts' || e.name === 'node_modules') continue
      walkMd(p, out)
    } else if (e.isFile() && e.name.endsWith('.md')) out.push(p)
  }
}

/** Every in-scope markdown file, repo-relative, sorted. */
export function scopeFiles(): string[] {
  const abs: string[] = []
  const skills = join(ROOT, 'skills')
  for (const name of ownSkillDirs()) {
    const dir = join(skills, name)
    const skill = join(dir, 'SKILL.md')
    if (existsSync(skill)) abs.push(skill)
    walkMd(join(dir, 'references'), abs)
    walkMd(join(dir, 'rules'), abs)
  }
  walkMd(join(ROOT, 'references'), abs)
  walkMd(join(ROOT, 'user-agents'), abs)
  const subs = submodulePaths()
  return [...new Set(abs.map(toRel))]
    .filter(r => !r.split('/').includes('scripts') && !inSubmodule(r, subs))
    .sort()
}

/** This repo's own skill directories: real directories under skills/, symlinks and submodules excluded. */
export function ownSkillDirs(): string[] {
  const subs = submodulePaths()
  return readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
    .filter(e => e.isDirectory() && !inSubmodule(`skills/${e.name}`, subs))
    .map(e => e.name)
    .sort()
}

/** Skills whose SKILL.md this repo owns. */
export const ownSkills = () => ownSkillDirs().filter(n => existsSync(join(ROOT, 'skills', n, 'SKILL.md')))

/** Every skill directory name under skills/, symlinked ones included, whether or not checked out. */
export function skillNames(): string[] {
  return readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
    .filter(e => e.isDirectory() || e.isSymbolicLink())
    .map(e => e.name)
    .sort()
}

// ------------------------------------------------------------------------------------------ stripping

/** Line index range [start, end] of the leading YAML frontmatter, or null. */
export function frontmatterRange(lines: string[]): [number, number] | null {
  if (lines[0]?.trimEnd() !== '---') return null
  for (let i = 1; i < lines.length; i++) if (lines[i].trimEnd() === '---') return [0, i]
  return null
}

/** Per line: true when the line is part of a fenced code block (fence lines included). */
export function fencedMask(lines: string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false)
  let open: { ch: string; len: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i])
    if (open) {
      mask[i] = true
      if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') open = null
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      mask[i] = true
      open = { ch: m[1][0], len: m[1].length }
    }
  }
  return mask
}

/** Blanks inline code spans (a run of N backticks up to the next run of exactly N) on one line. */
export function stripInlineCode(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') { out += line[i++]; continue }
    let n = 0
    while (line[i + n] === '`') n++
    let j = i + n
    let close = -1
    while (j < line.length) {
      if (line[j] === '`') {
        let k = 0
        while (line[j + k] === '`') k++
        if (k === n) { close = j; break }
        j += k
      } else j++
    }
    if (close < 0) { out += line.slice(i, i + n); i += n; continue }
    out += ' '.repeat(close + n - i)
    i = close + n
  }
  return out
}

const HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/

/** Body text of `src` with every exemption blanked in place; same line count as `src`. */
export function bodyLines(src: string): string[] {
  const lines = src.split('\n')
  const fm = frontmatterRange(lines)
  const fenced = fencedMask(lines)
  return lines.map((l, i) => {
    if (fm && i >= fm[0] && i <= fm[1]) return ''
    if (fenced[i]) return ''
    if (HEADING_RE.test(l) && /iron law/i.test(l)) return ''
    return stripInlineCode(l)
  })
}

// ---------------------------------------------------------------------------------------------- hits

export interface Hit { file: string; line: number; word: string }

export function fileHits(rel: string, src = readFileSync(join(ROOT, rel), 'utf8')): Hit[] {
  const critExempt = underAny(rel, CRITICAL_SEVERITY_EXEMPT)
  const hits: Hit[] = []
  bodyLines(src).forEach((l, i) => {
    for (const m of l.matchAll(BOOSTER_RE)) {
      if (m[1] === 'CRITICAL' && critExempt) continue
      hits.push({ file: rel, line: i + 1, word: m[1] })
    }
  })
  return hits
}

/** Every booster hit across `files` (default: the whole scope). */
export function boosterHits(files: string[] = scopeFiles()): Hit[] {
  return files.flatMap(f => fileHits(f))
}

/** A failure message naming at most `cap` hits as file:line WORD, plus the totals. */
export function formatHits(hits: Hit[], cap = 40): string {
  const files = new Set(hits.map(h => h.file)).size
  const shown = hits.slice(0, cap).map(h => `  ${h.file}:${h.line} ${h.word}`)
  const more = hits.length > cap ? [`  ... and ${hits.length - cap} more`] : []
  return [`${hits.length} all-caps booster hit(s) in ${files} file(s):`, ...shown, ...more].join('\n')
}

// ------------------------------------------------------------------------------------------- anchors

/** GitHub's heading slug: lower-case, punctuation dropped, each space a hyphen. */
export function githubSlug(heading: string): string {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // links and images keep their text
    .replace(/<\/?[A-Za-z][^>]*>/g, '') // HTML tags
    .replace(/`/g, '')
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

/** Every anchor target of a file: heading slugs (with GitHub's -1, -2 de-duplication) and <a name|id>. */
export function anchorTargets(src: string): Set<string> {
  const lines = src.split('\n')
  const fm = frontmatterRange(lines)
  const fenced = fencedMask(lines)
  const seen = new Map<string, number>()
  const targets = new Set<string>()
  lines.forEach((l, i) => {
    if ((fm && i >= fm[0] && i <= fm[1]) || fenced[i]) return
    const h = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+\s*)?$/.exec(l)
    if (h) {
      const base = githubSlug(h[1])
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      targets.add(n === 0 ? base : `${base}-${n}`)
    }
    for (const a of l.matchAll(/<a\s[^>]*?(?:name|id)\s*=\s*["']([^"']+)["']/gi)) targets.add(a[1])
  })
  return targets
}

export interface BrokenAnchor { file: string; line: number; slug: string }

/** In-file `](#slug)` links outside code that resolve to no heading of the file. */
export function brokenAnchors(rel: string, src = readFileSync(join(ROOT, rel), 'utf8')): BrokenAnchor[] {
  const targets = anchorTargets(src)
  const lines = src.split('\n')
  const fm = frontmatterRange(lines)
  const fenced = fencedMask(lines)
  const out: BrokenAnchor[] = []
  lines.forEach((l, i) => {
    if ((fm && i >= fm[0] && i <= fm[1]) || fenced[i]) return
    for (const m of stripInlineCode(l).matchAll(/\]\(#([^)\s]*)\)/g)) {
      let slug = m[1]
      try { slug = decodeURIComponent(slug) } catch {}
      if (targets.has(slug) || targets.has(slug.toLowerCase())) continue
      if (KNOWN_BROKEN_ANCHORS.includes(`${rel}#${m[1]}`)) continue
      out.push({ file: rel, line: i + 1, slug: m[1] })
    }
  })
  return out
}

export function formatAnchors(broken: BrokenAnchor[], cap = 40): string {
  const shown = broken.slice(0, cap).map(b => `  ${b.file}:${b.line} #${b.slug}`)
  const more = broken.length > cap ? [`  ... and ${broken.length - cap} more`] : []
  return [`${broken.length} in-file anchor(s) resolve to no heading:`, ...shown, ...more].join('\n')
}

// ---------------------------------------------------------------------------------------- HEAD reads

/** File contents at git HEAD for each repo-relative path; null when the path is absent at HEAD. */
export function headFiles(rels: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>()
  if (rels.length === 0) return out
  const r = spawnSync('git', ['cat-file', '--batch'], {
    cwd: ROOT,
    input: rels.map(p => `HEAD:${p}`).join('\n') + '\n',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.status !== 0) throw new Error(`git cat-file --batch failed: ${r.stderr?.toString()}`)
  const buf = r.stdout as Buffer
  let pos = 0
  for (const rel of rels) {
    const nl = buf.indexOf(0x0a, pos)
    const header = buf.subarray(pos, nl).toString('utf8')
    pos = nl + 1
    if (header.endsWith(' missing') || header.endsWith(' ambiguous')) { out.set(rel, null); continue }
    const size = Number(header.split(' ')[2])
    out.set(rel, buf.subarray(pos, pos + size).toString('utf8'))
    pos += size + 1
  }
  return out
}

// -------------------------------------------------------------------------------------- frontmatter

export function frontmatterText(src: string): string | null {
  const lines = src.split('\n')
  const fm = frontmatterRange(lines)
  return fm ? lines.slice(fm[0] + 1, fm[1]).join('\n') : null
}

/** The raw source text of the frontmatter `description:` field (key line plus continuation lines). */
export function rawDescription(src: string): string | null {
  const fm = frontmatterText(src)
  if (fm === null) return null
  const lines = fm.split('\n')
  const at = lines.findIndex(l => /^description\s*:/.test(l))
  if (at < 0) return null
  let end = at + 1
  while (end < lines.length && !/^[A-Za-z0-9_-]+\s*:/.test(lines[end])) end++
  return lines.slice(at, end).join('\n')
}

/** The parsed frontmatter `description` value; throws when the frontmatter is not valid YAML. */
export function parsedDescription(src: string): unknown {
  const fm = frontmatterText(src)
  if (fm === null) return undefined
  return (Bun.YAML.parse(fm) as Record<string, unknown> | null)?.description
}

/**
 * The description value: parsed YAML, or for a KNOWN_UNPARSABLE_FRONTMATTER file whose YAML fails, the
 * raw text after `description:` with continuation lines folded. Any other parse failure throws.
 */
export function descriptionValue(rel: string, src: string): unknown {
  try {
    return parsedDescription(src)
  } catch (e) {
    if (!KNOWN_UNPARSABLE_FRONTMATTER.includes(rel)) throw e
    const raw = rawDescription(src)
    return raw === null ? undefined : raw.replace(/^description\s*:\s*/, '').replace(/\s*\n\s*/g, ' ').trim()
  }
}

/** Fenced code blocks of a file, each as its exact source text (fence lines included). */
export function fencedBlocks(src: string): string[] {
  const lines = src.split('\n')
  const mask = fencedMask(lines)
  const blocks: string[] = []
  let cur: string[] | null = null
  let fenceCh = ''
  let fenceLen = 0
  lines.forEach((l, i) => {
    if (!mask[i]) { if (cur) { blocks.push(cur.join('\n')); cur = null } return }
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(l)
    if (!cur) { cur = [l]; fenceCh = m![1][0]; fenceLen = m![1].length; return }
    cur.push(l)
    if (m && m[1][0] === fenceCh && m[1].length >= fenceLen && m[2].trim() === '') {
      blocks.push(cur.join('\n'))
      cur = null
    }
  })
  if (cur) blocks.push((cur as string[]).join('\n'))
  return blocks
}

// ------------------------------------------------------------------------------------- descriptions

/** Quoted phrases in a description value: '...' or "..." opened after a space or bracket. */
export function quotedPhrases(desc: string): string[] {
  const out: string[] = []
  for (const re of [/(?<=^|[\s(\[])'(.+?)'(?=[\s,;.:)\]]|$)/g, /(?<=^|[\s(\[])"(.+?)"(?=[\s,;.:)\]]|$)/g, /“(.+?)”/g]) {
    for (const m of desc.matchAll(re)) out.push(m[1])
  }
  return out
}

/** Skill names that occur in `text` as whole tokens (not inside a longer hyphenated name). */
export function mentionedSkills(text: string, names = skillNames()): string[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return names.filter(n => new RegExp(`(?<![A-Za-z0-9_-])${esc(n)}(?![A-Za-z0-9_-])`).test(text))
}

/** First `n` whitespace-separated words. */
export const firstWords = (s: string, n: number) => s.trim().split(/\s+/).slice(0, n).join(' ')

/** Character count as code points. */
export const charLen = (s: string) => [...s].length
