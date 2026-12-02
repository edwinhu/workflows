import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  SCHEMA_VERSION,
  findingId,
  validateFindings,
  type Anchor,
  type AuditDocument,
  type AuditFinding,
  type AuditFindingsDocument,
  type AuditReference,
  type FindingVerdict,
  type ReferenceStatus,
  type SourcePassage,
} from "../schema.ts";

const PRODUCER_NAME = "google-citation-checker";
const AUTHOR_TYPES = new Set(["person", "organization", "et al."]);

export class AdapterInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flattenAuthor(author: unknown): string | null {
  if (typeof author === "string") {
    const trimmed = author.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(author)) {
    if (author.length === 0) return null;
    // Google's extraction schema uses 3-tuples: [first, last, "person" | "organization" | "et al."]
    const hasTypeTag =
      author.length >= 3 &&
      typeof author[2] === "string" &&
      AUTHOR_TYPES.has(author[2]);
    const parts = (hasTypeTag ? author.slice(0, 2) : author)
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length > 0) return parts.join(" ");
    if (hasTypeTag && author[2] === "et al.") return "et al.";
    return null;
  }
  if (isRecord(author)) {
    if (typeof author.name === "string" && author.name.trim().length > 0) {
      return author.name.trim();
    }
    const first =
      typeof author.first === "string"
        ? author.first.trim()
        : typeof author.given === "string"
          ? author.given.trim()
          : "";
    const last =
      typeof author.last === "string"
        ? author.last.trim()
        : typeof author.family === "string"
          ? author.family.trim()
          : "";
    const joined = [first, last].filter(Boolean).join(" ");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function extractFirstAuthorSurname(
  rawAuthors: unknown,
  flattenedAuthors: string[],
): string | null {
  if (Array.isArray(rawAuthors) && rawAuthors.length > 0) {
    const first = rawAuthors[0];
    if (Array.isArray(first)) {
      if (first.length >= 3 && first[2] === "organization") {
        return flattenedAuthors[0] ?? null;
      }
      const surname = typeof first[1] === "string" ? first[1].trim() : "";
      if (surname.length > 0) return surname;
    }
  }
  const firstFlat = flattenedAuthors[0];
  if (!firstFlat) return null;
  const tokens = firstFlat.split(/\s+/).filter(Boolean);
  return tokens[tokens.length - 1] ?? null;
}

function formatSourceLabel(
  refId: string,
  rawRef: Record<string, unknown> | undefined,
  auditRef: AuditReference | undefined,
): string {
  const numMatch = /^ref-(\d+)$/.exec(refId);
  const numTag = numMatch ? `[${numMatch[1]}]` : null;

  if (!auditRef) return refId;

  const surname = extractFirstAuthorSurname(rawRef?.authors, auditRef.authors);
  const year = auditRef.year ?? null;
  const head = [surname, year].filter(Boolean).join(" ");
  if (head && numTag) return `${head} ${numTag}`;
  if (head) return head;
  if (auditRef.title && numTag) return `${auditRef.title} ${numTag}`;
  if (auditRef.title) return auditRef.title;
  return refId;
}

function mapReferenceStatus(raw: unknown): ReferenceStatus | null {
  if (raw === undefined || raw === null || raw === "") {
    return "unverified";
  }
  if (typeof raw !== "string") return null;
  switch (raw.trim().toUpperCase()) {
    case "CORRECT":
      return "correct";
    case "MINOR_INCONSISTENCY":
      return "minor";
    case "MAJOR_INCONSISTENCY":
    case "NOT_FOUND":
      return "major";
    case "SKIPPED":
    case "UNVERIFIED":
      return "unverified";
    default:
      return null;
  }
}

function mapVerdict(raw: unknown): FindingVerdict | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toUpperCase()) {
    case "SUPPORTED":
      return "supported";
    case "INCONCLUSIVE":
      return "inconclusive";
    case "NO_FULLTEXT":
      return "no_fulltext";
    case "CONTRADICTED":
    case "UNSUPPORTED":
      return "contradicted";
    default:
      return null;
  }
}

