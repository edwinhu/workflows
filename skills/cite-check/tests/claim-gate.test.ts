/**
 * T4 — claim-gate.ts: TRIAGE_SCHEMA, TRIAGE_CHUNK, buildTriagePrompt, parseTriage,
 * partitionPoints.
 *
 * Guarded dynamic import: before the module exists every test fails on its first
 * assertion. Citations are built by hand (synthetic data only).
 */
import { describe, expect, it } from "bun:test";

const mod: any = await import("../claim-gate").catch((e) => ({ __loadError: String(e) }));

function loaded(name: string): void {
  expect(mod[name] === undefined ? `missing export ${name}: ${mod.__loadError ?? ""}` : "ok").toBe("ok");
}

const CITE_A = {
  bibkey: "SmithA",
  claim: "Widget output rose by ten percent and widgets are beautiful.",
  signal: "see",
  file: "draft.md",
  line: 3,
};
const CITE_B = {
  bibkey: "JonesB",
  claim: "Gadgets are covered in the survey.",
  parenthetical: "surveying forty gadget makers",
  bodyContext: "Gadget makers were surveyed in 2019.",
  file: "draft.md",
  line: 7,
};
const CITE_C = {
  bibkey: "BrownD",
  claim: "Gizmos are green.",
  footnoteContext: "Gizmo colour data come from a trade survey.",
  file: "draft.md",
  line: 9,
};
const CITE_UNRESOLVED = {
  bibkey: "",
  claim: "Sprockets are small.",
  shortForm: "id",
  unresolved: "ambiguous Id.",
  file: "draft.md",
  line: 11,
};

const triageReply = (citations: unknown[]) => JSON.stringify({ citations });

describe("TRIAGE_SCHEMA and TRIAGE_CHUNK", () => {
  it("describes {citations:[{cite_number, points:[{text, directly_verifiable, unambiguously_attributed}]}]}", () => {
    loaded("TRIAGE_SCHEMA");
    const s = mod.TRIAGE_SCHEMA;
    expect(s.type).toBe("object");
    expect(s.properties.citations.type).toBe("array");
    const item = s.properties.citations.items;
    expect(item.properties.cite_number.type).toBe("integer");
    expect(item.properties.points.type).toBe("array");
    const pt = item.properties.points.items;
    expect(pt.properties.text.type).toBe("string");
    expect(pt.properties.directly_verifiable.type).toBe("boolean");
    expect(pt.properties.unambiguously_attributed.type).toBe("boolean");
  });

  it("sends 25 cites per triage call", () => {
    loaded("TRIAGE_CHUNK");
    expect(mod.TRIAGE_CHUNK).toBe(25);
  });
});

describe("buildTriagePrompt", () => {
  it("numbers the cites 'Cite 1:' … in order, each with its claim", () => {
    loaded("buildTriagePrompt");
    const p: string = mod.buildTriagePrompt([CITE_A, CITE_B, CITE_C]);
    expect(p).toContain("Cite 1:");
    expect(p).toContain("Cite 2:");
    expect(p).toContain("Cite 3:");
    expect(p).not.toContain("Cite 4:");
    const a = p.indexOf(CITE_A.claim);
    const b = p.indexOf(CITE_B.claim);
    const c = p.indexOf(CITE_C.claim);
    expect(a).toBeGreaterThan(p.indexOf("Cite 1:"));
    expect(b).toBeGreaterThan(p.indexOf("Cite 2:"));
    expect(c).toBeGreaterThan(p.indexOf("Cite 3:"));
    expect(p.indexOf("Cite 2:")).toBeGreaterThan(a);
    expect(p.indexOf("Cite 3:")).toBeGreaterThan(b);
  });

  it("carries each cite's signal, parenthetical and context", () => {
    loaded("buildTriagePrompt");
    const p: string = mod.buildTriagePrompt([CITE_A, CITE_B, CITE_C]);
    const seg1 = p.slice(p.indexOf("Cite 1:"), p.indexOf("Cite 2:"));
    const seg2 = p.slice(p.indexOf("Cite 2:"), p.indexOf("Cite 3:"));
    const seg3 = p.slice(p.indexOf("Cite 3:"));
    expect(seg1.toLowerCase()).toContain("see");
    expect(seg2).toContain("surveying forty gadget makers");
    expect(seg2).toContain("Gadget makers were surveyed in 2019.");
    expect(seg3).toContain("Gizmo colour data come from a trade survey.");
  });
});

