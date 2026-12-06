import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);

const WHOLE_FILE_TARGETS = [
  "skills/dev/presets.json",
  "skills/ds/presets.json",
  "user-agents/ds.md",
  "user-agents/ds-reviewer.md",
];

const SKILL_REFS_TARGETS = [
  "skills/dev/SKILL.md",
  "skills/ds/SKILL.md",
];

/**
 * Extract paragraphs (or individual table rows inside markdown tables) that mention `refs`.
 * Paragraphs may wrap across lines (e.g., `` `refs` `` on one line and "in full" on the next),
 * while markdown table rows are self-contained per line.
 */
function refsUnits(md: string): string[] {
  const units: string[] = [];
  for (const block of md.split(/\n\s*\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("|")) {
      for (const line of trimmed.split("\n")) {
        if (/\brefs\b/.test(line)) units.push(line);
      }
    } else if (/\brefs\b/.test(trimmed)) {
      units.push(trimmed);
    }
  }
  return units;
}

test("dev/ds presets and ds agents contain no case-insensitive 'in full' read instructions", () => {
  const hits: string[] = [];
  for (const rel of WHOLE_FILE_TARGETS) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    const m = text.match(/.{0,40}\bin full\b.{0,40}/gi);
    if (m) hits.push(`${rel}: ${m.join(" | ")}`);
  }
  expect(hits).toEqual([]);
});

test("dev and ds SKILL.md refs sentences contain no case-insensitive 'in full'", () => {
  const hits: string[] = [];
  for (const rel of SKILL_REFS_TARGETS) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    const units = refsUnits(text);
    expect(units.length, `${rel} should still have refs documentation`).toBeGreaterThan(0);
    for (const unit of units) {
      if (/\bin full\b/i.test(unit)) {
        hits.push(`${rel}: ${unit.replace(/\s+/g, " ").slice(0, 140)}`);
      }
    }
  }
  expect(hits).toEqual([]);
});

test("kept pins still hold: Skill(ds-rules) in ds presets and writing-good-tests.md in dev presets", () => {
  const dsPresets = readFileSync(join(ROOT, "skills/ds/presets.json"), "utf8");
  expect(dsPresets).toContain("Skill(ds-rules)");

  const devPresetsRaw = readFileSync(join(ROOT, "skills/dev/presets.json"), "utf8");
  const devPresets = JSON.parse(devPresetsRaw);
  const wgtPath = "${CLAUDE_PLUGIN_ROOT}/skills/dev/references/writing-good-tests.md";
  expect(devPresets.lens?.refs).toContain(wgtPath);
  expect(devPresets.authorityExtra).toContain(wgtPath);
});
