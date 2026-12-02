/**
 * T1 — sentence-tags.ts: tagDocument + resolveEvidenceTags.
 *
 * The module is loaded with a guarded dynamic import so that, before it exists,
 * every test fails on its first assertion rather than at collection time.
 */
import { describe, expect, it } from "bun:test";

const mod: any = await import("../sentence-tags").catch((e) => ({ __loadError: String(e) }));

function loaded(): void {
  expect(typeof mod.tagDocument).toBe("function");
  expect(typeof mod.resolveEvidenceTags).toBe("function");
}

/** Sentences of a single-paragraph, heading-free text, in order. */
function sentencesOf(text: string): string[] {
  const doc = mod.tagDocument(text);
  const out: string[] = [];
  for (let n = 1; doc.tags.has(`1,1,${n}`); n++) out.push(doc.tags.get(`1,1,${n}`));
  return out;
}

const BASIC = [
  "Intro sentence one. Intro sentence two.",
  "",
  "Second paragraph here.",
  "",
  "# Methods",
  "",
  "We measured widgets. They were blue.",
  "",
  "## Results",
  "",
  "Gadgets were red.",
].join("\n");

describe("tagDocument: sections, paragraphs, sentences", () => {
  it("numbers text before the first heading as section 1, paragraphs split on blank lines", () => {
    loaded();
    const doc = mod.tagDocument(BASIC);
    expect(doc.tags.get("1,1,1")).toBe("Intro sentence one.");
    expect(doc.tags.get("1,1,2")).toBe("Intro sentence two.");
    expect(doc.tags.get("1,2,1")).toBe("Second paragraph here.");
    expect(doc.tags.has("1,1,3")).toBe(false);
    expect(doc.tags.has("1,3,1")).toBe(false);
  });

  it("opens a new section at each heading, and the heading is sentence (s,1,1)", () => {
    loaded();
    const doc = mod.tagDocument(BASIC);
    expect(doc.tags.get("2,1,1")).toContain("Methods");
    expect(doc.tags.get("2,2,1")).toBe("We measured widgets.");
    expect(doc.tags.get("2,2,2")).toBe("They were blue.");
    expect(doc.tags.get("3,1,1")).toContain("Results");
    expect(doc.tags.get("3,2,1")).toBe("Gadgets were red.");
    expect(doc.tags.has("4,1,1")).toBe(false);
  });

  it("maps 's,p' to the paragraph's sentences joined by single spaces", () => {
    loaded();
    const doc = mod.tagDocument(BASIC);
    expect(doc.tags.get("1,1")).toBe("Intro sentence one. Intro sentence two.");
    expect(doc.tags.get("1,2")).toBe("Second paragraph here.");
    expect(doc.tags.get("2,2")).toBe("We measured widgets. They were blue.");
  });

  it("renders one '(s, p, n) text' line per sentence and a blank line between paragraphs", () => {
    loaded();
    const doc = mod.tagDocument(BASIC);
    expect(doc.rendered).toContain(
      "(1, 1, 1) Intro sentence one.\n(1, 1, 2) Intro sentence two.\n\n(1, 2, 1) Second paragraph here.",
    );
    expect(doc.rendered).toContain("(2, 2, 1) We measured widgets.\n(2, 2, 2) They were blue.");
    const sentenceLines = doc.rendered.split("\n").filter((l: string) => l.trim() !== "");
    // 2 + 1 intro sentences, 1 heading + 2 Methods, 1 heading + 1 Results = 8 lines.
    expect(sentenceLines.length).toBe(8);
    for (const l of sentenceLines) expect(l).toMatch(/^\(\d+, \d+, \d+\) \S/);
  });

  it("joins single newlines inside a paragraph with spaces", () => {
    loaded();
    expect(sentencesOf("Widgets are made\nin small factories. Gadgets\nare not.")).toEqual([
      "Widgets are made in small factories.",
      "Gadgets are not.",
    ]);
  });

  it("rejoins line-wrap hyphenation and drops soft hyphens", () => {
    loaded();
    expect(sentencesOf("The exam-\nple shows that wid\u00ADgets are blue.")).toEqual([
      "The example shows that widgets are blue.",
    ]);
  });
});

