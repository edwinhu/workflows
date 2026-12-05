// <!-- wc-probe: ignore-refs -->
// Fixtures below are executed, not declared: the plan and args JSON are INPUT to plan-lint.ts.
/**
 * plan-lint.ts accepts args JSON on stdin via `-` and produces identical findings when TMPDIR is
 * read-only (0555) — in particular, R29 (planOnlyCheck) runs without a temp copy when TMPDIR is
 * unwritable and adds no plan-only-check-* finding.
 *
 * Run: bash scripts/test.sh ./skills/work/scripts/plan-lint-stdin.test.ts
 */
import { describe, expect, test, afterAll, setDefaultTimeout } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HERMETIC_ENV } from '../../../tests/helpers/hermetic-env'

setDefaultTimeout(60_000)

const ROOT = resolve(import.meta.dir, '../../..')
const PLAN_LINT = join(import.meta.dir, 'plan-lint.ts')
const SKILL_ROOT = resolve(import.meta.dir, '..')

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

/**
 * Fixture matching evals/c-plan-lint-r30-refusal/fixture.sh and work-dispatch.sh's TIER 1
 * args-build shape (dispatch block args + planPath, specHash, skillRoot, rounds).
 * Passing `workflow: 'dev'` exercises R29 (planOnlyCheck), which plan-lint skips for `workflow: work`.
 */
function buildLintFixture(opts: { workflow?: 'work' | 'dev' } = {}): {
  repoDir: string
  planPath: string
  argsPath: string
  argsJson: string
} {
  const wf = opts.workflow ?? 'work'
  const repoDir = tmp('plan-lint-stdin-repo-')
  const argsDir = tmp('plan-lint-stdin-args-')
  const runId = 'eval-r30'
  mkdirSync(join(repoDir, 'filings'), { recursive: true })
  mkdirSync(join(repoDir, 'scripts'), { recursive: true })
  writeFileSync(join(repoDir, 'filings', 'acme-2025.txt'), 'acme 10-K excerpt\n')

  const planPath = join(repoDir, 'plan.md')
  const mechanicalChecks =
    wf === 'dev'
      ? [
          {
            name: 'dev-constraints',
            cmd: `python3 ${join(ROOT, 'bin/workflow-check')} dev --constraints-only --project-dir ${repoDir}`,
          },
        ]
      : [{ name: 'quotes-present', cmd: 'test -s out/quotes.jsonl' }]

  const blockArgs = {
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
        redDisposition:
          wf === 'dev'
            ? 'no-behaviour: fixture exercising R29/R30 without a real repo test'
            : 'new output: out/quotes.jsonl does not exist before the run',
        dependsOn: [],
        refs: [],
      },
    ],
    mechanicalChecks,
    lens: {
      agentType: 'Explore',
      refs: [],
      prompt: 'Judge out/quotes.jsonl against the plan. Severity MAJOR at minimum.',
    },
    verifierAgentType: 'Explore',
  }
  const dispatchBlock = { runId, goalTurns: 2, args: blockArgs }
  writeFileSync(
    planPath,
    `---\nworkflow: ${wf}\n---\n\n# Extract the acme quotes\n\n<!-- work:dispatch\n${JSON.stringify(dispatchBlock)}\n-->\n`,
  )

  const lintArgs = {
    ...blockArgs,
    planPath,
    specHash: '0'.repeat(64),
    skillRoot: SKILL_ROOT,
    rounds: 1,
  }
  const argsJson = JSON.stringify(lintArgs, null, 2)
  const argsPath = join(argsDir, 'args.lint.json')
  writeFileSync(argsPath, argsJson)

  return { repoDir, planPath, argsPath, argsJson }
}

function envWithTmp(tmpDir: string): Record<string, string> {
  return { ...HERMETIC_ENV, TMPDIR: tmpDir }
}

describe('plan-lint.ts stdin and read-only TMPDIR', () => {
  test('reading args JSON from stdin via `-` returns the same findings as a file path', () => {
    const { repoDir, argsPath, argsJson } = buildLintFixture()
    const writableTmp = tmp('plan-lint-stdin-tmp-')

    const rFile = spawnSync('bun', [PLAN_LINT, argsPath, '--json'], {
      cwd: repoDir,
      env: envWithTmp(writableTmp),
      encoding: 'utf8',
      timeout: 45_000,
    })
    const rStdin = spawnSync('bun', [PLAN_LINT, '-', '--json'], {
      cwd: repoDir,
      env: envWithTmp(writableTmp),
      input: argsJson,
      encoding: 'utf8',
      timeout: 45_000,
    })

    expect(rFile.status).toBe(1)
    expect(rStdin.status).toBe(rFile.status)
    const fileParsed = JSON.parse(rFile.stdout)
    const stdinParsed = JSON.parse(rStdin.stdout)
    expect(stdinParsed.findings).toEqual(fileParsed.findings)
  }, 120_000)

  test('read-only TMPDIR produces the same findings as writable TMPDIR with no plan-only-check-* finding', () => {
    const { repoDir, argsPath } = buildLintFixture({ workflow: 'dev' })
    const writableTmp = tmp('plan-lint-rw-tmp-')
    const lockedTmp = tmp('plan-lint-ro-tmp-')
    lockedDirs.push(lockedTmp)

    const rRw = spawnSync('bun', [PLAN_LINT, argsPath, '--json'], {
      cwd: repoDir,
      env: envWithTmp(writableTmp),
      encoding: 'utf8',
      timeout: 45_000,
    })

    chmodSync(lockedTmp, 0o555)
    try {
      const rRo = spawnSync('bun', [PLAN_LINT, argsPath, '--json'], {
        cwd: repoDir,
        env: envWithTmp(lockedTmp),
        encoding: 'utf8',
        timeout: 45_000,
      })

      expect(rRw.status).toBe(1)
      const rwParsed = JSON.parse(rRw.stdout)
      const rwMajors = rwParsed.findings.filter((f: { severity: string }) => f.severity === 'major')
      expect(rwMajors).toHaveLength(1)
      expect(rwMajors[0].rule).toBe('provenance-gate-no-reject-policy')

      expect(rRo.status).toBe(1)
      const roParsed = JSON.parse(rRo.stdout)
      expect(roParsed.findings).toEqual(rwParsed.findings)

      const majors = roParsed.findings.filter((f: { severity: string }) => f.severity === 'major')
      expect(majors).toHaveLength(1)
      expect(majors[0].rule).toBe('provenance-gate-no-reject-policy')
      expect(
        roParsed.findings.filter((f: { rule: string }) => f.rule.startsWith('plan-only-check-')),
      ).toEqual([])
    } finally {
      chmodSync(lockedTmp, 0o755)
    }
  }, 120_000)
})
