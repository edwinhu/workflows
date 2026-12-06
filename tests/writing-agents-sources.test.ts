/**
 * No-drift guard for the three self-contained writing agents: each keeps its own `## Sources`
 * section (with domain additions), but the shared core rules must read the same in all three.
 * Whitespace is normalised, so re-wrapping a paragraph is not drift; changing a core sentence is.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = dirname(import.meta.dir);
const AGENTS = ["writing", "writing-legal", "writing-econ"];
const CORE = [
  "Training-data recall is not a source.",
  "Every citation resolves to a real artifact you can open — under the project's `references/` when there is one — and to a key in the bibliography.",
  "A source you cannot resolve is a gap you report, never a citation you write.",
  "Quotations are copied from the artifact, never retyped from memory.",
  "A pin cite names a page you saw.",
  "A refusal is never fixed by reshaping the write, splitting it, or routing it through `Bash`",
];

function sources(agent: string): string {
  const text = readFileSync(join(REPO, "user-agents", `${agent}.md`), "utf8");
  const m = text.match(/^## Sources\n([\s\S]*?)(?=^## )/m);
  expect(m, `${agent}.md has no ## Sources section`).not.toBeNull();
  return m![1].replace(/\s+/g, " ");
}

for (const agent of AGENTS) {
  test(`writing agents: ${agent} keeps the shared Sources core verbatim`, () => {
    const s = sources(agent);
    for (const sentence of CORE) expect(s, `${agent}.md drifted from: ${sentence}`).toContain(sentence);
  });
}
