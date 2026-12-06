/**
 * Contract tests for bin/weekly-audit.
 *
 * Stubs `claude` on PATH with a constant bash script controlled by env vars:
 *   STUB_MODE=clean|findings|fail
 *   STUB_FAIL_MATCH=<substring>  (when STUB_MODE=fail, fail only matching invocations)
 *   STUB_EVAL_MODE=fail|clean    (controls `claude plugin eval ...`)
 *   STUB_EVAL_JSON_FILE=<path>   (when STUB_EVAL_MODE=clean, copy this file to `--json <path>`)
 *
 * JSON contract for `claude -p ... --output-format json --json-schema ...`:
 *   { "total_cost_usd": number, "structured_output": { "findings": [{ "file", "category", "summary" }] } }
 *
 * Run: bun test ./tests/weekly-audit.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);

const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const BIN = join(REPO, "bin", "weekly-audit");
const SPAWN_TIMEOUT_MS = 20_000;

const REPORT_LINE_RE = /^report: (\/.+\/\.local\/state\/workflows\/weekly-review\/\d{4}-\d{2}-\d{2}-audit\.md)$/;

const CLAUDE_STUB = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'if [ "${1:-}" = "plugin" ] && [ "${2:-}" = "eval" ]; then',
  '  if [ -n "${STUB_EVAL_CAPTURE:-}" ]; then',
  '    printf \'%s\\n\' "$*" >>"${STUB_EVAL_CAPTURE}.args"',
  '    printf \'%s\\n\' "${PATH:-}" >"${STUB_EVAL_CAPTURE}.path"',
  '    printf \'%s\\n\' "${ANTHROPIC_BASE_URL:-}" >"${STUB_EVAL_CAPTURE}.base_url"',
  '    if [ -f ".claude-plugin/plugin.json" ]; then',
  '      cp ".claude-plugin/plugin.json" "${STUB_EVAL_CAPTURE}.plugin.json"',
  '    fi',
  '  fi',
  '  if [ "${STUB_EVAL_MODE:-fail}" = "fail" ]; then',
  '    echo "stub: eval runner failed" >&2',
  "    exit 1",
  "  fi",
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
  'mode="${STUB_MODE:-clean}"',
  'if [ "$mode" = "fail" ]; then',
  '  match="${STUB_FAIL_MATCH:-}"',
  '  if [ -z "$match" ] || printf \'%s\\n\' "$*" | grep -Fq "$match"; then',
  '    echo "stub: claude piece failed" >&2',
  "    exit 1",
  "  fi",
  '  mode="clean"',
  "fi",
  'case "$mode" in',
  "  clean)",
  '    printf \'%s\\n\' \'{"total_cost_usd":0.10,"structured_output":{"findings":[]}}\'',
  "    ;;",
  "  findings)",
  '    printf \'%s\\n\' \'{"total_cost_usd":1.25,"structured_output":{"findings":[{"file":"skills/example/SKILL.md","category":"conflict","summary":"Stubbed audit finding"}]}}\'',
  "    ;;",
  "  *)",
  '    echo "stub: unknown STUB_MODE=$mode" >&2',
  "    exit 2",
  "    ;;",
  "esac",
  "",
].join("\n");

function makeStubBin(): string {
  const dir = mkTmp("weekly-audit-bin-");
  const claude = join(dir, "claude");
  writeFileSync(claude, CLAUDE_STUB);
  chmodSync(claude, 0o755);
  return dir;
}

const STUB_BIN = makeStubBin();

function runAudit(
  args: string[],
  env: Record<string, string>,
  opts?: { setupReportDir?: (reportDir: string) => void },
) {
  const fakeHome = mkTmp("weekly-audit-home-");
  const snapRoot = mkTmp("weekly-audit-snap-");
  const reportDir = join(fakeHome, ".local", "state", "workflows", "weekly-review");
  mkdirSync(reportDir, { recursive: true });
  opts?.setupReportDir?.(reportDir);
  const r = Bun.spawnSync([BIN, ...args], {
    cwd: REPO,
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      HOME: fakeHome,
      WEEKLY_AUDIT_SNAP: snapRoot,
      PATH: `${STUB_BIN}:${process.env.PATH ?? ""}`,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(r.stdout);
  const stderr = new TextDecoder().decode(r.stderr);
  const lines = stdout.trimEnd().split("\n").filter((l) => l.length > 0);
  return { exitCode: r.exitCode, stdout, stderr, lines, fakeHome, reportDir };
}

function makeFakeEvalRepo(caseNames: string[] = ["smoke"]) {
  const fakeRepo = mkTmp("weekly-audit-repo-");
  mkdirSync(join(fakeRepo, ".claude-plugin"), { recursive: true });
  const originalManifest = {
    name: "workflows",
    version: "1.0.0",
    dependencies: [{ name: "skill-creator", marketplace: "claude-plugins-official" }],
  };
  writeFileSync(
    join(fakeRepo, ".claude-plugin", "plugin.json"),
    JSON.stringify(originalManifest, null, 2) + "\n",
  );
  for (const name of caseNames) {
    mkdirSync(join(fakeRepo, "evals", name), { recursive: true });
    writeFileSync(join(fakeRepo, "evals", name, "case.yaml"), `name: ${name}\n`);
  }

  const gitInit = Bun.spawnSync(["git", "init", "-q"], {
    cwd: fakeRepo,
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(gitInit.exitCode).toBe(0);
  const gitAdd = Bun.spawnSync(["git", "add", "."], {
    cwd: fakeRepo,
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(gitAdd.exitCode).toBe(0);
  const gitCommit = Bun.spawnSync(
    ["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
    {
      cwd: fakeRepo,
      timeout: 10_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(gitCommit.exitCode).toBe(0);
  return { fakeRepo, originalManifest };
}

const BASELINE_SUITE = {
  ablation: "none",
  modelOverride: "claude-sonnet-5-5",
  judgeModel: "claude-haiku-5-5",
};

function writeEvalJson(
  path: string,
  cases: Array<{ name: string; score: number }>,
  costUsd = 0.42,
  suite?: Record<string, unknown>,
) {
  const payload: Record<string, unknown> = {
    costUsd,
    cases: cases.map((c) => ({ name: c.name, aggregates: { score: c.score } })),
  };
  if (suite !== undefined) payload.suite = suite;
  writeFileSync(path, JSON.stringify(payload));
}

function gitStatusShort(): string {
  const r = Bun.spawnSync(["git", "status", "--short"], {
    cwd: REPO,
    timeout: SPAWN_TIMEOUT_MS,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  return new TextDecoder().decode(r.stdout);
}

describe("bin/weekly-audit", () => {
  test("a. clean run exits 0, prints <= 11 lines ending with report path, and writes non-empty markdown under HOME", () => {
    const res = runAudit(["--skip-eval"], { STUB_MODE: "clean" });
    expect(res.exitCode).toBe(0);
    expect(res.lines.length).toBeGreaterThanOrEqual(2);
    expect(res.lines.length).toBeLessThanOrEqual(11);

    const lastLine = res.lines[res.lines.length - 1] ?? "";
    const match = lastLine.match(REPORT_LINE_RE);
    expect(match).not.toBeNull();

    const reportPath = match![1];
    expect(reportPath.startsWith(`${res.fakeHome}/`)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    const body = readFileSync(reportPath, "utf8");
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body).toMatch(/^#\s+/m);
  });

  test("b. findings run exits 1 and names the piece with findings in the summary", () => {
    const res = runAudit(["--skip-eval"], { STUB_MODE: "findings" });
    expect(res.exitCode).toBe(1);
    expect(res.lines.length).toBeLessThanOrEqual(11);
    const summary = res.lines.slice(0, -1).join("\n");
    expect(summary).toMatch(/prompt-audit|harness-audit/);
    expect(summary).toContain("finding");
  });

  test("c. failing piece exits 2 and names the piece that could not run", () => {
    const res = runAudit(["--skip-eval"], {
      STUB_MODE: "fail",
      STUB_FAIL_MATCH: "harness-audit",
    });
    expect(res.exitCode).toBe(2);
    expect(res.lines.length).toBeLessThanOrEqual(11);
    const summary = res.lines.slice(0, -1).join("\n");
    expect(summary).toContain("harness-audit");
  });

  test("d. without --skip-eval and eval runner stubbed to fail, exits 2 naming eval", () => {
    const res = runAudit([], {
      STUB_MODE: "clean",
      STUB_EVAL_MODE: "fail",
    });
    expect(res.exitCode).toBe(2);
    expect(res.lines.length).toBeLessThanOrEqual(11);
    const summary = res.lines.slice(0, -1).join("\n");
    expect(summary).toMatch(/\beval\b/i);
  });

  test("e. run is read-only on the repo (git status --short unchanged)", () => {
    const before = gitStatusShort();
    const res = runAudit(["--skip-eval"], { STUB_MODE: "clean" });
    const after = gitStatusShort();
    expect(res.exitCode).toBe(0);
    expect(after).toBe(before);
  });

  test("f. eval passes --allow-tools and --scaffold, strips dependencies in snapshot only, and cleans env", () => {
    const { fakeRepo, originalManifest } = makeFakeEvalRepo();

    const captureDir = mkTmp("weekly-audit-capture-");
    const capturePrefix = join(captureDir, "eval");
    const res = runAudit([], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_MODE: "clean",
      STUB_EVAL_MODE: "clean",
      STUB_EVAL_CAPTURE: capturePrefix,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9999",
    });
    expect(res.exitCode).toBe(0);

    const capturedArgs = readFileSync(`${capturePrefix}.args`, "utf8");
    expect(capturedArgs).toContain("--allow-tools Write Edit Bash");
    expect(capturedArgs).toContain("--scaffold");

    const capturedPath = readFileSync(`${capturePrefix}.path`, "utf8").trim();
    for (const entry of capturedPath.split(":")) {
      expect(entry.startsWith("/home/")).toBe(false);
    }
    expect(readFileSync(`${capturePrefix}.base_url`, "utf8").trim()).toBe("");

    const snapManifest = JSON.parse(readFileSync(`${capturePrefix}.plugin.json`, "utf8"));
    expect(snapManifest.name).toBe("workflows");
    expect("dependencies" in snapManifest).toBe(false);

    const repoManifest = JSON.parse(readFileSync(join(fakeRepo, ".claude-plugin", "plugin.json"), "utf8"));
    expect(repoManifest.dependencies).toEqual(originalManifest.dependencies);
  });

  test("g. eval vs baseline: regression below baseline is the only finding and prints baseline summary", () => {
    const { fakeRepo } = makeFakeEvalRepo(["c", "d"]);
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(evalJsonFile, [
      { name: "c", score: 0.625 },
      { name: "d", score: 0.25 },
    ]);

    const res = runAudit(
      [],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_JSON_FILE: evalJsonFile,
      },
      {
        setupReportDir(reportDir) {
          const baseDir = join(reportDir, "2026-12-05-eval-baseline");
          mkdirSync(baseDir, { recursive: true });
          writeEvalJson(
            join(baseDir, "pilot.json"),
            [
              { name: "c", score: 0.625 },
              { name: "d", score: 1.0 },
            ],
            0.42,
            BASELINE_SUITE,
          );
        },
      },
    );

    expect(res.exitCode).toBe(1);
    expect(res.lines.length).toBeLessThanOrEqual(10);
    const lastLine = res.lines[res.lines.length - 1] ?? "";
    const match = lastLine.match(REPORT_LINE_RE);
    expect(match).not.toBeNull();
    expect(res.lines).toContain("eval: 2 cases, 1 below baseline 2026-12-05-eval-baseline");

    const report = readFileSync(match![1], "utf8");
    expect(report).toContain("| eval | ok | 1 |");
    expect(report).toContain("vs baseline 2026-12-05-eval-baseline");
    expect(report).toContain("`evals/d`");
    expect(report).toContain("score 1 -> 0.25 (1/1 runs below) vs 2026-12-05-eval-baseline");
    expect(report).not.toContain("<!-- finding: eval\tevals/c\t");
    expect(report).toContain("<!-- finding: eval\tevals/d\teval-regression -->");
  });

  test("h. eval without baseline keeps score < 1 rule and reports no baseline", () => {
    const { fakeRepo } = makeFakeEvalRepo(["c", "d"]);
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(evalJsonFile, [
      { name: "c", score: 0.625 },
      { name: "d", score: 0.25 },
    ]);

    const res = runAudit([], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_MODE: "clean",
      STUB_EVAL_MODE: "clean",
      STUB_EVAL_JSON_FILE: evalJsonFile,
    });

    expect(res.exitCode).toBe(1);
    expect(res.lines.length).toBeLessThanOrEqual(10);
    const lastLine = res.lines[res.lines.length - 1] ?? "";
    const match = lastLine.match(REPORT_LINE_RE);
    expect(match).not.toBeNull();
    expect(res.lines).toContain("eval: no baseline");

    const report = readFileSync(match![1], "utf8");
    expect(report).toContain("| eval | ok | 2 |");
    expect(report).toContain("no eval baseline");
    expect(report).toContain("<!-- finding: eval\tevals/c\teval-regression -->");
    expect(report).toContain("<!-- finding: eval\tevals/d\teval-regression -->");
  });

  test("i. eval with two baseline dirs uses the newer one, last-sorting file wins, and marks new/missing", () => {
    const { fakeRepo } = makeFakeEvalRepo(["c", "d", "only_now"]);
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(evalJsonFile, [
      { name: "c", score: 0.625 },
      { name: "d", score: 0.25 },
      { name: "only_now", score: 0.9 },
    ]);

    const res = runAudit(
      [],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_JSON_FILE: evalJsonFile,
      },
      {
        setupReportDir(reportDir) {
          const older = join(reportDir, "2026-11-01-eval-baseline");
          mkdirSync(older, { recursive: true });
          writeEvalJson(
            join(older, "pilot.json"),
            [
              { name: "c", score: 1.0 },
              { name: "d", score: 0.1 },
            ],
            0.42,
            BASELINE_SUITE,
          );

          const newer = join(reportDir, "2026-12-05-eval-baseline");
          mkdirSync(newer, { recursive: true });
          writeEvalJson(
            join(newer, "01-pilot.json"),
            [
              { name: "c", score: 1.0 },
              { name: "d", score: 1.0 },
              { name: "only_base", score: 0.5 },
            ],
            0.42,
            BASELINE_SUITE,
          );
          writeEvalJson(join(newer, "02-rerun.json"), [{ name: "c", score: 0.625 }], 0.42, BASELINE_SUITE);
          writeFileSync(join(newer, "03-meta.json"), JSON.stringify({ note: "no cases here" }));
        },
      },
    );

    expect(res.exitCode).toBe(1);
    expect(res.lines.length).toBeLessThanOrEqual(10);
    const lastLine = res.lines[res.lines.length - 1] ?? "";
    const match = lastLine.match(REPORT_LINE_RE);
    expect(match).not.toBeNull();
    expect(res.lines).toContain("eval: 3 cases, 1 below baseline 2026-12-05-eval-baseline");

    const report = readFileSync(match![1], "utf8");
    expect(report).toContain("| eval | ok | 1 |");
    expect(report).toContain("vs baseline 2026-12-05-eval-baseline");
    expect(report).not.toContain("2026-11-01-eval-baseline");
    expect(report).toContain("only_now");
    expect(report).toContain("new");
    expect(report).toContain("only_base");
    expect(report).toContain("missing");
    expect(report).toContain("<!-- finding: eval\tevals/d\teval-regression -->");
    expect(report).not.toContain("<!-- finding: eval\tevals/c\t");
  });
});
