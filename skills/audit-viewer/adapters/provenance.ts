import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  SCHEMA_VERSION,
  findingId,
  validateFindings,
  type Anchor,
  type AuditDocument,
  type AuditFinding,
  type AuditFindingsDocument,
  type Box,
  type Cell,
  type FindingVerdict,
  type SourcePassage,
} from "../schema.ts";

const PRODUCER_NAME = "provenance";

export interface ProvenanceFieldEntry {
  target_text?: unknown;
  normalized?: unknown;
  page_number?: unknown;
  file_path?: unknown;
  box?: unknown;
  cell?: unknown;
  line?: unknown;
}

export interface ProvenanceMetadata {
  file_path?: unknown;
  page_number?: unknown;
  table_locator?: unknown;
  fields?: unknown;
}

export interface FailureEntry {
  index: number;
  reason: string;
}

export interface ProvenanceSummary {
  total?: unknown;
  verified?: unknown;
  failed?: unknown;
  failures?: FailureEntry[];
}

export interface IndexedRecord {
  lineNumber: number;
  record: Record<string, unknown>;
}

export interface AdaptProvenanceOptions {
  records: IndexedRecord[];
  verified: Record<string, unknown>[];
  summary: ProvenanceSummary;
  title: string;
  run: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

function recordContentKey(
  record: Record<string, unknown>,
  includeFilePath: boolean,
): string {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === "provenance") continue;
    fields[k] = v;
  }
  const content = canonicalJson(fields);
  if (!includeFilePath) return content;
  const prov = isRecord(record.provenance) ? record.provenance : null;
  const fp = typeof prov?.file_path === "string" ? prov.file_path : "";
  return `${content}\x1f${fp}`;
}

function sanitizeBasename(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "document";
}

function displayBasename(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop();
  return base && base.length > 0 ? base : filePath;
}

function isExtractedFieldValue(value: unknown): boolean {
  return (
    value !== null && value !== undefined && value !== "" && value !== false
  );
}

function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function parseBox(raw: unknown): Box | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    x: raw.x as number,
    y: raw.y as number,
    width: raw.width as number,
    height: raw.height as number,
  };
}

function parseCell(raw: unknown): Cell | undefined {
  if (!isRecord(raw)) return undefined;
  const cell: Cell = {
    row_index: raw.row_index as number,
  };
  if (raw.sheet_name !== undefined) {
    cell.sheet_name = raw.sheet_name as string | null;
  }
  if (raw.column !== undefined) {
    cell.column = raw.column as string | number | null;
  }
  return cell;
}

function hasFieldProvenance(entry: unknown): entry is ProvenanceFieldEntry {
  if (!isRecord(entry)) return false;
  const hasQuote =
    typeof entry.target_text === "string" && entry.target_text.length > 0;
  const hasBox = entry.box !== undefined && entry.box !== null;
  const hasLine = entry.line !== undefined && entry.line !== null;
  const hasCell = entry.cell !== undefined && entry.cell !== null;
  return hasQuote || hasBox || hasLine || hasCell;
}

function matchVerifiedRecords(
  records: IndexedRecord[],
  verified: Record<string, unknown>[],
  failureLines: ReadonlySet<number>,
): Map<number, Record<string, unknown>> {
  const matched = new Map<number, Record<string, unknown>>();
  const used = new Array<boolean>(verified.length).fill(false);

  const byContentAndFile = new Map<string, number[]>();
  const byContentOnly = new Map<string, number[]>();

  for (let vi = 0; vi < verified.length; vi++) {
    const vRec = verified[vi]!;
    const fullKey = recordContentKey(vRec, true);
    const fullQueue = byContentAndFile.get(fullKey);
    if (fullQueue) fullQueue.push(vi);
    else byContentAndFile.set(fullKey, [vi]);

    const bareKey = recordContentKey(vRec, false);
    const bareQueue = byContentOnly.get(bareKey);
    if (bareQueue) bareQueue.push(vi);
    else byContentOnly.set(bareKey, [vi]);
  }

  const takeUnused = (queue: number[] | undefined): number | undefined => {
    if (!queue) return undefined;
    while (queue.length > 0) {
      const idx = queue.shift()!;
      if (!used[idx]) {
        used[idx] = true;
        return idx;
      }
    }
    return undefined;
  };

  // Pass 1: exact match on non-provenance fields + provenance.file_path.
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]!;
    if (failureLines.has(entry.lineNumber)) continue;
    const vi = takeUnused(
      byContentAndFile.get(recordContentKey(entry.record, true)),
    );
    if (vi !== undefined) {
      matched.set(i, verified[vi]!);
    }
  }

  // Pass 2: fallback match on non-provenance fields alone (e.g. if file_path was normalized).
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]!;
    if (failureLines.has(entry.lineNumber) || matched.has(i)) continue;
    const vi = takeUnused(
      byContentOnly.get(recordContentKey(entry.record, false)),
    );
    if (vi !== undefined) {
      matched.set(i, verified[vi]!);
    }
  }

  return matched;
}

