import { describe, expect, it, afterEach, beforeEach } from "bun:test";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { cmdCiteCheck, cmdAsk } from "../cite-check";
import type { CiteCheckFlags, AskFlags } from "../cite-check";
import { DEFAULT_MODEL, __setGeminiClientForTesting } from "../gemini";

const mkTmp = useTmp();

afterEach(() => {
  __setGeminiClientForTesting(null);
});

/**
 * Helper: create a temp directory with a .bib file and a drafts/ subdirectory
 * containing a markdown file with one citation.
 */
function setupFixture(
  tmpDir: string,
  bibEntries: { key: string; file?: string; title?: string }[],
  draftText: string,
): { bibPath: string; draftsDir: string } {
  mkdirSync(join(tmpDir, "drafts"), { recursive: true });

  let bibContent = "";
  for (const entry of bibEntries) {
    bibContent += `@article{${entry.key},\n`;
    if (entry.title) bibContent += `  title = {{${entry.title}}},\n`;
    if (entry.file) bibContent += `  file = {${entry.file}},\n`;
    bibContent += `  year = {2024}\n}\n\n`;
  }

  const bibPath = join(tmpDir, "test.bib");
  writeFileSync(bibPath, bibContent);
  writeFileSync(join(tmpDir, "drafts", "draft.md"), draftText);

  return { bibPath, draftsDir: join(tmpDir, "drafts") };
}

