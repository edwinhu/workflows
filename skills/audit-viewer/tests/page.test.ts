import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { makePdf } from "./fixtures/make-pdf.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const BUILD_BUNDLE_CLI = join(SKILL_DIR, "build-bundle.ts");
const SET_DOCS_CLI = join(SKILL_DIR, "set-docs.ts");

const CITING_SENTENCE_1 =
  "Intertidal gastropods maintain a twelve hour foraging rhythm in constant darkness.";
const EVIDENCE_SENTENCE_1 =
  "Gastropods exhibited a persistent twelve hour foraging cycle across fourteen days.";
const CITING_SENTENCE_2 =
  "Coastal crustaceans synchronize molting with spring tides at northern sites.";
const EVIDENCE_SENTENCE_2 =
  "Molting peaked near spring tides at northern sites only.";

const PAGE_FINDINGS = {
  schema: "audit-findings/1",
  producer: { name: "google-citation-checker", run: "synth-page" },
  title: "Synthetic Paper on Tidal Clocks",
  documents: [
    { id: "manuscript", role: "manuscript", label: "Manuscript", file: "manuscript.pdf" },
    { id: "ref-1", role: "source", label: "Okafor 2021 [1]", file: "ref-1.pdf", refId: "ref-1" },
  ],
  references: [
    {
      id: "ref-1",
      title: "Phase-Locked Tidal Oscillators",
      authors: ["Amara Okafor"],
      year: "2021",
      venue: "J. Synth. Chronobiol.",
      doi: "10.5555/jsc.2021.0041",
      url: "https://example.org/okafor-2021.pdf",
      status: "correct",
      discrepancies: [],
    },
  ],
  findings: [
    {
      id: "f-111111111111",
      kind: "claim",
      verdict: "supported",
      finding: "Intertidal gastropods keep a twelve hour foraging rhythm under constant darkness.",
      rationale: "Okafor (2021) directly reports the twelve hour cycle.",
      refIds: ["ref-1"],
      anchor: {
        doc: "manuscript",
        quote: CITING_SENTENCE_1,
        page: 2,
      },
      sourcePassages: [
        {
          text: EVIDENCE_SENTENCE_1,
          anchor: {
            doc: "ref-1",
            quote: EVIDENCE_SENTENCE_1,
            tag: [1, 2, 1],
          },
        },
      ],
    },
    {
      id: "f-222222222222",
      kind: "claim",
      verdict: "inconclusive",
      finding: "Coastal crustaceans synchronize molting with spring tides.",
      rationale: "Only observed at northern sites.",
      refIds: ["ref-1"],
      anchor: {
        doc: "manuscript",
        quote: CITING_SENTENCE_2,
        page: 1,
      },
      sourcePassages: [
        {
          text: EVIDENCE_SENTENCE_2,
          anchor: {
            doc: "ref-1",
            quote: EVIDENCE_SENTENCE_2,
            tag: [2, 1, 1],
          },
        },
      ],
    },
  ],
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
};

let tmpDir = "";
let bundleDir = "";
let server: ReturnType<typeof Bun.serve> | null = null;
let baseUrl = "";
let browser: Browser | null = null;

interface FakeInitOptions {
  seedDocs?: Record<string, any>;
  nullCapabilities?: boolean;
}

async function openViewer(opts: FakeInitOptions = {}): Promise<Page> {
  if (!browser) throw new Error("Browser not initialized");
  const page = await browser.newPage();

  await page.addInitScript((init: FakeInitOptions) => {
    const store: Record<string, any> = {};
    if (init.seedDocs) {
      for (const [k, v] of Object.entries(init.seedDocs)) {
        store[k] = structuredClone(v);
      }
    }
    const sampleCalls: any[] = [];
    const docListeners: Record<string, Set<(snap: any) => void>> = {};
    const colListeners: Record<string, Set<(snap: any) => void>> = {};

    function notifyDoc(path: string) {
      const val = store[path];
      const snap = {
        id: path.split("/").pop(),
        exists: val !== undefined,
        data: () => (val === undefined ? undefined : structuredClone(val)),
      };
      for (const cb of docListeners[path] ?? []) cb(snap);
    }

    function notifyCollection(colPath: string) {
      const prefix = colPath.endsWith("/") ? colPath : colPath + "/";
      const docs = Object.entries(store)
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map(([k, v]) => ({
          id: k.slice(prefix.length),
          data: () => structuredClone(v),
        }));
      const snap = { docs };
      for (const cb of colListeners[colPath] ?? []) cb(snap);
    }

    function notifyAllForDoc(path: string) {
      notifyDoc(path);
      const slash = path.lastIndexOf("/");
      if (slash > 0) {
        notifyCollection(path.slice(0, slash));
      }
    }

    const db = {
      doc(path: string) {
        return {
          async get() {
            const val = store[path];
            return {
              id: path.split("/").pop(),
              exists: val !== undefined,
              data: () => (val === undefined ? undefined : structuredClone(val)),
            };
          },
          async set(data: any) {
            store[path] = structuredClone(data);
            notifyAllForDoc(path);
          },
          async update(patch: any) {
            store[path] = { ...(store[path] ?? {}), ...structuredClone(patch) };
            notifyAllForDoc(path);
          },
          onSnapshot(cb: (snap: any) => void) {
            (docListeners[path] ??= new Set()).add(cb);
            notifyDoc(path);
            return () => docListeners[path]?.delete(cb);
          },
        };
      },
      collection(path: string) {
        return {
          onSnapshot(cb: (snap: any) => void) {
            (colListeners[path] ??= new Set()).add(cb);
            notifyCollection(path);
            return () => colListeners[path]?.delete(cb);
          },
        };
      },
    };

    const profileMap: Record<string, { name: string }> = {
      "u-me": { name: "Me" },
      "u-co": { name: "Coauthor" },
    };

    const user = {
      id: () => "u-me",
      me: async () => ({ id: "u-me", name: "Me" }),
      profiles: async (ids: string[]) => {
        const out: Record<string, { name: string }> = {};
        for (const id of ids) {
          if (profileMap[id]) out[id] = profileMap[id];
        }
        return out;
      },
    };

    const sample = async (input: any, sampleOpts?: { onText?: (ev: { text: string }) => void }) => {
      sampleCalls.push(input);
      sampleOpts?.onText?.({ text: "FAKE ANSWER" });
      return { text: "FAKE ANSWER" };
    };

    const capabilities: Record<string, any> = { db, user, sample };

    (window as any).__testState = { store, sampleCalls };
    (window as any).claude = {
      use: async (name: string) => (init.nullCapabilities ? null : (capabilities[name] ?? null)),
    };
  }, opts);

  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('body[data-ready="1"]', { timeout: 15_000 });
  return page;
}

