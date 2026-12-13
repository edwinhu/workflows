/**
 * `work-hold.ts --style <name>`: the afk hold switches the project to an output style and puts the
 * previous value back on every way it ends. Same record-in-the-one-state-object pattern as the
 * autoCompactWindow cap (tests/work-hold-compact-cap.test.ts), which must stay untouched.
 *
 * Run: bun test tests/work-hold-style.test.ts
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HERMETIC_ENV } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(240_000);

const REPO = join(import.meta.dir, "..");
const HOOK = join(REPO, "hooks/work-hold.ts");
const HOLD = join(REPO, "skills/work/scripts/work-hold.sh");
const tmp = useTmp();

/** A herdr stub that names this session on `agent list` and records every `agent prompt` argv. */
function fakeHerdr(dir: string, session: string, log: string): string {
  const p = join(dir, "herdr");
  writeFileSync(p, `#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
if a[:2] == ["agent", "list"]:
    print(json.dumps({"result": {"agents": [
        {"pane_id": "%1", "agent_session": {"value": ${JSON.stringify(session)}}}]}}))
    sys.exit(0)
if a[:2] == ["agent", "prompt"]:
    open(${JSON.stringify(log)}, "a").write(a[3] + "\\n")
    sys.exit(0)
sys.exit(1)
`);
  chmodSync(p, 0o755);
  return p;
}

type World = {
  dir: string; project: string; local: string; user: string; session: string;
  log: string; env: Record<string, string>; state: string;
};

function world(name: string, opts: { transport?: boolean; userSettings?: object } = {}): World {
  const dir = tmp("holdstyle-");
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  const session = name;
  const log = join(dir, "prompts.log");
  const user = join(dir, "settings.json");
  writeFileSync(user, JSON.stringify(opts.userSettings ?? { theme: "dark" }, null, 2) + "\n");
  const herdr = opts.transport ? fakeHerdr(dir, session, log) : "/nonexistent-herdr";
  const env = {
    ...HERMETIC_ENV,
    CLAUDE_CODE_SESSION_ID: session,
    TMPDIR: dir,
    CLAUDE_PROJECT_DIR: project,
    WORK_HOLD_HERDR: herdr,
    WORK_HOLD_USER_SETTINGS: user,
    WORK_HOLD_SETTLE_MS: "0",
    CLAUDE_CODE_BRIDGE_SESSION_ID: "",
    WORK_HOLD_AGENT_MSG: "/nonexistent-agent-msg",
    XDG_RUNTIME_DIR: "/nonexistent-so-no-agenix-key",
    WORK_HOLD_DECISIONS_URL: "http://127.0.0.1:1/decisions",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "",
    WORK_HOLD_COMPACT_WINDOW: "0",
  } as Record<string, string>;
  return {
    dir, project, user, session, log, env,
    local: join(project, ".claude", "settings.local.json"),
    state: join(dir, `work-hold-${session}.json`),
  };
}

const spawn = (w: World, args: string[], stdin: string = "") =>
  Bun.spawnSync(args, {
    timeout: 120_000, env: w.env, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe",
  });
const out = (r: ReturnType<typeof Bun.spawnSync>) => r.stdout.toString() + r.stderr.toString();

function arm(w: World, extra: string[] = [], minutes = "600") {
  const r = spawn(w, ["bash", HOLD, "--goal", "test mandate", "--minutes", minutes, "--rounds", "8", ...extra]);
  expect(out(r)).toMatch(/ARMED|QUEUED|armed/i);
}
const style = (w: World, name = "Proactive") => spawn(w, ["bun", HOOK, "--style", name]);
const uncap = (w: World) => spawn(w, ["bun", HOOK, "--uncap"]);
const stop = (w: World) => spawn(w, ["bun", HOOK], JSON.stringify({ session_id: w.session }));
const readState = (w: World) => JSON.parse(readFileSync(w.state, "utf8"));
const readLocal = (w: World) => {
  expect(existsSync(w.local)).toBe(true);   // --style must have written the project's local settings
  return JSON.parse(readFileSync(w.local, "utf8"));
};
const prompts = (w: World) => (existsSync(w.log) ? readFileSync(w.log, "utf8").trim().split("\n") : []);

function expire(w: World) {
  const s = readState(w);
  s.startedAt = Math.floor(Date.now() / 1000) - 7200;
  writeFileSync(w.state, JSON.stringify(s));
}

test("--style writes outputStyle, keeps other keys in order, records it on the afk hold", () => {
  const w = world("style-1");
  mkdirSync(join(w.project, ".claude"), { recursive: true });
  writeFileSync(w.local, JSON.stringify({ zeta: 1, permissions: { allow: ["Bash(ls)"] }, alpha: "x" }, null, 2));
  arm(w, ["--origin", "afk"]);

  const r = style(w);
  const text = out(r);
  expect(text).toMatch(/^ {2}style:/m);
  expect(text).toMatch(/file-only|not applied live/);

  expect(Object.keys(readLocal(w))).toEqual(["zeta", "permissions", "alpha", "outputStyle"]);
  expect(readLocal(w).outputStyle).toBe("Proactive");
  expect(readState(w).style).toEqual({ path: w.local, value: "Proactive", prior: null, created: false });
  expect(readLocal(w).autoCompactWindow).toBeUndefined();   // the cap is a separate key
  expect(readState(w).compact).toBeUndefined();
});

