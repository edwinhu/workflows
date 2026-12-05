import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "..", "hooks", "session-start.ts");
const TMP = mkdtempSync(join(tmpdir(), "session-start-cal-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const SPAWN_TEST_TIMEOUT_MS = 60_000;
const EVENT_TITLE = "Test Event Alpha";

const MORGEN_STUB = '#!/usr/bin/env bash\ncat "$MORGEN_FIXTURE"\n';

const fakeHome = join(TMP, "home");
const fakeBin = join(fakeHome, ".local", "bin");
mkdirSync(fakeBin, { recursive: true });
const morgenFixture = join(TMP, "morgen-fixture.txt");
writeFileSync(morgenFixture, `10:00 - 11:00  ${EVENT_TITLE}\n`);
const morgenStub = join(fakeBin, "morgen-events");
writeFileSync(morgenStub, MORGEN_STUB);
chmodSync(morgenStub, 0o755);

function runHook(env: Record<string, string>): { out: any; stderr: string } {
  const r = Bun.spawnSync(["bun", HOOK], {
    timeout: 120_000,
    cwd: fakeHome,
    stdin: new TextEncoder().encode(
      JSON.stringify({ session_id: "cal-test-1", hook_event_name: "SessionStart", source: "startup" }),
    ),
    env: {
      ...process.env,
      HOME: fakeHome,
      CLAUDE_CONFIG_DIR: fakeHome,
      MORGEN_FIXTURE: morgenFixture,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  return {
    out: JSON.parse(new TextDecoder().decode(r.stdout)),
    stderr: new TextDecoder().decode(r.stderr),
  };
}

describe("session-start calendar section", () => {
  test("omits calendar section when FARM_OUT_CHILD=1", () => {
    const { out } = runHook({
      CLAUDE_CODE_ENTRYPOINT: "cli",
      FARM_OUT_CHILD: "1",
    });
    const ctx: string = out.hookSpecificOutput.additionalContext;
    expect(ctx).not.toContain("## Tomorrow's Calendar");
    expect(ctx).not.toContain(EVENT_TITLE);
  }, SPAWN_TEST_TIMEOUT_MS);

  test("includes calendar section in an interactive session", () => {
    const { out } = runHook({
      CLAUDE_CODE_ENTRYPOINT: "cli",
      FARM_OUT_CHILD: "",
    });
    const ctx: string = out.hookSpecificOutput.additionalContext;
    expect(ctx).toContain("## Tomorrow's Calendar");
    expect(ctx).toContain(EVENT_TITLE);
  }, SPAWN_TEST_TIMEOUT_MS);
});
