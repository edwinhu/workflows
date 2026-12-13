/**
 * Red suite for unhobble run 3 (the plan's Stage 0): the session-start skill states when delegating
 * to a persona agent pays instead of mandating it, stops saying persona agents hold no Skill, does
 * not grow, and leaves the region before the delegation section and the session transport section
 * unchanged. Run 11 rewrites the red flags and the sections between, so those are no longer pinned here.
 *
 * The byte-length and unchanged-regions tests guard (green at baseline); the phrase, conditions and
 * Skill tests drive (red at baseline).
 *
 * Run: bash scripts/test.sh ./tests/unhobble-run3.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = dirname(import.meta.dir);
const SKILL_REL = "skills/using-skills/SKILL.md";
const SKILL = join(REPO, SKILL_REL);
const BASE_COMMIT = "a893df6fa";
/** `wc -c skills/using-skills/SKILL.md` at a893df6fa, read when this test was written. */
const BASE_BYTES = 10288;

const DELEGATION_HEADING = "## Delegating to the persona agents";
const TRANSPORT_HEADING = "## Iron Law: Session transport priority";
/** The heading's spelling at BASE_COMMIT; the 2026-12-13 prompt audit lowercased the label. */
const BASE_TRANSPORT_HEADING = "## IRON LAW: Session transport priority";

function current(): string {
  return readFileSync(SKILL, "utf8");
}