test("a file the hold created is removed on --uncap", () => {
  const w = world("style-2");
  arm(w, ["--origin", "afk"]);
  style(w);
  expect(readState(w).style).toEqual({ path: w.local, value: "Proactive", prior: null, created: true });
  expect(readLocal(w)).toEqual({ outputStyle: "Proactive" });

  uncap(w);
  expect(existsSync(w.local)).toBe(false);
});

test("--uncap puts a prior outputStyle back, other keys intact", () => {
  const w = world("style-3");
  mkdirSync(join(w.project, ".claude"), { recursive: true });
  writeFileSync(w.local, JSON.stringify({ outputStyle: "Learning", other: 1 }, null, 2));
  arm(w, ["--origin", "afk"]);
  style(w);
  expect(readState(w).style.prior).toBe("Learning");
  expect(readLocal(w).outputStyle).toBe("Proactive");

  uncap(w);
  expect(readLocal(w)).toEqual({ outputStyle: "Learning", other: 1 });
});

test("a key-only file the hold wrote into an existing file drops just the key", () => {
  const w = world("style-4");
  mkdirSync(join(w.project, ".claude"), { recursive: true });
  writeFileSync(w.local, JSON.stringify({ keep: true }));
  arm(w, ["--origin", "afk"]);
  style(w);
  expect(readLocal(w)).toEqual({ keep: true, outputStyle: "Proactive" });
  uncap(w);
  expect(readLocal(w)).toEqual({ keep: true });
});

test("a Stop-hook expiry restores the prior value", () => {
  const w = world("style-5");
  mkdirSync(join(w.project, ".claude"), { recursive: true });
  writeFileSync(w.local, JSON.stringify({ outputStyle: "Explanatory" }));
  arm(w, ["--origin", "afk"], "1");
  style(w);
  expect(readLocal(w).outputStyle).toBe("Proactive");

  expire(w);
  stop(w);
  expect(readLocal(w)).toEqual({ outputStyle: "Explanatory" });
});

test("a Stop-hook expiry removes a file the hold created", () => {
  const w = world("style-6");
  arm(w, ["--origin", "afk"], "1");
  style(w);
  expect(readLocal(w)).toEqual({ outputStyle: "Proactive" });
  expire(w);
  stop(w);
  expect(existsSync(w.local)).toBe(false);
});

test("an outputStyle the user changed mid-hold is left alone on release", () => {
  const w = world("style-7");
  arm(w, ["--origin", "afk"]);
  style(w);
  expect(readLocal(w).outputStyle).toBe("Proactive");
  writeFileSync(w.local, JSON.stringify({ outputStyle: "Concise" }));
  uncap(w);
  expect(readLocal(w).outputStyle).toBe("Concise");
});

test("afk queued behind another hold: the record sits on the queued afk entry", () => {
  const w = world("style-8");
  arm(w);                                   // a plain hold, no origin
  arm(w, ["--origin", "afk", "--behind"]);
  const before = readState(w);
  expect(before.origin).not.toBe("afk");
  expect(before.queued[0].origin).toBe("afk");

  style(w);
  expect(readLocal(w).outputStyle).toBe("Proactive");
  const s = readState(w);
  expect(s.style).toBeUndefined();
  expect(s.queued[0].style).toEqual({ path: w.local, value: "Proactive", prior: null, created: true });
});

test("with a transport the arm sends /output-style Proactive and the restore sends the effective value", () => {
  const w = world("style-9", { transport: true });
  arm(w, ["--origin", "afk"]);
  expect(out(style(w))).toMatch(/^ {2}style:/m);
  expect(prompts(w)).toEqual(["/output-style Proactive"]);

  uncap(w);
  // No local value and no outputStyle in the user's file: the session goes back to `default`.
  expect(prompts(w)).toEqual(["/output-style Proactive", "/output-style default"]);
});

test("restore sends the user-settings outputStyle when the local file has none", () => {
  const w = world("style-10", { transport: true, userSettings: { outputStyle: "Explanatory" } });
  arm(w, ["--origin", "afk"]);
  style(w);
  uncap(w);
  expect(prompts(w)).toEqual(["/output-style Proactive", "/output-style Explanatory"]);
});

test("restore sends the restored local value when there was one", () => {
  const w = world("style-11", { transport: true, userSettings: { outputStyle: "Explanatory" } });
  mkdirSync(join(w.project, ".claude"), { recursive: true });
  writeFileSync(w.local, JSON.stringify({ outputStyle: "Learning" }));
  arm(w, ["--origin", "afk"]);
  style(w);
  uncap(w);
  expect(prompts(w)).toEqual(["/output-style Proactive", "/output-style Learning"]);
});
