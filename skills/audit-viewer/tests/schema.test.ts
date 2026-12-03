import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findingId, validateFindings } from "../schema.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const SCHEMA_CLI = join(SKILL_DIR, "schema.ts");
const JSON_SCHEMA_PATH = join(SKILL_DIR, "references", "findings.schema.json");

setDefaultTimeout(60_000);

const tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-schema-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeValidDoc() {
  return {
    schema: "audit-findings/1",
    producer: { name: "google-citation-checker", run: "run-synth-01" },
    title: "Synthetic Paper on Tidal Clocks",
    documents: [
      {
        id: "manuscript",
        role: "manuscript",
        label: "Manuscript",
        file: "manuscript.pdf",
      },
      {
        id: "ref-1",
        role: "source",
        label: "Okafor 2021 [1]",
        file: "ref-1.pdf",
        refId: "ref-1",
      },
    ],
    references: [
      {
        id: "ref-1",
        title: "Phase-Locked Tidal Oscillators",
        authors: ["Amara Okafor"],
        year: "2021",
        venue: "J. Synth. Chronobiol.",
        doi: "10.5555/jsc.2021.0041",
        url: "https://example.org/okafor-2021.pdf",
        status: "correct",
        discrepancies: [],
      },
    ],
    findings: [
      {
        id: "f-111111111111",
        kind: "claim",
        verdict: "supported",
        finding: "Gastropods maintain a 12.4-hour rhythm in constant darkness.",
        rationale: "Directly reported in Okafor (2021).",
        refIds: ["ref-1"],
        anchor: {
          doc: "manuscript",
          quote: "Intertidal gastropods maintain a 12.4-hour foraging rhythm.",
          page: 2,
        },
        sourcePassages: [
          {
            text: "Gastropods exhibited a persistent 12.4-hour foraging cycle.",
            anchor: {
              doc: "ref-1",
              quote: "Gastropods exhibited a persistent 12.4-hour foraging cycle.",
              tag: [1, 2, 1],
            },
          },
        ],
      },
      {
        id: "f-222222222222",
        kind: "claim",
        verdict: "contradicted",
        finding: "Unmatched claim about blue light doubling period.",
        rationale: "Source reports no change under blue light.",
        refIds: ["ref-1"],
        anchor: {
          doc: "manuscript",
          quote: null,
          page: null,
        },
        sourcePassages: [],
      },
    ],
  };
}

describe("validateFindings", () => {
  it("accepts a valid audit-findings/1 document", () => {
    const errors = validateFindings(makeValidDoc());
    expect(errors).toEqual([]);
  });

  it("rejects a bad verdict and names the JSON path", () => {
    const doc = makeValidDoc();
    doc.findings[0].verdict = "bogus_verdict";
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /findings\[0\]\.verdict|\/findings\/0\/verdict/.test(e))).toBe(true);
  });

  it("rejects an anchor.doc naming no document", () => {
    const doc = makeValidDoc();
    doc.findings[0].anchor.doc = "missing-doc";
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /findings\[0\]\.anchor\.doc|\/findings\/0\/anchor\/doc/.test(e))).toBe(true);
  });

  it("rejects an anchor with none of quote, box, line, or cell", () => {
    const doc = makeValidDoc();
    doc.findings[0].anchor = { doc: "manuscript", page: 1 } as any;
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /findings\[0\]\.anchor|\/findings\/0\/anchor/.test(e))).toBe(true);
  });

  it("rejects a refId naming no reference", () => {
    const doc = makeValidDoc();
    doc.findings[0].refIds = ["ref-999"];
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /findings\[0\]\.refIds|\/findings\/0\/refIds/.test(e))).toBe(true);
  });

  it("rejects duplicate finding ids", () => {
    const doc = makeValidDoc();
    doc.findings[1].id = doc.findings[0].id;
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /findings\[1\]\.id|\/findings\/1\/id|findings/.test(e))).toBe(true);
  });

  it("rejects a box with coordinates outside [0, 1]", () => {
    const doc = makeValidDoc();
    (doc.findings[0].anchor as any).box = { x: 1.2, y: 0.1, width: 0.3, height: 0.2 };
    const errors = validateFindings(doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /box/.test(e))).toBe(true);
  });
});

