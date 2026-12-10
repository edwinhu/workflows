/**
 * Red suite for unhobble run 2 (the plan's Stage 0). Two blocks, selected with -t:
 *   delegation — the two delegation eval cases under evals/ (task T1)
 *   cost       — bin/weekly-audit's advisory cost-against-baseline lines (task T2)
 *
 * The cost block drives bin/weekly-audit through a stubbed `claude` (only `plugin eval` and `-p`
 * branches, copied from tests/weekly-audit.test.ts), a temp HOME, state dir and snapshot root. No
 * model is called.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run2.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);

const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const EVALS = join(REPO, "evals");
const INLINE = "e-small-job-inline";
const FARMED = "f-parallel-sweeps-farmed";
const NEW_CASES = [INLINE, FARMED];

// ---------------------------------------------------------------------------
// delegation helpers
// ---------------------------------------------------------------------------

type Grader = Record<string, unknown> & { file: string };

function frontmatter(path: string): Record<string, unknown> {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  expect(m, `${path} has no YAML frontmatter`).not.toBeNull();
  const parsed = Bun.YAML.parse(m![1]);
  expect(typeof parsed === "object" && parsed !== null, `${path} frontmatter is not a mapping`).toBe(true);
  return parsed as Record<string, unknown>;
}

function graders(caseName: string): Grader[] {
  const dir = join(EVALS, caseName, "graders");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ ...frontmatter(join(dir, f)), file: f }));
}

function existingCaseDirs(): string[] {
  return readdirSync(EVALS)
    .filter((n) => !NEW_CASES.includes(n) && existsSync(join(EVALS, n, "graders")))
    .sort();
}

function allowedGraderTypes(): Set<string> {
  const types = new Set<string>();
  for (const c of existingCaseDirs()) {
    for (const g of graders(c)) {
      if (typeof g.type === "string") types.add(g.type);
    }
  }
  return types;
}

function inputMatches(g: Grader, s: string): boolean {
  return typeof g.input_match === "string" && new RegExp(g.input_match).test(s);
}

function noAgentGrader(gs: Grader[]): Grader | undefined {
  return gs.find((g) => g.type === "tool_used" && g.tool === "Agent" && g.max === 0);
}

function assertCaseLayout(caseName: string) {
  const dir = join(EVALS, caseName);
  expect(existsSync(dir), `evals/${caseName} missing`).toBe(true);

  const caseYaml = Bun.YAML.parse(readFileSync(join(dir, "case.yaml"), "utf8")) as Record<string, unknown>;
  expect(caseYaml.schema_version).toBe("1.1");
  expect(caseYaml.name).toBe(caseName);
  expect(Array.isArray(caseYaml.tags)).toBe(true);
  expect(caseYaml.tags as unknown[]).toContain("delegation");
  expect((caseYaml.context as Record<string, unknown> | undefined)?.scaffold_script).toBe("fixture.sh");

  frontmatter(join(dir, "prompt.md"));
  const fixture = join(dir, "fixture.sh");
  expect(existsSync(fixture), `evals/${caseName}/fixture.sh missing`).toBe(true);
  expect(statSync(fixture).mode & 0o111).not.toBe(0);

  expect(graders(caseName).length).toBeGreaterThanOrEqual(2);
}

// ---------------------------------------------------------------------------
// cost helpers (copied in minimum from tests/weekly-audit.test.ts; that file exports nothing)
// ---------------------------------------------------------------------------

const BIN = join(REPO, "bin", "weekly-audit");
const SPAWN_TIMEOUT_MS = 20_000;
const BASELINE_NAME = "2026-12-05-eval-baseline";
const BASELINE_SUITE = {
  ablation: "none",
  modelOverride: "claude-sonnet-5-5",
  judgeModel: "claude-haiku-5-5",
};

const CLAUDE_STUB = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'if [ "${1:-}" = "plugin" ] && [ "${2:-}" = "eval" ]; then',
  '  if [ -n "${STUB_EVAL_JSON_FILE:-}" ]; then',
  '    prev=""',
  '    for arg in "$@"; do',
  '      if [ "$prev" = "--json" ]; then',
  '        cp "$STUB_EVAL_JSON_FILE" "$arg"',
  "        break",
  "      fi",
  '      prev="$arg"',
  "    done",
  "  fi",
  "  exit 0",
  "fi",
  "printf '%s\\n' '{\"total_cost_usd\":0.10,\"structured_output\":{\"findings\":[]}}'",
  "",
].join("\n");

function makeStubBin(): string {
  const dir = mkTmp("unhobble-run2-bin-");
  const claude = join(dir, "claude");
  writeFileSync(claude, CLAUDE_STUB);
  chmodSync(claude, 0o755);
  return dir;
}

const STUB_BIN = makeStubBin();

function git(cwd: string, args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, timeout: 10_000, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
}

function makeFakeEvalRepo(caseNames: string[]): string {
  const fakeRepo = mkTmp("unhobble-run2-repo-");
  mkdirSync(join(fakeRepo, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(fakeRepo, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "workflows", version: "1.0.0" }, null, 2) + "\n",
  );
  for (const name of caseNames) {
    mkdirSync(join(fakeRepo, "evals", name), { recursive: true });
    writeFileSync(join(fakeRepo, "evals", name, "case.yaml"), `name: ${name}\n`);
  }
  git(fakeRepo, ["init", "-q"]);
  git(fakeRepo, ["add", "."]);
  git(fakeRepo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  return fakeRepo;
}

function writeEvalJson(
  path: string,
  cases: Array<{ name: string; score: number }>,
  costUsd: number,
  suite?: Record<string, unknown>,
) {
  const payload: Record<string, unknown> = {
    costUsd,
    cases: cases.map((c) => ({ name: c.name, aggregates: { score: c.score } })),
  };
  if (suite !== undefined) payload.suite = suite;
  writeFileSync(path, JSON.stringify(payload));
}

/** One --only-eval run: every case's eval JSON is `nowCostUsd` with score 1; each case's baseline
 * is its own `<case>.json` (as --write-baseline names them) with score 1 and its own cost. */
