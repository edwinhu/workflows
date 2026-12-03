import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateFindings } from "../schema.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const ADAPTER_CLI = join(SKILL_DIR, "adapters", "provenance.ts");
const FIXTURE_DIR = join(import.meta.dir, "fixtures", "provenance");

setDefaultTimeout(60_000);

const tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-provenance-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("Provenance adapter", () => {
  it("converts provenance records, verified output and summary into valid audit-findings/1 JSON", () => {
    const outPath = join(tmpDir, "provenance-out.json");
    const res = Bun.spawnSync([
      "bun",
      ADAPTER_CLI,
      "--records",
      join(FIXTURE_DIR, "records.jsonl"),
      "--verified",
      join(FIXTURE_DIR, "verified.jsonl"),
      "--summary",
      join(FIXTURE_DIR, "summary.json"),
      "--out",
      outPath,
      "--title",
      "Synthetic Tide Station Extraction",
    ], { timeout: 60_000 });

    expect(res.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(true);

    const doc = JSON.parse(readFileSync(outPath, "utf-8"));
    expect(doc.schema).toBe("audit-findings/1");
    expect(validateFindings(doc)).toEqual([]);

    // references empty and every finding has refIds []
    expect(doc.references).toEqual([]);
    expect(doc.findings.every((f: any) => Array.isArray(f.refIds) && f.refIds.length === 0)).toBe(true);
    expect(doc.findings.every((f: any) => f.kind === "field")).toBe(true);

    // One document per distinct file (estuary-2024.pdf + harbor-2025.pdf)
    expect(doc.documents).toHaveLength(2);
    expect(doc.documents.every((d: any) => d.role === "source")).toBe(true);

    // Skips null, "", and false: 3 from rec 1 + 2 from rec 2 + 1 from rec 3 = 6
    expect(doc.findings).toHaveLength(6);
    const findingTexts = doc.findings.map((f: any) => f.finding);
    expect(findingTexts.some((t: string) => t.startsWith("empty_label"))).toBe(false);
    expect(findingTexts.some((t: string) => t.startsWith("missing_value"))).toBe(false);
    expect(findingTexts.some((t: string) => t.startsWith("is_archived"))).toBe(false);

    // Grounded field with page, box, and sourcePassage
    const groundedBox = doc.findings.find(
      (f: any) => f.finding === "station = Cape Pelorus",
    );
    expect(groundedBox).toBeDefined();
    expect(groundedBox.verdict).toBe("grounded");
    expect(groundedBox.anchor.page).toBe(3);
    expect(groundedBox.anchor.box).toEqual({
      x: 0.12,
      y: 0.24,
      width: 0.45,
      height: 0.04,
    });
    expect(groundedBox.anchor.quote).toBe(
      "Station Cape Pelorus recorded semidiurnal cycles",
    );
    expect(groundedBox.sourcePassages).toHaveLength(1);
    expect(groundedBox.sourcePassages[0].text).toBe(
      "Station Cape Pelorus recorded semidiurnal cycles",
    );

    // Numeric field formatting "<field> = <value>"
    const periodField = doc.findings.find(
      (f: any) => f.finding === "tidal_period_hr = 12.42",
    );
    expect(periodField?.verdict).toBe("grounded");

    // Ungrounded field (no provenance entry on verified record)
    const ungrounded = doc.findings.find(
      (f: any) => f.finding === "unverified_note = observed at neap tide",
    );
    expect(ungrounded).toBeDefined();
    expect(ungrounded.verdict).toBe("ungrounded");

    // Rejected record's fields carry the failure reason as rationale
    const rejectedStation = doc.findings.find(
      (f: any) => f.finding === "station = Bay of Shoals",
    );
    const rejectedSalinity = doc.findings.find(
      (f: any) => f.finding === "salinity_psu = 34.1",
    );
    expect(rejectedStation?.verdict).toBe("rejected");
    expect(rejectedStation?.rationale).toBe("target_text not found in source PDF");
    expect(rejectedSalinity?.verdict).toBe("rejected");
    expect(rejectedSalinity?.rationale).toBe("target_text not found in source PDF");
  });

  it("exits 2 on a missing input file", () => {
    const outPath = join(tmpDir, "missing-out.json");
    const res = Bun.spawnSync([
      "bun",
      ADAPTER_CLI,
      "--records",
      join(tmpDir, "no-such-records.jsonl"),
      "--verified",
      join(FIXTURE_DIR, "verified.jsonl"),
      "--summary",
      join(FIXTURE_DIR, "summary.json"),
      "--out",
      outPath,
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(2);
    expect(existsSync(outPath)).toBe(false);
  });
});
