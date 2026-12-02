/**
 * Fetch-and-recheck subcommand for NO_FULLTEXT cite-check points.
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 *
 *   bun cite-check.ts recheck --bib <path> [--drafts <dir>] [--out <path>] [--findings <path>]
 *                             [--proxy-pages N] [--fetch-dir <dir>] [--sequential | --fast]
 *
 * Reads the run record beside the report, fetches each source a NO_FULLTEXT point
 * cites (fulltext-fetch.ts), re-judges only the NO_FULLTEXT points whose source now
 * has text, and rewrites the record, the report and, when asked, the findings. Every
 * other point is left exactly as it was. Bib files are read for DOI and title only.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseBibFields } from "../source-verify/scripts/existence.ts";
import {
  combine,
  errMsg,
  expandPath,
  findingsPathOf,
  judgePoints,
  loadBibMap,
  log,
  printError,
  statusCounts,
  STATUSES,
  transportOf,
  writeOutputs,
  type LoadedSource,
  type PointResult,
} from "./cite-check.js";
import { readRunRecord, runRecordPath, type RecordPoint, type RunRecord, type SourceStatus } from "./findings.js";
import { DEFAULT_PROXY_PAGES, fetchMissing, type FetchTarget, type Runners } from "./fulltext-fetch.js";
import { tagDocument } from "./sentence-tags.js";
import { readSource } from "./source-text.js";

export interface RecheckFlags {
  drafts?: string | boolean;
  out?: string | boolean;
  findings?: string | boolean;
  "proxy-pages"?: string | boolean;
  "fetch-dir"?: string | boolean;
  sequential?: string | boolean;
  fast?: string | boolean;
  debug?: string | boolean;
}

export interface RecheckDeps {
  runners?: Partial<Runners>;
  extractText?: (path: string) => Promise<string | null>;
}

const USAGE =
  "Usage: cite-check recheck --bib <path> [--bib <path2>] [--drafts <dir>] [--out <path>] [--findings <path>] " +
  "[--proxy-pages <n>] [--fetch-dir <dir>] [--sequential | --fast] [--debug]";

function countsLine(label: string, points: RecordPoint[]): string {
  const counts = statusCounts(points);
  return `${label} ${STATUSES.map((s) => `${s} ${counts[s]}`).join(", ")}\n`;
}

function routeTable(keys: string[], sources: Record<string, SourceStatus>): string {
  const rows = [
    ["source", "fulltext", "route", "detail"],
    ...keys.map((k) => {
      const s = sources[k];
      return [k, s.fulltext, s.route ?? "-", s.fulltext === "fetched" ? (s.path ?? "") : (s.reason ?? "")];
    }),
  ];
  const width = [0, 1, 2].map((c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => `${r.slice(0, 3).map((c, i) => c.padEnd(width[i])).join("  ")}  ${r[3]}`.trimEnd() + "\n").join("");
}

/** A fetched file's text: the injected extractor, else source-text.ts's reader. */
async function textOf(path: string, deps: RecheckDeps): Promise<{ text: string } | { reason: string }> {
  if (deps.extractText) {
    const text = await deps.extractText(path);
    return text?.trim() ? { text } : { reason: "no text could be extracted" };
  }
  const got = await readSource(path);
  return got.ok ? { text: got.text } : { reason: got.reason };
}