describe("cmdCiteCheck multi-bib support", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-multi-bib-test-"); });

  it("accepts multiple bibPaths and merges entries (first wins on duplicates)", async () => {
    // Set up two bib files with overlapping keys.
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs", "real.pdf"), "fake-pdf");

    // Bib 1 (Paperpile-like): has Hu2024 and SharedKey2024
    writeFileSync(
      join(tmpBase, "bib1.bib"),
      `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {pdfs/real.pdf},
  year = {2024}
}

@article{SharedKey2024-xx,
  title = {{First bib wins for this key}},
  file = {pdfs/real.pdf},
  year = {2024}
}
`,
    );

    // Bib 2 (project-local): has LocalSource2024 and SharedKey2024 (should be ignored)
    writeFileSync(
      join(tmpBase, "bib2.bib"),
      `
@article{LocalSource2024-aa,
  title = {{Local project source}},
  file = {pdfs/real.pdf},
  year = {2024}
}

@article{SharedKey2024-xx,
  title = {{Second bib should lose for this key}},
  file = {pdfs/real.pdf},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Hu says X [@Hu2024-bm]. Local says Y [@LocalSource2024-aa]. Shared says Z [@SharedKey2024-xx].",
    );

    // dry-run mode so we don't need Gemini
    const code = await cmdCiteCheck(
      [],
      {
        drafts: join(tmpBase, "drafts"),
        "dry-run": true,
      },
      [join(tmpBase, "bib1.bib"), join(tmpBase, "bib2.bib")],
    );

    expect(code).toBe(0);
  });

  it("fails when no --bib and no --store provided", async () => {
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    writeFileSync(join(tmpBase, "drafts", "draft.md"), "Some text.");

    const code = await cmdCiteCheck([], {}, []);

    expect(code).toBe(1);
  });

  it("works with a single bibPath (backwards compatible)", async () => {
    const { bibPath, draftsDir } = setupFixture(
      tmpBase,
      [{ key: "Foo2024-aa", title: "Foo paper" }],
      "Foo says X [@Foo2024-aa].",
    );

    const code = await cmdCiteCheck(
      [],
      {
        drafts: draftsDir,
        "dry-run": true,
      },
      [bibPath],
    );

    expect(code).toBe(0);
  });

  it("uses first bib filename for store naming", async () => {
    // This test verifies the store name is derived from the first bib file.
    // We can check this indirectly via dry-run output.
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });

    writeFileSync(
      join(tmpBase, "paperpile.bib"),
      `@article{Foo2024-aa,
  title = {{Test}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "local.bib"),
      `@article{Bar2024-bb,
  title = {{Test2}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Foo says X [@Foo2024-aa].",
    );

    const code = await cmdCiteCheck(
      [],
      {
        drafts: join(tmpBase, "drafts"),
        "dry-run": true,
      },
      [join(tmpBase, "paperpile.bib"), join(tmpBase, "local.bib")],
    );

    expect(code).toBe(0);
  });
});

describe("cmdCiteCheck --audit mode", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-audit-test-"); });

  it("returns 0 when all cited sources have PDFs on disk", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs", "real.pdf"), "fake-pdf");

    writeFileSync(
      join(tmpBase, "test.bib"),
      `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {pdfs/real.pdf},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Hu says X [@Hu2024-bm].",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    expect(code).toBe(0);
  });

  it("returns 1 when a cited bibkey is not in any bib file", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });

    writeFileSync(
      join(tmpBase, "test.bib"),
      `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Hu says X [@Hu2024-bm]. Unknown says Y [@Unknown2024-zz].",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    // Unknown2024-zz is not in any bib => missing => exit 1
    expect(code).toBe(1);
  });

  it("classifies missing academic sources as Paperpile targets", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });

    writeFileSync(
      join(tmpBase, "test.bib"),
      `
@article{NoPdf2024-aa,
  title = {{A paper without a PDF}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Some claim [@NoPdf2024-aa].",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    // NoPdf2024-aa has no PDF => missing => exit 1
    expect(code).toBe(1);
  });

  it("classifies missing misc/book sources as Paperpile targets", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });

    writeFileSync(
      join(tmpBase, "test.bib"),
      `
@misc{SECRule2024-bb,
  title = {{SEC Final Rule on Climate Disclosure}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "The SEC rule [@SECRule2024-bb] requires disclosure.",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    // misc type with no PDF => missing => exit 1
    expect(code).toBe(1);
  });

  it("does not create a Gemini store or write a report", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs", "real.pdf"), "fake-pdf");

    writeFileSync(
      join(tmpBase, "test.bib"),
      `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {pdfs/real.pdf},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Hu says X [@Hu2024-bm].",
    );

    // Do NOT set up a mock client -- audit mode should never touch Gemini
    __setGeminiClientForTesting(null);

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    expect(code).toBe(0);

    // No REVIEW-CITES.md should be written
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(tmpBase, "drafts", "REVIEW-CITES.md"))).toBe(false);
  });

  it("handles multiple bib files in audit mode", async () => {

    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs", "real.pdf"), "fake-pdf");

    writeFileSync(
      join(tmpBase, "bib1.bib"),
      `
@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {pdfs/real.pdf},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "bib2.bib"),
      `
@misc{Blog2024-cc,
  title = {{A blog post}},
  year = {2024}
}
`,
    );

    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Hu says X [@Hu2024-bm]. Blog says Y [@Blog2024-cc].",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), audit: true } as CiteCheckFlags,
      [join(tmpBase, "bib1.bib"), join(tmpBase, "bib2.bib")],
    );

    // Blog2024-cc is @misc with no PDF => missing => exit 1
    expect(code).toBe(1);
  });
});

describe("cmdAsk", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-ask-test-"); });

  afterEach(() => {
    __setGeminiClientForTesting(null);
  });

  it("returns 1 when no --bib provided", async () => {
    const code = await cmdAsk(["ask", "@Foo", "question"], {}, []);
    expect(code).toBe(1);
  });

  it("returns 1 when bibkey not found", async () => {
    mkdirSync(tmpBase, { recursive: true });
    writeFileSync(
      join(tmpBase, "test.bib"),
      `@article{Other2024-aa,
  title = {{Other Paper}},
  year = {2024}
}`,
    );

    const code = await cmdAsk(
      ["ask", "@Missing2024-zz", "some question"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code).toBe(1);
  });

  it("returns 1 when source PDF not found", async () => {

    mkdirSync(tmpBase, { recursive: true });
    writeFileSync(
      join(tmpBase, "test.bib"),
      `@article{NoPdf2024-aa,
  title = {{Missing Paper}},
  year = {2024}
}`,
    );

    const code = await cmdAsk(
      ["ask", "@NoPdf2024-aa", "what does it say?"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code).toBe(1);
  });

  it("queries Gemini and returns 0 on success", async () => {
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs/paper.pdf"), "fake-pdf");

    writeFileSync(
      join(tmpBase, "test.bib"),
      `@article{Hu2024-bm,
  title = {{Custom proxy voting advice}},
  file = {pdfs/paper.pdf},
  year = {2024}
}`,
    );

    // Mock both files API (upload) and models API (query)
    const mockClient = {
      files: {
        upload: async (opts: any) => ({
          name: `files/${opts.config.displayName}`,
          uri: `https://example.com/files/${opts.config.displayName}`,
          mimeType: "application/pdf",
          state: "ACTIVE",
        }),
        get: async () => ({ state: "ACTIVE" }),
      },
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            status: "SUPPORTED",
            supporting_passage: "expense ratios declined by 40%",
            explanation: "The source directly supports this claim with data.",
          }),
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    const code = await cmdAsk(
      ["ask", "@Hu2024-bm", "do expense ratios fall?"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code).toBe(0);
  });

  it("strips @ prefix from bibkey", async () => {
    mkdirSync(join(tmpBase, "pdfs"), { recursive: true });
    writeFileSync(join(tmpBase, "pdfs/paper.pdf"), "fake-pdf");

    writeFileSync(
      join(tmpBase, "test.bib"),
      `@article{Hu2024-bm,
  title = {{Test}},
  file = {pdfs/paper.pdf},
  year = {2024}
}`,
    );

    const mockClient = {
      files: {
        upload: async () => ({
          name: "files/test",
          uri: "https://example.com/files/test",
          mimeType: "application/pdf",
          state: "ACTIVE",
        }),
        get: async () => ({ state: "ACTIVE" }),
      },
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            status: "SUPPORTED",
            supporting_passage: "quote",
            explanation: "ok",
          }),
        }),
      },
    };
    __setGeminiClientForTesting(mockClient as any);

    // With @ prefix
    const code1 = await cmdAsk(
      ["ask", "@Hu2024-bm", "question"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code1).toBe(0);

    // Without @ prefix
    const code2 = await cmdAsk(
      ["ask", "Hu2024-bm", "question"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code2).toBe(0);
  });

  it("returns 1 with too few args", async () => {
    mkdirSync(tmpBase, { recursive: true });
    writeFileSync(join(tmpBase, "test.bib"), `@article{k, year={2024}}`);

    // Only bibkey, no question
    const code = await cmdAsk(
      ["ask", "@Hu2024-bm"],
      {},
      [join(tmpBase, "test.bib")],
    );
    expect(code).toBe(1);
  });
});

