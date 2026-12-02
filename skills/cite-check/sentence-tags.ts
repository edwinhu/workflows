/**
 * Sentence-tagged rendering of a source document.
 *
 * A source is split into sections (markdown `#`–`###` headings), paragraphs
 * (blank lines) and sentences, and every sentence gets a `(s, p, n)` tag. The
 * model cites evidence by tag; `resolveEvidenceTags` turns tags back into the
 * exact source text, so a reported passage is verbatim by construction.
 *
 * Pure: no I/O, no dependencies.
 */

export type TaggedDocument = {
  /** One `(s, p, n) text` line per sentence, a blank line between paragraphs. */
  rendered: string;
  /** `"s,p,n"` → sentence; `"s,p"` → the paragraph's sentences joined by single spaces. */
  tags: Map<string, string>;
};

const HEADING = /^ {0,3}#{1,3}[ \t]+\S/;

/**
 * Words that end in a period without ending a sentence. Case-sensitive on
 * purpose: `No.` is an abbreviation, `no.` at a sentence end is the word.
 */
const ABBREVIATIONS = new Set([
  "Id", "id", "v", "vs", "U.S", "e.g", "i.e", "No", "Inc", "Corp", "Co",
  "Stat", "art", "Fig", "Eq", "cf", "Cf", "Rev", "L", "J",
]);

/** Terminator run, optional closing quote/bracket, then whitespace and a sentence opener. */
const BOUNDARY = /[.?!]+["'”’)\]]*(?=\s+[\p{Lu}\d"'“‘(\[])/gu;

/** Leading punctuation that can wrap a word without being part of it. */
const LEADING_WRAP = /^["'“‘(\[*_]+/;

/** Rejoin a paragraph's lines into one line of text. */
function normalizeParagraph(raw: string): string {
  return raw
    .replace(/\u00AD[ \t]*\n[ \t]*/g, "") // soft hyphen at a line wrap
    .replace(/\u00AD/g, "")
    .replace(/(\p{L})-[ \t]*\n[ \t]*(\p{Ll})/gu, "$1$2") // exam-\nple → example
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the period ending at `dot` belongs to an abbreviation, initial or enumerator. */
function periodIsGuarded(text: string, dot: number, sentenceStart: number): boolean {
  let tokStart = dot;
  while (tokStart > sentenceStart && !/\s/.test(text[tokStart - 1])) tokStart--;
  const token = text.slice(tokStart, dot).replace(LEADING_WRAP, "");
  if (token === "") return false;
  if (ABBREVIATIONS.has(token)) return true;
  // Single-letter initials (`A.`) and dotted runs of them (`A.B`, `N.Y`).
  if (/^\p{Lu}$/u.test(token) || /^(?:\p{L}\.)+\p{L}$/u.test(token)) return true;
  if (token === "al" && /\bet\s+$/.test(text.slice(sentenceStart, tokStart))) return true;
  // A bare `12.` opening its sentence is a list enumerator, not a sentence.
  if (/^\d+$/.test(token) && text.slice(sentenceStart, tokStart).trim() === "") return true;
  return false;
}

/** Split one normalised paragraph into sentences. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of text.matchAll(BOUNDARY)) {
    const at = m.index!;
    const terminators = m[0].replace(/["'”’)\]]+$/u, "");
    if (!/[?!]/.test(terminators) && periodIsGuarded(text, at, start)) continue;
    const end = at + m[0].length;
    const sentence = text.slice(start, end).trim();
    if (sentence) out.push(sentence);
    start = end;
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

function headingText(line: string): string {
  const stripped = line.trim().replace(/^#{1,3}\s+/, "").replace(/\s+#+\s*$/, "").trim();
  return stripped || line.trim();
}

export function tagDocument(text: string): TaggedDocument {
  // sections[s][p] = sentences of paragraph p in section s (both 0-based here).
  const sections: string[][][] = [[]];
  let buffer: string[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    const para = normalizeParagraph(buffer.join("\n"));
    buffer = [];
    if (para) sections[sections.length - 1].push(splitSentences(para));
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (HEADING.test(line)) {
      flush();
      // Text before the first heading is section 1; a document opening with a
      // heading starts section 1 at that heading rather than leaving it empty.
      if (sections[sections.length - 1].length > 0) sections.push([]);
      sections[sections.length - 1].push([headingText(line)]);
    } else if (line.trim() === "") {
      flush();
    } else {
      buffer.push(line);
    }
  }
  flush();

  const tags = new Map<string, string>();
  const blocks: string[] = [];
  sections.forEach((paras, si) => {
    paras.forEach((sentences, pi) => {
      const s = si + 1;
      const p = pi + 1;
      const lines = sentences.map((sentence, ni) => {
        tags.set(`${s},${p},${ni + 1}`, sentence);
        return `(${s}, ${p}, ${ni + 1}) ${sentence}`;
      });
      tags.set(`${s},${p}`, sentences.join(" "));
      blocks.push(lines.join("\n"));
    });
  });

  return { rendered: blocks.join("\n\n"), tags };
}

function isTag(t: unknown, doc: TaggedDocument): t is number[] {
  return (
    Array.isArray(t) &&
    (t.length === 2 || t.length === 3) &&
    t.every((x) => Number.isInteger(x) && x >= 1) &&
    doc.tags.has(t.join(","))
  );
}

/**
 * Turn model-supplied evidence tags into source passages. Never throws: any
 * tag that is not an array of 2–3 integers ≥ 1 naming a real sentence or
 * paragraph goes to `invalid`.
 */
export function resolveEvidenceTags(
  tags: unknown,
  doc: TaggedDocument,
): { passages: string[]; valid: number[][]; invalid: unknown[] } {
  const passages: string[] = [];
  const valid: number[][] = [];
  const invalid: unknown[] = [];
  if (!Array.isArray(tags)) {
    if (tags !== null && tags !== undefined) invalid.push(tags);
    return { passages, valid, invalid };
  }
  const seenTags = new Set<string>();
  const seenPassages = new Set<string>();
  for (const t of tags) {
    if (!isTag(t, doc)) {
      invalid.push(t);
      continue;
    }
    const key = t.join(",");
    if (!seenTags.has(key)) {
      seenTags.add(key);
      valid.push([...t]);
    }
    const passage = doc.tags.get(key)!;
    if (!seenPassages.has(passage)) {
      seenPassages.add(passage);
      passages.push(passage);
    }
  }
  return { passages, valid, invalid };
}
