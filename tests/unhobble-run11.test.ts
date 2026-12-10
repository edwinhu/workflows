/**
 * Red suite for unhobbling run 11 (the plan's Stage 0).
 *
 *   session-start — skills/using-skills/SKILL.md, injected at every start, resume, clear and
 *                   compaction, is at most 8400 bytes: the red-flags table keeps three rows, the search
 *                   and look-at sections keep their rules, and the "follow a loaded skill exactly"
 *                   section becomes one saying a skill's commands and parameters bind. The frontmatter,
 *                   routing table, delegation, session transport and Deeper reference sections equal
 *                   HEAD byte for byte (guards, green at baseline).
 *   spec-hash     — the plan's spec hash is re-checked once per round by work-checks.sh, read by the
 *                   gate as a CRITICAL routed to the plan, and no longer an instruction to each agent.
 *
 * Hermetic: temp-dir fixtures and the workflow harness's stubs; no model call.
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run11.test.ts
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnAsync } from "./helpers/async-spawn.ts";
import { useTmp } from "./helpers/tmp.ts";
import { baseArgs, HASH, replies, run, task } from "../skills/work/scripts/workflow-harness.mjs";

setDefaultTimeout(60_000);
const mkTmp = useTmp();
const REPO = dirname(import.meta.dir);

describe("session-start", () => {
  const SKILL_REL = "skills/using-skills/SKILL.md";
  const SKILL = join(REPO, SKILL_REL);
  const MAX_BYTES = 8400;
  const ROUTING = "## The routing table";
  const DELEGATION = "## Delegating to the persona agents";
  const TRANSPORT = "## IRON LAW: Session transport priority";
  const DEEPER = "## Deeper reference";
  const SEARCH_PREFIX = "## IRON LAW: Search what the user already has";
  const LOOK_AT = "## IRON LAW: Media goes through look-at";
  const RED_FLAGS = "## Red flags — STOP";
  const BIND_HEADING = "IRON LAW: A loaded skill's commands and parameters bind";
  // The present section "## IRON LAW: Follow a loaded skill exactly" says: "follow its patterns,
  // required parameters, and step sequence as written".
  const STEP_SEQUENCE = /step sequence as written/i;

  const current = () => readFileSync(SKILL, "utf8");
  function atHead(): string {
    const r = Bun.spawnSync(["git", "show", `HEAD:${SKILL_REL}`], { cwd: REPO, timeout: 10_000, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, `git show failed: ${r.stderr.toString()}`).toBe(0);
    return r.stdout.toString();
  }

  /** From the first line starting with `heading` to the next level-two heading (or end of file). */
  function section(text: string, heading: string, label: string): string {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.startsWith(heading));
    expect(at, `${label}: no line starting "${heading}"`).toBeGreaterThanOrEqual(0);
    const next = lines.findIndex((l, i) => i > at && l.startsWith("## "));
    return lines.slice(at, next < 0 ? lines.length : next).join("\n");
  }

  const MEDIA_ROW = "| image, PDF, video, audio — understanding its content | **look-at** |";
  /** Section text with the media routing row's last cell masked: run 17 rewords that one cell. */
  const maskMediaCell = (s: string) =>
    s.split("\n").map((l) => (l.startsWith(MEDIA_ROW) ? `${MEDIA_ROW} <cell> |` : l)).join("\n");

  /** The YAML frontmatter, both `---` fences included. */
  function frontmatter(text: string, label: string): string {
    const lines = text.split("\n");
    expect(lines[0], `${label}: the file does not open with ---`).toBe("---");
    const close = lines.indexOf("---", 1);
    expect(close, `${label}: no closing --- for the frontmatter`).toBeGreaterThan(0);
    return lines.slice(0, close + 1).join("\n");
  }

  /** The table rows under the Red flags heading, header and separator rows dropped. */
  function redFlagRows(text: string): string[] {
    const lines = section(text, RED_FLAGS, "worktree").split("\n");
    const start = lines.findIndex((l) => l.startsWith("|"));
    expect(start, "no table under the Red flags heading").toBeGreaterThan(0);
    let end = start;
    while (end < lines.length && lines[end].startsWith("|")) end++;
    const table = lines.slice(start, end);
    expect(table.length, "the Red flags table has no header and separator").toBeGreaterThanOrEqual(2);
    expect(table[1], "the Red flags table's second row is not a separator").toMatch(/^\|[\s:|-]+\|$/);
    return table.slice(2);
  }

  test(`session-start: the file is at most ${MAX_BYTES} bytes`, () => {
    expect(statSync(SKILL).size).toBeLessThanOrEqual(MAX_BYTES);
  });

  test("session-start: the Red flags table has exactly three data rows", () => {
    expect(redFlagRows(current())).toHaveLength(3);
  });

  test("session-start: one Red flags row each matches /dev, skill-creator and summary", () => {
    const rows = redFlagRows(current());
    for (const re of [/\/dev/, /skill-creator/, /summary/]) {
      expect(rows.filter((r) => re.test(r)), `rows matching ${re}`).toHaveLength(1);
    }
  });

  const unchanged: [string, (t: string, label: string) => string][] = [
    ["the frontmatter", frontmatter],
    ["the routing table section", (t, l) => maskMediaCell(section(t, ROUTING, l))],
    ["the delegation section", (t, l) => section(t, DELEGATION, l)],
    ["the session transport section", (t, l) => section(t, TRANSPORT, l)],
    ["the Deeper reference section", (t, l) => section(t, DEEPER, l)],
  ];
  for (const [name, pick] of unchanged) {
    test(`session-start: ${name} equals HEAD byte for byte`, () => {
      const was = pick(atHead(), "HEAD");
      const now = pick(current(), "worktree");
      expect(was.trim().length, `${name} is empty at HEAD`).toBeGreaterThan(0);
      expect(now.trim().length, `${name} is empty in the worktree`).toBeGreaterThan(0);
      expect(now).toBe(was);
      if (name === "the routing table section") {
        const mediaRow = section(current(), ROUTING, "worktree").split("\n").filter((l) => l.startsWith(MEDIA_ROW));
        expect(mediaRow).toHaveLength(1);
        expect(mediaRow[0]).toMatch(/2 MB/);
        expect(mediaRow[0]).toMatch(/`Read`/);
      }
    });
  }

  test("session-start: the search section keeps wiki → librarian → WebSearch, the Exempt paragraph and the readwise rule", () => {
    const s = section(current(), SEARCH_PREFIX, "worktree");
    expect(s, "wiki, then librarian, then WebSearch").toMatch(/wiki[\s\S]*librarian[\s\S]*WebSearch/);
    expect(s.split("\n").some((l) => /^(\*\*)?Exempt/.test(l)), "a paragraph beginning with Exempt").toBe(true);
    // Line wraps collapsed: the rule may wrap anywhere.
    expect(s.replace(/\s+/g, " "), "main chat never calls the readwise CLI").toMatch(/main chat never calls the `?readwise`? CLI/i);
  });

  test("session-start: the look-at section still carries look_at.sh", () => {
    expect(section(current(), LOOK_AT, "worktree")).toContain("look_at.sh");
  });

  test("session-start: no line says step sequence as written", () => {
    expect(current().split("\n").filter((l) => STEP_SEQUENCE.test(l))).toEqual([]);
  });

  test(`session-start: exactly one level-two heading says ${BIND_HEADING}`, () => {
    const hits = current().split("\n").filter((l) => l.startsWith("## ") && l.includes(BIND_HEADING));
    expect(hits).toHaveLength(1);
  });
});

