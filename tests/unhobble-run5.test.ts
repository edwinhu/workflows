/**
 * Red suite for unhobbling run 5 (the cap note as an instrument, and resuming a capped row).
 *
 *   farmrow    — skills/farm-out/scripts/farm.sh, driven with a stub `claude-code` on PATH and a temp
 *                FARM_OUTCOMES: each outcome row carries capNote and the child's sessionId (read from
 *                its own stream), FARM_CAP_NOTE=off drops the cap sentence, and a `resume: "<rowId>"`
 *                task row relaunches with `--resume <that row's sessionId>` and records resumedFrom;
 *                an unknown rowId is refused (exit 2) before anything launches.
 *   capmeasure — scripts/lib/limits-measure.ts over a temp outcomes file: resumedAfterCap and the
 *                capNote groups, a resumed capped row is not also a relaunch, and a file with none of
 *                the new fields reports every existing number unchanged.
 *
 * Hermetic: a stub wrapper only, never a model call, never a write under $HOME/.local/state.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isolatedEnv } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);
const mkTmp = useTmp();
const ROOT = dirname(import.meta.dir);
const FARM = join(ROOT, "skills", "farm-out", "scripts", "farm.sh");
const LIMITS = join(ROOT, "scripts", "lib", "limits-measure.ts");
const CAP_SENTENCE = "This run is stopped after";

describe("farmrow", () => {
  // The session id the stub's own stream reports, on its init, assistant and result events.
  const STUB_SID = "5e551011-feed-4bee-8cab-0000000005e5";
  // A session id recorded on an earlier row; a resume must hand exactly this one to the wrapper.
  const PRIOR_SID = "9a1e0000-cafe-4d0e-8b0b-00000000c0de";
  const PRIOR_ROW = "20261210T000000-4242-abcdef-0";

  // Records its argv (JSON array) and its stdin prompt, counts its invocations, and prints a
  // stream-json shaped like the real wrapper's: system/init, one assistant message, result.
  const STUB = [
    "#!/usr/bin/env bash",
    'jq -cn \'$ARGS.positional\' --args -- "$@" > "$STUB_ARGV_FILE"',
    'echo call >> "$STUB_CALLS_FILE"',
    'cat > "$STUB_PROMPT_FILE"',
    `SID='${STUB_SID}'`,
    'printf \'{"type":"system","subtype":"init","session_id":"%s","model":"stub","tools":[]}\\n\' "$SID"',
    'printf \'{"type":"assistant","message":{"id":"m1","model":"stub","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"output_tokens":5}},"session_id":"%s"}\\n\' "$SID"',
    'printf \'{"type":"result","subtype":"success","result":"done","num_turns":1,"session_id":"%s"}\\n\' "$SID"',
    "",
  ].join("\n");

  interface Rig {
    status: number | null;
    stderr: string;
    rows: any[];
    prompt: string;
    argv: string[] | null;
    calls: number;
  }

  function rig(tasks: object[], opts: { env?: Record<string, string>; seed?: object[] } = {}): Rig {
    const root = mkTmp("unhobble5-farm-");
    const bin = join(root, "bin");
    const cwd = join(root, "cwd");
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, "claude-code"), STUB);
    chmodSync(join(bin, "claude-code"), 0o755);
    const outcomes = join(root, "farm-outcomes.jsonl");
    if (opts.seed) writeFileSync(outcomes, opts.seed.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const tasksFile = join(root, "tasks.json");
    writeFileSync(tasksFile, JSON.stringify(tasks));
    const argvFile = join(root, "argv.json");
    const promptFile = join(root, "prompt.txt");
    const callsFile = join(root, "calls.txt");
    const r = spawnSync("bash", [FARM, "--provider", "claude", "--tasks", tasksFile, "--cwd", cwd], {
      encoding: "utf8",
      cwd: root,
      timeout: 100_000,
      env: isolatedEnv(root, {
        PATH: `${bin}:${process.env.PATH}`,
        FARM_OUT_CHILD: "1",
        FARM_OUTCOMES: outcomes,
        STUB_ARGV_FILE: argvFile,
        STUB_PROMPT_FILE: promptFile,
        STUB_CALLS_FILE: callsFile,
        ...(opts.env ?? {}),
      }),
    });
    const rows = existsSync(outcomes)
      ? readFileSync(outcomes, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === "row")
      : [];
    return {
      status: r.status,
      stderr: r.stderr ?? "",
      rows,
      prompt: existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "",
      argv: existsSync(argvFile) ? JSON.parse(readFileSync(argvFile, "utf8")) : null,
      calls: existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).length : 0,
    };
  }

  const row = (label: string, prompt: string, extra: object = {}) => ({ label, workflow: "none", kind: "script", prompt, ...extra });
  const rowOf = (x: Rig, label: string) => {
    const r = x.rows.find((o) => o.label === label);
    expect(r, `no outcome row for ${label}; stderr: ${x.stderr}`).toBeDefined();
    return r;
  };

  test("farmrow: by default the stub is shown the cap sentence and the outcome row records capNote true", () => {
    const x = rig([row("note-on", "ROW-PROMPT-ON")]);
    expect(x.status, x.stderr).toBe(0);
    expect(x.prompt).toContain("ROW-PROMPT-ON");
    expect(x.prompt).toContain(CAP_SENTENCE);
    expect(rowOf(x, "note-on").capNote).toBe(true);
  });

  test("farmrow: FARM_CAP_NOTE=off drops the cap sentence from the prompt and records capNote false", () => {
    const x = rig([row("note-off", "ROW-PROMPT-OFF")], { env: { FARM_CAP_NOTE: "off" } });
    expect(x.status, x.stderr).toBe(0);
    expect(x.prompt).toContain("ROW-PROMPT-OFF");
    expect(x.prompt).not.toContain(CAP_SENTENCE);
    expect(rowOf(x, "note-off").capNote).toBe(false);
  });

  test("farmrow: any FARM_CAP_NOTE value other than off keeps the cap sentence and capNote true", () => {
    const x = rig([row("note-other", "ROW-PROMPT-OTHER")], { env: { FARM_CAP_NOTE: "no" } });
    expect(x.status, x.stderr).toBe(0);
    expect(x.prompt).toContain(CAP_SENTENCE);
    expect(rowOf(x, "note-other").capNote).toBe(true);
  });

  test("farmrow: the outcome row's sessionId is the one the child's own stream printed, not the caller's", () => {
    const x = rig([row("sid", "ROW-PROMPT-SID")], { env: { CLAUDE_CODE_SESSION_ID: "caller-session-decoy" } });
    expect(x.status, x.stderr).toBe(0);
    const r = rowOf(x, "sid");
    expect(r.sessionId).toBe(STUB_SID);
    expect(JSON.stringify(r)).not.toContain("caller-session-decoy");
  });

  test("farmrow: a row with resume naming a recorded rowId launches with --resume <its sessionId> and records resumedFrom", () => {
    const prior = {
      type: "row", rowId: PRIOR_ROW, ts: "2026-12-10T00:00:00Z", cwd: "/w", label: "prior", kind: "script",
      route: { source: "flag", provider: "claude", model: null, candidate: null },
      promptSha256: "f".repeat(64), promptLength: 10, exit: 0, ok: false, capped: "requests",
      turns: 250, tokensW: 1000, effort: null, capNote: true, sessionId: PRIOR_SID,
    };
    const x = rig([row("resumer", "CONTINUE-SENTINEL", { resume: PRIOR_ROW })], { seed: [prior] });
    expect(x.status, x.stderr).toBe(0);
    expect(x.calls).toBe(1);
    expect(x.argv, x.stderr).not.toBeNull();
    const at = x.argv!.indexOf("--resume");
    expect(at, `argv: ${JSON.stringify(x.argv)}`).toBeGreaterThanOrEqual(0);
    expect(x.argv![at + 1]).toBe(PRIOR_SID);
    expect(x.prompt).toContain("CONTINUE-SENTINEL");
    const r = rowOf(x, "resumer");
    expect(r.resumedFrom).toBe(PRIOR_ROW);
    expect(r.sessionId).toBe(STUB_SID);
    expect(r.rowId).not.toBe(PRIOR_ROW);
  });

  test("farmrow: a row whose resume names an unknown rowId exits 2 naming the row, and the stub is never invoked", () => {
    const x = rig([row("ghost-resume", "NEVER-SENT", { resume: "no-such-row-id" })], { seed: [] });
    expect(x.status, x.stderr).toBe(2);
    expect(x.stderr).toContain("ghost-resume");
    expect(x.calls).toBe(0);
    expect(x.argv).toBeNull();
    expect(x.rows).toHaveLength(0);
  });
});

describe("capmeasure", () => {
  const SINCE = "2026-11-28";

  function measure(lines: object[], json = true): { j: any; md: string } {
    const f = join(mkTmp("unhobble5-limits-"), "farm-outcomes.jsonl");
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = Bun.spawnSync(["bun", LIMITS, "--file", f, "--since", SINCE, ...(json ? ["--json"] : [])], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const out = new TextDecoder().decode(r.stdout);
    expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
    return { j: json ? JSON.parse(out) : null, md: out };
  }

  const at = (h: number) => `2026-12-04T${String(h).padStart(2, "0")}:00:00Z`;
  const farm = (rowId: string, h: number, over: object = {}) =>
    ({ type: "row", rowId, ts: at(h), label: rowId, kind: "review", route: { model: "m1" }, effort: "high", turns: 10, tokensW: 100, capped: null, exit: 0, ok: true, promptSha256: rowId.padEnd(64, "0"), ...over });

  // shown:  capA (capped, resumed by resA), resA, s3 (uncapped, resumed by r3), r3  -> rows 4, capped 1
  // hidden: capB (capped, relaunched by relB with the same prompt), h2               -> rows 2, capped 1
  // unset:  relB, u2 (capped, nobody continues it)                                   -> rows 2, capped 1
  // resA also carries capA's prompt hash: a resume is counted as a resume, never also as a relaunch.
  function newFieldsFixture(): object[] {
    return [
      farm("capA", 10, { capped: "requests", turns: 250, ok: false, capNote: true, sessionId: "sA", promptSha256: "a".repeat(64) }),
      farm("resA", 11, { capNote: true, sessionId: "sA2", resumedFrom: "capA", promptSha256: "a".repeat(64) }),
      farm("s3", 10, { capNote: true, sessionId: "s3" }),
      farm("r3", 11, { capNote: true, sessionId: "r3", resumedFrom: "s3" }),
      farm("capB", 10, { capped: "tokens", ok: false, capNote: false, sessionId: "sB", promptSha256: "b".repeat(64) }),
      farm("h2", 10, { capNote: false, sessionId: "h2" }),
      farm("relB", 11, { promptSha256: "b".repeat(64) }),
      farm("u2", 10, { capped: "requests", turns: 250, ok: false }),
    ];
  }

  test("capmeasure: --json reports resumedAfterCap for capped rows a later row names in resumedFrom", () => {
    const { j } = measure(newFieldsFixture());
    expect(j.farm.resumedAfterCap).toBe(1);
  });

  test("capmeasure: --json reports capNote shown, hidden and unset groups with rows and capped counts", () => {
    const { j } = measure(newFieldsFixture());
    expect(j.farm.capNote).toEqual({
      shown: { rows: 4, capped: 1 },
      hidden: { rows: 2, capped: 1 },
      unset: { rows: 2, capped: 1 },
    });
  });

  test("capmeasure: a capped row continued by a resume is not also counted in relaunchedAfterCap", () => {
    const { j } = measure(newFieldsFixture());
    expect(j.farm.capped).toEqual({ requests: 2, tokens: 1 });
    expect(j.farm.relaunchedAfterCap).toBe(1);
    expect(j.farm.resumedAfterCap).toBe(1);
  });

  // A file with none of the new fields: capped rows of both kinds, a relaunch by prompt hash,
  // legacy and workflow rows, a run's rows with usage and timings, verdicts, and work rows.
  function legacyFixture(): object[] {
    const usage = { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 850, output_tokens: 20 };
    return [
      farm("f1", 9, { turns: 12, tokensW: 1200, usage, durationMs: 10000, durationApiMs: 6000, subtype: "success", runId: "runX" }),
      farm("f2", 9, { turns: 30, tokensW: 5000, effort: "low", subtype: "success", runId: "runX" }),
      farm("f3", 10, { turns: 250, tokensW: 90000, capped: "requests", ok: false, subtype: "error_max_turns", promptSha256: "c".repeat(64) }),
      farm("f4", 12, { turns: 40, tokensW: 7000, promptSha256: "c".repeat(64), route: { model: "m2" } }),
      farm("f5", 10, { turns: 80, tokensW: 4000000, capped: "tokens", ok: false, kind: "script" }),
      { type: "row", rowId: "legacy", ts: at(9), label: "legacy", kind: "script", route: { model: "m2" }, exit: 0, ok: true },
      { type: "row", rowId: "wf", ts: at(9), label: "wf", kind: "workflow", route: { model: "m1" }, turns: 3, tokensW: 10, runId: "runX" },
      { ...farm("old", 9, { turns: 5 }), ts: "2026-11-01T00:00:00Z" },
      { type: "verdict", rowId: "f1", verdict: "correct", ts: at(13) },
      { type: "verdict", rowId: "f2", verdict: "wrong", ts: at(13) },
      { type: "verdict", rowId: "f4", verdict: "correct", ts: at(13) },
      { type: "row", source: "work", rowId: "work:runX:r1:T1", ts: at(12), kind: "judgement", route: { model: "m1" }, effort: "high", problems: 2 },
      { type: "row", source: "work", rowId: "work:runX:r2:T1", ts: at(12), kind: "judgement", route: { model: "m1" } },
      { type: "verdict", rowId: "work:runX:r2:T1", verdict: "wrong", ts: at(13) },
    ];
  }

  // limits-measure --json over legacyFixture(), captured at the commit before run 5 (b93cc3261).
  const LEGACY_JSON = {"since":"2026-11-28","farm":{"rows":5,"legacyRows":1,"workflowRows":1,"turns":{"n":5,"p50":40,"p90":250,"p99":250,"max":250},"tokensW":{"n":5,"p50":7000,"p90":4000000,"p99":4000000,"max":4000000},"capped":{"requests":1,"tokens":1},"cappedShare":0.4,"relaunchedAfterCap":1,"cacheHitRate":0.85,"apiShare":0.6,"subtypes":{"(none)":2,"success":2,"error_max_turns":1}},"byRoute":[{"kind":"review","model":"m1","effort":"high","rows":2,"labelled":1,"wrong":0,"wrongRate":0,"meanTokensW":45600,"tokensWPerCorrect":91200},{"kind":"review","model":"m1","effort":"low","rows":1,"labelled":1,"wrong":1,"wrongRate":1,"meanTokensW":5000,"tokensWPerCorrect":null},{"kind":"review","model":"m2","effort":"high","rows":1,"labelled":1,"wrong":0,"wrongRate":0,"meanTokensW":7000,"tokensWPerCorrect":7000},{"kind":"script","model":"m1","effort":"high","rows":1,"labelled":0,"wrong":0,"wrongRate":null,"meanTokensW":4000000,"tokensWPerCorrect":null}],"work":{"runs":1,"maxRounds":6,"atMaxRounds":0,"rounds":{"n":1,"p50":2,"p90":2,"p99":2,"max":2},"byEffort":[{"effort":"high","rows":1,"labelled":0,"wrong":0,"wrongRate":null},{"effort":"unset","rows":1,"labelled":1,"wrong":1,"wrongRate":1}],"problems":2},"runs":[{"runId":"runX","rounds":2,"rows":3,"tokensW":6210,"cacheHitRate":0.85,"apiShare":0.6}]};

  test("capmeasure: a file with none of the new fields reports every existing JSON number unchanged", () => {
    const { j } = measure(legacyFixture());
    const { resumedAfterCap: _r, capNote: _c, ...farmRest } = j.farm;
    expect({ ...j, farm: farmRest }).toEqual(LEGACY_JSON);
  });

  test("capmeasure: rows without the new fields all read as unset and nothing as resumed", () => {
    const { j } = measure(legacyFixture());
    expect(j.farm.resumedAfterCap).toBe(0);
    expect(j.farm.capNote).toEqual({
      shown: { rows: 0, capped: 0 },
      hidden: { rows: 0, capped: 0 },
      unset: { rows: 5, capped: 2 },
    });
  });
});