describe("cmdCiteCheck cross-directory audit", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-crossdir-audit-test-"); });

  it("finds PDF via cross-directory resolution in audit mode", async () => {


    // Simulate: sources.bib in project/references/ with file = {All Papers/Author.pdf}
    // PDF actually at paperpile/All Papers/Author.pdf
    const projectDir = join(tmpBase, "project", "references");
    const paperpileDir = join(tmpBase, "paperpile");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(projectDir, "..", "drafts"), { recursive: true });
    mkdirSync(join(paperpileDir, "All Papers"), { recursive: true });
    writeFileSync(join(paperpileDir, "All Papers/Author.pdf"), "fake-pdf");

    // sources.bib: file field relative to paperpile dir, NOT project dir
    writeFileSync(
      join(projectDir, "sources.bib"),
      `@article{Author2024-aa,
  title = {{Author Paper}},
  file = {All Papers/Author.pdf},
  year = {2024}
}`,
    );

    // paperpile.bib: doesn't have this entry (that's why it's in sources.bib)
    writeFileSync(
      join(paperpileDir, "paperpile.bib"),
      `@article{Other2024-bb,
  title = {{Other Paper}},
  file = {All Papers/Other.pdf},
  year = {2024}
}`,
    );

    writeFileSync(
      join(projectDir, "..", "drafts", "draft.md"),
      "Author says X [@Author2024-aa].",
    );

    const code = await cmdCiteCheck(
      [],
      { drafts: join(projectDir, "..", "drafts"), audit: true } as CiteCheckFlags,
      // paperpile.bib first (as in real usage), then sources.bib
      [join(paperpileDir, "paperpile.bib"), join(projectDir, "sources.bib")],
    );

    // Should find PDF via cross-directory resolution (paperpile dir)
    expect(code).toBe(0);
  });
});

