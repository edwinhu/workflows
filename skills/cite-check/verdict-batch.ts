// STUB — replaced by the dev run's task; every export throws.
type TaggedDocument = { rendered: string; tags: Map<string, string> };

export type BatchVerdict = {
  verdict: "SUPPORTED" | "INCONCLUSIVE";
  evidence_tags: unknown[];
  rationale: string;
};

export const MAX_CLAIMS_PER_CALL = 0;

export function chunkClaims<T>(_xs: T[], _n: number = MAX_CLAIMS_PER_CALL): T[][] {
  throw new Error("not implemented: chunkClaims");
}

export function buildBatchPrompt(
  _doc: TaggedDocument,
  _claims: { text: string; context?: string }[],
  _opts?: { title?: string },
): string {
  throw new Error("not implemented: buildBatchPrompt");
}

export const VERDICT_SCHEMA: Record<string, unknown> = {};

export function parseBatchVerdicts(
  _raw: string,
  _n: number,
): { byNumber: Map<number, BatchVerdict>; missing: number[] } {
  throw new Error("not implemented: parseBatchVerdicts");
}
