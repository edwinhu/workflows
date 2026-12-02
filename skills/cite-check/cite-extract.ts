/**
 * Pure-function pandoc citation extractor.
 *
 * Recognizes:
 *   [@bibkey]                 -> 1 citation
 *   [@bibkey, p. 42]          -> 1 citation w/ locator "p. 42"
 *   [@a; @b, p. 5]            -> 2 citations (locator only on b)
 *   @bibkey                   -> in-text citation (single bibkey)
 *
 * The "claim" is the sentence containing the citation, where a sentence is
 * delimited by `. ` / `! ` / `? ` or paragraph boundaries (blank line, start
 * or end of file). The citation marker itself is stripped from the returned
 * claim text for cleaner reading.
 *
 * Footnote indirection: pandoc footnote definitions look like
 *   [^id]: footnote body text [@bibkey, p. 42]
 * When a citation is found inside a footnote definition, we walk the markdown
 * for the matching `[^id]` body marker (NOT followed by `:`) and use the
 * sentence containing that marker as the `claim`. The footnote body itself is
 * returned as `footnoteContext`.
 *
 * Pandoc-crossref filter: bibkeys starting with `tbl:`, `fig:`, `sec:`, `eq:`,
 * or `lst:` are pandoc-crossref internal anchors, not real citations. We
 * silently skip them.
 *
 * Short forms (`Id.`, `Ibid.`, `Author, supra note N`, `Author, supra`) are
 * appended after the `@key` citations, resolved to a bibkey in reading order
 * (a footnote's cites sit at its body marker) or marked `unresolved`.
 */

export interface Citation {
  bibkey: string;
  /** Anything after the bibkey in `[@key, ...]`, e.g. "p. 42", "ch. 3". */
  locator?: string;
  /**
   * The proposition this cite supports. When a Bluebook-style parenthetical
   * follows the cite (e.g. `[@key] (showing X)`), the parenthetical text is
   * the claim and the body sentence is moved to `bodyContext`. Otherwise the
   * claim is the body sentence with the cite marker stripped.
   */
  claim: string;
  /** Raw text of the parenthetical immediately following the cite, when present. */
  parenthetical?: string;
  /** Lowercased Bluebook signal preceding the cite (e.g. "see", "cf."), if any. */
  signal?: string;
  /** Body sentence retained as auxiliary context when `parenthetical` is the claim. */
  bodyContext?: string;
  /** Footnote body text when the cite was defined inside a `[^id]:` footnote. */
  footnoteContext?: string;
  /** File path where the citation was found (caller-supplied; pass-through). */
  file: string;
  /** 1-indexed line number of the citation match. */
  line: number;
  /** Set when the cite is a short form rather than an `@key`. */
  shortForm?: "id" | "supra" | "short";
  /** Why a short form could not be resolved; `bibkey` is then "". */
  unresolved?: string;
}

export interface ExtractOptions {
  /** Bib entries by key; `author` is what `Author, supra` is matched against. */
  bib?: Map<string, { author?: string }>;
}

// Bibkey character class: word chars, hyphen, colon. Covers `Hirst2022-pq`,
// `B:foo-bar123`, `cremers2009`, etc.
const BIBKEY_CHARS = "[\\w\\-:]";

// Bracketed cite group: `[@a]`, `[@a, p. 4]`, `[@a; @b, p. 5]`. We capture
// the entire inner content (everything between `[` and `]`) and re-parse the
// pieces (split on `;`) below. The group must contain at least one `@key`.
const BRACKETED_RE = new RegExp(
  `\\[((?:@${BIBKEY_CHARS}+)[^\\]]*)\\]`,
  "g",
);

// In-text cite: `@key` not preceded by `[` or a word char (so we don't match
// emails like `foo@bar.com` or already-bracketed cites that the bracketed
// regex will pick up).
const INTEXT_RE = new RegExp(`(?<![\\[\\w])@(${BIBKEY_CHARS}+)\\b`, "g");

// A multi-cite group: [@a; @b, p. 5]. We split on `;` and re-parse each piece
// using a per-bibkey regex.
const SINGLE_BIB_RE = new RegExp(
  `^\\s*@(${BIBKEY_CHARS}+)\\s*(?:,\\s*(.+?))?\\s*$`,
);

