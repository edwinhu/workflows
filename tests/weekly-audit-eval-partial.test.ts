/**
 * bin/weekly-audit eval piece, partial failure: one case's `claude plugin eval` exits non-zero. That
 * case is reported alone ('<case> failed (exit N): <first stderr line>'); the cases that finished
 * keep their scores and regression findings, the eval row stays ok, and the run exits 2.
 *
 * Fixture shape copied from tests/weekly-audit-eval.test.ts.
 * Run: bun test ./tests/weekly-audit-eval-partial.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);
const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const BIN = join(REPO, "bin", "weekly-audit");
const REPORT_LINE_RE = /^report: (\/.+-audit\.md)$/;

// weekly-audit-eval.test.ts's stub, plus one failure mode: `claude plugin eval --case $STUB_FAIL_CASE`
// prints `stub: max cost reached` to stderr and exits 2 without writing JSON. `claude -p`
// (prompt/harness audits) answers clean. Other eval invocations append their args to
// $STUB_CAPTURE.args and copy $STUB_EVAL_JSON_FILE to the --json path.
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

const SAME: Suite = { ablation: "none", modelOverride: "claude-sonnet-5-5", judgeModel: "claude-haiku-5-5" };

describe("weekly-audit eval: one failing case", () => {
  test("a case whose eval exits 2 is reported alone; the finished case keeps its regression finding", () => {
    const pathDir = stubBinDir();
    const repo = fakeRepo(["c", "d"]);
    const runJson = join(mkTmp("wae-json-"), "run.json");
    // c: mean 0.6667, 2/3 runs below the baseline's 1 -> a regression finding.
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