describe("spec-hash", () => {
  // CONTRACT (the field name is this suite's choice; T2's implementer may not rename it): work-checks.sh
  // records the round's spec-hash re-check beside `suite`, the record of the red-suite hashes, as
  //   specHash: { expected: <args.specHash>, actual: <work-dispatch.sh --spec-hash of args.planPath, or null
  //               when it could not be computed>, match: <boolean> }
  // and the gate reads `checks.specHash`. An absent `checks.specHash` is a missing result, never a pass.
  const SCRIPTS = join(REPO, "skills", "work", "scripts");
  const CHECKS = join(SCRIPTS, "work-checks.sh");
  const DISPATCH = join(SCRIPTS, "work-dispatch.sh");
  const OTHER = "b".repeat(64);
  const SPEC_CHANGED = /spec block changed during the round/i;

  const block = (goal: string) => ({
    projectDir: "/tmp/never-used",
    args: { goal, tasks: [{ id: "T1", name: "n", work: "w", acceptance: "a" }] },
  });
  const planText = (goal: string) =>
    `# Plan\n\n<!-- work:dispatch\n${JSON.stringify(block(goal), null, 2)}\n-->\n\nProse that is not the spec.\n`;

  async function specHashOf(plan: string): Promise<string> {
    const r = await spawnAsync("bash", [DISPATCH, "--spec-hash", plan], { timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const h = r.stdout.trim();
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    return h;
  }

  /** work-checks.sh over an empty check plan, with args naming `planPath` and `specHash`. */
  async function checksFor(planPath: string, specHash: string) {
    const dir = mkTmp("unhobble11-checks-");
    const a = join(dir, "args.json"), raw = join(dir, "raw.json"), out = join(dir, "checks.json");
    writeFileSync(a, JSON.stringify({ projectDir: dir, planPath, specHash, tasks: [] }));
    writeFileSync(raw, JSON.stringify({ stage: "agents", agents: {}, checkPlan: { red: [], acceptance: [], mechanical: [] } }));
    const r = await spawnAsync("bash", [CHECKS, a, raw, out], { timeout: 60_000 });
    expect(r.status, (r.stdout || "") + (r.stderr || "")).toBe(0);
    return JSON.parse(readFileSync(out, "utf8"));
  }

  async function planWithHash() {
    const dir = mkTmp("unhobble11-plan-");
    const plan = join(dir, "plan.md");
    writeFileSync(plan, planText("the original goal"));
    return { plan, hash: await specHashOf(plan) };
  }

  test("spec-hash: work-checks.sh records a mismatch when the spec block changed after the hash was taken", async () => {
    const { plan, hash } = await planWithHash();
    writeFileSync(plan, planText("a goal edited during the round"));
    const now = await specHashOf(plan);
    expect(now).not.toBe(hash);
    const c = await checksFor(plan, hash);
    expect(c.specHash, `checks output: ${JSON.stringify(c)}`).toEqual({ expected: hash, actual: now, match: false });
  });

  test("spec-hash: work-checks.sh records a match when the plan's spec hash is the one in args", async () => {
    const { plan, hash } = await planWithHash();
    const c = await checksFor(plan, hash);
    expect(c.specHash, `checks output: ${JSON.stringify(c)}`).toEqual({ expected: hash, actual: hash, match: true });
  });

  test("spec-hash: work-checks.sh records a hash it could not compute as a mismatch", async () => {
    const dir = mkTmp("unhobble11-noplan-");
    const c = await checksFor(join(dir, "absent-plan.md"), HASH);
    expect(c.specHash, `checks output: ${JSON.stringify(c)}`).toEqual({ expected: HASH, actual: null, match: false });
  });

  // The harness simulates work-checks.sh; `checks` is merged over its output, so `specHash: undefined`
  // is a checks output with no hash result whatever the harness's default carries.
  const gateArgs = () => ({ ...baseArgs, tasks: [task({ acceptanceCmd: "true" })], lens: { prompt: "p", refs: [] } });
  const gate = async (specHash: unknown) => (await run(gateArgs(), replies(), undefined, { checks: { specHash } })).result;
  const specFindings = (result: any) =>
    (result.findings || []).filter((f: any) => /spec/i.test(`${f.title} ${f.detail}`));

  test("spec-hash: a recorded mismatch fails the round with a CRITICAL routed to the plan", async () => {
    const result = await gate({ expected: HASH, actual: OTHER, match: false });
    expect(result.overallPass).toBe(false);
    const f = (result.findings || []).find((x: any) => SPEC_CHANGED.test(`${x.title} ${x.detail}`));
    expect(f, `findings: ${JSON.stringify(result.findings)}`).toBeDefined();
    expect(f.severity).toBe("critical");
    expect(f.ownerTask).toBe("plan");
    expect(result.planFindings.some((p: any) => SPEC_CHANGED.test(`${p.title} ${p.detail}`))).toBe(true);
  });

  test("spec-hash: a recorded match passes and adds no spec finding", async () => {
    const result = await gate({ expected: HASH, actual: HASH, match: true });
    expect(result.overallPass, JSON.stringify(result.findings)).toBe(true);
    expect(specFindings(result)).toEqual([]);
  });

  test("spec-hash: a checks output with no hash result fails the round the same way", async () => {
    const result = await gate(undefined);
    expect(result.overallPass).toBe(false);
    const f = specFindings(result).find((x: any) => x.severity === "critical" && x.ownerTask === "plan");
    expect(f, `findings: ${JSON.stringify(result.findings)}`).toBeDefined();
  });

  test("spec-hash: the AUTHORITY handed to an implementer names the plan and hash and tells no one to run the hash", async () => {
    const r = await run(gateArgs(), replies(), undefined, { checks: { specHash: { expected: HASH, actual: HASH, match: true } } });
    const prompt = String(r.prompts.get("implement:T1") ?? "");
    expect(prompt, "no implementer prompt was dispatched").toContain("AUTHORITY");
    expect(prompt).toContain(baseArgs.planPath);
    expect(prompt).toContain(HASH);
    expect(prompt).toMatch(/spec block[^\n]*ONLY authority/i);
    expect(prompt).toMatch(/prose[^\n]*NOT authoritative/i);
    expect(prompt).not.toContain("--spec-hash");
    expect(prompt).not.toMatch(/verify that hash/i);
  });
});