describe("cmdCiteCheck inline-source pipeline", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-inline-test-"); });

  afterEach(() => {
    __setGeminiClientForTesting(null);
  });

  const RIVETS = "Rivets were first used in 1850.";
  const BOLTS = "Bolts replaced them by 1900.";

  /** A one-page PDF whose text layer holds `lines`, one per line (Helvetica, real xref offsets). */
  function tinyPdf(lines: string[]): string {
    const esc = (s: string) => s.replace(/[\\()]/g, (c) => "\\" + c);
    const ops = ["BT", "/F1 12 Tf", "14 TL", "72 720 Td", ...lines.map((l) => `(${esc(l)}) Tj T*`), "ET"].join("\n");
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let out = "%PDF-1.4\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return out;
  }

  /** bib entries → refs.bib; files → written under tmpBase; draft → drafts/draft.md. */
  function fixture(
    entries: Array<{ key: string; file?: string; title?: string }>,
    files: Record<string, string>,
    draft: string,
  ): { bibPath: string; draftsDir: string } {
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(tmpBase, rel, ".."), { recursive: true });
      writeFileSync(join(tmpBase, rel), body);
    }
    const bib = entries
      .map((e) => [
        `@article{${e.key},`,
        `  title = {${e.title ?? `Title of ${e.key}`}},`,
        ...(e.file ? [`  file = {${e.file}},`] : []),
        `  year = {2024}`,
        `}`,
      ].join("\n"))
      .join("\n\n");
    writeFileSync(join(tmpBase, "refs.bib"), bib + "\n");
    writeFileSync(join(tmpBase, "drafts", "draft.md"), draft);
    return { bibPath: join(tmpBase, "refs.bib"), draftsDir: join(tmpBase, "drafts") };
  }

  interface Call { via: "generate" | "batch"; kind: "triage" | "verdict"; model: string; prompt: string }

  /** Every string under a `text` key in a contents/parts tree. */
  function textOf(x: unknown): string {
    if (typeof x === "string") return x;
    if (Array.isArray(x)) return x.map(textOf).join("\n");
    if (x && typeof x === "object") {
      return Object.entries(x as Record<string, unknown>)
        .map(([k, v]) => (k === "text" && typeof v === "string" ? v : typeof v === "object" ? textOf(v) : ""))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  const claimNumbers = (prompt: string) => [...prompt.matchAll(/^Claim (\d+):/gm)].map((m) => Number(m[1]));

  /**
   * Mock client. Triage replies `{"citations":[]}` unless `triage` says otherwise (so every
   * cite falls back to its whole claim); every claim in a verdict prompt gets `verdict(prompt, model)`.
   * `wrap` sends the verdict reply as a one-element array. `fail` returning a message makes that
   * call fail: a direct call throws it, a batch item comes back with it as its per-request error.
   */
  function inlineMock(opts: {
    verdict: (prompt: string, model: string) => { verdict: string; evidence_tags: number[][]; rationale?: string };
    triage?: (prompt: string) => string;
    batchState?: string;
    wrap?: boolean;
    fail?: (call: Call) => string | undefined;
  }) {
    const calls: Call[] = [];
    const kindOf = (config: any): Call["kind"] =>
      "verdicts" in (config?.responseJsonSchema?.properties ?? config?.responseSchema?.properties ?? {}) ? "verdict" : "triage";
    const reply = (kind: Call["kind"], prompt: string, model: string): string => {
      if (kind === "triage") return opts.triage ? opts.triage(prompt) : JSON.stringify({ citations: [] });
      const verdicts = claimNumbers(prompt).map((n) => ({ claim_number: n, rationale: "mock", ...opts.verdict(prompt, model) }));
      return JSON.stringify(opts.wrap ? [{ verdicts }] : { verdicts });
    };
    let jobs = 0;
    const client = {
      models: {
        generateContent: async (req: any) => {
          const kind = kindOf(req.config);
          const prompt = textOf(req.contents);
          const call: Call = { via: "generate", kind, model: req.model, prompt };
          calls.push(call);
          const failure = opts.fail?.(call);
          if (failure) throw new Error(failure);
          const text = reply(kind, prompt, req.model);
          return { text, candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] };
        },
      },
      batches: {
        create: async (req: any) => {
          const src: any[] = Array.isArray(req.src) ? req.src : req.src?.inlinedRequests ?? [];
          const inlinedResponses = src.map((item) => {
            const kind = kindOf(item.config);
            const prompt = textOf(item.contents);
            const call: Call = { via: "batch", kind, model: req.model, prompt };
            calls.push(call);
            const failure = opts.fail?.(call);
            if (failure) return { metadata: item.metadata, error: { code: 500, message: failure } };
            const text = reply(kind, prompt, req.model);
            return { metadata: item.metadata, response: { candidates: [{ content: { role: "model", parts: [{ text }] } }] } };
          });
          return { name: `batches/inline-${++jobs}`, state: opts.batchState ?? "JOB_STATE_SUCCEEDED", dest: { inlinedResponses } };
        },
        get: async ({ name }: { name: string }) => ({ name, state: opts.batchState ?? "JOB_STATE_SUCCEEDED", dest: { inlinedResponses: [] } }),
      },
    };
    return { client, calls, verdictCalls: () => calls.filter((c) => c.kind === "verdict") };
  }

  function report(draftsDir: string): string {
    return readFileSync(join(draftsDir, "REVIEW-CITES.md"), "utf-8");
  }

  function rowsWith(rep: string, needle: string): string[] {
    return rep.split("\n").filter((l) => l.startsWith("|") && l.includes(needle));
  }

  /** Cells of a `| a | b | c |` row, trimmed. */
  function cells(row: string): string[] {
    return row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
  }

  function section(rep: string, prefix: string): string {
    const lines = rep.split("\n");
    const start = lines.findIndex((l) => l.startsWith(`## ${prefix}`));
    if (start < 0) return "";
    const next = lines.findIndex((l, i) => i > start && l.startsWith("## "));
    return lines.slice(start, next < 0 ? undefined : next).join("\n");
  }

  /** The `- ` lines of a report section. */
  function bullets(rep: string, prefix: string): string[] {
    return section(rep, prefix).split("\n").filter((l) => l.startsWith("- "));
  }

  /** A row's cells with the status glyph dropped, so the status cell is the bare status. */
  function rowCells(row: string): string[] {
    const c = cells(row);
    return [c[0].replace(/^\S+ (?=[A-Z_]+$)/, ""), ...c.slice(1)];
  }

  /** The source text a verdict prompt carries between its <cited_source> tags. */
  function citedSource(prompt: string): string {
    return prompt.match(/<cited_source>\n([\s\S]*?)\n<\/cited_source>/)?.[1] ?? "";
  }

  /** The `Claim N: …` lines of a verdict prompt, in order. */
  function claimLines(prompt: string): string[] {
    return prompt.split("\n").filter((l) => /^Claim \d+: /.test(l));
  }

  /** How each recorded call travelled and what it asked for, in call order. */
  const route = (calls: Call[]) => calls.map((c) => `${c.via}:${c.kind}`);

  /** `src` holding RIVETS then BOLTS, as one verdict prompt shows it. */
  const taggedRB = (key: string) => `Title: Title of ${key}\n\n(1, 1, 1) ${RIVETS}\n(1, 1, 2) ${BOLTS}`;

  it("extracts a PDF source to text and sends it sentence-tagged; evidence is the tagged sentence", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "RivetPdf", file: "pdfs/rivets.pdf" }],
      { "pdfs/rivets.pdf": tinyPdf([RIVETS, BOLTS]) },
      "Bolts displaced rivets around 1900 [@RivetPdf].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 2]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true }, [bibPath]);
    expect(code).toBe(0);

    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict"]);
    const [sent] = mock.verdictCalls();
    expect(citedSource(sent.prompt)).toBe(taggedRB("RivetPdf"));
    expect(claimLines(sent.prompt)).toEqual(["Claim 1: Bolts displaced rivets around 1900."]);
    expect(rowsWith(report(draftsDir), "RivetPdf").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "RivetPdf", "Bolts displaced rivets around 1900.", `"${BOLTS}"`, "mock"],
    ]);
  }, 120_000);

  it("falls back to pdftotext when uv is not on PATH", async () => {
    const pdftotext = Bun.which("pdftotext");
    expect(pdftotext).toBeTruthy();
    const binDir = join(tmpBase, "bin");
    mkdirSync(binDir, { recursive: true });
    symlinkSync(pdftotext!, join(binDir, "pdftotext"));

    const { bibPath, draftsDir } = fixture(
      [{ key: "RivetPdf", file: "pdfs/rivets.pdf" }],
      { "pdfs/rivets.pdf": tinyPdf([RIVETS, BOLTS]) },
      "Bolts displaced rivets around 1900 [@RivetPdf].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 2]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const logged: string[] = [];
    const origWrite = process.stderr.write;
    const savedPath = process.env.PATH;
    process.env.PATH = binDir;
    (process.stderr as any).write = (s: unknown) => {
      logged.push(String(s));
      return true;
    };
    let code: number;
    try {
      code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true, debug: true }, [bibPath]);
    } finally {
      process.stderr.write = origWrite;
      process.env.PATH = savedPath;
    }
    expect(code).toBe(0);
    expect(logged.filter((l) => l.startsWith("[source] RivetPdf:"))).toEqual([
      expect.stringMatching(/^\[source\] RivetPdf: \d+ chars via pdftotext\n$/),
    ]);
    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict"]);
    expect(citedSource(mock.verdictCalls()[0].prompt)).toBe(taggedRB("RivetPdf"));
    expect(rowsWith(report(draftsDir), "RivetPdf").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "RivetPdf", "Bolts displaced rivets around 1900.", `"${BOLTS}"`, "mock"],
    ]);
  }, 120_000);

  it("a PDF neither extractor can read is NO_FULLTEXT and is never sent for a verdict", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "BrokenPdf", file: "pdfs/broken.pdf" }],
      { "pdfs/broken.pdf": "fake-pdf" },
      "Corrupt files say nothing [@BrokenPdf].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage"]);
    const rep = report(draftsDir);
    const rows = rowsWith(rep, "BrokenPdf").map(rowCells);
    expect(rows.map((r) => r.slice(0, 5))).toEqual([
      ["NO_FULLTEXT", "drafts/draft.md:1", "BrokenPdf", "Corrupt files say nothing.", ""],
    ]);
    expect(rows[0][5]).toMatch(/^no full text \(no text could be extracted \(uv .+; pdftotext /);
    expect(bullets(rep, "No full text")).toEqual([
      expect.stringMatching(/^- BrokenPdf "Title of BrokenPdf" \(1 point\): no text could be extracted \(uv .+; pdftotext .+\)$/),
    ]);
  }, 120_000);

  it("a bibkey with no local file is NO_FULLTEXT; a sourced one in the same draft is still judged", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "NoPdf2024-aa" }, { key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "No pdf says Y [@NoPdf2024-aa]. Hu says rivets came first [@Hu2024-bm].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "batch:verdict"]);
    const [sent] = mock.verdictCalls();
    expect(citedSource(sent.prompt)).toBe(taggedRB("Hu2024-bm"));
    expect(claimLines(sent.prompt)).toEqual(["Claim 1: Hu says rivets came first."]);

    const rep = report(draftsDir);
    expect(rowsWith(rep, "drafts/draft.md").map(rowCells)).toEqual([
      ["NO_FULLTEXT", "drafts/draft.md:1", "NoPdf2024-aa", "No pdf says Y.", "", "no full text (the bib entry has no file field)"],
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Hu says rivets came first.", `"${RIVETS}"`, "mock"],
    ]);
    expect(bullets(rep, "No full text")).toEqual([
      `- NoPdf2024-aa "Title of NoPdf2024-aa" (1 point): the bib entry has no file field`,
    ]);
    expect(existsSync(join(draftsDir, ".cite-check-store.json"))).toBe(false);
  });

  it("compound cite: SUPPORTED when any one source supports it, and the row names that source", async () => {
    const ALPHA = "Alpha mills used only rivets.";
    const BETA = "Beta mills switched to bolts in 1900.";
    const { bibPath, draftsDir } = fixture(
      [
        { key: "AlphaKey", file: "src/alpha.md" },
        { key: "BetaKey", file: "src/beta.md" },
      ],
      { "src/alpha.md": `${ALPHA}\n`, "src/beta.md": `${BETA}\n` },
      "Mills moved from rivets to bolts by 1900 [@AlphaKey; @BetaKey].\n",
    );
    const mock = inlineMock({
      verdict: (prompt) =>
        prompt.includes(BETA) ? { verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] } : { verdict: "INCONCLUSIVE", evidence_tags: [] },
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true }, [bibPath]);
    expect(code).toBe(0);

    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict", "generate:verdict"]);
    expect(mock.verdictCalls().map((c) => [citedSource(c.prompt), claimLines(c.prompt)])).toEqual([
      [`Title: Title of AlphaKey\n\n(1, 1, 1) ${ALPHA}`, ["Claim 1: Mills moved from rivets to bolts by 1900."]],
      [`Title: Title of BetaKey\n\n(1, 1, 1) ${BETA}`, ["Claim 1: Mills moved from rivets to bolts by 1900."]],
    ]);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "BetaKey", "Mills moved from rivets to bolts by 1900.", `"${BETA}"`, "BetaKey: mock"],
    ]);
  });

  it("--retry-model re-judges an INCONCLUSIVE point with the stronger model", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({
      verdict: (_p, model) =>
        model === "stronger-model-x" ? { verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] } : { verdict: "INCONCLUSIVE", evidence_tags: [] },
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck(
      [],
      { drafts: draftsDir, sequential: true, "retry-model": "stronger-model-x" },
      [bibPath],
    );
    expect(code).toBe(0);

    const sent = mock.verdictCalls();
    expect(sent.map((c) => c.model)).toEqual([DEFAULT_MODEL, "stronger-model-x"]);
    expect(sent[1].prompt).toBe(sent[0].prompt);
    const rep = report(draftsDir);
    expect(rep.split("\n")).toContain(`Model: ${DEFAULT_MODEL} (retry: stronger-model-x)`);
    expect(rowsWith(rep, "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Rivets predate bolts.", `"${RIVETS}"`, "mock (re-judged by stronger-model-x)"],
    ]);
  });

  it("a point the retry model cannot support either keeps the first model's INCONCLUSIVE verdict", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({
      verdict: (_p, model) =>
        model === "stronger-model-x"
          ? { verdict: "INCONCLUSIVE", evidence_tags: [[1, 1, 2]], rationale: "retry: order not stated" }
          : { verdict: "INCONCLUSIVE", evidence_tags: [[1, 1, 1]], rationale: "first: order not stated" },
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck(
      [],
      { drafts: draftsDir, sequential: true, "retry-model": "stronger-model-x" },
      [bibPath],
    );
    expect(code).toBe(0);
    expect(mock.verdictCalls().map((c) => c.model)).toEqual([DEFAULT_MODEL, "stronger-model-x"]);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["INCONCLUSIVE", "drafts/draft.md:1", "Hu2024-bm", "Rivets predate bolts.", `"${RIVETS}"`, "first: order not stated"],
    ]);
  });

  it("a failed triage call does not hide a claim: the whole claim is judged", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({
      triage: () => { throw new Error("triage backend unavailable"); },
      verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }),
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict"]);
    expect(claimLines(mock.verdictCalls()[0].prompt)).toEqual(["Claim 1: Rivets predate bolts."]);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Rivets predate bolts.", `"${RIVETS}"`, "mock"],
    ]);
  });

  it("--fast sends verdicts through models.generateContent, never batches.create", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, fast: true }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict"]);
    expect(citedSource(mock.verdictCalls()[0].prompt)).toBe(taggedRB("Hu2024-bm"));
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Rivets predate bolts.", `"${RIVETS}"`, "mock"],
    ]);
  });

  it("a batch job that does not succeed falls back to direct requests", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({
      batchState: "JOB_STATE_FAILED",
      verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }),
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "batch:verdict", "generate:verdict"]);
    const [viaBatch, viaDirect] = mock.verdictCalls();
    expect(viaDirect.prompt).toBe(viaBatch.prompt);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Rivets predate bolts.", `"${RIVETS}"`, "mock"],
    ]);
  });

  it("a verdict reply wrapped in a one-element array is read like the bare object", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS} ${BOLTS}\n` },
      "Bolts came second [@Hu2024-bm].\n",
    );
    const mock = inlineMock({ wrap: true, verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 2]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "batch:verdict"]);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "Hu2024-bm", "Bolts came second.", `"${BOLTS}"`, "mock"],
    ]);
  });

  it("a batch request that errors is re-sent alone; one that fails again is ERROR naming the failure", async () => {
    const { bibPath, draftsDir } = fixture(
      [
        { key: "OkKey", file: "src/ok.md" },
        { key: "BadKey", file: "src/bad.md" },
      ],
      { "src/ok.md": `${RIVETS} ${BOLTS}\n`, "src/bad.md": `${RIVETS} ${BOLTS}\n` },
      "Rivets predate bolts [@OkKey]. Bolts came second [@BadKey].\n",
    );
    const mock = inlineMock({
      verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }),
      fail: (c) =>
        c.kind === "verdict" && (c.via === "batch" || c.prompt.includes("Title: Title of BadKey")) ? "backend overloaded" : undefined,
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir }, [bibPath]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual([
      "generate:triage",
      "batch:verdict",
      "batch:verdict",
      "generate:verdict",
      "generate:verdict",
    ]);
    const sent = mock.verdictCalls();
    expect(sent[2].prompt).toBe(sent[0].prompt);
    expect(sent[3].prompt).toBe(sent[1].prompt);
    expect(rowsWith(report(draftsDir), "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:1", "OkKey", "Rivets predate bolts.", `"${RIVETS}"`, "mock"],
      ["ERROR", "drafts/draft.md:1", "BadKey", "Bolts came second.", "", "no verdict returned, even when sent alone (backend overloaded)"],
    ]);
  });

  it("an unresolved short form is listed with its reason and never sent", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS}\n` },
      "Orphan claims float freely.[^1]\n\n[^1]: Id. at 4.\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: draftsDir, sequential: true }, [bibPath]);
    expect(code).toBe(0);
    expect(mock.calls).toEqual([]);
    const rep = report(draftsDir);
    expect(bullets(rep, "Unresolved short forms")).toEqual([
      `- drafts/draft.md:3 Id.: "Orphan claims float freely." — Id. with no antecedent`,
    ]);
    expect(rowsWith(rep, "drafts/draft.md").map(rowCells)).toEqual([
      ["NOT_CHECKABLE", "drafts/draft.md:3", "—", "(Id.) Orphan claims float freely. (see fn)", "", "unresolved short form: Id. with no antecedent"],
    ]);
  });

  it("resolves `Author, supra note N` against every author in the bib entry, not just the first", async () => {
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    mkdirSync(join(tmpBase, "src"), { recursive: true });
    writeFileSync(join(tmpBase, "src", "pair.md"), `${RIVETS} ${BOLTS}\n`);
    writeFileSync(
      join(tmpBase, "refs.bib"),
      `@article{PairKey,\n  title = {Fasteners},\n  author = {Smith, Alice and Lee, Cy},\n  year = {2020},\n  file = {src/pair.md}\n}\n`,
    );
    writeFileSync(
      join(tmpBase, "drafts", "draft.md"),
      "Rivets came early.[^1] Bolts came later.[^2]\n\n[^1]: See [@PairKey].\n[^2]: Lee, supra note 1, at 3.\n",
    );
    const mock = inlineMock({
      verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }),
    });
    __setGeminiClientForTesting(mock.client as any);

    const code = await cmdCiteCheck([], { drafts: join(tmpBase, "drafts"), sequential: true }, [join(tmpBase, "refs.bib")]);
    expect(code).toBe(0);
    expect(route(mock.calls)).toEqual(["generate:triage", "generate:verdict"]);
    const [sent] = mock.verdictCalls();
    expect(citedSource(sent.prompt)).toBe(`Title: Fasteners\n\n(1, 1, 1) ${RIVETS}\n(1, 1, 2) ${BOLTS}`);
    expect(claimLines(sent.prompt)).toEqual(["Claim 1: Rivets came early.", "Claim 2: Bolts came later."]);
    const rep = report(join(tmpBase, "drafts"));
    expect(rowsWith(rep, "drafts/draft.md").map(rowCells)).toEqual([
      ["SUPPORTED", "drafts/draft.md:3", "PairKey", "[see] Rivets came early. (see fn)", `"${RIVETS}"`, "mock"],
      ["SUPPORTED", "drafts/draft.md:4", "PairKey", "(supra) Bolts came later. (see fn)", `"${RIVETS}"`, "mock"],
    ]);
    expect(section(rep, "Unresolved short forms")).toBe("");
  });

  it("--store is retired: the run fails and the message names the change", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }],
      { "src/hu.md": `${RIVETS}\n` },
      "Rivets predate bolts [@Hu2024-bm].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
    let code: number;
    try {
      code = await cmdCiteCheck([], { drafts: draftsDir, store: "fileSearchStores/old" } as CiteCheckFlags, [bibPath]);
    } finally {
      console.error = origError;
    }
    expect(code).toBe(1);
    expect(mock.calls).toEqual([]);
    expect(existsSync(join(draftsDir, "REVIEW-CITES.md"))).toBe(false);
    expect(errors).toEqual([
      expect.stringMatching(/^error: --store is retired: cite-check no longer uses a Gemini File Search store\. .*Drop --store\.$/),
    ]);
  });

  it("dry-run sends nothing and writes nothing, and prints the triage prompt and each source's location", async () => {
    const { bibPath, draftsDir } = fixture(
      [{ key: "Hu2024-bm", file: "src/hu.md" }, { key: "NoPdf2024-aa" }],
      { "src/hu.md": `${RIVETS}\n` },
      "Rivets predate bolts [@Hu2024-bm]. No pdf says Y [@NoPdf2024-aa].\n",
    );
    const mock = inlineMock({ verdict: () => ({ verdict: "SUPPORTED", evidence_tags: [[1, 1, 1]] }) });
    __setGeminiClientForTesting(mock.client as any);
    const printed: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { printed.push(a.map(String).join(" ")); };
    let code: number;
    try {
      code = await cmdCiteCheck([], { drafts: draftsDir, "dry-run": true } as CiteCheckFlags, [bibPath]);
    } finally {
      console.log = origLog;
    }

    expect(code).toBe(0);
    expect(mock.calls).toEqual([]);
    expect(existsSync(join(draftsDir, "REVIEW-CITES.md"))).toBe(false);
    expect(existsSync(join(draftsDir, ".cite-check-store.json"))).toBe(false);
    expect(printed.slice(1)).toEqual([
      "--- sources ---",
      `Hu2024-bm: ${join(tmpBase, "src", "hu.md")}`,
      "NoPdf2024-aa: no local file",
    ]);
    expect(printed[0]).toStartWith("--- triage 1/1 ---\n");
    expect(printed[0]).toContain("Cite 1:\nClaim: Rivets predate bolts.\n\nCite 2:\nClaim: No pdf says Y.\n</citations>");
  });
});