function extractReferenceUrl(
  ver: Record<string, unknown> | undefined,
): string | null {
  if (!ver) return null;
  if (
    typeof ver.fulltext_url === "string" &&
    ver.fulltext_url.trim().length > 0
  ) {
    return ver.fulltext_url;
  }
  if (Array.isArray(ver.source_urls)) {
    for (const u of ver.source_urls) {
      if (typeof u === "string" && u.trim().length > 0) {
        return u;
      }
    }
  }
  return null;
}

interface SnippetIndex {
  byRefAndExact: Map<string, string>;
  byRefAndNorm: Map<string, string>;
  byExact: Map<string, string>;
  byNorm: Map<string, string>;
}

function normalizeClaimKey(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function buildSnippetIndex(citations: unknown[]): SnippetIndex {
  const byRefAndExact = new Map<string, string>();
  const byRefAndNorm = new Map<string, string>();
  const byExact = new Map<string, string>();
  const byNorm = new Map<string, string>();

  for (const cit of citations) {
    if (!isRecord(cit)) continue;
    const snippets = Array.isArray(cit.snippets) ? cit.snippets : [];
    const points = Array.isArray(cit.attributed_points)
      ? cit.attributed_points
      : [];
    const refIds = Array.isArray(cit.reference_ids)
      ? cit.reference_ids.filter((r): r is string => typeof r === "string")
      : [];

    for (const pt of points) {
      if (!isRecord(pt) || typeof pt.text !== "string") continue;
      const idx = pt.snippet_index;
      if (
        typeof idx !== "number" ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= snippets.length
      ) {
        continue;
      }
      const snippet = snippets[idx];
      if (typeof snippet !== "string") continue;

      const exact = pt.text;
      const norm = normalizeClaimKey(exact);

      if (!byExact.has(exact)) byExact.set(exact, snippet);
      if (!byNorm.has(norm)) byNorm.set(norm, snippet);

      for (const refId of refIds) {
        const refExactKey = `${refId}\x1f${exact}`;
        const refNormKey = `${refId}\x1f${norm}`;
        if (!byRefAndExact.has(refExactKey)) {
          byRefAndExact.set(refExactKey, snippet);
        }
        if (!byRefAndNorm.has(refNormKey)) {
          byRefAndNorm.set(refNormKey, snippet);
        }
      }
    }
  }

  return { byRefAndExact, byRefAndNorm, byExact, byNorm };
}

function findManuscriptQuote(
  index: SnippetIndex,
  refId: string,
  claim: string,
): string | null {
  const norm = normalizeClaimKey(claim);
  return (
    index.byRefAndExact.get(`${refId}\x1f${claim}`) ??
    index.byRefAndNorm.get(`${refId}\x1f${norm}`) ??
    index.byExact.get(claim) ??
    index.byNorm.get(norm) ??
    null
  );
}

export interface ConvertGoogleRunInput {
  runDir: string;
  extraction: unknown;
  verification: unknown;
  factCheck: unknown;
  title?: string;
}

export function convertGoogleRun(
  input: ConvertGoogleRunInput,
): AuditFindingsDocument {
  const { runDir, extraction, verification, factCheck } = input;

  if (!isRecord(extraction)) {
    throw new AdapterInputError("extraction.json: root must be a JSON object");
  }
  if (!Array.isArray(extraction.references)) {
    throw new AdapterInputError("extraction.json: references must be an array");
  }
  if (!Array.isArray(extraction.citations)) {
    throw new AdapterInputError("extraction.json: citations must be an array");
  }
  if (!Array.isArray(verification)) {
    throw new AdapterInputError("verification.json: root must be a JSON array");
  }
  if (!Array.isArray(factCheck)) {
    throw new AdapterInputError("fact_check.json: root must be a JSON array");
  }

  const verificationByRef = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < verification.length; i++) {
    const entry = verification[i];
    if (!isRecord(entry) || typeof entry.ref_id !== "string" || entry.ref_id.length === 0) {
      throw new AdapterInputError(
        `verification.json[${i}]: must be an object with a non-empty ref_id`,
      );
    }
    verificationByRef.set(entry.ref_id, entry);
  }

  const rawRefById = new Map<string, Record<string, unknown>>();
  const auditRefById = new Map<string, AuditReference>();
  const references: AuditReference[] = [];

  for (let i = 0; i < extraction.references.length; i++) {
    const raw = extraction.references[i];
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) {
      throw new AdapterInputError(
        `extraction.json references[${i}]: must be an object with a non-empty id`,
      );
    }

    const ver = verificationByRef.get(raw.id);
    const status = mapReferenceStatus(ver?.status);
    if (status === null) {
      throw new AdapterInputError(
        `verification.json (${raw.id}): unrecognized status ${JSON.stringify(ver?.status)}`,
      );
    }

    const authors = Array.isArray(raw.authors)
      ? raw.authors
          .map((a) => flattenAuthor(a))
          .filter((a): a is string => a !== null)
      : [];

    const year =
      typeof raw.year === "string" && raw.year.trim().length > 0
        ? raw.year.trim()
        : typeof raw.year === "number"
          ? String(raw.year)
          : null;

    const rawVenue = raw.journal ?? raw.venue ?? raw.publisher;
    const venue =
      typeof rawVenue === "string" && rawVenue.trim().length > 0
        ? rawVenue.trim()
        : null;

    const doi =
      ver &&
      typeof ver.crossref_doi === "string" &&
      ver.crossref_doi.trim().length > 0
        ? ver.crossref_doi
        : null;

    const url = extractReferenceUrl(ver);

    const discrepancies =
      ver && Array.isArray(ver.discrepancies)
        ? ver.discrepancies.filter((d): d is string => typeof d === "string")
        : [];

    const auditRef: AuditReference = {
      id: raw.id,
      title: typeof raw.title === "string" ? raw.title : "",
      authors,
      year,
      venue,
      doi,
      url,
      status,
      discrepancies,
    };

    rawRefById.set(raw.id, raw);
    auditRefById.set(raw.id, auditRef);
    references.push(auditRef);
  }

  const snippetIndex = buildSnippetIndex(extraction.citations);

  const referencedRefIds: string[] = [];
  const referencedRefIdSet = new Set<string>();
  const usedFindingIds = new Set<string>();
  const findings: AuditFinding[] = [];

  for (let i = 0; i < factCheck.length; i++) {
    const entry = factCheck[i];
    if (!isRecord(entry)) {
      throw new AdapterInputError(`fact_check.json[${i}]: must be an object`);
    }
    if (typeof entry.ref_id !== "string" || entry.ref_id.length === 0) {
      throw new AdapterInputError(
        `fact_check.json[${i}].ref_id: must be a non-empty string`,
      );
    }
    if (typeof entry.claim !== "string" || entry.claim.length === 0) {
      throw new AdapterInputError(
        `fact_check.json[${i}].claim: must be a non-empty string`,
      );
    }

    const verdict = mapVerdict(entry.verdict);
    if (verdict === null) {
      throw new AdapterInputError(
        `fact_check.json[${i}].verdict: unrecognized verdict ${JSON.stringify(entry.verdict)}`,
      );
    }

    const refId = entry.ref_id;
    if (!referencedRefIdSet.has(refId)) {
      referencedRefIdSet.add(refId);
      referencedRefIds.push(refId);
    }

    const claim = entry.claim;
    const refIds = [refId];
    const quote = findManuscriptQuote(snippetIndex, refId, claim);
    const anchor: Anchor = {
      doc: "manuscript",
      quote,
      page: null,
    };

    let evidenceList: string[];
    if (Array.isArray(entry.evidence)) {
      evidenceList = [];
      for (let j = 0; j < entry.evidence.length; j++) {
        const ev = entry.evidence[j];
        if (typeof ev !== "string") {
          throw new AdapterInputError(
            `fact_check.json[${i}].evidence[${j}]: must be a string`,
          );
        }
        evidenceList.push(ev);
      }
    } else if (typeof entry.evidence === "string") {
      evidenceList = entry.evidence.length > 0 ? [entry.evidence] : [];
    } else if (entry.evidence === undefined || entry.evidence === null) {
      evidenceList = [];
    } else {
      throw new AdapterInputError(
        `fact_check.json[${i}].evidence: must be a string or array of strings`,
      );
    }

    const rawTags = Array.isArray(entry.evidence_tags)
      ? entry.evidence_tags
      : [];
    const sourcePassages: SourcePassage[] = [];
    for (let j = 0; j < evidenceList.length; j++) {
      const text = evidenceList[j];
      const passageAnchor: Anchor = {
        doc: refId,
        quote: text,
      };
      const rawTag = rawTags[j];
      if (
        Array.isArray(rawTag) &&
        rawTag.length > 0 &&
        rawTag.every((n) => typeof n === "number" && Number.isInteger(n))
      ) {
        passageAnchor.tag = rawTag;
      }
      sourcePassages.push({ text, anchor: passageAnchor });
    }

    const baseId = findingId(PRODUCER_NAME, refIds, claim, quote);
    let id = baseId;
    if (usedFindingIds.has(id)) {
      let suffix = 2;
      while (usedFindingIds.has(`${baseId}-${suffix}`)) {
        suffix++;
      }
      id = `${baseId}-${suffix}`;
    }
    usedFindingIds.add(id);

    const rationale =
      typeof entry.rationale === "string" ? entry.rationale : null;

    findings.push({
      id,
      kind: "claim",
      verdict,
      finding: claim,
      rationale,
      refIds,
      anchor,
      sourcePassages,
    });
  }

  const documents: AuditDocument[] = [
    {
      id: "manuscript",
      role: "manuscript",
      label: "Manuscript",
      file: existsSync(join(runDir, "manuscript.pdf"))
        ? "manuscript.pdf"
        : null,
    },
  ];

  for (const refId of referencedRefIds) {
    const pdfName = `${refId}.pdf`;
    documents.push({
      id: refId,
      role: "source",
      label: formatSourceLabel(
        refId,
        rawRefById.get(refId),
        auditRefById.get(refId),
      ),
      file: existsSync(join(runDir, pdfName)) ? pdfName : null,
      refId,
    });
  }

  const runName = basename(resolve(runDir)) || "run";
  const docTitle =
    input.title !== undefined && input.title.length > 0 ? input.title : runName;

  return {
    schema: SCHEMA_VERSION,
    producer: {
      name: PRODUCER_NAME,
      run: runName,
    },
    title: docTitle,
    documents,
    references,
    findings,
  };
}

