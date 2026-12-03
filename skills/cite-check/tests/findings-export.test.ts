/**
 * Unit tests for findings.ts: RunRecord serialization/validation, pointId stability,
 * and toAuditFindings export validated against the vendored audit-findings/1 schema.
 * All data is synthetic.
 */
import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import type { Citation } from "../cite-extract";
import { combine } from "../cite-check";
import {
  pointId,
  readRunRecord,
  RUN_SCHEMA,
  toAuditFindings,
  writeRunRecord,
  type RecordPoint,
  type RunRecord,
} from "../findings";
import { findingId, validateFindings } from "./fixtures/audit-findings-validate";

const mkTmp = useTmp();

function makeCite(overrides: Partial<Citation> = {}): Citation {
  return {
    bibkey: "SmithA",
    claim: "Widgets ZQ01 rose ten percent in 2019.",
    file: "/tmp/synthetic/drafts/ch1.md",
    line: 12,
    ...overrides,
  };
}

function makeRecord(): RunRecord {
  const draftsDir = "/tmp/synthetic/drafts";
  const points: RecordPoint[] = [
    {
      id: "p-supported",
      cite: makeCite({ bibkey: "SmithA", file: `${draftsDir}/ch1.md`, line: 10, claim: "Widgets ZQ01 are blue." }),
      point: "Widgets ZQ01 are blue.",
      status: "SUPPORTED",
      bibkeys: ["SmithA"],
      evidence: ["Widgets are blue in most factories."],
      rationale: "Directly stated in section 1.",
    },
    {
      id: "p-inconclusive",
      cite: makeCite({ bibkey: "FetchB", file: `${draftsDir}/ch1.md`, line: 22, claim: "Sprockets ZQ02 doubled." }),
      point: "Sprockets ZQ02 doubled.",
      status: "INCONCLUSIVE",
      bibkeys: ["FetchB"],
      evidence: ["Sprocket output rose modestly."],
      rationale: "Source reports modest rise, not doubling.",
    },
    {
      id: "p-not-checkable",
      cite: makeCite({ bibkey: "SmithA", file: `${draftsDir}/ch2.md`, line: 5, claim: "Widgets ZQ03 are lovely." }),
      point: "Widgets ZQ03 are lovely.",
      status: "NOT_CHECKABLE",
      bibkeys: ["SmithA"],
      evidence: [],
      rationale: "not directly verifiable from the cited work",
    },
    {
      id: "p-no-fulltext",
      cite: makeCite({ bibkey: "LostC", file: `${draftsDir}/ch2.md`, line: 18, claim: "Gears ZQ04 spun faster." }),
      point: "Gears ZQ04 spun faster.",
      status: "NO_FULLTEXT",
      bibkeys: ["LostC"],
      evidence: [],
      rationale: "no full text (the bib entry has no file field)",
    },
    {
      id: "p-error",
      cite: makeCite({ bibkey: "FetchB", file: `${draftsDir}/ch2.md`, line: 30, claim: "Bolts ZQ05 snapped." }),
      point: "Bolts ZQ05 snapped.",
      status: "ERROR",
      bibkeys: ["FetchB"],
      evidence: [],
      rationale: "no verdict returned, even when sent alone",
    },
  ];

  return {
    schema: RUN_SCHEMA,
    generated: "2026-12-02T00:00:00.000Z",
    model: "gemini-mock-flash",
    retryModel: "gemini-mock-pro",
    draftsDir,
    fileCount: 2,
    citationCount: 5,
    points,
    sources: {
      SmithA: {
        title: "A Study of Widgets",
        fulltext: "original",
        path: "/tmp/synthetic/sources/smith.md",
      },
      FetchB: {
        title: "Sprockets in Practice",
        fulltext: "fetched",
        route: "oa",
        path: "/tmp/synthetic/fetched/FetchB.pdf",
      },
      LostC: {
        title: "Gears and Pulleys",
        fulltext: "missing",
        reason: "paperpile: absent; oa: no OA copy; proxy: paywalled",
      },
    },
  };
}

