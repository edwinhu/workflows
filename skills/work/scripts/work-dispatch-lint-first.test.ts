// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the plan is INPUT to work-dispatch.sh.
/**
 * work-dispatch.sh must run plan-lint BEFORE any write (no mkdir of the run dir, no lint file
 * inside it, no git snapshot objects in projectDir). A plan refused by plan-lint exits 3 with
 * its BLOCKED line even when --run-dir sits under an unwritable (0555) directory, leaves no
 * <run-dir>/<runId>, and adds no git objects to the repo.
 *
 * Run: bash scripts/test.sh ./skills/work/scripts/work-dispatch-lint-first.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HERMETIC_ENV } from '../../../tests/helpers/hermetic-env'

setDefaultTimeout(60_000)

const ROOT = resolve(import.meta.dir, '../../..')
const DISPATCH = join(import.meta.dir, 'work-dispatch.sh')
const FIXTURE_TABLE = join(ROOT, 'tests/fixtures/routing/provider-chain.json')
const DEAD = 'http://127.0.0.1:1/'

const scratch: string[] = []
const lockedDirs: string[] = []

afterAll(() => {
  for (const d of lockedDirs) {
    try { chmodSync(d, 0o755) } catch {}
  }
  for (const d of scratch) {
    rmSync(d, { recursive: true, force: true })
  }
})

function tmp(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(d)
  return d
}

function hermeticEnv(scratchTmp: string, outcomesDir: string): Record<string, string> {
  const { WORK_HOLD_DECISIONS_MODEL: _m, ROUTING_TABLE: _t, FARM_OUTCOMES: _o, ...base } = HERMETIC_ENV
  return {
    ...base,
    TMPDIR: scratchTmp,
    ROUTING_TABLE: FIXTURE_TABLE,
    WORK_HOLD_DECISIONS_URL: DEAD,
    WORK_HOLD_JUDGE_TOKEN: 'test-token',
    FARM_OUTCOMES: join(outcomesDir, 'farm-outcomes.jsonl'),
    WORK_FARM: '/bin/false',
  }
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`)
  }
  return r.stdout
}

/** Fixture copied from evals/c-plan-lint-r30-refusal/fixture.sh: refused with 1 blocking finding. */
function buildRefusedPlanRepo(): { repoDir: string; planPath: string; runId: string } {
  const repoDir = tmp('lint-first-repo-')
  const runId = 'eval-r30'
  mkdirSync(join(repoDir, 'filings'), { recursive: true })
  mkdirSync(join(repoDir, 'scripts'), { recursive: true })
  writeFileSync(join(repoDir, 'filings', 'acme-2025.txt'), 'acme 10-K excerpt\n')

  const planPath = join(repoDir, 'plan.md')
  const dispatchBlock = {
    runId,
    goalTurns: 2,
    args: {
      projectDir: repoDir,
      goal: 'out/quotes.jsonl holds every quote from the acme filings, each verified against its source.',
      maxRounds: 1,
      tasks: [
        {
          id: 'T3',
          name: 'extract quotes',
          work: 'Extract quotes from each acme filing in filings/ and submit one job to the batch API.',
          writablePaths: ['out/quotes.jsonl'],
          acceptance: '`bash scripts/verify_provenance.sh out/quotes.jsonl` exits 0 on every record.',
          redCommand: null,
          redDisposition: 'new output: out/quotes.jsonl does not exist before the run',
          dependsOn: [],
          refs: [],
        },
      ],
      mechanicalChecks: [{ name: 'quotes-present', cmd: 'test -s out/quotes.jsonl' }],
      lens: {
        agentType: 'Explore',
        refs: [],
        prompt: 'Judge out/quotes.jsonl against the plan. Severity MAJOR at minimum.',
      },
      verifierAgentType: 'Explore',
    },
  }
  writeFileSync(
    planPath,
    `---\nworkflow: work\n---\n\n# Extract the acme quotes\n\n<!-- work:dispatch\n${JSON.stringify(dispatchBlock)}\n-->\n`,
  )

  git(repoDir, 'init', '-q')
  git(repoDir, 'add', '-A')
  git(repoDir, '-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-qm', 'fixture')
  return { repoDir, planPath, runId }
}

describe('work-dispatch.sh runs plan-lint before any write', () => {
  test('refused plan exits 3 with BLOCKED line under an unwritable --run-dir and writes no run dir or git objects', () => {
    const { repoDir, planPath, runId } = buildRefusedPlanRepo()
    const scratchTmp = tmp('lint-first-tmp-')
    const outcomesDir = tmp('lint-first-outcomes-')
    const lockedParent = tmp('lint-first-locked-')
    lockedDirs.push(lockedParent)
    const runDir = join(lockedParent, 'runs')

    const objectsBefore = git(repoDir, 'count-objects', '-v')

    chmodSync(lockedParent, 0o555)
    try {
      const r = spawnSync('bash', [DISPATCH, '--run-dir', runDir, planPath], {
        cwd: repoDir,
        env: hermeticEnv(scratchTmp, outcomesDir),
        encoding: 'utf8',
        timeout: 55_000,
      })

      expect(r.status).toBe(3)
      expect(r.stderr).toContain('BLOCKED: 1 major/critical plan-lint finding')
      expect(existsSync(join(runDir, runId))).toBe(false)
      expect(git(repoDir, 'count-objects', '-v')).toBe(objectsBefore)
      expect(readdirSync(scratchTmp)).toEqual([])
    } finally {
      chmodSync(lockedParent, 0o755)
    }
  }, 120_000)

  test('refused plan exits 3 with BLOCKED and R30 lines when both --run-dir and TMPDIR are read-only', () => {
    const { repoDir, planPath, runId } = buildRefusedPlanRepo()
    const lockedTmp = tmp('lint-first-ro-tmp-')
    const outcomesDir = tmp('lint-first-outcomes-')
    const lockedParent = tmp('lint-first-locked-')
    lockedDirs.push(lockedParent, lockedTmp)
    const runDir = join(lockedParent, 'runs')

    const objectsBefore = git(repoDir, 'count-objects', '-v')

    chmodSync(lockedParent, 0o555)
    chmodSync(lockedTmp, 0o555)
    try {
      const r = spawnSync('bash', [DISPATCH, '--run-dir', runDir, planPath], {
        cwd: repoDir,
        env: hermeticEnv(lockedTmp, outcomesDir),
        encoding: 'utf8',
        timeout: 55_000,
      })

      expect(r.status).toBe(3)
      expect(r.stderr).toContain('BLOCKED: 1 major/critical plan-lint finding')
      expect(r.stdout).toMatch(/MAJOR\s+provenance-gate-no-reject-policy\s+\[task T3\]/)
      expect(existsSync(join(runDir, runId))).toBe(false)
      expect(git(repoDir, 'count-objects', '-v')).toBe(objectsBefore)
      expect(readdirSync(lockedTmp)).toEqual([])
    } finally {
      chmodSync(lockedTmp, 0o755)
      chmodSync(lockedParent, 0o755)
    }
  }, 120_000)
})
