/**
 * bin/weekly-audit eval piece: one `claude plugin eval` invocation per case (each with exactly one
 * --case), N runs per case (--runs, WEEKLY_AUDIT_EVAL_RUNS, default 3), settings taken from the
 * baseline's own `suite` block, a regression only when the mean AND a majority of runs fall below
 * the baseline, cross-settings comparisons refused, the real claude binary resolved behind a mise
 * shim, and the eval budget split across invocations.
 *
 * Run: bun test ./tests/weekly-audit-eval.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);
const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const BIN = join(REPO, "bin", "weekly-audit");
const REPORT_LINE_RE = /^report: (\/.+-audit\.md)$/;

// Constant stub. `claude -p` (prompt/harness audits) answers clean. `claude plugin eval` appends one
// line of args per invocation to $STUB_CAPTURE.args and its own path to $STUB_CAPTURE.argv0, then
// copies $STUB_EVAL_JSON_FILE (all cases) to its --json path. STUB_EVAL_COST rewrites costUsd.
const CLAUDE_STUB = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'if [ "${1:-}" = "plugin" ] && [ "${2:-}" = "eval" ]; then',
  '  printf \'%s\\n\' "$*" >>"${STUB_CAPTURE}.args"',
  '  printf \'%s\\n\' "$0" >>"${STUB_CAPTURE}.argv0"',
  '  prev=""',
  '  for arg in "$@"; do',
  '    if [ "$prev" = "--case" ] && [ -n "${STUB_FAIL_CASE:-}" ] && [ "$arg" = "$STUB_FAIL_CASE" ]; then',
  "      echo 'stub: max cost reached' >&2",
  "      exit 2",
  "    fi",
  '    prev="$arg"',
  "  done",
  '  prev=""',
  '  for arg in "$@"; do',
  '    if [ "$prev" = "--json" ]; then',
  '      if [ -n "${STUB_EVAL_COST:-}" ]; then jq --argjson c "$STUB_EVAL_COST" \'.costUsd = $c\' "$STUB_EVAL_JSON_FILE" >"$arg"; else cp "$STUB_EVAL_JSON_FILE" "$arg"; fi',
  "    fi",
  '    prev="$arg"',
  "  done",
  "  exit 0",
  "fi",
  'printf \'%s\\n\' \'{"total_cost_usd":0.10,"structured_output":{"findings":[]}}\'',
  "",
].join("\n");

function stubBinDir(): string {
  const dir = mkTmp("wae-bin-");
  writeFileSync(join(dir, "claude"), CLAUDE_STUB);
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

/** A PATH dir whose `claude` is a symlink to a fake `mise`; `mise which claude` prints the real stub. */
function miseShimDir(realClaude: string, opts: { whichFails?: boolean } = {}): string {
  const shimRoot = mkTmp("wae-mise-");
  const miseDir = join(shimRoot, "mise-bin");
  const pathDir = join(shimRoot, "path");
  mkdirSync(miseDir, { recursive: true });
  mkdirSync(pathDir, { recursive: true });
  const mise = join(miseDir, "mise");
  writeFileSync(
    mise,
    [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = "which" ] && [ "${2:-}" = "claude" ]; then',
      opts.whichFails ? '  echo "mise: no claude" >&2; exit 1' : `  printf '%s\\n' '${realClaude}'; exit 0`,
      "fi",
      `exec '${realClaude}' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(mise, 0o755);
  symlinkSync(mise, join(pathDir, "claude"));
  return pathDir;
}

function fakeRepo(caseNames: string[]): string {
  const repo = mkTmp("wae-repo-");
  mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
  writeFileSync(join(repo, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "workflows", version: "1.0.0" }));
  for (const n of caseNames) {
    mkdirSync(join(repo, "evals", n), { recursive: true });
    writeFileSync(join(repo, "evals", n, "case.yaml"), `name: ${n}\n`);
  }
  for (const cmd of [
    ["git", "init", "-q"],
    ["git", "add", "."],
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"],
  ]) {
    expect(Bun.spawnSync(cmd, { cwd: repo, timeout: 10_000 }).exitCode).toBe(0);
  }
  return repo;
}

type Suite = { ablation?: string; modelOverride?: string; judgeModel?: string };
type CaseSpec = { name: string; score: number; runs?: number[] };

function evalDoc(cases: CaseSpec[], suite?: Suite, costUsd = 0.3) {
  return JSON.stringify({
    costUsd,
    ...(suite ? { suite } : {}),
    cases: cases.map((c) => ({
      name: c.name,
      aggregates: { score: c.score },
      ...(c.runs ? { arms: { with: c.runs.map((s) => ({ score: s })) } } : {}),
    })),
  });
}

function runAudit(env: Record<string, string>, opts: { pathDir: string; baseline?: Record<string, string> }) {
  const home = mkTmp("wae-home-");
  const reportDir = join(home, ".local", "state", "workflows", "weekly-review");
  mkdirSync(reportDir, { recursive: true });
  if (opts.baseline) {
    const b = join(reportDir, "2026-12-05-eval-baseline");
    mkdirSync(b, { recursive: true });
    for (const [f, body] of Object.entries(opts.baseline)) writeFileSync(join(b, f), body);
  }
  const capture = join(mkTmp("wae-cap-"), "eval");
  const r = Bun.spawnSync([BIN], {
    cwd: REPO,
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: home,
      WEEKLY_AUDIT_SNAP: mkTmp("wae-snap-"),
      PATH: `${opts.pathDir}:${process.env.PATH ?? ""}`,
      STUB_CAPTURE: capture,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(r.stdout);
  const lines = stdout.trimEnd().split("\n").filter(Boolean);
  const m = (lines[lines.length - 1] ?? "").match(REPORT_LINE_RE);
  const invocations = existsSync(`${capture}.args`)
    ? readFileSync(`${capture}.args`, "utf8").trim().split("\n").filter(Boolean)
    : [];
  const argv0 = existsSync(`${capture}.argv0`) ? readFileSync(`${capture}.argv0`, "utf8").trim().split("\n") : [];
  return {
    exitCode: r.exitCode,
    stdout,
    stderr: new TextDecoder().decode(r.stderr),
    lines,
    report: m ? readFileSync(m[1], "utf8") : "",
    invocations,
    argv0,
  };
}

function caseOf(inv: string): string | null {
  const all = [...inv.matchAll(/--case (\S+)/g)];
  return all.length === 1 ? all[0][1] : null;
}

const SAME: Suite = { ablation: "none", modelOverride: "claude-sonnet-5-5", judgeModel: "claude-haiku-5-5" };

describe("weekly-audit eval methodology", () => {
  test("A4: one invocation per case, each with exactly one --case", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c", "d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 1, runs: [1, 1, 1] }, { name: "d", score: 1, runs: [1, 1, 1] }], SAME));
    const res = runAudit({ WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson }, { pathDir });
    expect(res.invocations.length, res.stderr).toBe(2);
    expect(res.invocations.map(caseOf).sort()).toEqual(["c", "d"]);
  });

  test("A1: --runs defaults to 3 and follows WEEKLY_AUDIT_EVAL_RUNS", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 1, runs: [1, 1, 1] }], SAME));
    const a = runAudit({ WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson }, { pathDir });
    expect(a.invocations[0], a.stderr).toMatch(/--runs 3\b/);
    const b = runAudit({ WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson, WEEKLY_AUDIT_EVAL_RUNS: "5" }, { pathDir });
    expect(b.invocations[0], b.stderr).toMatch(/--runs 5\b/);
  }, 180_000);

  test("A1: a regression needs the mean AND a majority of runs below the baseline", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c", "d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    // c: mean 0.8333, 1/3 runs below 1 -> noise, no finding. d: mean 0.6667, 2/3 below -> finding.
    writeFileSync(runJson, evalDoc([{ name: "c", score: 0.8333, runs: [1, 0.5, 1] }, { name: "d", score: 0.6667, runs: [0.5, 0.5, 1] }], SAME));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson },
      { pathDir, baseline: { "base.json": evalDoc([{ name: "c", score: 1 }, { name: "d", score: 1 }], SAME) } },
    );
    expect(res.exitCode, res.stderr).toBe(1);
    expect(res.report).toContain("<!-- finding: eval\tevals/d\teval-regression -->");
    expect(res.report).not.toContain("<!-- finding: eval\tevals/c\t");
    expect(res.report).toContain("score 1 -> 0.6667 (2/3 runs below) vs 2026-12-05-eval-baseline");
    expect(res.report).toContain("1/3 runs below");
  });

  test("A2: each case runs with its baseline's settings", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c", "d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 1, runs: [1, 1, 1] }, { name: "d", score: 1, runs: [1, 1, 1] }]));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson },
      {
        pathDir,
        baseline: {
          "cd.json": evalDoc([{ name: "c", score: 1 }], { ablation: "none" }),
          "d.json": evalDoc([{ name: "d", score: 1 }], { ablation: "with-without", modelOverride: "claude-sonnet-5-5", judgeModel: "claude-haiku-5-5" }),
        },
      },
    );
    const c = res.invocations.find((i) => caseOf(i) === "c") ?? "";
    const d = res.invocations.find((i) => caseOf(i) === "d") ?? "";
    expect(c, res.stderr).toMatch(/--ablation none\b/);
    expect(c).not.toMatch(/--model /);
    expect(c).not.toMatch(/--judge-model /);
    expect(d).toMatch(/--ablation with-without\b/);
    expect(d).toMatch(/--model claude-sonnet-5-5\b/);
    expect(d).toMatch(/--judge-model claude-haiku-5-5\b/);
  });

  test("A2: an explicit model override that differs from the baseline is not compared", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "d", score: 0.2, runs: [0.2, 0.2, 0.2] }]));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson, WEEKLY_AUDIT_MODEL: "claude-opus-5-5" },
      { pathDir, baseline: { "d.json": evalDoc([{ name: "d", score: 1 }], SAME) } },
    );
    expect(res.invocations[0], res.stderr).toMatch(/--model claude-opus-5-5\b/);
    expect(res.report).toContain("not comparable");
    expect(res.report).not.toContain("<!-- finding: eval\tevals/d\t");
  });

  test("A2: a baseline with no recorded settings is not compared", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "d", score: 0.2, runs: [0.2, 0.2, 0.2] }]));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson },
      { pathDir, baseline: { "d.json": evalDoc([{ name: "d", score: 1 }]) } },
    );
    expect(res.report, res.stderr).toContain("not comparable");
    expect(res.report).not.toContain("<!-- finding: eval\tevals/d\t");
  });

  test("A3: a claude on PATH that is a mise shim runs eval with the binary `mise which claude` names", () => {
    const real = stubBinDir();
    const pathDir = miseShimDir(join(real, "claude"));
    const repo = fakeRepo(["c"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 1, runs: [1, 1, 1] }], SAME));
    const res = runAudit({ WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson }, { pathDir });
    expect(res.argv0.length, res.stderr).toBe(1);
    expect(res.argv0[0]).toBe(join(real, "claude"));
  });

  test("A3: a mise shim that cannot name claude makes eval could-not-run, naming mise", () => {
    const real = stubBinDir();
    const pathDir = miseShimDir(join(real, "claude"), { whichFails: true });
    const repo = fakeRepo(["c"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 1, runs: [1, 1, 1] }], SAME));
    const res = runAudit({ WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson }, { pathDir });
    expect(res.exitCode).toBe(2);
    expect(res.invocations.length).toBe(0);
    expect(res.lines.join("\n")).toMatch(/eval: could not run \(.*mise/);
  });

  test("budget: each invocation gets the remaining EVAL_BUDGET, and cases past it are could-not-run", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["a", "b", "c"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "a", score: 1, runs: [1] }, { name: "b", score: 1, runs: [1] }, { name: "c", score: 1, runs: [1] }], SAME));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson, STUB_EVAL_COST: "0.6", WEEKLY_AUDIT_EVAL_BUDGET: "1" },
      { pathDir },
    );
    expect(res.invocations.length, res.stderr).toBe(2);
    expect(res.invocations[0]).toMatch(/--max-cost-usd 1\.00\b/);
    expect(res.invocations[1]).toMatch(/--max-cost-usd 0\.40\b/);
    expect(res.exitCode).toBe(2);
    expect(res.report).toMatch(/budget/);
  });

  test("partial failure: a case whose eval exits 2 is reported alone; finished cases keep regression findings", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c", "d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    writeFileSync(runJson, evalDoc([{ name: "c", score: 0.6667, runs: [0.5, 0.5, 1] }], SAME));
    const res = runAudit(
      { WEEKLY_AUDIT_REPO: repo, STUB_EVAL_JSON_FILE: runJson, STUB_FAIL_CASE: "d" },
      { pathDir, baseline: { "base.json": evalDoc([{ name: "c", score: 1 }], SAME) } },
    );
    const diag = res.stdout + res.stderr;
    expect(res.report, diag).not.toBe("");
    expect(res.report).toContain("<!-- finding: eval\tevals/c\teval-regression -->");
    expect(res.report).toContain("d failed (exit 2): stub: max cost reached");
    const evalRow = res.report.split("\n").find((l) => l.startsWith("| eval |")) ?? "";
    expect(evalRow).toStartWith("| eval | ok |");
    expect(evalRow).not.toContain("could-not-run");
    expect(res.exitCode, diag).toBe(2);
  });
});
