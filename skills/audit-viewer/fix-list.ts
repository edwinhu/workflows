import { readFileSync } from "node:fs";
import {
  type AuditDocument,
  type AuditFindingsDocument,
  type FindingVerdict,
  validateFindings,
} from "./schema.ts";

export const MARK_VALUES = ["fix", "fine", "dismiss"] as const;
export type MarkValue = (typeof MARK_VALUES)[number];

const MARK_VALUE_SET: ReadonlySet<string> = new Set(MARK_VALUES);

export interface RawMarkEntry {
  mark?: unknown;
  note?: unknown;
  at?: unknown;
}

export interface RawMarksDoc {
  id: string;
  data?: {
    marks?: Record<string, RawMarkEntry | null | undefined> | null;
  } | null;
}

export type ProfilesMap = Record<string, { name?: unknown } | null | undefined>;

export interface FixListReviewerMark {
  userId: string;
  name: string;
  mark: MarkValue;
  note: string;
  at: string | null;
}

export interface FixListSourcePassage {
  text: string;
  doc: string;
  docLabel: string;
  page: number | null;
  tag: number[] | null;
}

export interface FixListItem {
  id: string;
  verdict: FindingVerdict;
  finding: string;
  rationale: string | null;
  anchorDoc: string;
  anchorDocLabel: string;
  anchorDocRole: AuditDocument["role"] | null;
  quote: string | null;
  page: number | null;
  refIds: string[];
  refLabels: string[];
  sourcePassages: FixListSourcePassage[];
  disputed: boolean;
  marks: FixListReviewerMark[];
}

export interface FixListResult {
  items: FixListItem[];
  unknownIds: string[];
}

interface CliArgs {
  findingsPath: string;
  marksPath: string;
  profilesPath: string | null;
  json: boolean;
}

const USAGE =
  "Usage: bun fix-list.ts --findings <FILE> --marks <MARKS.json> [--profiles <PROFILES.json>] [--json]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArgs(argv: string[]): CliArgs | null {
  let findingsPath: string | null = null;
  let marksPath: string | null = null;
  let profilesPath: string | null = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (flag === "--findings" || flag === "--marks" || flag === "--profiles") {
      let val: string | undefined;
      if (inlineVal !== null) {
        val = inlineVal;
      } else {
        val = argv[i + 1];
        if (val === undefined || val.startsWith("--")) {
          return null;
        }
        i++;
      }
      if (val.length === 0) {
        return null;
      }
      if (flag === "--findings") findingsPath = val;
      else if (flag === "--marks") marksPath = val;
      else profilesPath = val;
      continue;
    }

    return null;
  }

  if (!findingsPath || !marksPath) {
    return null;
  }

  return { findingsPath, marksPath, profilesPath, json };
}

function readJsonFile(filePath: string): { ok: true; data: unknown } | { ok: false; error: string } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to read "${filePath}": ${msg}` };
  }

  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to parse JSON in "${filePath}": ${msg}` };
  }
}

function parseMarksDocs(raw: unknown): { ok: true; docs: RawMarksDoc[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Marks file must be a JSON array of reviewer documents" };
  }

  const docs: RawMarksDoc[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) {
      return { ok: false, error: `marks[${i}]: must be an object with a non-empty string id` };
    }
    if (item.data !== undefined && item.data !== null && !isRecord(item.data)) {
      return { ok: false, error: `marks[${i}].data: must be an object or null` };
    }
    const dataObj = isRecord(item.data) ? item.data : null;
    if (
      dataObj &&
      dataObj.marks !== undefined &&
      dataObj.marks !== null &&
      !isRecord(dataObj.marks)
    ) {
      return { ok: false, error: `marks[${i}].data.marks: must be an object or null` };
    }
    docs.push(item as unknown as RawMarksDoc);
  }

  return { ok: true, docs };
}

function parseProfiles(raw: unknown): { ok: true; profiles: ProfilesMap } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Profiles file must be a JSON object mapping userId to {name}" };
  }
  return { ok: true, profiles: raw as ProfilesMap };
}

function resolveReviewerName(userId: string, profiles: ProfilesMap): string {
  if (!Object.hasOwn(profiles, userId)) {
    return userId;
  }
  const entry = profiles[userId];
  if (isRecord(entry) && typeof entry.name === "string" && entry.name.trim().length > 0) {
    return entry.name.trim();
  }
  return userId;
}

