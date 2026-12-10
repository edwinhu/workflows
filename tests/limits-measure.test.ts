/**
 * scripts/lib/limits-measure.ts — the measurement recipe for the fixed limits (FARM_MAX_TURNS=250,
 * the 4,000,000 W token cap, work maxRounds=6, routing.json effort levels). Read-only over
 * farm-outcomes.jsonl; values are measured, never changed.
 *
 *   bun scripts/lib/limits-measure.ts --file <farm-outcomes.jsonl> --since <ISO date> [--max-rounds 6] [--json]
 *
 * Farm rows are `type:"row"` lines without `source:"work"` that carry `turns` (older rows lack it and
 * are counted only as legacyRows). Percentiles are nearest-rank. A rowId's LAST verdict wins.
 * Work runs are read from `source:"work"` rows, rowId `work:<runId>:r<round>:<taskId>`.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTmp } from "./helpers/tmp.ts";

const mkTmp = useTmp();
setDefaultTimeout(120_000);
const REPO = dirname(import.meta.dir);
const SCRIPT = join(REPO, "scripts", "lib", "limits-measure.ts");

function fixture(): string {
  const ts = "2026-12-04T12:00:00Z";
  const row = (rowId: string, turns: number, tokensW: number, capped: string | null) =>
    ({ type: "row", rowId, ts, label: rowId, kind: "review", route: { model: "m1" }, effort: "high", turns, tokensW, capped, exit: 0, ok: capped === null });
  const lines = [
    row("f1", 10, 100, null),
    row("f2", 20, 200, null),
    row("f3", 30, 300, null),
    row("f4", 250, 400, "requests"),
    { type: "row", rowId: "legacy", ts, label: "legacy", kind: "script", route: { model: "m2" }, exit: 0, ok: true },
    { ...row("old", 5, 50, null), ts: "2026-11-01T00:00:00Z" },
    { type: "verdict", rowId: "f1", verdict: "wrong", ts },
    { type: "verdict", rowId: "f1", verdict: "correct", ts },
    { type: "verdict", rowId: "f2", verdict: "wrong", ts },
    ...["r1", "r2"].map((r) => ({ type: "row", source: "work", rowId: `work:runA:${r}:T1`, ts, kind: "judgement", route: { model: "m1" } })),
    ...["r1", "r2", "r3", "r4", "r5", "r6"].map((r) => ({ type: "row", source: "work", rowId: `work:runB:${r}:T1`, ts, kind: "judgement", route: { model: "m1" } })),
  ];
  const f = join(mkTmp("limits-"), "farm-outcomes.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
}

test("limits: --json computes request, token, cap, route and round statistics", () => {
  const r = Bun.spawnSync(["bun", SCRIPT, "--file", fixture(), "--since", "2026-11-28", "--json"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
  const j = JSON.parse(new TextDecoder().decode(r.stdout));
  expect(j.farm.rows).toBe(4);
  expect(j.farm.legacyRows).toBe(1);
  expect(j.farm.turns).toMatchObject({ p50: 20, p90: 250, max: 250 });
  expect(j.farm.tokensW.max).toBe(400);
  expect(j.farm.capped).toEqual({ requests: 1, tokens: 0 });
  expect(j.farm.cappedShare).toBe(0.25);
  expect(j.byRoute).toEqual([
    { kind: "review", model: "m1", effort: "high", rows: 4, labelled: 2, wrong: 1, wrongRate: 0.5, meanTokensW: 250, tokensWPerCorrect: 1000 },
  ]);
  expect(j.work).toMatchObject({ runs: 2, maxRounds: 6, atMaxRounds: 1 });
  expect(j.work.rounds.max).toBe(6);
});

test("limits: markdown reports relaunches after a cap, work rows by effort and reported problems", () => {
  const at = (h: number) => `2026-12-04T${String(h).padStart(2, "0")}:00:00Z`;
  const farm = (rowId: string, h: number, over: object) =>
    ({ type: "row", rowId, ts: at(h), label: rowId, kind: "review", route: { model: "m1" }, effort: "high", turns: 10, tokensW: 100, capped: null, exit: 0, ok: true, ...over });
  const work = (rowId: string, over: object) => ({ type: "row", source: "work", rowId, ts: at(12), kind: "judgement", route: { model: "m1" }, ...over });
  const lines = [
    farm("capA", 10, { capped: "requests", turns: 250, ok: false, promptSha256: "a".repeat(64) }),
    farm("relA", 11, { promptSha256: "a".repeat(64) }),
    farm("capC", 10, { capped: "tokens", ok: false, promptSha256: "c".repeat(64) }),
    work("work:runA:r1:T1", { effort: "high", problems: 2 }),
    work("work:runA:r1:T2", { effort: null, problems: 1 }),
    { type: "verdict", rowId: "work:runA:r1:T1", verdict: "wrong", ts: at(12) },
  ];
  const f = join(mkTmp("limits-md-"), "farm-outcomes.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r = Bun.spawnSync(["bun", SCRIPT, "--file", f, "--since", "2026-11-28"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
  const md = new TextDecoder().decode(r.stdout).split("\n");
  const find = (prefix: string) => md.find((l) => l.startsWith(prefix)) ?? "";
  // one of the two capped rows was re-run later with its prompt hash
  expect(find("- capped rows relaunched")).toContain("1/2 (50.0%)");
  expect(find("- work rows by effort: ")).toBe("- work rows by effort: high rows=1 wrong 1/1 (100.0%); unset rows=1 wrong 0/0");
  expect(find("- problems reported by work legs: ")).toBe("- problems reported by work legs: 3");
});

// Capped rows by whether farm.sh showed the cap note (capNote true/false/absent) and capped rows a
// later row resumed (resumedFrom). Groups cover measured farm rows only, so they sum to farm.rows.
function capNoteFixture(): string {
  const at = (d: string, h: number) => `2026-12-${d}T${String(h).padStart(2, "0")}:00:00Z`;
  const farm = (rowId: string, ts: string, over: object) =>
    ({ type: "row", rowId, ts, label: rowId, kind: "review", route: { model: "m1" }, effort: "high", turns: 10, tokensW: 100, capped: null, exit: 0, ok: true, promptSha256: rowId.padEnd(64, "0"), ...over });
  const lines = [
    // capped, then both resumed (r1) and re-run with the same prompt (x1): a resume, never also a relaunch
    farm("c1", at("04", 10), { capped: "requests", turns: 250, ok: false, capNote: true, sessionId: "s-c1", promptSha256: "1".repeat(64) }),
    farm("r1", at("04", 11), { capNote: true, sessionId: "s-r1", resumedFrom: "c1" }),
    farm("x1", at("04", 12), { promptSha256: "1".repeat(64) }),
    // capped with the note hidden, re-run with the same prompt: a relaunch
    farm("c2", at("04", 10), { capped: "tokens", ok: false, capNote: false, sessionId: "s-c2", promptSha256: "2".repeat(64) }),
    farm("x2", at("04", 11), { promptSha256: "2".repeat(64) }),
    // capped before --since and resumed inside it: the capped row is not measured, so nothing counts
    farm("c3", "2026-11-20T10:00:00Z", { capped: "requests", turns: 250, ok: false, capNote: true, sessionId: "s-c3" }),
    farm("r3", at("04", 13), { capNote: true, sessionId: "s-r3", resumedFrom: "c3" }),
    // a work-run host row is counted as workflowRows, never in a cap-note group
    { type: "row", rowId: "wf", ts: at("04", 9), label: "wf", kind: "workflow", route: { model: "m1" }, turns: 3, tokensW: 10, capNote: true, sessionId: "s-wf" },
  ];
  const f = join(mkTmp("limits-capnote-"), "farm-outcomes.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
}

function runLimits(file: string, json: boolean): string {
  const r = Bun.spawnSync(["bun", SCRIPT, "--file", file, "--since", "2026-11-28", ...(json ? ["--json"] : [])], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
  return new TextDecoder().decode(r.stdout);
}

test("capmeasure: a capped row both resumed and re-run counts only as resumed, and groups cover measured farm rows only", () => {
  const j = JSON.parse(runLimits(capNoteFixture(), true));
  expect(j.farm.rows).toBe(6);
  expect(j.farm.workflowRows).toBe(1);
  expect(j.farm.capped).toEqual({ requests: 1, tokens: 1 });
  expect(j.farm.resumedAfterCap).toBe(1);
  expect(j.farm.relaunchedAfterCap).toBe(1);
  expect(j.farm.capNote).toEqual({
    shown: { rows: 3, capped: 1 },
    hidden: { rows: 1, capped: 1 },
    unset: { rows: 2, capped: 0 },
  });
});

test("capmeasure: markdown prints the cap-note groups and resumed capped rows on one line after the relaunch line", () => {
  const md = runLimits(capNoteFixture(), false).split("\n");
  const at = md.findIndex((l) => l.startsWith("- capped rows relaunched"));
  expect(at).toBeGreaterThan(-1);
  expect(md[at + 1]).toBe(
    "- capped rows by cap note: shown 1/3 (33.3%), hidden 1/1 (100.0%), unset 0/2 (0.0%); capped rows resumed from their session: 1/2 (50.0%)",
  );
});

test("limits: the weekly audit report carries the measurement section at no cost and no exit change", () => {
  const bin = mkTmp("limits-bin-");
  writeFileSync(join(bin, "claude"), "#!/usr/bin/env bash\nprintf '%s\\n' '{\"total_cost_usd\":0,\"structured_output\":{\"findings\":[]}}'\n");
  chmodSync(join(bin, "claude"), 0o755);
  const home = mkTmp("limits-home-");
  mkdirSync(join(home, ".local", "state", "workflows", "weekly-review"), { recursive: true });
  const r = Bun.spawnSync([join(REPO, "bin", "weekly-audit"), "--skip-eval"], {
    cwd: REPO,
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`, FARM_OUTCOMES: fixture() },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const out = new TextDecoder().decode(r.stdout);
  expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
  const m = out.trimEnd().split("\n").pop()!.match(/^report: (.+)$/);
  const report = readFileSync(m![1], "utf8");
  expect(report).toContain("## Limits measurement");
  expect(report).toContain("requests per row");
  expect(report).toContain("rounds per work run");
});
