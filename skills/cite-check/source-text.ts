/**
 * Full text of each cited source, read fresh on every run; no text is cached on disk.
 *
 * `.md`, `.markdown` and `.txt` files are read as they are. A PDF goes through
 * extract-pdf-text.py under `uv run --with pymupdf4llm`, then poppler's
 * `pdftotext -layout`; a source neither yields text for is NO_FULLTEXT, with the
 * reason, so the report can send the user to fetch it.
 */

import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { ensureLocalBatch, resolveFileAcrossDirs, type BibEntry } from "./gemini.js";

export type SourceText =
  | { ok: true; text: string; path: string; via: "text" | "pymupdf4llm" | "pdftotext" }
  | { ok: false; reason: string; path?: string };

const EXTRACT_SCRIPT = join(import.meta.dir, "extract-pdf-text.py");
const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);
const EXTRACT_TIMEOUT_MS = 300_000;

interface RunResult {
  ok: boolean;
  stdout: string;
  /** Why the command gave no text; "" on success. */
  detail: string;
}

async function runForText(cmd: string[]): Promise<RunResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    // env: the PATH in force now, not the one this process started with.
    proc = Bun.spawn(cmd, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch {
    return { ok: false, stdout: "", detail: `${cmd[0]} not found` };
  }
  const timer = setTimeout(() => proc.kill(), EXTRACT_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) {
    const last = stderr.trim().split("\n").pop() ?? "";
    return { ok: false, stdout: "", detail: `${cmd[0]} exited ${code}${last ? `: ${last.slice(0, 160)}` : ""}` };
  }
  if (!stdout.trim()) return { ok: false, stdout: "", detail: `${cmd[0]} found no text` };
  return { ok: true, stdout, detail: "" };
}

/** Text of a PDF: pymupdf4llm via uv, else pdftotext, else the reason neither worked. */
export async function extractPdfText(
  path: string,
): Promise<{ text: string; via: "pymupdf4llm" | "pdftotext" } | { reason: string }> {
  const primary = await runForText([
    "uv", "run", "--quiet", "--no-project", "--with", "pymupdf4llm", "python3", EXTRACT_SCRIPT, path,
  ]);
  if (primary.ok) return { text: primary.stdout, via: "pymupdf4llm" };
  const fallback = await runForText(["pdftotext", "-layout", "-enc", "UTF-8", path, "-"]);
  if (fallback.ok) return { text: fallback.stdout, via: "pdftotext" };
  return { reason: `no text could be extracted (${primary.detail}; ${fallback.detail})` };
}

/** The text of one local source file, or why there is none. */
export async function readSource(path: string): Promise<SourceText> {
  const ext = extname(path).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) {
    let text: string;
    try {
      text = readFileSync(path, "utf-8");
    } catch (err) {
      return { ok: false, path, reason: `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return text.trim() ? { ok: true, text, path, via: "text" } : { ok: false, path, reason: "the file is empty" };
  }
  if (ext === ".pdf") {
    const got = await extractPdfText(path);
    return "text" in got ? { ok: true, text: got.text, path, via: got.via } : { ok: false, path, reason: got.reason };
  }
  return { ok: false, path, reason: `unsupported source type ${ext || "(no extension)"}` };
}

async function mapLimit<T, R>(xs: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), xs.length) }, worker));
  return out;
}

/** The full text of each bibkey's local file, or why there is none. */
export async function loadSourceTexts(
  bibkeys: string[],
  bibMap: Map<string, BibEntry>,
  bibDirs: string[],
  opts: { debug?: boolean; concurrency?: number } = {},
): Promise<Map<string, SourceText>> {
  const out = new Map<string, SourceText>();
  const located: Array<{ bibkey: string; resolvedPath: string }> = [];
  for (const bibkey of new Set(bibkeys)) {
    const entry = bibMap.get(bibkey);
    if (!entry) {
      out.set(bibkey, { ok: false, reason: "not in any bib file" });
    } else if (!entry.filePath && !entry.fileRelPath) {
      out.set(bibkey, { ok: false, reason: "the bib entry has no file field" });
    } else {
      const resolvedPath = resolveFileAcrossDirs(entry, bibDirs, opts.debug);
      if (resolvedPath) located.push({ bibkey, resolvedPath });
      else out.set(bibkey, { ok: false, reason: `file not found: ${entry.fileRelPath ?? entry.filePath}` });
    }
  }
  if (located.length === 0) return out;

  // Google Drive files are copied out of the FUSE mount first (one rclone call).
  const localPaths = ensureLocalBatch(located, opts.debug);
  const loaded = await mapLimit(located, opts.concurrency ?? 4, async ({ bibkey, resolvedPath }) => {
    const local = localPaths.get(bibkey);
    const text: SourceText = local
      ? await readSource(local)
      : { ok: false, path: resolvedPath, reason: "could not copy the file out of Google Drive" };
    return [bibkey, text] as const;
  });
  for (const [bibkey, text] of loaded) {
    out.set(bibkey, text);
    if (opts.debug) {
      process.stderr.write(
        `[source] ${bibkey}: ${text.ok ? `${text.text.length} chars via ${text.via}` : `NO_FULLTEXT (${text.reason})`}\n`,
      );
    }
  }
  return out;
}