export function adaptProvenance(
  options: AdaptProvenanceOptions,
): AuditFindingsDocument {
  const { records, verified, summary, title, run } = options;

  const failureReasons = new Map<number, string>();
  if (Array.isArray(summary.failures)) {
    for (const failure of summary.failures) {
      const existing = failureReasons.get(failure.index);
      failureReasons.set(
        failure.index,
        existing ? `${existing}; ${failure.reason}` : failure.reason,
      );
    }
  }

  const failureLines = new Set(failureReasons.keys());
  const verifiedMatches = matchVerifiedRecords(records, verified, failureLines);

  const documents: AuditDocument[] = [];
  const docIdByPath = new Map<string, string>();
  const usedDocIds = new Set<string>();

  function getOrCreateDocument(filePath: string | null): string {
    const key = filePath && filePath.length > 0 ? filePath : "";
    const existing = docIdByPath.get(key);
    if (existing) return existing;

    const baseId = key ? sanitizeBasename(key) : "unknown-source";
    let candidate = baseId;
    let suffix = 2;
    while (usedDocIds.has(candidate)) {
      candidate = `${baseId}-${suffix}`;
      suffix++;
    }
    usedDocIds.add(candidate);
    docIdByPath.set(key, candidate);

    documents.push({
      id: candidate,
      role: "source",
      label: key ? displayBasename(key) : "Unknown source",
      file: key || null,
    });
    return candidate;
  }

  const findings: AuditFinding[] = [];
  const seenFindingIds = new Set<string>();

  function allocateFindingId(
    findingText: string,
    quote: string | null,
  ): string {
    const base = findingId(PRODUCER_NAME, [], findingText, quote);
    if (!seenFindingIds.has(base)) {
      seenFindingIds.add(base);
      return base;
    }
    let occurrence = 2;
    while (true) {
      const candidate = findingId(
        PRODUCER_NAME,
        [],
        `${findingText}#${occurrence}`,
        quote,
      );
      if (!seenFindingIds.has(candidate)) {
        seenFindingIds.add(candidate);
        return candidate;
      }
      occurrence++;
    }
  }

  for (let i = 0; i < records.length; i++) {
    const { lineNumber, record } = records[i]!;
    const failureReason = failureReasons.get(lineNumber);
    const isRejected = failureReason !== undefined;
    const verifiedRecord = verifiedMatches.get(i);
    const isVerified = verifiedRecord !== undefined;

    const activeRecord = verifiedRecord ?? record;
    const activeProv = isRecord(activeRecord.provenance)
      ? (activeRecord.provenance as ProvenanceMetadata)
      : isRecord(record.provenance)
        ? (record.provenance as ProvenanceMetadata)
        : null;
    const provFields =
      activeProv && isRecord(activeProv.fields) ? activeProv.fields : null;

    const recordFilePath =
      typeof activeProv?.file_path === "string" &&
      activeProv.file_path.length > 0
        ? activeProv.file_path
        : null;
    const recordPage =
      typeof activeProv?.page_number === "number" &&
      Number.isInteger(activeProv.page_number) &&
      activeProv.page_number >= 1
        ? activeProv.page_number
        : null;

    for (const [fieldName, value] of Object.entries(record)) {
      if (fieldName === "provenance") continue;
      if (!isExtractedFieldValue(value)) continue;

      const rawFieldProv =
        provFields && Object.prototype.hasOwnProperty.call(provFields, fieldName)
          ? provFields[fieldName]
          : undefined;
      const fieldHasProv = hasFieldProvenance(rawFieldProv);
      const fieldProv = fieldHasProv ? rawFieldProv : null;

      let verdict: FindingVerdict;
      let rationale: string | null;
      if (isRejected) {
        verdict = "rejected";
        rationale = failureReason;
      } else if (isVerified && fieldHasProv) {
        verdict = "grounded";
        rationale = null;
      } else {
        verdict = "ungrounded";
        rationale = null;
      }

      const fieldFilePath =
        typeof fieldProv?.file_path === "string" &&
        fieldProv.file_path.length > 0
          ? fieldProv.file_path
          : recordFilePath;
      const docId = getOrCreateDocument(fieldFilePath);

      const targetText =
        typeof fieldProv?.target_text === "string" &&
        fieldProv.target_text.length > 0
          ? fieldProv.target_text
          : null;

      const fieldPage =
        typeof fieldProv?.page_number === "number" &&
        Number.isInteger(fieldProv.page_number) &&
        fieldProv.page_number >= 1
          ? fieldProv.page_number
          : null;
      const page = fieldPage ?? recordPage;

      const anchor: Anchor = {
        doc: docId,
        quote: targetText,
        page,
      };

      const box = parseBox(fieldProv?.box);
      if (box !== undefined) {
        anchor.box = box;
      }

      const cell = parseCell(fieldProv?.cell);
      if (cell !== undefined) {
        anchor.cell = cell;
      }

      if (fieldProv?.line !== undefined && fieldProv.line !== null) {
        anchor.line = fieldProv.line as number;
      }

      const sourcePassages: SourcePassage[] = targetText
        ? [{ text: targetText, anchor: { ...anchor } }]
        : [];

      const findingText = `${fieldName} = ${formatFieldValue(value)}`;
      const id = allocateFindingId(findingText, targetText);

      findings.push({
        id,
        kind: "field",
        verdict,
        finding: findingText,
        rationale,
        refIds: [],
        anchor,
        sourcePassages,
      });
    }
  }

  return {
    schema: SCHEMA_VERSION,
    producer: {
      name: PRODUCER_NAME,
      run,
    },
    title,
    documents,
    references: [],
    findings,
  };
}

