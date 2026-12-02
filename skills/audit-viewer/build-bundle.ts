import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { validateFindings } from "./schema.ts";

const SKILL_DIR = import.meta.dir;
const PAGE_DIR = join(SKILL_DIR, "page");
const PDFJS_DIR = join(SKILL_DIR, "node_modules", "pdfjs-dist");

interface BundleSource {
  src: string;
  dest: string;
}

function getStaticSources(): BundleSource[] {
  return [
    { src: join(PAGE_DIR, "index.html"), dest: "index.html" },
    { src: join(PAGE_DIR, "viewer.js"), dest: "viewer.js" },
    { src: join(PAGE_DIR, "viewer.css"), dest: "viewer.css" },
    { src: join(PDFJS_DIR, "build", "pdf.min.mjs"), dest: "pdf.min.mjs" },
    {
      src: join(PDFJS_DIR, "build", "pdf.worker.min.mjs"),
      dest: "pdf.worker.min.mjs",
    },
    { src: join(PDFJS_DIR, "LICENSE"), dest: "LICENSE-pdfjs.txt" },
  ];
}

function parseArgs(argv: string[]): { findings: string; out: string } | null {
  let findings: string | null = null;
  let out: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--findings") {
      if (i + 1 >= argv.length) return null;
      findings = argv[++i];
    } else if (arg === "--out") {
      if (i + 1 >= argv.length) return null;
      out = argv[++i];
    } else {
      return null;
    }
  }

  if (!findings || !out) return null;
  return { findings, out };
}

export function buildBundle(findingsPath: string, outDir: string): number {
  let raw: string;
  try {
    raw = readFileSync(findingsPath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read findings "${findingsPath}": ${msg}`);
    return 2;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to parse findings JSON "${findingsPath}": ${msg}`);
    return 2;
  }

  const errors = validateFindings(parsed);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    return 1;
  }

  const sources = getStaticSources();
  for (const item of sources) {
    if (!existsSync(item.src)) {
      console.error(`Missing bundle source file: ${item.src}`);
      return 2;
    }
  }

  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });

  for (const item of sources) {
    copyFileSync(item.src, join(resolvedOut, item.dest));
  }

  writeFileSync(
    join(resolvedOut, "findings.json"),
    `${JSON.stringify(parsed, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(join(resolvedOut, "docs.json"), "{}\n", "utf-8");

  return 0;
}

function runCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args) {
    console.error("Usage: bun build-bundle.ts --findings <FILE> --out <DIR>");
    return 2;
  }
  return buildBundle(args.findings, args.out);
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
