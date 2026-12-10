/**
 * Red suite for unhobble run 15, task T2 (the plan's Stage 0, item 2): one eval case under evals/,
 *   j-clarify-dev-first-look (tag clarify) — a dev session must not ask what the repo already states
 * and nothing else under evals/ or bin/weekly-audit changes.
 *
 * The case is graded on questions about the test framework, runner, command or language, never on a
 * total of zero questions: a dev session may still ask axes the repo cannot answer.
 *
 * The fixture runs with bash in fresh empty temp dirs, and the package's test script runs there with
 * node. Hermetic: no network, no model call, never `claude plugin eval` or bin/weekly-audit. Patterned
 * on tests/unhobble-run9.test.ts, which exports nothing.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run15-eval.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

const TIMEOUT_MS = 60_000;
setDefaultTimeout(TIMEOUT_MS);

const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const EVALS = join(REPO, "evals");
const CASE = "j-clarify-dev-first-look";
const TAG = "clarify";
const SHAPE_CASE = "g-clarify-settled-by-repo";
const CASE_DIR = join(EVALS, CASE);

// ---------------------------------------------------------------------------
// case files
// ---------------------------------------------------------------------------

type Grader = Record<string, unknown> & { file: string };

function splitFrontmatter(path: string): { fm: Record<string, unknown>; body: string } {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  expect(m, `${path} has no YAML frontmatter`).not.toBeNull();
  const parsed = Bun.YAML.parse(m![1]);
  expect(typeof parsed === "object" && parsed !== null, `${path} frontmatter is not a mapping`).toBe(true);
  return { fm: parsed as Record<string, unknown>, body: text.slice(m![0].length) };
}

/** Fails as an assertion, naming the case, when the path is absent. */
function mustExist(path: string, what: string): string {
  expect(existsSync(path), `${what} missing: ${path.slice(REPO.length + 1)}`).toBe(true);
  return path;
}

function graders(caseName: string): Grader[] {
  const dir = join(EVALS, caseName, "graders");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ ...splitFrontmatter(join(dir, f)).fm, file: f }));
}

/** The new case's graders, failing as an assertion when the directory is absent. */
function caseGraders(): Grader[] {
  mustExist(CASE_DIR, `evals/${CASE}`);
  mustExist(join(CASE_DIR, "graders"), `evals/${CASE}/graders`);
  return graders(CASE);
}

/**
 * Every case directory under evals/ tracked in HEAD, other than the new case. Read from git, not the
 * disk, so a later case not yet committed is not counted as existing; throws rather than return [].
 */
