/**
 * T6 — the cite-check pipeline end to end through cmdCiteCheck: short-form
 * extraction → triage gate → inline sentence-tagged sources → verdicts in chunks of
 * at most 8 → verbatim evidence pulled by tag → REVIEW-CITES.md.
 *
 * Only the Gemini client (via __setGeminiClientForTesting) and fetch (via
 * existence.ts's __setFetchForTesting) are replaced. The mock answers triage and
 * verdict calls by the response schema it is handed, parses "Cite N:" / "Claim N:"
 * out of the prompt, and records every request so the test can assert on what was
 * actually sent. All data is synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import { cmdCiteCheck } from "../cite-check";
import { __setGeminiClientForTesting } from "../gemini";

const existence: any = await import("../../source-verify/scripts/existence").catch((e) => ({
  __loadError: String(e),
}));

const mkTmp = useTmp();

// ---------------------------------------------------------------------------
// Fixture: two local .md sources, one bibkey with no file, a draft whose claims
// carry unique ZQ tokens so every request and report row can be traced.
// ---------------------------------------------------------------------------

const SMITH_SRC = [
  "Widgets are blue in most factories. Widget output rose by ten percent in 2019.",
  "",
  "Gadgets are made from recycled widgets.",
  "",
].join("\n");
const SMITH_S112 = "Widget output rose by ten percent in 2019.";
const SMITH_S111_LINE = "(1, 1, 1) Widgets are blue in most factories.";

const JONES_SRC = ["Sprocket sizes fell sharply after 2015. Jones surveyed forty firms.", ""].join("\n");
const JONES_S111 = "Sprocket sizes fell sharply after 2015.";
const JONES_S111_LINE = "(1, 1, 1) Sprocket sizes fell sharply after 2015.";

const DOI = "10.1234/widgets.2020.001";

const BIB = `@article{SmithA,
  title = {A Study of Widgets},
  author = {Smith, Alice and Lee, Cy},
  journal = {Journal of Widget Research},
  year = {2020},
  volume = {13},
  pages = {101--120},
  doi = {${DOI}},
  file = {sources/smith.md}
}

@article{JonesB,
  title = {Sprockets in Decline},
  author = {Jones, Bob},
  journal = {Sprocket Review},
  year = {2018},
  file = {sources/jones.md}
}

@article{GhostC,
  title = {Ghosts of the Widget Trade},
  author = {Brown, Carol},
  year = {2017}
}
`;

const SMITH_TOKENS = ["ZQ01", "ZQ02", "ZQ03", "ZQ04", "ZQ05", "ZQ06", "ZQ07", "ZQ08", "ZQ09", "ZQ10", "ZQ11"];

const DRAFT = [
  ...SMITH_TOKENS.slice(0, 10).flatMap((t) => [`Widget fact ${t} holds in factories [@SmithA].`, ""]),
  "Widgets ZQNV are beautiful [@SmithA].",
  "",
  "Ghosts ZQG1 are rare [@GhostC].",
  "",
  "Gizmos ZQ11 are green.[^1] Sprockets ZQJ1 are small.[^2] Sprocket sizes ZQID fell.[^3]",
  "",
  "[^1]: See [@SmithA].",
  "[^2]: See [@JonesB].",
  "[^3]: Id. at 2.",
  "",
].join("\n");

function setup(): { bibPath: string; draftsDir: string } {
  const base = mkTmp("cite-check-pipeline-tagged-");
  mkdirSync(join(base, "drafts"), { recursive: true });
  mkdirSync(join(base, "sources"), { recursive: true });
  writeFileSync(join(base, "sources", "smith.md"), SMITH_SRC);
  writeFileSync(join(base, "sources", "jones.md"), JONES_SRC);
  writeFileSync(join(base, "refs.bib"), BIB);
  writeFileSync(join(base, "drafts", "draft.md"), DRAFT);
  return { bibPath: join(base, "refs.bib"), draftsDir: join(base, "drafts") };
}

// ---------------------------------------------------------------------------
// Mock Gemini client.
// ---------------------------------------------------------------------------

type Kind = "triage" | "verdict" | "other";
interface Req {
  via: "generate" | "batch";
  kind: Kind;
  key?: string;
  text: string;
  config: any;
}

/** Every string under a `text` key (or a bare string) in a contents/parts tree. */
function textOf(x: unknown): string {
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return x.map(textOf).join("\n");
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof o.text === "string") parts.push(o.text);
    for (const [k, v] of Object.entries(o)) {
      if (k === "text") continue;
      if (k === "parts" || k === "contents" || Array.isArray(v) || (v && typeof v === "object")) parts.push(textOf(v));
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

/** The `<claims>` block of a verdict prompt. */
function claimsBlock(text: string): string {
  // The wrapper that actually holds numbered claims; instruction prose may also name the tag.
  for (let open = text.indexOf("<claims>"); open >= 0; open = text.indexOf("<claims>", open + 1)) {
    const close = text.indexOf("</claims>", open);
    const block = close > open ? text.slice(open, close) : text.slice(open);
    if (/Claim \d+:/.test(block)) return block;
  }
  return text;
}

/** Claim number → ZQ token, parsed from a verdict prompt. */
function claimsIn(text: string): Map<number, string> {
  const block = claimsBlock(text);
  const marks = [...block.matchAll(/Claim (\d+):/g)];
  const out = new Map<number, string>();
  marks.forEach((m, i) => {
    const seg = block.slice(m.index!, i + 1 < marks.length ? marks[i + 1].index : undefined);
    const tok = seg.match(/ZQ[A-Z0-9]+/)?.[0] ?? "";
    out.set(Number(m[1]), tok);
  });
  return out;
}

/** Cite number → ZQ token, parsed from a triage prompt. */
function citesIn(text: string): Map<number, string> {
  const marks = [...text.matchAll(/Cite (\d+):/g)];
  const out = new Map<number, string>();
  marks.forEach((m, i) => {
    const seg = text.slice(m.index!, i + 1 < marks.length ? marks[i + 1].index : undefined);
    out.set(Number(m[1]), seg.match(/ZQ[A-Z0-9]+/)?.[0] ?? "");
  });
  return out;
}

function sourceOf(text: string): "smith" | "jones" | "unknown" {
  if (text.includes(JONES_S111)) return "jones";
  if (text.includes(SMITH_S112)) return "smith";
  return "unknown";
}

interface MockOpts {
  /** Omit this token's verdict whenever it arrives in a multi-claim request. */
  dropInMulti?: string;
  /** Omit this token's verdict in every request. */
  dropAlways?: string;
}

function answer(kind: Kind, text: string, opts: MockOpts): string {
  if (kind === "triage") {
    const citations = [...citesIn(text)].map(([n, tok]) => ({
      cite_number: n,
      points: [
        {
          text: `Point ${tok || "unknown"}`,
          directly_verifiable: tok !== "ZQNV",
          unambiguously_attributed: true,
        },
      ],
    }));
    return JSON.stringify({ citations });
  }
  if (kind === "verdict") {
    const src = sourceOf(text);
    const claims = claimsIn(text);
    const verdicts: unknown[] = [];
    for (const [n, tok] of claims) {
      if (opts.dropAlways && tok === opts.dropAlways) continue;
      if (opts.dropInMulti && tok === opts.dropInMulti && claims.size > 1) continue;
      verdicts.push({
        claim_number: n,
        verdict: "SUPPORTED",
        evidence_tags: tok === "ZQ10" ? [[9, 9, 9]] : src === "jones" ? [[1, 1, 1]] : [[1, 1, 2]],
        rationale: "Consistent with the cited text.",
      });
    }
    return JSON.stringify({ verdicts });
  }
  return "{}";
}

function responseFor(json: string) {
  return {
    text: json,
    candidates: [{ content: { role: "model", parts: [{ text: json }] }, finishReason: "STOP" }],
  };
}

/** A callable proxy that logs any call made through it (fileSearchStores must never be touched). */
function recorder(path: string, log: string[]): any {
  return new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return recorder(`${path}.${String(prop)}`, log);
    },
    apply() {
      log.push(path);
      return Promise.resolve({ name: "fileSearchStores/mock-store", done: true });
    },
  });
}