describe("findings: run record and audit-findings/1 export", () => {
  it("round-trips a RunRecord through writeRunRecord and readRunRecord", () => {
    const dir = mkTmp("cite-check-findings-rt-");
    const recPath = join(dir, "REVIEW-CITES.json");
    const rec = makeRecord();

    writeRunRecord(recPath, rec);
    const loaded = readRunRecord(recPath);
    expect(loaded).toEqual(rec);
  });

  it("readRunRecord throws when schema is not cite-check-run/1", () => {
    const dir = mkTmp("cite-check-findings-bad-");
    const badPath = join(dir, "bad.json");
    writeFileSync(badPath, JSON.stringify({ schema: "other" }));
    let err: unknown;
    try {
      readRunRecord(badPath);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/not implemented/i);
  });

  it("pointId is deterministic for equal inputs and changes when line changes", () => {
    const c1 = makeCite({ line: 10 });
    const c2 = makeCite({ line: 10 });
    const c3 = makeCite({ line: 11 });

    const id1 = pointId(c1, ["SmithA"], "Widgets ZQ01 are blue.");
    const id2 = pointId(c2, ["SmithA"], "Widgets ZQ01 are blue.");
    const id3 = pointId(c3, ["SmithA"], "Widgets ZQ01 are blue.");

    expect(typeof id1).toBe("string");
    expect(id1.length).toBeGreaterThan(0);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it("toAuditFindings emits a valid audit-findings/1 document with fulltext markers, filtered statuses, and viewer findingIds", () => {
    const rec = makeRecord();
    const doc = toAuditFindings(rec, { title: "Synthetic Widget Audit", run: "run-2026-12-02" });

    expect(validateFindings(doc)).toEqual([]);
    expect(doc.producer).toEqual({ name: "cite-check", run: "run-2026-12-02" });

    // Documents: two manuscripts + three sources with fulltext markers.
    const docsById = new Map<string, any>(doc.documents.map((d: any) => [d.id, d]));
    expect(docsById.get("ms:ch1.md")?.role).toBe("manuscript");
    expect(docsById.get("ms:ch2.md")?.role).toBe("manuscript");
    expect(docsById.get("src:SmithA")?.fulltext?.status).toBe("original");
    expect(docsById.get("src:FetchB")?.fulltext?.status).toBe("fetched");
    expect(docsById.get("src:FetchB")?.fulltext?.route).toBe("oa");
    expect(docsById.get("src:LostC")?.fulltext?.status).toBe("missing");
    expect(docsById.get("src:LostC")?.fulltext?.reason).toContain("paywalled");

    // Findings: only SUPPORTED, INCONCLUSIVE, NO_FULLTEXT (NOT_CHECKABLE and ERROR omitted).
    expect(doc.findings.length).toBe(3);
    const verdicts = new Set(doc.findings.map((f: any) => f.verdict));
    expect(verdicts).toEqual(new Set(["supported", "inconclusive", "no_fulltext"]));
    for (const f of doc.findings) {
      expect(f.finding).not.toContain("ZQ03");
      expect(f.finding).not.toContain("ZQ05");
      expect(f.kind).toBe("claim");
      expect(f.id).toBe(findingId("cite-check", f.refIds, f.finding, f.anchor.quote));
    }

    const noFt = doc.findings.find((f: any) => f.verdict === "no_fulltext");
    expect(noFt.refIds).toEqual(["LostC"]);
    expect(noFt.anchor).toEqual({ doc: "ms:ch2.md", line: 18, quote: "Gears ZQ04 spun faster." });
  });

  it("toAuditFindings anchors each sourcePassage to its evidenceBibkeys entry and validates against audit-findings/1", () => {
    const draftsDir = "/tmp/synthetic/drafts";
    const cite = makeCite({
      bibkey: "BibA",
      file: `${draftsDir}/ch1.md`,
      line: 42,
      claim: "Widgets ZQ10 and sprockets ZQ11 both expanded.",
    });
    const point: RecordPoint = {
      id: "p-compound",
      cite,
      point: "Widgets ZQ10 and sprockets ZQ11 both expanded.",
      status: "SUPPORTED",
      bibkeys: ["BibA", "BibB"],
      evidence: ["Widgets expanded in plant A.", "Sprockets expanded in plant B."],
      evidenceBibkeys: ["BibA", "BibB"],
      rationale: "BibA: stated; BibB: stated",
    };
    const rec: RunRecord = {
      schema: RUN_SCHEMA,
      generated: "2026-12-02T00:00:00.000Z",
      model: "gemini-mock-flash",
      retryModel: "gemini-mock-pro",
      draftsDir,
      fileCount: 1,
      citationCount: 2,
      points: [point],
      sources: {
        BibA: { title: "Widget Plant A", fulltext: "original", path: "/tmp/synthetic/sources/biba.md" },
        BibB: { title: "Sprocket Plant B", fulltext: "original", path: "/tmp/synthetic/sources/bibb.md" },
      },
    };

    const doc = toAuditFindings(rec, { title: "Compound Cite Audit", run: "run-2026-12-02" });
    expect(validateFindings(doc)).toEqual([]);
    expect(doc.findings.length).toBe(1);
    expect(doc.findings[0].sourcePassages).toEqual([
      { text: "Widgets expanded in plant A.", anchor: { doc: "src:BibA", quote: "Widgets expanded in plant A." } },
      { text: "Sprockets expanded in plant B.", anchor: { doc: "src:BibB", quote: "Sprockets expanded in plant B." } },
    ]);
  });

  it("combine() records parallel evidenceBibkeys for SUPPORTED and INCONCLUSIVE compound cites and flows into toAuditFindings", () => {
    const draftsDir = "/tmp/synthetic/drafts";
    const cite = makeCite({
      bibkey: "BibA",
      file: `${draftsDir}/ch1.md`,
      line: 55,
      claim: "Compound claim ZQ20 across two sources.",
    });

    const supported = combine(
      { cite, text: "Supported compound point ZQ20." },
      ["BibA", "BibB"],
      [
        { bibkey: "BibA", j: { status: "SUPPORTED", evidence: ["Passage from A."], rationale: "ok A" } },
        { bibkey: "BibB", j: { status: "SUPPORTED", evidence: ["Passage from B."], rationale: "ok B" } },
      ],
      [],
    );
    expect(supported.evidence).toEqual(["Passage from A.", "Passage from B."]);
    expect(supported.evidenceBibkeys).toEqual(["BibA", "BibB"]);

    const inconclusive = combine(
      { cite, text: "Inconclusive compound point ZQ21." },
      ["BibA", "BibB"],
      [
        { bibkey: "BibA", j: { status: "INCONCLUSIVE", evidence: ["Partial from A."], rationale: "weak A" } },
        { bibkey: "BibB", j: { status: "INCONCLUSIVE", evidence: ["Partial from B."], rationale: "weak B" } },
      ],
      [],
    );
    expect(inconclusive.evidence).toEqual(["Partial from A.", "Partial from B."]);
    expect(inconclusive.evidenceBibkeys).toEqual(["BibA", "BibB"]);

    const rec: RunRecord = {
      schema: RUN_SCHEMA,
      generated: "2026-12-02T00:00:00.000Z",
      model: "gemini-mock-flash",
      retryModel: "gemini-mock-pro",
      draftsDir,
      fileCount: 1,
      citationCount: 2,
      points: [
        { id: "p-sup", ...supported },
        { id: "p-inc", ...inconclusive },
      ],
      sources: {
        BibA: { title: "Source A", fulltext: "original", path: "/tmp/synthetic/sources/a.md" },
        BibB: { title: "Source B", fulltext: "original", path: "/tmp/synthetic/sources/b.md" },
      },
    };
    const doc = toAuditFindings(rec, { title: "Combined Audit", run: "run-2026-12-02" });
    expect(validateFindings(doc)).toEqual([]);
    expect(doc.findings[0].sourcePassages[1].anchor.doc).toBe("src:BibB");
    expect(doc.findings[1].sourcePassages[1].anchor.doc).toBe("src:BibB");
  });
});
