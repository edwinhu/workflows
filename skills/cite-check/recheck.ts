/**
 * Fetch-and-recheck subcommand for NO_FULLTEXT cite-check points.
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 */

import type { Runners } from "./fulltext-fetch.js";

export interface RecheckFlags {
  drafts?: string | boolean;
  out?: string | boolean;
  findings?: string | boolean;
  "proxy-pages"?: string | boolean;
  "fetch-dir"?: string | boolean;
  sequential?: string | boolean;
  fast?: string | boolean;
  debug?: string | boolean;
}

export interface RecheckDeps {
  runners?: Partial<Runners>;
  extractText?: (path: string) => Promise<string | null>;
}

export async function cmdRecheck(
  _flags: RecheckFlags,
  _bibPaths: string[],
  _deps?: RecheckDeps,
): Promise<number> {
  throw new Error("not implemented");
}