function buildMock(opts: MockOpts = {}) {
  const requests: Req[] = [];
  const fileSearchCalls: string[] = [];
  const batchJobs = new Map<string, any>();
  let jobSeq = 0;
  const client = {
    models: {
      generateContent: async (params: any) => {
        const config = params?.config ?? {};
        const kind = kindOf(config);
        const text = [textOf(params?.contents), textOf(config?.systemInstruction)].filter(Boolean).join("\n");
        requests.push({ via: "generate", kind, text, config });
        return responseFor(answer(kind, text, opts));
      },
    },
    batches: {
      create: async (params: any) => {
        const src: any[] = Array.isArray(params?.src) ? params.src : params?.src?.inlinedRequests ?? [];
        const inlinedResponses = src.map((item: any) => {
          const config = item?.config ?? {};
          const kind = kindOf(config);
          const text = [textOf(item?.contents), textOf(config?.systemInstruction)].filter(Boolean).join("\n");
          requests.push({ via: "batch", kind, key: item?.metadata?.key, text, config });
          return { metadata: item?.metadata, response: responseFor(answer(kind, text, opts)) };
        });
        const job = {
          name: `batches/mock-${++jobSeq}`,
          state: "JOB_STATE_SUCCEEDED",
          dest: { inlinedResponses },
        };
        batchJobs.set(job.name, job);
        return job;
      },
      get: async ({ name }: { name: string }) => batchJobs.get(name),
    },
    fileSearchStores: recorder("fileSearchStores", fileSearchCalls),
    operations: { get: async () => ({ done: true }) },
    files: {
      upload: async (u: any) => ({
        name: `files/${u?.config?.displayName ?? "x"}`,
        uri: "https://example.invalid/files/x",
        mimeType: "text/markdown",
        state: "ACTIVE",
      }),
      get: async () => ({ state: "ACTIVE" }),
    },
  };
  return { client, requests, fileSearchCalls };
}