export async function cmdRecheck(flags: RecheckFlags, bibPaths: string[], deps: RecheckDeps = {}): Promise<number> {
  const resolvedBibPaths = bibPaths.map(expandPath);
  if (resolvedBibPaths.length === 0) {
    printError(USAGE);
    return 1;
  }
  const findingsPath = findingsPathOf(flags.findings);
  if (findingsPath instanceof Error) {
    printError(findingsPath.message);
    return 1;
  }
  let proxyPages = DEFAULT_PROXY_PAGES;
  if (flags["proxy-pages"] !== undefined) {
    const n = typeof flags["proxy-pages"] === "string" ? Number(flags["proxy-pages"]) : NaN;
    if (!Number.isInteger(n) || n < 0) {
      printError("--proxy-pages needs a whole number of pages (0 turns the proxy off)");
      return 1;
    }
    proxyPages = n;
  }
  const debug = !!flags.debug;
  const draftsDir = expandPath(typeof flags.drafts === "string" ? flags.drafts : "./drafts");
  const outPath = expandPath(typeof flags.out === "string" ? flags.out : join(draftsDir, "REVIEW-CITES.md"));
  const recPath = runRecordPath(outPath);
  if (!existsSync(recPath)) {
    printError(`no run record at ${recPath}; run cite-check first`);
    return 1;
  }

  let rec: RunRecord;
  try {
    rec = readRunRecord(recPath);
  } catch (err) {
    printError(errMsg(err));
    return 1;
  }
  const fetchDir = expandPath(
    typeof flags["fetch-dir"] === "string" ? flags["fetch-dir"] : join(dirname(rec.draftsDir), "references", "fetched"),
  );

  process.stderr.write(countsLine("before:", rec.points));

  // 1. NO_FULLTEXT points, and the sources they cite that still have no text.
  const pending = rec.points.flatMap((p, i) => (p.status === "NO_FULLTEXT" ? [i] : []));
  const keys = [...new Set(pending.flatMap((i) => rec.points[i].bibkeys))].filter(
    (k) => (rec.sources[k]?.fulltext ?? "missing") === "missing",
  );
  if (keys.length === 0) {
    log("recheck: no NO_FULLTEXT point cites a missing source; nothing to fetch");
    process.stderr.write(countsLine("after:", rec.points));
    const failed = findingsPath ? writeOutputs(rec, outPath, findingsPath) : null;
    if (failed) {
      printError(failed);
      return 1;
    }
    return 0;
  }

  // 2. Fetch them, DOI and title from the bib (read only).
  let bibTitles: Map<string, string | undefined>;
  const dois = new Map<string, string | undefined>();
  const bibOf = new Map<string, string>();
  try {
    bibTitles = new Map([...loadBibMap(resolvedBibPaths)].map(([k, e]) => [k, e.title]));
    for (const bp of resolvedBibPaths) {
      const absBp = resolve(bp);
      for (const [k, f] of parseBibFields(readFileSync(bp, "utf-8"))) {
        if (!bibOf.has(k)) bibOf.set(k, absBp);
        if (!dois.has(k)) dois.set(k, f.doi);
      }
    }
  } catch (err) {
    printError(errMsg(err));
    return 1;
  }
  const targets: FetchTarget[] = keys.map((k) => {
    const bib = bibOf.get(k);
    const doi = dois.get(k);
    const title = bibTitles.get(k) ?? rec.sources[k]?.title;
    return { bibkey: k, ...(bib ? { bib } : {}), ...(doi ? { doi } : {}), ...(title ? { title } : {}) };
  });
  log(`recheck: ${pending.length} NO_FULLTEXT point(s); fetching ${keys.length} source(s) into ${fetchDir}`);
  const fetched = await fetchMissing(targets, { outDir: fetchDir, proxyPages, runners: deps.runners });

  // 3. Text of each fetched file; a file with none leaves its source missing.
  const loaded = new Map<string, LoadedSource>();
  for (const k of keys) {
    const got = fetched.get(k)!;
    const title = got.title ?? rec.sources[k]?.title;
    const status: SourceStatus = { ...got, ...(title ? { title } : {}) };
    if (got.fulltext === "fetched") {
      const t = await textOf(got.path!, deps);
      const doc = "text" in t ? tagDocument(t.text) : undefined;
      if (doc && doc.tags.size > 0) {
        loaded.set(k, { doc, title });
      } else {
        status.fulltext = "missing";
        status.reason = `fetched via ${got.route} to ${got.path}, but ${"reason" in t ? t.reason : "no sentences in the text"}`;
      }
    }
    if (debug) log(`[recheck] ${k}: ${status.fulltext}${status.route ? ` via ${status.route}` : ""}`);
    rec.sources[k] = status;
  }

  // 4. Re-judge only the NO_FULLTEXT points with a newly loaded source.
  const rejudge = pending.filter((i) => rec.points[i].bibkeys.some((k) => loaded.has(k)));
  if (rejudge.length > 0) {
    log(`recheck: re-judging ${rejudge.length} point(s) against ${loaded.size} fetched source(s)`);
    const judged = await judgePoints(
      rejudge.map((i) => ({ cite: rec.points[i].cite, text: rec.points[i].point, bibkeys: rec.points[i].bibkeys })),
      loaded,
      { model: rec.model, retryModel: rec.retryModel, transport: transportOf(flags), debug },
    );
    rejudge.forEach((i, n) => {
      const p = rec.points[i];
      const noText = p.bibkeys
        .filter((k) => !loaded.has(k))
        .map((k) => ({ bibkey: k, reason: rec.sources[k]?.reason ?? "no full text" }));
      const r: PointResult = combine({ cite: p.cite, text: p.point }, p.bibkeys, judged[n], noText);
      rec.points[i] = { id: p.id, ...r };
    });
  }

  // 5. Rewrite the record and everything rendered from it.
  rec.generated = new Date().toISOString();
  const failed = writeOutputs(rec, outPath, findingsPath);
  if (failed) {
    printError(failed);
    return 1;
  }
  process.stderr.write(routeTable(keys, rec.sources));
  process.stderr.write(countsLine("after:", rec.points));
  console.log(outPath);
  return 0;
}
