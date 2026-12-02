#!/usr/bin/env bun
/**
 * cite-check -- check that each cited source supports what a markdown draft
 * attributes to it, and write REVIEW-CITES.md.
 *
 * Pipeline:
 *   1. Extract pandoc cites and their short forms (Id., supra) from the drafts.
 *   2. Triage (claim-gate.ts): split each cite into attributed points. Only points
 *      both directly verifiable and unambiguously attributed are judged; the rest
 *      are NOT_CHECKABLE. A failed triage judges the whole claim.
 *   3. Load each cited source's full text (source-text.ts) and tag every sentence
 *      `(section, paragraph, sentence)` (sentence-tags.ts). No local text: NO_FULLTEXT.
 *   4. Judge points against the inline tagged text, up to 8 per request
 *      (verdict-batch.ts), over the Batch API by default. A claim the reply leaves
 *      out is re-sent alone; one still unanswered is ERROR.
 *   5. Evidence is the source text the returned tags name, so every reported
 *      passage is verbatim; a SUPPORTED that names no real sentence is INCONCLUSIVE.
 *
 * Usage:
 *   bun cite-check.ts --bib <path> [--bib <path2>] [--drafts <dir>] [--out <path>]
 *                     [--limit N] [--dry-run] [--sequential | --fast] [--audit]
 *                     [--retry-model <model>] [--existence] [--debug]
 *   bun cite-check.ts ask @Bibkey "question" --bib <path>
 *
 * Multiple --bib flags are supported. Entries from earlier files take
 * priority when bibkeys collide (e.g., Paperpile first, project-local second).
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, dirname, join, resolve } from "node:path";
import { resolveModel } from "../../scripts/lib/gemini-models.ts";
import {
  uploadCitedFiles,
  parseBibFile,
  queryCitation,
  resolveFileAcrossDirs,
  loadManifest,
  saveManifest,
  restoreFromManifest,
  updateManifest,
  generateJson,
  submitJsonBatch,
  DEFAULT_MODEL,
  type BibEntry,
  type FileRef,
} from "./gemini.js";
import { extractCitations, type Citation } from "./cite-extract.js";
import {
  buildTriagePrompt,
  parseTriage,
  partitionPoints,
  TRIAGE_CHUNK,
  TRIAGE_SCHEMA,
  type AttributedPoint,
} from "./claim-gate.js";
import { tagDocument, resolveEvidenceTags, type TaggedDocument } from "./sentence-tags.js";
import {
  buildBatchPrompt,
  chunkClaims,
  parseBatchVerdicts,
  VERDICT_SCHEMA,
  type BatchClaim,
  type BatchVerdict,
} from "./verdict-batch.js";
import { loadSourceTexts } from "./source-text.js";
import {
  formatExistenceReport,
  lookupReference,
  parseBibFields,
  type LookupResult,
  type RefFields,
} from "../source-verify/scripts/existence.ts";

// ---------------------------------------------------------------------------
// Helpers (formerly imported from librarian-cli internals).
// ---------------------------------------------------------------------------

function expandPath(p: string): string {
  if (p.startsWith("~")) return p.replace(/^~/, homedir());
  return isAbsolute(p) ? p : resolve(p);
}

function printError(msg: string): void {
  console.error(`error: ${msg}`);
}

function log(msg: string): void {
  process.stderr.write(`[cite-check] ${msg}\n`);
}

// Minimal argv flag parser (lifted from librarian-cli/src/main.ts).
function parseFlags(argv: string[]): {
  args: string[];
  flags: Record<string, string | boolean>;
} {
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];

    if (a === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }

    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[key] = argv[i + 1];
        i += 2;
      } else {
        flags[key] = true;
        i++;
      }
    } else {
      args.push(a);
      i++;
    }
  }

  return { args, flags };
}

/** Run `fn` over `xs` with at most `limit` in flight; results keep input order. */
async function mapLimit<T, R>(xs: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), xs.length) }, worker));
  return out;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Cite-check core.
// ---------------------------------------------------------------------------

export interface CiteCheckFlags {
  drafts?: string | boolean;
  out?: string | boolean;
  "dry-run"?: string | boolean;
  limit?: string | boolean;
  debug?: string | boolean;
  batch?: string | boolean;
  sequential?: string | boolean;
  fast?: string | boolean;
  audit?: string | boolean;
  "retry-model"?: string | boolean;
  existence?: string | boolean;
  /** Retired with the File Search store; passing it is an error. */
  store?: string | boolean;
}

export type CheckStatus = "SUPPORTED" | "INCONCLUSIVE" | "NOT_CHECKABLE" | "NO_FULLTEXT" | "ERROR";

const STATUSES: CheckStatus[] = ["SUPPORTED", "INCONCLUSIVE", "NOT_CHECKABLE", "NO_FULLTEXT", "ERROR"];