function buildRefLabelMap(doc: AuditFindingsDocument): Map<string, string> {
  const map = new Map<string, string>();
  for (const ref of doc.references) {
    const parts: string[] = [];
    if (ref.authors.length > 0) parts.push(ref.authors[0]);
    if (ref.year) parts.push(ref.year);
    const authorYear = parts.join(" ");
    if (authorYear && ref.title) {
      map.set(ref.id, `${authorYear} — ${ref.title}`);
    } else if (ref.title) {
      map.set(ref.id, ref.title);
    } else if (authorYear) {
      map.set(ref.id, authorYear);
    } else {
      map.set(ref.id, ref.id);
    }
  }
  for (const d of doc.documents) {
    if (d.refId && d.label.trim().length > 0) {
      map.set(d.refId, d.label);
    } else if (d.role === "source" && map.has(d.id) && d.label.trim().length > 0) {
      map.set(d.id, d.label);
    }
  }
  return map;
}

export function buildFixList(
  findingsDoc: AuditFindingsDocument,
  marksDocs: readonly RawMarksDoc[],
  profiles: ProfilesMap = {},
): { ok: true; result: FixListResult } | { ok: false; error: string } {
  const knownFindingIds = new Set<string>(findingsDoc.findings.map((f) => f.id));
  const docMap = new Map<string, AuditDocument>(findingsDoc.documents.map((d) => [d.id, d]));
  const refLabelMap = buildRefLabelMap(findingsDoc);

  const marksByFinding = new Map<string, FixListReviewerMark[]>();
  const unknownIdsSet = new Set<string>();

  for (let i = 0; i < marksDocs.length; i++) {
    const reviewerDoc = marksDocs[i];
    const userId = reviewerDoc.id;
    const name = resolveReviewerName(userId, profiles);
    const marksObj = reviewerDoc.data?.marks;
    if (!marksObj) continue;

    for (const [findingId, rawEntry] of Object.entries(marksObj)) {
      if (rawEntry === null || rawEntry === undefined) continue;
      if (!isRecord(rawEntry)) {
        return {
          ok: false,
          error: `marks[${i}].data.marks["${findingId}"]: must be an object or null`,
        };
      }

      if (!knownFindingIds.has(findingId)) {
        unknownIdsSet.add(findingId);
        continue;
      }

      if (rawEntry.mark === null || rawEntry.mark === undefined || rawEntry.mark === "") {
        continue;
      }
      if (typeof rawEntry.mark !== "string" || !MARK_VALUE_SET.has(rawEntry.mark)) {
        return {
          ok: false,
          error: `marks[${i}].data.marks["${findingId}"].mark: must be one of ${MARK_VALUES.join(", ")}`,
        };
      }

      if (rawEntry.note !== undefined && rawEntry.note !== null && typeof rawEntry.note !== "string") {
        return {
          ok: false,
          error: `marks[${i}].data.marks["${findingId}"].note: must be a string or null`,
        };
      }
      if (rawEntry.at !== undefined && rawEntry.at !== null && typeof rawEntry.at !== "string") {
        return {
          ok: false,
          error: `marks[${i}].data.marks["${findingId}"].at: must be a string or null`,
        };
      }

      const entry: FixListReviewerMark = {
        userId,
        name,
        mark: rawEntry.mark as MarkValue,
        note: typeof rawEntry.note === "string" ? rawEntry.note : "",
        at: typeof rawEntry.at === "string" ? rawEntry.at : null,
      };

      const list = marksByFinding.get(findingId);
      if (list) {
        list.push(entry);
      } else {
        marksByFinding.set(findingId, [entry]);
      }
    }
  }

  const items: FixListItem[] = [];
  for (const f of findingsDoc.findings) {
    const reviewerMarks = marksByFinding.get(f.id);
    if (!reviewerMarks || !reviewerMarks.some((m) => m.mark === "fix")) {
      continue;
    }

    const disputed = reviewerMarks.some((m) => m.mark === "fine" || m.mark === "dismiss");
    const refLabels = f.refIds.map((refId) => refLabelMap.get(refId) ?? refId);
    const sourcePassages: FixListSourcePassage[] = f.sourcePassages.map((sp) => ({
      text: sp.text,
      doc: sp.anchor.doc,
      docLabel: docMap.get(sp.anchor.doc)?.label || sp.anchor.doc,
      page: sp.anchor.page ?? null,
      tag: sp.anchor.tag ?? null,
    }));

    const anchorDocument = docMap.get(f.anchor.doc);
    items.push({
      id: f.id,
      verdict: f.verdict,
      finding: f.finding,
      rationale: f.rationale,
      anchorDoc: f.anchor.doc,
      anchorDocLabel: anchorDocument?.label || f.anchor.doc,
      anchorDocRole: anchorDocument?.role ?? null,
      quote: f.anchor.quote ?? null,
      page: f.anchor.page ?? null,
      refIds: [...f.refIds],
      refLabels,
      sourcePassages,
      disputed,
      marks: reviewerMarks,
    });
  }

  return {
    ok: true,
    result: {
      items,
      unknownIds: [...unknownIdsSet],
    },
  };
}

