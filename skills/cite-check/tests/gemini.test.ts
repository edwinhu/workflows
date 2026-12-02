import { describe, expect, it, afterEach, beforeEach } from "bun:test";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import { join } from "node:path";
import { resolveModel } from "../../../scripts/lib/gemini-models.ts";
import {
  DEFAULT_MODEL,
  __setGeminiClientForTesting,
  uploadFile,
  uploadCitedFiles,
  parseBibFile,
  resolveFileAcrossDirs,
  queryCitation,
  generateJson,
  submitJsonBatch,
  extractResponseText,
  loadManifest,
  saveManifest,
  restoreFromManifest,
  updateManifest,
  type ClassifyResult,
  type Status,
  type BibEntry,
  type FileRef,
  type Manifest,
  type ManifestEntry,
} from "../gemini";

const mkTmp = useTmp();

// The retry leg must resolve to something OTHER than DEFAULT_MODEL for the retry
// assertions to mean anything; 'pro' is the role the CLI actually escalates to.
const RETRY_MODEL = resolveModel("pro");

afterEach(() => {
  __setGeminiClientForTesting(null);
});

describe("gemini.ts module", () => {
  it("exports all required types and functions", () => {
    expect(typeof uploadFile).toBe("function");
    expect(typeof uploadCitedFiles).toBe("function");
    expect(typeof queryCitation).toBe("function");
    expect(typeof extractResponseText).toBe("function");
    expect(typeof __setGeminiClientForTesting).toBe("function");
  });

  it("queryCitation throws when client lacks models property", async () => {
    // Mock client without models to verify error propagation
    __setGeminiClientForTesting({} as any);

    await expect(
      queryCitation([], "test prompt"),
    ).rejects.toThrow();
  });
});

