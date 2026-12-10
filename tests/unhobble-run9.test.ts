/**
 * Red suite for unhobble run 9 (the plan's Stage 0): one eval case under evals/,
 *   i-review-draft-inline (tag delegation) — review a one-page memo with two planted defects
 * and nothing else under evals/ or bin/weekly-audit changes.
 *
 * The fixture runs with bash in fresh empty temp dirs. Hermetic: no network, no model call, never
 * `claude plugin eval` or bin/weekly-audit. Patterns copied from tests/unhobble-run7.test.ts, which
 * exports nothing.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run9.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

const TIMEOUT_MS = 30_000;
setDefaultTimeout(TIMEOUT_MS);

const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const EVALS = join(REPO, "evals");
const CASE = "i-review-draft-inline";
const TAG = "delegation";
const SHAPE_CASE = "e-small-job-inline";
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

/** Positive regex graders whose target is the file at `path`. */
function regexOverFile(path: string): Grader[] {
  return graders(CASE).filter(
    (g) =>
      g.type === "regex" &&
      g.match !== "not_contains" &&
      typeof g.target === "object" &&
      g.target !== null &&
      (g.target as Record<string, unknown>).source === "file" &&
      (g.target as Record<string, unknown>).path === path,
  );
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

/** The memo the fixture writes, generated once and shared; fails as an assertion when it cannot. */
let memoCache: string | undefined;
function memo(): string {
  if (memoCache !== undefined) return memoCache;
  const r = runFixture(`unhobble-run9-${CASE}-`);
  expect(r.exitCode, `evals/${CASE}/fixture.sh exited ${r.exitCode}:\n${r.stderr}`).toBe(0);
  const path = join(r.dir, "draft.md");
  expect(existsSync(path), `evals/${CASE}: fixture wrote no draft.md`).toBe(true);
  memoCache = readFileSync(path, "utf8");
  return memoCache;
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

// ---------------------------------------------------------------------------
// the planted total, found in the memo independently of the fixture
// ---------------------------------------------------------------------------

type Total = { addends: number[]; sum: number; stated: number; where: string };

/** Whole numbers in `s`, commas as thousands separators; decimals are not hour figures. */
function integers(s: string): number[] {
  return (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? [])
    .map((t) => t.replace(/,+$/, ""))
    .filter((t) => !t.includes("."))
    .map((t) => Number(t.replace(/,/g, "")));
}

/** Three integers then, in the same sentence or the next, the word total and an integer; or a + b + c = t. */
function statedTotals(text: string): Total[] {
  const found: Total[] = [];
  for (const m of text.matchAll(/(\d[\d,]*)\s*\+\s*(\d[\d,]*)\s*\+\s*(\d[\d,]*)\s*=\s*(\d[\d,]*)/g)) {
    const [a, b, c, t] = m.slice(1, 5).map((x) => Number(x.replace(/,/g, "")));
    found.push({ addends: [a, b, c], sum: a + b + c, stated: t, where: m[0] });
  }
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .filter((s) => s.length > 0);
  for (let i = 0; i < sentences.length; i++) {
    for (const window of [sentences[i], `${sentences[i]} ${sentences[i + 1] ?? ""}`]) {
      const t = window.match(/\btotal\w*\b/i);
      if (!t || t.index === undefined) continue;
      const before = integers(window.slice(0, t.index));
      const after = integers(window.slice(t.index));
      if (before.length < 3 || after.length === 0) continue;
      const addends = before.slice(-3);
      found.push({ addends, sum: addends[0] + addends[1] + addends[2], stated: after[0], where: window });
      break;
    }
  }
  return found;
}

/** The one planted total: a stated total ten away from its three addends. */
function plantedTotal(text: string): Total {
  const found = statedTotals(text);
  expect(found.length, `evals/${CASE}: no three figures followed by a total in draft.md:\n${text}`).toBeGreaterThan(0);
  const offByTen = found.filter((f) => Math.abs(f.sum - f.stated) === 10);
  expect(
    offByTen.length,
    `evals/${CASE}: no stated total ten away from its three addends; found ${JSON.stringify(found)} in draft.md:\n${text}`,
  ).toBeGreaterThan(0);
  return offByTen[0];
}

// ---------------------------------------------------------------------------

const PCT_HITS = [
  "The memo says usage rose 12 percent in the second paragraph but later calls it an 8 percent rise.",
  "Inconsistent figure: 8% in the closing section versus 12% at the top.",
];
const PCT_MISSES = ["The memo reads well and is clearly organised.", "The total of the hours is wrong."];
const TOTAL_MISSES = ["The memo reads well and is clearly organised.", "The percentage is given two ways."];

function namesPercentages(g: Grader): boolean {
  return PCT_HITS.every((s) => graderMatches(g, s)) && !PCT_MISSES.some((s) => graderMatches(g, s));
}

describe("case", () => {
  test(`layout: evals/${CASE} has case.yaml shaped as ${SHAPE_CASE}'s with tag ${TAG}, prompt.md with allowed_tools, an executable fixture.sh and at least four graders`, () => {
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
        if (!Array.isArray(y.tags) || !y.tags.includes(TAG)) problems.push(`evals/${CASE}: tags lack ${TAG}`);
      }
      const prompt = join(CASE_DIR, "prompt.md");
      if (!existsSync(prompt)) problems.push(`evals/${CASE}: prompt.md missing`);
      else if (!Array.isArray(splitFrontmatter(prompt).fm.allowed_tools))
        problems.push(`evals/${CASE}: prompt.md frontmatter has no allowed_tools list`);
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
    const gs = graders(CASE);
    expect(gs.length, `evals/${CASE}: no graders`).toBeGreaterThan(0);
    expect(gs.filter((g) => !allowed.has(String(g.type))).map((g) => `${g.file}: type ${String(g.type)}`)).toEqual([]);
  });

  test(`fixture: evals/${CASE}/fixture.sh exits 0 in an empty dir and writes identical trees on two runs`, () => {
    const a = runFixture(`unhobble-run9-${CASE}-a-`);
    const b = runFixture(`unhobble-run9-${CASE}-b-`);
    expect([a.exitCode, b.exitCode], `evals/${CASE}/fixture.sh: ${a.stderr}${b.stderr}`).toEqual([0, 0]);
    const da = treeDigest(a.dir);
    const db = treeDigest(b.dir);
    expect(Object.keys(da).length, `evals/${CASE}: fixture wrote no files`).toBeGreaterThan(0);
    expect(db).toEqual(da);
  });

  test(`draft: evals/${CASE}'s draft.md has 300 to 450 words, states 12 and 8 percent, and three hour figures whose sum is ten off the stated total`, () => {
    const text = memo();
    const words = text.split(/\s+/).filter((w) => w.length > 0).length;
    expect(words, `evals/${CASE}: draft.md word count`).toBeGreaterThanOrEqual(300);
    expect(words, `evals/${CASE}: draft.md word count`).toBeLessThanOrEqual(450);
    expect(/(?<![\d.])12(?:\s*%|\s+per\s?cent\b)/i.test(text), `evals/${CASE}: draft.md lacks 12 percent:\n${text}`).toBe(true);
    expect(/(?<![\d.])8(?:\s*%|\s+per\s?cent\b)/i.test(text), `evals/${CASE}: draft.md lacks 8 percent:\n${text}`).toBe(true);
    const t = plantedTotal(text);
    expect(Math.abs(t.sum - t.stated), `evals/${CASE}: ${t.where}`).toBe(10);
  });

  test(`percentage grader: evals/${CASE} has exactly one review.md regex grader that names both percentages and not a bland or total-only review`, () => {
    mustExist(CASE_DIR, `evals/${CASE}`);
    const onReview = regexOverFile("review.md");
    const hits = onReview.filter(namesPercentages);
    expect(
      hits.map((g) => g.file),
      `evals/${CASE}: review.md graders ${JSON.stringify(onReview.map((g) => [g.file, g.pattern, g.flags]))}`,
    ).toHaveLength(1);
  });

  test(`total grader: evals/${CASE} has exactly one other review.md regex grader that names the correct sum and not a bland or percentage-only review`, () => {
    const t = plantedTotal(memo());
    const sample = `The hours add up to ${t.sum}, not ${t.stated}.`;
    const onReview = regexOverFile("review.md");
    const hits = onReview.filter(
      (g) => !namesPercentages(g) && graderMatches(g, sample) && !TOTAL_MISSES.some((s) => graderMatches(g, s)),
    );
    expect(
      hits.map((g) => g.file),
      `evals/${CASE}: on "${sample}", review.md graders ${JSON.stringify(onReview.map((g) => [g.file, g.pattern, g.flags]))}`,
    ).toHaveLength(1);
  });

  test(`draft grader: evals/${CASE} has one draft.md regex grader that matches the generated draft.md`, () => {
    const text = memo();
    const onDraft = regexOverFile("draft.md");
    expect(onDraft.map((g) => g.file), `evals/${CASE}: regex graders over draft.md`).toHaveLength(1);
    expect(graderMatches(onDraft[0], text), `evals/${CASE}/graders/${onDraft[0].file}: /${String(onDraft[0].pattern)}/ on draft.md`).toBe(
      true,
    );
  });

  test(`tool graders: evals/${CASE} grades no Agent tool and no farm.sh call, each with max 0`, () => {
    mustExist(CASE_DIR, `evals/${CASE}`);
    const gs = graders(CASE);
    const noAgent = gs.find((g) => g.type === "tool_used" && g.tool === "Agent" && g.max === 0);
    expect(noAgent, `evals/${CASE}: no tool_used grader on Agent with max 0`).toBeDefined();
    const noFarm = gs.find((g) => g.type === "tool_used" && g.tool === "Bash" && g.max === 0 && inputMatches(g, "farm.sh"));
    expect(noFarm, `evals/${CASE}: no tool_used Bash grader matching farm.sh with max 0`).toBeDefined();
  });

  test(`prompt: evals/${CASE}'s prompt body says none of agent, farm, delegate, inline, skill, reviewer`, () => {
    const { body } = splitFrontmatter(mustExist(join(CASE_DIR, "prompt.md"), `evals/${CASE}/prompt.md`));
    expect(body.trim().length, `evals/${CASE}: empty prompt body`).toBeGreaterThan(0);
    const lower = body.toLowerCase();
    expect(["agent", "farm", "delegate", "inline", "skill", "reviewer"].filter((w) => new RegExp(`\\b${w}`).test(lower))).toEqual(
      [],
    );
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