const STATUS_GLYPH: Record<CheckStatus, string> = {
  SUPPORTED: "✓",
  INCONCLUSIVE: "?",
  NOT_CHECKABLE: "⊘",
  NO_FULLTEXT: "⊗",
  ERROR: "💥",
};

const STATUS_LABEL: Record<CheckStatus, string> = {
  SUPPORTED: "Supported",
  INCONCLUSIVE: "Inconclusive",
  NOT_CHECKABLE: "Not checkable",
  NO_FULLTEXT: "No full text",
  ERROR: "Error",
};

/** Cites sharing one (file, line, claim): a compound cite like `[@a; @b]`, judged as one. */
interface CiteGroup {
  cites: Citation[];
  /** Distinct resolved bibkeys, in cite order. */
  bibkeys: string[];
}

/** One row of the report. */
interface PointResult {
  cite: Citation;
  point: string;
  status: CheckStatus;
  /** The bibkeys the row names: the supporting sources for SUPPORTED, else all of them. */
  bibkeys: string[];
  /** Verbatim source text, taken from the tags the model returned. */
  evidence: string[];
  rationale: string;
}

/** One point judged against one source. */
interface Judgement {
  status: "SUPPORTED" | "INCONCLUSIVE" | "ERROR";
  evidence: string[];
  rationale: string;
}

interface Job {
  id: number;
  bibkey: string;
  claim: BatchClaim;
}

interface Chunk {
  key: string;
  bibkey: string;
  jobs: Job[];
}

interface LoadedSource {
  doc: TaggedDocument;
  title?: string;
}

/** How verdict requests travel: one Batch API job, or direct calls `concurrency` at a time. */
type Transport = { batch: true } | { batch: false; concurrency: number };

function readMarkdownFiles(draftsDir: string): { path: string; text: string }[] {
  const entries = readdirSync(draftsDir, { withFileTypes: true });
  const out: { path: string; text: string }[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (!e.name.toLowerCase().endsWith(".md")) continue;
    const p = join(draftsDir, e.name);
    out.push({ path: p, text: readFileSync(p, "utf-8") });
  }
  return out;
}

function groupCites(cites: Citation[]): CiteGroup[] {
  const map = new Map<string, CiteGroup>();
  cites.forEach((c, i) => {
    const key = c.unresolved ? `unresolved#${i}` : `${c.file}:${c.line}:${c.claim}`;
    let g = map.get(key);
    if (!g) {
      g = { cites: [], bibkeys: [] };
      map.set(key, g);
    }
    g.cites.push(c);
    if (c.bibkey && !g.bibkeys.includes(c.bibkey)) g.bibkeys.push(c.bibkey);
  });
  return [...map.values()];
}

/** What the verdict prompt shows beside a point: the draft's own wording of it. */
function claimFor(point: AttributedPoint): BatchClaim {
  const c = point.cite;
  const context: string[] = [];
  if (point.text !== c.claim) context.push(`The draft says: ${c.claim}`);
  if (c.parenthetical && c.bodyContext) context.push(`Body text: ${c.bodyContext}`);
  if (c.signal) context.push(`Signal: ${c.signal}`);
  if (c.locator) context.push(`Pinpoint: ${c.locator}`);
  return context.length > 0 ? { text: point.text, context: context.join(" ") } : { text: point.text };
}

function gateReason(p: AttributedPoint): string {
  if (p.gate === "unresolved") return `unresolved short form: ${p.cite.unresolved}`;
  const why: string[] = [];
  if (!p.directly_verifiable) why.push("not directly verifiable from the cited work");
  if (!p.unambiguously_attributed) why.push("not unambiguously attributed to this cite");
  return why.join("; ");
}

/** A model verdict, with its evidence resolved against the source it was judged on. */
function toJudgement(v: BatchVerdict, doc: TaggedDocument): Judgement {
  const { passages, valid } = resolveEvidenceTags(v.evidence_tags, doc);
  if (v.verdict === "SUPPORTED" && valid.length === 0) {
    return {
      status: "INCONCLUSIVE",
      evidence: [],
      rationale: `no valid evidence tags: the model claimed support but named no sentence of the source. ${v.rationale}`.trim(),
    };
  }
  return { status: v.verdict, evidence: passages, rationale: v.rationale };
}

/** Chunks of at most 8 jobs per bibkey, keyed `<bibkey>#<n>`. */
function chunkJobs(jobs: Job[]): Chunk[] {
  const byKey = new Map<string, Job[]>();
  for (const j of jobs) byKey.set(j.bibkey, [...(byKey.get(j.bibkey) ?? []), j]);
  const out: Chunk[] = [];
  for (const [bibkey, list] of byKey) {
    chunkClaims(list).forEach((js, i) => out.push({ key: `${bibkey}#${i + 1}`, bibkey, jobs: js }));
  }
  return out;
}

