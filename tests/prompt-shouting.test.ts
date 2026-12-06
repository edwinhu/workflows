/**
 * The <EXTREMELY-IMPORTANT> wrapper is gone from context-loaded text, every removed block has a row
 * in its group's rules-preserved ledger, and the librarian's contradictions are fixed.
 * Counts are the blocks each file held at e5c07205b; a ledger row is `| \`<path>\` | <rule kept> |`.
 *
 * Run: bun test ./tests/prompt-shouting.test.ts   (one group: -t "group agents")
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = dirname(import.meta.dir);
const TAG = "<EXTREMELY-IMPORTANT>";

const GROUPS: Record<string, Record<string, number>> = {
  agents: {
    "user-agents/ds-reviewer.md": 1,
    "user-agents/librarian.md": 3,
    "user-agents/workshop-reviewer.md": 1,
    "user-agents/writing-reviewer.md": 1,
  },
  legal: {
    "skills/bluebook-audit/SKILL.md": 7,
    "skills/bluebook-audit/skills/audit-check/SKILL.md": 1,
    "skills/bluebook-audit/skills/audit-correct/SKILL.md": 1,
    "skills/bluebook-audit/skills/audit-verify/SKILL.md": 1,
    "skills/bluebook/references/quotations.md": 3,
    "skills/bluebook/references/short-forms.md": 1,
    "skills/bluebook/references/signals-parentheticals.md": 1,
    "skills/bluebook/SKILL.md": 3,
    "skills/blaw-edgar-search/SKILL.md": 1,
    "skills/court-dockets/SKILL.md": 2,
    "skills/courtlistener/SKILL.md": 1,
    "skills/elide-case/SKILL.md": 1,
    "skills/readwise-prune/SKILL.md": 1,
    "skills/readwise/SKILL.md": 2,
    "skills/replicate-paper/SKILL.md": 1,
    "skills/source-verify/SKILL.md": 2,
    "skills/writing/SKILL.md": 2,
  },
  data: {
    "skills/bmll/SKILL.md": 3,
    "skills/crsp-lseg-splice/SKILL.md": 2,
    "skills/crsp-v2/SKILL.md": 3,
    "skills/data-context/SKILL.md": 1,
    "skills/dewey/references/edi-corporate-actions.md": 1,
    "skills/dewey/references/govfiles-business-entity.md": 2,
    "skills/dewey/SKILL.md": 1,
    "skills/ds/SKILL.md": 1,
    "skills/edgar/references/edgar.md": 1,
    "skills/edgar/references/sec-gov.md": 1,
    "skills/edgar/SKILL.md": 2,
    "skills/hpc/SKILL.md": 2,
    "skills/news-search/SKILL.md": 1,
    "skills/ui-json-capture/SKILL.md": 1,
    "skills/web-scraping/references/bright-data-api.md": 1,
    "skills/web-scraping/SKILL.md": 1,
    "skills/wrds/SKILL.md": 2,
    "rules/ds-post-subagent-boundary.md": 1,
  },
  infra: {
    "references/enforcement-checklist.md": 1,
    "skills/afk/SKILL.md": 1,
    "skills/batch-router/SKILL.md": 1,
    "skills/claude-batch/SKILL.md": 1,
    "skills/gemini-vertex/references/files-api.md": 1,
    "skills/gemini-vertex/SKILL.md": 1,
    "skills/grind/SKILL.md": 1,
    "skills/jev-rules/SKILL.md": 1,
    "skills/openai-batch/SKILL.md": 1,
    "skills/pattern-capture/references/classification-guide.md": 1,
    "skills/pattern-capture/SKILL.md": 2,
    "skills/setup/SKILL.md": 1,
    "skills/skill-creator/SKILL.md": 1,
    "skills/visual-verify/SKILL.md": 2,
  },
};

const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");
const ledgerPath = (group: string) => `docs/investigations/2026-12-05_prompt-shouting-${group}.md`;

function ledgerRows(group: string): Map<string, number> {
  const rows = new Map<string, number>();
  const p = join(REPO, ledgerPath(group));
  if (!existsSync(p)) return rows;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*(.*?)\s*\|\s*$/);
    if (m && m[2].length > 0) rows.set(m[1], (rows.get(m[1]) ?? 0) + 1);
  }
  return rows;
}

describe("prompt shouting pass", () => {
  for (const [group, files] of Object.entries(GROUPS)) {
    test(`group ${group}: no ${TAG} wrapper or "not negotiable" shouting remains`, () => {
      for (const rel of Object.keys(files)) {
        const text = read(rel);
        expect(text.includes(TAG), `${rel} still holds ${TAG}`).toBe(false);
        expect(text.includes("</EXTREMELY-IMPORTANT>"), `${rel} still holds the closing tag`).toBe(false);
        expect(/not negotiable/i.test(text), `${rel} still says "not negotiable"`).toBe(false);
      }
    });

    test(`group ${group}: the ledger has a rule-kept row for every removed block`, () => {
      const rows = ledgerRows(group);
      expect(existsSync(join(REPO, ledgerPath(group))), `${ledgerPath(group)} missing`).toBe(true);
      for (const [rel, n] of Object.entries(files)) {
        expect(rows.get(rel) ?? 0, `${ledgerPath(group)}: ${rel} needs ${n} row(s)`).toBeGreaterThanOrEqual(n);
      }
    });
  }

  test("group agents: librarian names no tool it lacks and carries no install table", () => {
    const lib = read("user-agents/librarian.md");
    for (const gone of ["Task agent", "web research agent", "WebSearch instead", "| Install |", "nix-darwin"]) {
      expect(lib.includes(gone), `librarian.md still says ${gone}`).toBe(false);
    }
    expect(lib).toContain("command -v");
    const setup = join(REPO, "docs/librarian-setup.md");
    expect(existsSync(setup)).toBe(true);
    const s = readFileSync(setup, "utf8");
    for (const cli of ["nlm", "readwise-custom", "scholar", "gws", "consensus"]) expect(s).toContain(cli);
  });

  test("repo-wide: no context-loaded markdown carries the wrapper", () => {
    const offenders: string[] = [];
    const walk = (rel: string) => {
      const abs = join(REPO, rel);
      if (!existsSync(abs)) return;
      for (const name of readdirSync(abs)) {
        const r = join(rel, name);
        if (!existsSync(join(REPO, r))) continue; // dangling symlink (unpopulated submodule): nothing to scan
        if (statSync(join(REPO, r)).isDirectory()) walk(r);
        else if (r.endsWith(".md") && read(r).includes(TAG)) offenders.push(r);
      }
    };
    for (const root of ["skills", "user-agents", "rules", "references"]) walk(root);
    expect(offenders).toEqual([]);
  });
});
