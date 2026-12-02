/**
 * Field-level reference existence check against CrossRef and OpenAlex.
 *
 *   bun existence.ts --bib <path> [--keys a,b] [--json]
 *
 * Library use: parseBibFields → lookupReference per entry → webSearchResidue.
 * Requests run one at a time. A contact address for the polite pools is sent only
 * when the caller passes `mailto` or sets CROSSREF_MAILTO; none is built in.
 * Nothing is cached or written to disk.
 */
import { readFileSync } from "node:fs";

export type RefFields = {
  title?: string;
  year?: string | number;
  authors?: string[];
  journal?: string;
  volume?: string;
  pages?: string;
  doi?: string;
};
export type FieldName = "title" | "year" | "authors" | "journal" | "volume" | "pages" | "doi";
export type FieldResult = "match" | "mismatch" | "missing";
export type ExistenceStatus = "CORRECT" | "MINOR_INCONSISTENCY" | "MAJOR_INCONSISTENCY" | "SKIPPED";
export type LookupResult = {
  status: ExistenceStatus;
  fields: Record<FieldName, FieldResult>;
  candidate?: RefFields;
  source: "crossref" | "openalex" | null;
  /** Why a lookup was SKIPPED or found nothing; absent when a candidate was judged. */
  note?: string;
};
export type LookupOptions = { fetch?: typeof fetch; mailto?: string };

export const FIELD_NAMES: FieldName[] = ["title", "year", "authors", "journal", "volume", "pages", "doi"];

const CROSSREF = "https://api.crossref.org";
const OPENALEX = "https://api.openalex.org";
const USER_AGENT = "source-verify-existence/1.0";
const TIMEOUT_MS = 20_000;
const TITLE_TOLERANCE = 0.15;
const AUTHOR_AGREEMENT = 0.9;

let fetchOverride: typeof fetch | null = null;

/** Replace the fetch used when a caller passes none (cite-check's tests). `null` restores the global. */
export function __setFetchForTesting(f: typeof fetch | null | undefined): void {
  fetchOverride = f ?? null;
}

// ---------------------------------------------------------------------------
// BibTeX
// ---------------------------------------------------------------------------

const SKIP_TYPES = new Set(["comment", "string", "preamble"]);

export function parseBibFields(bibText: string): Map<string, RefFields> {
  const out = new Map<string, RefFields>();
  const head = /@\s*([A-Za-z]+)\s*([{(])/g;
  let m: RegExpExecArray | null;
  while ((m = head.exec(bibText))) {
    const body = readEntryBody(bibText, head.lastIndex, m[2] === "{" ? "}" : ")");
    head.lastIndex = body.end;
    if (SKIP_TYPES.has(m[1].toLowerCase())) continue;
    const comma = body.text.indexOf(",");
    if (comma < 0) continue;
    const key = body.text.slice(0, comma).trim();
    if (key) out.set(key, toRefFields(readFields(body.text.slice(comma + 1))));
  }
  return out;
}

function readEntryBody(s: string, start: number, close: "}" | ")"): { text: string; end: number } {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0 && close === "}") return { text: s.slice(start, i), end: i + 1 };
      depth--;
    } else if (c === ")" && depth === 0 && close === ")") return { text: s.slice(start, i), end: i + 1 };
  }
  return { text: s.slice(start), end: s.length };
}

function readFields(s: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const name = /[\s,]*([A-Za-z][\w:.+-]*)\s*=\s*/y;
  let i = 0;
  while (i < s.length) {
    name.lastIndex = i;
    const nm = name.exec(s);
    if (!nm) break;
    i = name.lastIndex;
    let value = "";
    for (;;) {
      const part = readValuePart(s, i);
      value += part.text;
      i = skipSpace(s, part.end);
      if (s[i] !== "#") break;
      i = skipSpace(s, i + 1);
    }
    fields[nm[1].toLowerCase()] = value;
  }
  return fields;
}

function skipSpace(s: string, i: number): number {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}

function readValuePart(s: string, i: number): { text: string; end: number } {
  const open = s[i];
  if (open === "{" || open === '"') {
    let depth = 0;
    for (let j = i + 1; j < s.length; j++) {
      const c = s[j];
      if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && open === "{") return { text: s.slice(i + 1, j), end: j + 1 };
        depth--;
      } else if (c === '"' && open === '"' && depth === 0 && s[j - 1] !== "\\") {
        return { text: s.slice(i + 1, j), end: j + 1 };
      }
    }
    return { text: s.slice(i + 1), end: s.length };
  }
  const bare = /[^,#\s}]*/y;
  bare.lastIndex = i;
  const t = bare.exec(s)?.[0] ?? "";
  return { text: t, end: i + t.length };
}