function readJsonFile(filePath: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AdapterInputError(`Failed to read "${filePath}": ${msg}`);
  }

  try {
    return JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AdapterInputError(`Failed to parse JSON in "${filePath}": ${msg}`);
  }
}

interface CliArgs {
  runDir: string;
  outPath: string;
  title?: string;
}

function parseArgs(argv: string[]): CliArgs | null {
  let runDir: string | undefined;
  let outPath: string | undefined;
  let title: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--run" || arg.startsWith("--run=")) {
      const val = arg === "--run" ? argv[++i] : arg.slice("--run=".length);
      if (val === undefined || val.length === 0) return null;
      runDir = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? argv[++i] : arg.slice("--out=".length);
      if (val === undefined || val.length === 0) return null;
      outPath = val;
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      const val = arg === "--title" ? argv[++i] : arg.slice("--title=".length);
      if (val === undefined) return null;
      title = val;
    } else {
      return null;
    }
  }

  if (!runDir || !outPath) return null;
  return { runDir, outPath, title };
}

function runCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args) {
    console.error(
      "Usage: bun adapters/google-citation-checker.ts --run <DIR> --out <FILE> [--title <T>]",
    );
    return 2;
  }

  let doc: AuditFindingsDocument;
  try {
    const extraction = readJsonFile(join(args.runDir, "extraction.json"));
    const verification = readJsonFile(join(args.runDir, "verification.json"));
    const factCheck = readJsonFile(join(args.runDir, "fact_check.json"));
    doc = convertGoogleRun({
      runDir: args.runDir,
      extraction,
      verification,
      factCheck,
      title: args.title,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    return 2;
  }

  const errors = validateFindings(doc);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    return 2;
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