// Pandoc-crossref internal-anchor prefixes -- not real citations.
const CROSSREF_PREFIXES = /^(tbl|fig|sec|eq|lst):/;

// Bluebook signal regex. Anchored to end-of-string ($) so we apply it to the
// short slice of text immediately preceding a cite. We allow markdown emphasis
// markers (`*` or `_`) around the signal word(s). The captured group is the
// signal text proper, which we lowercase and squash whitespace on for the
// `signal` field. Order matters: longer phrases first so "see also" wins over
// "see".
const SIGNAL_RE =
  /(?:^|[\s>(])([*_]?)\s*(see,\s*e\.g\.,?|see\s+also|see\s+generally|but\s+see|but\s+cf\.|cf\.|compare|accord|see)\s*\1\s*$/i;

/** Look back ~30 chars from the cite start on the same line for a Bluebook signal. */
function detectSignal(text: string, citeStart: number): string | undefined {
  // Restrict to the same line: walk back to the most recent `\n` (exclusive).
  let lineStart = citeStart;
  while (lineStart > 0 && text[lineStart - 1] !== "\n") lineStart--;
  // Up to 30 chars back, but not before the line start.
  const windowStart = Math.max(lineStart, citeStart - 30);
  const window = text.slice(windowStart, citeStart);
  const m = SIGNAL_RE.exec(window);
  if (!m) return undefined;
  // Normalize: lowercase, collapse internal whitespace.
  return m[2].toLowerCase().replace(/\s+/g, " ");
}

/**
 * Detect a parenthetical immediately following a cite's closing `]`. Allows
 * any whitespace (including a single newline) between `]` and `(`. Returns
 * { text, end } where `end` is the offset just after the closing `)`, or
 * null if no parenthetical is present.
 */
function detectParenthetical(
  text: string,
  afterBracket: number,
): { text: string; end: number } | null {
  // Skip whitespace (no newlines beyond a single one -- we don't want to grab
  // a paren on the next paragraph).
  let i = afterBracket;
  let sawNewline = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      if (sawNewline) return null;
      sawNewline = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    break;
  }
  if (text[i] !== "(") return null;
  // Find the matching `)` allowing nested parens.
  let depth = 1;
  let j = i + 1;
  while (j < text.length && depth > 0) {
    const ch = text[j];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (depth === 0) break;
    j++;
  }
  if (depth !== 0) return null;
  const inner = text.slice(i + 1, j).trim();
  if (!inner) return null;
  return { text: inner, end: j + 1 };
}

// Footnote definition: a line starting with `[^id]:`. Capture the id and the
// rest of the line (the footnote body).
const FOOTNOTE_DEF_RE = /^\[\^([\w-]+)\]:[ \t]?(.*)$/gm;

/** Find the 1-indexed line number for a string offset. */
function lineNumberOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/**
 * Walk backward from a footnote body-marker position to find the sentence-
 * terminal punctuation (`.`, `!`, `?`) that ends the sentence containing the
 * marker, skipping closing quotes along the way. Returns the position of that
 * punctuation, or 0 if none found.
 */
function findSentenceEnd(text: string, markerOffset: number): number {
  for (let i = markerOffset - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "." || ch === "!" || ch === "?") return i;
    // Skip closing quotes and footnote-marker chars.
    if (ch === '"' || ch === "'" || ch === "\u201D") continue;
    // Hit a non-quote, non-punctuation char -> the period is further back or absent.
    break;
  }
  // Fallback: use a position inside the preceding sentence.
  return Math.max(0, markerOffset - 1);
}

/**
 * Check whether a sentence-terminal punctuation mark at `dotPos` is followed
 * (possibly after footnote markers like `[^16]`) by whitespace, indicating a
 * real sentence boundary. Returns the position of the whitespace character if
 * found, or -1 if this is not a sentence boundary.
 */
function isSentenceBoundary(text: string, dotPos: number): number {
  let j = dotPos + 1;
  // Skip closing quote marks (." or !" patterns).
  while (j < text.length && (text[j] === '"' || text[j] === "'" || text[j] === "\u201D")) {
    j++;
  }
  // Skip zero or more footnote markers `[^...]`.
  while (j < text.length && text[j] === "[" && j + 1 < text.length && text[j + 1] === "^") {
    const close = text.indexOf("]", j + 2);
    if (close < 0) break;
    j = close + 1;
  }
  if (j < text.length && (text[j] === " " || text[j] === "\n" || text[j] === "\t")) {
    return j;
  }
  return -1;
}