describe("uploadFile", () => {
  it("uploads file and returns FileRef with name, uri, mimeType", async () => {
    const uploadCalls: any[] = [];
    const mockClient = {
      files: {
        upload: async (opts: any) => {
          uploadCalls.push(opts);
          return {
            name: "files/abc123",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
            mimeType: "application/pdf",
            state: "ACTIVE",
          };
        },
        get: async () => ({ state: "ACTIVE" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const ref = await uploadFile("/tmp/test.pdf", { displayName: "Author2022-ab" });
    expect(ref.name).toBe("files/abc123");
    expect(ref.uri).toBe("https://generativelanguage.googleapis.com/v1beta/files/abc123");
    expect(ref.mimeType).toBe("application/pdf");
    expect(uploadCalls.length).toBe(1);
    expect(uploadCalls[0].config.displayName).toBe("Author2022-ab");
  });

  it("polls until file is ACTIVE before returning", async () => {
    let getCalls = 0;
    const mockClient = {
      files: {
        upload: async () => ({
          name: "files/abc456",
          uri: "https://example.com/files/abc456",
          mimeType: "application/pdf",
          state: "PROCESSING",
        }),
        get: async () => {
          getCalls++;
          return {
            state: getCalls >= 2 ? "ACTIVE" : "PROCESSING",
            uri: "https://example.com/files/abc456",
            mimeType: "application/pdf",
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const ref = await uploadFile("/tmp/test.pdf", { _pollIntervalMs: 10 });
    expect(ref.name).toBe("files/abc456");
    expect(getCalls).toBeGreaterThanOrEqual(2);
  });

  it("throws when upload returns no name", async () => {
    const mockClient = {
      files: {
        upload: async () => ({ state: "ACTIVE" }),
        get: async () => ({ state: "ACTIVE" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    await expect(uploadFile("/tmp/test.pdf")).rejects.toThrow("Upload returned no name");
  });

  it("sanitizes non-ASCII characters in displayName before upload", async () => {
    const uploadCalls: any[] = [];
    const mockClient = {
      files: {
        upload: async (opts: any) => {
          uploadCalls.push(opts);
          return {
            name: "files/xyz",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/xyz",
            mimeType: "application/pdf",
            state: "ACTIVE",
          };
        },
        get: async () => ({ state: "ACTIVE" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    // Unicode hyphen U+2010 in display name (common in Paperpile filenames)
    const unicodeName = "Author 2024 \u2010 Title Fragment";
    const ref = await uploadFile("/tmp/test.pdf", { displayName: unicodeName });
    expect(ref.name).toBe("files/xyz");
    // The displayName passed to the API should have non-ASCII replaced with "-"
    const sentName = uploadCalls[0].config.displayName;
    expect(sentName).not.toContain("\u2010");
    expect(sentName).toBe("Author 2024 - Title Fragment");
  });

  it("throws when file processing fails", async () => {
    const mockClient = {
      files: {
        upload: async () => ({
          name: "files/fail123",
          state: "FAILED",
          error: { message: "corrupt file" },
        }),
        get: async () => ({ state: "FAILED" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    await expect(uploadFile("/tmp/test.pdf")).rejects.toThrow("File processing failed");
  });
});

describe("uploadCitedFiles", () => {
  it("uploads PDFs, skips cached, tracks missing", async () => {
    const uploadCalls: any[] = [];
    const mockClient = {
      files: {
        upload: async (opts: any) => {
          uploadCalls.push(opts);
          return {
            name: `files/${opts.config.displayName}`,
            uri: `https://example.com/files/${opts.config.displayName}`,
            mimeType: "application/pdf",
            state: "ACTIVE",
          };
        },
        get: async () => ({ state: "ACTIVE" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-upload-cited-test-");
    mkdirSync(join(tmpDir, "pdfs"), { recursive: true });
    writeFileSync(join(tmpDir, "pdfs/real.pdf"), "fake-pdf");

    const bibMap = new Map<string, BibEntry>([
      ["HasPdf2024-aa", { bibkey: "HasPdf2024-aa", filePath: join(tmpDir, "pdfs/real.pdf") }],
      ["NoPdf2024-bb", { bibkey: "NoPdf2024-bb", filePath: join(tmpDir, "pdfs/nonexistent.pdf") }],
      ["AlreadyCached2020-xx", { bibkey: "AlreadyCached2020-xx", filePath: join(tmpDir, "pdfs/real.pdf") }],
    ]);

    // Pre-populate cache with one entry
    const cache = new Map<string, FileRef>([
      ["AlreadyCached2020-xx", { name: "files/cached", uri: "https://example.com/cached", mimeType: "application/pdf" }],
    ]);

    const result = await uploadCitedFiles(
      bibMap,
      ["HasPdf2024-aa", "NoPdf2024-bb", "AlreadyCached2020-xx", "NotInBib2024-cc"],
      cache,
    );

    expect(result.uploaded).toBe(1);  // HasPdf2024-aa
    expect(result.skipped).toBe(1);   // AlreadyCached2020-xx
    expect(result.missing).toBe(2);   // NoPdf2024-bb (file not found) + NotInBib2024-cc (not in map)
    expect(uploadCalls.length).toBe(1);
    expect(uploadCalls[0].config.displayName).toBe("HasPdf2024-aa");

    // Cache should now have both entries
    expect(cache.has("HasPdf2024-aa")).toBe(true);
    expect(cache.has("AlreadyCached2020-xx")).toBe(true);
    expect(cache.size).toBe(2);
  });

  it("resolves file via cross-directory fallback when primary path fails", async () => {
    const uploadCalls: any[] = [];
    const mockClient = {
      files: {
        upload: async (opts: any) => {
          uploadCalls.push(opts);
          return {
            name: `files/${opts.config.displayName}`,
            uri: `https://example.com/files/${opts.config.displayName}`,
            mimeType: "application/pdf",
            state: "ACTIVE",
          };
        },
        get: async () => ({ state: "ACTIVE" }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const { mkdirSync, writeFileSync } = await import("node:fs");
    // Simulate: sources.bib in /tmp/project/references/
    //           paperpile.bib in /tmp/paperpile/
    //           PDF at /tmp/paperpile/All Papers/Author.pdf
    const base = mkTmp("cite-check-crossdir-test-");
    const projectDir = join(base, "project", "references");
    const paperpileDir = join(base, "paperpile");
    mkdirSync(join(paperpileDir, "All Papers"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(paperpileDir, "All Papers/Author.pdf"), "fake-pdf");

    // Entry from sources.bib: filePath resolves to project/references/All Papers/Author.pdf (wrong)
    // fileRelPath is the raw relative path from the bib
    const bibMap = new Map<string, BibEntry>([
      ["Author2024-aa", {
        bibkey: "Author2024-aa",
        filePath: join(projectDir, "All Papers/Author.pdf"), // wrong dir
        fileRelPath: "All Papers/Author.pdf",
      }],
    ]);

    const cache = new Map<string, FileRef>();
    const result = await uploadCitedFiles(
      bibMap,
      ["Author2024-aa"],
      cache,
      { bibDirs: [projectDir, paperpileDir] },
    );

    expect(result.uploaded).toBe(1);
    expect(result.missing).toBe(0);
    expect(cache.has("Author2024-aa")).toBe(true);
    // Should have uploaded from the paperpile dir
    expect(uploadCalls.length).toBe(1);
  });
});

describe("resolveFileAcrossDirs", () => {
  it("returns primary path when it exists", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-resolve-primary-");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, "test.pdf"), "fake");
    const entry: BibEntry = {
      bibkey: "k",
      filePath: join(tmpDir, "test.pdf"),
      fileRelPath: "test.pdf",
    };
    expect(resolveFileAcrossDirs(entry, [])).toBe(join(tmpDir, "test.pdf"));
  });

  it("returns null when no path resolves", () => {
    const entry: BibEntry = {
      bibkey: "k",
      filePath: "/nonexistent/path.pdf",
      fileRelPath: "path.pdf",
    };
    expect(resolveFileAcrossDirs(entry, ["/also/nonexistent"])).toBeNull();
  });

  it("falls back to alternative bib dir when primary fails", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const altDir = mkTmp("cite-check-resolve-fallback-");
    mkdirSync(join(altDir, "Papers"), { recursive: true });
    writeFileSync(join(altDir, "Papers/doc.pdf"), "fake");

    const entry: BibEntry = {
      bibkey: "k",
      filePath: "/wrong/dir/Papers/doc.pdf", // doesn't exist
      fileRelPath: "Papers/doc.pdf",
    };
    expect(resolveFileAcrossDirs(entry, [altDir])).toBe(
      join(altDir, "Papers/doc.pdf"),
    );
  });

  it("tries alternate paths from semicolon-separated file fields", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const bibDir = mkTmp("cite-check-resolve-alt-paths-");
    mkdirSync(join(bibDir, "Papers"), { recursive: true });
    // Only the second (alt) path exists on disk
    writeFileSync(join(bibDir, "Papers/readable-name.pdf"), "fake");

    const entry: BibEntry = {
      bibkey: "k",
      filePath: join(bibDir, "Papers/1-s2.0-hash.pdf"), // doesn't exist
      fileRelPath: "Papers/1-s2.0-hash.pdf",
      fileAltRelPaths: ["Papers/readable-name.pdf"],
    };
    expect(resolveFileAcrossDirs(entry, [bibDir])).toBe(
      join(bibDir, "Papers/readable-name.pdf"),
    );
  });
});

describe("parseBibFile stores fileRelPath", () => {
  it("preserves raw relative path alongside resolved absolute path", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-relpath-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(bibPath, `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {All Papers/H/Hu 2024.pdf},
  year = {2024}
}
`);
    const map = parseBibFile(bibPath);
    const entry = map.get("Hu2024-bm")!;
    expect(entry.fileRelPath).toBe("All Papers/H/Hu 2024.pdf");
    expect(entry.filePath).toBe(join(tmpDir, "All Papers/H/Hu 2024.pdf"));
  });

  it("splits semicolon-separated file fields and stores alt paths", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-semicolon-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(bibPath, `
@article{Brav2022-aa,
  title = {{Retail shareholder participation in the proxy process}},
  file = {All Papers/B/Brav et al. 2022 - 1-s2.0-main.pdf;All Papers/B/Brav et al. 2022 - Retail shareholder.pdf},
  year = {2022}
}
`);
    const map = parseBibFile(bibPath);
    const entry = map.get("Brav2022-aa")!;
    // Primary path is the first one
    expect(entry.fileRelPath).toBe("All Papers/B/Brav et al. 2022 - 1-s2.0-main.pdf");
    expect(entry.filePath).toBe(join(tmpDir, "All Papers/B/Brav et al. 2022 - 1-s2.0-main.pdf"));
    // Alt paths stored separately
    expect(entry.fileAltRelPaths).toEqual([
      "All Papers/B/Brav et al. 2022 - Retail shareholder.pdf",
    ]);
  });

  it("handles single file field without semicolons (no alt paths)", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-nosemicolon-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(bibPath, `
@article{Hu2024-bm,
  file = {All Papers/H/Hu 2024.pdf},
  year = {2024}
}
`);
    const map = parseBibFile(bibPath);
    const entry = map.get("Hu2024-bm")!;
    expect(entry.fileRelPath).toBe("All Papers/H/Hu 2024.pdf");
    expect(entry.fileAltRelPaths).toBeUndefined();
  });
});

describe("manifest persistence", () => {
  let tmpDir = "";
  beforeEach(() => { tmpDir = mkTmp("cite-check-manifest-test-"); });

  it("loadManifest returns empty object for missing file", () => {
    expect(loadManifest("/tmp/nonexistent-manifest.json")).toEqual({});
  });

  it("loadManifest returns empty object for invalid JSON", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(tmpDir, { recursive: true });
    const p = join(tmpDir, "bad.json");
    writeFileSync(p, "not json!");
    expect(loadManifest(p)).toEqual({});
  });

  it("saveManifest + loadManifest round-trips", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(tmpDir, { recursive: true });
    const p = join(tmpDir, "store.json");

    const manifest: Manifest = {
      "Key2024-aa": {
        name: "files/abc",
        uri: "https://example.com/abc",
        mimeType: "application/pdf",
        uploadedAt: Date.now(),
      },
    };
    saveManifest(p, manifest);
    const loaded = loadManifest(p);
    expect(loaded["Key2024-aa"].name).toBe("files/abc");
    expect(loaded["Key2024-aa"].uri).toBe("https://example.com/abc");
  });

  it("restoreFromManifest restores entries within TTL", () => {
    const now = Date.now();
    const manifest: Manifest = {
      "Fresh2024-aa": {
        name: "files/fresh",
        uri: "https://example.com/fresh",
        mimeType: "application/pdf",
        uploadedAt: now - 1000, // 1 second ago
      },
      "Expired2024-bb": {
        name: "files/old",
        uri: "https://example.com/old",
        mimeType: "application/pdf",
        uploadedAt: now - 49 * 60 * 60 * 1000, // 49 hours ago (expired)
      },
    };

    const cache = new Map<string, FileRef>();
    const restored = restoreFromManifest(manifest, cache, [
      "Fresh2024-aa",
      "Expired2024-bb",
      "Missing2024-cc",
    ]);

    expect(restored).toBe(1);
    expect(cache.has("Fresh2024-aa")).toBe(true);
    expect(cache.has("Expired2024-bb")).toBe(false);
    expect(cache.has("Missing2024-cc")).toBe(false);
  });

  it("restoreFromManifest skips keys already in cache", () => {
    const manifest: Manifest = {
      "Key2024-aa": {
        name: "files/manifest-ver",
        uri: "https://example.com/manifest-ver",
        mimeType: "application/pdf",
        uploadedAt: Date.now(),
      },
    };

    const cache = new Map<string, FileRef>([
      ["Key2024-aa", { name: "files/already", uri: "https://example.com/already", mimeType: "application/pdf" }],
    ]);
    const restored = restoreFromManifest(manifest, cache, ["Key2024-aa"]);

    expect(restored).toBe(0);
    // Cache should keep the original value, not the manifest value
    expect(cache.get("Key2024-aa")!.name).toBe("files/already");
  });

  it("updateManifest adds new entries and prunes expired", () => {
    const now = Date.now();
    const manifest: Manifest = {
      "Fresh2024-aa": {
        name: "files/fresh",
        uri: "https://example.com/fresh",
        mimeType: "application/pdf",
        uploadedAt: now - 1000,
      },
      "Expired2024-bb": {
        name: "files/old",
        uri: "https://example.com/old",
        mimeType: "application/pdf",
        uploadedAt: now - 49 * 60 * 60 * 1000,
      },
    };

    const cache = new Map<string, FileRef>([
      ["New2024-cc", { name: "files/new", uri: "https://example.com/new", mimeType: "application/pdf" }],
    ]);

    const updated = updateManifest(manifest, cache);

    expect(updated["Fresh2024-aa"]).toBeDefined();
    expect(updated["Expired2024-bb"]).toBeUndefined(); // pruned
    expect(updated["New2024-cc"]).toBeDefined();
    expect(updated["New2024-cc"].uploadedAt).toBeGreaterThan(0);
  });

  it("updateManifest does not overwrite existing manifest entries from cache", () => {
    const earlier = Date.now() - 60_000;
    const manifest: Manifest = {
      "Key2024-aa": {
        name: "files/original",
        uri: "https://example.com/original",
        mimeType: "application/pdf",
        uploadedAt: earlier,
      },
    };

    // Cache has the same key (restored from manifest earlier)
    const cache = new Map<string, FileRef>([
      ["Key2024-aa", { name: "files/original", uri: "https://example.com/original", mimeType: "application/pdf" }],
    ]);

    const updated = updateManifest(manifest, cache);
    // Should keep the original uploadedAt, not create a new timestamp
    expect(updated["Key2024-aa"].uploadedAt).toBe(earlier);
  });

});

describe("queryCitation", () => {
  it("sends prompt with inline file refs and parses structured SUPPORTED response", async () => {
    const generateCalls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          generateCalls.push(opts);
          return {
            text: JSON.stringify({
              status: "SUPPORTED",
              supporting_passage: "The study found significant effects (p < 0.01)",
              explanation: "Source directly supports the claim with statistical evidence",
            }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const fileRefs: FileRef[] = [
      { name: "files/abc123", uri: "https://example.com/files/abc123", mimeType: "application/pdf" },
    ];

    const result = await queryCitation(
      fileRefs,
      "Does Hirst2022-pq support this claim?",
    );

    expect(result.classification.status).toBe("SUPPORTED");
    expect(result.classification.supporting_passage).toContain("significant effects");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    // Verify the SDK call included file data parts and structured output
    expect(generateCalls.length).toBe(1);
    const call = generateCalls[0];
    expect(call.contents[0].parts.length).toBe(2); // 1 file + 1 text
    expect(call.contents[0].parts[0].fileData.fileUri).toBe("https://example.com/files/abc123");
    expect(call.contents[0].parts[0].fileData.mimeType).toBe("application/pdf");
    expect(call.contents[0].parts[1].text).toBe("Does Hirst2022-pq support this claim?");
    expect(call.config.responseMimeType).toBe("application/json");
    expect(call.config.responseJsonSchema).toBeDefined();
    // No tools (no fileSearch)
    expect(call.config.tools).toBeUndefined();
  });

  it("sends multiple file refs for compound citations", async () => {
    const generateCalls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          generateCalls.push(opts);
          return {
            text: JSON.stringify({
              status: "SUPPORTED",
              supporting_passage: "Evidence from both sources",
              explanation: "Both sources support the claim",
            }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const fileRefs: FileRef[] = [
      { name: "files/a", uri: "https://example.com/files/a", mimeType: "application/pdf" },
      { name: "files/b", uri: "https://example.com/files/b", mimeType: "text/markdown" },
    ];

    const result = await queryCitation(fileRefs, "Do both support this?");
    expect(result.classification.status).toBe("SUPPORTED");

    // Should have 3 parts: 2 files + 1 text
    expect(generateCalls[0].contents[0].parts.length).toBe(3);
    expect(generateCalls[0].contents[0].parts[0].fileData.fileUri).toBe("https://example.com/files/a");
    expect(generateCalls[0].contents[0].parts[1].fileData.fileUri).toBe("https://example.com/files/b");
    expect(generateCalls[0].contents[0].parts[2].text).toBe("Do both support this?");
  });

  it("classifies UNSUPPORTED from structured output", async () => {
    const mockClient = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            status: "UNSUPPORTED",
            supporting_passage: "",
            explanation: "The source does not discuss this topic",
          }),
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test prompt");
    expect(result.classification.status).toBe("UNSUPPORTED");
    expect(result.classification.supporting_passage).toBe("");
  });

  it("returns ERROR when response is not JSON", async () => {
    const mockClient = {
      models: {
        generateContent: async () => ({
          text: "The source supports this claim but is not JSON.",
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test prompt");
    expect(result.classification.status).toBe("ERROR");
    expect(result.classification.explanation).toContain("Failed to parse");
  });

  it("returns ERROR for empty response", async () => {
    const mockClient = {
      models: {
        generateContent: async () => ({
          text: "",
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test prompt");
    expect(result.classification.status).toBe("ERROR");
  });

  it("uses the resolved default model", async () => {
    const calls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          calls.push(opts);
          return {
            text: JSON.stringify({ status: "PARTIAL", supporting_passage: "", explanation: "" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    await queryCitation([], "test");
    expect(calls[0].model).toBe(DEFAULT_MODEL);
  });

  it("works with empty fileRefs array", async () => {
    const generateCalls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          generateCalls.push(opts);
          return {
            text: JSON.stringify({ status: "SUPPORTED", supporting_passage: "quote", explanation: "ok" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test");
    expect(result.classification.status).toBe("SUPPORTED");
    // Should have only 1 part (the text prompt)
    expect(generateCalls[0].contents[0].parts.length).toBe(1);
    expect(generateCalls[0].contents[0].parts[0].text).toBe("test");
  });

  it("does not set temperature (Gemini 3 optimized for default=1.0)", async () => {
    const calls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          calls.push(opts);
          return {
            text: JSON.stringify({ status: "SUPPORTED", supporting_passage: "", explanation: "" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    await queryCitation([], "test");
    expect(calls[0].config.temperature).toBeUndefined();
  });

  it("retries UNSUPPORTED with retryModel and overturns on SUPPORTED", async () => {
    let callIdx = 0;
    const calls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (opts: any) => {
          calls.push(opts);
          callIdx++;
          if (callIdx === 1) {
            // Primary model says UNSUPPORTED
            return {
              text: JSON.stringify({ status: "UNSUPPORTED", supporting_passage: "", explanation: "not found" }),
            };
          }
          // Retry model finds support
          return {
            text: JSON.stringify({ status: "SUPPORTED", supporting_passage: "found it", explanation: "ok" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test", { retryModel: RETRY_MODEL });

    expect(calls.length).toBe(2);
    expect(calls[0].model).toBe(DEFAULT_MODEL); // primary
    expect(calls[1].model).toBe(RETRY_MODEL); // retry
    expect(result.classification.status).toBe("SUPPORTED");
    expect(result.classification.supporting_passage).toBe("found it");
  });

  it("confirms UNSUPPORTED when retry also returns UNSUPPORTED", async () => {
    const mockClient = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ status: "UNSUPPORTED", supporting_passage: "", explanation: "not found" }),
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test", { retryModel: RETRY_MODEL });
    expect(result.classification.status).toBe("UNSUPPORTED");
  });

  it("does not retry when retryModel is not set", async () => {
    let callCount = 0;
    const mockClient = {
      models: {
        generateContent: async () => {
          callCount++;
          return {
            text: JSON.stringify({ status: "UNSUPPORTED", supporting_passage: "", explanation: "nope" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    await queryCitation([], "test"); // no retryModel
    expect(callCount).toBe(1); // no retry
  });

  it("does not retry SUPPORTED results even with retryModel set", async () => {
    let callCount = 0;
    const mockClient = {
      models: {
        generateContent: async () => {
          callCount++;
          return {
            text: JSON.stringify({ status: "SUPPORTED", supporting_passage: "quote", explanation: "ok" }),
          };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const result = await queryCitation([], "test", { retryModel: RETRY_MODEL });
    expect(callCount).toBe(1); // no retry for SUPPORTED
    expect(result.classification.status).toBe("SUPPORTED");
  });
});

describe("parseBibFile", () => {
  it("extracts bibkey-to-file mappings from .bib content", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-bib-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(
      bibPath,
      `
@article{Hu2024-bm,
  author = {Edwin Hu},
  title = {{Custom proxy voting advice}},
  file = {All Papers/H/Hu et al. 2024 - Custom proxy voting advice.pdf},
  year = {2024}
}

@article{NoPdf2020-xx,
  author = {No File},
  title = {{No file field}},
  year = {2020}
}

@article{Bebchuk2017-mm,
  author = {Lucian Bebchuk},
  title = {{Agency Problems}},
  file = {All Papers/B/Bebchuk 2017 - Agency Problems.pdf},
  year = {2017}
}
`,
    );

    const map = parseBibFile(bibPath);

    // Now returns ALL entries (3), not just those with file fields (2)
    expect(map.size).toBe(3);
    expect(map.has("Hu2024-bm")).toBe(true);
    expect(map.has("NoPdf2020-xx")).toBe(true);
    expect(map.has("Bebchuk2017-mm")).toBe(true);

    const hu = map.get("Hu2024-bm")!;
    expect(hu.filePath).toBe(
      join(tmpDir, "All Papers/H/Hu et al. 2024 - Custom proxy voting advice.pdf"),
    );

    // Entry without file field should have no filePath but should have title
    const noPdf = map.get("NoPdf2020-xx")!;
    expect(noPdf.filePath).toBeUndefined();
    expect(noPdf.title).toBe("No file field");
  });

  it("extracts title field with double braces", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-bib-title-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(
      bibPath,
      `
@article{Hu2024-bm,
  author = {Edwin Hu},
  title = {{Custom proxy voting advice}},
  file = {All Papers/H/Hu 2024.pdf},
  year = {2024}
}
`,
    );

    const map = parseBibFile(bibPath);
    const entry = map.get("Hu2024-bm")!;
    expect(entry.title).toBe("Custom proxy voting advice");
  });

  it("extracts title field with single braces", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-bib-title-single-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(
      bibPath,
      `
@article{Smith2020-ab,
  author = {John Smith},
  title = {Single Brace Title},
  year = {2020}
}
`,
    );

    const map = parseBibFile(bibPath);
    const entry = map.get("Smith2020-ab")!;
    expect(entry.title).toBe("Single Brace Title");
  });
});

describe("extractResponseText", () => {
  it("extracts text from hydrated response with .text string", () => {
    const result = extractResponseText({ text: '{"status":"SUPPORTED"}' });
    expect(result).toBe('{"status":"SUPPORTED"}');
  });

  it("extracts text from raw candidates array", () => {
    const result = extractResponseText({
      candidates: [{
        content: {
          parts: [{ text: '{"status":"PARTIAL"}' }],
        },
      }],
    });
    expect(result).toBe('{"status":"PARTIAL"}');
  });

  it("joins multiple text parts", () => {
    const result = extractResponseText({
      candidates: [{
        content: {
          parts: [
            { text: '{"status":' },
            { text: '"SUPPORTED"}' },
          ],
        },
      }],
    });
    expect(result).toBe('{"status":"SUPPORTED"}');
  });

  it("returns empty string for null/undefined", () => {
    expect(extractResponseText(null)).toBe("");
    expect(extractResponseText(undefined)).toBe("");
    expect(extractResponseText({})).toBe("");
  });

  it("returns empty string for empty candidates", () => {
    expect(extractResponseText({ candidates: [] })).toBe("");
    expect(extractResponseText({ candidates: [{ content: { parts: [] } }] })).toBe("");
  });
});

describe("parseBibFile url field", () => {
  // A reserved .invalid host: the url is data for the parser, never fetched.
  const SPEECH_LINK = "https://speeches.example.invalid/remarks-2026";

  it("extracts url field from bib entries", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-url-parse-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(bibPath, `
@misc{Daly2026-sc,
  title = {{Remarks at the N.Y.C. Bar}},
  url = {${SPEECH_LINK}},
  year = {2026}
}

@article{NoUrl2024-aa,
  title = {{No URL here}},
  year = {2024}
}
`);
    const map = parseBibFile(bibPath);
    expect(map.get("Daly2026-sc")!.url).toBe("https://speeches.example.invalid/remarks-2026");
    expect(map.get("NoUrl2024-aa")!.url).toBeUndefined();
  });

  it("extracts author and year fields", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const tmpDir = mkTmp("cite-check-author-parse-test-");
    const bibPath = join(tmpDir, "test.bib");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(bibPath, `
@article{Hu2024-bm,
  author = {Hu, Edwin and Smith, John},
  title = {{Custom proxy voting advice}},
  year = {2024}
}

@misc{Copland2024-mi,
  author = {Copland, James R.},
  title = {{Index Funds Have Too Much Voting Power}},
  date = {2024-03-15}
}

@article{NoAuthor2024-aa,
  title = {{No author}},
  year = {2024}
}
`);
    const map = parseBibFile(bibPath);
    expect(map.get("Hu2024-bm")!.author).toBe("Hu");
    expect(map.get("Hu2024-bm")!.year).toBe("2024");
    expect(map.get("Copland2024-mi")!.author).toBe("Copland");
    expect(map.get("Copland2024-mi")!.year).toBe("2024"); // from date field
    expect(map.get("NoAuthor2024-aa")!.author).toBeUndefined();
  });
});

describe("submitJsonBatch (store-free batch transport)", () => {
  const SCHEMA = {
    type: "object",
    properties: { verdicts: { type: "array", items: { type: "object" } } },
    required: ["verdicts"],
  };

  function batchMock(opts: {
    states?: string[];
    responses: (src: any[]) => unknown[];
  }) {
    const createCalls: any[] = [];
    const getCalls: any[] = [];
    let responses: unknown[] = [];
    const states = [...(opts.states ?? ["JOB_STATE_SUCCEEDED"])];
    const job = (state: string) => ({ name: "batches/json-1", state, dest: { inlinedResponses: responses } });
    const client = {
      batches: {
        create: async (req: any) => {
          createCalls.push(req);
          responses = opts.responses(req.src);
          return job(states.shift() ?? "JOB_STATE_SUCCEEDED");
        },
        get: async (req: any) => {
          getCalls.push(req);
          return job(states.shift() ?? "JOB_STATE_SUCCEEDED");
        },
      },
      models: { generateContent: async () => { throw new Error("generateContent must not be called"); } },
    };
    return { client, createCalls, getCalls };
  }

  const reply = (text: string) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }] });

  it("sends one inline request per key, carrying the JSON schema and no tools", async () => {
    const mock = batchMock({ responses: (src) => src.map((s: any) => ({ metadata: s.metadata, response: reply("{}") })) });
    __setGeminiClientForTesting(mock.client as any);

    const out = await submitJsonBatch(
      [
        { key: "Smith2020-ab#1", prompt: "first prompt" },
        { key: "Smith2020-ab#2", prompt: "second prompt" },
      ],
      SCHEMA,
      { pollIntervalMs: 1, displayName: "verdicts-run" },
    );

    const jsonConfig = { responseMimeType: "application/json", responseJsonSchema: SCHEMA };
    expect(mock.createCalls).toStrictEqual([
      {
        model: DEFAULT_MODEL,
        src: [
          { metadata: { key: "Smith2020-ab#1" }, contents: [{ role: "user", parts: [{ text: "first prompt" }] }], config: jsonConfig },
          { metadata: { key: "Smith2020-ab#2" }, contents: [{ role: "user", parts: [{ text: "second prompt" }] }], config: jsonConfig },
        ],
        config: { displayName: "verdicts-run" },
      },
    ]);
    expect(mock.getCalls).toEqual([]);
    expect([...out.values()]).toEqual([
      { key: "Smith2020-ab#1", text: "{}" },
      { key: "Smith2020-ab#2", text: "{}" },
    ]);
  });

  it("returns each reply's text by metadata key, whatever order the job lists them in, and a per-request error by key", async () => {
    const mock = batchMock({
      responses: () => [
        { metadata: { key: "b#1" }, error: { code: 500, message: "Internal error" } },
        { metadata: { key: "a#1" }, response: reply('{"verdicts":[]}') },
      ],
    });
    __setGeminiClientForTesting(mock.client as any);

    const out = await submitJsonBatch(
      [
        { key: "a#1", prompt: "p1" },
        { key: "b#1", prompt: "p2" },
      ],
      SCHEMA,
      { pollIntervalMs: 1 },
    );

    expect(out.size).toBe(2);
    expect(out.get("a#1")).toStrictEqual({ key: "a#1", text: '{"verdicts":[]}' });
    expect(out.get("b#1")).toStrictEqual({ key: "b#1", text: "", error: '{"code":500,"message":"Internal error"}' });
  });

  it("polls batches.get until the job reaches a terminal state", async () => {
    const mock = batchMock({
      states: ["JOB_STATE_PENDING", "JOB_STATE_RUNNING", "JOB_STATE_SUCCEEDED"],
      responses: (src) => src.map((s: any) => ({ metadata: s.metadata, response: reply("{}") })),
    });
    __setGeminiClientForTesting(mock.client as any);

    const out = await submitJsonBatch([{ key: "k#1", prompt: "p" }], SCHEMA, { pollIntervalMs: 1 });
    expect(mock.getCalls).toEqual([{ name: "batches/json-1" }, { name: "batches/json-1" }]);
    expect([...out.values()]).toStrictEqual([{ key: "k#1", text: "{}" }]);
  });

  it("throws when the job ends in a state other than SUCCEEDED", async () => {
    const mock = batchMock({ states: ["JOB_STATE_FAILED"], responses: () => [] });
    __setGeminiClientForTesting(mock.client as any);

    await expect(submitJsonBatch([{ key: "k#1", prompt: "p" }], SCHEMA, { pollIntervalMs: 1 })).rejects.toThrow(
      "batch job batches/json-1 ended in JOB_STATE_FAILED",
    );
    expect(mock.getCalls).toEqual([]);
  });
});

describe("generateJson", () => {
  it("sends the prompt with the JSON schema and no tools, and returns the reply text", async () => {
    const calls: any[] = [];
    const mockClient = {
      models: {
        generateContent: async (req: any) => {
          calls.push(req);
          return { candidates: [{ content: { parts: [{ text: '{"citations":' }, { text: "[]}" }] } }] };
        },
      },
    };
    __setGeminiClientForTesting(mockClient as any);
    const schema = { type: "object", properties: { citations: { type: "array" } } };

    const text = await generateJson("triage these", schema, { model: "model-under-test" });

    expect(text).toBe('{"citations":[]}');
    expect(calls).toStrictEqual([
      {
        model: "model-under-test",
        contents: [{ role: "user", parts: [{ text: "triage these" }] }],
        config: { responseMimeType: "application/json", responseJsonSchema: schema },
      },
    ]);
  });
});

// Type-level checks: ensure exported types are usable
const _status: Status = "SUPPORTED";
const _classify: ClassifyResult = {
  status: "PARTIAL",
  supporting_passage: "p",
  explanation: "e",
};
const _fileRef: FileRef = { name: "files/x", uri: "https://example.com/x", mimeType: "application/pdf" };

// BibEntry now has optional filePath and title
const _bibEntry: BibEntry = { bibkey: "k" };
const _bibEntryFull: BibEntry = { bibkey: "k", filePath: "/p", title: "T", url: "https://example.com" };

// Suppress unused-variable warnings -- these are compile-time type checks
void _status;
void _classify;
void _fileRef;
void _bibEntry;
void _bibEntryFull;
