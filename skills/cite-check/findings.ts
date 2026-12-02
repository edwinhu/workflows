/**
 * Run record sidecar (`cite-check-run/1`) and `audit-findings/1` exporter.
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 *
 * The run record is the authority for a cite-check run: REVIEW-CITES.md and the
 * audit-findings document are both rendered from it, and `recheck` rewrites it.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import type { Citation } from "./cite-extract.js";
import type { LookupResult } from "../source-verify/scripts/existence.ts";

export const RUN_SCHEMA = "cite-check-run/1" as const;
export const FINDINGS_SCHEMA = "audit-findings/1" as const;
export const PRODUCER = "cite-check";

export type PointStatus = "SUPPORTED" | "INCONCLUSIVE" | "NOT_CHECKABLE" | "NO_FULLTEXT" | "ERROR";

export type Route = "paperpile" | "oa" | "proxy";

export interface FetchAttempt {
  route: Route;
  ok: boolean;
  detail: string;
}

export interface SourceStatus {
  title?: string;
  fulltext: "original" | "fetched" | "missing";
  route?: Route;
  path?: string;
  reason?: string;
  attempts?: FetchAttempt[];
}

export interface RecordPoint {
  id: string;
  cite: Citation;
  point: string;
  status: PointStatus;
  bibkeys: string[];
  evidence: string[];
  evidenceBibkeys?: string[];
  rationale: string;
}

export interface RunRecord {
  schema: typeof RUN_SCHEMA;
  generated: string;
  model: string;
  retryModel: string;
  draftsDir: string;
  fileCount: number;
  citationCount: number;
  points: RecordPoint[];
  sources: Record<string, SourceStatus>;
  /** `--existence` lookups by bibkey, kept so a re-rendered report still carries them. */
  existence?: Record<string, LookupResult>;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Stable id of a point: the same draft line, sources and point text give the same id on every run. */
export function pointId(cite: Citation, bibkeys: string[], point: string): string {
  return `p-${sha256([cite.file, String(cite.line), bibkeys.join(","), point].join("\x1f")).slice(0, 12)}`;
}

/** The sidecar path for a report path: `REVIEW-CITES.md` → `REVIEW-CITES.json`. */
export function runRecordPath(reportPath: string): string {
  return reportPath.toLowerCase().endsWith(".md") ? `${reportPath.slice(0, -3)}.json` : `${reportPath}.json`;
}

export function writeRunRecord(path: string, rec: RunRecord): void {
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`, "utf-8");
}

export function readRunRecord(path: string): RunRecord {
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  if (!raw || typeof raw !== "object" || raw.schema !== RUN_SCHEMA) {
    throw new Error(`${path}: schema is ${JSON.stringify(raw?.schema)}, expected "${RUN_SCHEMA}"`);
  }
  if (!Array.isArray(raw.points) || !raw.sources || typeof raw.sources !== "object") {
    throw new Error(`${path}: a ${RUN_SCHEMA} record needs a points array and a sources object`);
  }
  return raw as RunRecord;
}

// ---------------------------------------------------------------------------
// audit-findings/1 export.
// ---------------------------------------------------------------------------

const VERDICT: Partial<Record<PointStatus, string>> = {
  SUPPORTED: "supported",
  INCONCLUSIVE: "inconclusive",
  NO_FULLTEXT: "no_fulltext",
};

/** The viewer's finding id: sha256 over producer, refIds, finding and quote, joined by \x1f. */
function findingId(refIds: string[], finding: string, quote: string | null): string {
  return `f-${sha256([PRODUCER, refIds.join(","), finding, quote ?? ""].join("\x1f")).slice(0, 12)}`;
}

/**
 * The record as an `audit-findings/1` document. NOT_CHECKABLE and ERROR points are
 * omitted: the viewer's verdict enum has no value for them.
 */
export function toAuditFindings(rec: RunRecord, opts: { title: string; run: string }): any {
  const msId = (file: string) => `ms:${relative(rec.draftsDir, file) || file}`;
  const kept = rec.points.filter((p) => VERDICT[p.status]);

  const manuscripts = new Map<string, string>();
  for (const p of rec.points) manuscripts.set(msId(p.cite.file), p.cite.file);

  const bibkeys = [...new Set([...Object.keys(rec.sources), ...kept.flatMap((p) => p.bibkeys)])];

  const documents: any[] = [...manuscripts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, file]) => ({ id, role: "manuscript", label: id.slice(3), file }));
  for (const k of bibkeys) {
    const s = rec.sources[k];
    documents.push({
      id: `src:${k}`,
      role: "source",
      label: s?.title ? `${k}: ${s.title}` : k,
      file: s?.path ?? null,
      refId: k,
      fulltext: {
        status: s?.fulltext ?? "missing",
        route: s?.route ?? null,
        reason: s?.reason ?? (s ? null : "not a source of any checked point"),
      },
    });
  }

  const references = bibkeys.map((k) => ({
    id: k,
    title: rec.sources[k]?.title ?? k,
    authors: [],
    status: "unverified",
    discrepancies: [],
  }));

  const used = new Set<string>();
  const findings = kept.map((p) => {
    const quote = p.cite.claim;
    // Identical claim text cited twice yields the same hash; suffix it as the viewer's adapters do.
    const base = findingId(p.bibkeys, p.point, quote);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return {
      id,
      kind: "claim",
      verdict: VERDICT[p.status]!,
      finding: p.point,
      rationale: p.rationale || null,
      refIds: p.bibkeys,
      anchor: { doc: msId(p.cite.file), line: p.cite.line, quote },
      sourcePassages:
        p.bibkeys.length > 0
          ? p.evidence.map((text, i) => ({
              text,
              anchor: { doc: `src:${p.evidenceBibkeys?.[i] ?? p.bibkeys[0]}`, quote: text },
            }))
          : [],
    };
  });

  return {
    schema: FINDINGS_SCHEMA,
    producer: { name: PRODUCER, run: opts.run },
    title: opts.title,
    documents,
    references,
    findings,
  };
}
