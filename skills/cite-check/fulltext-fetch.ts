/**
 * Sequential full-text fetcher for missing cite-check sources (paperpile → OA → proxy).
 * Design adapted from Google's Scientific Literature plugin (Apache-2.0).
 */

import type { Route, SourceStatus } from "./findings.js";

export type { Route };

export interface FetchTarget {
  bibkey: string;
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

export const defaultRunners: Runners = {
  async paperpile(_t: FetchTarget, _dest: string): Promise<RunnerResult> {
    throw new Error("not implemented");
  },
  async oa(_t: FetchTarget, _dest: string): Promise<RunnerResult> {
    throw new Error("not implemented");
  },
  async proxy(_t: FetchTarget, _dest: string): Promise<RunnerResult> {
    throw new Error("not implemented");
  },
  async pageCount(_path: string): Promise<number> {
    throw new Error("not implemented");
  },
};

export async function fetchMissing(
  _targets: FetchTarget[],
  _opts: { outDir: string; proxyPages?: number; runners?: Partial<Runners> },
): Promise<Map<string, SourceStatus>> {
  throw new Error("not implemented");
}
