/**
 * T3 — short-form resolution in extractCitations (Id., Ibid., Author, supra note N,
 * Author, supra). cite-extract.ts already exists, so it is imported normally; the
 * new behaviour is absent today and every short-form test fails on an assertion.
 */
import { describe, expect, it } from "bun:test";
import { extractCitations } from "../cite-extract";

const BIB = new Map<string, { author?: string }>([
  ["SmithA", { author: "Smith" }],
  ["JonesB", { author: "Jones" }],
  ["JonesC", { author: "Jones" }],
  ["BrownD", { author: "Brown" }],
]);

/** extractCitations with the new opts argument; cast because today's signature takes two. */
function extract(text: string, bib: Map<string, { author?: string }> = BIB): any[] {
  return (extractCitations as any)(text, "draft.md", { bib });
}

function shortForms(cites: any[]): any[] {
  return cites.filter((c) => c.shortForm !== undefined);
}

describe("Id. resolution", () => {
  const DRAFT = [
    "Widgets are blue.[^1] Gadgets are red.[^2] Gizmos are green.[^3]",
    "",
    "[^1]: See [@SmithA].",
    "[^2]: [@JonesB, at 10].",
    "[^3]: Id. at 5.",
    "",
  ].join("\n");

  it("resolves Id. to the immediately preceding citation (JonesB), not an earlier one", () => {
    const sf = shortForms(extract(DRAFT));
    expect(sf.length).toBe(1);
    const id = sf[0];
    expect(id.shortForm).toBe("id");
    expect(id.bibkey).toBe("JonesB");
    expect(id.bibkey).not.toBe("SmithA");
    expect(id.unresolved).toBeUndefined();
    expect(id.locator).toMatch(/^(at )?5$/);
    expect(id.claim).toContain("Gizmos are green");
    expect(id.line).toBe(5);
    expect(id.file).toBe("draft.md");
  });

  it("keeps the two @key citations unchanged alongside the short form", () => {
    const keyed = extract(DRAFT).filter((c) => c.shortForm === undefined);
    expect(keyed.map((c) => c.bibkey)).toEqual(["SmithA", "JonesB"]);
    expect(keyed[0].claim).toBe("Widgets are blue.");
    expect(keyed[1].claim).toBe("Gadgets are red.");
    expect(keyed[1].locator).toBe("at 10");
  });

  it("recognises italicised *Id.*, lower-case id. after a signal, and Ibid.", () => {
    for (const fn3 of ["*Id.* at 5.", "See id. at 5.", "Ibid.", "*Ibid.*"]) {
      const text = DRAFT.replace("[^3]: Id. at 5.", `[^3]: ${fn3}`);
      const sf = shortForms(extract(text));
      expect({ fn3, n: sf.length }).toEqual({ fn3, n: 1 });
      expect({ fn3, bibkey: sf[0].bibkey, shortForm: sf[0].shortForm }).toEqual({
        fn3,
        bibkey: "JonesB",
        shortForm: "id",
      });
    }
  });

  it("marks an Id. after a multi-source cite as unresolved 'ambiguous Id.'", () => {
    const text = [
      "Alpha widgets hold.[^1] Beta widgets hold.[^2]",
      "",
      "[^1]: See [@SmithA; @JonesB].",
      "[^2]: Id. at 3.",
      "",
    ].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("id");
    expect(sf[0].unresolved).toBe("ambiguous Id.");
  });

  it("marks an Id. with no preceding citation as unresolved 'Id. with no antecedent'", () => {
    const text = ["Widgets rise.[^1]", "", "[^1]: Id. at 3.", ""].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("id");
    expect(sf[0].unresolved).toBe("Id. with no antecedent");
  });
});