// ---------------------------------------------------------------------------
// Report helpers.
// ---------------------------------------------------------------------------

function readReport(draftsDir: string): string {
  const p = join(draftsDir, "REVIEW-CITES.md");
  expect(existsSync(p)).toBe(true);
  return existsSync(p) ? readFileSync(p, "utf-8") : "";
}

/** Text of the `## <prefix>…` section up to the next `## ` heading ("" if absent). */
function section(report: string, prefix: string): string {
  const lines = report.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${prefix}`));
  if (start < 0) return "";
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join("\n");
}

function tableRows(report: string, token: string): string[] {
  const re = new RegExp(`\\b${token}\\b`);
  return report.split("\n").filter((l) => l.startsWith("|") && re.test(l));
}

const verdictReqs = (rs: Req[]) => rs.filter((r) => r.kind === "verdict");
const tokensOf = (r: Req) => new Set(claimsIn(r.text).values());

async function run(flags: Record<string, unknown>, bibPath: string): Promise<unknown> {
  return cmdCiteCheck([], flags as any, [bibPath]).catch((e) => `threw: ${e instanceof Error ? e.message : String(e)}`);
}

/** The assertions every transport must satisfy (the plan's Stage 0 bullets). */
function assertCore(
  mock: ReturnType<typeof buildMock>,
  report: string,
  draftsDir: string,
): void {
  const { requests, fileSearchCalls } = mock;

  // No File Search: no store calls, no fileSearch tool, no store state file.
  expect(fileSearchCalls).toEqual([]);
  for (const r of requests) expect(JSON.stringify(r.config ?? {})).not.toContain("fileSearch");
  expect(existsSync(join(draftsDir, ".cite-check-store.json"))).toBe(false);

  // Triage ran, and saw the non-verifiable cite.
  const triage = requests.filter((r) => r.kind === "triage");
  expect(triage.length).toBeGreaterThan(0);
  expect(triage.some((r) => r.text.includes("ZQNV"))).toBe(true);

  // Verdict requests: at most 8 claims each, batching observable, tagged source inline.
  const verdicts = verdictReqs(requests);
  expect(verdicts.length).toBeGreaterThan(0);
  const sizes = verdicts.map((r) => claimsIn(r.text).size);
  for (const n of sizes) expect(n).toBeLessThanOrEqual(8);
  expect(Math.max(...sizes)).toBe(8);
  for (const r of verdicts) {
    const src = sourceOf(r.text);
    expect(src).not.toBe("unknown");
    expect(r.text).toContain(src === "jones" ? JONES_S111_LINE : SMITH_S111_LINE);
  }
  const smithTokens = new Set<string>();
  for (const r of verdicts.filter((r) => sourceOf(r.text) === "smith")) for (const t of tokensOf(r)) smithTokens.add(t);
  for (const t of SMITH_TOKENS) expect(smithTokens.has(t)).toBe(true);

  // SUPPORTED row carries the exact sentence its tag names.
  const r01 = tableRows(report, "ZQ01");
  expect(r01.length).toBe(1);
  expect(r01[0]).toContain("SUPPORTED");
  expect(r01[0]).not.toContain("INCONCLUSIVE");
  expect(r01[0]).toContain(SMITH_S112);
  expect(r01[0]).toContain("SmithA");

  // A SUPPORTED verdict whose tags resolve to nothing is downgraded.
  const r10 = tableRows(report, "ZQ10");
  expect(r10.length).toBe(1);
  expect(r10[0]).toContain("INCONCLUSIVE");
  expect(r10[0]).toContain("no valid evidence tags");

  // The Id. after JonesB's footnote is judged against JonesB's source, never SmithA's.
  const idReqs = verdicts.filter((r) => tokensOf(r).has("ZQID"));
  expect(idReqs.length).toBeGreaterThan(0);
  for (const r of idReqs) expect(sourceOf(r.text)).toBe("jones");
  const rid = tableRows(report, "ZQID");
  expect(rid.length).toBe(1);
  expect(rid[0]).toContain("JonesB");
  expect(rid[0]).toContain("SUPPORTED");
  expect(rid[0]).toContain(JONES_S111);

  // The non-verifiable point is listed under Not checkable and never sent for a verdict.
  for (const r of verdicts) expect(r.text).not.toContain("ZQNV");
  expect(section(report, "Not checkable")).toContain("ZQNV");
  for (const row of tableRows(report, "ZQNV")) expect(row).not.toMatch(/\bSUPPORTED\b/);

  // The bibkey with no local file is listed under No full text and never sent.
  for (const r of verdicts) expect(r.text).not.toContain("ZQG1");
  const noFull = section(report, "No full text");
  expect(noFull).toContain("GhostC");
  expect(noFull).toContain("fetch-paper");
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

describe("cite-check pipeline: tagged sources, gate, batches of 8", () => {
  let fx: { bibPath: string; draftsDir: string };
  beforeEach(() => {
    fx = setup();
  });
  afterEach(() => {
    __setGeminiClientForTesting(null);
    if (typeof existence.__setFetchForTesting === "function") existence.__setFetchForTesting(null);
  });

  it("default (Batch API): verdict chunks go through batches.create keyed <bibkey>#<chunk>", async () => {
    const mock = buildMock();
    __setGeminiClientForTesting(mock.client as any);
    const code = await run({ drafts: fx.draftsDir }, fx.bibPath);
    expect(code).toBe(0);
    const report = readReport(fx.draftsDir);

    assertCore(mock, report, fx.draftsDir);

    // Triage goes through generateContent; the verdict chunks through the batch.
    expect(mock.requests.some((r) => r.kind === "triage" && r.via === "generate")).toBe(true);
    const batchVerdicts = mock.requests.filter((r) => r.kind === "verdict" && r.via === "batch");
    expect(batchVerdicts.length).toBeGreaterThanOrEqual(3);
    for (const r of batchVerdicts) expect(r.key ?? "").toMatch(/^(SmithA|JonesB)#\d+$/);
    const smithKeys = new Set(batchVerdicts.filter((r) => r.key?.startsWith("SmithA#")).map((r) => r.key));
    expect(smithKeys.size).toBeGreaterThanOrEqual(2);
    const batchedTokens = new Set<string>();
    for (const r of batchVerdicts) for (const t of tokensOf(r)) batchedTokens.add(t);
    for (const t of [...SMITH_TOKENS, "ZQJ1", "ZQID"]) expect(batchedTokens.has(t)).toBe(true);
  }, 30_000);

  it("--sequential: every request goes through models.generateContent, none through batches", async () => {
    const mock = buildMock();
    __setGeminiClientForTesting(mock.client as any);
    const code = await run({ drafts: fx.draftsDir, sequential: true }, fx.bibPath);
    expect(code).toBe(0);
    const report = readReport(fx.draftsDir);

    assertCore(mock, report, fx.draftsDir);
    expect(mock.requests.filter((r) => r.via === "batch")).toEqual([]);
    expect(verdictReqs(mock.requests).every((r) => r.via === "generate")).toBe(true);
  }, 30_000);

  it("re-sends a missing claim number as a single-claim request; still missing becomes ERROR", async () => {
    const mock = buildMock({ dropInMulti: "ZQ03", dropAlways: "ZQ04" });
    __setGeminiClientForTesting(mock.client as any);
    const code = await run({ drafts: fx.draftsDir, sequential: true }, fx.bibPath);
    expect(code).toBe(0);
    const report = readReport(fx.draftsDir);

    const verdicts = verdictReqs(mock.requests);
    const single03 = verdicts.filter((r) => claimsIn(r.text).size === 1 && tokensOf(r).has("ZQ03"));
    expect(single03.length).toBeGreaterThan(0);
    const r03 = tableRows(report, "ZQ03");
    expect(r03.length).toBe(1);
    expect(r03[0]).toContain("SUPPORTED");
    expect(r03[0]).toContain(SMITH_S112);

    const single04 = verdicts.filter((r) => claimsIn(r.text).size === 1 && tokensOf(r).has("ZQ04"));
    expect(single04.length).toBeGreaterThan(0);
    const r04 = tableRows(report, "ZQ04");
    expect(r04.length).toBe(1);
    expect(r04[0]).toContain("ERROR");
    expect(r04[0]).not.toMatch(/\bSUPPORTED\b/);
  }, 30_000);

  it("--existence with injected fetch reports MINOR_INCONSISTENCY for a wrong volume", async () => {
    expect(typeof existence.__setFetchForTesting).toBe("function");
    const urls: string[] = [];
    const crossrefWork = {
      DOI,
      type: "journal-article",
      title: ["A Study of Widgets"],
      author: [
        { given: "Alice", family: "Smith", sequence: "first" },
        { given: "Cy", family: "Lee", sequence: "additional" },
      ],
      "container-title": ["Journal of Widget Research"],
      volume: "12",
      page: "101-120",
      issued: { "date-parts": [[2020, 3, 1]] },
    };
    const fakeFetch = async (input: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      const u = new URL(url);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (u.hostname === "api.crossref.org" && decodeURIComponent(u.pathname) === `/works/${DOI}`) {
        return json(200, { status: "ok", message: crossrefWork });
      }
      if (u.hostname === "api.crossref.org") return json(200, { status: "ok", message: { items: [] } });
      if (u.hostname === "api.openalex.org") return json(200, { meta: { count: 0 }, results: [] });
      return json(404, {});
    };
    if (typeof existence.__setFetchForTesting === "function") existence.__setFetchForTesting(fakeFetch);

    const mock = buildMock();
    __setGeminiClientForTesting(mock.client as any);
    const code = await run({ drafts: fx.draftsDir, sequential: true, existence: true }, fx.bibPath);
    expect(code).toBe(0);
    const report = readReport(fx.draftsDir);

    expect(urls.length).toBeGreaterThan(0);
    const ex = section(report, "Reference existence");
    expect(ex).not.toBe("");
    const smithLine = ex.split("\n").find((l) => /\bSmithA\b/.test(l)) ?? "";
    expect(smithLine).toContain("MINOR_INCONSISTENCY");
  }, 30_000);
});