/** Strip TeX markup down to plain text: `\"{u}` → `u`, `\emph{X}` → `X`, `\&` → `&`. */
function cleanTex(s: string): string {
  return s
    .replace(/\\([&%$#_{}])/g, "$1")
    .replace(/\\[`'^"~=.]/g, "")
    .replace(/\\[A-Za-z]+\s*/g, "")
    .replace(/[{}]/g, "")
    .replace(/~/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitAuthors(raw: string): string[] {
  const parts: string[] = [];
  const and = /\s+and\s+/iy;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth === 0 && /\s/.test(c)) {
      and.lastIndex = i;
      const m = and.exec(raw);
      if (m) {
        parts.push(raw.slice(start, i));
        start = i + m[0].length;
        i = start - 1;
      }
    }
  }
  parts.push(raw.slice(start));
  return parts
    .map(cleanTex)
    .filter(Boolean)
    .map((a) => (/^others$/i.test(a) ? "et al." : a));
}

function toRefFields(f: Record<string, string>): RefFields {
  const pick = (...names: string[]) => {
    for (const n of names) {
      const v = f[n] === undefined ? "" : cleanTex(f[n]);
      if (v) return v;
    }
    return undefined;
  };
  const authors = f.author ? splitAuthors(f.author) : [];
  return compact({
    title: pick("title"),
    year: pick("year") ?? pick("date")?.match(/\d{4}/)?.[0],
    authors: authors.length ? authors : undefined,
    journal: pick("journal", "journaltitle"),
    volume: pick("volume"),
    pages: pick("pages"),
    doi: pick("doi"),
  });
}

function compact(r: RefFields): RefFields {
  const out: RefFields = {};
  for (const k of FIELD_NAMES) {
    const v = r[k];
    if (!isEmpty(v)) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Field comparison
// ---------------------------------------------------------------------------

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (Array.isArray(v)) return v.filter((x) => String(x ?? "").trim() !== "").length === 0;
  return String(v).trim() === "";
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** ASCII-folded, lowercase, punctuation replaced by single spaces. Non-Latin letters survive. */
function normText(s: string): string {
  return s
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[e.toLowerCase()] ?? whole;
    })
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let cur = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** Edit distance over the longer normalised title, or null when either title is empty. */
function titleDistance(a: string | undefined, b: string | undefined): number | null {
  const x = normText(a ?? "");
  const y = normText(b ?? "");
  if (!x || !y) return null;
  return levenshtein(x, y) / Math.max(x.length, y.length);
}

function titlePasses(d: number | null): d is number {
  return d !== null && d <= TITLE_TOLERANCE + 1e-9;
}

function yearOf(v: unknown): string | undefined {
  return String(v ?? "").match(/\d{4}/)?.[0];
}

const NAME_SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv"]);

function isEtAl(name: string): boolean {
  const n = normText(name);
  return n === "et al" || n === "others";
}

/** Surname key: the part before a comma, else the last word; compared by its final word. */
function surnameKey(name: string): string {
  const raw = name.includes(",") ? name.slice(0, name.indexOf(",")) : name;
  const words = normText(raw).split(" ").filter(Boolean);
  while (words.length > 1 && NAME_SUFFIX.has(words[words.length - 1])) words.pop();
  return words[words.length - 1] ?? "";
}

function compareAuthors(a: string[], b: string[]): FieldResult {
  const etA = a.findIndex(isEtAl);
  const etB = b.findIndex(isEtAl);
  const sa = (etA < 0 ? a : a.slice(0, etA)).map(surnameKey);
  const sb = (etB < 0 ? b : b.slice(0, etB)).map(surnameKey);
  // `et al.` stands in for the tail, so only the explicitly named prefix is compared.
  const n =
    etA < 0 && etB < 0
      ? Math.max(sa.length, sb.length)
      : Math.min(etA < 0 ? Infinity : sa.length, etB < 0 ? Infinity : sb.length);
  if (n === 0) return "missing";
  let agree = 0;
  for (let i = 0; i < n; i++) if (sa[i] && sa[i] === sb[i]) agree++;
  return agree / n >= AUTHOR_AGREEMENT ? "match" : "mismatch";
}

function firstPage(p: unknown): string {
  return String(p)
    .trim()
    .replace(/^pp?\.?\s*/i, "")
    .split(/\s*(?:[-‐‑‒–—]+|,)\s*/)[0]
    .toLowerCase();
}

function normDoi(d: unknown): string {
  return String(d)
    .trim()
    .toLowerCase()
    .replace(/^doi:\s*/, "")
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
}

function compareOne(field: FieldName, a: unknown, b: unknown): FieldResult {
  if (isEmpty(a) || isEmpty(b)) return "missing";
  const verdict = (ok: boolean): FieldResult => (ok ? "match" : "mismatch");
  switch (field) {
    case "title": {
      const d = titleDistance(String(a), String(b));
      return d === null ? "missing" : verdict(titlePasses(d));
    }
    case "year": {
      const x = yearOf(a);
      const y = yearOf(b);
      return x && y ? verdict(x === y) : "missing";
    }
    case "authors":
      return compareAuthors(
        (a as string[]).map(String).filter((s) => s.trim()),
        (b as string[]).map(String).filter((s) => s.trim()),
      );
    case "journal": {
      const x = normText(String(a));
      const y = normText(String(b));
      if (!x || !y) return "missing";
      return verdict(` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `));
    }
    case "volume":
      return verdict(String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
    case "pages":
      return verdict(firstPage(a) === firstPage(b));
    case "doi":
      return verdict(normDoi(a) === normDoi(b));
  }
}

export function compareFields(cited: RefFields, found: RefFields): Record<FieldName, FieldResult> {
  const out = {} as Record<FieldName, FieldResult>;
  for (const f of FIELD_NAMES) out[f] = compareOne(f, cited?.[f], found?.[f]);
  return out;
}

export function classifyFields(cmp: Record<FieldName, FieldResult>): ExistenceStatus {
  if (cmp.title === "mismatch" || cmp.authors === "mismatch") return "MAJOR_INCONSISTENCY";
  const minor: FieldName[] = ["year", "journal", "volume", "pages", "doi"];
  if (minor.some((f) => cmp[f] === "mismatch")) return "MINOR_INCONSISTENCY";
  return "CORRECT";
}

// ---------------------------------------------------------------------------
// CrossRef / OpenAlex
// ---------------------------------------------------------------------------

type DateParts = { "date-parts"?: (number | null)[][] };

function closestTitle(cited: string | undefined, variants: string[]): string | undefined {
  if (!cited || variants.length < 2) return variants[0];
  let best = variants[0];
  let bestD = titleDistance(cited, best) ?? Infinity;
  for (const v of variants.slice(1)) {
    const d = titleDistance(cited, v) ?? Infinity;
    if (d < bestD) [best, bestD] = [v, d];
  }
  return best;
}

function fromCrossref(w: any, cited: RefFields): RefFields {
  const main = Array.isArray(w?.title) ? w.title[0] : w?.title;
  const sub = Array.isArray(w?.subtitle) ? w.subtitle[0] : undefined;
  // CrossRef keeps a subtitle apart; a bib title may or may not carry it.
  const title = closestTitle(cited.title, main ? (sub ? [main, `${main}: ${sub}`] : [main]) : []);
  // Online-first and print years differ legitimately; either is the work's year.
  const years = ["issued", "published-print", "published-online", "published"]
    .map((k) => (w?.[k] as DateParts | undefined)?.["date-parts"]?.[0]?.[0])
    .filter((y): y is number => typeof y === "number")
    .map(String);
  const citedYear = yearOf(cited.year);
  const authors = Array.isArray(w?.author)
    ? w.author
        .map((a: any) => (a?.family ? (a.given ? `${a.family}, ${a.given}` : a.family) : (a?.name ?? "")))
        .filter(Boolean)
    : undefined;
  const container = w?.["container-title"];
  return compact({
    title,
    year: years.find((y) => y === citedYear) ?? years[0],
    authors,
    journal: Array.isArray(container) ? container[0] : container,
    volume: w?.volume,
    pages: w?.page,
    doi: w?.DOI ? normDoi(w.DOI) : undefined,
  });
}

function fromOpenAlex(w: any): RefFields {
  const b = w?.biblio ?? {};
  const authors = Array.isArray(w?.authorships)
    ? w.authorships.map((a: any) => a?.author?.display_name ?? a?.raw_author_name ?? "").filter(Boolean)
    : undefined;
  return compact({
    title: w?.title ?? w?.display_name,
    year: w?.publication_year === undefined || w?.publication_year === null ? undefined : String(w.publication_year),
    authors,
    journal: w?.primary_location?.source?.display_name ?? w?.host_venue?.display_name,
    volume: b.volume ?? undefined,
    pages: b.first_page ? (b.last_page ? `${b.first_page}-${b.last_page}` : b.first_page) : undefined,
    doi: w?.doi ? normDoi(w.doi) : undefined,
  });
}

const SEVERITY: Record<ExistenceStatus, number> = {
  CORRECT: 0,
  MINOR_INCONSISTENCY: 1,
  MAJOR_INCONSISTENCY: 2,
  SKIPPED: 3,
};

/** The candidate closest in title among those within tolerance; ties go to the one that agrees on more. */
function bestByTitle(cited: RefFields, cands: RefFields[]): RefFields | undefined {
  let best: RefFields | undefined;
  let bestD = Infinity;
  let bestSev = Infinity;
  for (const c of cands) {
    const d = titleDistance(cited.title, c.title);
    if (!titlePasses(d)) continue;
    const sev = SEVERITY[classifyFields(compareFields(cited, c))];
    if (d < bestD || (d === bestD && sev < bestSev)) [best, bestD, bestSev] = [c, d, sev];
  }
  return best;
}

function judged(cited: RefFields, candidate: RefFields, source: "crossref" | "openalex"): LookupResult {
  const fields = compareFields(cited, candidate);
  return { status: classifyFields(fields), fields, candidate, source };
}

async function getJson(fetchFn: typeof fetch, url: URL, mailto: string | undefined): Promise<any | null> {
  if (mailto) url.searchParams.set("mailto", mailto);
  const res = await fetchFn(url.href, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url.hostname} returned HTTP ${res.status}`);
  return await res.json();
}

function firstSurname(authors: string[] | undefined): string {
  const first = (authors ?? []).find((a) => a.trim() && !isEtAl(a));
  if (!first) return "";
  const raw = first.includes(",") ? first.slice(0, first.indexOf(",")) : first.trim().split(/\s+/).pop()!;
  return raw.trim();
}

/**
 * Look one reference up: CrossRef by DOI, then CrossRef bibliographic search, then
 * OpenAlex search, stopping at the first candidate whose title passes the threshold.
 */
export async function lookupReference(cited: RefFields, opts: LookupOptions = {}): Promise<LookupResult> {
  const doi = isEmpty(cited.doi) ? "" : normDoi(cited.doi);
  const title = normText(cited.title ?? "") ? cited.title!.trim() : "";
  if (!doi && !title) {
    return { status: "SKIPPED", fields: compareFields(cited, {}), source: null, note: "no title or DOI to look up" };
  }
  const fetchFn = opts.fetch ?? fetchOverride ?? globalThis.fetch;
  const mailto = opts.mailto || process.env.CROSSREF_MAILTO || undefined;
  const errors: string[] = [];
  const attempt = async <T>(step: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await step();
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return undefined;
    }
  };

  let doiCandidate: RefFields | undefined;
  if (doi) {
    const body = await attempt(() => getJson(fetchFn, new URL(`${CROSSREF}/works/${encodeURIComponent(doi)}`), mailto));
    if (body?.message && typeof body.message === "object") {
      const cand = fromCrossref(body.message, cited);
      if (!title || titlePasses(titleDistance(title, cand.title))) return judged(cited, cand, "crossref");
      doiCandidate = cand;
    }
  }

  if (title) {
    const q = new URL(`${CROSSREF}/works`);
    q.searchParams.set("query.bibliographic", [title, firstSurname(cited.authors)].filter(Boolean).join(" "));
    q.searchParams.set("rows", "5");
    const cr = await attempt(() => getJson(fetchFn, q, mailto));
    const crItems: unknown[] = Array.isArray(cr?.message?.items) ? cr.message.items : [];
    const crBest = bestByTitle(cited, crItems.map((w) => fromCrossref(w, cited)));
    if (crBest) return judged(cited, crBest, "crossref");

    const oa = new URL(`${OPENALEX}/works`);
    oa.searchParams.set("search", title);
    oa.searchParams.set("per-page", "5");
    const oaBody = await attempt(() => getJson(fetchFn, oa, mailto));
    const oaItems: unknown[] = Array.isArray(oaBody?.results) ? oaBody.results : [];
    const oaBest = bestByTitle(cited, oaItems.map(fromOpenAlex));
    if (oaBest) return judged(cited, oaBest, "openalex");
  }

  if (errors.length) {
    return { status: "SKIPPED", fields: compareFields(cited, {}), source: null, note: `lookup failed: ${errors.join("; ")}` };
  }
  if (doiCandidate) {
    return {
      status: "MAJOR_INCONSISTENCY",
      fields: compareFields(cited, doiCandidate),
      candidate: doiCandidate,
      source: "crossref",
      note: "the DOI resolves to a different title and no search found the cited one",
    };
  }
  return {
    status: "MAJOR_INCONSISTENCY",
    fields: compareFields(cited, {}),
    source: null,
    note: "no CrossRef or OpenAlex candidate passed the title threshold",
  };
}

type ResultSet = Map<string, Pick<LookupResult, "status">> | Record<string, Pick<LookupResult, "status">>;

/** Bibkeys an API lookup could not confirm, which need a web search. */
export function webSearchResidue(results: ResultSet): string[] {
  const entries = results instanceof Map ? [...results.entries()] : Object.entries(results ?? {});
  return entries
    .filter(([, r]) => r?.status === "MAJOR_INCONSISTENCY" || r?.status === "SKIPPED")
    .map(([key]) => key);
}

// ---------------------------------------------------------------------------
// Report + CLI
// ---------------------------------------------------------------------------

function showValue(v: unknown): string {
  if (isEmpty(v)) return "nothing";
  return Array.isArray(v) ? v.join(" and ") : String(v);
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function failingFields(r: LookupResult): string {
  const bad = FIELD_NAMES.filter((f) => r.fields?.[f] === "mismatch").map(
    (f) => `${f} (found ${showValue(r.candidate?.[f])})`,
  );
  return [...bad, r.note ?? ""].filter(Boolean).join("; ");
}

/** Markdown table of bibkey, status and failing fields, then the web-search residue line. */
export function formatExistenceReport(results: Map<string, LookupResult>): string {
  const lines = ["| Bibkey | Status | Failing fields |", "|---|---|---|"];
  for (const [key, r] of results) lines.push(`| ${cell(key)} | ${r.status} | ${cell(failingFields(r))} |`);
  const residue = webSearchResidue(results);
  lines.push("", `Needs web search: ${residue.length ? residue.join(", ") : "none"}`);
  return lines.join("\n");
}

const USAGE = "usage: bun existence.ts --bib <path> [--keys a,b] [--json]";

function parseCli(argv: string[]): { bib?: string; keys?: string[]; json: boolean } | string {
  const out: { bib?: string; keys?: string[]; json: boolean } = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].startsWith("--") && argv[i].includes("=")
      ? [argv[i].slice(0, argv[i].indexOf("=")), argv[i].slice(argv[i].indexOf("=") + 1)]
      : [argv[i], undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--json") out.json = true;
    else if (flag === "--bib") out.bib = value();
    else if (flag === "--keys") {
      out.keys = (value() ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
    } else return `unknown argument: ${argv[i]}`;
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const opts = parseCli(argv);
  if (typeof opts === "string" || !opts.bib) {
    console.error(typeof opts === "string" ? `${opts}\n${USAGE}` : USAGE);
    return 2;
  }
  let text: string;
  try {
    text = readFileSync(opts.bib, "utf8");
  } catch (e) {
    console.error(`cannot read ${opts.bib}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const entries = parseBibFields(text);
  const results = new Map<string, LookupResult>();
  for (const key of opts.keys?.length ? opts.keys : [...entries.keys()]) {
    const ref = entries.get(key);
    if (!ref) {
      console.error(`${key}: not in ${opts.bib}`);
      continue;
    }
    results.set(key, await lookupReference(ref));
  }
  if (opts.json) {
    console.log(
      JSON.stringify({ results: Object.fromEntries(results), needsWebSearch: webSearchResidue(results) }, null, 2),
    );
  } else {
    console.log(formatExistenceReport(results));
  }
  return 0;
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).then((code) => process.exit(code));
}
