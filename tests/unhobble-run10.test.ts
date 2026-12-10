/**
 * Red suite for unhobbling run 10 (two engine fixes found during runs 1 to 9).
 *
 *   resume    — skills/farm-out/scripts/farm.sh, driven with a stub `claude-code` on PATH and a temp
 *               FARM_OUTCOMES: a row with `resume: "<rowId>"` measures its expect artifact's freshness
 *               from the START of the row it resumes (the leading timestamp of that rowId), so an
 *               artifact the capped predecessor wrote is accepted; an artifact older than that start,
 *               or a missing one, still fails; a row without resume is checked against its own start.
 *   goal-lint — skills/work/scripts/plan-lint.ts over an args.json: a goal sentence hold-lint refuses
 *               as CRITICAL is reported as a critical finding on args.goal, with or without a
 *               goalCheck; a goalCheck finding (round verdict) is still reported once.
 *
 * Hermetic: a stub wrapper only, never a model call, never a write under $HOME/.local/state.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnAsync } from "./helpers/async-spawn.ts";
import { isolatedEnv } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(60_000);
const mkTmp = useTmp();
const ROOT = dirname(import.meta.dir);
const FARM = join(ROOT, "skills", "farm-out", "scripts", "farm.sh");
const PLAN_LINT = join(ROOT, "skills", "work", "scripts", "plan-lint.ts");

describe("resume", () => {
  const STUB_SID = "10a10a10-0000-4000-8000-0000000000aa";
  const PRIOR_SID = "10b10b10-1111-4222-8333-0000000000bb";
  const EXPECT = "out/report.md";
  const NOT_WRITTEN = "not written this run";

  // Records its argv, counts its invocations, swallows the prompt and writes NOTHING into the cwd;
  // prints a stream-json shaped like the real wrapper's (system/init, one assistant message, result).
  const STUB = [
    "#!/usr/bin/env bash",
    'jq -cn \'$ARGS.positional\' --args -- "$@" > "$STUB_ARGV_FILE"',
    'echo call >> "$STUB_CALLS_FILE"',
    "cat > /dev/null",
    `SID='${STUB_SID}'`,
    'printf \'{"type":"system","subtype":"init","session_id":"%s","model":"stub","tools":[]}\\n\' "$SID"',
    'printf \'{"type":"assistant","message":{"id":"m1","model":"stub","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"output_tokens":5}},"session_id":"%s"}\\n\' "$SID"',
    'printf \'{"type":"result","subtype":"success","result":"done","num_turns":1,"session_id":"%s"}\\n\' "$SID"',
    "",
  ].join("\n");

  const nowS = () => Math.floor(Date.now() / 1000);
  // farm.sh's RUN_STAMP: `date -u +%Y%m%dT%H%M%SZ`, the leading field of every rowId.
  const stamp = (epochS: number) => new Date(epochS * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const iso = (epochS: number) => new Date(epochS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  // A capped predecessor as farm.sh records it, whose rowId says it STARTED at startS.
  const priorRow = (startS: number) => {
    const rowId = `${stamp(startS)}-4310-10c0ffee-0`;
    return {
      rowId,
      line: {
        type: "row", rowId, ts: iso(startS + 600), cwd: "/w", label: "capped-writer", kind: "script",
        route: { source: "flag", provider: "claude", model: null, candidate: null },
        promptSha256: "a".repeat(64), promptLength: 10, exit: 0, ok: false, missing: [], capped: "requests",
        turns: 250, tokensW: 1000, effort: null, capNote: true, sessionId: PRIOR_SID,
      },
    };
  };

  interface Rig { status: number | null; stderr: string; stdout: string; rows: any[]; argv: string[] | null; calls: number }

  // artifactMtimeS: undefined -> no artifact at all; otherwise a non-empty artifact with that mtime.
  async function rig(task: object, opts: { seed?: object[]; artifactMtimeS?: number }): Promise<Rig> {
    const root = mkTmp("unhobble10-farm-");
    const bin = join(root, "bin");
    const cwd = join(root, "cwd");
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, "claude-code"), STUB);
    chmodSync(join(bin, "claude-code"), 0o755);
    if (opts.artifactMtimeS !== undefined) {
      const art = join(cwd, EXPECT);
      mkdirSync(dirname(art), { recursive: true });
      writeFileSync(art, "# report the capped row wrote\n");
      utimesSync(art, opts.artifactMtimeS, opts.artifactMtimeS);
    }
    const outcomes = join(root, "farm-outcomes.jsonl");
    if (opts.seed) writeFileSync(outcomes, opts.seed.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const tasksFile = join(root, "tasks.json");
    writeFileSync(tasksFile, JSON.stringify([task]));
    const argvFile = join(root, "argv.json");
    const callsFile = join(root, "calls.txt");
    const r = await spawnAsync("bash", [FARM, "--provider", "claude", "--tasks", tasksFile, "--cwd", cwd], {
      cwd: root,
      timeout: 50_000,
      env: isolatedEnv(root, {
        PATH: `${bin}:${process.env.PATH}`,
        FARM_OUT_CHILD: "1",
        FARM_OUTCOMES: outcomes,
        STUB_ARGV_FILE: argvFile,
        STUB_CALLS_FILE: callsFile,
      }),
    });
    const rows = existsSync(outcomes)
      ? readFileSync(outcomes, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === "row")
      : [];
    return {
      status: r.status,
      stderr: r.stderr,
      stdout: r.stdout,
      rows,
      argv: existsSync(argvFile) ? JSON.parse(readFileSync(argvFile, "utf8")) : null,
      calls: existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).length : 0,
    };
  }

  const task = (label: string, extra: object = {}) =>
    ({ label, workflow: "none", kind: "script", prompt: `ROW-${label}`, expect: EXPECT, ...extra });
  const rowOf = (x: Rig, label: string) => {
    const r = x.rows.find((o) => o.label === label);
    expect(r, `no outcome row for ${label}; status ${x.status}; stderr: ${x.stderr}`).toBeDefined();
    return r;
  };
  const resumedWith = (x: Rig) => {
    const at = (x.argv ?? []).indexOf("--resume");
    return at < 0 ? undefined : x.argv![at + 1];
  };

  test("resume: a resumed row accepts the artifact its capped predecessor wrote after that row started", async () => {
    const t = nowS();
    const prior = priorRow(t - 3600);
    // Written by the capped row: after its start, before the resumed row starts.
    const x = await rig(task("cont-ok", { resume: prior.rowId }), { seed: [prior.line], artifactMtimeS: t - 1800 });
    expect(x.calls, x.stderr).toBe(1);
    expect(resumedWith(x)).toBe(PRIOR_SID);
    const r = rowOf(x, "cont-ok");
    expect(r.resumedFrom).toBe(prior.rowId);
    expect(r.missing, JSON.stringify(r)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(NOT_WRITTEN);
    expect(x.stdout).not.toContain(NOT_WRITTEN);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(x.status, x.stderr).toBe(0);
  });

  test("resume: a resumed row still fails on an artifact older than the start of the row it continues", async () => {
    const t = nowS();
    const prior = priorRow(t - 3600);
    const x = await rig(task("cont-stale", { resume: prior.rowId }), { seed: [prior.line], artifactMtimeS: t - 7200 });
    expect(x.calls, x.stderr).toBe(1);
    expect(resumedWith(x)).toBe(PRIOR_SID);
    const r = rowOf(x, "cont-stale");
    expect(r.resumedFrom).toBe(prior.rowId);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([`${NOT_WRITTEN}: ${EXPECT}`]);
    expect(x.status, x.stderr).toBe(1);
  });

  test("resume: control, a row with no resume and an artifact older than its own start fails as before", async () => {
    const t = nowS();
    const x = await rig(task("plain-stale"), { artifactMtimeS: t - 1800 });
    expect(x.calls, x.stderr).toBe(1);
    expect(resumedWith(x)).toBeUndefined();
    const r = rowOf(x, "plain-stale");
    expect("resumedFrom" in r).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([`${NOT_WRITTEN}: ${EXPECT}`]);
    expect(x.status, x.stderr).toBe(1);
  });

  test("resume: a resumed row whose artifact does not exist at all fails", async () => {
    const t = nowS();
    const prior = priorRow(t - 3600);
    const x = await rig(task("cont-missing", { resume: prior.rowId }), { seed: [prior.line] });
    expect(x.calls, x.stderr).toBe(1);
    expect(resumedWith(x)).toBe(PRIOR_SID);
    const r = rowOf(x, "cont-missing");
    expect(r.resumedFrom).toBe(prior.rowId);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([EXPECT]);
    expect(x.status, x.stderr).toBe(1);
  });
});

describe("goal-lint", () => {
  // hold-lint.ts --goal on this sentence: CRITICAL milestone-phrasing (goal), checked by hand.
  const BAD_GOAL = "The report file exists under docs.";
  const GOOD_GOAL = "The suite tests/x.test.ts passes.";
  const HARMLESS_CHECK = "bun test tests/x.test.ts";
  // The form R22 already refuses (plan-lint.test.ts): hold-lint CRITICAL round-verdict.
  const ROUND_VERDICT_CHECK = "bash skills/work/scripts/work-result.sh .work/r/result.json";

  interface Finding { rule: string; severity: string; where: string; message: string }

  async function lintArgs(goal: string, goalCheck?: string): Promise<{ status: number | null; findings: Finding[]; raw: string }> {
    const dir = mkTmp("unhobble10-planlint-");
    const args = {
      projectDir: dir,
      goal,
      ...(goalCheck === undefined ? {} : { goalCheck }),
      tasks: [{
        id: "T1",
        name: "make the suite pass",
        work: "make tests/x.test.ts pass",
        writablePaths: ["src/"],
        acceptance: "`bun test tests/x.test.ts` passes",
        acceptanceCmd: "bun test tests/x.test.ts",
        redCommand: "bun test tests/x.test.ts",
        refs: [],
      }],
      mechanicalChecks: [{ name: "m", cmd: "bun test" }],
    };
    const file = join(dir, "args.json");
    writeFileSync(file, JSON.stringify(args));
    const r = await spawnAsync("bun", [PLAN_LINT, file, "--json"], { cwd: dir, timeout: 50_000, env: isolatedEnv(dir) });
    expect(r.status === 0 || r.status === 1, `plan-lint exited ${r.status}: ${r.stderr}`).toBe(true);
    return { status: r.status, findings: JSON.parse(r.stdout).findings as Finding[], raw: r.stdout };
  }

  const on = (fs: Finding[], where: string) => fs.filter((f) => f.where === where);

  test("goal-lint: a goal saying a file exists, with a harmless goalCheck, is a critical finding on args.goal", async () => {
    const x = await lintArgs(BAD_GOAL, HARMLESS_CHECK);
    const crit = on(x.findings, "args.goal").filter((f) => f.severity === "critical");
    expect(crit.length, x.raw).toBeGreaterThanOrEqual(1);
  });

  test("goal-lint: a goal naming a suite passing, with a harmless goalCheck, has no finding on args.goal", async () => {
    const x = await lintArgs(GOOD_GOAL, HARMLESS_CHECK);
    expect(on(x.findings, "args.goal"), x.raw).toEqual([]);
    expect(on(x.findings, "args.goalCheck"), x.raw).toEqual([]);
  });

  test("goal-lint: a goal saying a file exists, with no goalCheck at all, is a critical finding on args.goal", async () => {
    const x = await lintArgs(BAD_GOAL);
    const crit = on(x.findings, "args.goal").filter((f) => f.severity === "critical");
    expect(crit.length, x.raw).toBeGreaterThanOrEqual(1);
  });

  test("goal-lint: a goal naming a suite passing, with no goalCheck at all, has no finding on args.goal", async () => {
    const x = await lintArgs(GOOD_GOAL);
    expect(on(x.findings, "args.goal"), x.raw).toEqual([]);
  });

  test("goal-lint: a clean goal with a round-verdict goalCheck keeps exactly one critical on args.goalCheck and none on args.goal", async () => {
    const x = await lintArgs(GOOD_GOAL, ROUND_VERDICT_CHECK);
    const crit = on(x.findings, "args.goalCheck").filter((f) => f.severity === "critical");
    expect(crit.map((f) => f.rule), x.raw).toEqual(["goalcheck-round-verdict"]);
    expect(on(x.findings, "args.goal"), x.raw).toEqual([]);
  });
});
