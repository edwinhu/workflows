import { test, expect, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);

const ROOT = dirname(import.meta.dir);
const LOAD_CONSTRAINTS = join(ROOT, "scripts", "load-constraints.ts");
const WORK_DISPATCH = join(ROOT, "skills", "work", "scripts", "work-dispatch.sh");
const mkTmp = useTmp();

const DEV_REFS = [
  join(ROOT, "skills", "dev", "references", "tdd.md"),
  join(ROOT, "skills", "dev", "references", "writing-good-tests.md"),
  join(ROOT, "skills", "dev", "references", "lens-security.md"),
  join(ROOT, "skills", "dev", "references", "lens-performance.md"),
];

/** Extract every top-level `## ` heading line outside fenced code blocks. */
function h2Headings(md: string): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const line of md.split("\n")) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.startsWith("## ")) headings.push(line);
  }
  return headings;
}

test("load-constraints --ref-digests outputs a JSON digest map preserving every ## heading without fenced code", () => {
  const r = spawnSync("bun", [LOAD_CONSTRAINTS, "--ref-digests", ...DEV_REFS], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(r.status, `stderr: ${r.stderr}\nstdout: ${r.stdout}`).toBe(0);

  let digests: Record<string, string>;
  try {
    digests = JSON.parse(r.stdout);
  } catch (e) {
    throw new Error(`--ref-digests stdout was not valid JSON: ${e}\nstdout:\n${r.stdout}`);
  }
  expect(typeof digests).toBe("object");
  expect(digests).not.toBeNull();
  expect(Object.keys(digests).sort()).toEqual([...DEV_REFS].sort());

  for (const refPath of DEV_REFS) {
    const raw = readFileSync(refPath, "utf8");
    const digest = digests[refPath];
    expect(typeof digest, `digest for ${refPath}`).toBe("string");
    expect(digest.length, `digest for ${refPath} must be non-empty`).toBeGreaterThan(0);

    for (const heading of h2Headings(raw)) {
      expect(digest, `${refPath} digest missing heading: ${heading}`).toContain(heading);
    }

    const rawBytes = Buffer.byteLength(raw, "utf8");
    const digestBytes = Buffer.byteLength(digest, "utf8");
    expect(
      digestBytes,
      `${refPath} digest (${digestBytes} B) must not exceed raw (${rawBytes} B)`,
    ).toBeLessThanOrEqual(rawBytes);
    expect(
      digest.split("\n").filter(l => /^\s*```/.test(l)),
      `${refPath} digest keeps fenced code`,
    ).toEqual([]);
  }

  const wgtPath = join(ROOT, "skills", "dev", "references", "writing-good-tests.md");
  expect(digests[wgtPath]).toContain("Mutation Check");
  expect(digests[wgtPath]).toContain("Warning Signs");
});

test("work-dispatch.sh dry run fills args.preview.json refDigests for the exact union of task and lens refs", () => {
  const dir = mkTmp("ref-digests-dispatch-");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const checkScript = join(dir, "scripts", "check.sh");
  writeFileSync(checkScript, '#!/usr/bin/env bash\necho "1 failed, 0 passed"\nexit 1\n');
  chmodSync(checkScript, 0o755);

  const [tdd, writingGoodTests, lensSecurity, lensPerformance] = DEV_REFS;
  const planPath = join(dir, "plan.md");
  const args = {
    projectDir: dir,
    goal: "verify refDigests population in dry run",
    tasks: [
      {
        id: "T1",
        name: "one",
        work: "do the thing",
        writablePaths: ["src/"],
        refs: [tdd, writingGoodTests],
        redCommand: "bash scripts/check.sh",
        acceptance: "`bash scripts/check.sh` exits 0",
      },
    ],
    mechanicalChecks: [{ name: "tests", cmd: "bun test" }],
    lens: {
      agentType: "Explore",
      refs: [lensSecurity, lensPerformance, writingGoodTests],
      prompt: "raise MAJOR when the work is wrong",
    },
  };
  writeFileSync(
    planPath,
    `# Plan\n\n## Run sizing\n\nnothing parked\n\n<!-- work:dispatch\n${JSON.stringify({ runId: "ref-digests-dryrun", args }, null, 2)}\n-->\n`,
  );

  const r = spawnSync(
    "bash",
    [WORK_DISPATCH, "--provider", "claude", "--no-red-probe", "--no-mech-probe", "--no-suite-lint", planPath],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, WORK_DISPATCH_DRYRUN: "1" },
    },
  );
  expect(r.status, `work-dispatch dry run failed:\n${r.stdout}\n${r.stderr}`).toBe(0);

  const previewPath = join(dir, ".work", "ref-digests-dryrun", "args.preview.json");
  expect(existsSync(previewPath)).toBe(true);
  const built = JSON.parse(readFileSync(previewPath, "utf8"));
  expect(typeof built.refDigests).toBe("object");
  expect(built.refDigests).not.toBeNull();
  expect(Object.keys(built.refDigests).sort()).toEqual([...DEV_REFS].sort());
  for (const refPath of DEV_REFS) {
    expect(typeof built.refDigests[refPath]).toBe("string");
    expect(built.refDigests[refPath].length).toBeGreaterThan(0);
  }
});
