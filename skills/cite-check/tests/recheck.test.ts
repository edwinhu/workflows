/**
 * End-to-end test for cmdCiteCheck → sidecar JSON → cmdRecheck → updated sidecar,
 * markdown report, stderr summary, and audit-findings/1 export.
 *
 * Only Gemini (via __setGeminiClientForTesting), fetch runners, and PDF text extraction
 * are replaced. All data is synthetic.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import { cmdCiteCheck } from "../cite-check";
import { readRunRecord } from "../findings";
import type { FetchTarget } from "../fulltext-fetch";
import { __setGeminiClientForTesting } from "../gemini";
import { cmdRecheck } from "../recheck";
import { validateFindings } from "./fixtures/audit-findings-validate";

const mkTmp = useTmp();

const SMITH_SRC = "Widgets are blue in most factories. Widget output ZQA1 rose ten percent in 2019.\n";
const FETCHB_SRC = "Sprocket durability ZQB1 doubled after annealing in factory trials.\n";

const BIB = `@article{SmithA,
  title = {A Study of Widgets},
  author = {Smith, Alice},
  year = {2020},
  file = {sources/smith.md}
}

@article{FetchB,
  title = {Sprockets in Practice},
  author = {Jones, Bob},
  year = {2021},
  doi = {10.1234/sprockets.2021.002}
}

@article{LostC,
  title = {Gears and Pulleys},
  author = {Brown, Carol},
  year = {2019},
  doi = {10.1234/gears.2019.003}
}
`;

const DRAFT = [
  "Widget output ZQA1 rose ten percent in 2019 [@SmithA].",
  "",
  "Sprocket durability ZQB1 doubled after annealing [@FetchB].",
  "",
  "Gear torque ZQC1 peaked during winter runs [@LostC].",
  "",
].join("\n");

// ---------------------------------------------------------------------------
// Mock Gemini client (same pattern as pipeline-tagged.test.ts).
// ---------------------------------------------------------------------------

type Kind = "triage" | "verdict" | "other";
interface Req {
  kind: Kind;
  text: string;
  claims: string[];
}

function textOf(x: unknown): string {
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return x.map(textOf).join("\n");
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof o.text === "string") parts.push(o.text);
    for (const [k, v] of Object.entries(o)) {
      if (k === "text") continue;
      if (k === "parts" || k === "contents" || Array.isArray(v) || (v && typeof v === "object")) {
        parts.push(textOf(v));
      }
    }
    return parts.filter(Boolean).join("\n");
  }
  return "";
}

function kindOf(config: any): Kind {
  const schema = config?.responseJsonSchema ?? config?.responseSchema;
  const props = schema?.properties ?? {};
  if ("citations" in props) return "triage";
  if ("verdicts" in props) return "verdict";
  return "other";
}

function claimsBlock(text: string): string {
  for (let open = text.indexOf("<claims>"); open >= 0; open = text.indexOf("<claims>", open + 1)) {
    const close = text.indexOf("</claims>", open);
    const block = close > open ? text.slice(open, close) : text.slice(open);
    if (/Claim \d+:/.test(block)) return block;
  }
  return text;
}

function claimsIn(text: string): Map<number, string> {
  const block = claimsBlock(text);
  const marks = [...block.matchAll(/Claim (\d+):/g)];
  const out = new Map<number, string>();
  marks.forEach((m, i) => {
    const seg = block.slice(m.index!, i + 1 < marks.length ? marks[i + 1].index : undefined);
    out.set(Number(m[1]), seg.trim());
  });
  return out;
}

function citesIn(text: string): Map<number, string> {
  const marks = [...text.matchAll(/Cite (\d+):/g)];
  const out = new Map<number, string>();
  marks.forEach((m, i) => {
    const seg = text.slice(m.index!, i + 1 < marks.length ? marks[i + 1].index : undefined);
    out.set(Number(m[1]), seg.match(/ZQ[A-Z0-9]+/)?.[0] ?? "");
  });
  return out;
}

function buildMock() {
  const requests: Req[] = [];
  const client = {
    models: {
      generateContent: async (params: any) => {
        const config = params?.config ?? {};
        const kind = kindOf(config);
        const text = [textOf(params?.contents), textOf(config?.systemInstruction)].filter(Boolean).join("\n");
        const parsedClaims = kind === "verdict" ? [...claimsIn(text).values()] : [];
        requests.push({ kind, text, claims: parsedClaims });

        let json = "{}";
        if (kind === "triage") {
          const citations = [...citesIn(text)].map(([n, tok]) => ({
            cite_number: n,
            points: [
              {
                text: `Point ${tok || "unknown"}`,
                directly_verifiable: true,
                unambiguously_attributed: true,
              },
            ],
          }));
          json = JSON.stringify({ citations });
        } else if (kind === "verdict") {
          const verdicts = [...claimsIn(text).keys()].map((n) => ({
            claim_number: n,
            verdict: "SUPPORTED",
            evidence_tags: [[1, 1, 1]],
            rationale: "Supported by the cited sentence.",
          }));
          json = JSON.stringify({ verdicts });
        }
        return {
          text: json,
          candidates: [{ content: { role: "model", parts: [{ text: json }] }, finishReason: "STOP" }],
        };
      },
    },
  };
  return { client, requests };
}

function noFullTextSummaryCount(md: string): number {
  const m = md.match(/No full text:\s*(\d+)/);
  return m ? Number(m[1]) : -1;
}

describe("cite-check recheck end-to-end", () => {
  afterEach(() => {
    __setGeminiClientForTesting(null);
  });

  it("fetches missing sources, re-judges only newly fetched points, leaves decided points untouched, and emits findings", async () => {
    const base = mkTmp("cite-check-recheck-e2e-");
    const draftsDir = join(base, "drafts");
    const sourcesDir = join(base, "sources");
    const fetchDir = join(base, "fetched");
    const outMd = join(draftsDir, "REVIEW-CITES.md");
    const outJson = join(draftsDir, "REVIEW-CITES.json");
    const findingsPath = join(base, "findings.json");
    const bibPath = join(base, "refs.bib");

    mkdirSync(draftsDir, { recursive: true });
    mkdirSync(sourcesDir, { recursive: true });
    writeFileSync(join(sourcesDir, "smith.md"), SMITH_SRC);
    writeFileSync(bibPath, BIB);
    writeFileSync(join(draftsDir, "draft.md"), DRAFT);

    const mock = buildMock();
    __setGeminiClientForTesting(mock.client as any);

    // 1. Initial cite-check run.
    const initCode = await cmdCiteCheck([], { drafts: draftsDir, out: outMd, sequential: true }, [bibPath]);
    expect(initCode).toBe(0);
    expect(existsSync(outJson)).toBe(true);

    const before = readRunRecord(outJson);
    const beforeSnapshot = structuredClone(before);
    const beforeMd = readFileSync(outMd, "utf-8");
    const beforeNoFtCount = noFullTextSummaryCount(beforeMd);

    const beforeFetchB = before.points.filter((p) => p.bibkeys.includes("FetchB"));
    const beforeLostC = before.points.filter((p) => p.bibkeys.includes("LostC"));
    expect(beforeFetchB.length).toBeGreaterThan(0);
    expect(beforeLostC.length).toBeGreaterThan(0);
    for (const p of beforeFetchB) expect(p.status).toBe("NO_FULLTEXT");
    for (const p of beforeLostC) expect(p.status).toBe("NO_FULLTEXT");
    expect(before.sources.FetchB?.fulltext).toBe("missing");
    expect(before.sources.LostC?.fulltext).toBe("missing");

    // 2. Clear request log, then run cmdRecheck with injected runners & extractText.
    mock.requests.length = 0;
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return origStderrWrite(chunk, ...rest);
    };

    let recheckCode: number;
    try {
      recheckCode = await cmdRecheck(
        {
          drafts: draftsDir,
          out: outMd,
          findings: findingsPath,
          sequential: true,
          "fetch-dir": fetchDir,
        },
        [bibPath],
        {
          runners: {
            paperpile: async () => ({ ok: false, detail: "not in paperpile" }),
            oa: async (t, dest) => {
              if (t.bibkey === "FetchB") {
                writeFileSync(dest, "%PDF-1.4 synthetic\n");
                return { ok: true, detail: "oa ok" };
              }
              return { ok: false, detail: "no oa" };
            },
            proxy: async () => ({ ok: false, detail: "proxy blocked" }),
            pageCount: async () => 1,
          },
          extractText: async (p) => (p.includes("FetchB") ? FETCHB_SRC : null),
        },
      );
    } finally {
      (process.stderr as any).write = origStderrWrite;
    }

    expect(recheckCode).toBe(0);

    // 3. Verify updated sidecar record.
    const after = readRunRecord(outJson);
    const afterFetchB = after.points.filter((p) => p.bibkeys.includes("FetchB"));
    const afterLostC = after.points.filter((p) => p.bibkeys.includes("LostC"));

    expect(afterFetchB.length).toBe(beforeFetchB.length);
    for (const p of afterFetchB) {
      expect(p.status).toBe("SUPPORTED");
      expect(p.evidence.length).toBeGreaterThan(0);
    }
    for (const p of afterLostC) {
      expect(p.status).toBe("NO_FULLTEXT");
    }

    // Every point not citing FetchB is deep-equal to the pre-recheck snapshot.
    const beforeOther = beforeSnapshot.points.filter((p) => !p.bibkeys.includes("FetchB"));
    const afterOther = after.points.filter((p) => !p.bibkeys.includes("FetchB"));
    expect(afterOther).toEqual(beforeOther);

    // Verdict requests after recheck mention only FetchB's ZQ token.
    const verdictReqs = mock.requests.filter((r) => r.kind === "verdict");
    expect(verdictReqs.length).toBeGreaterThan(0);
    const allClaimText = verdictReqs.flatMap((r) => r.claims).join("\n");
    expect(allClaimText).toContain("ZQB1");
    expect(allClaimText).not.toContain("ZQA1");
    expect(allClaimText).not.toContain("ZQC1");

    // Source statuses updated.
    expect(after.sources.FetchB?.fulltext).toBe("fetched");
    expect(after.sources.FetchB?.route).toBe("oa");
    expect(after.sources.LostC?.fulltext).toBe("missing");
    expect((after.sources.LostC?.reason ?? "").trim().length).toBeGreaterThan(0);

    // Markdown report summary count decreased.
    const afterMd = readFileSync(outMd, "utf-8");
    const afterNoFtCount = noFullTextSummaryCount(afterMd);
    expect(beforeNoFtCount).toBeGreaterThan(0);
    expect(afterNoFtCount).toBeLessThan(beforeNoFtCount);

    // Stderr shows before: and after: counts.
    const stderrText = stderrChunks.join("");
    expect(stderrText).toContain("before:");
    expect(stderrText).toContain("after:");

    // audit-findings/1 output is valid and carries fulltext markers.
    expect(existsSync(findingsPath)).toBe(true);
    const findingsDoc = JSON.parse(readFileSync(findingsPath, "utf-8"));
    expect(validateFindings(findingsDoc)).toEqual([]);
    const docsById = new Map<string, any>(findingsDoc.documents.map((d: any) => [d.id, d]));
    expect(docsById.get("src:FetchB")?.fulltext?.status).toBe("fetched");
    expect(docsById.get("src:LostC")?.fulltext?.status).toBe("missing");
  }, 30_000);

  it("passes the absolute path of the defining --bib file on each FetchTarget", async () => {
    const base = mkTmp("cite-check-recheck-bib-");
    const draftsDir = join(base, "drafts");
    const sourcesDir = join(base, "sources");
    const fetchDir = join(base, "fetched");
    const outMd = join(draftsDir, "REVIEW-CITES.md");
    const bib1Path = join(base, "first.bib");
    const bib2Path = join(base, "second.bib");

    mkdirSync(draftsDir, { recursive: true });
    mkdirSync(sourcesDir, { recursive: true });
    writeFileSync(join(sourcesDir, "smith.md"), SMITH_SRC);
    writeFileSync(
      bib1Path,
      `@article{SmithA,
  title = {A Study of Widgets},
  author = {Smith, Alice},
  year = {2020},
  file = {sources/smith.md}
}
`,
    );
    writeFileSync(
      bib2Path,
      `@article{SecondOnlyB,
  title = {Sprockets in Practice},
  author = {Jones, Bob},
  year = {2021},
  doi = {10.1234/sprockets.2021.002}
}
`,
    );
    writeFileSync(
      join(draftsDir, "draft.md"),
      [
        "Widget output ZQA1 rose ten percent in 2019 [@SmithA].",
        "",
        "Sprocket durability ZQB1 doubled after annealing [@SecondOnlyB].",
        "",
      ].join("\n"),
    );

    const mock = buildMock();
    __setGeminiClientForTesting(mock.client as any);

    const initCode = await cmdCiteCheck([], { drafts: draftsDir, out: outMd, sequential: true }, [bib1Path, bib2Path]);
    expect(initCode).toBe(0);

    const received: FetchTarget[] = [];
    const recheckCode = await cmdRecheck(
      {
        drafts: draftsDir,
        out: outMd,
        sequential: true,
        "fetch-dir": fetchDir,
      },
      [bib1Path, bib2Path],
      {
        runners: {
          paperpile: async (t, dest) => {
            received.push(t);
            writeFileSync(dest, "%PDF-1.4 synthetic\n");
            return { ok: true, detail: "stub paperpile ok" };
          },
          oa: async () => ({ ok: false, detail: "unused" }),
          proxy: async () => ({ ok: false, detail: "unused" }),
          pageCount: async () => 1,
        },
        extractText: async () => FETCHB_SRC,
      },
    );

    expect(recheckCode).toBe(0);
    const target = received.find((t) => t.bibkey === "SecondOnlyB");
    expect(target).toBeDefined();
    expect(target?.bib).toBe(resolve(bib2Path));
  }, 30_000);
});
