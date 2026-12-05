import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { frontmatterData, parseFrontmatter } from "../skills/workflow-creator/scripts/wc-probe.ts";

const ROOT = realpathSync(join(import.meta.dir, ".."));

const MUST_INLINE_NAMES = new Set([
  "using-skills",
  "ds-rules",
  "ai-anti-patterns",
  "bluebook",
  "afk",
  "work",
  "dev",
  "ds",
  "writing",
  "workshop",
  "grind",
]);

interface SkillEntry {
  path: string;
  text: string;
}

interface InlineViolation {
  path: string;
  name: string;
  reasons: string[];
}

function findSkillFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findSkillFiles(full));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(full);
    }
  }
  return out.sort();
}

function skillFrontmatter(skillDirName: string): Record<string, unknown> {
  const file = join(ROOT, "skills", skillDirName, "SKILL.md");
  const data = frontmatterData(readFileSync(file, "utf8"));
  if (!data) throw new Error(`missing or unparseable frontmatter: ${file}`);
  return data;
}

function mustStayInlineReasons(name: string, body: string): string[] {
  const reasons: string[] = [];
  if (
    MUST_INLINE_NAMES.has(name) ||
    name.startsWith("prose-rules") ||
    name.startsWith("writing-")
  ) {
    reasons.push(`must-inline name (${name})`);
  }
  const interactive = /\b(ExitPlanMode|AskUserQuestion)\b/.exec(body);
  if (interactive) {
    reasons.push(`body names ${interactive[1]}`);
  }
  return reasons;
}

function lintMustInline(skills: SkillEntry[]): InlineViolation[] {
  const violations: InlineViolation[] = [];
  for (const { path, text } of skills) {
    const data = frontmatterData(text) ?? {};
    if (data.context !== "fork") continue;
    const fm = parseFrontmatter(text);
    const body = fm.hasFrontmatter && fm.ok ? text.slice(fm.bodyStart) : text;
    const name =
      typeof data.name === "string" && data.name.trim().length > 0
        ? data.name.trim()
        : basename(dirname(path));
    const reasons = mustStayInlineReasons(name, body);
    if (reasons.length > 0) {
      violations.push({ path, name, reasons });
    }
  }
  return violations;
}

describe("skill inline / fork frontmatter invariants", () => {
  test("1. readwise-search and readwise-chat carry background: false", () => {
    const actual = {
      "readwise-search": skillFrontmatter("readwise-search").background,
      "readwise-chat": skillFrontmatter("readwise-chat").background,
    };
    expect(actual).toEqual({
      "readwise-search": false,
      "readwise-chat": false,
    });
  });

  test("2. readwise-prune does not carry context: fork", () => {
    const data = skillFrontmatter("readwise-prune");
    expect(data.context).not.toBe("fork");
  });

  test("3. deep-research does not carry inert agent: without context: fork", () => {
    const data = skillFrontmatter("deep-research");
    const hasAgent = typeof data.agent === "string" && data.agent.trim().length > 0;
    const forks = data.context === "fork";
    expect(hasAgent && !forks).toBe(false);
  });

  test("4. no must-inline skill in the repo carries context: fork", () => {
    const files = findSkillFiles(join(ROOT, "skills"));
    expect(files.length).toBeGreaterThan(0);
    const entries: SkillEntry[] = files.map((file) => ({
      path: relative(ROOT, file),
      text: readFileSync(file, "utf8"),
    }));
    expect(lintMustInline(entries)).toEqual([]);
  });

  test("5. must-inline lint is not vacuous (catches fixture with context: fork)", () => {
    const namedFixture: SkillEntry = {
      path: "skills/work/SKILL.md",
      text: "---\nname: work\ndescription: fixture\ncontext: fork\n---\n\n# Work\n",
    };
    const interactiveFixture: SkillEntry = {
      path: "skills/example-skill/SKILL.md",
      text: "---\nname: example-skill\ndescription: fixture\ncontext: fork\n---\n\nCall AskUserQuestion before proceeding.\n",
    };
    const violations = lintMustInline([namedFixture, interactiveFixture]);
    expect(violations).toHaveLength(2);
    expect(violations[0].name).toBe("work");
    expect(violations[1].name).toBe("example-skill");
  });
});
