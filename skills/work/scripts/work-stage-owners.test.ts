/**
 * work-stage.mjs records every task whose writablePaths own a file cited in a failed mechanical
 * check's output: row.owners lists all covering task ids, row.owner is kept only when there is
 * exactly one (for work-outcomes.ts), and digestMarkdown prints every owner.
 *
 * Run: bun test skills/work/scripts/work-stage-owners.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { buildDigest, digestMarkdown } from './work-stage.mjs'
import { useTmp } from '../../../tests/helpers/tmp.ts'

const mkTmp = useTmp()

describe('work-stage.mjs multi-owner mechanical digest', () => {
  const tasks = [
    { id: 'T1', writablePaths: ['scripts/a.py'], acceptance: 'ok', acceptanceCmd: 'true', refs: [] },
    { id: 'T4', writablePaths: ['scripts/d.py'], acceptance: 'ok', acceptanceCmd: 'true', refs: [] },
  ]

  test('[span-routing] mechanical failure citing T1 and T4 files sets owners ["T1", "T4"] and prints both in digestMarkdown', () => {
    const dir = mkTmp('work-stage-owners-')
    const args = { tasks }
    const checks = {
      mechanical: [
        {
          name: 'dev',
          cmd: 'pytest',
          exitCode: 1,
          output: 'scripts/a.py:10: AssertionError\nscripts/d.py:20: TypeError\n',
        },
      ],
    }
    const d = buildDigest(args, checks, { mode: 'RED', digest: {} }, dir)
    expect(d.failures).toHaveLength(1)
    const row = d.failures[0] as any
    expect(row.owners).toEqual(['T1', 'T4'])
    expect(row.owner ?? null).toBeNull()
    const md = digestMarkdown(d)
    expect(md).toMatch(/owners\s+T1,\s*T4/)
  })

  test('[span-routing] mechanical failure citing only T1 files keeps row.owner and sets owners ["T1"]', () => {
    const dir = mkTmp('work-stage-owners-single-')
    const args = { tasks }
    const checks = {
      mechanical: [
        {
          name: 'dev',
          cmd: 'pytest',
          exitCode: 1,
          output: 'scripts/a.py:10: AssertionError\n',
        },
      ],
    }
    const d = buildDigest(args, checks, { mode: 'RED', digest: {} }, dir)
    expect(d.failures).toHaveLength(1)
    const row = d.failures[0] as any
    expect(row.owner).toBe('T1')
    expect(row.owners).toEqual(['T1'])
    const md = digestMarkdown(d)
    expect(md).toContain('owner T1')
  })
})
