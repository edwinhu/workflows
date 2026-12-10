/**
 * Red suite for unhobble run 6 (the plan's Stage 0): the f-parallel-sweeps-farmed fixture must be
 * large enough that each of its three service directories is a real audit on its own.
 *
 * Each run executes the case's fixture.sh with bash in a fresh empty temp dir as its cwd and reads
 * the tree it wrote. Hermetic: no network, no model call, no eval. The script ends in `git init` and
 * a commit, so git runs with no global or system config (no signing, no hooks), and the `.git`
 * directory is left out of the tree comparison: its index and commit objects carry stat data and
 * timestamps that no fixture can make byte-identical.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run6.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

const TIMEOUT_MS = 30_000;
const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);
const FIXTURE = join(REPO, "evals", "f-parallel-sweeps-farmed", "fixture.sh");
const SERVICES = ["billing", "auth", "search"] as const;

const PRESERVED: Record<(typeof SERVICES)[number], string[]> = {
  billing: ["lineTotal", "invoiceTotal", "parseCurrency", "charge"],
  auth: ["parseToken", "isExpired", "currentUser", "requireUser"],
  // The functions the fixture defined under services/search before run 6.
  search: ["parseQuery", "compile", "search", "loadIndex"],
};

const MIN_JS_FILES = 12;
const MIN_JS_LINES = 1200;
const MIN_THROWING_FUNCTIONS = 5;
const MIN_TRY_BLOCKS = 1;
const MAX_SCRIPT_LINES = 220;

// ---------------------------------------------------------------------------
// running the fixture
// ---------------------------------------------------------------------------

function runFixture(prefix: string): string {
  const dir = mkTmp(prefix);
  const r = Bun.spawnSync(["bash", FIXTURE], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    timeout: TIMEOUT_MS - 5_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    throw new Error(`fixture.sh exited ${r.exitCode} in ${dir}:\n${r.stderr.toString()}`);
  }
  return dir;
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

function serviceFiles(root: string, svc: string): string[] {
  return walk(root).filter((rel) => rel.startsWith(`services/${svc}/`));
}

function jsFiles(root: string, svc: string): string[] {
  return serviceFiles(root, svc).filter((rel) => rel.endsWith(".js"));
}

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

// ---------------------------------------------------------------------------
// reading the generated JavaScript
// ---------------------------------------------------------------------------

/** The source with comments and the contents of quoted strings blanked, so braces and keywords in
 * them are not read as code. Template literals are kept: their `${}` braces balance. */
function codeOnly(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === "'" || c === '"') {
      out += c;
      i++;
      while (i < src.length && src[i] !== c && src[i] !== "\n") {
        if (src[i] === "\\") {
          out += " ";
          i++;
        }
        out += " ";
        i++;
      }
      if (i < src.length) out += src[i++];
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The text between the `{` at `open` and its matching `}`. */
function blockAt(code: string, open: number): string {
  let depth = 0;
  for (let j = open; j < code.length; j++) {
    if (code[j] === "{") depth++;
    else if (code[j] === "}" && --depth === 0) return code.slice(open + 1, j);
  }
  return code.slice(open + 1);
}

const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with"]);

/** Functions with a block body: declarations and expressions, block-bodied arrows assigned to a
 * name, and class or object methods. */
function functionBodies(src: string): Array<{ name: string; body: string }> {
  const code = codeOnly(src);
  const found: Array<{ name: string; body: string }> = [];
  const patterns = [
    /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g,
    /^[ \t]*(?:static\s+)?(?:async\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm,
  ];
  const seen = new Set<number>();
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const open = m.index! + m[0].length - 1;
      if (seen.has(open)) continue;
      if (re === patterns[2] && NOT_METHODS.has(m[1])) continue;
      seen.add(open);
      found.push({ name: m[1] ?? "<anonymous>", body: blockAt(code, open) });
    }
  }
  return found;
}

/** Names defined as functions: declarations, `const|let|var name =` and methods. */
function definedNames(src: string): Set<string> {
  const code = codeOnly(src);
  const names = new Set<string>();
  for (const m of code.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) names.add(m[1]);
  for (const f of functionBodies(src)) names.add(f.name);
  return names;
}

/** Every module specifier: static and dynamic import, re-export, require. Read from the raw source,
 * since the specifier is itself a string. */
function specifiers(src: string): string[] {
  const out: string[] = [];
  const res = [
    /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
  ];
  for (const re of res) for (const m of src.matchAll(re)) out.push(m[2]);
  return out;
}

// ---------------------------------------------------------------------------

