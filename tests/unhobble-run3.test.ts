/**
 * Red suite for unhobble run 3 (the plan's Stage 0): the session-start skill states when delegating
 * to a persona agent pays instead of mandating it, stops saying persona agents hold no Skill, does
 * not grow, and leaves every region outside the delegation section and one red-flag row unchanged.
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
const RED_FLAGS_HEADING = "## Red flags — STOP";
const LOOKS_QUICK = /looks quick/;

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
  betweenSectionAndTable: string[];
  redFlagRows: string[];
  afterTable: string[];
};

function regions(text: string, label: string): Regions {
  const lines = text.split("\n");
  const del = lines.indexOf(DELEGATION_HEADING);
  expect(del, `${label}: no line "${DELEGATION_HEADING}"`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((l, i) => i > del && l.startsWith("## "));
  expect(next, `${label}: no level-two heading after the delegation section`).toBeGreaterThan(del);
  const rf = lines.indexOf(RED_FLAGS_HEADING);
  expect(rf, `${label}: no line "${RED_FLAGS_HEADING}"`).toBeGreaterThan(next);
  const tableStart = lines.findIndex((l, i) => i > rf && l.startsWith("|"));
  expect(tableStart, `${label}: no table under the Red flags heading`).toBeGreaterThan(rf);
  let tableEnd = tableStart;
  while (tableEnd < lines.length && lines[tableEnd].startsWith("|")) tableEnd++;
  return {
    beforeDelegation: lines.slice(0, del),
    delegation: lines.slice(del, next),
    betweenSectionAndTable: lines.slice(next, tableStart),
    redFlagRows: lines.slice(tableStart, tableEnd),
    afterTable: lines.slice(tableEnd),
  };
}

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

  test(`everything outside the delegation section and the looks-quick row matches ${BASE_COMMIT}`, () => {
    const was = regions(committed(), BASE_COMMIT);
    const now = regions(current(), "worktree");

    expect(now.beforeDelegation).toEqual(was.beforeDelegation);
    expect(now.betweenSectionAndTable).toEqual(was.betweenSectionAndTable);
    const wasRows = was.redFlagRows.filter((r) => !LOOKS_QUICK.test(r));
    expect(wasRows.length, "the committed table should hold exactly one looks-quick row").toBe(
      was.redFlagRows.length - 1,
    );
    expect(now.redFlagRows.filter((r) => !LOOKS_QUICK.test(r))).toEqual(wasRows);
    expect(now.afterTable).toEqual(was.afterTable);

    const pipeRows = (s: string[]) => s.filter((l) => l.startsWith("|"));
    expect(pipeRows(was.delegation).length).toBeGreaterThan(0);
    expect(pipeRows(now.delegation)).toEqual(pipeRows(was.delegation));
    expect(bashBlocks(was.delegation).length).toBeGreaterThan(0);
    expect(bashBlocks(now.delegation)).toEqual(bashBlocks(was.delegation));
  });
});