describe("findingId", () => {
  it("is deterministic and matches the sha256 specification", () => {
    const producer = "google-citation-checker";
    const refIds = ["ref-1", "ref-2"];
    const finding = "Gastropods keep a 12.4-hour rhythm.";
    const quote = "Intertidal gastropods maintain a 12.4-hour foraging rhythm.";

    const expected =
      "f-" +
      createHash("sha256")
        .update([producer, refIds.join(","), finding, quote].join("\x1f"))
        .digest("hex")
        .slice(0, 12);

    const id1 = findingId(producer, refIds, finding, quote);
    const id2 = findingId(producer, refIds, finding, quote);
    expect(id1).toBe(expected);
    expect(id2).toBe(id1);
  });

  it("treats null/undefined quote as empty string", () => {
    const producer = "provenance";
    const refIds: string[] = [];
    const finding = "station = Cape Pelorus";

    const expected =
      "f-" +
      createHash("sha256")
        .update([producer, "", finding, ""].join("\x1f"))
        .digest("hex")
        .slice(0, 12);

    expect(findingId(producer, refIds, finding, null)).toBe(expected);
    expect(findingId(producer, refIds, finding, undefined)).toBe(expected);
  });
});

describe("schema.ts validate CLI", () => {
  it("exits 0 on a valid findings file", () => {
    const validPath = join(tmpDir, "valid.json");
    writeFileSync(validPath, JSON.stringify(makeValidDoc(), null, 2));
    const res = Bun.spawnSync(["bun", SCHEMA_CLI, "validate", validPath], { timeout: 60_000 });
    expect(res.exitCode).toBe(0);
  });

  it("exits 1 with messages on stderr for an invalid findings file", () => {
    const invalidDoc = makeValidDoc();
    invalidDoc.findings[0].verdict = "not_a_verdict";
    const invalidPath = join(tmpDir, "invalid.json");
    writeFileSync(invalidPath, JSON.stringify(invalidDoc, null, 2));
    const res = Bun.spawnSync(["bun", SCHEMA_CLI, "validate", invalidPath], { timeout: 60_000 });
    expect(res.exitCode).toBe(1);
    const stderr = res.stderr.toString("utf-8").trim();
    expect(stderr.length).toBeGreaterThan(0);
    expect(stderr).toMatch(/verdict/);
  });

  it("exits 2 on a missing file", () => {
    const res = Bun.spawnSync([
      "bun",
      SCHEMA_CLI,
      "validate",
      join(tmpDir, "does-not-exist.json"),
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(2);
  });
});

describe("references/findings.schema.json", () => {
  it("parses and defines the exact seven verdicts", () => {
    const raw = readFileSync(JSON_SCHEMA_PATH, "utf-8");
    const schema = JSON.parse(raw);

    const expectedVerdicts = [
      "supported",
      "inconclusive",
      "contradicted",
      "no_fulltext",
      "grounded",
      "rejected",
      "ungrounded",
    ].sort();

    // Locate verdict enum either in $defs/definitions or inline on findings.items.properties.verdict
    const verdictEnum: unknown =
      schema?.$defs?.verdict?.enum ??
      schema?.definitions?.verdict?.enum ??
      schema?.properties?.findings?.items?.properties?.verdict?.enum ??
      schema?.$defs?.finding?.properties?.verdict?.enum ??
      schema?.definitions?.finding?.properties?.verdict?.enum;

    expect(Array.isArray(verdictEnum)).toBe(true);
    expect([...(verdictEnum as string[])].sort()).toEqual(expectedVerdicts);
  });
});
