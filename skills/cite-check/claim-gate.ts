// STUB — replaced by the dev run's task; every export throws.
import type { Citation } from "./cite-extract";

export type AttributedPoint = {
  cite: Citation;
  text: string;
  directly_verifiable: boolean;
  unambiguously_attributed: boolean;
  gate: "triage" | "fallback" | "unresolved";
};

export const TRIAGE_SCHEMA: Record<string, unknown> = {};
export const TRIAGE_CHUNK = 0;

export function buildTriagePrompt(_cites: Citation[]): string {
  throw new Error("not implemented: buildTriagePrompt");
}

export function parseTriage(_raw: string, _cites: Citation[]): AttributedPoint[] {
  throw new Error("not implemented: parseTriage");
}

export function partitionPoints(_points: AttributedPoint[]): {
  checkable: AttributedPoint[];
  notCheckable: AttributedPoint[];
} {
  throw new Error("not implemented: partitionPoints");
}
