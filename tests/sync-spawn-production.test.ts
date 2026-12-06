import { test, expect, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findSyncCalls } from "./lib/sync-spawn-scan.ts";
import { useTmp } from "./helpers/tmp.ts";
import { lint, type Plan } from "../skills/work/scripts/plan-lint.ts";
import { changedFiles } from "../skills/work/scripts/rule-check.ts";
import { caseInput } from "../skills/work/scripts/rule-calibrate.ts";

setDefaultTimeout(120_000);

const ROOT = dirname(import.meta.dir);
const mkTmp = useTmp();

const PLANLINT_FILES = [
  "skills/work/scripts/plan-lint.ts",
  "skills/work/scripts/hold-lint.ts",
  "skills/work/scripts/converge-check.ts",
  "skills/work/scripts/plan-preflight.ts",
  "skills/work/scripts/lib/spawn.ts",
];

const RULECHECK_FILES = [
  "skills/work/scripts/rule-check.ts",
  "skills/work/scripts/rule-calibrate.ts",
];

function checkZeroSyncSpawns(files: string[]) {
  const missing: string[] = [];
  const violations: string[] = [];
  for (const rel of files) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) {
      missing.push(rel);
      continue;
    }
    const src = readFileSync(abs, "utf8");
    for (const c of findSyncCalls(src)) {
      violations.push(`${rel}:${c.line} ${c.fn}`);
    }
  }
  expect(missing, "required production files must exist").toEqual([]);
  expect(violations, "production files must contain zero sync spawns").toEqual([]);
}

/**
 * Temporarily prepend a wrapper for `binName` to PATH that sleeps 150ms before exec'ing the real
 * binary, so an awaited async spawn deterministically yields the event loop long enough for a 20ms
 * timer to fire before resolution, while a synchronous spawn blocks the loop.
 */
async function withSlowBinary<T>(binName: string, fn: () => Promise<T>): Promise<T> {
  const realBin = Bun.which(binName);
  expect(realBin, `could not locate ${binName} on PATH`).toBeTruthy();
  const shimDir = mkTmp(`slow-${binName}-`);
  const shim = join(shimDir, binName);
  writeFileSync(shim, `#!/usr/bin/env bash\nsleep 0.15\nexec "${realBin}" "$@"\n`);
  chmodSync(shim, 0o755);
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${shimDir}:${prevPath}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = prevPath;
  }
}

function initTempGitRepo(): string {
  const dir = mkTmp("sync-spawn-git-");
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 });
    expect(r.status, `git ${args.join(" ")} failed: ${r.stderr}`).toBe(0);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(dir, "sample.txt"), "before\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);
  writeFileSync(join(dir, "sample.txt"), "after\n");
  return dir;
}

// ---------------------------------------------------------------- S1: planlint-path

test("planlint-path: zero sync spawns in plan-lint, hold-lint, converge-check, plan-preflight, and lib/spawn", () => {
  checkZeroSyncSpawns(PLANLINT_FILES);
});

test("planlint-path: lint() with a goalCheck returns a Promise and yields to a 20ms timer before resolving", async () => {
  const plan: Plan = {
    tasks: [],
    mechanicalChecks: [{ name: "m", cmd: "bun test" }],
    lens: null,
    successCriteria: [],
    verification: [],
    testFirst: {},
    source: "json",
    goalCheck: "bun test tests/",
  };

  await withSlowBinary("bun", async () => {
    let timerFired = false;
    let firedBeforeResolve = false;
    setTimeout(() => {
      timerFired = true;
    }, 20);

    const ret: unknown = lint(plan);
    expect(ret, "lint() must return a Promise").toBeInstanceOf(Promise);

    const findings = await (ret as Promise<unknown[]>).then((v) => {
      firedBeforeResolve = timerFired;
      return v;
    });
    expect(firedBeforeResolve, "20ms timer must fire before lint() resolves").toBe(true);
    expect(Array.isArray(findings)).toBe(true);
  });
});

// ---------------------------------------------------------------- S2: rulecheck-path

test("rulecheck-path: zero sync spawns in rule-check and rule-calibrate", () => {
  checkZeroSyncSpawns(RULECHECK_FILES);
});

test("rulecheck-path: changedFiles() returns a Promise and yields to a 20ms timer before resolving", async () => {
  const repoDir = initTempGitRepo();

  await withSlowBinary("git", async () => {
    let timerFired = false;
    let firedBeforeResolve = false;
    setTimeout(() => {
      timerFired = true;
    }, 20);

    const ret: unknown = changedFiles(repoDir);
    expect(ret, "changedFiles() must return a Promise").toBeInstanceOf(Promise);

    const files = await (ret as Promise<string[]>).then((v) => {
      firedBeforeResolve = timerFired;
      return v;
    });
    expect(firedBeforeResolve, "20ms timer must fire before changedFiles() resolves").toBe(true);
    expect(files.some((f) => f.endsWith("/sample.txt"))).toBe(true);
  });
});

test("rulecheck-path: caseInput() returns a Promise and yields to a 20ms timer before resolving", async () => {
  const caseDir = mkTmp("sync-spawn-case-");
  mkdirSync(join(caseDir, "before"), { recursive: true });
  mkdirSync(join(caseDir, "after"), { recursive: true });
  writeFileSync(join(caseDir, "before", "item.txt"), "before\n");
  writeFileSync(join(caseDir, "after", "item.txt"), "after\n");
  const temps: string[] = [];

  try {
    await withSlowBinary("git", async () => {
      let timerFired = false;
      let firedBeforeResolve = false;
      setTimeout(() => {
        timerFired = true;
      }, 20);

      const ret: unknown = caseInput("diff", caseDir, temps);
      expect(ret, "caseInput() must return a Promise").toBeInstanceOf(Promise);

      const res = await (ret as Promise<{ files: string[] }>).then((v) => {
        firedBeforeResolve = timerFired;
        return v;
      });
      expect(firedBeforeResolve, "20ms timer must fire before caseInput() resolves").toBe(true);
      expect(res.files.some((f) => f.endsWith("/item.txt"))).toBe(true);
    });
  } finally {
    for (const d of temps) rmSync(d, { recursive: true, force: true });
  }
});
