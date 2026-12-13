/**
 * /dev is opt-in by size: the full loop (plan approval, farm rows, verifier, lens) pays for itself on
 * a large, unattended or gated change, and costs more than the change on a small one done with the
 * user present. The routing row has to say so, or every bug fix is routed through it.
 *
 * Run: bun test tests/using-skills-dev-by-size.test.ts
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL = readFileSync(join(import.meta.dir, "..", "skills", "using-skills", "SKILL.md"), "utf8");
const rows = SKILL.split("\n").filter((l) => l.startsWith("| ") && l.includes('Skill(skill="dev")'));

test("one routing row sends to /dev", () => {
  expect(rows).toHaveLength(1);
});

test("the /dev row is gated on size, not on every code change", () => {
  const row = rows[0];
  expect(row).not.toContain("a feature, bug fix, or engineering change |");
  expect(row).toMatch(/many files/);
  expect(row).toMatch(/unattended/);
  expect(row).toMatch(/inline/);
});