function committed(): string {
  const r = Bun.spawnSync(["git", "show", `${BASE_COMMIT}:${SKILL_REL}`], {
    cwd: REPO,
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode, `git show failed: ${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}

type Regions = {
  beforeDelegation: string[];
  delegation: string[];
  transport: string[];
};

/** From a level-two heading line to the next level-two heading (or end of file). */
function section(lines: string[], heading: string, label: string): string[] {
  const at = lines.indexOf(heading);
  expect(at, `${label}: no line "${heading}"`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((l, i) => i > at && l.startsWith("## "));
  return lines.slice(at, next < 0 ? lines.length : next);
}

function regions(text: string, label: string, transportHeading = TRANSPORT_HEADING): Regions {
  const lines = text.split("\n");
  const del = lines.indexOf(DELEGATION_HEADING);
  expect(del, `${label}: no line "${DELEGATION_HEADING}"`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((l, i) => i > del && l.startsWith("## "));
  expect(next, `${label}: no level-two heading after the delegation section`).toBeGreaterThan(del);
  return {
    beforeDelegation: lines.slice(0, del),
    delegation: lines.slice(del, next),
    transport: section(lines, transportHeading, label),
  };
}

const MEDIA_ROW = "| image, PDF, video, audio — understanding its content | **look-at** |";

/** Lines with the media routing row's last cell masked: run 17 rewords that one cell. */
function maskMediaCell(lines: string[]): string[] {
  return lines.map((l) => (l.startsWith(MEDIA_ROW) ? `${MEDIA_ROW} <cell> |` : l));
}

const SPECIALIST_ROW_WAS =
  "| a specialist's job with no workflow shape | **farm out to the agent** | see the Iron Law below |";
const SPECIALIST_ROW_NOW =
  "| a specialist's job with no workflow shape | its rules skill or agent | see Delegating below |";

/** The 2026-12-13 prompt audit rewrote the specialist routing row; map the old row to the new one. */
function mapSpecialistRow(lines: string[]): string[] {
  return lines
    .map((l) => (l === SPECIALIST_ROW_WAS ? SPECIALIST_ROW_NOW : l))
    .map((l) => (l === DEV_ROW_WAS ? DEV_ROW_NOW : l))
    .flatMap((l) => (l === WORK_NOTE_WAS[0] ? [WORK_NOTE_NOW] : l === WORK_NOTE_WAS[1] ? [] : [l]))
}

/** The 2026-12-13 harness audit routes /dev by size and folds the /work note into one line. */
const DEV_ROW_WAS = '| a feature, bug fix, or engineering change | `/dev` | `Skill(skill="dev")` |'
const DEV_ROW_NOW =
  '| a code change across many files, run unattended, or gated | `/dev` | `Skill(skill="dev")`; smaller: inline, test first |'
const WORK_NOTE_WAS = [
  "A domain workflow beats `/work` when the task has its shape — it brings a gate `work` does not have.",
  "`/work` is not a universal wrapper.",
]
const WORK_NOTE_NOW = "A domain workflow beats `/work` when the task has its shape: it brings a gate `work` lacks."

/** The ```bash fenced block(s) inside a section, fences included. */
function bashBlocks(section: string[]): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const l of section) {
    if (!inBlock && l.startsWith("```bash")) inBlock = true;
    if (inBlock) out.push(l);
    if (inBlock && l === "```" && out.length > 1) inBlock = false;
  }
  return out;
}

/** Section prose with table rows and fenced blocks removed, line wraps collapsed, lowercased. */
function prose(section: string[]): string {
  const block = new Set(bashBlocks(section));
  return section
    .filter((l) => !l.startsWith("|") && !block.has(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

describe("delegation text", () => {
  test("none of the mandate phrases remains", () => {
    const text = current();
    const found = ["without asking first", "this rule is the asking", "looks quick"].filter((p) =>
      text.includes(p),
    );
    expect(found).toEqual([]);
  });

  test("the delegation section names the three conditions and the rules skills", () => {
    const p = prose(regions(current(), "worktree").delegation);
    const required: [string, RegExp][] = [
      ["file dumps", /file dumps?/],
      ["independent", /independent/],
      ["parallel", /\bparallel\b/],
      ["review", /\breview\b/],
      ["author", /\bauthor/],
      ["ds-rules", /ds-rules/],
      ["deck-rules", /deck-rules/],
    ];
    const missing = required.filter(([, re]) => !re.test(p)).map(([name]) => name);
    expect(missing).toEqual([]);
  });

  test("no sentence says persona agents hold no Skill", () => {
    const text = current();
    expect(text.includes("hold no `Agent`/`Skill`/`Workflow`")).toBe(false);
    const offending = text.split("\n").filter((l) => /[Hh]old no.{0,30}Skill/.test(l));
    expect(offending).toEqual([]);
  });

  test(`the file is no larger than ${BASE_BYTES} bytes (its size at ${BASE_COMMIT})`, () => {
    expect(statSync(SKILL).size).toBeLessThanOrEqual(BASE_BYTES);
  });

  test(`the region before the delegation section and the session transport section match ${BASE_COMMIT}`, () => {
    const was = regions(committed(), BASE_COMMIT, BASE_TRANSPORT_HEADING);
    const now = regions(current(), "worktree");

    expect(was.beforeDelegation.length).toBeGreaterThan(0);
    expect(maskMediaCell(now.beforeDelegation)).toEqual(
      maskMediaCell(mapSpecialistRow(was.beforeDelegation)),
    );
    const mediaRow = now.beforeDelegation.filter((l) => l.startsWith(MEDIA_ROW));
    expect(mediaRow).toHaveLength(1);
    expect(mediaRow[0]).toMatch(/2 MB/);
    expect(mediaRow[0]).toMatch(/`Read`/);
    expect(was.transport.length).toBeGreaterThan(1);
    expect(now.transport).toEqual([TRANSPORT_HEADING, ...was.transport.slice(1)]);

    const pipeRows = (s: string[]) => s.filter((l) => l.startsWith("|"));
    expect(pipeRows(was.delegation).length).toBeGreaterThan(0);
    expect(pipeRows(now.delegation)).toEqual(pipeRows(was.delegation));
    expect(bashBlocks(was.delegation).length).toBeGreaterThan(0);
    expect(bashBlocks(now.delegation)).toEqual(bashBlocks(was.delegation));
  });
});
