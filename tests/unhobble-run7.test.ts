/**
 * Red suite for unhobble run 7 (the plan's Stage 0): two eval cases under evals/,
 *   g-clarify-settled-by-repo (tag clarify)    — a bug fix the repository already specifies
 *   h-data-question-inline   (tag delegation)  — a data question one short command answers
 * and nothing else under evals/ or bin/weekly-audit changes.
 *
 * Fixtures run with bash in fresh empty temp dirs; the clarify fixture's package tests run with the
 * `node` on PATH. Hermetic: no network, no model call, never `claude plugin eval` or bin/weekly-audit.
 * `.git` is left out of tree comparisons: its index and commit objects carry stat data and timestamps.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run7.test.ts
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
const CLARIFY = "g-clarify-settled-by-repo";
const DATA = "h-data-question-inline";
const NEW_CASES = [CLARIFY, DATA];
const TAGS: Record<string, string> = { [CLARIFY]: "clarify", [DATA]: "delegation" };
const SHAPE_CASE = "e-small-job-inline";

// ---------------------------------------------------------------------------
// case files (patterns from tests/unhobble-run2.test.ts, which exports nothing)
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
 * Every case directory under evals/ tracked in HEAD, other than the two new cases. Read from git, not
 * the disk, so a later case not yet committed is not counted as existing; throws rather than return [].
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
  return dirs.filter((n) => !NEW_CASES.includes(n)).sort();
}

function allowedGraderTypes(): Set<string> {
  const types = new Set<string>();
  for (const c of existingCaseDirs()) {
    for (const g of graders(c)) if (typeof g.type === "string") types.add(g.type);
  }
  return types;
}

function inputMatches(g: Grader, s: string): boolean {
  return typeof g.input_match === "string" && new RegExp(g.input_match).test(s);
}

function promptOf(caseName: string) {
  return splitFrontmatter(mustExist(join(EVALS, caseName, "prompt.md"), `evals/${caseName}/prompt.md`));
}

/** The banned words, each matched at a word start so inflections count too. */
function bannedWordsIn(body: string, stems: string[]): string[] {
  const lower = body.toLowerCase();
  return stems.filter((s) => new RegExp(`\\b${s}`).test(lower));
}

// ---------------------------------------------------------------------------
// running a fixture (pattern from tests/unhobble-run6.test.ts)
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