/**
 * Find the sentence (or paragraph fragment) containing position `pos`.
 * Sentence boundaries: `. `, `! `, `? ` (with optional footnote markers
 * between the punctuation and whitespace), blank line (`\n\n`), or file edge.
 */
function sentenceContaining(text: string, pos: number): string {
  // Walk backward from pos to find sentence start.
  let start = 0;
  for (let i = pos - 1; i >= 1; i--) {
    const prev = text[i - 1];
    const cur = text[i];
    // Paragraph boundary.
    if (prev === "\n" && cur === "\n") {
      start = i + 1;
      break;
    }
    // Sentence terminator + optional footnote markers + whitespace.
    if (prev === "." || prev === "!" || prev === "?") {
      if (isSentenceBoundary(text, i - 1) >= 0) {
        start = i;
        // Advance past any footnote markers to reach the actual whitespace.
        while (start < text.length && text[start] === "[" && start + 1 < text.length && text[start + 1] === "^") {
          const close = text.indexOf("]", start + 2);
          if (close < 0) break;
          start = close + 1;
        }
        // Skip the whitespace itself.
        if (start < text.length && (text[start] === " " || text[start] === "\n" || text[start] === "\t")) {
          start++;
        }
        break;
      }
    }
  }

  // Walk forward from pos to find sentence end.
  let end = text.length;
  for (let i = pos; i < text.length - 1; i++) {
    const cur = text[i];
    const next = text[i + 1];
    if (cur === "\n" && next === "\n") {
      end = i;
      break;
    }
    if (cur === "." || cur === "!" || cur === "?") {
      if (isSentenceBoundary(text, i) >= 0) {
        end = i + 1;
        break;
      }
    }
  }

  return text.slice(start, end).trim();
}

/** Strip every pandoc cite marker and HTML comment from a string. */
function stripCitations(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(BRACKETED_RE, "")
    .replace(INTEXT_RE, "")
    // Collapse double spaces / leading punctuation left behind.
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/**
 * Parse one inner-bracket fragment like `@key` or `@key, p. 42`.
 * Returns { bibkey, locator } or null if it doesn't look like a citation.
 */
function parseInnerCite(
  fragment: string,
): { bibkey: string; locator?: string } | null {
  const m = SINGLE_BIB_RE.exec(fragment);
  if (!m) return null;
  return {
    bibkey: m[1],
    locator: m[2] ? m[2].trim() : undefined,
  };
}

/**
 * Build a map of footnote-definition byte ranges -> { id, body }.
 * The range covers the full definition line (we only support single-line
 * definitions for now -- multi-line continuation is a TODO).
 */
interface FootnoteDef {
  id: string;
  body: string;
  start: number; // line start
  end: number;   // line end (exclusive newline)
}

function findFootnoteDefs(text: string): FootnoteDef[] {
  const defs: FootnoteDef[] = [];
  const re = new RegExp(FOOTNOTE_DEF_RE.source, "gm");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    defs.push({ id: m[1], body: m[2], start, end });
  }
  return defs;
}

/**
 * Find the byte offset of the first `[^id]` body MARKER (anywhere NOT followed
 * by `:`) in `text`. Returns -1 if none found.
 */