describe("parseTriage", () => {
  it("returns the triaged points with their flags and the cite they belong to", () => {
    loaded("parseTriage");
    const raw = triageReply([
      {
        cite_number: 1,
        points: [
          { text: "Widget output rose by ten percent.", directly_verifiable: true, unambiguously_attributed: true },
          { text: "Widgets are beautiful.", directly_verifiable: false, unambiguously_attributed: true },
        ],
      },
      {
        cite_number: 2,
        points: [{ text: "Forty gadget makers were surveyed.", directly_verifiable: true, unambiguously_attributed: false }],
      },
    ]);
    const pts = mod.parseTriage(raw, [CITE_A, CITE_B]);
    expect(pts.length).toBe(3);
    const byText = new Map(pts.map((p: any) => [p.text, p]));
    const p1: any = byText.get("Widget output rose by ten percent.");
    const p2: any = byText.get("Widgets are beautiful.");
    const p3: any = byText.get("Forty gadget makers were surveyed.");
    expect(p1.cite).toBe(CITE_A);
    expect(p1.directly_verifiable).toBe(true);
    expect(p1.unambiguously_attributed).toBe(true);
    expect(p1.gate).toBe("triage");
    expect(p2.cite).toBe(CITE_A);
    expect(p2.directly_verifiable).toBe(false);
    expect(p2.gate).toBe("triage");
    expect(p3.cite).toBe(CITE_B);
    expect(p3.unambiguously_attributed).toBe(false);
    expect(p3.gate).toBe("triage");
  });

  it("gives an unresolved short form one point with both flags false and gate 'unresolved', whatever the reply says", () => {
    loaded("parseTriage");
    const raw = triageReply([
      { cite_number: 1, points: [{ text: "Widget output rose.", directly_verifiable: true, unambiguously_attributed: true }] },
      { cite_number: 2, points: [{ text: "Sprockets are small.", directly_verifiable: true, unambiguously_attributed: true }] },
    ]);
    const pts = mod.parseTriage(raw, [CITE_A, CITE_UNRESOLVED]);
    const unresolved = pts.filter((p: any) => p.cite === CITE_UNRESOLVED);
    expect(unresolved.length).toBe(1);
    expect(unresolved[0].gate).toBe("unresolved");
    expect(unresolved[0].directly_verifiable).toBe(false);
    expect(unresolved[0].unambiguously_attributed).toBe(false);
    const a = pts.filter((p: any) => p.cite === CITE_A);
    expect(a.length).toBe(1);
    expect(a[0].gate).toBe("triage");
  });

  it("falls back to checking a cite the reply omits: one point, text = claim, both flags TRUE", () => {
    loaded("parseTriage");
    const raw = triageReply([
      { cite_number: 1, points: [{ text: "Widget output rose.", directly_verifiable: true, unambiguously_attributed: true }] },
    ]);
    const pts = mod.parseTriage(raw, [CITE_A, CITE_B]);
    const b = pts.filter((p: any) => p.cite === CITE_B);
    expect(b.length).toBe(1);
    expect(b[0].text).toBe(CITE_B.claim);
    expect(b[0].directly_verifiable).toBe(true);
    expect(b[0].unambiguously_attributed).toBe(true);
    expect(b[0].gate).toBe("fallback");
  });

  it("falls back for every cite when the reply does not parse", () => {
    loaded("parseTriage");
    const pts = mod.parseTriage("{not json", [CITE_A, CITE_B, CITE_C]);
    expect(pts.length).toBe(3);
    expect(pts.map((p: any) => p.cite)).toEqual([CITE_A, CITE_B, CITE_C]);
    for (const p of pts) {
      expect(p.gate).toBe("fallback");
      expect(p.directly_verifiable).toBe(true);
      expect(p.unambiguously_attributed).toBe(true);
      expect(p.text).toBe(p.cite.claim);
    }
  });
});

describe("partitionPoints", () => {
  it("puts a point in checkable iff both flags are true", () => {
    loaded("partitionPoints");
    const mk = (text: string, dv: boolean, ua: boolean, gate = "triage") => ({
      cite: CITE_A,
      text,
      directly_verifiable: dv,
      unambiguously_attributed: ua,
      gate,
    });
    const pts = [
      mk("both", true, true),
      mk("not verifiable", false, true),
      mk("not attributed", true, false),
      mk("neither", false, false, "unresolved"),
      mk("fallback", true, true, "fallback"),
    ];
    const { checkable, notCheckable } = mod.partitionPoints(pts);
    expect(checkable.map((p: any) => p.text)).toEqual(["both", "fallback"]);
    expect(notCheckable.map((p: any) => p.text)).toEqual(["not verifiable", "not attributed", "neither"]);
  });
});