let savedTmpdir: string | undefined;

function findChromeExecutable(): string {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error("no Chrome/Chromium executable found; set CHROME_BIN");
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-page-"));
  const findingsPath = join(tmpDir, "findings.json");
  writeFileSync(findingsPath, JSON.stringify(PAGE_FINDINGS, null, 2));

  bundleDir = join(tmpDir, "bundle");
  const buildRes = Bun.spawnSync([
    "bun",
    BUILD_BUNDLE_CLI,
    "--findings",
    findingsPath,
    "--out",
    bundleDir,
  ], { timeout: 60_000 });
  expect(buildRes.exitCode).toBe(0);

  makePdf(join(bundleDir, "manuscript.pdf"), [
    ["Introduction to Synthetic Tidal Clocks", CITING_SENTENCE_2],
    ["Experimental Results", CITING_SENTENCE_1],
  ]);
  makePdf(join(bundleDir, "ref-1.pdf"), [
    ["Okafor 2021 Source Excerpt", EVIDENCE_SENTENCE_1, EVIDENCE_SENTENCE_2],
  ]);

  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      let pathname = url.pathname === "/" ? "/index.html" : url.pathname;
      const filePath = join(bundleDir, pathname.replace(/^\/+/, ""));
      try {
        const body = readFileSync(filePath);
        const contentType = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
        return new Response(body, { headers: { "content-type": contentType } });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}/`;

  const assetsPath = join(tmpDir, "assets.json");
  writeFileSync(
    assetsPath,
    JSON.stringify({
      manuscript: `${baseUrl}manuscript.pdf`,
      "ref-1": `${baseUrl}ref-1.pdf`,
    }),
  );
  const setDocsRes = Bun.spawnSync([
    "bun",
    SET_DOCS_CLI,
    "--bundle",
    bundleDir,
    "--assets",
    assetsPath,
  ], { timeout: 60_000 });
  expect(setDocsRes.exitCode).toBe(0);

  const chromeTmpDir = join(tmpDir, "c");
  mkdirSync(chromeTmpDir, { recursive: true });
  // Playwright makes its profile and artifacts dirs under os.tmpdir() of this process, so point it at tmpDir.
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = chromeTmpDir;
  try {
    browser = await chromium.launch({
      executablePath: findChromeExecutable(),
      headless: true,
      env: { ...process.env, TMPDIR: chromeTmpDir },
    });
  } finally {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
  }
}, 30_000);

afterAll(async () => {
  if (browser) await browser.close();
  if (server) server.stop(true);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("audit-viewer page", () => {
  it("renders list rows equal to findings count and shows per-verdict counts in #filter", async () => {
    const page = await openViewer();
    try {
      const rows = await page.locator("[data-finding-id]").count();
      expect(rows).toBe(2);

      const filterText = (await page.locator("#filter").textContent()) ?? "";
      expect(filterText).toMatch(/All\s*2/i);
      expect(filterText).toMatch(/supported.*1|1.*supported/i);
      expect(filterText).toMatch(/inconclusive.*1|1.*inconclusive/i);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("selecting a finding shows Manuscript page 2 and highlights the citing sentence", async () => {
    const page = await openViewer();
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();

      await page.waitForFunction(() => {
        const ind = document.querySelector("#page-ind")?.textContent ?? "";
        const hls = document.querySelectorAll("span.hl");
        return /2\s*\/\s*2|Page\s*2/i.test(ind) && hls.length > 0;
      }, undefined, { timeout: 15_000 });

      expect((await page.locator("#pdf-label").textContent())?.trim()).toBe("Manuscript");
      expect(await page.locator("#page-ind").textContent()).toMatch(/2/);

      const hlTexts = await page.locator("span.hl").allTextContents();
      const joined = hlTexts.join(" ").toLowerCase();
      expect(joined.length).toBeGreaterThan(0);
      expect(CITING_SENTENCE_1.toLowerCase()).toContain(hlTexts[0].trim().toLowerCase());
    } finally {
      await page.close();
    }
  }, 30_000);

  it("swaps to source PDF with #to-source, highlights evidence, and returns with #to-manuscript", async () => {
    const page = await openViewer();
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();
      await page.waitForSelector("span.hl", { timeout: 15_000 });

      await page.locator("#to-source").click();
      await page.waitForFunction(() => {
        const label = document.querySelector("#pdf-label")?.textContent?.trim() ?? "";
        const hls = document.querySelectorAll(".hl");
        return label === "Okafor 2021 [1]" && hls.length > 0;
      }, undefined, { timeout: 15_000 });

      const srcHlTexts = await page.locator(".hl").allTextContents();
      expect(EVIDENCE_SENTENCE_1.toLowerCase()).toContain(srcHlTexts[0].trim().toLowerCase());

      await page.locator("#to-manuscript").click();
      await page.waitForFunction(
        () => document.querySelector("#pdf-label")?.textContent?.trim() === "Manuscript",
        undefined,
        { timeout: 15_000 },
      );
      expect((await page.locator("#pdf-label").textContent())?.trim()).toBe("Manuscript");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("advances #stepper on ArrowDown", async () => {
    const page = await openViewer();
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();
      const before = (await page.locator("#stepper").textContent())?.trim() ?? "";
      expect(before).toMatch(/1\s*(of|\/)\s*2/i);

      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(
        () => /2\s*(of|\/)\s*2/i.test(document.querySelector("#stepper")?.textContent ?? ""),
        undefined,
        { timeout: 5_000 },
      );
      const after = (await page.locator("#stepper").textContent())?.trim() ?? "";
      expect(after).toMatch(/2\s*(of|\/)\s*2/i);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("stores mark and note in marks/u-me when clicking #mark-fix and typing in #note", async () => {
    const page = await openViewer();
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();
      await page.locator("#mark-fix").click();
      await page.locator("#note").fill("Check period precision");
      await page.locator("#note").dispatchEvent("change");

      await page.waitForFunction(() => {
        const doc = (window as any).__testState?.store?.["marks/u-me"];
        const entry = doc?.marks?.["f-111111111111"];
        return entry?.mark === "fix" && entry?.note === "Check period precision";
      }, undefined, { timeout: 5_000 });

      const stored = await page.evaluate(
        () => (window as any).__testState.store["marks/u-me"],
      );
      expect(stored.marks["f-111111111111"].mark).toBe("fix");
      expect(stored.marks["f-111111111111"].note).toBe("Check period precision");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("displays pre-seeded marks/u-co reviewer name and note in #reviewers", async () => {
    const page = await openViewer({
      seedDocs: {
        "marks/u-co": {
          marks: {
            "f-111111111111": {
              mark: "fix",
              note: "Coauthor note on rhythm",
              at: "2026-12-01T12:00:00Z",
            },
          },
        },
      },
    });
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();
      await page.waitForFunction(() => {
        const text = document.querySelector("#reviewers")?.textContent ?? "";
        return text.includes("Coauthor") && text.includes("Coauthor note on rhythm");
      }, undefined, { timeout: 5_000 });

      const reviewersText = (await page.locator("#reviewers").textContent()) ?? "";
      expect(reviewersText).toContain("Coauthor");
      expect(reviewersText).toContain("Coauthor note on rhythm");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("calls sample on #act-recheck with finding text and source passage and displays FAKE ANSWER", async () => {
    const page = await openViewer();
    try {
      await page.locator('[data-finding-id="f-111111111111"]').click();
      await page.locator("#act-recheck").click();

      await page.waitForFunction(
        () => (document.querySelector("#sample-out")?.textContent ?? "").includes("FAKE ANSWER"),
        undefined,
        { timeout: 5_000 },
      );

      const sampleOut = (await page.locator("#sample-out").textContent()) ?? "";
      expect(sampleOut).toContain("FAKE ANSWER");

      const calls = await page.evaluate(() => (window as any).__testState.sampleCalls);
      expect(calls.length).toBeGreaterThan(0);
      const serialized =
        typeof calls[0] === "string" ? calls[0] : JSON.stringify(calls[0]);
      expect(serialized).toContain(PAGE_FINDINGS.findings[0].finding);
      expect(serialized).toContain(EVIDENCE_SENTENCE_1);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("degrades cleanly when all claude.use capabilities resolve null", async () => {
    const page = await openViewer({ nullCapabilities: true });
    try {
      const rows = await page.locator("[data-finding-id]").count();
      expect(rows).toBe(2);
      await page.locator('[data-finding-id="f-111111111111"]').click();
      expect(await page.locator("#mark-fix").isDisabled()).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);
});