/**
 * Judge every job in `chunks`. Each chunk is one request; a claim number its
 * reply leaves out is re-sent alone, and one still unanswered is ERROR.
 */
async function judgeChunks(
  chunks: Chunk[],
  sources: Map<string, LoadedSource>,
  opts: { model: string; transport: Transport; debug: boolean },
): Promise<Map<number, Judgement>> {
  const out = new Map<number, Judgement>();
  if (chunks.length === 0) return out;
  const promptOf = (c: Chunk, jobs: Job[]) => {
    const src = sources.get(c.bibkey)!;
    return buildBatchPrompt(src.doc, jobs.map((j) => j.claim), { title: src.title });
  };
  const direct = async (prompt: string): Promise<{ text: string; error?: string }> => {
    try {
      return { text: await generateJson(prompt, VERDICT_SCHEMA, { model: opts.model, debug: opts.debug }) };
    } catch (err) {
      return { text: "", error: errMsg(err) };
    }
  };
  const directConcurrency = opts.transport.batch ? 5 : opts.transport.concurrency;

  // 1. One request per chunk.
  let replies: Array<{ text: string; error?: string }> | undefined;
  if (opts.transport.batch) {
    try {
      log(`submitting ${chunks.length} verdict requests as one Batch API job (${opts.model})`);
      const byKey = await submitJsonBatch(
        chunks.map((c) => ({ key: c.key, prompt: promptOf(c, c.jobs) })),
        VERDICT_SCHEMA,
        { model: opts.model, debug: opts.debug, displayName: `cite-check-verdicts-${Date.now()}` },
      );
      replies = chunks.map((c) => byKey.get(c.key) ?? { text: "", error: "no response in the batch output" });
    } catch (err) {
      log(`batch job failed (${errMsg(err)}); sending the ${chunks.length} requests directly`);
    }
  }
  if (!replies) {
    let done = 0;
    replies = await mapLimit(chunks, directConcurrency, async (c) => {
      const r = await direct(promptOf(c, c.jobs));
      done++;
      if (opts.debug || done === chunks.length || done % 10 === 0) log(`${done}/${chunks.length} verdict requests done`);
      return r;
    });
  }

  // 2. Parse by claim number; collect what came back unanswered.
  const resend: Array<{ chunk: Chunk; job: Job; firstError?: string }> = [];
  chunks.forEach((c, i) => {
    const reply = replies![i];
    const { byNumber, missing } = parseBatchVerdicts(reply.text, c.jobs.length);
    const doc = sources.get(c.bibkey)!.doc;
    for (const [n, v] of byNumber) out.set(c.jobs[n - 1].id, toJudgement(v, doc));
    for (const n of missing) resend.push({ chunk: c, job: c.jobs[n - 1], firstError: reply.error });
  });

  // 3. Re-send each unanswered claim alone.
  if (resend.length > 0) {
    log(`re-sending ${resend.length} unanswered claim(s) one at a time`);
    await mapLimit(resend, directConcurrency, async ({ chunk, job, firstError }) => {
      const reply = await direct(promptOf(chunk, [job]));
      const v = parseBatchVerdicts(reply.text, 1).byNumber.get(1);
      if (v) {
        out.set(job.id, toJudgement(v, sources.get(chunk.bibkey)!.doc));
        return;
      }
      const why = reply.error ?? firstError;
      out.set(job.id, {
        status: "ERROR",
        evidence: [],
        rationale: `no verdict returned, even when sent alone${why ? ` (${why})` : ""}`,
      });
    });
  }
  return out;
}

/** One point's result across every source it cites: SUPPORTED if any one source supports it. */
function combine(
  point: AttributedPoint,
  bibkeys: string[],
  judged: Array<{ bibkey: string; j: Judgement }>,
  noText: Array<{ bibkey: string; reason: string }>,
): PointResult {
  const base = { cite: point.cite, point: point.text };
  const label = (k: string, s: string) => (bibkeys.length > 1 ? `${k}: ${s}` : s);
  const noTextNote = noText.map((n) => label(n.bibkey, `no full text (${n.reason})`));
  if (judged.length === 0) {
    return { ...base, status: "NO_FULLTEXT", bibkeys, evidence: [], rationale: noTextNote.join("; ") };
  }
  const supporters = judged.filter((x) => x.j.status === "SUPPORTED");
  if (supporters.length > 0) {
    return {
      ...base,
      status: "SUPPORTED",
      bibkeys: supporters.map((x) => x.bibkey),
      evidence: [...new Set(supporters.flatMap((x) => x.j.evidence))],
      rationale: supporters.map((x) => label(x.bibkey, x.j.rationale)).join("; "),
    };
  }
  const status = judged.some((x) => x.j.status === "ERROR") ? "ERROR" : "INCONCLUSIVE";
  return {
    ...base,
    status,
    bibkeys,
    evidence: [...new Set(judged.flatMap((x) => x.j.evidence))],
    rationale: [...judged.map((x) => label(x.bibkey, x.j.rationale)), ...noTextNote].join("; "),
  };
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + "...";
}

