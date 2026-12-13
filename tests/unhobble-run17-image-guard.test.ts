/**
 * Red suite for unhobble run 17, task T1 (the plan's Stage 0, item 1): hooks/guards/image-read.ts allows
 * Read on an image of at most 2 MB (2 * 1024 * 1024 bytes) and denies a larger one, and the two skill
 * files that describe the rule say the same.
 *
 * The guard runs in-process over the settings-hook io (hooks/guards/node-io.ts), so its stat hits real
 * temporary files; only env is replaced, so a LOOK_AT_NESTED in the runner's environment cannot leak in.
 * The unreadable-path deny is pinned byte for byte to the message the guard gives today, written out
 * here from the present source rather than computed by calling the guard.
 *
 * Pass at baseline and must keep passing: the missing-path deny, LOOK_AT_NESTED, non-image and non-Read
 * allows, the kept Iron Law heading, the look-at frontmatter and the using-skills byte ceiling.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run17-image-guard.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EnvName, Outcome } from '../hooks/guards/core.ts'
import { imageReadGuard } from '../hooks/guards/image-read.ts'
import { nodeIO } from '../hooks/guards/node-io.ts'
import { ROOT, fencedMask, frontmatterText, headFiles } from './helpers/boosters'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
const LIMIT = 2 * 1024 * 1024

async function run(
  filePath: string | undefined,
  opts: { tool?: string; env?: Partial<Record<EnvName, string>> } = {},
): Promise<Outcome> {
  const env = opts.env ?? {}
  const io = { ...nodeIO(), env: (n: EnvName) => env[n] }
  const toolInput = filePath === undefined ? {} : { file_path: filePath }
  return imageReadGuard(
    {
      hook_event_name: 'PreToolUse',
      tool_name: opts.tool ?? 'Read',
      session_id: 'test-session',
      tool_input: opts.tool && opts.tool !== 'Read' ? { command: `cat ${filePath}` } : toolInput,
    },
    io,
  )
}

/** The deny text hooks/guards/image-read.ts returns, copied from its source. */
function todaysDeny(rawFilePath: string): string {
  const lookAtScript = `${ROOT}/skills/look-at/scripts/look_at.sh`
  return (
    'Read is allowed on images of at most 2 MB; this one is over that limit or could not be checked.\n\n' +
    'Use the look-at skill to extract the information you need from it:\n\n' +
    '```bash\n' +
    `${lookAtScript} \\\n` +
    `    --file "${rawFilePath}" \\\n` +
    '    --goal "Describe what is in this image"\n' +
    '```\n\n' +
    'Set Bash description to: look-at: [your goal]'
  )
}

function fixture(name: string, bytes: number): string {
  const p = join(mkTmp('run17-image-'), name)
  writeFileSync(p, Buffer.alloc(bytes, 0x41))
  return p
}

describe('run 17 image guard: the 2 MB rule', () => {
  test('a 1 KB .png is allowed', async () => {
    const p = fixture('small.png', 1024)
    const out = await run(p)
    expect(out.deny, `denied a 1 KB image:\n${out.deny}`).toBeUndefined()
  })

  test('a .PNG of exactly 2 MB is allowed', async () => {
    const p = fixture('Exact-Limit.PNG', LIMIT)
    const out = await run(p)
    expect(out.deny, `denied an image of exactly ${LIMIT} bytes:\n${out.deny}`).toBeUndefined()
  })

  test('an image one byte over 2 MB is denied, naming the 2 MB limit and echoing the path in its original case', async () => {
    const p = fixture('Over-Limit.PNG', LIMIT + 1)
    const out = await run(p)
    expect(out.deny, 'an image over the limit was allowed').toBeDefined()
    expect(out.deny).toContain('2 MB')
    expect(out.deny).toContain(p)
    // The denial states the rule the guard enforces, never a blanket ban an agent could save as one.
    expect(out.deny).not.toContain('instead of Read for images')
  })

  test('a path that cannot be stat-ed is denied with the present message, byte for byte', async () => {
    const p = join(mkTmp('run17-image-'), 'Missing.PNG')
    const out = await run(p)
    expect(out.deny).toBe(todaysDeny(p))
  })

  test('with LOOK_AT_NESTED set, an image over the limit is still allowed', async () => {
    const p = fixture('nested-big.png', LIMIT + 1)
    const out = await run(p, { env: { LOOK_AT_NESTED: '1' } })
    expect(out.deny).toBeUndefined()
  })

  test('a non-image Read and a non-Read tool are allowed', async () => {
    const notes = fixture('notes.md', LIMIT + 1)
    expect((await run(notes)).deny).toBeUndefined()
    const big = fixture('big.png', LIMIT + 1)
    expect((await run(big, { tool: 'Bash' })).deny).toBeUndefined()
  })
})

const USING = 'skills/using-skills/SKILL.md'
const LOOK_AT = 'skills/look-at/SKILL.md'
const HEADING = '## Iron Law: Media goes through look-at'
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** The lines from `heading` up to the next heading of level 2 or higher outside a fence. */
function section(src: string, heading: string): string {
  const lines = src.split('\n')
  const fenced = fencedMask(lines)
  const start = lines.findIndex((l, i) => !fenced[i] && l.trimEnd() === heading)
  if (start < 0) return ''
  let end = start + 1
  while (end < lines.length && !(!fenced[end] && /^#{1,2}\s/.test(lines[end]))) end++
  return lines.slice(start, end).join('\n')
}

/** Text after the frontmatter. */
function body(src: string): string {
  const fm = frontmatterText(src)
  if (fm === null) return src
  const lines = src.split('\n')
  return lines.slice(fm.split('\n').length + 2).join('\n')
}

describe('run 17 image guard: the skill text states the same rule', () => {
  test(`${USING} keeps the heading "${HEADING}"`, () => {
    expect(read(USING).split('\n').map(l => l.trimEnd())).toContain(HEADING)
  })

  test(`${USING}: the Iron Law section states the 2 MB rule for Read`, () => {
    const s = section(read(USING), HEADING)
    expect(s, 'section not found').not.toBe('')
    expect(s).toContain('2 MB')
    expect(s).toMatch(/\bRead\b/)
  })

  test(`${USING} no longer forbids Read "whatever its size"`, () => {
    expect(read(USING)).not.toContain('whatever its size')
  })

  test(`${USING} is no larger in bytes than at HEAD`, () => {
    const old = headFiles([USING]).get(USING)
    expect(old, `${USING} absent at HEAD`).not.toBeNull()
    const now = Buffer.byteLength(read(USING))
    const then = Buffer.byteLength(old!)
    expect(now, `${USING}: ${now} bytes now, ${then} at HEAD`).toBeLessThanOrEqual(then)
  })

  test(`${LOOK_AT} states the 2 MB rule in its body`, () => {
    expect(body(read(LOOK_AT))).toContain('2 MB')
  })

  test(`${LOOK_AT} no longer says file size does not decide the tool`, () => {
    expect(read(LOOK_AT)).not.toContain('not file size, determines the tool')
  })

  test(`${LOOK_AT}: the frontmatter is byte-identical to HEAD`, () => {
    const old = headFiles([LOOK_AT]).get(LOOK_AT)
    expect(old, `${LOOK_AT} absent at HEAD`).not.toBeNull()
    expect(frontmatterText(read(LOOK_AT))).toBe(frontmatterText(old!))
  })
})
