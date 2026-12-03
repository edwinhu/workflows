import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateFindings } from "../schema.ts";
import { makePdf } from "./fixtures/make-pdf.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const ADAPTER_CLI = join(SKILL_DIR, "adapters", "google-citation-checker.ts");
const FIXTURE_DIR = join(import.meta.dir, "fixtures", "google-run");

setDefaultTimeout(120_000);

const tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-google-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function setupRunDir(name: string): string {
  const dir = join(tmpDir, name);
  cpSync(FIXTURE_DIR, dir, { recursive: true });
  makePdf(join(dir, "ref-1.pdf"), [
    [
      "In constant darkness, gastropods exhibited a persistent 12.4-hour foraging cycle for fourteen days.",
    ],
  ]);
  return dir;
}

describe("Google citation_checker adapter", () => {
  it("converts a citation_checker run into valid audit-findings/1 JSON", () => {
    const runDir = setupRunDir("run-full");
    const outPath = join(tmpDir, "out-full.json");

    const res = Bun.spawnSync([
      "bun",
      ADAPTER_CLI,
      "--run",
      runDir,
      "--out",
      outPath,
      "--title",
      "Synthetic Paper on Tidal Clocks",
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(true);

    const doc = JSON.parse(readFileSync(outPath, "utf-8"));
    expect(doc.schema).toBe("audit-findings/1");
    expect(doc.producer?.name).toBe("google-citation-checker");
    expect(doc.title).toBe("Synthetic Paper on Tidal Clocks");

    // Passes schema validation
    expect(validateFindings(doc)).toEqual([]);

    // 4 claim findings, mapped verdicts and counts
    expect(doc.findings).toHaveLength(4);
    expect(doc.findings.every((f: any) => f.kind === "claim")).toBe(true);

    const counts: Record<string, number> = {};
    for (const f of doc.findings) {
      counts[f.verdict] = (counts[f.verdict] ?? 0) + 1;
    }
    expect(counts).toEqual({
      supported: 1,
      inconclusive: 1,
      no_fulltext: 1,
      contradicted: 1,
    });

    // Matched claim carries citing snippet as manuscript anchor.quote
    const supported = doc.findings.find((f: any) => f.verdict === "supported");
    expect(supported.finding).toBe(
      "Intertidal gastropods keep a 12.4-hour foraging rhythm under constant darkness.",
    );
    expect(supported.refIds).toEqual(["ref-1"]);
    expect(supported.rationale).toContain("12.4-hour rhythm");
    expect(supported.anchor.doc).toBe("manuscript");
    expect(supported.anchor.quote).toBe(
      "Intertidal gastropods maintain a 12.4-hour foraging rhythm even in constant laboratory darkness (Okafor & Lindholm, 2021).",
    );

    // Source passages carry tag and doc = ref_id
    expect(supported.sourcePassages).toHaveLength(2);
    expect(supported.sourcePassages[0].text).toBe(
      "In constant darkness, gastropods exhibited a persistent 12.4-hour foraging cycle for fourteen days.",
    );
    expect(supported.sourcePassages[0].anchor.doc).toBe("ref-1");
    expect(supported.sourcePassages[0].anchor.tag).toEqual([1, 2, 1]);
    expect(supported.sourcePassages[1].anchor.doc).toBe("ref-1");
    expect(supported.sourcePassages[1].anchor.tag).toEqual([2, 1, 3]);

    // Unmatched claim is kept with anchor.quote = null on manuscript
    const unmatched = doc.findings.find((f: any) => f.verdict === "contradicted");
    expect(unmatched.finding).toBe(
      "Unmatched claim stating gastropod rhythms double under blue light.",
    );
    expect(unmatched.anchor.doc).toBe("manuscript");
    expect(unmatched.anchor.quote).toBeNull();
    expect(unmatched.anchor.page).toBeNull();

    // NO_FULLTEXT has empty sourcePassages
    const noFt = doc.findings.find((f: any) => f.verdict === "no_fulltext");
    expect(noFt.sourcePassages).toEqual([]);

    // Documents: manuscript + ref-1 (file present) + ref-2 (file absent -> null)
    const msDoc = doc.documents.find((d: any) => d.id === "manuscript");
    const ref1Doc = doc.documents.find((d: any) => d.id === "ref-1");
    const ref2Doc = doc.documents.find((d: any) => d.id === "ref-2");
    expect(msDoc?.role).toBe("manuscript");
    expect(ref1Doc?.role).toBe("source");
    expect(ref1Doc?.file).toBe("ref-1.pdf");
    expect(ref2Doc?.role).toBe("source");
    expect(ref2Doc?.file).toBeNull();

    // References: status, discrepancies, doi, url, flattened authors
    const ref1 = doc.references.find((r: any) => r.id === "ref-1");
    const ref2 = doc.references.find((r: any) => r.id === "ref-2");
    expect(ref1.status).toBe("correct");
    expect(ref1.discrepancies).toEqual([]);
    expect(ref1.doi).toBe("10.5555/jsc.2021.0041");
    expect(ref1.url).toBe("https://example.org/papers/okafor-2021.pdf");
    expect(ref1.authors).toEqual(["Amara Okafor", "Lukas Lindholm"]);

    expect(ref2.status).toBe("minor");
    expect(ref2.discrepancies).toEqual(["Title omits subtitle 'A Field Survey'"]);
    expect(ref2.doi).toBeNull();
    expect(ref2.url).toBe("https://example.org/papers/tanaka-2023");
    expect(ref2.authors).toEqual(["Mei Tanaka"]);
  });

  it("produces identical finding ids across two runs", () => {
    const runDir = setupRunDir("run-determinism");
    const out1 = join(tmpDir, "det-1.json");
    const out2 = join(tmpDir, "det-2.json");

    const r1 = Bun.spawnSync(["bun", ADAPTER_CLI, "--run", runDir, "--out", out1], { timeout: 60_000 });
    const r2 = Bun.spawnSync(["bun", ADAPTER_CLI, "--run", runDir, "--out", out2], { timeout: 60_000 });
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);

    const ids1 = JSON.parse(readFileSync(out1, "utf-8")).findings.map((f: any) => f.id);
    const ids2 = JSON.parse(readFileSync(out2, "utf-8")).findings.map((f: any) => f.id);
    expect(ids1).toEqual(ids2);
  });

  it("exits 2 and writes no output file when fact_check.json is missing", () => {
    const runDir = setupRunDir("run-missing-fc");
    rmSync(join(runDir, "fact_check.json"));
    const outPath = join(tmpDir, "should-not-exist.json");

    const res = Bun.spawnSync(["bun", ADAPTER_CLI, "--run", runDir, "--out", outPath], { timeout: 60_000 });
    expect(res.exitCode).toBe(2);
    expect(existsSync(outPath)).toBe(false);
  });
});