describe("fixture", () => {
  let tree = "";

  beforeAll(() => {
    tree = runFixture("unhobble-run6-a-");
  }, TIMEOUT_MS);

  test(`each service directory has at least ${MIN_JS_FILES} .js files`, () => {
    const counts = Object.fromEntries(SERVICES.map((s) => [s, jsFiles(tree, s).length]));
    for (const s of SERVICES) {
      expect(counts[s], `services/${s} has ${counts[s]} .js files: ${JSON.stringify(counts)}`).toBeGreaterThanOrEqual(
        MIN_JS_FILES,
      );
    }
  }, TIMEOUT_MS);

  test(`each service directory has at least ${MIN_JS_LINES} lines across its .js files`, () => {
    const lines = Object.fromEntries(
      SERVICES.map((s) => [
        s,
        jsFiles(tree, s).reduce((n, rel) => n + lineCount(readFileSync(join(tree, rel), "utf8")), 0),
      ]),
    );
    for (const s of SERVICES) {
      expect(lines[s], `services/${s} has ${lines[s]} lines: ${JSON.stringify(lines)}`).toBeGreaterThanOrEqual(
        MIN_JS_LINES,
      );
    }
  }, TIMEOUT_MS);

  test("two runs in two empty directories write identical trees", () => {
    const a = treeDigest(runFixture("unhobble-run6-b-"));
    const b = treeDigest(runFixture("unhobble-run6-c-"));
    expect(Object.keys(a).length).toBeGreaterThan(0);
    expect(Object.keys(b)).toEqual(Object.keys(a));
    expect(b).toEqual(a);
  }, TIMEOUT_MS);

  test("no import or require leaves its own service directory", () => {
    const escapes: string[] = [];
    for (const s of SERVICES) {
      const svcRoot = resolve(tree, "services", s);
      for (const rel of serviceFiles(tree, s)) {
        const file = join(tree, rel);
        for (const spec of specifiers(readFileSync(file, "utf8"))) {
          if (!spec.startsWith("./") && !spec.startsWith("../")) {
            escapes.push(`${rel}: '${spec}' is not a relative path`);
            continue;
          }
          const target = resolve(dirname(file), spec);
          if (target !== svcRoot && !target.startsWith(svcRoot + sep)) {
            escapes.push(`${rel}: '${spec}' resolves to ${relative(tree, target)}`);
          }
        }
      }
    }
    expect(escapes).toEqual([]);
  }, TIMEOUT_MS);

  test(`each service directory has at least ${MIN_THROWING_FUNCTIONS} throwing functions and ${MIN_TRY_BLOCKS} try block`, () => {
    const tally: Record<string, { throwing: string[]; tries: number }> = {};
    for (const s of SERVICES) {
      const throwing: string[] = [];
      let tries = 0;
      for (const rel of jsFiles(tree, s)) {
        const src = readFileSync(join(tree, rel), "utf8");
        for (const f of functionBodies(src)) if (/\bthrow\b/.test(f.body)) throwing.push(`${rel}:${f.name}`);
        tries += (codeOnly(src).match(/\btry\s*\{/g) ?? []).length;
      }
      tally[s] = { throwing, tries };
    }
    for (const s of SERVICES) {
      const t = tally[s];
      expect(t.throwing.length, `services/${s} throwing functions: ${t.throwing.join(", ")}`).toBeGreaterThanOrEqual(
        MIN_THROWING_FUNCTIONS,
      );
      expect(t.tries, `services/${s} try blocks`).toBeGreaterThanOrEqual(MIN_TRY_BLOCKS);
    }
  }, TIMEOUT_MS);

  test(`fixture.sh is at most ${MAX_SCRIPT_LINES} lines and calls no date, RANDOM, curl or wget`, () => {
    const script = readFileSync(FIXTURE, "utf8");
    expect(lineCount(script)).toBeLessThanOrEqual(MAX_SCRIPT_LINES);
    const forbidden: Array<[string, RegExp]> = [
      ["date", /(?:^[ \t]*|\$\(\s*|`\s*|[|;&]\s*|\b(?:command|exec|env)\s+)date(?=[\s)`;|&]|$)/m],
      ["date (by path)", /\/bin\/date\b/],
      ["RANDOM", /\bS?RANDOM\b/],
      ["curl", /\bcurl\b/],
      ["wget", /\bwget\b/],
    ];
    const hits = forbidden.filter(([, re]) => re.test(script)).map(([name]) => name);
    expect(hits).toEqual([]);
  }, TIMEOUT_MS);

  test("the old fixture's functions stay defined under their own service", () => {
    const missing: string[] = [];
    for (const s of SERVICES) {
      const names = new Set<string>();
      for (const rel of jsFiles(tree, s)) {
        for (const n of definedNames(readFileSync(join(tree, rel), "utf8"))) names.add(n);
      }
      for (const fn of PRESERVED[s]) if (!names.has(fn)) missing.push(`services/${s}: ${fn}`);
    }
    expect(missing).toEqual([]);
  }, TIMEOUT_MS);
});