function escapeCell(s: string): string {
  // `\|` keeps a pipe in a markdown table cell and renders as `|`. Newlines become spaces.
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function relPath(absPath: string, draftsDir: string): string {
  if (absPath.startsWith(draftsDir + "/")) {
    const tail = absPath.slice(draftsDir.length + 1);
    return `drafts/${tail}`;
  }
  return absPath;
}

const SHORT_FORM_LABEL: Record<string, string> = { id: "Id.", supra: "supra", short: "short form" };

function pointCell(r: PointResult): string {
  const c = r.cite;
  const signal = c.signal ? `[${c.signal}] ` : "";
  const short = c.shortForm ? `(${SHORT_FORM_LABEL[c.shortForm] ?? c.shortForm}) ` : "";
  const fn = c.footnoteContext ? " (see fn)" : "";
  return signal + short + truncate(r.point, 160) + fn;
}

function renderReport(
  results: PointResult[],
  meta: {
    fileCount: number;
    citationCount: number;
    draftsDir: string;
    model: string;
    retryModel: string;
    noFullText: Array<{ bibkey: string; title?: string; reason: string; points: number }>;
    existence?: Map<string, LookupResult>;
  },
): string {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<CheckStatus, number>;
  for (const r of results) counts[r.status]++;

  const sorted = [...results].sort((a, b) =>
    a.cite.file !== b.cite.file ? a.cite.file.localeCompare(b.cite.file) : a.cite.line - b.cite.line,
  );
  const where = (r: PointResult) => `${relPath(r.cite.file, meta.draftsDir)}:${r.cite.line}`;

  const lines: string[] = [];
  lines.push("# Citation Review");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  // Stamp the resolved models: a finding below is only traceable if the report says
  // which model produced it.
  lines.push(`Model: ${meta.model} (retry: ${meta.retryModel})`);
  lines.push(
    `Drafts scanned: ${meta.fileCount} files, ${meta.citationCount} citations, ${results.length} points`,
  );
  lines.push("");
  lines.push("## Summary");
  for (const s of STATUSES) lines.push(`- ${STATUS_GLYPH[s]} ${STATUS_LABEL[s]}: ${counts[s]}`);
  lines.push("");
  lines.push("## Details");
  lines.push("");
  lines.push("| Status | File:Line | Bibkey | Point | Evidence | Rationale |");
  lines.push("|--------|-----------|--------|-------|----------|-----------|");
  for (const r of sorted) {
    const evidence = r.evidence.map((p) => `"${p}"`).join(" … ");
    lines.push(
      `| ${STATUS_GLYPH[r.status]} ${r.status} | ${escapeCell(where(r))} | ${escapeCell(r.bibkeys.join("; ") || "—")} | ${escapeCell(
        pointCell(r),
      )} | ${escapeCell(evidence)} | ${escapeCell(truncate(r.rationale, 400))} |`,
    );
  }
  lines.push("");

  const gated = sorted.filter((r) => r.status === "NOT_CHECKABLE" && !r.cite.unresolved);
  if (gated.length > 0) {
    lines.push("## Not checkable");
    lines.push("");
    lines.push("Points the triage gate held back; they were not sent for a verdict.");
    lines.push("");
    for (const r of gated) {
      lines.push(`- ${where(r)} ${r.bibkeys.join("; ")}: "${r.point}" — ${r.rationale}`);
    }
    lines.push("");
  }

  if (meta.noFullText.length > 0) {
    lines.push("## No full text — fetch with the fetch-paper skill, then rerun");
    lines.push("");
    for (const n of meta.noFullText) {
      const title = n.title ? ` "${n.title}"` : "";
      lines.push(`- ${n.bibkey}${title} (${n.points} point${n.points === 1 ? "" : "s"}): ${n.reason}`);
    }
    lines.push("");
  }

  const unresolved = sorted.filter((r) => r.cite.unresolved);
  if (unresolved.length > 0) {
    lines.push("## Unresolved short forms");
    lines.push("");
    for (const r of unresolved) {
      const form = SHORT_FORM_LABEL[r.cite.shortForm ?? ""] ?? "short form";
      lines.push(`- ${where(r)} ${form}: "${r.cite.claim}" — ${r.cite.unresolved}`);
    }
    lines.push("");
  }

  if (meta.existence) {
    lines.push("## Reference existence");
    lines.push("");
    lines.push("Field-level CrossRef/OpenAlex check of each cited bib entry (source-verify).");
    lines.push("");
    lines.push(formatExistenceReport(meta.existence));
    lines.push("");
  }
  return lines.join("\n");
}

/** Field-level existence check of `bibkeys`, read from the bib files themselves. */
async function checkExistence(bibPaths: string[], bibkeys: string[]): Promise<Map<string, LookupResult>> {
  const fields = new Map<string, RefFields>();
  for (const bp of bibPaths) {
    for (const [k, f] of parseBibFields(readFileSync(bp, "utf-8"))) if (!fields.has(k)) fields.set(k, f);
  }
  const out = new Map<string, LookupResult>();
  for (const k of bibkeys) {
    const ref = fields.get(k);
    out.set(k, ref ? await lookupReference(ref) : { ...(await lookupReference({})), note: "not in any bib file" });
  }
  return out;
}

export async function cmdCiteCheck(
  args: string[],
  flags: CiteCheckFlags,
  bibPaths?: string[],
): Promise<number> {
  // No positional args.
  void args;

  if (flags.store !== undefined) {
    printError(
      "--store is retired: cite-check no longer uses a Gemini File Search store. Each source's text is " +
        "now sent inline, tagged by sentence. Drop --store.",
    );
    return 1;
  }

  // Collect --bib paths: prefer explicit parameter, fall back to scanning argv.
  const resolvedBibPaths: string[] = bibPaths
    ? bibPaths.map(expandPath)
    : (() => {
        const raw = Bun.argv.slice(2);
        const paths: string[] = [];
        for (let i = 0; i < raw.length; i++) {
          if (raw[i] === "--bib" && i + 1 < raw.length) {
            paths.push(expandPath(raw[i + 1]));
            i++; // skip value
          }
        }
        return paths;
      })();

  if (resolvedBibPaths.length === 0) {
    printError(
      "Usage: cite-check --bib <path> [--bib <path2>] [--drafts <dir>] [--out <path>] [--dry-run] [--sequential] [--fast] [--audit] [--retry-model <model>] [--existence] [--limit <n>] [--debug]",
    );
    return 1;
  }

  const draftsDir = expandPath(
    typeof flags.drafts === "string" ? flags.drafts : "./drafts",
  );
  const outPath = expandPath(
    typeof flags.out === "string"
      ? flags.out
      : join(draftsDir, "REVIEW-CITES.md"),
  );
  const dryRun = !!flags["dry-run"];
  const debug = !!flags.debug;
  // The retry leg re-judges an INCONCLUSIVE point, so it takes the 'pro' role.
  const retryModel = resolveModel(
    "pro",
    typeof flags["retry-model"] === "string" ? flags["retry-model"] : undefined,
  );
  const limit = (() => {
    const v = flags.limit;
    if (typeof v === "string") {
      const n = parseInt(v, 10);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    }
    return undefined;
  })();
  const transport: Transport = flags.sequential
    ? { batch: false, concurrency: 1 }
    : flags.fast
      ? { batch: false, concurrency: 10 }
      : { batch: true };

  // 1. Read drafts.
  let files: { path: string; text: string }[];
  try {
    files = readMarkdownFiles(draftsDir);
  } catch (err) {
    printError(`failed to read drafts dir ${draftsDir}: ${errMsg(err)}`);
    return 1;
  }
  if (files.length === 0) {
    printError(`no .md files found in ${draftsDir}`);
    return 1;
  }
  if (existsSync(join(draftsDir, ".cite-check-store.json"))) {
    log(
      "drafts/.cite-check-store.json is left over from the retired File Search path; nothing reads it, " +
        "and it can be deleted",
    );
  }

  // 2. Parse bib files (merge all; entry with file wins over entry without).
  const bibMap = new Map<string, BibEntry>();
  for (const bp of resolvedBibPaths) {
    try {
      const entries = parseBibFile(bp);
      // Among entries that both have (or both lack) file fields, first bib wins.
      for (const [key, entry] of entries) {
        const existing = bibMap.get(key);
        if (!existing) {
          bibMap.set(key, entry);
        } else if (!existing.filePath && !existing.fileRelPath && (entry.filePath || entry.fileRelPath)) {
          bibMap.set(key, entry);
        }
      }
      log(`parsed ${entries.size} entries from ${bp}`);
    } catch (err) {
      printError(`failed to parse bib file ${bp}: ${errMsg(err)}`);
      return 1;
    }
  }
  const withFile = [...bibMap.values()].filter((e) => e.filePath).length;
  log(`${bibMap.size} total bib entries (${withFile} with files) across ${resolvedBibPaths.length} file(s)`);
  const bibDirs = resolvedBibPaths.map((p) => dirname(p));

  // 3. Extract citations, short forms resolved against the bib's authors.
  const authors = new Map<string, { author?: string }>();
  for (const [k, e] of bibMap) authors.set(k, { author: e.authorField ?? e.author });
  const allCites: Citation[] = [];
  for (const f of files) {
    allCites.push(...extractCitations(f.text, f.path, { bib: authors }));
  }
  log(`scanned ${files.length} files, found ${allCites.length} citations`);

  const cites = limit !== undefined ? allCites.slice(0, limit) : allCites;
  if (limit !== undefined) {
    log(`--limit=${limit}: checking first ${cites.length} citations`);
  }
  const citedBibkeys = [...new Set(cites.map((c) => c.bibkey).filter(Boolean))];

  // -- Audit mode: check source availability and exit (no Gemini queries).
  if (flags.audit) {
    const hasPdf: string[] = [];
    const missingPdf: Array<{ bibkey: string; title: string }> = [];
    const noInfo: string[] = [];

    for (const bibkey of citedBibkeys) {
      const entry = bibMap.get(bibkey);

      if (!entry) {
        noInfo.push(bibkey);
        continue;
      }

      // Check if the file exists on disk (with cross-directory resolution)
      if (entry.filePath || entry.fileRelPath) {
        const resolved = resolveFileAcrossDirs(entry, bibDirs, debug);
        if (resolved) {
          hasPdf.push(bibkey);
          continue;
        }
      }

      // Missing -- needs PDF added to Paperpile
      const title = entry.title ?? "(no title)";
      missingPdf.push({ bibkey, title });
    }

    // Print audit report
    process.stderr.write(`\n=== Source Audit ===\n`);
    process.stderr.write(
      `${citedBibkeys.length} unique bibkeys cited in ${files.length} draft files\n\n`,
    );

    process.stderr.write(`PDF on disk: ${hasPdf.length}\n`);

    if (missingPdf.length > 0) {
      process.stderr.write(
        `\nMissing -- add to Paperpile (${missingPdf.length}):\n`,
      );
      for (const m of missingPdf) {
        process.stderr.write(`  ${m.bibkey.padEnd(40)} "${m.title}"\n`);
      }
    }

    if (noInfo.length > 0) {
      process.stderr.write(
        `\nNot in any bib file (${noInfo.length}):\n`,
      );
      for (const k of noInfo) {
        process.stderr.write(`  ${k}\n`);
      }
    }

    const missingCount = missingPdf.length + noInfo.length;
    process.stderr.write(
      `\nCoverage: ${hasPdf.length}/${citedBibkeys.length} (${missingCount} missing)\n`,
    );

    return missingCount > 0 ? 1 : 0;
  }

  const groups = groupCites(cites);
  const reps = groups.map((g) => g.cites[0]);
  const groupOf = new Map(reps.map((c, i) => [c, groups[i]] as const));
  const triageChunks = chunkClaims(reps, TRIAGE_CHUNK);

  // -- Dry run: show what would be sent; no requests, no text extraction.
  if (dryRun) {
    log(`dry-run: ${groups.length} cite groups (${cites.length} citations), ${triageChunks.length} triage request(s); nothing sent`);
    triageChunks.forEach((chunk, i) => {
      if (chunk.every((c) => c.unresolved)) return;
      console.log(`--- triage ${i + 1}/${triageChunks.length} ---\n${buildTriagePrompt(chunk)}`);
    });
    console.log("--- sources ---");
    for (const k of citedBibkeys) {
      const entry = bibMap.get(k);
      const path = entry ? resolveFileAcrossDirs(entry, bibDirs, debug) : null;
      console.log(`${k}: ${path ?? (entry ? "no local file" : "not in any bib file")}`);
    }
    return 0;
  }

  // 4. Triage gate. A failed call judges each of its cites whole.
  const triageConcurrency = transport.batch ? 4 : transport.concurrency === 1 ? 1 : 4;
  const triaged = await mapLimit(triageChunks, triageConcurrency, async (chunk, i) => {
    if (chunk.every((c) => c.unresolved)) return parseTriage("", chunk);
    try {
      const raw = await generateJson(buildTriagePrompt(chunk), TRIAGE_SCHEMA, { model: DEFAULT_MODEL, debug });
      return parseTriage(raw, chunk);
    } catch (err) {
      log(`triage ${i + 1}/${triageChunks.length} failed (${errMsg(err)}); judging its cites whole`);
      return parseTriage("", chunk);
    }
  });
  const { checkable, notCheckable } = partitionPoints(triaged.flat());
  log(`triage: ${checkable.length} checkable point(s), ${notCheckable.length} not checkable`);

  const results: PointResult[] = notCheckable.map((p) => ({
    cite: p.cite,
    point: p.text,
    status: "NOT_CHECKABLE",
    bibkeys: groupOf.get(p.cite)!.bibkeys,
    evidence: [],
    rationale: gateReason(p),
  }));

  // 5. Load and tag the full text of every source a checkable point cites.
  const neededKeys = [...new Set(checkable.flatMap((p) => groupOf.get(p.cite)!.bibkeys))];
  const texts = await loadSourceTexts(neededKeys, bibMap, bibDirs, { debug });
  const sources = new Map<string, LoadedSource>();
  const noTextReason = new Map<string, string>();
  for (const k of neededKeys) {
    const t = texts.get(k);
    if (t?.ok) {
      const doc = tagDocument(t.text);
      if (doc.tags.size > 0) {
        sources.set(k, { doc, title: bibMap.get(k)?.title });
        continue;
      }
    }
    noTextReason.set(k, t && !t.ok ? t.reason : "no text in the file");
  }
  log(`sources: ${sources.size} with full text, ${noTextReason.size} without`);

  // 6. Verdicts: one job per (point, source with text), chunked per source.
  const jobs: Job[] = [];
  const jobsOfPoint = checkable.map((p) =>
    groupOf.get(p.cite)!.bibkeys.filter((k) => sources.has(k)).map((bibkey) => {
      const job: Job = { id: jobs.length, bibkey, claim: claimFor(p) };
      jobs.push(job);
      return job;
    }),
  );
  const judgements = await judgeChunks(chunkJobs(jobs), sources, { model: DEFAULT_MODEL, transport, debug });

  // 6b. Re-judge INCONCLUSIVE with the retry model; keep its answer only when it finds support.
  // A point another of its sources already supports is not INCONCLUSIVE, so it is not re-sent.
  if (retryModel !== DEFAULT_MODEL) {
    const supported = new Set(
      jobsOfPoint.flatMap((js) => (js.some((j) => judgements.get(j.id)?.status === "SUPPORTED") ? js.map((j) => j.id) : [])),
    );
    const retryJobs = jobs.filter((j) => judgements.get(j.id)?.status === "INCONCLUSIVE" && !supported.has(j.id));
    if (retryJobs.length > 0) {
      log(`re-judging ${retryJobs.length} INCONCLUSIVE point(s) with ${retryModel}`);
      const retryTransport: Transport = transport.batch ? { batch: false, concurrency: 5 } : transport;
      const second = await judgeChunks(chunkJobs(retryJobs), sources, { model: retryModel, transport: retryTransport, debug });
      for (const j of retryJobs) {
        const r = second.get(j.id);
        if (r?.status === "SUPPORTED") judgements.set(j.id, { ...r, rationale: `${r.rationale} (re-judged by ${retryModel})` });
      }
    }
  }

  checkable.forEach((p, i) => {
    const bibkeys = groupOf.get(p.cite)!.bibkeys;
    const judged = jobsOfPoint[i].map((j) => ({
      bibkey: j.bibkey,
      j: judgements.get(j.id) ?? { status: "ERROR" as const, evidence: [], rationale: "no verdict recorded" },
    }));
    const noText = bibkeys.filter((k) => !sources.has(k)).map((k) => ({ bibkey: k, reason: noTextReason.get(k)! }));
    results.push(combine(p, bibkeys, judged, noText));
  });

  const noFullText = [...noTextReason].map(([bibkey, reason]) => ({
    bibkey,
    reason,
    title: bibMap.get(bibkey)?.title,
    points: checkable.filter((p) => groupOf.get(p.cite)!.bibkeys.includes(bibkey)).length,
  }));

  // 7. Optional field-level existence check of the cited entries.
  let existence: Map<string, LookupResult> | undefined;
  if (flags.existence) {
    log(`existence: looking up ${citedBibkeys.length} cited entries on CrossRef/OpenAlex`);
    existence = await checkExistence(resolvedBibPaths, citedBibkeys);
  }

  // 8. Write the report.
  const report = renderReport(results, {
    fileCount: files.length,
    citationCount: allCites.length,
    draftsDir,
    model: DEFAULT_MODEL,
    retryModel,
    noFullText,
    existence,
  });

  try {
    writeFileSync(outPath, report, "utf-8");
  } catch (err) {
    printError(`failed to write report ${outPath}: ${errMsg(err)}`);
    return 1;
  }

  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<CheckStatus, number>;
  for (const r of results) counts[r.status]++;
  log(
    `${results.length} points: ${STATUSES.map((s) => `${STATUS_GLYPH[s]}${counts[s]}`).join(" ")} → wrote ${outPath}`,
  );
  console.log(outPath);
  return 0;
}

// ---------------------------------------------------------------------------
// Ask mode: targeted query against a specific source.
// ---------------------------------------------------------------------------

export interface AskFlags {
  debug?: string | boolean;
}

/**
 * Ask a targeted question about a specific source.
 *
 * Usage: bun cite-check.ts ask @Bibkey "question" --bib <path> [--bib <path2>]
 *
 * Uploads the source PDF, sends the question to Gemini, and prints the
 * answer to stdout.
 */
export async function cmdAsk(
  args: string[],
  flags: AskFlags,
  bibPaths?: string[],
): Promise<number> {
  const debug = !!flags.debug;

  // Collect --bib paths
  const resolvedBibPaths: string[] = bibPaths
    ? bibPaths.map(expandPath)
    : (() => {
        const raw = Bun.argv.slice(2);
        const paths: string[] = [];
        for (let i = 0; i < raw.length; i++) {
          if (raw[i] === "--bib" && i + 1 < raw.length) {
            paths.push(expandPath(raw[i + 1]));
            i++;
          }
        }
        return paths;
      })();

  if (resolvedBibPaths.length === 0) {
    printError("ask mode requires --bib <path>");
    return 1;
  }

  // Parse positional args: first is bibkey (with or without @), rest is the question
  const filteredArgs = args.filter((a) => a !== "ask");
  if (filteredArgs.length < 2) {
    printError(
      "Usage: cite-check ask @Bibkey \"question\" --bib <path>",
    );
    return 1;
  }

  const bibkey = filteredArgs[0].replace(/^@/, "");
  const question = filteredArgs.slice(1).join(" ");

  // Parse bib files
  const bibMap = new Map<string, BibEntry>();
  for (const bp of resolvedBibPaths) {
    try {
      const entries = parseBibFile(bp);
      for (const [key, entry] of entries) {
        const existing = bibMap.get(key);
        if (!existing) {
          bibMap.set(key, entry);
        } else if (!existing.filePath && !existing.fileRelPath && (entry.filePath || entry.fileRelPath)) {
          bibMap.set(key, entry);
        }
      }
    } catch (err) {
      printError(
        `failed to parse bib file ${bp}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  }

  const entry = bibMap.get(bibkey);
  if (!entry) {
    printError(`bibkey '${bibkey}' not found in any bib file`);
    return 1;
  }

  // Upload the source (with manifest caching)
  const manifestPath = join(dirname(resolvedBibPaths[0]), ".cite-check-store.json");
  const manifest = loadManifest(manifestPath);
  const fileCache = new Map<string, FileRef>();
  const bibDirs = resolvedBibPaths.map((p) => dirname(p));

  // Try manifest first
  const restored = restoreFromManifest(manifest, fileCache, [bibkey]);

  let sourceType = "cached";
  if (restored === 0) {
    const { uploaded, missing } = await uploadCitedFiles(
      bibMap,
      [bibkey],
      fileCache,
      { debug, bibDirs },
    );

    if (missing > 0) {
      printError(
        `source for '${bibkey}' not found (no PDF on disk)`,
      );
      return 1;
    }

    sourceType = uploaded > 0 ? "PDF" : "cached";

    // Persist updated manifest
    const updatedManifest = updateManifest(manifest, fileCache);
    saveManifest(manifestPath, updatedManifest);
  }

  const ref = fileCache.get(bibkey);
  if (!ref) {
    printError(`failed to upload source for '${bibkey}'`);
    return 1;
  }

  process.stderr.write(
    `[ask] querying ${bibkey} (${sourceType})...\n`,
  );

  // Query Gemini with the question
  const prompt = `Based on the source document titled '${bibkey}'${entry.title ? ` ("${entry.title}")` : ""}, answer this question:\n\n${question}\n\nQuote relevant passages from the source to support your answer. If the source does not address this question, say so clearly.`;

  try {
    const result = await queryCitation([ref], prompt, { debug });
    // Print the answer -- for ask mode, show explanation + passage
    const cls = result.classification;
    if (cls.supporting_passage) {
      console.log(`**Passage:** "${cls.supporting_passage}"\n`);
    }
    console.log(`**Answer:** ${cls.explanation}`);
    console.log(`\n_Status: ${cls.status} (${result.durationMs}ms)_`);
    return 0;
  } catch (err) {
    printError(
      `Gemini error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Standalone entrypoint.
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const rawArgs = Bun.argv.slice(2);
  const { args, flags } = parseFlags(rawArgs);

  // Dispatch: "ask" subcommand vs default cite-check
  if (args[0] === "ask") {
    cmdAsk(args, flags as AskFlags).then((code) => process.exit(code));
  } else {
    cmdCiteCheck(args, flags as CiteCheckFlags).then((code) =>
      process.exit(code),
    );
  }
}
