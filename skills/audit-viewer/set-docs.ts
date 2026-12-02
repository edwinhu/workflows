import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArgs(
  argv: string[],
): { bundle: string; assets: string } | null {
  let bundle: string | null = null;
  let assets: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bundle") {
      if (i + 1 >= argv.length) return null;
      bundle = argv[++i];
    } else if (arg === "--assets") {
      if (i + 1 >= argv.length) return null;
      assets = argv[++i];
    } else {
      return null;
    }
  }

  if (!bundle || !assets) return null;
  return { bundle, assets };
}

export function setDocs(bundleDir: string, assetsPath: string): number {
  const resolvedBundle = resolve(bundleDir);
  const findingsPath = join(resolvedBundle, "findings.json");

  let findingsRaw: string;
  try {
    findingsRaw = readFileSync(findingsPath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read bundle findings "${findingsPath}": ${msg}`);
    return 2;
  }

  let findingsDoc: unknown;
  try {
    findingsDoc = JSON.parse(findingsRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to parse "${findingsPath}": ${msg}`);
    return 2;
  }

  if (!isRecord(findingsDoc) || !Array.isArray(findingsDoc.documents)) {
    console.error(`Invalid findings.json in "${resolvedBundle}": missing documents array`);
    return 2;
  }

  const validDocIds = new Set<string>();
  for (const doc of findingsDoc.documents) {
    if (isRecord(doc) && typeof doc.id === "string" && doc.id.length > 0) {
      validDocIds.add(doc.id);
    }
  }

  let assetsRaw: string;
  try {
    assetsRaw = readFileSync(assetsPath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read assets file "${assetsPath}": ${msg}`);
    return 2;
  }

  let assets: unknown;
  try {
    assets = JSON.parse(assetsRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to parse assets JSON "${assetsPath}": ${msg}`);
    return 2;
  }

  if (!isRecord(assets)) {
    console.error(`Assets file "${assetsPath}" must contain a JSON object`);
    return 1;
  }

  const errors: string[] = [];
  for (const [docId, url] of Object.entries(assets)) {
    if (!validDocIds.has(docId)) {
      errors.push(`Unknown document id "${docId}" (not present in findings.json)`);
    }
    if (url !== null && typeof url !== "string") {
      errors.push(`Invalid URL for document "${docId}": expected string or null`);
    }
  }

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    return 1;
  }

  writeFileSync(
    join(resolvedBundle, "docs.json"),
    `${JSON.stringify(assets, null, 2)}\n`,
    "utf-8",
  );
  return 0;
}

function runCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args) {
    console.error("Usage: bun set-docs.ts --bundle <DIR> --assets <ASSETS.json>");
    return 2;
  }
  return setDocs(args.bundle, args.assets);
}

if (import.meta.main) {
  process.exit(runCli(process.argv.slice(2)));
}
