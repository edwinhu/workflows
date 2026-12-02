import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SCHEMA_VERSION = "audit-findings/1" as const;

export const DOCUMENT_ROLES = ["manuscript", "source"] as const;
export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

export const REFERENCE_STATUSES = [
  "correct",
  "minor",
  "major",
  "unverified",
] as const;
export type ReferenceStatus = (typeof REFERENCE_STATUSES)[number];

export const FINDING_KINDS = ["claim", "field"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export const FINDING_VERDICTS = [
  "supported",
  "inconclusive",
  "contradicted",
  "no_fulltext",
  "grounded",
  "rejected",
  "ungrounded",
] as const;
export type FindingVerdict = (typeof FINDING_VERDICTS)[number];

export interface AuditProducer {
  name: string;
  run: string;
}

export interface AuditDocument {
  id: string;
  role: DocumentRole;
  label: string;
  file?: string | null;
  refId?: string | null;
}

export interface AuditReference {
  id: string;
  title: string;
  authors: string[];
  year?: string | null;
  venue?: string | null;
  doi?: string | null;
  url?: string | null;
  status: ReferenceStatus;
  discrepancies: string[];
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Cell {
  sheet_name?: string | null;
  row_index: number;
  column?: string | number | null;
}

export interface Anchor {
  doc: string;
  quote?: string | null;
  box?: Box | null;
  line?: number | null;
  cell?: Cell | null;
  page?: number | null;
  tag?: number[] | null;
}

export interface SourcePassage {
  text: string;
  anchor: Anchor;
}

export interface AuditFinding {
  id: string;
  kind: FindingKind;
  verdict: FindingVerdict;
  finding: string;
  rationale: string | null;
  refIds: string[];
  anchor: Anchor;
  sourcePassages: SourcePassage[];
}

export interface AuditFindingsDocument {
  schema: typeof SCHEMA_VERSION;
  producer: AuditProducer;
  title: string;
  documents: AuditDocument[];
  references: AuditReference[];
  findings: AuditFinding[];
}

const DOCUMENT_ROLE_SET: ReadonlySet<string> = new Set(DOCUMENT_ROLES);
const REFERENCE_STATUS_SET: ReadonlySet<string> = new Set(REFERENCE_STATUSES);
const FINDING_KIND_SET: ReadonlySet<string> = new Set(FINDING_KINDS);
const FINDING_VERDICT_SET: ReadonlySet<string> = new Set(FINDING_VERDICTS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBox(box: unknown, path: string, errors: string[]): void {
  if (!isRecord(box)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  for (const key of ["x", "y", "width", "height"] as const) {
    const v = box[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      errors.push(`${path}.${key}: must be a number in [0, 1]`);
    }
  }
}

function validateCell(cell: unknown, path: string, errors: string[]): void {
  if (!isRecord(cell)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  if (
    typeof cell.row_index !== "number" ||
    !Number.isInteger(cell.row_index) ||
    cell.row_index < 0
  ) {
    errors.push(`${path}.row_index: must be an integer >= 0`);
  }
  if (
    cell.sheet_name !== undefined &&
    cell.sheet_name !== null &&
    typeof cell.sheet_name !== "string"
  ) {
    errors.push(`${path}.sheet_name: must be a string or null`);
  }
  if (cell.column !== undefined && cell.column !== null) {
    const validStr = typeof cell.column === "string";
    const validInt =
      typeof cell.column === "number" &&
      Number.isInteger(cell.column) &&
      cell.column >= 0;
    if (!validStr && !validInt) {
      errors.push(`${path}.column: must be a string, integer >= 0, or null`);
    }
  }
}

function validateAnchor(
  anchor: unknown,
  path: string,
  documentIds: ReadonlySet<string>,
  errors: string[],
): void {
  if (!isRecord(anchor)) {
    errors.push(`${path}: must be an object`);
    return;
  }

  if (typeof anchor.doc !== "string" || anchor.doc.length === 0) {
    errors.push(`${path}.doc: must be a non-empty string`);
  } else if (!documentIds.has(anchor.doc)) {
    errors.push(`${path}.doc: unknown document id "${anchor.doc}"`);
  }

  // An explicit quote: null represents an unmatched claim or ungrounded field;
  // omitting all four locator keys is rejected.
  const hasQuote = anchor.quote !== undefined;
  const hasBox = anchor.box !== undefined && anchor.box !== null;
  const hasLine = anchor.line !== undefined && anchor.line !== null;
  const hasCell = anchor.cell !== undefined && anchor.cell !== null;

  if (!hasQuote && !hasBox && !hasLine && !hasCell) {
    errors.push(
      `${path}: must provide at least one of quote, box, line, or cell`,
    );
  }

  if (
    anchor.quote !== undefined &&
    anchor.quote !== null &&
    typeof anchor.quote !== "string"
  ) {
    errors.push(`${path}.quote: must be a string or null`);
  }

  if (hasBox) {
    validateBox(anchor.box, `${path}.box`, errors);
  }

  if (hasLine) {
    if (
      typeof anchor.line !== "number" ||
      !Number.isInteger(anchor.line) ||
      anchor.line < 1
    ) {
      errors.push(`${path}.line: must be an integer >= 1`);
    }
  }

  if (hasCell) {
    validateCell(anchor.cell, `${path}.cell`, errors);
  }

  if (anchor.page !== undefined && anchor.page !== null) {
    if (
      typeof anchor.page !== "number" ||
      !Number.isInteger(anchor.page) ||
      anchor.page < 1
    ) {
      errors.push(`${path}.page: must be an integer >= 1 or null`);
    }
  }

  if (anchor.tag !== undefined && anchor.tag !== null) {
    if (!Array.isArray(anchor.tag)) {
      errors.push(`${path}.tag: must be an array of integers or null`);
    } else {
      for (let i = 0; i < anchor.tag.length; i++) {
        const v = anchor.tag[i];
        if (typeof v !== "number" || !Number.isInteger(v)) {
          errors.push(`${path}.tag[${i}]: must be an integer`);
        }
      }
    }
  }
}

export function validateFindings(doc: unknown): string[] {
  const errors: string[] = [];

  if (!isRecord(doc)) {
    errors.push("$: must be an object");
    return errors;
  }

  if (doc.schema !== SCHEMA_VERSION) {
    errors.push(`schema: must be "${SCHEMA_VERSION}"`);
  }

  if (!isRecord(doc.producer)) {
    errors.push("producer: must be an object");
  } else {
    if (typeof doc.producer.name !== "string" || doc.producer.name.length === 0) {
      errors.push("producer.name: must be a non-empty string");
    }
    if (typeof doc.producer.run !== "string") {
      errors.push("producer.run: must be a string");
    }
  }

  if (typeof doc.title !== "string") {
    errors.push("title: must be a string");
  }

  const documentIds = new Set<string>();
  if (!Array.isArray(doc.documents)) {
    errors.push("documents: must be an array");
  } else {
    for (let i = 0; i < doc.documents.length; i++) {
      const p = `documents[${i}]`;
      const d = doc.documents[i];
      if (!isRecord(d)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      if (typeof d.id !== "string" || d.id.length === 0) {
        errors.push(`${p}.id: must be a non-empty string`);
      } else if (documentIds.has(d.id)) {
        errors.push(`${p}.id: duplicate document id "${d.id}"`);
      } else {
        documentIds.add(d.id);
      }

      if (typeof d.role !== "string" || !DOCUMENT_ROLE_SET.has(d.role)) {
        errors.push(`${p}.role: must be one of ${DOCUMENT_ROLES.join(", ")}`);
      }
      if (typeof d.label !== "string") {
        errors.push(`${p}.label: must be a string`);
      }
      if (d.file !== undefined && d.file !== null && typeof d.file !== "string") {
        errors.push(`${p}.file: must be a string or null`);
      }
      if (
        d.refId !== undefined &&
        d.refId !== null &&
        typeof d.refId !== "string"
      ) {
        errors.push(`${p}.refId: must be a string or null`);
      }
    }
  }

  const referenceIds = new Set<string>();
  if (!Array.isArray(doc.references)) {
    errors.push("references: must be an array");
  } else {
    for (let i = 0; i < doc.references.length; i++) {
      const p = `references[${i}]`;
      const r = doc.references[i];
      if (!isRecord(r)) {
        errors.push(`${p}: must be an object`);
        continue;
      }
      if (typeof r.id !== "string" || r.id.length === 0) {
        errors.push(`${p}.id: must be a non-empty string`);
      } else if (referenceIds.has(r.id)) {
        errors.push(`${p}.id: duplicate reference id "${r.id}"`);
      } else {
        referenceIds.add(r.id);
      }

      if (typeof r.title !== "string") {
        errors.push(`${p}.title: must be a string`);
      }
      if (!Array.isArray(r.authors)) {
        errors.push(`${p}.authors: must be an array of strings`);
      } else {
        for (let j = 0; j < r.authors.length; j++) {
          if (typeof r.authors[j] !== "string") {
            errors.push(`${p}.authors[${j}]: must be a string`);
          }
        }
      }
      for (const optKey of ["year", "venue", "doi", "url"] as const) {
        const val = r[optKey];
        if (val !== undefined && val !== null && typeof val !== "string") {
          errors.push(`${p}.${optKey}: must be a string or null`);
        }
      }
      if (typeof r.status !== "string" || !REFERENCE_STATUS_SET.has(r.status)) {
        errors.push(
          `${p}.status: must be one of ${REFERENCE_STATUSES.join(", ")}`,
        );
      }
      if (!Array.isArray(r.discrepancies)) {
        errors.push(`${p}.discrepancies: must be an array of strings`);
      } else {
        for (let j = 0; j < r.discrepancies.length; j++) {
          if (typeof r.discrepancies[j] !== "string") {
            errors.push(`${p}.discrepancies[${j}]: must be a string`);
          }
        }
      }
    }
  }

  const findingIds = new Set<string>();
  if (!Array.isArray(doc.findings)) {
    errors.push("findings: must be an array");
  } else {
    for (let i = 0; i < doc.findings.length; i++) {
      const p = `findings[${i}]`;
      const f = doc.findings[i];
      if (!isRecord(f)) {
        errors.push(`${p}: must be an object`);
        continue;
      }

      if (typeof f.id !== "string" || f.id.length === 0) {
        errors.push(`${p}.id: must be a non-empty string`);
      } else if (findingIds.has(f.id)) {
        errors.push(`${p}.id: duplicate finding id "${f.id}"`);
      } else {
        findingIds.add(f.id);
      }

      if (typeof f.kind !== "string" || !FINDING_KIND_SET.has(f.kind)) {
        errors.push(`${p}.kind: must be one of ${FINDING_KINDS.join(", ")}`);
      }
      if (typeof f.verdict !== "string" || !FINDING_VERDICT_SET.has(f.verdict)) {
        errors.push(
          `${p}.verdict: must be one of ${FINDING_VERDICTS.join(", ")}`,
        );
      }
      if (typeof f.finding !== "string" || f.finding.length === 0) {
        errors.push(`${p}.finding: must be a non-empty string`);
      }
      if (typeof f.rationale !== "string" && f.rationale !== null) {
        errors.push(`${p}.rationale: must be a string or null`);
      }

      if (!Array.isArray(f.refIds)) {
        errors.push(`${p}.refIds: must be an array`);
      } else {
        for (let j = 0; j < f.refIds.length; j++) {
          const refId = f.refIds[j];
          if (typeof refId !== "string" || refId.length === 0) {
            errors.push(`${p}.refIds[${j}]: must be a non-empty string`);
          } else if (!referenceIds.has(refId)) {
            errors.push(`${p}.refIds[${j}]: unknown reference id "${refId}"`);
          }
        }
      }

      validateAnchor(f.anchor, `${p}.anchor`, documentIds, errors);

      if (!Array.isArray(f.sourcePassages)) {
        errors.push(`${p}.sourcePassages: must be an array`);
      } else {
        for (let j = 0; j < f.sourcePassages.length; j++) {
          const spPath = `${p}.sourcePassages[${j}]`;
          const sp = f.sourcePassages[j];
          if (!isRecord(sp)) {
            errors.push(`${spPath}: must be an object`);
            continue;
          }
          if (typeof sp.text !== "string") {
            errors.push(`${spPath}.text: must be a string`);
          }
          validateAnchor(sp.anchor, `${spPath}.anchor`, documentIds, errors);
        }
      }
    }
  }

  return errors;
}

export function findingId(
  producerName: string,
  refIds: readonly string[],
  finding: string,
  quote?: string | null,
): string {
  const payload = [
    producerName,
    refIds.join(","),
    finding,
    quote ?? "",
  ].join("\x1f");
  const digest = createHash("sha256").update(payload, "utf8").digest("hex");
  return `f-${digest.slice(0, 12)}`;
}

function runCli(argv: string[]): number {
  if (argv.length !== 2 || argv[0] !== "validate" || !argv[1]) {
    console.error("Usage: bun schema.ts validate <FILE>");
    return 2;
  }

  const filePath = argv[1];
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read "${filePath}": ${msg}`);
    return 2;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to parse JSON in "${filePath}": ${msg}`);
    return 2;
  }

  const errors = validateFindings(parsed);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    return 1;
  }

  return 0;
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