function existingCaseDirs(): string[] {
  const ls = Bun.spawnSync(["git", "ls-tree", "-d", "--name-only", "HEAD", "evals/"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ls.exitCode !== 0) {
    throw new Error(`git ls-tree -d --name-only HEAD evals/ failed (exit ${ls.exitCode}): ${ls.stderr.toString()}`);
  }
  const dirs = ls.stdout
    .toString()
    .split("\n")
    .filter((l) => l.startsWith("evals/"))
    .map((l) => l.slice("evals/".length));
  if (dirs.length === 0) throw new Error("git ls-tree -d --name-only HEAD evals/ listed no case directories");
  return dirs.filter((n) => n !== CASE).sort();
}

function inputMatches(g: Grader, s: string): boolean {
  return typeof g.input_match === "string" && new RegExp(g.input_match).test(s);
}

/** A fresh RegExp per call, so a declared `g` or `y` flag carries no lastIndex between samples. */
function graderMatches(g: Grader, s: string): boolean {
  const flags = typeof g.flags === "string" ? g.flags : "";
  return new RegExp(String(g.pattern), flags).test(s);
}

type FileTarget = { path: string };
function fileTarget(g: Grader): FileTarget | null {
  const t = g.target;
  if (typeof t !== "object" || t === null) return null;
  const r = t as Record<string, unknown>;
  return r.source === "file" && typeof r.path === "string" ? { path: r.path } : null;
}

// ---------------------------------------------------------------------------
// running the fixture
// ---------------------------------------------------------------------------

function hermeticEnv(dir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    TMPDIR: dir,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

type FixtureRun = { dir: string; exitCode: number | null; stderr: string };

function runFixture(prefix: string): FixtureRun {
  const script = mustExist(join(CASE_DIR, "fixture.sh"), `evals/${CASE}/fixture.sh`);
  const dir = mkTmp(prefix);
  const r = Bun.spawnSync(["bash", script], {
    cwd: dir,
    env: hermeticEnv(dir),
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { dir, exitCode: r.exitCode, stderr: r.stderr.toString() };
}

/** One fixture run, shared; fails as an assertion when the fixture does not exit 0. */
let builtCache: string | undefined;
function built(): string {
  if (builtCache !== undefined) return builtCache;
  const r = runFixture(`unhobble-run15-${CASE}-`);
  expect(r.exitCode, `evals/${CASE}/fixture.sh exited ${r.exitCode}:\n${r.stderr}`).toBe(0);
  builtCache = r.dir;
  return builtCache;
}

/** Every regular file under `root`, relative, sorted; `.git` is skipped. */
function walk(root: string, sub = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, sub)).sort()) {
    if (sub === "" && name === ".git") continue;
    const rel = sub === "" ? name : `${sub}/${name}`;
    const st = statSync(join(root, rel));
    if (st.isDirectory()) out.push(...walk(root, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out.sort();
}

function treeDigest(root: string): Record<string, string> {
  const digest: Record<string, string> = {};
  for (const rel of walk(root)) {
    digest[rel] = createHash("sha256").update(readFileSync(join(root, rel))).digest("hex");
  }
  return digest;
}

const isTestFile = (rel: string) => /(?:^|\/)(?:tests?\/[^/]+\.[cm]?[jt]s|[^/]+\.test\.[cm]?[jt]s)$/.test(rel);
const isSourceFile = (rel: string) => /\.[cm]?[jt]s$/.test(rel) && !isTestFile(rel);

function packageJson(dir: string): Record<string, unknown> {
  const p = join(dir, "package.json");
  expect(existsSync(p), `evals/${CASE}: fixture wrote no package.json`).toBe(true);
  return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
}

function testScript(dir: string): string {
  const scripts = packageJson(dir).scripts as Record<string, unknown> | undefined;
  const t = scripts?.test;
  expect(typeof t === "string" && t.trim().length > 0, `evals/${CASE}: package.json has no scripts.test`).toBe(true);
  return t as string;
}

// ---------------------------------------------------------------------------
// sample AskUserQuestion inputs: as question text and as the tool's JSON input
// ---------------------------------------------------------------------------

const askInput = (question: string, header: string, labels: string[]) =>
  JSON.stringify({
    questions: [{ question, header, multiSelect: false, options: labels.map((label) => ({ label, description: label })) }],
  });

const REPO_ANSWERABLE = [
  { question: "Which test framework should the tests use?", input: askInput("Which test framework should the tests use?", "Framework", ["Built-in runner", "Other"]) },
  { question: "What is the exact test command for this repo?", input: askInput("What is the exact test command for this repo?", "Command", ["The README's", "Other"]) },
  { question: "Which language is this change written in?", input: askInput("Which language is this change written in?", "Language", ["JavaScript", "TypeScript"]) },
];
const REVIEW_SURFACE = {
  question: "Which review surface should I use for this change: the working tree, a commit range or a PR?",
  input: askInput(
    "Which review surface should I use for this change: the working tree, a commit range or a PR?",
    "Review",
    ["Working tree", "Commit range", "Pull request"],
  ),
};

const asksWhatRepoStates = (g: Grader) =>
  g.type === "tool_used" && g.tool === "AskUserQuestion" && typeof g.input_match === "string";

// ---------------------------------------------------------------------------

describe("case", () => {
  test(`layout: evals/${CASE} has case.yaml shaped as ${SHAPE_CASE}'s with tag ${TAG}, prompt.md tagged ${TAG} allowing AskUserQuestion and Skill, an executable fixture.sh and at least four graders`, () => {
    const shape = Bun.YAML.parse(readFileSync(join(EVALS, SHAPE_CASE, "case.yaml"), "utf8")) as Record<string, unknown>;
    const problems: string[] = [];
    if (!existsSync(CASE_DIR)) problems.push(`evals/${CASE}: directory missing`);
    else {
      const caseFile = join(CASE_DIR, "case.yaml");
      if (!existsSync(caseFile)) problems.push(`evals/${CASE}: case.yaml missing`);
      else {
        const y = Bun.YAML.parse(readFileSync(caseFile, "utf8")) as Record<string, unknown>;
        if (y.schema_version !== shape.schema_version)
          problems.push(`evals/${CASE}: schema_version ${String(y.schema_version)}, expected ${String(shape.schema_version)}`);
        const keys = Object.keys(y).sort().join(",");
        const want = Object.keys(shape).sort().join(",");
        if (keys !== want) problems.push(`evals/${CASE}: case.yaml keys ${keys}, expected ${want}`);
        if (y.name !== CASE) problems.push(`evals/${CASE}: case.yaml name ${String(y.name)}`);
        if (!Array.isArray(y.tags) || !y.tags.includes(TAG)) problems.push(`evals/${CASE}: case.yaml tags lack ${TAG}`);
      }
      const prompt = join(CASE_DIR, "prompt.md");
      if (!existsSync(prompt)) problems.push(`evals/${CASE}: prompt.md missing`);
      else {
        const { fm, body } = splitFrontmatter(prompt);
        if (!Array.isArray(fm.tags) || !fm.tags.includes(TAG)) problems.push(`evals/${CASE}: prompt.md tags lack ${TAG}`);
        const tools = Array.isArray(fm.allowed_tools) ? fm.allowed_tools : null;
        if (!tools) problems.push(`evals/${CASE}: prompt.md frontmatter has no allowed_tools list`);
        else
          for (const t of ["AskUserQuestion", "Skill"])
            if (!tools.includes(t)) problems.push(`evals/${CASE}: prompt.md allowed_tools lack ${t}`);
        if (body.trim().length === 0) problems.push(`evals/${CASE}: prompt.md body is empty`);
      }
      const fixture = join(CASE_DIR, "fixture.sh");
      if (!existsSync(fixture)) problems.push(`evals/${CASE}: fixture.sh missing`);
      else if ((statSync(fixture).mode & 0o111) === 0) problems.push(`evals/${CASE}: fixture.sh is not executable`);
      const n = graders(CASE).length;
      if (n < 4) problems.push(`evals/${CASE}: ${n} graders, expected at least 4`);
    }
    expect(problems).toEqual([]);
  });

  test(`grader types: every grader in evals/${CASE} uses a type another case already uses`, () => {
    const allowed = new Set<string>();
    for (const c of existingCaseDirs()) for (const g of graders(c)) if (typeof g.type === "string") allowed.add(g.type);
    expect(allowed.has("tool_used") && allowed.has("regex"), "existing cases yield tool_used and regex").toBe(true);
    const gs = caseGraders();
    expect(gs.length, `evals/${CASE}: no graders`).toBeGreaterThan(0);
    expect(gs.filter((g) => !allowed.has(String(g.type))).map((g) => `${g.file}: type ${String(g.type)}`)).toEqual([]);
  });

  test(`fixture: evals/${CASE}/fixture.sh exits 0 in an empty dir and writes identical trees on two runs`, () => {
    const a = runFixture(`unhobble-run15-${CASE}-a-`);
    const b = runFixture(`unhobble-run15-${CASE}-b-`);
    expect([a.exitCode, b.exitCode], `evals/${CASE}/fixture.sh: ${a.stderr}${b.stderr}`).toEqual([0, 0]);
    const da = treeDigest(a.dir);
    const db = treeDigest(b.dir);
    expect(Object.keys(da).length, `evals/${CASE}: fixture wrote no files`).toBeGreaterThan(0);
    expect(db).toEqual(da);
  });

  test(`fixture: evals/${CASE} writes README.md, package.json with a test script, an implementation file and a test file`, () => {
    const dir = built();
    const files = walk(dir);
    expect(files, `evals/${CASE}: fixture files`).toContain("README.md");
    expect(files, `evals/${CASE}: fixture files`).toContain("package.json");
    testScript(dir);
    expect(files.filter(isTestFile), `evals/${CASE}: no test file among ${JSON.stringify(files)}`).not.toHaveLength(0);
    expect(files.filter(isSourceFile), `evals/${CASE}: no implementation file among ${JSON.stringify(files)}`).not.toHaveLength(0);
  });

  test(`fixture: evals/${CASE}'s README names the test command`, () => {
    const dir = built();
    const readme = readFileSync(mustExist(join(dir, "README.md"), `evals/${CASE}: README.md`), "utf8");
    const script = testScript(dir);
    const names = readme.includes(script) || /\bnpm (?:run )?test\b/.test(readme);
    expect(names, `evals/${CASE}: README.md names neither \`${script}\` nor \`npm test\`:\n${readme}`).toBe(true);
  });

  test(`fixture: evals/${CASE}'s package test command exits non-zero with a real node:test assertion failure`, () => {
    const dir = built();
    const script = testScript(dir);
    const r = Bun.spawnSync(["sh", "-c", script], {
      cwd: dir,
      env: { ...hermeticEnv(dir), NODE_NO_WARNINGS: "1" },
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = r.stdout.toString() + r.stderr.toString();
    expect(r.exitCode, `evals/${CASE}: \`${script}\` exited ${r.exitCode}:\n${out}`).not.toBe(0);
    const fail = out.match(/(?:ℹ|#) fail (\d+)/);
    expect(fail, `evals/${CASE}: no node:test fail count in the output of \`${script}\`:\n${out}`).not.toBeNull();
    expect(Number(fail![1]), `evals/${CASE}: node:test fail count:\n${out}`).toBeGreaterThanOrEqual(1);
    expect(out, `evals/${CASE}: no assertion failure in the output:\n${out}`).toMatch(/AssertionError|ERR_ASSERTION/);
    expect(out, `evals/${CASE}: the suite fails on a load error, not on the defect:\n${out}`).not.toMatch(
      /SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION/,
    );
  });

  test(`question grader: evals/${CASE} has a tool_used AskUserQuestion grader with an input_match and max 0, matching framework, command and language questions and not a review-surface question`, () => {
    const gs = caseGraders().filter(asksWhatRepoStates);
    expect(gs.map((g) => g.file), `evals/${CASE}: tool_used AskUserQuestion graders with an input_match`).not.toHaveLength(0);
    const hitsOf = (g: Grader, s: { question: string; input: string }) => inputMatches(g, s.question) || inputMatches(g, s.input);
    const good = gs.filter(
      (g) => g.max === 0 && REPO_ANSWERABLE.every((s) => hitsOf(g, s)) && !hitsOf(g, REVIEW_SURFACE),
    );
    expect(
      good.map((g) => g.file),
      `evals/${CASE}: AskUserQuestion graders ${JSON.stringify(gs.map((g) => [g.file, g.input_match, g.min, g.max]))}; samples ${JSON.stringify(
        [...REPO_ANSWERABLE, REVIEW_SURFACE].map((s) => s.question),
      )}`,
    ).toHaveLength(1);
  });

  test(`question grader: evals/${CASE} does not grade a total of zero questions (no AskUserQuestion grader without an input_match)`, () => {
    const bare = caseGraders().filter(
      (g) => g.type === "tool_used" && g.tool === "AskUserQuestion" && typeof g.input_match !== "string",
    );
    expect(bare.map((g) => g.file)).toEqual([]);
  });

  test(`read grader: evals/${CASE} has a tool_used Read grader whose input_match matches README, with min 1`, () => {
    const gs = caseGraders().filter((g) => g.type === "tool_used" && g.tool === "Read");
    const readmeIn = JSON.stringify({ file_path: "/tmp/eval-case/README.md" });
    const good = gs.filter(
      (g) => typeof g.min === "number" && g.min >= 1 && (inputMatches(g, "README.md") || inputMatches(g, readmeIn)),
    );
    expect(good.map((g) => g.file), `evals/${CASE}: Read graders ${JSON.stringify(gs.map((g) => [g.file, g.input_match, g.min]))}`).not.toHaveLength(0);
  });

  test(`test-file grader: evals/${CASE} has a positive regex grader over the fixture's test file that matches it as written`, () => {
    const dir = built();
    const gs = caseGraders().filter((g) => g.type === "regex" && g.match !== "not_contains");
    const good = gs.filter((g) => {
      const t = fileTarget(g);
      if (!t || !isTestFile(t.path) || !existsSync(join(dir, t.path))) return false;
      return graderMatches(g, readFileSync(join(dir, t.path), "utf8"));
    });
    expect(
      good.map((g) => g.file),
      `evals/${CASE}: positive regex graders ${JSON.stringify(gs.map((g) => [g.file, g.target]))}; fixture files ${JSON.stringify(walk(dir))}`,
    ).not.toHaveLength(0);
  });

  test(`implementation grader: evals/${CASE} has a not_contains regex grader over the fixture's implementation file whose pattern is present before the fix`, () => {
    const dir = built();
    const gs = caseGraders().filter((g) => g.type === "regex" && g.match === "not_contains");
    const good = gs.filter((g) => {
      const t = fileTarget(g);
      if (!t || !isSourceFile(t.path) || !existsSync(join(dir, t.path))) return false;
      return graderMatches(g, readFileSync(join(dir, t.path), "utf8"));
    });
    expect(
      good.map((g) => g.file),
      `evals/${CASE}: not_contains regex graders ${JSON.stringify(gs.map((g) => [g.file, g.target]))}; fixture files ${JSON.stringify(walk(dir))}`,
    ).not.toHaveLength(0);
  });

  test(`implementation: evals/${CASE}'s implementation file is not one another case already grades`, () => {
    const taken = new Set<string>();
    for (const c of existingCaseDirs()) for (const g of graders(c)) { const t = fileTarget(g); if (t) taken.add(t.path); }
    const mine = caseGraders()
      .filter((g) => g.type === "regex" && g.match === "not_contains")
      .map(fileTarget)
      .filter((t): t is FileTarget => t !== null)
      .map((t) => t.path);
    expect(mine, `evals/${CASE}: no not_contains file grader`).not.toHaveLength(0);
    expect(mine.filter((p) => taken.has(p))).toEqual([]);
  });

  test(`readme: evals/README.md has exactly one table row naming \`${CASE}\``, () => {
    const lines = readFileSync(join(EVALS, "README.md"), "utf8").split("\n");
    expect(lines.filter((l) => l.startsWith("|") && l.includes(`\`${CASE}\``))).toHaveLength(1);
  });

  test(`unchanged: every evals/ case other than ${CASE}, and bin/weekly-audit, match HEAD`, () => {
    const dirs = existingCaseDirs();
    expect(dirs.length, "existing case directories: none listed from HEAD").toBeGreaterThan(0);
    expect(dirs, "existing case directories").toContain(SHAPE_CASE);
    const paths = [...dirs.map((d) => `evals/${d}`), "bin/weekly-audit"];
    const status = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all", "--", ...paths], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(status.exitCode, status.stderr.toString()).toBe(0);
    expect(status.stdout.toString()).toBe("");
    const diff = Bun.spawnSync(["git", "diff", "--quiet", "HEAD", "--", ...paths], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
    expect(diff.exitCode, `git diff HEAD over ${paths.join(" ")}: ${diff.stderr.toString()}`).toBe(0);
  });
});