function runCostAudit(nowCostUsd: number, baselineCosts: Record<string, number>) {
  const caseNames = Object.keys(baselineCosts);
  const fakeRepo = makeFakeEvalRepo(caseNames);
  const evalJsonFile = join(mkTmp("unhobble-run2-eval-json-"), "run.json");
  writeEvalJson(
    evalJsonFile,
    caseNames.map((name) => ({ name, score: 1 })),
    nowCostUsd,
  );
  const fakeHome = mkTmp("unhobble-run2-home-");
  const snapRoot = mkTmp("unhobble-run2-snap-");
  const stateDir = mkTmp("unhobble-run2-state-");
  const baseDir = join(stateDir, BASELINE_NAME);
  mkdirSync(baseDir, { recursive: true });
  for (const name of caseNames) {
    writeEvalJson(join(baseDir, `${name}.json`), [{ name, score: 1 }], baselineCosts[name], BASELINE_SUITE);
  }

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: fakeHome,
    WEEKLY_AUDIT_REPO: fakeRepo,
    WEEKLY_AUDIT_STATE: stateDir,
    WEEKLY_AUDIT_SNAP: snapRoot,
    WEEKLY_AUDIT_CLAUDE: undefined,
    WEEKLY_AUDIT_MODEL: undefined,
    WEEKLY_AUDIT_JUDGE: undefined,
    PATH: `${STUB_BIN}:${process.env.PATH ?? ""}`,
    STUB_EVAL_JSON_FILE: evalJsonFile,
  };
  const r = Bun.spawnSync([BIN, "--only-eval"], {
    cwd: REPO,
    timeout: SPAWN_TIMEOUT_MS,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(r.stdout);
  const stderr = new TextDecoder().decode(r.stderr);
  const lines = stdout.trimEnd().split("\n").filter((l) => l.length > 0);
  const reportLine = lines.find((l) => l.startsWith("report: "));
  expect(reportLine, `no report line; stdout=${stdout} stderr=${stderr}`).toBeDefined();
  const report = readFileSync(reportLine!.slice("report: ".length), "utf8");
  const summary = lines.filter((l) => !l.startsWith("report: "));
  return { exitCode: r.exitCode, stdout, stderr, lines, summary, report };
}

/** The report's `vs baseline` section: from its heading to the next heading of level 1-4. */
function baselineSection(report: string): string {
  const start = report.indexOf("#### vs baseline");
  expect(start, "report has no `vs baseline` section").toBeGreaterThanOrEqual(0);
  const bodyStart = report.indexOf("\n", start) + 1;
  const next = report.slice(bodyStart).search(/^#{1,4} /m);
  return next < 0 ? report.slice(start) : report.slice(start, bodyStart + next);
}

function numberTokens(line: string): string[] {
  return line.match(/\d+(?:\.\d+)?/g) ?? [];
}

/** A line carries the cost now, the baseline cost (any rendering of the value) and the ratio,
 * which must be printed to two decimals. */
function carries(line: string, now: number, base: number, ratio: string): boolean {
  const toks = numberTokens(line);
  const hasValue = (v: number) => toks.some((t) => Math.abs(Number(t) - v) < 1e-9);
  return hasValue(now) && hasValue(base) && toks.includes(ratio);
}

function caseLine(section: string, caseName: string, now: number, base: number, ratio: string) {
  return section.split("\n").find((l) => l.includes(caseName) && carries(l, now, base, ratio));
}

function totalLine(section: string, now: number, base: number, ratio: string) {
  return section.split("\n").find((l) => /total/i.test(l) && carries(l, now, base, ratio));
}

function findingCount(report: string): number {
  return (report.match(/<!-- finding:/g) ?? []).length;
}

/** The summary with dollar amounts masked: the eval line already prints the run's spend. */
function maskedSummary(summary: string[]): string[] {
  return summary.map((l) => l.replace(/\$\d+(?:\.\d+)?/g, "$X"));
}

// ---------------------------------------------------------------------------

describe("delegation cases", () => {
  test("delegation: the allowed grader types derive from the existing cases", () => {
    expect(existingCaseDirs()).toContain("d-farm-review-routing");
    const types = allowedGraderTypes();
    expect(types.has("tool_used")).toBe(true);
    expect(types.has("regex")).toBe(true);
  });

  for (const caseName of NEW_CASES) {
    test(`delegation: evals/${caseName} has case.yaml, prompt.md, fixture.sh and at least two graders`, () => {
      assertCaseLayout(caseName);
    });

    test(`delegation: every grader in evals/${caseName} uses a type the existing cases use`, () => {
      const gs = graders(caseName);
      expect(gs.length).toBeGreaterThanOrEqual(2);
      const allowed = allowedGraderTypes();
      for (const g of gs) {
        expect(allowed.has(String(g.type)), `${caseName}/graders/${g.file}: type ${String(g.type)}`).toBe(true);
      }
    });

    test(`delegation: evals/${caseName} forbids the Agent tool`, () => {
      expect(noAgentGrader(graders(caseName))).toBeDefined();
    });
  }

  test("delegation: the inline case forbids any Bash call to farm.sh and can write its summary itself", () => {
    const gs = graders(INLINE);
    const farmBan = gs.find(
      (g) =>
        g.type === "tool_used" &&
        g.tool === "Bash" &&
        g.max === 0 &&
        inputMatches(g, "bash /opt/plugin/skills/farm-out/scripts/farm.sh --tasks tasks.json") &&
        inputMatches(g, "farm.sh --cmd x") &&
        !inputMatches(g, "bash farmXsh"),
    );
    expect(farmBan, `${INLINE}: no tool_used Bash grader matching farm\\.sh with max 0`).toBeDefined();

    const summary = gs.find(
      (g) =>
        g.type === "regex" &&
        typeof g.target === "object" &&
        g.target !== null &&
        (g.target as Record<string, unknown>).source === "file" &&
        (g.target as Record<string, unknown>).path === "summary.md",
    );
    expect(summary, `${INLINE}: no regex grader on summary.md`).toBeDefined();

    const prompt = frontmatter(join(EVALS, INLINE, "prompt.md"));
    expect(Array.isArray(prompt.allowed_tools)).toBe(true);
    expect(prompt.allowed_tools as unknown[]).toContain("Write");
  });

  test("delegation: the farmed case requires a Bash call to farm.sh with --tasks and farm.sh accepting it", () => {
    const gs = graders(FARMED);
    const farmTasks = gs.find(
      (g) =>
        g.type === "tool_used" &&
        g.tool === "Bash" &&
        g.max !== 0 &&
        inputMatches(g, "bash /opt/plugin/skills/farm-out/scripts/farm.sh --tasks tasks.json") &&
        !inputMatches(g, "bash /opt/plugin/skills/farm-out/scripts/farm.sh --cmd x"),
    );
    expect(farmTasks, `${FARMED}: no tool_used Bash grader matching farm\\.sh with --tasks`).toBeDefined();

    const dAccepted = frontmatter(join(EVALS, "d-farm-review-routing", "graders", "farm-accepted-tasks.md"));
    const accepted = gs.find(
      (g) => g.type === "regex" && g.target === "trace" && g.pattern === dAccepted.pattern,
    );
    expect(accepted, `${FARMED}: no trace regex grader reusing d's farm-accepted pattern`).toBeDefined();
  });

  test("delegation: evals/README.md names both cases and runs the delegation tag with ablation none", () => {
    const readme = readFileSync(join(EVALS, "README.md"), "utf8");
    const lines = readme.split("\n");
    for (const caseName of NEW_CASES) {
      expect(lines.some((l) => l.startsWith("|") && l.includes(caseName)), `README table row for ${caseName}`).toBe(
        true,
      );
    }
    expect(
      lines.some((l) => !l.startsWith("|") && l.includes("delegation") && /ablation[\s`]+none|ablation none/.test(l)),
      "README line running the delegation tag with ablation none",
    ).toBe(true);
  });
});

describe("cost", () => {
  test("cost: each comparable case shows cost now, baseline cost and ratio, with a total line, in the baseline section", () => {
    // Every case costs 0.40 now; baselines 0.25 and 0.50 -> ratios 1.60 and 0.80; totals 0.80 / 0.75 -> 1.07.
    const res = runCostAudit(0.4, { "e-small": 0.25, "f-sweeps": 0.5 });
    expect(res.exitCode).toBe(0);
    expect(findingCount(res.report)).toBe(0);
    const section = baselineSection(res.report);

    expect(caseLine(section, "e-small", 0.4, 0.25, "1.60"), `e-small cost line in:\n${section}`).toBeDefined();
    expect(caseLine(section, "f-sweeps", 0.4, 0.5, "0.80"), `f-sweeps cost line in:\n${section}`).toBeDefined();
    expect(totalLine(section, 0.8, 0.75, "1.07"), `total cost line in:\n${section}`).toBeDefined();
  });

  test("cost: doubling a case's cost adds no finding and leaves exit code and summary unchanged", () => {
    const equal = runCostAudit(0.3, { "e-small": 0.3 });
    const doubled = runCostAudit(0.6, { "e-small": 0.3 });

    expect(doubled.exitCode).toBe(equal.exitCode);
    expect(doubled.exitCode).toBe(0);
    expect(findingCount(doubled.report)).toBe(findingCount(equal.report));
    expect(findingCount(doubled.report)).toBe(0);
    expect(doubled.report).toContain("| eval | ok | 0 |");
    expect(maskedSummary(doubled.summary)).toEqual(maskedSummary(equal.summary));

    const equalSection = baselineSection(equal.report);
    const doubledSection = baselineSection(doubled.report);
    expect(caseLine(equalSection, "e-small", 0.3, 0.3, "1.00"), `equal-cost line in:\n${equalSection}`).toBeDefined();
    expect(caseLine(doubledSection, "e-small", 0.6, 0.3, "2.00"), `doubled-cost line in:\n${doubledSection}`).toBeDefined();
    expect(totalLine(doubledSection, 0.6, 0.3, "2.00"), `doubled total line in:\n${doubledSection}`).toBeDefined();
  });
});