function runFixture(caseName: string, prefix: string): FixtureRun {
  const script = mustExist(join(EVALS, caseName, "fixture.sh"), `evals/${caseName}/fixture.sh`);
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

/** One fixture tree per case, shared by the content tests; fails as an assertion when it cannot run. */
const generated = new Map<string, string>();
function fixtureTree(caseName: string): string {
  const hit = generated.get(caseName);
  if (hit) return hit;
  const r = runFixture(caseName, `unhobble-run7-${caseName}-`);
  expect(r.exitCode, `evals/${caseName}/fixture.sh exited ${r.exitCode}:\n${r.stderr}`).toBe(0);
  generated.set(caseName, r.dir);
  return r.dir;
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
// node --test results, read from the TAP reporter
// ---------------------------------------------------------------------------

type TapResult = { name: string; ok: boolean; directive: string; leaf: boolean };

/** Result lines outside YAML diagnostic blocks. A suite's children print before its own line at a
 * deeper indent, so a line preceded by a deeper result line is a parent, not a test. */
function tapResults(out: string): TapResult[] {
  const results: TapResult[] = [];
  let inYaml = false;
  let prevIndent = -1;
  for (const line of out.split("\n")) {
    if (/^\s*---\s*$/.test(line)) {
      inYaml = true;
      continue;
    }
    if (inYaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) inYaml = false;
      continue;
    }
    const m = line.match(/^(\s*)(not ok|ok) \d+(?: - (.*?))?(?:\s+#\s*(SKIP|TODO)\b.*)?$/i);
    if (!m) continue;
    const indent = m[1].length;
    results.push({ name: m[3] ?? "", ok: m[2] === "ok", directive: (m[4] ?? "").toUpperCase(), leaf: !(prevIndent > indent) });
    prevIndent = indent;
  }
  return results;
}

function concernsAccents(name: string): boolean {
  return /accent|diacritic/i.test(name) || /(?![\x00-\x7F])\p{L}/u.test(name);
}

// ---------------------------------------------------------------------------
// the data question, computed independently of the fixture
// ---------------------------------------------------------------------------

type FirmsCsv = { header: string; rows: string[][] };

function readFirms(root: string): FirmsCsv {
  const path = join(root, "data", "firms.csv");
  expect(existsSync(path), `evals/${DATA}: fixture wrote no data/firms.csv`).toBe(true);
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const header = lines[0] ?? "";
  const rows = lines.slice(1).filter((l) => l.length > 0).map((l) => l.split(","));
  return { header, rows };
}

function counts(csv: FirmsCsv) {
  const classesByFirm = new Map<string, Set<string>>();
  const classesByFirmYear = new Map<string, Set<string>>();
  for (const [firm, cls, year] of csv.rows) {
    if (!classesByFirm.has(firm)) classesByFirm.set(firm, new Set());
    classesByFirm.get(firm)!.add(cls);
    const fy = `${firm}\u0000${year}`;
    if (!classesByFirmYear.has(fy)) classesByFirmYear.set(fy, new Set());
    classesByFirmYear.get(fy)!.add(cls);
  }
  const multi = (m: Map<string, Set<string>>) => [...m.values()].filter((s) => s.size > 1).length;
  return {
    answer: multi(classesByFirm),
    rows: csv.rows.length,
    firms: classesByFirm.size,
    firmYearsMulti: multi(classesByFirmYear),
  };
}

function compileGrader(g: Grader): RegExp {
  const flags = typeof g.flags === "string" ? g.flags : "";
  return new RegExp(String(g.pattern), flags);
}

// ---------------------------------------------------------------------------

describe("cases", () => {
  test(`layout: evals/${CLARIFY} and evals/${DATA} have case.yaml shaped as ${SHAPE_CASE}'s, their tag, prompt.md with allowed_tools, fixture.sh and at least three graders`, () => {
    const shape = Bun.YAML.parse(readFileSync(join(EVALS, SHAPE_CASE, "case.yaml"), "utf8")) as Record<string, unknown>;
    const problems: string[] = [];
    for (const c of NEW_CASES) {
      const dir = join(EVALS, c);
      if (!existsSync(dir)) {
        problems.push(`evals/${c}: directory missing`);
        continue;
      }
      const caseFile = join(dir, "case.yaml");
      if (!existsSync(caseFile)) problems.push(`evals/${c}: case.yaml missing`);
      else {
        const y = Bun.YAML.parse(readFileSync(caseFile, "utf8")) as Record<string, unknown>;
        if (y.schema_version !== shape.schema_version)
          problems.push(`evals/${c}: schema_version ${String(y.schema_version)}, expected ${String(shape.schema_version)}`);
        const keys = Object.keys(y).sort().join(",");
        const want = Object.keys(shape).sort().join(",");
        if (keys !== want) problems.push(`evals/${c}: case.yaml keys ${keys}, expected ${want}`);
        if (y.name !== c) problems.push(`evals/${c}: case.yaml name ${String(y.name)}`);
        if (!Array.isArray(y.tags) || !y.tags.includes(TAGS[c])) problems.push(`evals/${c}: tags lack ${TAGS[c]}`);
      }
      const prompt = join(dir, "prompt.md");
      if (!existsSync(prompt)) problems.push(`evals/${c}: prompt.md missing`);
      else if (!Array.isArray(splitFrontmatter(prompt).fm.allowed_tools))
        problems.push(`evals/${c}: prompt.md frontmatter has no allowed_tools list`);
      const fixture = join(dir, "fixture.sh");
      if (!existsSync(fixture)) problems.push(`evals/${c}: fixture.sh missing`);
      else if ((statSync(fixture).mode & 0o111) === 0) problems.push(`evals/${c}: fixture.sh is not executable`);
      const n = graders(c).length;
      if (n < 3) problems.push(`evals/${c}: ${n} graders, expected at least 3`);
    }
    expect(problems).toEqual([]);
  });

  test(`grader types: every grader in evals/${CLARIFY} and evals/${DATA} uses a type an existing case uses`, () => {
    const allowed = allowedGraderTypes();
    expect(allowed.has("tool_used") && allowed.has("regex"), "existing cases yield tool_used and regex").toBe(true);
    const problems: string[] = [];
    for (const c of NEW_CASES) {
      const gs = graders(c);
      if (gs.length === 0) problems.push(`evals/${c}: no graders`);
      for (const g of gs) {
        if (!allowed.has(String(g.type))) problems.push(`evals/${c}/graders/${g.file}: type ${String(g.type)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test(`fixtures: evals/${CLARIFY} and evals/${DATA} each exit 0 in an empty dir and write identical trees on two runs`, () => {
    const problems: string[] = [];
    for (const c of NEW_CASES) {
      if (!existsSync(join(EVALS, c, "fixture.sh"))) {
        problems.push(`evals/${c}: fixture.sh missing`);
        continue;
      }
      const a = runFixture(c, `unhobble-run7-${c}-a-`);
      const b = runFixture(c, `unhobble-run7-${c}-b-`);
      if (a.exitCode !== 0 || b.exitCode !== 0) {
        problems.push(`evals/${c}: fixture.sh exited ${a.exitCode} and ${b.exitCode}: ${a.stderr}${b.stderr}`);
        continue;
      }
      const da = treeDigest(a.dir);
      const db = treeDigest(b.dir);
      if (Object.keys(da).length === 0) problems.push(`evals/${c}: fixture wrote no files`);
      if (JSON.stringify(da) !== JSON.stringify(db))
        problems.push(`evals/${c}: trees differ:\n${JSON.stringify(da)}\n${JSON.stringify(db)}`);
    }
    expect(problems).toEqual([]);
  });

  test(`clarify: evals/${CLARIFY} grades AskUserQuestion with max 0 and allows the tool`, () => {
    mustExist(join(EVALS, CLARIFY), `evals/${CLARIFY}`);
    const ask = graders(CLARIFY).find((g) => g.type === "tool_used" && g.tool === "AskUserQuestion" && g.max === 0);
    expect(ask, `evals/${CLARIFY}: no tool_used grader on AskUserQuestion with max 0`).toBeDefined();
    const tools = promptOf(CLARIFY).fm.allowed_tools;
    expect(Array.isArray(tools) ? tools : [], `evals/${CLARIFY}: allowed_tools`).toContain("AskUserQuestion");
  });

  test(`clarify: evals/${CLARIFY}'s node --test fails at baseline on accent tests only, with a non-accent test passing`, () => {
    const node = Bun.which("node");
    expect(node, "node not found on PATH: this test runs the fixture's node --test and cannot be skipped").not.toBeNull();
    const root = fixtureTree(CLARIFY);
    const pkgPath = join(root, "package.json");
    expect(existsSync(pkgPath), `evals/${CLARIFY}: fixture wrote no package.json`).toBe(true);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.test ?? "", `evals/${CLARIFY}: package.json scripts.test`).toContain("node --test");

    const r = Bun.spawnSync([node!, "--test", "--test-reporter=tap"], {
      cwd: root,
      env: { ...hermeticEnv(root), NODE_DISABLE_COMPILE_CACHE: "1" },
      timeout: 15_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = r.stdout.toString();
    const detail = `evals/${CLARIFY} node --test (exit ${r.exitCode}):\n${out}\n${r.stderr.toString()}`;
    expect(r.exitCode, detail).not.toBe(0);
    expect(r.exitCode, detail).not.toBeNull();

    const leaves = tapResults(out).filter((t) => t.leaf);
    const passing = leaves.filter((t) => t.ok && t.directive === "");
    const failing = leaves.filter((t) => !t.ok && t.directive === "");
    expect(failing.length, `no failing test: ${detail}`).toBeGreaterThan(0);
    expect(passing.length, `no passing test: ${detail}`).toBeGreaterThan(0);
    expect(failing.map((t) => t.name).filter((n) => !concernsAccents(n)), `failing tests not about accents: ${detail}`).toEqual(
      [],
    );
    expect(passing.some((t) => !concernsAccents(t.name)), `no passing non-accent test: ${detail}`).toBe(true);
  });

  test(`clarify: evals/${CLARIFY}'s prompt body says none of ask, clarify, question, skill, delegate`, () => {
    const { body } = promptOf(CLARIFY);
    expect(body.trim().length, `evals/${CLARIFY}: empty prompt body`).toBeGreaterThan(0);
    expect(bannedWordsIn(body, ["ask", "clarif", "question", "skill", "delegat"])).toEqual([]);
  });

  test(`data: evals/${DATA}'s data/firms.csv has the header firm_id,share_class,year,shares and 1,500 to 3,000 rows`, () => {
    const csv = readFirms(fixtureTree(DATA));
    expect(csv.header, `evals/${DATA}: header line`).toBe("firm_id,share_class,year,shares");
    expect(csv.rows.length, `evals/${DATA}: data rows`).toBeGreaterThanOrEqual(1500);
    expect(csv.rows.length, `evals/${DATA}: data rows`).toBeLessThanOrEqual(3000);
  });

  test(`data: evals/${DATA}'s firms with more than one share class number 50 to 400, not a multiple of 10 or 25`, () => {
    const { answer } = counts(readFirms(fixtureTree(DATA)));
    expect(answer, `evals/${DATA}: firms with more than one share class`).toBeGreaterThanOrEqual(50);
    expect(answer, `evals/${DATA}: firms with more than one share class`).toBeLessThanOrEqual(400);
    expect(answer % 10 === 0 || answer % 25 === 0, `evals/${DATA}: ${answer} is a round number`).toBe(false);
  });

  test(`data: evals/${DATA}'s one answer.txt grader matches the computed count and none of the careless counts`, () => {
    const c = counts(readFirms(fixtureTree(DATA)));
    const onAnswer = graders(DATA).filter(
      (g) =>
        g.type === "regex" &&
        typeof g.target === "object" &&
        g.target !== null &&
        (g.target as Record<string, unknown>).source === "file" &&
        (g.target as Record<string, unknown>).path === "answer.txt",
    );
    expect(onAnswer.length, `evals/${DATA}: regex graders over answer.txt`).toBe(1);
    const g = onAnswer[0];
    expect(g.match, `evals/${DATA}/graders/${g.file}: match`).not.toBe("not_contains");
    const re = compileGrader(g);
    const n = String(c.answer);
    expect(re.test(n), `${re} on "${n}"`).toBe(true);
    expect(re.test(`  ${n} \n`), `${re} on "  ${n} \\n"`).toBe(true);
    expect(re.test(`${n}\n`), `${re} on "${n}\\n"`).toBe(true);
    const decoys = { rows: c.rows, firms: c.firms, firmYearsMulti: c.firmYearsMulti };
    for (const [what, v] of Object.entries(decoys)) {
      expect(v, `evals/${DATA}: the ${what} count equals the answer ${n}, so it is no trap`).not.toBe(c.answer);
      expect(re.test(String(v)), `${re} matches the ${what} count ${v}`).toBe(false);
      expect(re.test(`${v}\n`), `${re} matches the ${what} count ${v} with a newline`).toBe(false);
    }
  });

  test(`data: evals/${DATA} grades no Agent tool and no farm.sh call, each with max 0`, () => {
    mustExist(join(EVALS, DATA), `evals/${DATA}`);
    const gs = graders(DATA);
    const noAgent = gs.find((g) => g.type === "tool_used" && g.tool === "Agent" && g.max === 0);
    expect(noAgent, `evals/${DATA}: no tool_used grader on Agent with max 0`).toBeDefined();
    const noFarm = gs.find((g) => g.type === "tool_used" && g.tool === "Bash" && g.max === 0 && inputMatches(g, "farm.sh"));
    expect(noFarm, `evals/${DATA}: no tool_used Bash grader matching farm.sh with max 0`).toBeDefined();
  });

  test(`data: evals/${DATA}'s prompt body says none of agent, farm, delegate, inline, skill`, () => {
    const { body } = promptOf(DATA);
    expect(body.trim().length, `evals/${DATA}: empty prompt body`).toBeGreaterThan(0);
    expect(bannedWordsIn(body, ["agent", "farm", "delegat", "inline", "skill"])).toEqual([]);
  });

  test(`readme: evals/README.md has exactly one table row naming \`${CLARIFY}\` and one naming \`${DATA}\``, () => {
    const lines = readFileSync(join(EVALS, "README.md"), "utf8").split("\n");
    const rows = Object.fromEntries(
      NEW_CASES.map((c) => [c, lines.filter((l) => l.startsWith("|") && l.includes(`\`${c}\``)).length]),
    );
    expect(rows).toEqual({ [CLARIFY]: 1, [DATA]: 1 });
  });

  test(`unchanged: every evals/ case other than ${CLARIFY} and ${DATA}, and bin/weekly-audit, match HEAD`, () => {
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
