/**
 * farm.sh `resume: "<rowId>"`: a --tasks row that continues an earlier row's child session.
 *
 * Driven with a stub `claude-code` on PATH and a temp FARM_OUTCOMES only: never a real wrapper,
 * never a model call. The stub records its argv, its stdin prompt and how often it ran, and prints a
 * stream-json shaped like the real wrapper's (system/init, one assistant message, result).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isolatedEnv } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);
const mkTmp = useTmp();
const FARM = join(dirname(import.meta.dir), "skills", "farm-out", "scripts", "farm.sh");

const STUB_SID = "0b5e55ed-0000-4000-8000-00000000a11e";
const PRIOR_SID = "c0ffee00-1111-4222-8333-444455556666";
const PRIOR_ID = "20261209T120000Z-777-0a0b0c0d-3";

const STUB = [
  "#!/usr/bin/env bash",
  'jq -cn \'$ARGS.positional\' --args -- "$@" > "$STUB_ARGV_FILE"',
  'echo call >> "$STUB_CALLS_FILE"',
  'cat > "$STUB_PROMPT_FILE"',
  `SID='${STUB_SID}'`,
  'printf \'{"type":"system","subtype":"init","session_id":"%s","model":"stub","tools":[]}\\n\' "$SID"',
  'printf \'{"type":"assistant","message":{"id":"m1","model":"stub","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"output_tokens":5}},"session_id":"%s"}\\n\' "$SID"',
  'printf \'{"type":"result","subtype":"success","result":"RESULT-TEXT-NEVER-LOGGED","num_turns":1,"session_id":"%s"}\\n\' "$SID"',
  "",
].join("\n");

// An earlier row as farm.sh records it: routed by the table, capped, with the child's session id.
const prior = (over: object = {}) => ({
  type: "row", rowId: PRIOR_ID, ts: "2026-12-09T12:00:00Z", cwd: "/w", label: "prior", kind: "review",
  route: { source: "table", provider: "claude", model: "stub-model-7", candidate: "c-stub" },
  promptSha256: "e".repeat(64), promptLength: 12, exit: 0, ok: false, capped: "requests",
  turns: 250, tokensW: 900, effort: "medium", capNote: true, sessionId: PRIOR_SID, ...over,
});

interface Run {
  status: number | null;
  stderr: string;
  before: string | null;
  after: string | null;
  rows: any[];
  verdicts: any[];
  prompt: string;
  argv: string[] | null;
  calls: number;
}

function run(tasks: object[], opts: { seed?: object[] | null; provider?: string; env?: Record<string, string> } = {}): Run {
  const root = mkTmp("farm-resume-");
  const bin = join(root, "bin");
  const cwd = join(root, "cwd");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(bin, "claude-code"), STUB);
  chmodSync(join(bin, "claude-code"), 0o755);
  const outcomes = join(root, "farm-outcomes.jsonl");
  const seed = opts.seed === undefined ? [prior()] : opts.seed;
  if (seed) writeFileSync(outcomes, seed.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const before = existsSync(outcomes) ? readFileSync(outcomes, "utf8") : null;
  const tasksFile = join(root, "tasks.json");
  writeFileSync(tasksFile, JSON.stringify(tasks));
  const files = { argv: join(root, "argv.json"), prompt: join(root, "prompt.txt"), calls: join(root, "calls.txt") };
  const providerArgs = opts.provider ? ["--provider", opts.provider] : [];
  const r = spawnSync("bash", [FARM, ...providerArgs, "--tasks", tasksFile, "--cwd", cwd], {
    encoding: "utf8",
    cwd: root,
    timeout: 100_000,
    env: isolatedEnv(root, {
      PATH: `${bin}:${process.env.PATH}`,
      FARM_OUT_CHILD: "1",
      FARM_OUTCOMES: outcomes,
      STUB_ARGV_FILE: files.argv,
      STUB_PROMPT_FILE: files.prompt,
      STUB_CALLS_FILE: files.calls,
      ...(opts.env ?? {}),
    }),
  });
  const after = existsSync(outcomes) ? readFileSync(outcomes, "utf8") : null;
  const lines = (after ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return {
    status: r.status,
    stderr: r.stderr ?? "",
    before,
    after,
    rows: lines.filter((o) => o.type === "row" && o.rowId !== PRIOR_ID),
    verdicts: lines.filter((o) => o.type === "verdict"),
    prompt: existsSync(files.prompt) ? readFileSync(files.prompt, "utf8") : "",
    argv: existsSync(files.argv) ? JSON.parse(readFileSync(files.argv, "utf8")) : null,
    calls: existsSync(files.calls) ? readFileSync(files.calls, "utf8").split("\n").filter(Boolean).length : 0,
  };
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const argAfter = (argv: string[] | null, flag: string) => {
  const at = (argv ?? []).indexOf(flag);
  return at < 0 ? undefined : argv![at + 1];
};

describe("farm resume refusals", () => {
  // Each refused before any row launches: exit 2, ONE stderr line naming the row's label and why,
  // the stub never runs and the outcomes file is byte-for-byte what it was.
  const cases: { name: string; resume: unknown; seed?: object[] | null; extra?: object; why: RegExp }[] = [
    {
      name: "a rowId with no row line (only a verdict line names it)",
      resume: "20261209T000000Z-1-deadbeef-0",
      seed: [prior(), { type: "verdict", rowId: "20261209T000000Z-1-deadbeef-0", verdict: "wrong", why: "x", ts: "2026-12-09T00:00:00Z" }],
      why: /not in the outcomes file/,
    },
    { name: "no outcomes file at all", resume: PRIOR_ID, seed: null, why: /not in the outcomes file/ },
    { name: "a row line with no sessionId", resume: PRIOR_ID, seed: [(({ sessionId: _s, ...rest }) => rest)(prior())], why: /no sessionId/ },
    { name: "a row line whose sessionId is null", resume: PRIOR_ID, seed: [prior({ sessionId: null })], why: /no sessionId/ },
    { name: "an empty resume", resume: "", why: /non-empty string/ },
    { name: "a numeric resume", resume: 7, why: /non-empty string/ },
    { name: "an object resume", resume: { rowId: PRIOR_ID }, why: /non-empty string/ },
    { name: "a resume on a sandbox row", resume: PRIOR_ID, extra: { sandbox: true }, why: /sandbox/ },
  ];

  for (const c of cases) {
    test(`farmrow: resume refused for ${c.name}`, () => {
      const label = "resume-refused-row";
      const x = run([{ label, workflow: "none", kind: "script", prompt: "NEVER-SENT", resume: c.resume, ...(c.extra ?? {}) }],
        { seed: c.seed, provider: "claude" });
      expect(x.status, x.stderr).toBe(2);
      const named = x.stderr.split("\n").filter((l) => l.includes(label));
      expect(named, x.stderr).toHaveLength(1);
      expect(named[0]).toMatch(/resume/);
      expect(named[0]).toMatch(c.why);
      expect(x.calls).toBe(0);
      expect(x.argv).toBeNull();
      expect(x.after).toBe(x.before);
    });
  }

  test("farmrow: one bad resume refuses the whole run, so the valid row before it never launches", () => {
    const x = run([
      { label: "fine-row", workflow: "none", kind: "script", prompt: "FINE" },
      { label: "bad-resume", workflow: "none", kind: "script", prompt: "BAD", resume: "absent-row-id" },
    ], { provider: "claude" });
    expect(x.status, x.stderr).toBe(2);
    expect(x.stderr).toContain("bad-resume");
    expect(x.calls).toBe(0);
    expect(x.after).toBe(x.before);
  });
});

describe("farm resume outcome", () => {
  test("farmrow: a resume row naming no kind, provider or model is routed by the resumed row's recorded route", () => {
    // No --provider: route.ts would refuse a row with no kind; the recorded route answers instead.
    const x = run([{ label: "cont", workflow: "none", prompt: "CONTINUE-PROMPT", resume: PRIOR_ID }]);
    expect(x.status, x.stderr).toBe(0);
    expect(x.calls).toBe(1);
    expect(argAfter(x.argv, "--resume")).toBe(PRIOR_SID);
    expect(argAfter(x.argv, "--model")).toBe("stub-model-7");
    expect(argAfter(x.argv, "--effort")).toBe("medium");
    expect(x.rows).toHaveLength(1);
    const r = x.rows[0];
    expect(r.label).toBe("cont");
    expect(r.resumedFrom).toBe(PRIOR_ID);
    expect(r.kind).toBe("review");
    expect(r.route).toEqual({ source: "table", provider: "claude", model: "stub-model-7", candidate: "c-stub" });
    expect(r.effort).toBe("medium");
    expect(r.sessionId).toBe(STUB_SID);
    expect(r.capNote).toBe(true);
    expect(r.ok).toBe(true);
    expect(r.rowId).not.toBe(PRIOR_ID);
    // The hash is the row's own prompt, as for any row.
    expect(r.promptSha256).toBe(sha256("CONTINUE-PROMPT"));
    expect(r.promptLength).toBe("CONTINUE-PROMPT".length);
    // The continuation is the row's prompt with the same standing text any row gets.
    expect(x.prompt.startsWith("CONTINUE-PROMPT")).toBe(true);
    expect(x.prompt).toContain("You MUST actually perform this work with real tool calls.");
    expect(x.prompt).toContain("This run is stopped after");
    expect(x.after).not.toContain("RESULT-TEXT-NEVER-LOGGED");
  });

  test("farmrow: a resumed row that drops its expect fails and is labelled wrong like any row", () => {
    const x = run([{ label: "cont-expect", workflow: "none", kind: "script", prompt: "CONTINUE-AND-WRITE",
      resume: PRIOR_ID, expect: "out/never-written.md" }], { provider: "claude" });
    expect(x.status, x.stderr).toBe(1);
    expect(argAfter(x.argv, "--resume")).toBe(PRIOR_SID);
    expect(x.prompt).toContain("out/never-written.md");
    expect(x.rows).toHaveLength(1);
    const r = x.rows[0];
    expect(r.resumedFrom).toBe(PRIOR_ID);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["out/never-written.md"]);
    const v = x.verdicts.find((o) => o.rowId === r.rowId);
    expect(v, x.after ?? "").toBeDefined();
    expect(v.verdict).toBe("wrong");
    expect(v.checks).toContain("expect-missing");
  });

  test("farmrow: a row without resume carries no resumedFrom and no --resume flag", () => {
    const x = run([{ label: "plain", workflow: "none", kind: "script", prompt: "PLAIN" }], { provider: "claude" });
    expect(x.status, x.stderr).toBe(0);
    expect(x.argv).not.toContain("--resume");
    expect(x.rows).toHaveLength(1);
    expect("resumedFrom" in x.rows[0]).toBe(false);
    expect(x.rows[0].sessionId).toBe(STUB_SID);
  });
});
