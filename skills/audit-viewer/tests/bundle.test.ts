import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKILL_DIR = resolve(import.meta.dir, "..");
const BUILD_BUNDLE_CLI = join(SKILL_DIR, "build-bundle.ts");
const SET_DOCS_CLI = join(SKILL_DIR, "set-docs.ts");

setDefaultTimeout(180_000);

const tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-bundle-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const VALID_FINDINGS = {
  schema: "audit-findings/1",
  producer: { name: "google-citation-checker", run: "synth-bundle" },
  title: "Synthetic Paper on Tidal Clocks",
  documents: [
    { id: "manuscript", role: "manuscript", label: "Manuscript", file: "manuscript.pdf" },
    { id: "ref-1", role: "source", label: "Okafor 2021 [1]", file: "ref-1.pdf", refId: "ref-1" },
  ],
  references: [
    {
      id: "ref-1",
      title: "Phase-Locked Tidal Oscillators",
      authors: ["Amara Okafor"],
      year: "2021",
      venue: "J. Synth. Chronobiol.",
      doi: null,
      url: null,
      status: "correct",
      discrepancies: [],
    },
  ],
  findings: [
    {
      id: "f-111111111111",
      kind: "claim",
      verdict: "supported",
      finding: "Gastropods keep a 12.4-hour rhythm.",
      rationale: "Matches source.",
      refIds: ["ref-1"],
      anchor: { doc: "manuscript", quote: "Gastropods keep a 12.4-hour rhythm.", page: 1 },
      sourcePassages: [],
    },
  ],
};

describe("build-bundle.ts and set-docs.ts", () => {
  it("build-bundle writes all 8 bundle files with empty docs.json and Apache pdf.js license", () => {
    const findingsPath = join(tmpDir, "findings.json");
    writeFileSync(findingsPath, JSON.stringify(VALID_FINDINGS, null, 2));
    const bundleDir = join(tmpDir, "bundle-ok");

    const res = Bun.spawnSync([
      "bun",
      BUILD_BUNDLE_CLI,
      "--findings",
      findingsPath,
      "--out",
      bundleDir,
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(0);

    const expectedFiles = [
      "index.html",
      "viewer.js",
      "viewer.css",
      "findings.json",
      "docs.json",
      "pdf.min.mjs",
      "pdf.worker.min.mjs",
      "LICENSE-pdfjs.txt",
    ];
    for (const file of expectedFiles) {
      const p = join(bundleDir, file);
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).size).toBeGreaterThan(0);
    }

    expect(JSON.parse(readFileSync(join(bundleDir, "docs.json"), "utf-8"))).toEqual({});
    expect(readFileSync(join(bundleDir, "LICENSE-pdfjs.txt"), "utf-8")).toContain("Apache");
  });

  it("build-bundle exits 1 and writes no output dir contents on invalid findings", () => {
    const badPath = join(tmpDir, "bad-findings.json");
    writeFileSync(badPath, JSON.stringify({ schema: "bad/0" }));
    const bundleDir = join(tmpDir, "bundle-bad");

    const res = Bun.spawnSync([
      "bun",
      BUILD_BUNDLE_CLI,
      "--findings",
      badPath,
      "--out",
      bundleDir,
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(1);
    if (existsSync(bundleDir)) {
      expect(readdirSync(bundleDir)).toEqual([]);
    }
  });

  it("set-docs writes docs.json from an assets map and exits 1 on an unknown document id", () => {
    const findingsPath = join(tmpDir, "findings-for-docs.json");
    writeFileSync(findingsPath, JSON.stringify(VALID_FINDINGS, null, 2));
    const bundleDir = join(tmpDir, "bundle-docs");

    const buildRes = Bun.spawnSync([
      "bun",
      BUILD_BUNDLE_CLI,
      "--findings",
      findingsPath,
      "--out",
      bundleDir,
    ], { timeout: 60_000 });
    expect(buildRes.exitCode).toBe(0);

    const assetsOk = {
      manuscript: "https://example.org/assets/manuscript.pdf",
      "ref-1": "https://example.org/assets/ref-1.pdf",
    };
    const assetsOkPath = join(tmpDir, "assets-ok.json");
    writeFileSync(assetsOkPath, JSON.stringify(assetsOk, null, 2));

    const okRes = Bun.spawnSync([
      "bun",
      SET_DOCS_CLI,
      "--bundle",
      bundleDir,
      "--assets",
      assetsOkPath,
    ], { timeout: 60_000 });
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(bundleDir, "docs.json"), "utf-8"))).toEqual(assetsOk);

    const assetsBadPath = join(tmpDir, "assets-bad.json");
    writeFileSync(
      assetsBadPath,
      JSON.stringify({ "unknown-doc-id": "https://example.org/assets/x.pdf" }),
    );
    const badRes = Bun.spawnSync([
      "bun",
      SET_DOCS_CLI,
      "--bundle",
      bundleDir,
      "--assets",
      assetsBadPath,
    ], { timeout: 60_000 });
    expect(badRes.exitCode).toBe(1);
  });
});
