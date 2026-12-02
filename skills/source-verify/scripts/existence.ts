// STUB — replaced by the dev run's task; every export throws.
export type RefFields = {
  title?: string;
  year?: string | number;
  authors?: string[];
  journal?: string;
  volume?: string;
  pages?: string;
  doi?: string;
};
export type FieldName = "title" | "year" | "authors" | "journal" | "volume" | "pages" | "doi";
export type FieldResult = "match" | "mismatch" | "missing";
export type ExistenceStatus = "CORRECT" | "MINOR_INCONSISTENCY" | "MAJOR_INCONSISTENCY" | "SKIPPED";
export type LookupResult = {
  status: ExistenceStatus;
  fields: Record<FieldName, FieldResult>;
  candidate?: RefFields;
  source: "crossref" | "openalex" | null;
};

export function __setFetchForTesting(_f: typeof fetch | undefined): void {
  throw new Error("not implemented: __setFetchForTesting");
}

export function parseBibFields(_bibText: string): Map<string, RefFields> {
  throw new Error("not implemented: parseBibFields");
}

export function compareFields(_cited: RefFields, _found: RefFields): Record<FieldName, FieldResult> {
  throw new Error("not implemented: compareFields");
}

export function classifyFields(_cmp: Record<FieldName, FieldResult>): ExistenceStatus {
  throw new Error("not implemented: classifyFields");
}

export async function lookupReference(
  _cited: RefFields,
  _opts?: { fetch?: typeof fetch; mailto?: string },
): Promise<LookupResult> {
  throw new Error("not implemented: lookupReference");
}

export function webSearchResidue(_results: unknown): string[] {
  throw new Error("not implemented: webSearchResidue");
}