function findFootnoteMarker(text: string, id: string): number {
  // Escape regex metacharacters in id (id is `[\w-]+` so only `-` matters,
  // and it's safe in a non-class context -- but be defensive).
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\[\\^${escaped}\\](?!:)`, "g");
  const m = re.exec(text);
  return m ? m.index : -1;
}

/**
 * Replace HTML comments with whitespace of the same length, preserving byte
 * offsets so regex match positions remain valid on the original text.
 */
function blankOutHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, (match) => " ".repeat(match.length));
}

function enclosingFootnote(defs: FootnoteDef[], offset: number): FootnoteDef | undefined {
  return defs.find((d) => offset >= d.start && offset < d.end);
}

/**
 * The body sentence a cite at `offset` supports, plus the footnote body when
 * the cite sits in a footnote definition. `sentenceText` is the text sentences
 * are cut from (offset-aligned with `markdownText`).
 */
function claimContext(
  sentenceText: string,
  markdownText: string,
  defs: FootnoteDef[],
  offset: number,
): { bodySentence: string; footnoteContext?: string } {
  const fn = enclosingFootnote(defs, offset);
  if (!fn) return { bodySentence: stripCitations(sentenceContaining(sentenceText, offset)) };
  const markerOffset = findFootnoteMarker(markdownText, fn.id);
  // Orphan footnote: no body reference, so the footnote body is the claim.
  if (markerOffset < 0) return { bodySentence: stripCitations(fn.body) };
  return {
    bodySentence: stripCitations(
      sentenceContaining(sentenceText, findSentenceEnd(sentenceText, markerOffset)),
    ),
    footnoteContext: stripCitations(fn.body),
  };
}

/** One `@key` cite group, recorded for short-form resolution. */
interface CiteGroup {
  offset: number;
  keys: string[];
  fnId?: string;
}

export function extractCitations(
  markdownText: string,
  filePath: string,
  opts: ExtractOptions = {},
): Citation[] {
  const out: Citation[] = [];

  // Build a "clean" copy with HTML comments blanked out (same length, so byte
  // offsets stay valid). Used for sentence extraction and footnote bodies so
  // CITE-CHECK annotations don't leak into claims.
  const cleanText = blankOutHtmlComments(markdownText);

  // Pre-compute footnote definitions for indirection lookup.
  // Use cleanText so footnote bodies don't include HTML comments.
  const footnoteDefs = findFootnoteDefs(cleanText);

  // Track [start, end) byte ranges of bracketed cite groups so we can skip
  // in-text matches that fall inside them.
  const bracketRanges: Array<[number, number]> = [];
  const groups: CiteGroup[] = [];

  // Pass 1: bracketed citations (may be multi-cite).
  // Use a fresh RegExp each call to avoid lastIndex leaking across calls.
  const bracketRe = new RegExp(BRACKETED_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(markdownText)) !== null) {
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    bracketRanges.push([matchStart, matchEnd]);
    const inner = markdownText.slice(matchStart + 1, matchEnd - 1); // drop [ ]
    const line = lineNumberOf(markdownText, matchStart);

    // Bluebook signal preceding the cite (applies to whole multi-cite group).
    const signal = detectSignal(markdownText, matchStart);

    // Bluebook parenthetical following the cite (applies to whole group).
    const paren = detectParenthetical(markdownText, matchEnd);
    if (paren) {
      // Extend the bracket range to also cover the parenthetical so later
      // sentence/cite scans treat it as part of the cite group.
      bracketRanges[bracketRanges.length - 1] = [matchStart, paren.end];
    }

    const { bodySentence, footnoteContext } = claimContext(
      cleanText, markdownText, footnoteDefs, matchStart,
    );

    // When a parenthetical is present, it becomes the claim and the body
    // sentence is demoted to bodyContext.
    const claim = paren ? paren.text : bodySentence;
    const bodyContext = paren ? bodySentence : undefined;
    const parenthetical = paren ? paren.text : undefined;

    // Split on `;` for multi-cite groups.
    const keys: string[] = [];
    for (const piece of inner.split(";")) {
      const parsed = parseInnerCite(piece);
      if (!parsed) continue;
      // Skip pandoc-crossref internal anchors.
      if (CROSSREF_PREFIXES.test(parsed.bibkey)) continue;
      keys.push(parsed.bibkey);
      out.push({
        bibkey: parsed.bibkey,
        locator: parsed.locator,
        claim,
        parenthetical,
        signal,
        bodyContext,
        footnoteContext,
        file: filePath,
        line,
      });
    }
    if (keys.length > 0) {
      groups.push({ offset: matchStart, keys, fnId: enclosingFootnote(footnoteDefs, matchStart)?.id });
    }
  }

  // Pass 2: in-text citations. Skip any that fall inside an already-matched
  // bracketed group.
  const intextRe = new RegExp(INTEXT_RE.source, "g");
  while ((m = intextRe.exec(markdownText)) !== null) {
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    const insideBracket = bracketRanges.some(
      ([s, e]) => matchStart >= s && matchStart < e,
    );
    if (insideBracket) continue;
    const bibkey = m[1];
    // Skip pandoc-crossref internal anchors.
    if (CROSSREF_PREFIXES.test(bibkey)) continue;
    const line = lineNumberOf(markdownText, matchStart);

    // Bluebook signal preceding and parenthetical following.
    const signal = detectSignal(markdownText, matchStart);
    const paren = detectParenthetical(markdownText, matchEnd);

    const { bodySentence, footnoteContext } = claimContext(
      cleanText, markdownText, footnoteDefs, matchStart,
    );

    const claim = paren ? paren.text : bodySentence;
    const bodyContext = paren ? bodySentence : undefined;
    const parenthetical = paren ? paren.text : undefined;

    out.push({
      bibkey,
      claim,
      parenthetical,
      signal,
      bodyContext,
      footnoteContext,
      file: filePath,
      line,
    });
    groups.push({ offset: matchStart, keys: [bibkey], fnId: enclosingFootnote(footnoteDefs, matchStart)?.id });
  }

  out.push(
    ...extractShortForms(markdownText, cleanText, filePath, footnoteDefs, bracketRanges, groups, opts.bib),
  );
  return out;
}

// ---------------------------------------------------------------------------
// Short forms
// ---------------------------------------------------------------------------

// `Id.` / `Ibid.`, optionally wrapped in `*` or `_`. Not preceded by a word
// char, so "valid." never matches. All-caps `ID.` is left alone (identifier).
const ID_RE = /(?<![\w@])([*_]?)(?:[Ii]bid|IBID|[Ii]d)\.\1(?!\w)/g;

// `Smith, supra`, `Smith et al., *supra* note 3`. Group 1 is the surname (the
// word right before the comma), group 3 the note number.
const SUPRA_RE =
  /(?<![\p{L}\p{N}])(\p{Lu}[\p{L}'’-]*)(?:\s+et\s+al\.)?,\s+([*_]?)supra\2(?:\s+notes?\s+(\d+))?(?![\p{L}\p{N}])/gu;

// A pinpoint right after a short form: `, at 12`, ` at 5-6`, ` at 5 n.3`.
const SHORT_LOCATOR_RE =
  /^,?[ \t]+(at[ \t]+[¶§]*[ \t]*\d+(?:[-–—]\d+)?(?:[ \t]+nn?\.[ \t]*\d+)?)/;

interface ShortFormHit {
  start: number;
  /** End of the short form including any locator. */
  end: number;
  form: "id" | "supra";
  surname?: string;
  note?: number;
  locator?: string;
  bibkey?: string;
  unresolved?: string;
}

/** Whether a bib `author` field contains `surname` as a whole word. */
function authorHas(author: string | undefined, surname: string): boolean {
  if (!author) return false;
  const esc = surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "iu").test(author);
}

function findShortForms(cleanText: string, bracketRanges: Array<[number, number]>): ShortFormHit[] {
  const hits: ShortFormHit[] = [];
  const inCite = (pos: number) => bracketRanges.some(([s, e]) => pos >= s && pos < e);
  const withLocator = (hit: ShortFormHit): ShortFormHit => {
    const loc = SHORT_LOCATOR_RE.exec(cleanText.slice(hit.end, hit.end + 80));
    return loc ? { ...hit, locator: loc[1], end: hit.end + loc[0].length } : hit;
  };
  for (const m of cleanText.matchAll(ID_RE)) {
    if (inCite(m.index)) continue;
    hits.push(withLocator({ start: m.index, end: m.index + m[0].length, form: "id" }));
  }
  for (const m of cleanText.matchAll(SUPRA_RE)) {
    if (inCite(m.index)) continue;
    hits.push(withLocator({
      start: m.index,
      end: m.index + m[0].length,
      form: "supra",
      surname: m[1],
      note: m[3] ? Number(m[3]) : undefined,
    }));
  }
  return hits.sort((a, b) => a.start - b.start);
}

function extractShortForms(
  markdownText: string,
  cleanText: string,
  filePath: string,
  defs: FootnoteDef[],
  bracketRanges: Array<[number, number]>,
  groups: CiteGroup[],
  bib: Map<string, { author?: string }> | undefined,
): Citation[] {
  const hits = findShortForms(cleanText, bracketRanges);
  if (hits.length === 0) return [];

  // Footnote numbers follow the order of first body markers.
  const markerAt = new Map<string, number>();
  for (const mk of cleanText.matchAll(/\[\^([\w-]+)\](?!:)/g)) {
    if (!markerAt.has(mk[1])) markerAt.set(mk[1], mk.index);
  }
  const noteIds = [...markerAt.keys()];

  // Reading order: a footnote's contents sit at its body marker.
  const readingPos = (offset: number): [number, number] => {
    const fn = enclosingFootnote(defs, offset);
    const mk = fn ? markerAt.get(fn.id) : undefined;
    return mk === undefined ? [offset, 0] : [mk, 1 + offset];
  };
  type Event = { pos: [number, number] } & ({ group: CiteGroup } | { hit: ShortFormHit });
  const events: Event[] = [
    ...groups.map((group) => ({ pos: readingPos(group.offset), group })),
    ...hits.map((hit) => ({ pos: readingPos(hit.start), hit })),
  ].sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);

  let prev: { bibkey?: string; multi?: boolean } | undefined;
  const cited = new Set<string>();
  for (const ev of events) {
    if ("group" in ev) {
      prev = ev.group.keys.length > 1 ? { multi: true } : { bibkey: ev.group.keys[0] };
      for (const k of ev.group.keys) cited.add(k);
      continue;
    }
    const hit = ev.hit;
    if (hit.form === "id") {
      if (!prev) hit.unresolved = "Id. with no antecedent";
      else if (prev.multi) hit.unresolved = "ambiguous Id.";
      else if (prev.bibkey) hit.bibkey = prev.bibkey;
      else hit.unresolved = "Id. after an unresolved short form";
    } else {
      const surname = hit.surname!;
      const label = hit.note ? `${surname}, supra note ${hit.note}` : `${surname}, supra`;
      let pool: string[];
      if (hit.note) {
        const fnId = noteIds[hit.note - 1];
        pool = [...new Set(groups.filter((g) => fnId !== undefined && g.fnId === fnId).flatMap((g) => g.keys))];
      } else {
        pool = [...cited];
      }
      const matches = pool.filter((k) => authorHas(bib?.get(k)?.author, surname));
      if (matches.length === 1) hit.bibkey = matches[0];
      else if (!bib) hit.unresolved = `${label}: no bib to match the author against`;
      else if (matches.length === 0) {
        hit.unresolved = hit.note && noteIds[hit.note - 1] === undefined
          ? `${label}: there is no footnote ${hit.note}`
          : `${label}: no ${surname} work cited ${hit.note ? `in note ${hit.note}` : "earlier"}`;
      } else hit.unresolved = `${label}: matches ${matches.join(", ")}`;
    }
    prev = hit.bibkey ? { bibkey: hit.bibkey } : {};
    if (hit.bibkey) cited.add(hit.bibkey);
  }

  // Blank every short form (and its locator) so a sentence is not cut at the
  // period in `Id.` and the short form is stripped from the claim, as a
  // `@key` marker is. An `Id.` with no pinpoint keeps its period, which may
  // also be the sentence's own.
  let masked = cleanText;
  for (const h of hits) {
    const span = cleanText.slice(h.start, h.end);
    const keep = h.form === "id" && h.locator === undefined ? span.lastIndexOf(".") : -1;
    const blank = Array.from({ length: span.length }, (_, i) => (i === keep ? "." : " ")).join("");
    masked = masked.slice(0, h.start) + blank + masked.slice(h.end);
  }

  return hits.map((hit): Citation => {
    const { bodySentence, footnoteContext } = claimContext(masked, markdownText, defs, hit.start);
    const paren = detectParenthetical(markdownText, hit.end);
    return {
      bibkey: hit.bibkey ?? "",
      locator: hit.locator,
      claim: paren ? paren.text : bodySentence,
      parenthetical: paren ? paren.text : undefined,
      signal: detectSignal(markdownText, hit.start),
      bodyContext: paren ? bodySentence : undefined,
      footnoteContext,
      file: filePath,
      line: lineNumberOf(markdownText, hit.start),
      shortForm: hit.form,
      ...(hit.unresolved ? { unresolved: hit.unresolved } : {}),
    };
  });
}