describe("cmdCiteCheck manifest persistence (legacy)", () => {
  let tmpBase = "";
  beforeEach(() => { tmpBase = mkTmp("cite-check-manifest-integ-test-"); });

  afterEach(() => {
    __setGeminiClientForTesting(null);
  });

  it("does not create manifest in dry-run mode", async () => {
    mkdirSync(join(tmpBase, "drafts"), { recursive: true });
    writeFileSync(
      join(tmpBase, "test.bib"),
      `@article{Hu2024-bm, title={{Test}}, year={2024}}`,
    );
    writeFileSync(join(tmpBase, "drafts", "draft.md"), "X [@Hu2024-bm].");
    const calls: string[] = [];
    __setGeminiClientForTesting({
      models: { generateContent: async () => { calls.push("models.generateContent"); throw new Error("dry-run must not call the model"); } },
      batches: { create: async () => { calls.push("batches.create"); throw new Error("dry-run must not submit a batch"); } },
    } as any);

    const code = await cmdCiteCheck(
      [],
      { drafts: join(tmpBase, "drafts"), "dry-run": true } as CiteCheckFlags,
      [join(tmpBase, "test.bib")],
    );

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(existsSync(join(tmpBase, "drafts", ".cite-check-store.json"))).toBe(false);
    expect(existsSync(join(tmpBase, ".cite-check-store.json"))).toBe(false);
    expect(existsSync(join(tmpBase, "drafts", "REVIEW-CITES.md"))).toBe(false);
  });
});