interface CliArgs {
  recordsPath: string;
  verifiedPath: string;
  summaryPath: string;
  outPath: string;
  title?: string;
}

function parseArgs(argv: string[]): CliArgs | null {
  let recordsPath: string | undefined;
  let verifiedPath: string | undefined;
  let summaryPath: string | undefined;
  let outPath: string | undefined;
  let title: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--records" && i + 1 < argv.length) {
      recordsPath = argv[++i];
    } else if (arg === "--verified" && i + 1 < argv.length) {
      verifiedPath = argv[++i];
    } else if (arg === "--summary" && i + 1 < argv.length) {
      summaryPath = argv[++i];
    } else if (arg === "--out" && i + 1 < argv.length) {
      outPath = argv[++i];
    } else if (arg === "--title" && i + 1 < argv.length) {
      title = argv[++i];
    } else {
      return null;
    }
  }

  if (!recordsPath || !verifiedPath || !summaryPath || !outPath) {
    return null;
  }

  return { recordsPath, verifiedPath, summaryPath, outPath, title };
}

function readJsonlRecords(filePath: string): IndexedRecord[] {
  const raw = readFileSync(filePath, "utf-8");
  const lines = raw.split(/\r?\n/);
  const result: IndexedRecord[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid JSON on line ${i + 1} of "${filePath}": ${msg}`,
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(
        `Expected JSON object on line ${i + 1} of "${filePath}"`,
      );
    }
    result.push({ lineNumber: i + 1, record: parsed });
  }

  return result;
}

function readSummary(filePath: string): ProvenanceSummary {
  const raw = readFileSync(filePath, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in "${filePath}": ${msg}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in "${filePath}"`);
  }

  const failures: FailureEntry[] = [];
  if (parsed.failures !== undefined) {
    if (!Array.isArray(parsed.failures)) {
      throw new Error(`"failures" in "${filePath}" must be an array`);
    }
    for (let i = 0; i < parsed.failures.length; i++) {
      const item = parsed.failures[i];
      if (
        !isRecord(item) ||
        typeof item.index !== "number" ||
        !Number.isInteger(item.index) ||
        item.index < 1
      ) {
        throw new Error(
          `Invalid failure entry at failures[${i}] in "${filePath}"`,
        );
      }
      failures.push({
        index: item.index,
        reason:
          typeof item.reason === "string"
            ? item.reason
            : "verification failed",
      });
    }
  }

  return {
    total: parsed.total,
    verified: parsed.verified,
    failed: parsed.failed,
    failures,
  };
}

function runCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args) {
    console.error(
      "Usage: bun adapters/provenance.ts --records IN.jsonl --verified OUT.jsonl --summary SUMMARY.json --out FILE [--title T]",
    );
    return 2;
  }

  let records: IndexedRecord[];
  let verified: Record<string, unknown>[];
  let summary: ProvenanceSummary;

  try {
    records = readJsonlRecords(args.recordsPath);
    verified = readJsonlRecords(args.verifiedPath).map((r) => r.record);
    summary = readSummary(args.summaryPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    return 2;
  }

  const runId =
    basename(dirname(resolve(args.recordsPath))) || basename(args.recordsPath);
  const title = args.title ?? basename(args.recordsPath);

  const doc = adaptProvenance({
    records,
    verified,
    summary,
    title,
    run: runId,
  });

  const errors = validateFindings(doc);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    return 1;
  }

  try {
    mkdirSync(dirname(resolve(args.outPath)), { recursive: true });
    writeFileSync(args.outPath, `${JSON.stringify(doc, null, 2)}\n`, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to write "${args.outPath}": ${msg}`);
    return 2;
  }

  return 0;
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
