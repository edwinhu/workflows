/**
 * Run record sidecar (`cite-check-run/1`) and `audit-findings/1` exporter.
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 */

import type { Citation } from "./cite-extract.js";

export const RUN_SCHEMA = "cite-check-run/1" as const;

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
}

export function pointId(_cite: Citation, _bibkeys: string[], _point: string): string {
  throw new Error("not implemented");
}

export function writeRunRecord(_path: string, _rec: RunRecord): void {
  throw new Error("not implemented");
}

export function readRunRecord(_path: string): RunRecord {
  throw new Error("not implemented");
}

export function toAuditFindings(_rec: RunRecord, _opts: { title: string; run: string }): any {
  throw new Error("not implemented");
}