describe("tagDocument: sentence splitting and the abbreviation guard", () => {
  const cases: Array<[string, string, string[]]> = [
    [
      "case name, reporter, Id.",
      "See Smith v. Jones, 5 U.S. 1 (1990). Id. at 5. The court agreed.",
      ["See Smith v. Jones, 5 U.S. 1 (1990).", "Id. at 5.", "The court agreed."],
    ],
    ["lower-case id.", "The panel relied on id. at 7 for this. Widgets followed.", [
      "The panel relied on id. at 7 for this.",
      "Widgets followed.",
    ]],
    ["e.g. and i.e.", "Some widgets, e.g. Blue ones, i.e. Most of them, fail. Gadgets do not.", [
      "Some widgets, e.g. Blue ones, i.e. Most of them, fail.",
      "Gadgets do not.",
    ]],
    ["et al.", "Smith et al. Showed widgets rise. Jones disagreed.", [
      "Smith et al. Showed widgets rise.",
      "Jones disagreed.",
    ]],
    ["No., Inc., Corp., Co.", "Acme Inc. Filed No. 12 against Widget Corp. And Gadget Co. Today. It lost.", [
      "Acme Inc. Filed No. 12 against Widget Corp. And Gadget Co. Today.",
      "It lost.",
    ]],
    ["Stat., art., Fig., Eq., vs., cf.", "See 12 Stat. 5 and art. 3, Fig. 2, Eq. 4, Smith vs. Jones, cf. Brown. Done.", [
      "See 12 Stat. 5 and art. 3, Fig. 2, Eq. 4, Smith vs. Jones, cf. Brown.",
      "Done.",
    ]],
    ["Rev., L., J.", "See 9 Widget L. Rev. 100 and Gadget L. J. passim. Next point.", [
      "See 9 Widget L. Rev. 100 and Gadget L. J. passim.",
      "Next point.",
    ]],
    ["single-letter initials", "A. B. Smith wrote it. Then he left.", [
      "A. B. Smith wrote it.",
      "Then he left.",
    ]],
    ["bare enumerator", "Widgets matter for reasons. 12. Gadgets matter too.", [
      "Widgets matter for reasons.",
      "12. Gadgets matter too.",
    ]],
    ["? and !", "Is it blue? Yes! It is.", ["Is it blue?", "Yes!", "It is."]],
    ["closing quote", 'He said "stop." Then he left.', ['He said "stop."', "Then he left."]],
    ["closing bracket", "Widgets rose (by a lot.) Gadgets fell.", ["Widgets rose (by a lot.)", "Gadgets fell."]],
    ["lower-case after period", "The rate was 3.5 percent. it then fell.", ["The rate was 3.5 percent. it then fell."]],
  ];

  for (const [label, input, want] of cases) {
    it(`splits correctly: ${label}`, () => {
      loaded();
      expect(sentencesOf(input)).toEqual(want);
    });
  }
});

describe("resolveEvidenceTags", () => {
  const SRC = "Widgets are blue. Gadgets are red.\n\nGizmos are green.";

  it("returns passages for 3-element sentence tags and 2-element paragraph tags, in tag order", () => {
    loaded();
    const doc = mod.tagDocument(SRC);
    const r = mod.resolveEvidenceTags([[1, 2, 1], [1, 1, 2], [1, 1]], doc);
    expect(r.passages).toEqual(["Gizmos are green.", "Gadgets are red.", "Widgets are blue. Gadgets are red."]);
    expect(r.valid).toEqual([[1, 2, 1], [1, 1, 2], [1, 1]]);
    expect(r.invalid).toEqual([]);
  });

  it("removes duplicate passages while keeping first-seen order", () => {
    loaded();
    const doc = mod.tagDocument(SRC);
    const r = mod.resolveEvidenceTags([[1, 1, 2], [1, 1, 1], [1, 1, 2]], doc);
    expect(r.passages).toEqual(["Gadgets are red.", "Widgets are blue."]);
  });

  it("reports every malformed or absent tag as invalid without throwing", () => {
    loaded();
    const doc = mod.tagDocument(SRC);
    const bad = [[9, 9, 9], [1], [1, 1, 1, 1], [0, 1, 1], [1.5, 1, 1], "1,1,1", null, [1, "1", 1], [1, 3]];
    let r: any;
    expect(() => {
      r = mod.resolveEvidenceTags(bad, doc);
    }).not.toThrow();
    expect(r.passages).toEqual([]);
    expect(r.valid).toEqual([]);
    expect(r.invalid).toEqual(bad);
  });

  it("separates valid from invalid tags in a mixed list", () => {
    loaded();
    const doc = mod.tagDocument(SRC);
    const r = mod.resolveEvidenceTags([[1, 1, 1], [7, 7, 7]], doc);
    expect(r.passages).toEqual(["Widgets are blue."]);
    expect(r.valid).toEqual([[1, 1, 1]]);
    expect(r.invalid).toEqual([[7, 7, 7]]);
  });

  it("treats a non-array tags value as yielding no passages, without throwing", () => {
    loaded();
    const doc = mod.tagDocument(SRC);
    for (const junk of ["garbage", null, undefined, 42, { s: 1 }]) {
      const r = mod.resolveEvidenceTags(junk, doc);
      expect(r.passages).toEqual([]);
      expect(r.valid).toEqual([]);
    }
  });
});
