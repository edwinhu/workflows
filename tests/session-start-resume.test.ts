/**
 * On `resume` the transcript is replayed, and it already holds the using-skills block the session's
 * startup injected. Re-injecting it adds a second ~8 KB copy each resume. But `resume` is also how
 * agent-restart picks up a plugin update, when the block has changed. So the hook skips the body only
 * when the transcript holds the same version, named by a content-hash tag.
 *
 * Run: bun test tests/session-start-resume.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "..", "hooks", "session-start.ts");
const TMP = mkdtempSync(join(tmpdir(), "session-start-resume-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const HEADING = "# Using Skills";

function runHook(payload: Record<string, unknown>): string {
  const r = Bun.spawnSync(["bun", HOOK], {
    timeout: 120_000,
    cwd: TMP,
    stdin: new TextEncoder().encode(JSON.stringify({ session_id: "t", hook_event_name: "SessionStart", ...payload })),
    env: { ...process.env, CLAUDE_CODE_SESSION_ATTENDED: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  return JSON.parse(new TextDecoder().decode(r.stdout)).hookSpecificOutput.additionalContext as string;
}

/** The tag a startup injection carries, read from the hook's own startup output. */
function startupTag(): string {
  const m = runHook({ source: "startup" }).match(/using-skills@[0-9a-f]{12}/);
  expect(m, "startup output carries no using-skills@<sha12> tag").not.toBeNull();
  return m![0];
}

describe("session-start on resume", () => {
  test("startup injects the using-skills body and its version tag", () => {
    const ctx = runHook({ source: "startup" });
    expect(ctx).toContain(HEADING);
    expect(ctx).toMatch(/using-skills@[0-9a-f]{12}/);
  });

  test("resume with the same version already in the transcript skips the body and names the tag", () => {
    const tag = startupTag();
    const transcript = join(TMP, "same.jsonl");
    // The transcript stores the injection JSON-escaped inside an attachment line; the tag survives escaping.
    writeFileSync(transcript, JSON.stringify({ type: "attachment", content: `…${HEADING}…<!-- ${tag} -->` }) + "\n");
    const ctx = runHook({ source: "resume", transcript_path: transcript });
    expect(ctx).not.toContain(HEADING);
    expect(ctx).toContain(tag);
  });

  test("resume after the block changed (an older tag in the transcript) re-injects it", () => {
    const transcript = join(TMP, "older.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "attachment", content: "<!-- using-skills@000000000000 -->" }) + "\n");
    expect(runHook({ source: "resume", transcript_path: transcript })).toContain(HEADING);
  });

  test("resume with no readable transcript re-injects it", () => {
    expect(runHook({ source: "resume", transcript_path: join(TMP, "missing.jsonl") })).toContain(HEADING);
  });

  test("compact always re-injects it: the summary dropped the earlier copy", () => {
    const tag = startupTag();
    const transcript = join(TMP, "compact.jsonl");
    writeFileSync(transcript, JSON.stringify({ content: `<!-- ${tag} -->` }) + "\n");
    expect(runHook({ source: "compact", transcript_path: transcript })).toContain(HEADING);
  });
});
