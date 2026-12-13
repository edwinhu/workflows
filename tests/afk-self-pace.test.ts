/**
 * Plain /afk self-paces with one-shot CronCreate wakes and switches the project to the Proactive
 * output style: arm.sh applies the style through the work hold, SKILL.md tells the session how to wake.
 *
 * Run: bun test tests/afk-self-pace.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HERMETIC_ENV } from "./helpers/hermetic-env";
import { useTmp } from "./helpers/tmp.ts";

setDefaultTimeout(120_000);

const REPO = join(import.meta.dir, "..");
const ARM = join(REPO, "skills/afk/scripts/arm.sh");
const HOLD = join(REPO, "skills/work/scripts/work-hold.sh");
const SKILL = join(REPO, "skills/afk/SKILL.md");
const tmp = useTmp();

function fakeHerdr(dir: string, session: string): string {
  const p = join(dir, "herdr");
  writeFileSync(p, `#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
if a[:2] == ["agent", "list"]:
    print(json.dumps({"result": {"agents": [
        {"pane_id": "%1", "agent_session": {"value": ${JSON.stringify(session)}}}]}}))
    sys.exit(0)
sys.exit(0 if a[:2] == ["agent", "prompt"] else 1)
`);
  chmodSync(p, 0o755);
  return p;
}

function world(n: string) {
  const dir = tmp("afkpace-");
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  const session = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const user = join(dir, "settings.json");
  writeFileSync(user, "{}\n");
  const env = {
    ...HERMETIC_ENV,
    AFK_NOW: "23:00", AFK_STRICT: "1", CLAUDE_CODE_SESSION_ID: session,
    TMPDIR: dir, CLAUDE_PROJECT_DIR: project,
    WORK_HOLD_HERDR: fakeHerdr(dir, session),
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
    dir, project, session, env,
    local: join(project, ".claude", "settings.local.json"),
    state: join(dir, `work-hold-${session}.json`),
  };
}
type W = ReturnType<typeof world>;

const run = (w: W, cmd: string[]) =>
  Bun.spawnSync(cmd, { timeout: 90_000, env: w.env, stdin: Buffer.from(""), stdout: "pipe", stderr: "pipe" });
const arm = (w: W) => run(w, ["bash", ARM, w.session, "ship the thing"]);
const readState = (w: W) => JSON.parse(readFileSync(w.state, "utf8"));
const readLocal = (w: W) => {
  expect(existsSync(w.local)).toBe(true);
  return JSON.parse(readFileSync(w.local, "utf8"));
};

describe("arm.sh applies the Proactive style", () => {
  test("a fresh arm writes outputStyle and records it on the afk hold", () => {
    const w = world("1");
    const r = arm(w);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("afk hold armed");
    expect(readLocal(w).outputStyle).toBe("Proactive");
    const s = readState(w);
    expect(s.origin).toBe("afk");
    expect(s.style).toEqual({ path: w.local, value: "Proactive", prior: null, created: true });
  });

  test("a second arm leaves the file and the style record unchanged", () => {
    const w = world("2");
    arm(w);
    const file = readFileSync(w.local, "utf8");
    const style = readState(w).style;
    expect(style?.value).toBe("Proactive");

    const again = arm(w);
    expect(again.stdout.toString()).toContain("already armed");
    expect(readFileSync(w.local, "utf8")).toBe(file);
    expect(readState(w).style).toEqual(style);
  });

  test("arming queued behind another hold applies the style to the queued afk entry", () => {
    const w = world("3");
    const first = run(w, ["bash", HOLD, "exit 1", "--goal", "the OTC run lands", "--minutes", "600", "--rounds", "8"]);
    expect(first.exitCode).toBe(0);
    const r = arm(w);
    expect(r.stdout.toString()).toContain("queued behind");
    expect(readLocal(w).outputStyle).toBe("Proactive");
    const s = readState(w);
    expect(s.queued[0].origin).toBe("afk");
    expect(s.queued[0].style).toEqual({ path: w.local, value: "Proactive", prior: null, created: true });
  });
});

// The SKILL.md is the instruction an away session follows; these pin the rules it must state.
describe("afk SKILL.md wake instructions", () => {
  const text = () => readFileSync(SKILL, "utf8");

  test("wakes are one-shot CronCreate calls", () => {
    expect(text()).toMatch(/CronCreate[^\n]*recurring: false|recurring: false[^\n]*CronCreate/);
  });

  test("an idle session waits 20-30 minutes", () => {
    expect(text()).toMatch(/20[–-]30 min/);
  });

  test("no new wake is scheduled once past the stamp", () => {
    expect(text()).toMatch(/(no|not|never|none)[^\n.]{0,60}(wake|schedule)[^\n.]{0,80}(past|after)[^\n.]{0,40}(stamp|afk until)|(past|after)[^\n.]{0,40}(stamp|afk until)[^\n.]{0,80}(no|not|never|none)[^\n.]{0,60}(wake|schedule)/i);
  });

  test("the 3-hour backstop is gated on CronList", () => {
    const t = text();
    expect(t).toContain("7 */3 * * *");
    const line = t.split("\n").find((l) => l.includes("7 */3 * * *")) ?? "";
    const para = t.slice(Math.max(0, t.indexOf(line) - 300), t.indexOf(line) + 600);
    expect(para).toContain("CronList");
  });

  test("the recurring hourly heartbeat is no longer instructed", () => {
    expect(text()).not.toContain("7 * * * *");
  });

  test("the Proactive style is mentioned", () => {
    expect(text()).toContain("Proactive");
  });
});
