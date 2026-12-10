/**
 * Contract tests for bin/weekly-audit.
 *
 * Stubs `claude` on PATH with a constant bash script controlled by env vars:
 *   STUB_MODE=clean|findings|fail|budget
 *   STUB_FAIL_MATCH=<substring>  (when STUB_MODE=fail|budget, fail only matching invocations)
 *   STUB_P_CAPTURE=<path>        (append args of every `claude -p ...` invocation to this file)
 *   STUB_EVAL_MODE=fail|clean    (controls `claude plugin eval ...`)
 *   STUB_EVAL_FAIL_CASE=<name>   (fail only the `claude plugin eval` invocation whose `--case` is <name>)
 *   STUB_EVAL_FAIL_STDERR=<path> (when an eval invocation fails, cat this file to stderr and exit 2)
 *   STUB_EVAL_JSON_FILE=<path>   (when STUB_EVAL_MODE=clean, copy this file to `--json <path>`)
 *
 * JSON contract for `claude -p ... --output-format json --json-schema ...`:
 *   { "total_cost_usd": number, "structured_output": { "findings": [{ "file", "category", "summary" }] } }
 *
 * Run: bun test ./tests/weekly-audit.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  '  if [ -n "${STUB_EVAL_FAIL_CASE:-}" ]; then',
  '    eval_case=""',
  '    prev=""',
  '    for arg in "$@"; do',
  '      if [ "$prev" = "--case" ]; then',
  '        eval_case="$arg"',
  "        break",
  "      fi",
  '      prev="$arg"',
  "    done",
  '    if [ "$eval_case" = "$STUB_EVAL_FAIL_CASE" ]; then',
  '      if [ -n "${STUB_EVAL_FAIL_STDERR:-}" ]; then',
  '        cat "$STUB_EVAL_FAIL_STDERR" >&2',
  "        exit 2",
  "      fi",
  '      echo "stub: eval case $eval_case failed" >&2',
  "      exit 1",
  "    fi",
  "  fi",
  '  if [ "${STUB_EVAL_MODE:-fail}" = "fail" ]; then',
  '    if [ -n "${STUB_EVAL_FAIL_STDERR:-}" ]; then',
  '      cat "$STUB_EVAL_FAIL_STDERR" >&2',
  "      exit 2",
  "    fi",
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
  'if [ "${1:-}" = "-p" ] && [ -n "${STUB_P_CAPTURE:-}" ]; then',
  '  printf \'%s\\n\' "$*" >>"$STUB_P_CAPTURE"',
  "fi",
  'mode="${STUB_MODE:-clean}"',
  'if [ "$mode" = "fail" ]; then',
  '  match="${STUB_FAIL_MATCH:-}"',
  '  if [ -z "$match" ] || printf \'%s\\n\' "$*" | grep -Fq "$match"; then',
  '    echo "stub: claude piece failed" >&2',
  "    exit 1",
  "  fi",
  '  mode="clean"',
  'elif [ "$mode" = "budget" ]; then',
  '  match="${STUB_FAIL_MATCH:-}"',
  '  if [ -z "$match" ] || printf \'%s\\n\' "$*" | grep -Fq "$match"; then',
  '    echo "claude.ai connectors are disabled" >&2',
  '    printf \'%s\\n\' \'{"is_error":true,"subtype":"error_max_budget_usd","total_cost_usd":1.62,"result":""}\'',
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

function localToday(): string {
  const d = new Date();
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function makeFakeRepoWithSkill(caseNames: string[] = ["smoke"]) {
  const { fakeRepo, originalManifest } = makeFakeEvalRepo(caseNames);
  mkdirSync(join(fakeRepo, "skills", "example"), { recursive: true });
  writeFileSync(join(fakeRepo, "skills", "example", "SKILL.md"), "# example\n");
  const gitAdd = Bun.spawnSync(["git", "add", "skills/example/SKILL.md"], {
    cwd: fakeRepo,
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(gitAdd.exitCode).toBe(0);
  const gitCommit = Bun.spawnSync(
    ["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "add skill"],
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

function runFollowUp(
  args: string[],
  env: Record<string, string>,
  opts?: { bashX?: boolean; umask?: string; setupStateDir?: (stateDir: string) => void },
) {
  const fakeHome = mkTmp("weekly-audit-home-");
  const snapRoot = mkTmp("weekly-audit-snap-");
  const stateDir = mkTmp("weekly-audit-state-");
  opts?.setupStateDir?.(stateDir);
  const cmd = opts?.umask
    ? ["bash", "-c", 'umask "$1"; shift; exec "$0" "$@"', BIN, opts.umask, ...args]
    : opts?.bashX
      ? ["bash", "-x", BIN, ...args]
      : [BIN, ...args];
  const mergedEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: fakeHome,
    WEEKLY_AUDIT_STATE: stateDir,
    WEEKLY_AUDIT_SNAP: snapRoot,
    PATH: `${STUB_BIN}:${process.env.PATH ?? ""}`,
    WEEKLY_AUDIT_MODEL: undefined,
    WEEKLY_AUDIT_JUDGE: undefined,
    ...env,
  };
  const r = Bun.spawnSync(cmd, {
    cwd: REPO,
    timeout: SPAWN_TIMEOUT_MS,
    env: mergedEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(r.stdout);
  const stderr = new TextDecoder().decode(r.stderr);
  const lines = stdout.trimEnd().split("\n").filter((l) => l.length > 0);
  return { exitCode: r.exitCode, stdout, stderr, lines, fakeHome, stateDir };
}

describe("weekly-audit follow-ups", () => {
  test("1. --only-eval skips prompt-audit and harness-audit without calling claude -p and exits 0 on clean eval", () => {
    const { fakeRepo } = makeFakeEvalRepo(["smoke"]);
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(evalJsonFile, [{ name: "smoke", score: 1.0 }], 0.42);
    const pCapture = join(mkTmp("weekly-audit-p-"), "p.args");

    const res = runFollowUp(["--only-eval"], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_MODE: "clean",
      STUB_EVAL_MODE: "clean",
      STUB_EVAL_JSON_FILE: evalJsonFile,
      STUB_P_CAPTURE: pCapture,
    });

    expect(res.exitCode).toBe(0);
    expect(!existsSync(pCapture) || readFileSync(pCapture, "utf8").trim() === "").toBe(true);
    expect(res.lines).toContain("prompt-audit: skipped");
    expect(res.lines).toContain("harness-audit: skipped");

    const reportPath = join(res.stateDir, `${localToday()}-audit.md`);
    expect(existsSync(reportPath)).toBe(true);
    const report = readFileSync(reportPath, "utf8");
    expect(report).toContain("| prompt-audit | skipped | — | — | — | $0.00 |");
    expect(report).toContain("| harness-audit | skipped | — | — | — | $0.00 |");
    expect(report).toContain("### prompt-audit\n\n_Skipped (--only-eval)._");
    expect(report).toContain("### harness-audit\n\n_Skipped (--only-eval)._");
  });

  test("2. --only-eval --skip-eval exits 2 naming both flags and makes no claude call", () => {
    const pCapture = join(mkTmp("weekly-audit-p-"), "p.args");
    const evalCapturePrefix = join(mkTmp("weekly-audit-capture-"), "eval");

    const res = runFollowUp(["--only-eval", "--skip-eval"], {
      STUB_P_CAPTURE: pCapture,
      STUB_EVAL_CAPTURE: evalCapturePrefix,
    });

    expect(res.exitCode).toBe(2);
    const errLine = res.stderr.split("\n")[0] ?? "";
    expect(errLine).not.toContain("unknown option");
    expect(errLine).toContain("--only-eval");
    expect(errLine).toContain("--skip-eval");
    expect(!existsSync(pCapture) || readFileSync(pCapture, "utf8").trim() === "").toBe(true);
    expect(existsSync(`${evalCapturePrefix}.args`)).toBe(false);
  });

  test("3. --write-baseline writes byte-identical case JSONs, MANIFEST.txt, honors prior settings, and prints baseline line", () => {
    const { fakeRepo } = makeFakeEvalRepo(["alpha", "beta"]);
    const priorSuite = {
      ablation: "with-without",
      modelOverride: "claude-sonnet-5-5",
      judgeModel: "claude-haiku-5-5",
    };
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(
      evalJsonFile,
      [
        { name: "alpha", score: 1.0 },
        { name: "beta", score: 1.0 },
      ],
      0.42,
      priorSuite,
    );
    const capturePrefix = join(mkTmp("weekly-audit-capture-"), "eval");

    const res = runFollowUp(
      ["--write-baseline"],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        WEEKLY_AUDIT_EVAL_RUNS: "2",
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_JSON_FILE: evalJsonFile,
        STUB_EVAL_CAPTURE: capturePrefix,
      },
      {
        setupStateDir(stateDir) {
          const priorDir = join(stateDir, "2026-01-01-eval-baseline");
          mkdirSync(priorDir, { recursive: true });
          writeEvalJson(
            join(priorDir, "pilot.json"),
            [
              { name: "alpha", score: 1.0 },
              { name: "beta", score: 1.0 },
            ],
            0.42,
            priorSuite,
          );
        },
      },
    );

    expect(res.exitCode).toBe(0);
    const today = localToday();
    const baseDir = join(res.stateDir, `${today}-eval-baseline`);
    const expectedBytes = readFileSync(evalJsonFile);

    for (const caseName of ["alpha", "beta"]) {
      const outPath = join(baseDir, `${caseName}.json`);
      expect(existsSync(outPath)).toBe(true);
      expect(Buffer.compare(readFileSync(outPath), expectedBytes)).toBe(0);
    }

    const capturedArgs = readFileSync(`${capturePrefix}.args`, "utf8");
    expect(capturedArgs).toContain("--ablation with-without");
    expect(capturedArgs).toContain("--model claude-sonnet-5-5");
    expect(capturedArgs).toContain("--judge-model claude-haiku-5-5");
    expect(capturedArgs).toContain("--runs 2");

    const manifestPath = join(baseDir, "MANIFEST.txt");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = readFileSync(manifestPath, "utf8");
    expect(manifest).toMatch(/^commit: [0-9a-f]{7,}$/m);
    expect(manifest).toMatch(/^runs: 2$/m);
    expect(manifest).toContain("alpha: ablation=with-without model=claude-sonnet-5-5 judge=claude-haiku-5-5");
    expect(manifest).toContain("beta: ablation=with-without model=claude-sonnet-5-5 judge=claude-haiku-5-5");

    const reportIdx = res.lines.findIndex((l) => l === `report: ${join(res.stateDir, `${today}-audit.md`)}`);
    const baselineIdx = res.lines.findIndex((l) => l === `baseline: ${baseDir}`);
    expect(reportIdx).toBeGreaterThanOrEqual(0);
    expect(baselineIdx).toBeGreaterThan(reportIdx);
  });

  test("4. --write-baseline omits failed case JSON and records omitted line in MANIFEST.txt", () => {
    const { fakeRepo } = makeFakeEvalRepo(["alpha", "beta"]);
    const priorSuite = {
      ablation: "with-without",
      modelOverride: "claude-sonnet-5-5",
      judgeModel: "claude-haiku-5-5",
    };
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(
      evalJsonFile,
      [
        { name: "alpha", score: 1.0 },
        { name: "beta", score: 1.0 },
      ],
      0.42,
      priorSuite,
    );

    const res = runFollowUp(
      ["--write-baseline"],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        WEEKLY_AUDIT_EVAL_RUNS: "2",
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_JSON_FILE: evalJsonFile,
        STUB_EVAL_FAIL_CASE: "beta",
      },
      {
        setupStateDir(stateDir) {
          const priorDir = join(stateDir, "2026-01-01-eval-baseline");
          mkdirSync(priorDir, { recursive: true });
          writeEvalJson(
            join(priorDir, "pilot.json"),
            [
              { name: "alpha", score: 1.0 },
              { name: "beta", score: 1.0 },
            ],
            0.42,
            priorSuite,
          );
        },
      },
    );

    expect(res.exitCode).toBe(2);
    const baseDir = join(res.stateDir, `${localToday()}-eval-baseline`);
    expect(existsSync(join(baseDir, "alpha.json"))).toBe(true);
    expect(existsSync(join(baseDir, "beta.json"))).toBe(false);

    const manifestPath = join(baseDir, "MANIFEST.txt");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = readFileSync(manifestPath, "utf8");
    expect(manifest).toMatch(/^omitted: beta \(.+\)$/m);
  });

  test("5. --write-baseline exits 2, leaves dir untouched, and spends no eval when today's baseline dir exists", () => {
    const { fakeRepo } = makeFakeEvalRepo(["alpha"]);
    const capturePrefix = join(mkTmp("weekly-audit-capture-"), "eval");
    const today = localToday();
    let existingDir = "";

    const res = runFollowUp(
      ["--write-baseline"],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_CAPTURE: capturePrefix,
      },
      {
        setupStateDir(stateDir) {
          existingDir = join(stateDir, `${today}-eval-baseline`);
          mkdirSync(existingDir, { recursive: true });
          writeFileSync(join(existingDir, "sentinel.txt"), "do-not-touch\n");
        },
      },
    );

    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain(`${today}-eval-baseline`);
    expect(readFileSync(join(existingDir, "sentinel.txt"), "utf8")).toBe("do-not-touch\n");
    expect(existsSync(join(existingDir, "alpha.json"))).toBe(false);
    expect(existsSync(join(existingDir, "MANIFEST.txt"))).toBe(false);
    expect(existsSync(`${capturePrefix}.args`)).toBe(false);
  });

  test("6. --write-baseline --skip-eval exits 2 naming both flags and spends no eval", () => {
    const pCapture = join(mkTmp("weekly-audit-p-"), "p.args");
    const capturePrefix = join(mkTmp("weekly-audit-capture-"), "eval");

    const res = runFollowUp(["--write-baseline", "--skip-eval"], {
      STUB_P_CAPTURE: pCapture,
      STUB_EVAL_CAPTURE: capturePrefix,
    });

    expect(res.exitCode).toBe(2);
    const errLine = res.stderr.split("\n")[0] ?? "";
    expect(errLine).not.toContain("unknown option");
    expect(errLine).toContain("--write-baseline");
    expect(errLine).toContain("--skip-eval");
    expect(existsSync(`${capturePrefix}.args`)).toBe(false);
    expect(!existsSync(pCapture) || readFileSync(pCapture, "utf8").trim() === "").toBe(true);
  });

  test("7. running under bash -x keeps trace lines out of could-not-run reasons on stdout and in report", () => {
    const { fakeRepo } = makeFakeRepoWithSkill(["smoke"]);

    const res = runFollowUp(
      [],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        STUB_MODE: "fail",
        STUB_FAIL_MATCH: "prompt-audit",
        STUB_EVAL_MODE: "fail",
      },
      { bashX: true },
    );

    expect(res.exitCode).toBe(2);
    const promptLine = res.lines.find((l) => l.startsWith("prompt-audit: could not run ("));
    const evalLine = res.lines.find((l) => l.startsWith("eval: could not run ("));
    expect(promptLine).toBeDefined();
    expect(evalLine).toBeDefined();

    const promptReason = promptLine!.slice("prompt-audit: could not run (".length, -1);
    const evalReason = evalLine!.slice("eval: could not run (".length, -1);
    expect(promptReason.startsWith("+ ")).toBe(false);
    expect(promptReason).toContain("stub: claude piece failed");
    expect(evalReason.startsWith("+ ")).toBe(false);
    expect(evalReason).toContain("stub: eval runner failed");

    const reportPath = join(res.stateDir, `${localToday()}-audit.md`);
    expect(existsSync(reportPath)).toBe(true);
    const report = readFileSync(reportPath, "utf8");
    const couldNotRunSection = report.split("## Could not run")[1] ?? "";
    expect(couldNotRunSection).toContain("stub: claude piece failed");
    expect(couldNotRunSection).toContain("stub: eval runner failed");
    for (const line of couldNotRunSection.split("\n")) {
      expect(line.startsWith("+ ")).toBe(false);
      const bulletMatch = line.match(/^- \*\*[^*]+\*\*: (.*)$/);
      if (bulletMatch) {
        expect(bulletMatch[1].startsWith("+ ")).toBe(false);
      }
    }
  });

  test("8. STUB_MODE=budget surfaces error_max_budget_usd (not connectors warning) for prompt-audit and harness-audit", () => {
    const { fakeRepo } = makeFakeRepoWithSkill(["smoke"]);

    const promptRes = runFollowUp(["--skip-eval"], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_MODE: "budget",
      STUB_FAIL_MATCH: "prompt-audit",
    });
    expect(promptRes.exitCode).toBe(2);
    const promptLine = promptRes.lines.find((l) => l.startsWith("prompt-audit: could not run ("));
    expect(promptLine).toBeDefined();
    expect(promptLine).toContain("error_max_budget_usd");
    expect(promptLine).not.toContain("connectors");
    const promptReport = readFileSync(join(promptRes.stateDir, `${localToday()}-audit.md`), "utf8");
    expect(promptReport).toContain("error_max_budget_usd");
    expect(promptReport).not.toContain("connectors");

    const harnessRes = runFollowUp(["--skip-eval"], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_MODE: "budget",
      STUB_FAIL_MATCH: "harness-audit",
    });
    expect(harnessRes.exitCode).toBe(2);
    const harnessLine = harnessRes.lines.find((l) => l.startsWith("harness-audit: could not run ("));
    expect(harnessLine).toBeDefined();
    expect(harnessLine).toContain("error_max_budget_usd");
    expect(harnessLine).not.toContain("connectors");
    const harnessReport = readFileSync(join(harnessRes.stateDir, `${localToday()}-audit.md`), "utf8");
    expect(harnessReport).toContain("error_max_budget_usd");
    expect(harnessReport).not.toContain("connectors");
  });

  test("9. eval failure skips informational stderr banner lines and reports the real error", () => {
    const { fakeRepo } = makeFakeEvalRepo(["smoke"]);
    const stderrFile = join(mkTmp("weekly-audit-eval-stderr-"), "stderr.txt");
    writeFileSync(
      stderrFile,
      [
        "Note: --scaffold runs each case's scaffold_script as you. Only use it on case files you (or your org) authored.",
        "Ablation: defaulting to with-without — a plugin resolved from this path, so each case also runs a no-plugin baseline arm (2× runs) and reports Δ; ...",
        "⚠ cost ceiling $0.40 exceeded: stub real error",
        "Report: /var/tmp/wf-health/snap/evals/results/2026-12-06T15-56-32-486Z/report.html",
        "",
      ].join("\n"),
    );

    const res = runFollowUp(["--only-eval"], {
      WEEKLY_AUDIT_REPO: fakeRepo,
      STUB_EVAL_MODE: "fail",
      STUB_EVAL_FAIL_STDERR: stderrFile,
    });

    expect(res.exitCode).toBe(2);
    const evalLine = res.lines.find((l) => l.startsWith("eval: could not run ("));
    expect(evalLine).toBeDefined();
    expect(evalLine).toContain("cost ceiling $0.40 exceeded: stub real error");
    expect(evalLine).not.toContain("Note: --scaffold");
    expect(evalLine).not.toContain("Ablation:");
    expect(evalLine).not.toContain("Report:");

    const reportPath = join(res.stateDir, `${localToday()}-audit.md`);
    expect(existsSync(reportPath)).toBe(true);
    const report = readFileSync(reportPath, "utf8");
    const couldNotRunSection = report.split("## Could not run")[1] ?? "";
    expect(couldNotRunSection).toContain("cost ceiling $0.40 exceeded: stub real error");
    expect(couldNotRunSection).not.toContain("Note: --scaffold");
    expect(couldNotRunSection).not.toContain("Ablation:");
    expect(couldNotRunSection).not.toContain("Report:");
  });

  test("10. --write-baseline creates <today>-eval-baseline with umask-default mode 0755 under umask 022", () => {
    const { fakeRepo } = makeFakeEvalRepo(["alpha", "beta"]);
    const priorSuite = {
      ablation: "with-without",
      modelOverride: "claude-sonnet-5-5",
      judgeModel: "claude-haiku-5-5",
    };
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(
      evalJsonFile,
      [
        { name: "alpha", score: 1.0 },
        { name: "beta", score: 1.0 },
      ],
      0.42,
      priorSuite,
    );

    const res = runFollowUp(
      ["--write-baseline"],
      {
        WEEKLY_AUDIT_REPO: fakeRepo,
        WEEKLY_AUDIT_EVAL_RUNS: "2",
        STUB_MODE: "clean",
        STUB_EVAL_MODE: "clean",
        STUB_EVAL_JSON_FILE: evalJsonFile,
      },
      {
        umask: "022",
        setupStateDir(stateDir) {
          const priorDir = join(stateDir, "2026-01-01-eval-baseline");
          mkdirSync(priorDir, { recursive: true });
          writeEvalJson(
            join(priorDir, "pilot.json"),
            [
              { name: "alpha", score: 1.0 },
              { name: "beta", score: 1.0 },
            ],
            0.42,
            priorSuite,
          );
        },
      },
    );

    expect(res.exitCode).toBe(0);
    const baseDir = join(res.stateDir, `${localToday()}-eval-baseline`);
    expect(existsSync(baseDir)).toBe(true);
    expect(statSync(baseDir).mode & 0o777).toBe(0o755);
  });
});

describe("weekly-audit cost against baseline", () => {
  // Every case's eval JSON costs this now; each test varies only the baseline side.
  const NOW_COST = 0.4;

  function runCost(caseNames: string[], writeBaseline: (baseDir: string) => void) {
    const { fakeRepo } = makeFakeEvalRepo(caseNames);
    const evalJsonFile = join(mkTmp("weekly-audit-eval-json-"), "run.json");
    writeEvalJson(
      evalJsonFile,
      caseNames.map((name) => ({ name, score: 1 })),
      NOW_COST,
    );
    const res = runFollowUp(
      ["--only-eval"],
      { WEEKLY_AUDIT_REPO: fakeRepo, STUB_EVAL_MODE: "clean", STUB_EVAL_JSON_FILE: evalJsonFile },
      {
        setupStateDir(stateDir) {
          const baseDir = join(stateDir, "2026-12-05-eval-baseline");
          mkdirSync(baseDir, { recursive: true });
          writeBaseline(baseDir);
        },
      },
    );
    const report = readFileSync(join(res.stateDir, `${localToday()}-audit.md`), "utf8");
    const start = report.indexOf("#### vs baseline");
    expect(start, `no vs baseline section in:\n${report}`).toBeGreaterThanOrEqual(0);
    const bodyStart = report.indexOf("\n", start) + 1;
    const next = report.slice(bodyStart).search(/^#{1,4} /m);
    const section = next < 0 ? report.slice(start) : report.slice(start, bodyStart + next);
    return { ...res, report, section };
  }

  function numbers(line: string): number[] {
    return (line.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  }

  /** The section line naming the case that carries its cost now (the score row carries scores). */
  function costRow(section: string, caseName: string): string | undefined {
    return section
      .split("\n")
      .find((l) => l.includes(`\`${caseName}\``) && numbers(l).some((n) => Math.abs(n - NOW_COST) < 1e-9));
  }

  function totalRow(section: string): string | undefined {
    return section.split("\n").find((l) => /total/i.test(l));
  }

  function expectAdvisory(res: { exitCode: number | null; report: string }) {
    expect(res.exitCode).toBe(0);
    expect(res.report).toContain("| eval | ok | 0 |");
    expect(res.report).not.toContain("<!-- finding:");
  }

  test("cost: a zero baseline cost shows the cost now and n/a, and stays out of the total", () => {
    const res = runCost(["zero-base", "paid-base"], (baseDir) => {
      writeEvalJson(join(baseDir, "zero-base.json"), [{ name: "zero-base", score: 1 }], 0, BASELINE_SUITE);
      writeEvalJson(join(baseDir, "paid-base.json"), [{ name: "paid-base", score: 1 }], 0.2, BASELINE_SUITE);
    });
    expectAdvisory(res);

    const zero = costRow(res.section, "zero-base");
    expect(zero, `zero-base cost row in:\n${res.section}`).toBeDefined();
    expect(zero).toContain("n/a");

    const paid = costRow(res.section, "paid-base");
    expect(paid, `paid-base cost row in:\n${res.section}`).toBeDefined();
    expect(numbers(paid!)).toContain(0.2);
    expect(paid).toContain("2.00");

    // Only paid-base counts: $0.40 now over $0.20 baseline. Counting zero-base too would give $0.80 and 4.00.
    const total = totalRow(res.section);
    expect(total, `total line in:\n${res.section}`).toBeDefined();
    expect(numbers(total!)).toEqual(expect.arrayContaining([0.4, 0.2]));
    expect(total).toContain("2.00");
    expect(numbers(total!)).not.toContain(0.8);
  });

  test("cost: a case with no baseline cost shows the cost now and n/a, and the total has no ratio", () => {
    const res = runCost(["no-cost", "new-case"], (baseDir) => {
      // A baseline JSON for no-cost that carries no costUsd; new-case has no baseline at all.
      writeFileSync(
        join(baseDir, "no-cost.json"),
        JSON.stringify({ suite: BASELINE_SUITE, cases: [{ name: "no-cost", aggregates: { score: 1 } }] }),
      );
    });
    expectAdvisory(res);

    for (const caseName of ["no-cost", "new-case"]) {
      const row = costRow(res.section, caseName);
      expect(row, `${caseName} cost row in:\n${res.section}`).toBeDefined();
      expect(row).toContain("n/a");
    }

    const total = totalRow(res.section);
    expect(total, `total line in:\n${res.section}`).toBeDefined();
    expect(total).toContain("n/a");
    expect(numbers(total!)).not.toContain(0.4);
    expect(numbers(total!)).not.toContain(0.8);
  });

  test("cost: a case the score comparison calls not comparable gets n/a and stays out of the total", () => {
    const res = runCost(["suited", "unsuited"], (baseDir) => {
      writeEvalJson(join(baseDir, "suited.json"), [{ name: "suited", score: 1 }], 0.2, BASELINE_SUITE);
      // No suite block: the score comparison marks the case not comparable.
      writeEvalJson(join(baseDir, "unsuited.json"), [{ name: "unsuited", score: 1 }], 0.1);
    });
    expectAdvisory(res);
    expect(res.section).toContain("not comparable");

    const unsuited = costRow(res.section, "unsuited");
    expect(unsuited, `unsuited cost row in:\n${res.section}`).toBeDefined();
    expect(unsuited).toContain("n/a");

    const suited = costRow(res.section, "suited");
    expect(suited).toContain("2.00");

    // Counting unsuited too would give $0.80 over $0.30, ratio 2.67.
    const total = totalRow(res.section);
    expect(total, `total line in:\n${res.section}`).toBeDefined();
    expect(numbers(total!)).toEqual(expect.arrayContaining([0.4, 0.2]));
    expect(total).toContain("2.00");
  });

  test("cost: a baseline file naming several cases gives none of them a baseline cost", () => {
    // One file's cost covers both cases; charging it to each would double it in the total.
    const res = runCost(["multi-a", "multi-b"], (baseDir) => {
      writeEvalJson(
        join(baseDir, "pilot.json"),
        [
          { name: "multi-a", score: 1 },
          { name: "multi-b", score: 1 },
        ],
        0.5,
        BASELINE_SUITE,
      );
    });
    expectAdvisory(res);

    for (const caseName of ["multi-a", "multi-b"]) {
      const row = costRow(res.section, caseName);
      expect(row, `${caseName} cost row in:\n${res.section}`).toBeDefined();
      expect(row).toContain("n/a");
      expect(numbers(row!)).not.toContain(0.5);
    }
    const total = totalRow(res.section);
    expect(total, `total line in:\n${res.section}`).toBeDefined();
    expect(total).toContain("n/a");
  });
});