describe("Author, supra resolution", () => {
  it("resolves 'Smith, supra note 1' to footnote 1's Smith cite, numbering footnotes by body-marker order", () => {
    // Definitions are written out of order; note numbers follow the body markers.
    const text = [
      "Widgets are blue.[^first] Gadgets are red.[^second] Gizmos are green.[^third]",
      "",
      "[^second]: See [@JonesB].",
      "[^first]: See [@SmithA].",
      "[^third]: Smith, supra note 1, at 12.",
      "",
    ].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("supra");
    expect(sf[0].bibkey).toBe("SmithA");
    expect(sf[0].unresolved).toBeUndefined();
    expect(sf[0].locator).toMatch(/^(at )?12$/);
    expect(sf[0].claim).toContain("Gizmos are green");
  });

  it("leaves 'Author, supra note N' unresolved when footnote N has no cite by that author", () => {
    const text = [
      "Widgets are blue.[^1] Gadgets are red.[^2]",
      "",
      "[^1]: See [@JonesB].",
      "[^2]: Smith, supra note 1, at 12.",
      "",
    ].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("supra");
    expect(typeof sf[0].unresolved).toBe("string");
    expect(sf[0].unresolved.length).toBeGreaterThan(0);
  });

  it("resolves 'Smith, supra' without a note number to the unique cited key by that author", () => {
    const text = [
      "Widgets are blue [@SmithA]. Gadgets are red [@JonesB]. Gizmos are green.[^1]",
      "",
      "[^1]: Smith, supra, at 4.",
      "",
    ].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("supra");
    expect(sf[0].bibkey).toBe("SmithA");
    expect(sf[0].unresolved).toBeUndefined();
  });

  it("leaves 'Jones, supra' unresolved when two cited keys share the surname", () => {
    const text = [
      "Widgets are blue [@JonesB]. Gadgets are red [@JonesC]. Gizmos are green.[^1]",
      "",
      "[^1]: Jones, supra, at 4.",
      "",
    ].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(sf[0].shortForm).toBe("supra");
    expect(typeof sf[0].unresolved).toBe("string");
  });

  it("leaves 'Brown, supra' unresolved when no Brown work has been cited", () => {
    const text = ["Widgets are blue [@SmithA]. Gizmos are green.[^1]", "", "[^1]: Brown, supra.", ""].join("\n");
    const sf = shortForms(extract(text));
    expect(sf.length).toBe(1);
    expect(typeof sf[0].unresolved).toBe("string");
  });
});

describe("plain drafts are unaffected", () => {
  const PLAIN = [
    "Widgets are blue [@SmithA, at 4]. Gadgets are red [@JonesB].",
    "",
    "The rule is valid. Gizmos are green.[^1]",
    "",
    "[^1]: See [@SmithA].",
    "",
  ].join("\n");
  const WANT = [
    { bibkey: "SmithA", locator: "at 4", claim: "Widgets are blue.", file: "draft.md", line: 1 },
    { bibkey: "JonesB", claim: "Gadgets are red.", file: "draft.md", line: 1 },
    { bibkey: "SmithA", claim: "Gizmos are green.", signal: "see", footnoteContext: "See.", file: "draft.md", line: 5 },
  ];

  it("returns the same @key citations with or without opts.bib, and no short forms", () => {
    expect(extractCitations(PLAIN, "draft.md")).toEqual(WANT as any);
    const withBib = extract(PLAIN);
    expect(withBib).toEqual(WANT);
    for (const c of withBib) {
      expect(c.shortForm).toBeUndefined();
      expect(c.unresolved).toBeUndefined();
    }
  });

  it("emits a short form for a body-text Id. but not for words that merely end in 'id.'", () => {
    const text = "Widgets are blue [@SmithA]. The rule is valid. Id. at 9 says so.";
    const cites = extract(text);
    const sf = shortForms(cites);
    expect(sf.length).toBe(1);
    expect(sf[0].bibkey).toBe("SmithA");
    expect(sf[0].shortForm).toBe("id");
    expect(cites.length).toBe(2);
  });
});