function formatBlockquote(text: string, indent: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `${indent}> ${line}`)
    .join("\n");
}

function formatIndentedInline(text: string, continuationIndent: string): string {
  return text.split(/\r?\n/).join(`\n${continuationIndent}`);
}

export function formatFixListMarkdown(title: string, result: FixListResult): string {
  const lines: string[] = [];
  const heading = title.trim().length > 0 ? `# Fix List: ${title.trim()}` : "# Fix List";
  lines.push(heading);
  lines.push("");

  if (result.items.length === 0) {
    lines.push("No findings marked to fix.");
    return `${lines.join("\n")}\n`;
  }

  for (const item of result.items) {
    const statusLabel = item.disputed ? `${item.verdict}, disputed` : item.verdict;
    lines.push(`## ${item.id} (${statusLabel})`);
    lines.push("");
    lines.push(`- **Finding:** ${formatIndentedInline(item.finding, "  ")}`);
    if (item.rationale !== null && item.rationale.trim().length > 0) {
      lines.push(`- **Rationale:** ${formatIndentedInline(item.rationale, "  ")}`);
    }

    const quoteHeading =
      item.anchorDocRole === "manuscript" || item.anchorDoc === "manuscript"
        ? "Manuscript quote"
        : `Quote (${item.anchorDocLabel})`;
    const pageSuffix = item.page !== null ? ` (p. ${item.page})` : "";
    if (item.quote !== null && item.quote.length > 0) {
      lines.push(`- **${quoteHeading}${pageSuffix}:**`);
      lines.push(formatBlockquote(item.quote, "  "));
    } else {
      lines.push(`- **${quoteHeading}${pageSuffix}:** (none)`);
    }

    lines.push(
      item.refLabels.length > 0
        ? `- **References:** ${item.refLabels.join("; ")}`
        : "- **References:** (none)",
    );

    if (item.sourcePassages.length > 0) {
      lines.push("- **Source passages:**");
      for (const sp of item.sourcePassages) {
        const loc = sp.page !== null ? `${sp.docLabel}, p. ${sp.page}` : sp.docLabel;
        lines.push(`  - [${loc}] ${formatIndentedInline(sp.text, "    ")}`);
      }
    } else {
      lines.push("- **Source passages:** (none)");
    }

    lines.push("- **Reviewers:**");
    for (const m of item.marks) {
      if (m.note.trim().length > 0) {
        lines.push(`  - **${m.name}** (\`${m.mark}\`): ${formatIndentedInline(m.note, "    ")}`);
      } else {
        lines.push(`  - **${m.name}** (\`${m.mark}\`)`);
      }
    }

    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function runCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }

  const findingsRead = readJsonFile(args.findingsPath);
  if (!findingsRead.ok) {
    console.error(findingsRead.error);
    return 2;
  }

  const marksRead = readJsonFile(args.marksPath);
  if (!marksRead.ok) {
    console.error(marksRead.error);
    return 2;
  }

  let profiles: ProfilesMap = {};
  if (args.profilesPath !== null) {
    const profilesRead = readJsonFile(args.profilesPath);
    if (!profilesRead.ok) {
      console.error(profilesRead.error);
      return 2;
    }
    const parsedProfiles = parseProfiles(profilesRead.data);
    if (!parsedProfiles.ok) {
      console.error(parsedProfiles.error);
      return 2;
    }
    profiles = parsedProfiles.profiles;
  }

  const validationErrors = validateFindings(findingsRead.data);
  if (validationErrors.length > 0) {
    for (const err of validationErrors) {
      console.error(err);
    }
    return 1;
  }

  const parsedMarks = parseMarksDocs(marksRead.data);
  if (!parsedMarks.ok) {
    console.error(parsedMarks.error);
    return 2;
  }

  const findingsDoc = findingsRead.data as AuditFindingsDocument;
  const built = buildFixList(findingsDoc, parsedMarks.docs, profiles);
  if (!built.ok) {
    console.error(built.error);
    return 2;
  }

  for (const unknownId of built.result.unknownIds) {
    console.error(`Warning: unknown finding id "${unknownId}"`);
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(built.result, null, 2)}\n`);
  } else {
    process.stdout.write(formatFixListMarkdown(findingsDoc.title, built.result));
  }

  return 0;
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
