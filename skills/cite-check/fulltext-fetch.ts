/**
 * Sequential full-text fetcher for missing cite-check sources (paperpile → OA → proxy).
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 *
 * Each source gets `<outDir>/<bibkey>.pdf` from the first route whose output starts
 * with `%PDF`. Sources run one at a time so the proxy is never burst, and the proxy
 * tier is capped by a page budget that is checked before every proxy call. Nothing
 * here writes a bib file or the Paperpile library.
 */

import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchAttempt, Route, SourceStatus } from "./findings.js";

export type { Route };

export interface FetchTarget {
  bibkey: string;
  bib?: string;
  doi?: string;
  title?: string;
}

export interface RunnerResult {
  ok: boolean;
  detail: string;
}

export interface Runners {
  paperpile(t: FetchTarget, dest: string): Promise<RunnerResult>;
  oa(t: FetchTarget, dest: string): Promise<RunnerResult>;
  proxy(t: FetchTarget, dest: string): Promise<RunnerResult>;
  pageCount(path: string): Promise<number>;
}

export const DEFAULT_PROXY_PAGES = 200;

const FETCH_TIMEOUT_MS = 600_000;

async function runCmd(
  cmd: string[],
  opts: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; detail: string }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      env: { ...process.env, ...opts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return { code: -1, stdout: "", detail: `${cmd[0]} not found` };
  }
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? FETCH_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const last = stderr.trim().split("\n").pop()?.slice(0, 160) ?? "";
  return { code, stdout, detail: code === 0 ? "" : `${cmd[0]} exited ${code}${last ? `: ${last}` : ""}` };
}

export const defaultRunners: Runners = {
  /** `paperpile fetch` into a fresh directory; the PDF it wrote is copied to `dest`. */
  async paperpile(t: FetchTarget, dest: string): Promise<RunnerResult> {
    const dir = mkdtempSync(join(tmpdir(), "cite-check-paperpile-"));
    try {
      const r = await runCmd(["paperpile", "fetch", t.bibkey, ...(t.bib ? ["--bib", t.bib] : []), "--out", dir]);
      if (r.code !== 0) return { ok: false, detail: r.detail };
      const pdf = readdirSync(dir).find((f) => f.toLowerCase().endsWith(".pdf"));
      if (!pdf) return { ok: false, detail: "paperpile fetch wrote no PDF" };
      copyFileSync(join(dir, pdf), dest);
      return { ok: true, detail: `paperpile fetch: ${pdf}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  /** `fetch-paper-oa`; exit 2 means no valid open-access copy. */
  async oa(t: FetchTarget, dest: string): Promise<RunnerResult> {
    // `--flag=value`, so a DOI or title starting with "-" is never read as a flag.
    const query = t.doi ? `--doi=${t.doi}` : t.title ? `--title=${t.title}` : null;
    if (!query) return { ok: false, detail: "no DOI or title" };
    const r = await runCmd(["fetch-paper-oa", query, "-o", dest]);
    if (r.code === 2) return { ok: false, detail: "no open-access copy" };
    return r.code === 0 ? { ok: true, detail: `fetch-paper-oa ${query.split("=")[0]}` } : { ok: false, detail: r.detail };
  },
  /** `fetch-paper-browser` on the DOI, its own OA tier off: the oa route already ran. */
  async proxy(t: FetchTarget, dest: string): Promise<RunnerResult> {
    if (!t.doi) return { ok: false, detail: "no DOI" };
    const r = await runCmd(["fetch-paper-browser", `https://doi.org/${t.doi}`, dest], { env: { FETCH_PAPER_NO_OA: "1" } });
    return r.code === 0 ? { ok: true, detail: "fetch-paper-browser" } : { ok: false, detail: r.detail };
  },
  async pageCount(path: string): Promise<number> {
    const r = await runCmd(["pdfinfo", path], { timeoutMs: 60_000 });
    const m = r.stdout.match(/^Pages:\s+(\d+)/m);
    if (r.code !== 0 || !m) throw new Error(r.detail || "pdfinfo printed no page count");
    return Number(m[1]);
  },
};

function isPdf(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(4);
    return readSync(fd, buf, 0, 4, 0) === 4 && buf.toString("latin1") === "%PDF";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Fetch each target in order, one at a time. A source that no route yields is
 * `missing`, with a reason naming every route's outcome.
 */
export async function fetchMissing(
  targets: FetchTarget[],
  opts: { outDir: string; proxyPages?: number; runners?: Partial<Runners> },
): Promise<Map<string, SourceStatus>> {
  const runners: Runners = { ...defaultRunners, ...opts.runners };
  const budget = opts.proxyPages ?? DEFAULT_PROXY_PAGES;
  let proxyPagesUsed = 0;
  mkdirSync(opts.outDir, { recursive: true });

  const out = new Map<string, SourceStatus>();
  for (const t of targets) {
    const dest = join(opts.outDir, `${t.bibkey.replace(/[/\\]/g, "_")}.pdf`);
    const attempts: FetchAttempt[] = [];
    const notes: string[] = [];
    let deferred = false;

    const attempt = async (route: Route): Promise<boolean> => {
      // A stale file from an earlier run must never pass for this route's output.
      rmSync(dest, { force: true });
      let r: RunnerResult;
      try {
        r = await runners[route](t, dest);
      } catch (err) {
        r = { ok: false, detail: errMsg(err) };
      }
      const ok = r.ok && isPdf(dest);
      const detail = r.ok && !ok ? `${r.detail}; output is not a PDF` : r.detail;
      attempts.push({ route, ok, detail });
      notes.push(`${route}: ${detail}`);
      return ok;
    };

    let route: Route | undefined;
    if (await attempt("paperpile")) route = "paperpile";
    if (!route) {
      if (!t.doi && !t.title) notes.push("oa: skipped, no DOI or title");
      else if (await attempt("oa")) route = "oa";
    }
    if (!route) {
      if (!t.doi) {
        notes.push("proxy: skipped, no DOI");
      } else if (proxyPagesUsed >= budget) {
        deferred = true;
      } else if (await attempt("proxy")) {
        route = "proxy";
        try {
          proxyPagesUsed += await runners.pageCount(dest);
        } catch (err) {
          proxyPagesUsed = budget;
          attempts[attempts.length - 1].detail += ` (page count failed: ${errMsg(err)})`;
        }
      }
    }

    if (route) {
      out.set(t.bibkey, { title: t.title, fulltext: "fetched", route, path: dest, attempts });
    } else {
      rmSync(dest, { force: true });
      const reason = [...(deferred ? [`deferred: proxy page budget (${budget}) reached`] : []), ...notes].join("; ");
      out.set(t.bibkey, { title: t.title, fulltext: "missing", reason: reason || "no route tried", attempts });
    }
  }
  return out;
}
